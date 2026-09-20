'use strict';
const { Controller } = require('./Controller');
const { HttpError } = require('../core/HttpError');
const { ListingController } = require('./ListingController');

/**
 * Server-rendered pages (FB Business-Manager layout: navbar + left sidebar + card content).
 * All of these are landlord-only; SessionAuth has already put a verified user on req.user.
 */
class PageController extends Controller {
  /** GET / — stat cards, recent applications, quick create button. */
  async dashboard(req, res) {
    const me = this.user(req);
    const summary = await this.dashboardService.summary(me.id);
    res.render('dashboard', { title: 'Dashboard', summary, active: 'dashboard' });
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

  /** GET /listings/new — two-step category -> type picker + amenity chips. */
  async newListing(req, res) {
    const tree = await this.taxonomyService.tree();
    res.render('listing-form', {
      title: 'New listing',
      heading: 'Create a listing',
      listing: null,
      values: { amenities: [], period: 'month' },
      errors: {},
      formAction: '/listings',
      tree,
      maxPhotos: this.config.uploads.maxPerListing,
      active: 'new',
    });
  }

  /** GET /listings/:id/edit — same form, prefilled; allowed in any status (staff resets rejected). */
  async editListing(req, res) {
    const me = this.user(req);
    const listingId = Controller.requireId(req.params.id);
    const listing = await this.listingService.get(me.id, listingId);
    const slugs = await this.taxonomyService.slugsForListing(listingId);
    const [tree, photos] = await Promise.all([
      this.taxonomyService.tree(),
      this.photoService.listForListing(me.id, listingId),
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
}

module.exports = { PageController };
