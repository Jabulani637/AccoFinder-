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
    this.demand = deps.demandService || null;
    // Brief §3's advertised price, asked once for the whole deck. Without it every card on this page
    // prints its asking rent, which is a true price and not a broken one — so it stays optional here too.
    this.promotions = deps.promotionService || null;
    this.feedLimit = 24;
  }

  async index(req, res) {
    const page = Controller.intParam(req.query.page, { min: 1, max: 50 }) || 1;
    const { items, pagination } = await this.listings.feed({ limit: this.feedLimit, page });
    await this.applications.attachStatuses(items, req.user);
    if (this.demand) await this.demand.decorate(items, req.user);
    if (this.promotions) await this.promotions.attach(items);

    const [cities, browseTypes, composer, myApplications] = await Promise.all([
      this.listings.cities(8),
      this.listings.typeCounts(6),
      // The composer reads the member's own tenancies, so the gate is "signed in" rather than "sorted as
      // a seeker": a member who has since been approved as a host or a provider still rents somewhere,
      // and still reports the burst geyser from the page they already use.
      req.user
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
      // Same predicate as the read above: the feed offers a heart only to the accounts whose
      // saves it would actually store. See SearchController for the fuller note.
      canSave: Boolean(this.demand && this.demand.canTrack(req.user)),
      savedReturn: Controller.safeNext(req.originalUrl, '/'),
      browseTypes,
      composer,
      myApplications: myApplications.slice(0, 3),
      suggestedPeople: people,
      budgets: Budget.chips(),
      budgetSlug: Budget.matchSlug(req.query.min, req.query.max),
      cities,
      query: req.query || {},
      scripts: ['feed.js', 'cards.js', 'composer.js', 'rating.js'],
    });
  }
}

module.exports = HomeController;
