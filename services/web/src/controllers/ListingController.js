'use strict';

const Controller = require('./Controller');
const Budget = require('../models/Budget');
const HttpError = require('../core/HttpError');
const RoleGate = require('../middleware/RoleGate');

/**
 * ListingController — the listing detail page plus both spellings of "apply".
 *
 * `applyApi` is the fetch() endpoint (JSON in / JSON out, 409 on a double
 * apply); `applyForm` is the no-JavaScript fallback of the same form: it posts
 * urlencoded, then answers with a redirect + flash like every other page POST.
 * Applying is gated to verified seekers (CONTRACTS §2) by RoleGate on the route
 * and re-checked here so the rule cannot be bypassed by a new route.
 */
class ListingController extends Controller {
  /** @param {{listingService, applicationService, conversationService}} deps */
  constructor(deps) {
    super(deps);
    this.listings = deps.listingService;
    this.applications = deps.applicationService;
    this.conversations = deps.conversationService;
  }

  static id(req) {
    const id = Controller.idParam(req.params.id);
    if (!id) throw HttpError.notFound('That listing does not exist.');
    return id;
  }

  async index(req, res) {
    const id = ListingController.id(req);
    const { listing, fixtures } = await this.listings.findViewable(id);

    const [myApplication, similar] = await Promise.all([
      req.user ? this.applications.forListing(id, req.user.id).catch(() => null) : null,
      this.listings.similar(listing, { limit: 4 }),
    ]);

    await this.applications.attachStatuses(similar, req.user);

    // The card asks the question apply() enforces, so a seeker with an empty profile
    // is sent to it instead of invited to fill a form that can only be refused.
    // Nobody else pays for the round trip to the identity service.
    const applyGate = req.user && req.user.canApply && !myApplication
      ? await this.applications.gateFor(req.user, this.cookieHeader(req))
      : null;

    return this.render(req, res, 'listing', {
      title: `${listing.title} — ${listing.city || 'AccoFinder'}`,
      description: `${listing.priceLabel} · ${listing.typeLabel} in ${listing.city || 'South Africa'}. ${listing.description.slice(0, 140)}`,
      canonical: `${this.config.publicUrl}/listing/${listing.id}`,
      activeNav: 'find',
      listing,
      similar,
      myApplication,
      applyGate,
      fixturesActive: Boolean(fixtures && this.config.fixturesEnabled),
      budgets: Budget.chips(),
      scripts: ['bell.js', 'forms.js', 'gallery.js', 'cards.js'],
    });
  }

  /** POST /api/listings/:id/apply — called by public/js/forms.js. */
  async applyApi(req, res) {
    const user = RoleGate.requireVerifiedSeeker(req.user);
    const id = ListingController.id(req);
    const { application } = await this.applications.apply({
      listingId: id, user, body: req.body || {}, cookie: this.cookieHeader(req),
    });

    return this.json(res, {
      application: application.toJSON(),
      status: application.status,
      status_url: `/applications/${application.id}`,
      redirect_url: '/applications',
      fixture: application.isFixture || undefined,
    }, 201);
  }

  /** POST /listing/:id/apply — the <form> fallback when fetch() is unavailable. */
  async applyForm(req, res) {
    const id = ListingController.id(req);
    try {
      const user = RoleGate.requireVerifiedSeeker(req.user);
      await this.applications.apply({
        listingId: id, user, body: req.body || {}, cookie: this.cookieHeader(req),
      });
      req.flash('success', 'Application sent — the landlord will see it in their portal.');
      return res.redirect(Controller.safeNext(req.body && req.body.next, '/applications'));
    } catch (err) {
      if (err instanceof HttpError && err.code === 'profile_incomplete') {
        const missing = err.details && err.details.missing_labels && err.details.missing_labels.length
          ? ` Still needed: ${err.details.missing_labels.join(', ')}.`
          : '';
        req.flash('error', `Your profile is not ready to apply with.${missing} Nothing was sent.`);
        return res.redirect('/profile');
      }
      if (err instanceof HttpError && err.status === 409) {
        req.flash('info', 'You have already applied for this listing.');
        return res.redirect(`/listing/${id}`);
      }
      if (err instanceof HttpError && err.status === 400) {
        const flat = err.details ? Object.values(err.details).join(' ') : err.message;
        req.flash('error', flat || 'Please fill in the form correctly.');
        return res.redirect(`/listing/${id}`);
      }
      // A refused identity grant means nothing was filed, so say so and keep the form.
      if (err instanceof HttpError && err.status === 502) {
        req.flash('error', `${err.message} Nothing was sent — try again in a moment.`);
        return res.redirect(`/listing/${id}`);
      }
      throw err; // 401/403 keep going to the error handler or RoleGate
    }
  }

  /** POST /api/listings/bulk-apply — one set of answers, several chosen listings. */
  async bulkApplyApi(req, res) {
    const user = RoleGate.requireVerifiedSeeker(req.user);
    const body = req.body || {};
    const reply = await this.applications.applyMany({
      listingIds: ListingController.ids(body), user, body, cookie: this.cookieHeader(req),
    });

    return this.json(res, {
      ...reply,
      redirect_url: '/applications',
      profile_url: '/profile',
    }, reply.applied > 0 ? 201 : 200);
  }

  /** POST /bulk-apply — the <form> fallback on the search results page. */
  async bulkApplyForm(req, res) {
    const body = req.body || {};
    const ids = ListingController.ids(body);
    const back = Controller.safeNext(body.next, '/search');
    try {
      const user = RoleGate.requireVerifiedSeeker(req.user);
      const reply = await this.applications.applyMany({
        listingIds: ids, user, body, cookie: this.cookieHeader(req),
      });
      const skipped = reply.results.length - reply.applied;
      req.flash('success', `${reply.applied} ${reply.applied === 1 ? 'application' : 'applications'} sent${
        skipped ? ` — ${skipped} already applied to or gone.` : '.'} The landlords will see them in their portal.`);
      return res.redirect('/applications');
    } catch (err) {
      if (err instanceof HttpError && err.code === 'profile_incomplete') {
        const missing = err.details && err.details.missing_labels && err.details.missing_labels.length
          ? ` Still needed: ${err.details.missing_labels.join(', ')}.`
          : '';
        req.flash('error', `Your profile is not ready to apply with.${missing} Nothing was sent.`);
        return res.redirect('/profile');
      }
      if (err instanceof HttpError && (err.status === 400 || err.status === 502)) {
        const flat = err.details ? Object.values(err.details).join(' ') : err.message;
        req.flash('error', `${flat || 'Check the form.'} Nothing was sent.`);
        return res.redirect(back);
      }
      throw err;
    }
  }

  /** `listing_ids` from a JSON body, a repeated form field, or one comma-separated string. */
  static ids(body = {}) {
    const raw = body.listing_ids !== undefined ? body.listing_ids : body.listingIds;
    const list = Array.isArray(raw) ? raw : String(raw ?? '').split(',');
    return list.map((value) => Number(value)).filter((value) => Number.isInteger(value) && value > 0);
  }

  /** GET /listing/:id/report — stub only, by design. */
  async report(req, res) {
    const id = ListingController.id(req);
    let listing = null;
    try {
      listing = (await this.listings.findViewable(id)).listing;
    } catch {
      listing = null; // reporting a gone listing still gets the stub page
    }
    return this.render(req, res, 'report', {
      title: 'Report a listing — AccoFinder',
      description: 'Report a listing to the AccoFinder review team.',
      activeNav: 'find',
      listing,
      listingId: id,
      staffUrl: this.config.staffUrl,
      scripts: ['bell.js', 'forms.js'],
    });
  }

  /** GET /listing/:id/message — open (or reuse) the chat thread, then hand off. */
  async message(req, res) {
    const user = RoleGate.requireUser(req.user);
    const id = ListingController.id(req);
    const conversation = await this.conversations.openForListing({ listingId: id, user, req });
    if (!conversation.isOpenable) {
      throw new HttpError(502, 'chat_bad_response', 'Chat service replied without a conversation id.');
    }
    return res.redirect(302, this.conversations.conversationUrl(conversation));
  }
}

module.exports = ListingController;
