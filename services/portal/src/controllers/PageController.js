'use strict';
const { Controller } = require('./Controller');
const { HttpError } = require('../core/HttpError');
const { ListingController } = require('./ListingController');
const { AvailabilityService } = require('../services/AvailabilityService');

/**
 * Server-rendered pages (FB Business-Manager layout: navbar + left sidebar + card content).
 * All of these are landlord-only; SessionAuth has already put a verified user on req.user.
 */
class PageController extends Controller {
  /** GET / — stat cards, recent applications, quick create button. */
  async dashboard(req, res) {
    const me = this.user(req);
    // The inbox is chat's answer, not this service's: conversations and unread counts are
    // read with the landlord's own cookie, and a failing chat leaves the card saying so.
    const [summary, inbox, attention] = await Promise.all([
      this.dashboardService.summary(me.id),
      this.chatService.inbox(req.headers.cookie, me.id),
      this.attentionService.forLandlord(me.id),
    ]);
    res.render('dashboard', { title: 'Dashboard', summary, inbox, attention, active: 'dashboard' });
  }

  /**
   * GET /api/dashboard — the same attention numbers L1's band renders, without the HTML.
   * "Waiting more than 3 days" is a platform rule counted in DashboardService; a phone that
   * subtracted dates itself would be a second implementation, and the two would drift.
   */
  async apiDashboard(req, res) {
    const me = this.user(req);
    const [s, ops] = await Promise.all([
      this.dashboardService.summary(me.id),
      this.attentionService.forLandlord(me.id),
    ]);
    this.done(req, res, {
      json: {
        statuses: s.statuses,
        applications: s.applications,
        attention: s.attention,
        operations: PageController.operationsJson(ops),
        cards: s.cards.map(({ key, label, value, hint }) => ({ key, label, value, hint })),
        portfolio: s.portfolio
          ? { totals: s.portfolio.totals, waiting: s.portfolio.waiting, stale: s.portfolio.stale }
          : null,
      },
    });
  }

  /**
   * The operations read as a phone (or an assistant) receives it: the ordered band, the money totals,
   * the leases with their days left, and maintenance counted by the move it waits for. The preview
   * lists are trimmed — an API that ships a host's whole request history to draw four rows is the
   * same mistake as a page that queries it.
   */
  static operationsJson(ops) {
    return {
      today: ops.today,
      needs_you: ops.needs_you,
      items: ops.items.map(({ key, count, noun, detail, href, tone }) => ({ key, count, noun, detail, href, tone: tone || null })),
      applications: ops.applications,
      rent: {
        available: ops.rent.available,
        problem: ops.rent.problem,
        outstanding_cents: ops.rent.outstanding_cents,
        overdue_cents: ops.rent.overdue_cents,
        owing_stays: ops.rent.owing_stays,
        overdue_stays: ops.rent.overdue_stays,
        partial_stays: ops.rent.partial_stays,
        top: ops.rent.top,
        leases: ops.rent.leases,
      },
      maintenance: {
        available: ops.maintenance.available,
        problem: ops.maintenance.problem,
        open_count: ops.maintenance.open_count,
        pending: ops.maintenance.pending,
        approved: ops.maintenance.approved,
        completed: ops.maintenance.completed,
        active: ops.maintenance.active,
      },
      questions: {
        available: ops.questions.available,
        problem: ops.questions.problem,
        unanswered: ops.questions.unanswered,
        questions: ops.questions.questions,
        href: ops.questions.href,
      },
    };
  }

  /** GET /listings — own listings with status pill, price, city and lifecycle actions. */
  async listings(req, res) {
    const me = this.user(req);
    const status = String(req.query.status || '');
    if (status && !this.LISTING_STATUSES.includes(status)) throw HttpError.badRequest(`Unknown status ${status}`);
    const rows = await this.listingService.list(me.id, { status: status || null });
    res.render('listings', {
      title: 'Listings',
      listings: rows,
      status: status || 'all',
      statuses: this.LISTING_STATUSES,
      active: 'listings',
    });
  }

  /**
   * GET /listings/new — two-step category -> type picker + amenity chips.
   *
   * `?property_id=` arrives from L2's `Add a unit` and L3's `Save and add the first unit`, and the
   * building is only preselected if it is one of this landlord's own — a guessed id opens the form
   * unassigned rather than erroring on a page that has not been filled in yet.
   */
  async newListing(req, res) {
    const me = this.user(req);
    const tree = await this.taxonomyService.tree();
    const extras = await ListingController.formExtras(this, me.id);
    const asked = Controller.id(req.query.property_id);
    const chosen = asked && extras.properties.some((p) => Controller.sameId(p.id, asked)) ? asked : null;
    res.render('listing-form', {
      title: 'New listing',
      heading: 'Create a listing',
      listing: null,
      values: { amenities: [], period: 'month', property_id: chosen ? String(chosen) : '' },
      errors: {},
      formAction: '/listings',
      tree,
      maxPhotos: this.config.uploads.maxPerListing,
      active: 'new',
      ...extras,
    });
  }

  /** GET /listings/:id/edit — same form, prefilled; allowed in any status (staff resets rejected). */
  async editListing(req, res) {
    const me = this.user(req);
    const listingId = Controller.requireId(req.params.id);
    const listing = await this.listingService.get(me.id, listingId);
    const slugs = await this.taxonomyService.slugsForListing(listingId);
    const [tree, photos, extras] = await Promise.all([
      this.taxonomyService.tree(),
      this.photoService.listForListing(me.id, listingId),
      ListingController.formExtras(this, me.id, listingId),
    ]);
    res.render('listing-form', {
      title: `Edit — ${listing.title}`,
      heading: 'Edit listing',
      listing,
      values: { ...ListingController.formToPayload(listing), amenities: slugs },
      errors: {},
      formAction: `/listings/${listingId}/save`,
      tree,
      photos,
      maxPhotos: this.config.uploads.maxPerListing,
      active: 'listings',
      ...extras,
    });
  }

  /** GET /listings/:id/photos — grid + multiple upload. */
  async photos(req, res) {
    const me = this.user(req);
    const listingId = Controller.requireId(req.params.id);
    const listing = await this.listingService.get(me.id, listingId);
    const rows = await this.photoService.listForListing(me.id, listingId);
    res.render('photos', {
      title: `Photos — ${listing.title}`,
      listing,
      photos: rows,
      missing: await this.listingService.readiness(me.id, listingId),
      maxPhotos: this.config.uploads.maxPerListing,
      remaining: Math.max(0, this.config.uploads.maxPerListing - rows.length),
      history: await this.listingService.history(me.id, listingId),
      active: 'listings',
    });
  }

  /** GET /applications — every own listing with its applicant rows and decision actions. */
  async applications(req, res) {
    const me = this.user(req);
    const status = String(req.query.status || '');
    const listingId = Controller.id(req.query.listing);
    const { groups, total } = await this.applicationService.groupedForLandlord(me.id, {
      status: status || null,
      listingId,
    });
    let listings = await this.listingService.list(me.id);
    if (listingId) listings = listings.filter((row) => Controller.sameId(row.id, listingId));

    // ?identity=7 is the no-JavaScript reveal: the details come from the identity
    // service over HTTP, never from this database, and only for the one row asked for.
    const identityId = Controller.id(req.query.identity);
    const identity = identityId
      ? await this.applicationService.identityFor(me.id, identityId, req.headers.cookie)
      : null;

    res.render('applications', {
      title: 'Applications',
      groups,
      total,
      listings,
      identity,
      status: status || 'all',
      listingFilter: listingId ? String(listingId) : 'all',
      applicationStatuses: ['pending', 'accepted', 'declined', 'withdrawn'],
      active: 'applications',
    });
  }

  /**
   * GET /applications/:id — L7, the one application on its own page.
   *
   * Two things the list cannot show at once and this page exists for: which unit and building the
   * applicant chose, and what this landlord's own calendar says about the day they asked to move
   * in. The rental details stay behind the applicant's disclosure token exactly as they were on the
   * list — `?identity=<this id>` only, and nothing here adds a field.
   */
  async application(req, res) {
    const me = this.user(req);
    const applicationId = Controller.requireId(req.params.id);
    const application = await this.applicationService.get(me.id, applicationId);
    const calendar = await this.availabilityService.show(me.id, application.listing_id);
    // A grant for a different application is ignored rather than revealed on this page.
    const reveal = Controller.id(req.query.identity) === applicationId;
    const identity = reveal
      ? await this.applicationService.identityFor(me.id, applicationId, req.headers.cookie)
      : null;
    /* Accepting places the applicant, so a pending row's form has to show which bed that will be.
       The same view `allocate()` reads: a bed listed here as free is one the accept will take. */
    const beds = application.status === 'pending' && this.housingService
      ? await this.housingService.beds(me, application.listing_id)
      : [];
    /* What other hosts already know about this person: their stays elsewhere and the reviews left
       about them. Read before the decision, which is the whole point of the feature — a host should
       not discover a bad resident after accepting them. */
    const reputation = this.housingService
      ? await this.housingService.reputation(application.applicant_id)
      : { stays: [], reviews: [], average: null, count: 0 };
    res.render('application', {
      title: `Application — ${application.applicant_name}`,
      application,
      beds,
      freeBeds: beds.filter((bed) => bed.state === 'available'),
      unit: calendar.listing,
      today: calendar.today,
      next_free: calendar.next_free,
      move_in: AvailabilityService.moveInOnCalendar(
        AvailabilityService.iso(application.move_in_date), calendar.blocks, calendar.today,
      ),
      identity,
      reputation,
      active: 'applications',
    });
  }
}

module.exports = { PageController };
