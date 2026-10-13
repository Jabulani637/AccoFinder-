'use strict';

const Controller = require('./Controller');
const SearchQuery = require('../models/SearchQuery');
const HttpError = require('../core/HttpError');

/**
 * ApiListingController — the public JSON surface other services and the browser
 * consume (CONTRACTS §4): live listings only, same filter vocabulary as /search,
 * plus the taxonomy tree and the report-listing stub.
 */
class ApiListingController extends Controller {
  /** @param {{listingService, taxonomyService, applicationService}} deps */
  constructor(deps) {
    super(deps);
    this.listings = deps.listingService;
    this.taxonomy = deps.taxonomyService;
    this.applications = deps.applicationService;
  }

  /** §4 consumers render these, so the JSON says the same thing an <img src> would. */
  #payload(listing) {
    return { ...listing.toJSON(), photos: listing.photoRefs.map((ref) => this.urls.photo(ref)) };
  }

  /** GET /api/listings?cat=&type=&min=&max=&q=&city=&lease=&page= */
  async index(req, res) {
    const search = new SearchQuery(req.query);
    const { items, pagination, fixtures } = await this.listings.paginate(search);
    await this.applications.attachStatuses(items, req.user);
    return this.json(res, {
      listings: items.map((l) => this.#payload(l)),
      pagination: pagination.toJSON(),
      filters: {
        cat: search.cat || null, type: search.types.join(',') || null, q: search.term || null,
        city: search.city || null, min: search.min, max: search.max,
        lease: search.lease, capacity: search.capacity, rooms: search.rooms, sort: search.sort,
      },
      source: fixtures ? 'fixtures' : 'database',
    });
  }

  /** GET /api/listings/:id → {listing, my_application} */
  async show(req, res) {
    const id = Controller.idParam(req.params.id);
    if (!id) throw HttpError.notFound('That listing does not exist.');
    const { listing, fixtures } = await this.listings.findViewable(id);
    const mine = req.user ? await this.applications.forListing(id, req.user.id).catch(() => null) : null;
    return this.json(res, {
      listing: {
        ...this.#payload(listing),
        landlord: listing.landlord
          ? { id: listing.landlord.id, full_name: listing.landlord.fullName, role: listing.landlord.role }
          : null,
      },
      my_application: mine ? mine.toJSON() : null,
      source: fixtures ? 'fixtures' : 'database',
    });
  }

  /** GET /api/taxonomy → category→type tree. */
  async taxonomy(req, res) {
    const tree = await this.taxonomy.load({ refresh: req.query.refresh === '1' });
    return this.json(res, { ...tree.toJSON(), count: tree.categories.length });
  }

  /** POST /api/listings/:id/report — accepted, not stored (no moderation queue yet). */
  async report(req, res) {
    const id = Controller.idParam(req.params.id);
    if (!id) throw HttpError.notFound('That listing does not exist.');
    const reason = String((req.body && req.body.reason) || '').slice(0, 500);
    if (this.logger) this.logger.info('listing report (stub, not stored)', { listingId: id, reason: reason.slice(0, 80) });
    return this.json(res, { ok: true, stored: false, message: 'Thanks — reporting is a stub until the staff review queue is live.' });
  }
}

module.exports = ApiListingController;
