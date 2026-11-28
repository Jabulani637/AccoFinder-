'use strict';

const Controller = require('./Controller');
const SearchQuery = require('../models/SearchQuery');
const Budget = require('../models/Budget');

/**
 * SearchController — the filtered results page (24 per page) plus the
 * `/search/latest` alias that simply reuses the home feed's query so a "latest"
 * link never needs its own code path.
 */
class SearchController extends Controller {
  /** @param {{listingService, applicationService, taxonomyService}} deps */
  constructor(deps) {
    super(deps);
    this.listings = deps.listingService;
    this.applications = deps.applicationService;
    this.taxonomy = deps.taxonomyService;
    // The heart on each card, read for the whole deck in one query (§6's save is a seeker's own state).
    this.demand = deps.demandService || null;
    // §3's discount too: one batch call for the page, so twenty-four cards do not ask twenty-four
    // questions and the price on a card is the price on the map popup beside it.
    this.promotions = deps.promotionService || null;
  }

  async index(req, res) {
    return this.results(req, res, req.query || {});
  }

  /** /search/latest — newest live listings, filters ignored on purpose. */
  async latest(req, res) {
    return this.results(req, res, {});
  }

  /** Shared render path for both entry points. @param {object} params raw query params */
  async results(req, res, params) {
    const search = new SearchQuery(params);
    await this.taxonomy.decorate(search);
    const { items, pagination, rents } = await this.listings.paginate(search);
    await this.applications.attachStatuses(items, req.user);
    if (this.demand) await this.demand.decorate(items, req.user);
    if (this.promotions) await this.promotions.attach(items);
    const cities = await this.listings.cities(24);
    // The rail's two data-driven groups: the types people actually list, and the
    // market's own rent range, so the price slider cannot offer an empty stretch.
    const [browseTypes, rentBounds] = await Promise.all([
      this.listings.typeCounts(6),
      this.listings.rentBounds(),
    ]);

    // "Apply to the ticked places" is offered on the same verdict the listing page uses,
    // and asked for the same people only — a public browse pays no identity round trip.
    const applyGate = req.user && req.user.canApply
      ? await this.applications.gateFor(req.user, this.cookieHeader(req))
      : null;

    return this.render(req, res, 'search', {
      title: `${search.describe()} — AccoFinder search`,
      description: 'Search live long-term rentals by category, property type, city and monthly rent.',
      activeNav: 'search',
      search,
      listings: items,
      pagination,
      rents,
      browseTypes,
      rentBounds,
      // The heart's own gate, computed once for the deck with the same predicate DemandService
      // uses to read and write, so a card never offers a press the service would refuse.
      canSave: Boolean(this.demand && this.demand.canTrack(req.user)),
      // A no-JS save comes back to the same filtered page, not to the listing: the seeker was
      // working through a list. safeNext is what keeps this to our own paths.
      savedReturn: Controller.safeNext(req.originalUrl, '/search'),
      applyGate,
      budgets: Budget.chips(),
      budgetSlug: Budget.matchSlug(search.min, search.max),
      cities,
      searchPath: '/search',
      query: search.asParams(),
      scripts: ['feed.js', 'cards.js', 'bulk-apply.js', 'map.js', 'places.js', 'find.js'],
    });
  }
}

module.exports = SearchController;
