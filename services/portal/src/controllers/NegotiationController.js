'use strict';
const { Controller } = require('./Controller');
const { Http } = require('../core/Http');
const { HttpError } = require('../core/HttpError');
const { NegotiationService } = require('../services/NegotiationService');
const { AcceptanceLetter } = require('../services/AcceptanceLetter');
const { PricingTier } = require('../models/PricingTier');
const { PriceSuggestion } = require('../models/PriceSuggestion');
const { Promotion } = require('../models/Promotion');

/**
 * NegotiationController — hybrid pricing's two HTTP faces (docs/hybrid-pricing-brief.md §4).
 *
 * The landlord's desk is here as portal pages (`/negotiations`, `/listings/:id/pricing`), and the
 * seeker's is here as portal's internal API (`/internal/negotiations…`), which `services/web`
 * renders into its own HTML. Both faces call the same `NegotiationService` methods, so a counter
 * written from a phone and a counter written from the portal cannot drift into two rule sets — the
 * reason the state machine lives in this service at all.
 *
 * Nothing on the internal routes reads a cookie. The applicant arrives as an id from a service that
 * already authenticated them, and every read is scoped by that id through `NegotiationRepository`,
 * so a guessed negotiation id answers 404 rather than handing over somebody else's thread. The
 * private floor is kept out of a seeker's shape by `toApi(…, { forRole })`, not by this file
 * remembering to drop it.
 */
class NegotiationController extends Controller {
  /** The words the offers desk filters by — the same six the state machine can be in. */
  static THREAD_STATUSES = ['awaiting_landlord', 'awaiting_applicant',
    'accepted', 'rejected', 'withdrawn', 'expired'];

  /** How many units one internal batch read may be asked about: a deck of cards, not the table. */
  static MAX_BATCH = 24;

  /**
   * `?ids=12,13,14` as numbers: non-numeric and non-positive parts dropped, duplicates collapsed, the
   * list capped. `Controller.id` is the same parser the routes use, so a query string cannot put
   * anything in front of `= ANY($1::bigint[])` that the column would not accept anyway.
   */
  static batchIds(raw, cap = NegotiationController.MAX_BATCH) {
    const list = Array.isArray(raw) ? raw : String(raw ?? '').split(',');
    const out = [];
    for (const value of list) {
      const n = Controller.id(String(value).trim());
      if (n !== null && n > 0 && !out.includes(n)) out.push(n);
      if (out.length >= cap) break;
    }
    return out;
  }

  // ============================================================ landlord pages

  /**
   * GET /negotiations — the offers desk: every thread on this landlord's units, newest first,
   * grouped under the unit it belongs to.
   */
  async index(req, res) {
    const me = this.user(req);
    const status = String(req.query.status || '');
    if (status && !NegotiationController.THREAD_STATUSES.includes(status)) {
      throw HttpError.badRequest(`Unknown negotiation status ${status}`);
    }
    const listingId = Controller.id(req.query.listing);
    const { groups, total } = await this.negotiationService.groupedForLandlord(me.id, {
      status: status || null, listingId,
    });
    res.render('negotiations', {
      title: 'Offers',
      groups,
      total,
      counts: await this.negotiationService.pendingSummary(me.id),
      status: status || 'all',
      listingFilter: listingId ? String(listingId) : 'all',
      statuses: NegotiationController.THREAD_STATUSES,
      // The rollout answer for this account, so the page can say why there are no offers to make
      // instead of rendering an empty desk and calling it a quiet week.
      hybrid: this.negotiationService.enabledFor(me.id),
      active: 'offers',
    });
  }

  /** GET /negotiations/:id — one thread, its whole offer history, and this side's buttons. */
  async show(req, res) {
    const me = this.user(req);
    const negotiationId = Controller.requireId(req.params.id);
    const thread = await this.negotiationService.getForLandlord(me.id, negotiationId);
    res.render('negotiation', {
      title: `Offer on ${thread.listing.title}`,
      thread,
      hybrid: this.negotiationService.enabledFor(me.id),
      holdingFeeZar: Number(this.config.pricing.holdingFeeZar) || 0,
      active: 'offers',
    });
  }

  /**
   * POST /negotiations/:id/decide (form) + PUT /api/negotiations/:id/decide — accept, decline or
   * counter the offer on the table.
   *
   * One handler answers both faces: the page gets a flash and a redirect, a phone gets the thread
   * back with `your_turn` and `rounds_left` already recomputed, because the rules that decided it
   * live in the service and not in the browser.
   */
  async decide(req, res) {
    const me = this.user(req);
    const negotiationId = Controller.requireId(req.params.id);
    const back = `/negotiations/${negotiationId}`;
    try {
      const result = await this.negotiationService.landlordDecide(me.id, negotiationId, req.body, me);
      const said = NegotiationController.landlordSaid(result);
      return this.done(req, res, {
        message: said,
        redirect: back,
        json: NegotiationController.reply(result, said),
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: back });
    }
  }

  /** GET /listings/:id/pricing — the landlord's own pricing screen for one unit (brief §2–§4). */
  async pricing(req, res) {
    const me = this.user(req);
    const listingId = Controller.requireId(req.params.id);
    const listing = await this.listingService.get(me.id, listingId);
    return this.#renderPricing(req, res, {
      listing,
      values: NegotiationController.pricingValues(listing),
      errors: {},
      effective: this.negotiationService.rules(listing),
      openThreads: (await this.negotiationService.forLandlord(me.id, { listingId }))
        .filter((row) => NegotiationService.LIVE.includes(row.status)).length,
    });
  }

  /**
   * POST /listings/:id/pricing + PUT /api/listings/:id/pricing — save it.
   *
   * A validation failure re-renders with the landlord's own numbers back in the boxes; anything
   * else (a unit that is not theirs, a floor the CHECK constraint refused) follows `Controller.fail`,
   * which is a flash for the page and the contract's error body for a phone.
   */
  async savePricing(req, res) {
    const me = this.user(req);
    const listingId = Controller.requireId(req.params.id);
    const back = `/listings/${listingId}/pricing`;
    try {
      const listing = await this.listingService.get(me.id, listingId);
      const result = await this.negotiationService.savePricing(me.id, listingId, req.body, { actor: me });
      if (!result.listing) {
        const errors = result.errors || {};
        if (this.wantsJson(req)) throw HttpError.validation(errors, 'The pricing could not be saved');
        // A flash would be read on the *next* page load, and this render is the page that has to
        // carry the answer, so it goes in as a local (the same choice PropertyController makes for
        // its pin note). Queuing one here would also be dropped by `Flash`'s headers-sent guard.
        const flashError = Object.keys(errors).length
          ? 'Check the highlighted pricing fields — nothing was saved.'
          : 'The pricing could not be saved.';
        return this.#renderPricing(req, res, {
          listing,
          values: { ...NegotiationController.pricingValues(listing), ...NegotiationController.#posted(req.body) },
          errors,
          effective: this.negotiationService.rules({ ...listing, ...req.body }),
          openThreads: 0,
          flashError,
          tierApplied: result.tier_applied || [],
          tierNote: result.tier_note || '',
        });
      }
      const saved = result.listing;
      const offerable = String(saved.pricing_mode || 'fixed') !== 'fixed';
      const applied = Array.isArray(result.tier_applied) ? result.tier_applied : [];
      const said = offerable
        ? `Offers are open on ${saved.title}. Every offer lands here, and the rules you set answer `
          + 'the ones that need no human.'
        : `${saved.title} is priced at a fixed rent again. Seekers apply at the price on the page.`;
      // The landlord left those boxes empty and the platform put numbers in them, so the number and
      // where it came from are said back. A silent default on a screen about money is the kind of
      // thing a person finds out about from their bank.
      const message = applied.length
        ? `${said} Because you asked for them, your blanks were filled from: ${applied.join('; ')}.`
        : said;
      return this.done(req, res, {
        message,
        redirect: `${back}?saved=1`,
        json: {
          listing: this.negotiationService.pricingFor(saved),
          requeued: result.requeued || null,
          tier_applied: applied,
          tier_note: result.tier_note || '',
        },
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: back });
    }
  }

  /**
   * GET /api/listings/:id/pricing/suggestion — §6's arithmetic as data, for a phone and for this
   * screen's own panel.
   *
   * The lines are the answer, not a decoration: §7 asks for the working to be shown, so a client that
   * wants to render it its own way gets the same sentences the portal page prints rather than a number
   * it would have to invent an explanation for.
   */
  async suggestion(req, res) {
    const me = this.user(req);
    if (!this.suggestionService) throw HttpError.conflict('The suggestion tool is not wired on this service');
    const listingId = Controller.requireId(req.params.id);
    const { suggestion } = await this.suggestionService.forListing(me.id, listingId);
    Http.ok(res, {
      listing_id: String(listingId),
      available: this.suggestionService.enabledFor(me.id),
      suggestion: NegotiationController.suggestionShape(suggestion),
    });
  }

  /**
   * POST /listings/:id/pricing/suggestion (form) + POST /api/listings/:id/pricing/suggestion/apply.
   *
   * The only press in the whole hybrid build that moves `rent_zar` on the platform's advice, and the
   * figure it writes is recomputed by the service before the save rather than read from the form — a
   * hand-edited number on this route is not a suggestion, and the landlord is told the tool has moved
   * instead of being charged for somebody's edit of it.
   */
  async applySuggestion(req, res) {
    const me = this.user(req);
    if (!this.suggestionService) throw HttpError.conflict('The suggestion tool is not wired on this service');
    const listingId = Controller.requireId(req.params.id);
    const back = `/listings/${listingId}/pricing`;
    try {
      const result = await this.suggestionService.apply(me.id, listingId, { actor: me });
      if (!result.listing) {
        const errors = result.errors || {};
        if (this.wantsJson(req)) throw HttpError.validation(errors, 'The suggestion could not be applied');
        req.flash('The suggestion could not be applied — check the pricing on this unit.', 'error');
        return res.redirect(back);
      }
      const s = result.suggestion;
      const moved = `${PriceSuggestion.money(s.current)} → ${PriceSuggestion.money(s.suggested)}`;
      const requeued = result.requeued
        ? ' Because the unit is live, it has gone back to AccoFinder staff for a look at the new price — '
          + 'seekers still see it until that review finishes.'
        : '';
      const said = `Applied: your asking rent is now ${moved}. The price trail says it came from the `
        + 'suggestion tool and prints the working that got there.' + requeued;
      return this.done(req, res, {
        message: said,
        redirect: `${back}?saved=1`,
        json: {
          listing: this.negotiationService.pricingFor(result.listing),
          suggestion: NegotiationController.suggestionShape(s),
          requeued: result.requeued || null,
          message: said,
        },
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: back });
    }
  }

  /** The pricing screen, rendered the same way whether it opened clean or refused a save. */
  async #renderPricing(req, res, {
    listing, values, errors, effective, openThreads, flashError = null,
    tierApplied = [], tierNote = '',
  }) {
    const me = this.user(req);
    // The tier the landlord is *looking at*, which after a refused save is the one they just chose,
    // not the one still stored: the hint and the numbers a tick would fill have to describe the
    // option on the screen they are reading.
    const tier = PricingTier.of(values.pricing_tier || listing.pricing_tier);
    // §7's price trail, and §3's evidence for a struck-through figure: the day the current rent became
    // the price is what a discount is measured against, so the same number the promotions page needs is
    // printed here rather than being hidden behind that screen.
    const { history } = await this.listingService.rentHistory(me.id, listing.id, { limit: 6 });
    const open = history.find((row) => !row.valid_until) || null;
    // §6's suggestion, read fresh for the screen that prints it. A refused save still shows one, because
    // the arithmetic runs on the row as it stands in the database — the landlord's numbers are the
    // landlord's, and a half-saved form is not a fact about the unit.
    const suggestion = this.suggestionService
      ? await this.suggestionService.forListing(me.id, listing.id).catch(() => null)
      : null;
    // §9's measures, read on the same screen for the same reason: a landlord who is being offered a
    // price needs to see what the price they have already been asking has actually done. Degrading the
    // same way — no panel, not an error page — because these are five counts over rows the landlord's
    // own offers produced, and a screen that fails to add them up still has to let them set their rent.
    const insightRead = this.insightService
      ? await this.insightService.forListing(me.id, listing.id).catch(() => null)
      : null;
    res.render('pricing', {
      title: `Pricing — ${listing.title}`,
      listing,
      values,
      errors,
      // What the rules resolve to after the two documented fallbacks, so the screen can show the
      // number the machine will actually use, not only the box the landlord left empty.
      effective,
      suggested: {
        low: NegotiationService.suggestedFloor(Number(listing.rent_zar) || 0, tier.tier),
      },
      // §6's tool, with §7's working attached. Null when the module is not wired or the read failed —
      // the screen then prints its own sentence about that rather than an empty panel. Shaped by the
      // same helper the JSON route uses, so the page and a phone cannot show two versions of one answer.
      suggestion: NegotiationController.suggestionShape(suggestion && suggestion.suggestion),
      suggestion_available: !!suggestion,
      // §9's five measures as the model shaped them, plus the two it cannot compute. `insights` is null
      // when the module is not wired or the read threw; the screen then says the measures are
      // unavailable rather than showing zero offers, zero agreements and zero applications, which would
      // be a set of statements about this unit that nothing observed.
      insights: insightRead && insightRead.insights,
      insights_available: !!insightRead,
      priceHistory: history,
      priceHistoryOpen: open,
      priceHistoryDays: open
        ? Promotion.daysBetween(open.valid_from, Promotion.today()) : null,
      genuineDays: Promotion.GENUINE_MIN_DAYS,
      promotionAllowed: tier.allowsPromotion === true,
      tiers: PricingTier.TIERS.map((key) => PricingTier.of(key)),
      tier,
      tierHint: PricingTier.hint(tier.tier),
      tierApplied,
      tierNote,
      tierDefaultsAsked: NegotiationService.flag(values.tier_defaults),
      // What the tick would land on, measured against the boxes as they stand on this screen — the
      // numbers the landlord can see in front of them, not the ones still in the row.
      tierFills: PricingTier.applyDefaults({
        asking: Number(listing.rent_zar) || 0,
        floor: values.price_floor_zar,
        cap: values.price_cap_zar,
        tier: tier.tier,
      }),
      openThreads,
      flashError,
      hybrid: this.negotiationService.enabledFor(me.id),
      holdingFeeZar: Number(this.config.pricing.holdingFeeZar) || 0,
      active: 'listings',
    });
  }

  // ============================================================ landlord JSON API

  /** GET /api/negotiations — the same desk a phone shows, from the same rows. */
  async mine(req, res) {
    const me = this.user(req);
    const rows = await this.negotiationService.forLandlord(me.id, {
      status: req.query.status || null,
      listingId: Controller.id(req.query.listing),
    });
    Http.ok(res, {
      negotiations: rows.map((row) => this.negotiationService.toApi(row, { forRole: 'landlord' })),
      count: rows.length,
      summary: await this.negotiationService.pendingSummary(me.id),
    });
  }

  /** GET /api/negotiations/:id */
  async showApi(req, res) {
    const me = this.user(req);
    Http.ok(res, {
      negotiation: await this.negotiationService.getForLandlord(
        me.id, Controller.requireId(req.params.id),
      ),
    });
  }

  // ============================================================ internal (services/web)

  /**
   * GET /internal/listings/:id/pricing — what a card must say and what an offer form must allow.
   *
   * The reply is deliberately small. `can_offer` already folds together the build flag, the
   * landlord's allowlist entry and the unit's own mode, so a card cannot ask a seeker for a number
   * the machine would refuse; `suggested` is a hint built from the asking price because quoting the
   * floor would teach a seeker exactly how low to bid.
   */
  async internalPricing(req, res) {
    const listingId = Controller.requireId(req.params.id);
    const { listing, pricing } = await this.negotiationService.pricingOfListing(listingId);
    Http.ok(res, {
      listing_id: String(listing.id),
      landlord_id: String(listing.landlord_id),
      title: listing.title,
      pricing,
      hybrid_enabled: this.negotiationService.enabledFor(listing.landlord_id),
    });
  }

  /**
   * POST /internal/negotiations — a seeker's first offer, which is the moment a thread exists.
   *
   * `applicant_user_id` is the id `services/web` authenticated; `application_id` is what web's own
   * apply insert returned, so the thread hangs off the row the landlord decides instead of becoming
   * a second record of the same person.
   */
  async internalOpen(req, res) {
    const applicantId = NegotiationController.actor(req);
    const result = await this.negotiationService.open({
      listingId: Controller.requireId(req.body.listing_id),
      applicantId,
      applicationId: Controller.id(req.body.application_id),
      payload: req.body,
      seekerArea: String(req.body.seeker_area || ''),
    });
    Http.ok(res, NegotiationController.reply(result, NegotiationController.seekerSaid(result)), 201);
  }

  /** GET /internal/negotiations — a seeker's own threads, plus the cap their form has to respect. */
  async internalMine(req, res) {
    const applicantId = NegotiationController.actor(req);
    const rows = await this.negotiationService.forApplicant(applicantId, { status: req.query.status || null });
    Http.ok(res, {
      negotiations: rows.map((row) => this.negotiationService.toApi(row, { forRole: 'applicant' })),
      count: rows.length,
      open: await this.negotiationService.openCount(applicantId),
    });
  }

  /** GET /internal/negotiations/:id — one thread as its seeker sees it. */
  async internalShow(req, res) {
    const applicantId = NegotiationController.actor(req);
    Http.ok(res, {
      negotiation: await this.negotiationService.getForApplicant(
        applicantId, Controller.requireId(req.params.id),
      ),
    });
  }

  /** POST /internal/negotiations/:id/respond — accept, counter or withdraw. */
  async internalRespond(req, res) {
    const applicantId = NegotiationController.actor(req);
    const result = await this.negotiationService.applicantRespond(
      applicantId, Controller.requireId(req.params.id), req.body, { id: applicantId, role: 'applicant' },
    );
    Http.ok(res, NegotiationController.reply(result, NegotiationController.seekerSaid(result)));
  }

  /**
   * GET /internal/response-times?ids=12,13,14 — §5's "landlord reply time", for a page of units at once.
   *
   * The only internal read here that names no actor, and that is the point: it answers a question about
   * a *unit* — how long the people who run this one take to answer an offer — from every seeker who has
   * ever offered on it. Two consequences are worth pinning:
   *
   * - **Nothing in the reply is a person.** No seeker id, no name, no rent: the six fields are counts of
   *   threads and hours. A seeker-facing page is being told about a landlord's habit, and §5's
   *   disclosure rule means the smallest fact that answers the question is the one that crosses the
   *   boundary.
   * - **An id with no threads is absent, and an id with threads nobody answered is present with
   *   `answered: 0`.** Those are two different sentences on a comparison page — "nobody has offered
   *   here yet" and "four seekers offered and none of them got an answer" — and a map that dropped both
   *   would print the first over the second.
   *
   * The batch is capped, because the caller is a four-unit comparison or a deck of cards and not a door
   * through which to read the table.
   */
  async internalResponseTimes(req, res) {
    const ids = NegotiationController.batchIds(req.query.ids);
    if (!ids.length) {
      throw HttpError.badRequest('Give the units to measure as ids=12,13,14');
    }
    const found = await this.negotiationService.responseTimes(ids);
    Http.ok(res, {
      responses: Array.from(found.entries()).map(([id, answer]) => ({ listing_id: id, ...answer })),
      requested: ids.length,
      count: found.size,
    });
  }

  // ============================================================ shared shapes

  /**
   * The person a seeker-facing call acts for: web names them in the body or the query, and
   * `X-Acting-User` is the same fact in a header. Neither is trusted beyond being the scope of the
   * read — a thread this id does not appear on is a 404, not a 403 with somebody else's title in it.
   */
  static actor(req) {
    const body = req.body || {};
    const id = Controller.id(body.applicant_user_id ?? body.user_id ?? req.query.applicant_user_id)
      || req.actingUserId;
    if (!id) throw HttpError.badRequest('applicant_user_id is required');
    return id;
  }

  /**
   * What a write replies with, in both houses' words. `message` is the sentence a browser reads in
   * its flash strip and a phone reads in its body, so the two interfaces cannot tell two different
   * stories about one offer (see `Controller.done`).
   */
  static reply(result, message = '') {
    return {
      negotiation: result.thread,
      outcome: result.outcome,
      decided_by: result.decided_by,
      charge: result.charge || null,
      duplicate: Boolean(result.duplicate),
      message,
    };
  }

  /** The landlord's own sentence about the reply they just made. */
  static landlordSaid(result) {
    const rent = NegotiationController.#number(result);
    if (result.outcome === 'accepted') {
      return `Offer of ${rent} accepted — the price is locked on the application, the applicant has `
        + `been told, and their holding-fee link is on its way.${NegotiationController.#feeLine(result)}`;
    }
    if (result.outcome === 'rejected') return `Offer of ${rent} declined. The applicant has been told.`;
    if (result.outcome === 'withdrawn') return 'The applicant withdrew. Nothing further is needed from you.';
    if (result.outcome === 'expired') return 'That offer ran out on its own deadline and closed.';
    return `Your counter of ${rent} is with the applicant. They have ${result.thread.hours_left} `
      + `hour(s) to answer, and ${result.thread.rounds_left} round(s) left in this thread.`;
  }

  /** The seeker's own sentence about the offer they just made. */
  static seekerSaid(result) {
    const rent = NegotiationController.#number(result);
    if (result.outcome === 'accepted') {
      return `Your offer of ${rent} was accepted. Pay the holding fee to lock the unit while your `
        + 'application is decided.';
    }
    if (result.outcome === 'rejected') {
      return `Your offer of ${rent} was declined. The landlord will not be taking a lower number `
        + 'for this unit.';
    }
    if (result.outcome === 'withdrawn') return 'You withdrew this offer. The listing is open to you again.';
    if (result.outcome === 'expired') return 'That offer ran out on its own deadline and closed.';
    if (result.outcome === 'awaiting_applicant') {
      return `The landlord countered at ${rent}. You have ${result.thread.hours_left} hour(s) and `
        + `${result.thread.rounds_left} round(s) left.`;
    }
    return `Your offer of ${rent} is with the landlord. They have ${result.thread.hours_left} hour(s) `
      + 'to answer, and this thread allows '
      + `${result.thread.max_rounds} round(s) in total.`;
  }

  /**
   * The money sentence, or its honest absence. A thread that is agreed with no charge is a real
   * outcome — payments was down — and the landlord is told so, because a page that says "the link
   * is on its way" when there is no link is how a seeker ends up waiting for an email nobody sent.
   */
  static #feeLine(result) {
    const charge = result.charge;
    if (!charge) return '';
    if (charge.url) return ' The holding fee was created and its checkout link went with the notice.';
    if (charge.reused) return ' The holding fee was already raised on this thread, so nothing new was charged.';
    return ' The holding fee could not be started just now; the agreement stands and the fee can be '
      + 'raised again from this page.';
  }

  /** The number this reply is about: the offer on the table, or the one that just closed. */
  static #number(result) {
    const open = result.thread && result.thread.open_offer;
    const value = open ? open.rent_zar
      : (result.thread && result.thread.application
        ? result.thread.application.agreed_rent_zar : null);
    return AcceptanceLetter.money(value);
  }

  /**
   * §6's answer, in the shape both interfaces print.
   *
   * `lines` is the whole working and it travels untouched: a phone that shows a suggestion has to show
   * the same sentences the portal page shows, because a landlord who reads "your Budget tier caps a
   * demand rise at 0%" on one device and a bare number on the other has been given two accounts of
   * their own price.
   */
  static suggestionShape(suggestion) {
    if (!suggestion) return null;
    return {
      current_zar: suggestion.current,
      suggested_zar: suggestion.suggested,
      changed: suggestion.changed,
      percent: suggestion.percent,
      signal: suggestion.signal,
      window_days: suggestion.inputs ? suggestion.inputs.window_days : PriceSuggestion.WINDOW_DAYS,
      inputs: suggestion.inputs || {},
      factors: suggestion.factors || [],
      clamps: suggestion.clamps || [],
      lines: suggestion.lines || [],
      band: suggestion.band || null,
    };
  }

  /** The eight pricing columns as a form's values. */
  static pricingValues(listing) {    const blank = (v) => (v === null || v === undefined || v === '' ? '' : String(v));
    return {
      pricing_mode: String(listing.pricing_mode || 'fixed'),
      pricing_tier: String(listing.pricing_tier || 'standard'),
      price_floor_zar: blank(listing.price_floor_zar),
      price_cap_zar: blank(listing.price_cap_zar),
      auto_accept_zar: blank(listing.auto_accept_zar),
      auto_reject_zar: blank(listing.auto_reject_zar),
      max_offer_rounds: blank(listing.max_offer_rounds ?? 3),
      offer_turn_hours: blank(listing.offer_turn_hours ?? 24),
      offer_collect_hours: blank(listing.offer_collect_hours ?? 0),
    };
  }

  /**
   * Only the pricing fields, taken out of whatever the form posted. A listing form posts its whole
   * record; this screen posts its own section, and merging anything else over the saved row would
   * let a stray `status=` in a body rewrite the review state through the pricing page.
   */
  static #posted(body = {}) {
    const out = {};
    // `tier_defaults` is a checkbox and not a column, but it travels with the rest: a save refused
    // for another reason that came back with the box clear would make the landlord tick their ask
    // a second time, and a second press is how someone gives up on a form.
    for (const key of ['pricing_mode', 'pricing_tier', 'price_floor_zar', 'price_cap_zar',
      'auto_accept_zar', 'auto_reject_zar', 'max_offer_rounds', 'offer_turn_hours',
      'offer_collect_hours', 'tier_defaults']) {
      if (Object.prototype.hasOwnProperty.call(body, key)) out[key] = body[key];
    }
    return out;
  }
}

module.exports = { NegotiationController };
