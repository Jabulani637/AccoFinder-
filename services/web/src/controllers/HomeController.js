'use strict';

const Controller = require('./Controller');
const Budget = require('../models/Budget');

/**
 * HomeController — the Facebook.com-style three column landing page:
 * left rail (search box, category quick-links, budget chips), centre feed opening
 * with the issue-report composer and continuing with live listings as cards that
 * carry an Apply / View / Share action row, right rail (flatmates stub, recent
 * searches).
 */
class HomeController extends Controller {
  /** @param {{listingService, applicationService, taxonomyService, issueService}} deps */
  constructor(deps) {
    super(deps);
    this.listings = deps.listingService;
    this.applications = deps.applicationService;
    this.taxonomy = deps.taxonomyService;
    this.issues = deps.issueService;
    this.feedLimit = 24;
  }

  async index(req, res) {
    const page = Controller.intParam(req.query.page, { min: 1, max: 50 }) || 1;
    const { items, pagination, fixtures } = await this.listings.feed({ limit: this.feedLimit, page });
    await this.applications.attachStatuses(items, req.user);

    const [tree, cities, composer] = await Promise.all([
      this.taxonomy.load(),
      this.listings.cities(8),
      req.user && req.user.isSeeker
        ? this.issues.available(req.user)
        : Promise.resolve({ tenancies: [], categories: [], providerOk: true }),
    ]);

    return this.render(req, res, 'home', {
      title: 'AccoFinder — find a room, flat or house to rent',
      description: 'Live long-term rentals across South Africa: filter by budget, category and city, then apply and chat in one place.',
      activeNav: 'find',
      listings: items,
      pagination,
      fixturesActive: Boolean(fixtures && this.config.fixturesEnabled),
      featuredCategories: tree.categories.slice(0, 6),
      taxonomyReady: !tree.isEmpty,
      budgets: Budget.chips(),
      cities,
      searchPath: '/',
      composer,
      scripts: ['bell.js', 'feed.js', 'cards.js', 'composer.js'],
    });
  }
}

module.exports = HomeController;
