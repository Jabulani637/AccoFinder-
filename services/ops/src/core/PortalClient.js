'use strict';
const { HttpClient } = require('./HttpClient');
const { HttpError } = require('./HttpError');

/**
 * PortalClient — the listing reads this console needs, taken over the same HTTP contract staff's
 * `gateways/MarketGateway.js` used (docs/CONTRACTS.md §8.1 + §8.3):
 *
 *   GET  <portal>/internal/listings?status=&q=&page=&limit=        → {listings,total,page,limit}
 *   GET  <portal>/internal/listings/:id                            → {listing} with photos, amenities, history
 *   POST <portal>/internal/listings/:id/transition {to,reason,by}  → {ok,from,to,listing,status_history,event_id}
 *   X-Internal-Token: <CF_INTERNAL_SECRET>, X-Acting-User: <reviewer id> (§8)
 *
 * It is deliberately narrower than staff's gateway. MarketGateway carried a transitional read-through
 * (`LegacyMarketSource`, CF_MARKET_SOURCE=db|both) because staff's desk predated portal's /internal API; ops
 * never had that source and §8.1 has shipped, so there is no second implementation of the listing lifecycle to
 * drift here (that is exactly the reason §8.3 gave portal the write). A portal that is down or has no endpoint
 * fails as 503 `service_unavailable`, which App renders as the honest unavailable page.
 *
 * Every row is normalised into the shape `views/review_*.ejs` reads, so a listing whose reply omits a column
 * costs an empty cell rather than a thrown template error — the same guarantee staff's rows relied on.
 *
 * `photo()` is the media rule staff kept in `core/MediaUrl.js`: portal serves the files (§7) and §8.1 puts an
 * absolute url next to every path, so an url passes through untouched and a bare path is hung off the portal
 * origin. It lives here because the two are the same contract — a listing field and how to read it.
 */
class PortalClient {
  constructor({ config, logger, http = null }) {
    this.config = config;
    this.logger = logger;
    /**
     * `portalApi` is read first so an operator can point the internal calls at loopback (the shape staff used:
     * `CF_MARKET=http://127.0.0.1:3100`) without changing the public origin `portalUrl` names in member links.
     * Config.js publishes only `portalUrl` today, so that is the working default.
     */
    this.baseUrl = String(config.portalApi || config.portalUrl || '').replace(/\/+$/, '');
    this.mediaBase = String(config.mediaBaseUrl || this.baseUrl).replace(/\/+$/, '');
    this.http = http || new HttpClient({
      baseUrl: this.baseUrl,
      name: 'portal',
      timeoutMs: config.peerTimeoutMs,
      logger,
      threshold: config.breakerThreshold,
      openMs: config.breakerOpenMs,
    });
    this.counts = { api: 0 };
  }

  headers(actorId = null) {
    const out = { 'X-Internal-Token': this.config.internalSecret };
    // §8: portal logs the actor on listings.status_history, so a listing that moved without a named reviewer
    // cannot be written through this client.
    if (actorId) out['X-Acting-User'] = String(actorId);
    return out;
  }

  /**
   * Unpack a portal reply the way staff's gateway did: a JSON error body is the peer's own sentence, and the
   * status decides whether it is a conflict, an upstream failure or a field error worth showing.
   * @returns {object|null} null only for "the row is not there" (portal's own 404 `not_found`)
   */
  #unwrap({ status, data }, path) {
    if (status === 404 || status === 405) {
      const code = (data && data.error && data.error.code) || '';
      // A portal that answers with its not_found code has the endpoint and lacks the row; a bare 404/405 means
      // the desk in front of us serves no /internal API, which is a configuration fault, not a missing listing.
      if (code === 'not_found') return null;
      throw HttpError.unavailable(`The portal desk serves no ${path} (CONTRACTS §8.1)`, { peer: 'portal', status });
    }
    if (status >= 400) {
      const message = (data && data.error && data.error.message) || `portal replied ${status}`;
      const code = (data && data.error && data.error.code) || `http_${status}`;
      if (status === 409) throw HttpError.conflict(code, message);
      if (status >= 500) throw HttpError.badGateway(message, { code, peer: 'portal' });
      // A 422's details are the field messages; dropping them would leave a reviewer one opaque bullet.
      const details = data && data.error && data.error.details;
      throw new HttpError(status, code, message,
        details && typeof details === 'object' && !Array.isArray(details) ? details : { peer: 'portal' });
    }
    return data;
  }

  // ------------------------------------------------------------------- reads

  /**
   * @param {{status?:string,q?:string,page?:number,limit?:number}} filters
   * @returns {Promise<{listings:Array,total:number,page:number,offset:number,source:string}>}
   */
  async list({ status = 'submitted', q = '', page = 1, limit = 50 } = {}) {
    const pg = Math.max(1, Number(page) || 1);
    const per = Math.max(1, Number(limit) || 50);
    const offset = (pg - 1) * per;
    const path = '/internal/listings';
    const reply = await this.http.get(path, this.headers(), {
      query: { status, q, page: pg, limit: per },
    }).catch((err) => {
      throw this.#unreachable(path, err);
    });
    const data = this.#unwrap(reply, path);
    if (!data) throw HttpError.unavailable(`The portal desk serves no ${path} (CONTRACTS §8.1)`, { peer: 'portal' });
    this.counts.api += 1;
    const rows = (data.listings || data.results || []).map((row) => this.normalise(row));
    return {
      listings: rows,
      total: Number(data.total ?? rows.length + offset) || rows.length + offset,
      page: pg,
      offset,
      source: 'portal-api',
    };
  }

  /**
   * One listing, as a moderation snapshot.
   * @returns {Promise<object|null>} null when portal has no row with that id (the service turns that into 404)
   */
  async detail(id) {
    const path = `/internal/listings/${encodeURIComponent(String(id))}`;
    const reply = await this.http.get(path, this.headers())
      .catch((err) => { throw this.#unreachable(path, err); });
    const data = this.#unwrap(reply, path);
    if (!data) return null;
    this.counts.api += 1;
    return this.normaliseDetail(data.listing || data);
  }

  // ------------------------------------------------------------------ writes

  /**
   * §8.3 — the only listing write this console makes. Portal owns the row and guards the from-state, so a
   * transition it refuses comes back as 409 and nothing here invents a second lifecycle.
   * @returns {Promise<{ok:boolean,from:string,status:string,history:object,event:object,snapshot:object,source:string}>}
   */
  async transition(id, { to, reason, by }) {
    const path = `/internal/listings/${encodeURIComponent(String(id))}/transition`;
    const reply = await this.http.post(path, { to, reason, by: Number(by) }, this.headers(by))
      .catch((err) => { throw this.#unreachable(path, err); });
    const data = this.#unwrap(reply, path);
    if (!data) throw HttpError.unavailable(`Portal serves no ${path} (CONTRACTS §8.3)`, { peer: 'portal' });
    this.counts.api += 1;
    const listing = data.listing || data;
    return {
      ok: true,
      from: data.from || data.from_status || listing.from_status || 'submitted',
      status: listing.status || data.to || to,
      history: data.status_history || data.history || listing.status_history || null,
      event: data.event || (data.event_id ? { id: data.event_id } : null),
      snapshot: listing,
      source: 'portal-api',
    };
  }

  /** A transport failure or an open breaker: 503 with the peer named, never a stack the reviewer cannot read. */
  #unreachable(path, err) {
    if (err instanceof HttpError) return err;
    this.logger.warn(`portal ${path} failed: ${err.message}`);
    return HttpError.unavailable(`The listing service is not reachable (${err.message})`, { peer: 'portal' });
  }

  // -------------------------------------------------------------- normalising

  /** One listing row, in the shape the review views read (ported from staff's gateway unchanged). */
  normalise(row) {
    const bool = (v) => v === true || v === 1 || v === 't';
    const type = row.type || row.taxonomy_type || {};
    const category = row.category || row.taxonomy_category || type.category || {};
    const photos = Array.isArray(row.photos) ? row.photos : [];
    const cover = row.cover_photo || (photos.length ? photos[0] : null);
    const pathOf = (p) => (typeof p === 'string' ? p : (p && (p.path || p.url)) || '');
    return {
      id: String(row.id),
      title: String(row.title || ''),
      description: String(row.description || ''),
      address: String(row.address || ''),
      city: String(row.city || ''),
      lat: row.lat === null || row.lat === undefined ? null : Number(row.lat),
      lng: row.lng === null || row.lng === undefined ? null : Number(row.lng),
      capacity: Number(row.capacity) || 0,
      rooms: Number(row.rooms) || 0,
      bathrooms: Number(row.bathrooms) || 0,
      area_sqm: row.area_sqm === null || row.area_sqm === undefined ? null : Number(row.area_sqm),
      rent_zar: Number(row.rent_zar) || 0,
      deposit_zar: Number(row.deposit_zar) || 0,
      period: String(row.period || 'month'),
      min_lease_months: Number(row.min_lease_months) || 0,
      available_from: row.available_from || null,
      available_to: row.available_to || null,
      status: String(row.status || ''),
      reject_reason: row.reject_reason ? String(row.reject_reason) : '',
      created_at: row.created_at || null,
      updated_at: row.updated_at || null,
      submitted_at: row.submitted_at || row.updated_at || null,
      type_name: row.type_name || type.name || '',
      type_slug: row.type_slug || type.slug || '',
      type_description: row.type_description || type.description || '',
      category_name: row.category_name || category.name || '',
      category_slug: row.category_slug || category.slug || '',
      landlord_id: row.landlord_id === null || row.landlord_id === undefined || row.landlord_id === ''
        ? null : String(row.landlord_id),
      photo_count: Number(row.photo_count ?? (photos.length || 0)),
      cover_path: row.cover_path || pathOf(cover),
      // §8.1: portal's own absolute url is what loads; the path is only its fallback.
      cover_url: row.cover_url || ((cover && typeof cover === 'object' && cover.url) || ''),
      photos,
      amenities: Array.isArray(row.amenities) ? row.amenities : [],
      history: Array.isArray(row.status_history) ? row.status_history : (Array.isArray(row.history) ? row.history : []),
      taken_down_by: row.taken_down_by === null || row.taken_down_by === undefined || row.taken_down_by === ''
        ? null : String(row.taken_down_by),
      has_landlord_email: bool(row.has_landlord_email),
      source: row.source || (row._source || ''),
    };
  }

  normaliseDetail(row) {
    const base = this.normalise({ ...row, photos: row.photos || [] });
    return {
      ...base,
      photos: (row.photos || []).map((photo) => (typeof photo === 'string'
        ? { id: null, path: photo, url: '', position: 0 }
        : {
          id: photo.id ?? null,
          path: photo.path || photo.url || '',
          url: photo.url || '',
          position: Number(photo.position) || 0,
        })),
      amenities: (row.amenities || []).map((a) => (typeof a === 'string'
        ? { id: null, slug: a, name: a }
        : { id: a.id ?? null, slug: a.slug || '', name: a.name || a.slug || '' })),
      history: (row.history || []).map((h) => ({
        id: h.id ?? null,
        from_status: h.from_status || '',
        to_status: h.to_status || '',
        reason: h.reason || '',
        by_user_id: h.by_user_id === null || h.by_user_id === undefined ? null : String(h.by_user_id),
        at: h.at || h.created_at || null,
      })),
    };
  }

  /**
   * listings.listing_photo.path → the URL that loads (CONTRACTS §7: the files live on portal).
   * An absolute url from §8.1 passes through; a bare filename keeps portal's `photos/` prefix rule.
   */
  photo(dbPath) {
    const raw = String(dbPath || '').trim();
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw)) return raw;
    const cleaned = raw.replace(/^\/+/, '');
    const relative = /^photos\//i.test(cleaned) ? cleaned : `photos/${cleaned}`;
    return `${this.mediaBase}/media/${relative}`;
  }

  snapshot() {
    return {
      peer: 'portal',
      base: this.baseUrl,
      ...(this.http.snapshot ? this.http.snapshot() : {}),
      counts: { ...this.counts },
    };
  }
}

module.exports = { PortalClient };
