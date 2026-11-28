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
    this.demand = deps.demandService || null;
    // The same advertised price the HTML cards draw, attached before `toJSON()`, so a phone and a browser
    // cannot show a seeker two figures for one unit while a discount is running.
    this.promotions = deps.promotionService || null;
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
    if (this.demand) await this.demand.decorate(items, req.user);
    if (this.promotions) await this.promotions.attach(items);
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
    // The heart's state travels with the card and with the detail read alike, so a phone can draw a
    // filled save without asking the seeker to remember which places they pressed.
    if (this.demand) {
      await this.demand.decorate([listing], req.user);
    }
    if (this.promotions) await this.promotions.attachOne(listing);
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
    // The caller's text is not logged: it is free-form input and would let anyone write
    // arbitrary lines into the operator log. The listing id is what an operator can act on.
    if (this.logger) this.logger.info('listing report (stub, not stored)', { listingId: id });
    return this.json(res, { ok: true, stored: false, message: 'Thanks — reporting is a stub until the staff review queue is live.' });
  }
}

module.exports = ApiListingController;
