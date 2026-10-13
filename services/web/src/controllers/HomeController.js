'use strict';

const Controller = require('./Controller');
const Budget = require('../models/Budget');

/**
 * HomeController — the three column landing page from the hi-fi screens: left rail
 * (area select, browse-by-type counts, budget chips), centre feed (composer card,
 * then live listings as Facebook-style post cards), right rail (verify prompt,
 * people you may know, your applications, recent searches).
 */
class HomeController extends Controller {
  /** @param {{listingService, applicationService, issueService}} deps */
  constructor(deps) {
    super(deps);
    this.listings = deps.listingService;
    this.applications = deps.applicationService;
    this.issues = deps.issueService;
    this.feedLimit = 24;
  }

  async index(req, res) {
    const page = Controller.intParam(req.query.page, { min: 1, max: 50 }) || 1;
    const { items, pagination, fixtures } = await this.listings.feed({ limit: this.feedLimit, page });
    await this.applications.attachStatuses(items, req.user);

    const [cities, browseTypes, composer, myApplications] = await Promise.all([
      this.listings.cities(8),
      this.listings.typeCounts(6),
      req.user && req.user.isSeeker
        ? this.issues.available(req.user)
        : Promise.resolve({ tenancies: [], categories: [], providerOk: true }),
      // The rail's "Your applications" — the same rows /applications lists, newest three.
      req.user ? this.applications.listForUser(req.user.id).catch(() => []) : Promise.resolve([]),
    ]);

    // "People you may know" has no table behind it (no follows, no friend graph, and
    // web may not read account.* by SQL). The landlords already hydrated on this
    // page are real people we are allowed to show, so the rail lists those.
    const seen = new Set();
    const people = [];
    for (const item of items) {
      const person = item.landlord;
      if (!person || !person.fullName || seen.has(person.id)) continue;
      if (req.user && String(person.id) === String(req.user.id)) continue;
      seen.add(person.id);
      people.push({
        id: person.id,
        name: person.fullName,
        city: person.city || item.city || '',
        seed: person.avatarSeed || person.fullName,
        roleWord: person.roleWord,
      });
      if (people.length === 3) break;
    }

    return this.render(req, res, 'home', {
      title: 'AccoFinder — find a room, flat or house to rent',
      description: 'Live long-term rentals across South Africa: filter by budget, category and city, then apply and chat in one place.',
      activeNav: 'find',
      listings: items,
      pagination,
      fixturesActive: Boolean(fixtures && this.config.fixturesEnabled),
      browseTypes,
      composer,
      myApplications: myApplications.slice(0, 3),
      suggestedPeople: people,
      budgets: Budget.chips(),
      budgetSlug: Budget.matchSlug(req.query.min, req.query.max),
      cities,
      query: req.query || {},
      scripts: ['feed.js', 'cards.js', 'composer.js'],
    });
  }
}

module.exports = HomeController;
