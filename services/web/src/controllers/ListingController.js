'use strict';

const Controller = require('./Controller');
const Budget = require('../models/Budget');
const HttpError = require('../core/HttpError');
const MapsController = require('./MapsController');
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
  /** @param {{listingService, applicationService, conversationService, nearbyCache, offerService, demandService}} deps */
  constructor(deps) {
    super(deps);
    this.listings = deps.listingService;
    this.applications = deps.applicationService;
    this.conversations = deps.conversationService;
    this.nearbyCache = deps.nearbyCache || null;
    // Hybrid pricing is a peer call, so it is optional here as well as in the rollout: a Kernel that
    // was not given one simply draws the fixed-price card.
    this.offers = deps.offerService || null;
    // Same for demand: without it the heart is not drawn and no view is counted, which is the state
    // this service was in before §6's table existed — not a broken page.
    this.demand = deps.demandService || null;
    // §3's discount, asked once for the page *and* its four similar cards together, so the figure in the
    // price block and the figure on the card below it are read from the same answer, on the same day.
    this.promotions = deps.promotionService || null;
    // Public questions under the listing. Optional like every peer here: a Kernel without one draws
    // the block empty rather than failing the page its price lives on.
    this.qa = deps.qaService || null;
  }

  static id(req) {
    const id = Controller.idParam(req.params.id);
    if (!id) throw HttpError.notFound('That listing does not exist.');
    return id;
  }

  /** Everything the detail page and the Details step both need, gathered once. */
  async detailData(req) {
    const id = ListingController.id(req);
    const { listing } = await this.listings.findViewable(id);

    const myApplication = req.user
      ? await this.applications.forListing(id, req.user.id).catch(() => null)
      : null;
    const similar = await this.listings.similar(listing, { limit: 4 });
    await this.applications.attachStatuses(similar, req.user);
    if (this.demand) await this.demand.decorate(similar, req.user);

    /* Brief §6's demand, recorded on the server rather than from a script tag: a page the seeker read
       is the event, and a browser that blocks JavaScript still reads a listing. It is counted here,
       where the row is already in hand, and `listing_demand_event`'s per-day unique clause is what
       makes "once per seeker per day" true — so `/listing/:id/apply` re-entering this method the same
       afternoon writes nothing, and a refresh is not a second interested person.
       The seeker's own save is read in the same breath, so the heart on this page and the heart on the
       four cards below it cannot answer two different questions. */
    if (this.demand) {
      await this.demand.recordView(listing, req.user);
      listing.saved = await this.demand.isSaved(listing, req.user);
    }
    // One batch for the page and its recommendations, rather than a single read and a batch: the same
    // answer covers both, and §6's "one price at a time" is a promise about a page, not about a card.
    if (this.promotions) await this.promotions.attach([listing, ...similar]);

    /* The public questions and comments, read with the page rather than filled in after it: what other
       seekers already asked is part of what this visitor is weighing, and an empty box that arrives
       late reads as a part of the page that is not working. A failure is the block's own sentence —
       the price, photos and apply button must not depend on the margin notes. */
    const qa = this.qa
      ? await this.qa.view(listing, req.user)
      : { available: false, threads: [], count: 0, canAsk: false, canReply: false, problem: 'questions are not configured' };

    // The card asks the question apply() enforces, so a seeker with an empty profile
    // is sent to it instead of invited to fill a form that can only be refused.
    // Nobody else pays for the round trip to the identity service.
    const applyGate = req.user && req.user.canApply && !myApplication
      ? await this.applications.gateFor(req.user, this.cookieHeader(req))
      : null;

    // The sheet only earns an `open` state when it genuinely holds a submittable form — and a room
    // with no free bed has nothing to apply into, so occupancy is part of the same question. The
    // bed is placed at acceptance, so an application to a full room could only be refused later.
    const canApplyNow = Boolean(req.user && req.user.canApply && !myApplication && listing.isOpen
      && (!applyGate || applyGate.ready));

    /* Amenities come from the day's stored sweep, never from a vendor call inside a page
       render: five buckets is twenty geocoder queries at one per second, which is a loading
       spinner a seeker would never accept. With no stored row the panel is filled by the
       browser through /api/maps/listings/:id/nearby, which writes it for the next visitor. */
    let nearby = null;
    if (listing.hasCoordinates && this.nearbyCache) {
      const hit = await this.nearbyCache.read(listing.id);
      if (hit && MapsController.sameSweep(hit.payload, {
        centre: listing.mapCoordinates,
        buckets: MapsController.DEFAULT_BUCKETS, radius_km: MapsController.NEARBY_RADIUS_KM,
      })) nearby = hit.payload;
    }
    if (nearby) listing.nearby = nearby.nearby || [];

    /* Hybrid pricing, §2's "Apply at the listed price or Make an offer".
       The row already says which of the two a seeker can press — `pricing_mode` is a column on
       `listings.listing` and §10's two rollout keys are read from the environment — so a search page
       of twenty cards costs no call to portal. This round trip is only made on the detail page, for
       the one thing the row cannot answer: the band the landlord would take seriously. It is never
       the floor; `pricingFor()` builds the hint from the asking price and web never receives the
       private number.
       An outage leaves `face` null, and the page then draws the offer button without a band,
       because the button's truth is the row plus the rollout, not this call (§9). */
    // An offer on a room with no free bed is a number the landlord cannot take, so the button is
    // drawn only while there is a bed to talk about. `listing.isOpen` is the row plus inventory.
    const canOffer = Boolean(this.offers && this.offers.allowedFor(listing) && listing.isOpen);
    const face = canOffer
      ? await this.offers.offerFace(listing, req.user && req.user.canApply ? req.user : null)
      : null;
    // A *pending* application does not close the offer door. Brief §6 wants the landlord to see both
    // the number they were given and the price they were quoted on one row, and portal attaches the
    // thread to that same application — so hiding it here would lock a seeker out of the very
    // conversation §2 opened. What does close the door is a rent this seeker already has agreed on
    // this unit: `face.agreed` is that fact, read from their own threads, and portal refuses a bid
    // over it. With portal not answering `face` is null and the door stays open (§9 — a lost button
    // is a smaller failure than a wrong one, but a refused offer is not a failure at all).
    const undecided = !myApplication || myApplication.status === 'pending';
    const settledPair = Boolean(face && face.agreed);
    const canOfferNow = canOffer && Boolean(req.user && req.user.canApply && undecided
      && (!applyGate || applyGate.ready)) && !settledPair;

    return {
      listing,
      nearby,
      similar,
      myApplication,
      applyGate,
      canApplyNow,
      qa,
      /* Deliberately not passed up: `canOffer` here is a boolean, and `middleware/RequestLocals.js`
         already supplies a view helper of that name that takes a listing — `res.locals.canOffer(listing)`.
         A local of the same name would replace the helper for the whole page, which is what happened: the
         listing page's own "Log in to apply or make an offer" line calls `canOffer(l)`, and the similar-
         cards below it ask `typeof canOffer === 'function'`. The truth this boolean carried is not lost —
         it is `canOfferNow`, and the row plus rollout is the helper's own question. */
      canOfferNow,
      offerFace: face,
      // Drawn only when this visitor's own account can hold a save — an identity with the §2 suspension
      // rule, not a desk: a member approved as a host or a provider still has a shortlist of their own.
      canSave: Boolean(this.demand && this.demand.canTrack(req.user)),
      budgets: Budget.chips(),
    };
  }

  async index(req, res) {
    const data = await this.detailData(req);
    const listing = data.listing;

    return this.render(req, res, 'listing', {
      ...data,
      title: `${listing.title} — ${listing.city || 'AccoFinder'}`,
      description: `${listing.priceLabel} · ${listing.typeLabel} in ${listing.city || 'South Africa'}. ${listing.description.slice(0, 140)}`,
      canonical: `${this.config.publicUrl}/listing/${listing.id}`,
      activeNav: 'find',
      // ?apply=1 renders the sheet already open, so "Apply now" works with JavaScript off.
      applyOpen: req.query.apply !== undefined && data.canApplyNow,
      scripts: ['forms.js', 'gallery.js', 'cards.js', 'map.js', 'places.js', 'listing-map.js'],
    });
  }

  /** GET /listing/:id/apply — the Details step on its own page (hi-fi 08). */
  async applyPage(req, res) {
    const data = await this.detailData(req);
    // No form, no page: without a submittable application there is nothing to step
    // through, so the listing's own call-to-action says what is actually missing.
    if (!data.canApplyNow) return res.redirect(302, `/listing/${data.listing.id}`);
    const listing = data.listing;

    return this.render(req, res, 'apply', {
      ...data,
      title: `Apply to ${listing.title} — AccoFinder`,
      description: `Send your details to the accommodation provider of ${listing.title}.`,
      canonical: '',
      activeNav: 'find',
      scripts: ['forms.js'],
    });
  }

  /** POST /api/listings/:id/apply — called by public/js/forms.js. */
  async applyApi(req, res) {
    const user = RoleGate.requireVerifiedMember(req.user);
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
      const user = RoleGate.requireVerifiedMember(req.user);
      await this.applications.apply({
        listingId: id, user, body: req.body || {}, cookie: this.cookieHeader(req),
      });
      req.flash('success', 'Application sent — the accommodation provider will see it in their portal.');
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
    const user = RoleGate.requireVerifiedMember(req.user);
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
      const user = RoleGate.requireVerifiedMember(req.user);
      const reply = await this.applications.applyMany({
        listingIds: ids, user, body, cookie: this.cookieHeader(req),
      });
      const skipped = reply.results.length - reply.applied;
      req.flash('success', `${reply.applied} ${reply.applied === 1 ? 'application' : 'applications'} sent${
        skipped ? ` — ${skipped} already applied to or gone.` : '.'} The accommodation providers will see them in their portal.`);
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

  /**
   * POST /api/listings/:id/save — the heart, for `public/js/cards.js` and the phone.
   *
   * Idempotent by design: `save=on` twice is still saved, because the table's unique clause says so
   * and because a seeker double-clicking a bookmark should not get an error for having meant it.
   */
  async saveApi(req, res) {
    const user = RoleGate.requireUser(req.user);
    if (!this.demand) throw new HttpError(503, 'demand_unavailable', 'Saving places is not switched on yet.');
    const id = ListingController.id(req);
    const { listing } = await this.listings.findViewable(id);
    const reply = await this.demand.toggleSave(listing, user, { on: ListingController.saveWanted(req.body) });
    return this.json(res, {
      listing_id: Number(listing.id),
      saved: reply.saved,
      changed: reply.changed,
      message: reply.message,
    });
  }

  /** POST /listing/:id/save — the same press as a `<form>`, for a browser with JavaScript off. */
  async saveForm(req, res) {
    const id = ListingController.id(req);
    const back = Controller.safeNext(req.body && req.body.next, `/listing/${id}`);
    try {
      const user = RoleGate.requireUser(req.user);
      if (!this.demand) throw new HttpError(503, 'demand_unavailable', 'Saving places is not switched on yet.');
      const { listing } = await this.listings.findViewable(id);
      const reply = await this.demand.toggleSave(listing, user, { on: ListingController.saveWanted(req.body) });
      req.flash(reply.saved ? 'success' : 'info', reply.message);
      return res.redirect(302, back);
    } catch (err) {
      // A demo row has nothing to save against, and a refusal by HTTP status would cost the seeker the
      // page they were on to say something they cannot act on. Both faces of the same press therefore
      // answer the form path with a flash, in the service's own words.
      if (err instanceof HttpError && (err.code === 'fixture_listing' || err.status === 409)) {
        req.flash('error', err.message);
        return res.redirect(302, back);
      }
      throw err; // 401/403/404/503 keep going to the error handler, which is the honest page
    }
  }

  /**
   * The three shapes one heart can arrive in: `save=on`, `save=off`, or nothing at all.
   *
   * "Nothing" means flip what is stored, which is what a button with no value on it means to a person.
   * An unrecognised word is the same as nothing rather than a refusal — a hidden field that changed
   * name should not turn a bookmark into a 400.
   */
  static saveWanted(body = {}) {
    const raw = body.save !== undefined ? body.save : body.saved;
    if (raw === undefined || raw === null || raw === '') return undefined;
    if (typeof raw === 'boolean') return raw;
    const word = String(raw).trim().toLowerCase();
    if (['on', 'true', '1', 'yes', 'save'].includes(word)) return true;
    if (['off', 'false', '0', 'no', 'unsave', 'remove'].includes(word)) return false;
    return undefined;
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
      scripts: ['forms.js'],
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

  /** POST /listing/:id/questions — a public question, from a verified seeker. */
  async askQuestionForm(req, res) {
    const id = ListingController.id(req);
    const back = `/listing/${id}#questions`;
    try {
      // The same gate as applying: a public question carries a person's interest, and the
      // marketplace only publishes words from accounts it has verified.
      const user = RoleGate.requireVerifiedMember(req.user);
      const { listing } = await this.listings.findViewable(id);
      if (!this.qa) throw new HttpError(503, 'qa_unavailable', 'Questions are not switched on yet.');
      await this.qa.ask({ listing, user, body: req.body && req.body.body });
      req.flash('success', 'Your question is on the listing — the accommodation provider and other residents can answer it.');
      return res.redirect(302, back);
    } catch (err) {
      return ListingController.qaRefusal(req, res, err, back);
    }
  }

  /** POST /listing/:id/questions/:postId/reply — an answer on a public question. */
  async replyQuestionForm(req, res) {
    const id = ListingController.id(req);
    const back = `/listing/${id}#questions`;
    try {
      const user = RoleGate.requireUser(req.user);
      const { listing } = await this.listings.findViewable(id);
      if (!this.qa) throw new HttpError(503, 'qa_unavailable', 'Questions are not switched on yet.');
      const parentId = Controller.idParam(req.params.postId);
      if (!parentId) throw HttpError.notFound('That question is no longer on this listing.');
      await this.qa.reply({ listing, user, parentId, body: req.body && req.body.body });
      req.flash('success', 'Your answer is on the listing.');
      return res.redirect(302, back);
    } catch (err) {
      return ListingController.qaRefusal(req, res, err, back);
    }
  }

  /**
   * The form half of both writes. A refused question is a sentence next to the box the member
   * typed in, not an error page that loses their words — so every outcome the writer can act on
   * (blank, too long, not verified, thread gone) lands back on the listing with a flash. Anything
   * else (a dead database) keeps going to the error handler, which is the honest page.
   */
  static qaRefusal(req, res, err, back) {
    if (err instanceof HttpError && [400, 403, 404, 429, 503].includes(err.status)) {
      const flat = err.details ? Object.values(err.details).join(' ') : err.message;
      req.flash(err.status === 503 ? 'info' : 'error', flat || 'That could not be posted.');
      return res.redirect(302, back);
    }
    throw err;
  }
}

module.exports = ListingController;
