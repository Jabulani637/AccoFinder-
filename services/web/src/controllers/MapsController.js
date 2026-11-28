'use strict';

const Controller = require('./Controller');
const HttpError = require('../core/HttpError');
const Proximity = require('../core/Proximity');
const SearchQuery = require('../models/SearchQuery');

/**
 * MapsController — the seeker-facing map API (CONTRACTS §7).
 *
 * Nothing here reaches a vendor directly: the page asks www, www asks the map service over
 * loopback with the internal token. (The listing map itself draws with the public `pk.`
 * browser key, which is the one vendor token a page is allowed to hold; the server key
 * never leaves the map service.) So the vendor can be swapped without a line of client
 * JavaScript changing.
 *
 * A listing is addressed by its id, never by coordinates a caller typed into a URL — the
 * pin comes from `listings.unit_location`, which is the same answer the search page drew
 * the marker from. Asking for someone else's coordinates would let a seeker aim the
 * "how far is the university" panel at a house they are not looking at.
 *
 * Two doors do take a point off the URL, and both are a point the seeker named about
 * themselves rather than somebody's home: `/api/maps/places` geocodes what they typed, and
 * `/api/maps/places/nearby` measures around the area their map is showing.
 */
class MapsController extends Controller {
  /** @param {{mapsClient, listingService, nearbyCache}} deps */
  constructor(deps) {
    super(deps);
    this.maps = deps.mapsClient;
    this.listings = deps.listingService;
    /** Day-old amenity sweeps are re-read from Postgres rather than asked again (§9.4). */
    this.nearbyCache = deps.nearbyCache || null;
  }

  /**
   * GET /api/maps/places?q=&lat=&lng=&radius_km=
   * The "find accommodation near …" box. Results are places, not listings: the page then
   * searches stock around whichever one the seeker picked.
   */
  async places(req, res) {
    const term = String(req.query.q || '').trim();
    if (term.length < 2) throw new HttpError(422, 'map_query_needed', 'Type at least two letters of a place name.');
    const near = Proximity.point({ lat: req.query.lat, lng: req.query.lng });
    const radius = SearchQuery.radius(req.query.radius_km ?? req.query.radius, near);
    const out = await this.maps.places({
      q: term.slice(0, 120),
      lat: near && near.lat, lng: near && near.lng,
      radius_km: near ? radius : undefined,
      limit: 8,
    });
    if (!out.ok) return this.json(res, { places: [], problem: out.problem }, 503);
    return this.json(res, {
      places: out.places.slice(0, 8).map((p) => MapsController.place(p, req.query.city)),
      provider: out.provider,
      centre: near,
    });
  }

  /** GET /api/maps/listings/:id/nearby?radius_km=&buckets= — the panel under a listing's map. */
  async nearby(req, res) {
    const listing = await this.#pinned(req.params.id);
    const given = req.query.radius_km ?? req.query.radius;
    const radius = MapsController.nearbyRadius(given, listing.mapCoordinates);
    const buckets = MapsController.buckets(req.query.buckets);
    const key = { listing_id: listing.id, centre: listing.mapCoordinates, buckets, radius_km: radius };

    // A day-old sweep is the answer, not a re-ask: the free geocoder manages about one
    // request per second, so five buckets is twenty seconds and a vendor bill.
    const hit = this.nearbyCache ? await this.nearbyCache.read(listing.id) : null;
    if (hit && MapsController.sameSweep(hit.payload, key)) {
      return this.json(res, { ...MapsController.nearbyBody(hit.payload, listing), cached: true, cached_at: hit.fetchedAt });
    }

    const out = await this.maps.nearby({ lat: listing.lat, lng: listing.lng, buckets, radius_km: radius, limit: 3 });
    if (!out.ok) {
      // Nothing stored, nothing measured: say which, rather than printing an empty panel
      // as if the neighbourhood had no shops.
      return this.json(res, { nearby: [], problem: out.problem, ...key }, 503);
    }
    const body = {
      ...key,
      centre: listing.mapCoordinates,
      radius_km: out.radius_km ?? radius,
      nearby: out.nearby.map((group) => ({
        bucket: group.bucket,
        label: group.label,
        provider: group.provider || null,
        places: (group.places || []).slice(0, 3).map((p) => MapsController.place(p)),
      })),
    };
    if (this.nearbyCache && body.nearby.some((group) => group.places.length)) await this.nearbyCache.write(listing.id, body);
    return this.json(res, { ...body, cached: false });
  }

  /**
   * GET /api/maps/places/nearby?lat=&lng=&buckets=&radius_km=
   * The Find map's own pin: what is around the area the seeker is looking at.
   *
   * This is the second door that takes coordinates off the URL, and it is the same exception
   * `/api/maps/places` already makes — the point is one the seeker named themselves (the place
   * they searched near, or the middle of the map they dragged). A listing's pin still only ever
   * comes out of the database, over `:id/nearby`.
   */
  async aroundPin(req, res) {
    const centre = Proximity.point({ lat: req.query.lat, lng: req.query.lng });
    if (!centre) throw new HttpError(422, 'map_centre_needed', 'Give the place to search around as lat and lng.');
    const buckets = MapsController.buckets(req.query.buckets);
    const radius = MapsController.nearbyRadius(req.query.radius_km ?? req.query.radius, centre);
    const out = await this.maps.nearby({ lat: centre.lat, lng: centre.lng, buckets, radius_km: radius, limit: 6 });
    if (!out.ok) return this.json(res, { nearby: [], problem: out.problem, centre, buckets, radius_km: radius }, 503);
    return this.json(res, {
      centre,
      buckets,
      radius_km: out.radius_km ?? radius,
      nearby: out.nearby.map((group) => ({
        bucket: group.bucket,
        label: group.label,
        provider: group.provider || null,
        places: (group.places || []).slice(0, 6).map((p) => MapsController.place(p)),
      })),
    });
  }

  /**
   * GET /api/maps/listings/:id/route?to_lat=&to_lng=&from_lat=&from_lng=&mode=walking,driving
   * How far the seeker would actually travel. Both ends are points the seeker named about
   * themselves — the destination is theirs (a campus, a workplace), and the start is the
   * listing's own pin unless they edited the "from" field and named a start of their own.
   * A start is never taken from a URL to aim at a home they are not looking at: without
   * `from_lat`/`from_lng` the answer is measured from `listings.unit_location`.
   */
  async route(req, res) {
    const listing = await this.#pinned(req.params.id);
    const to = Proximity.point({ lat: req.query.to_lat, lng: req.query.to_lng });
    if (!to) throw new HttpError(422, 'route_destination_needed', 'Give the place to route to as to_lat and to_lng.');
    const named = Proximity.point({ lat: req.query.from_lat, lng: req.query.from_lng });
    const from = named || listing.mapCoordinates;
    const mode = String(req.query.mode || 'walking,driving').slice(0, 40);
    const out = await this.maps.route({ from, to, mode });
    if (!out.ok) return this.json(res, { routes: {}, problem: out.problem }, 503);
    return this.json(res, { from, to, routes: out.routes });
  }

  /** A listing the map can be drawn for — 404 without a pin is a real answer, not a bug. */
  async #pinned(id) {
    const num = Controller.idParam(id);
    if (!num) throw HttpError.notFound('That listing does not exist.');
    const { listing } = await this.listings.findViewable(num);
    if (!listing.hasCoordinates) {
      throw new HttpError(409, 'listing_has_no_pin', 'This listing has no map pin yet, so distances cannot be measured from it.');
    }
    return listing;
  }

  /**
   * A stored sweep may only be re-served for the same question: the same buckets at the
   * same radius. Comparing the sorted bucket list rather than the raw string is what stops
   * `?buckets=shops,transport` being called different from `?buckets=transport,shops`.
   */
  static sameSweep(payload, key) {
    if (!payload || !Array.isArray(payload.nearby)) return false;
    if (Number(payload.radius_km) !== Number(key.radius_km)) return false;
    // A sweep is distances *from a pin*. Landlord moves the pin and every kilometre in the
    // stored answer is a lie, so the centre is part of the question, not just the buckets.
    const stored = payload.centre || {};
    const near = key.centre || {};
    if (!Number.isFinite(Number(stored.lat)) || Math.abs(Number(stored.lat) - Number(near.lat)) > 1e-9) return false;
    if (Math.abs(Number(stored.lng) - Number(near.lng)) > 1e-9) return false;
    const buckets = (payload.buckets || []).slice().sort().join(',');
    return buckets === key.buckets.slice().sort().join(',');
  }

  static nearbyBody(payload, listing) {
    return {
      listing_id: Number(listing.id),
      centre: listing.mapCoordinates,
      radius_km: payload.radius_km ?? null,
      buckets: payload.buckets || [],
      nearby: payload.nearby || [],
    };
  }

  /** Trimmed to what a popup needs; a vendor's full address string is not for a seeker. */
  static place(p, city = '') {
    const km = p.km === null || p.km === undefined || p.km === '' ? null : Number(p.km);
    return {
      label: String(p.label || 'Place').slice(0, 160),
      lat: p.lat, lng: p.lng,
      // `Number(null)` is 0, and a place that is 0 km away is a claim no vendor made.
      km: Number.isFinite(km) ? km : null,
      kind: String(p.kind || '').slice(0, 40),
      city: String(p.city || city || '').slice(0, 80),
    };
  }

  /**
   * The three buckets the seeker is actually offered on a listing page. Each bucket is up
   * to four vendor queries, and the free geocoder answers one per second, so a cold sweep of
   * all five would take longer than a panel is worth — school and health are asked for by
   * name when a seeker wants them.
   */
  static DEFAULT_BUCKETS = ['university', 'transport', 'shops'];
  static KNOWN_BUCKETS = ['university', 'transport', 'shops', 'school', 'health'];
  /**
   * The radius a listing panel is measured at when the caller does not name one — wider
   * than a seeker's search radius on purpose, because "is there a shop round here" is
   * answered by the neighbourhood, not by 500 m. The listing page renders the stored sweep
   * at this same number, which is what makes the two comparable.
   */
  static NEARBY_RADIUS_KM = 10;

  static buckets(value) {
    const asked = String(value || '').split(',').map((b) => b.trim().toLowerCase()).filter(Boolean);
    const clean = asked.filter((b) => MapsController.KNOWN_BUCKETS.includes(b));
    return (clean.length ? clean : MapsController.DEFAULT_BUCKETS).slice(0, 3);
  }

  /** Unnamed radius means the panel's own, not a search's tighter one. */
  static nearbyRadius(value, near) {
    if (value === undefined || value === null || value === '') return MapsController.NEARBY_RADIUS_KM;
    return SearchQuery.radius(value, near) || MapsController.NEARBY_RADIUS_KM;
  }
}

module.exports = MapsController;
