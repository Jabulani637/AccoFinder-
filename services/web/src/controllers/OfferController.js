'use strict';

const Controller = require('./Controller');
const HttpError = require('../core/HttpError');
const RoleGate = require('../middleware/RoleGate');

/**
 * OfferController — the seeker's side of hybrid pricing (docs/hybrid-pricing-brief.md §2, §4).
 *
 * Two faces per action, like every other write here: `/api/...` answers the phone and the page's
 * own `fetch()`, and the bare `POST` is the no-JavaScript fallback that redirects with a flash. Each
 * is implemented once — `#place()` and `#reply()` — so a seeker on a phone and a seeker with JS off
 * cannot end up in two different states.
 *
 * The machine is not here. Every decision comes from `services/portal` through `OfferService`, and
 * what this file adds is only presentation: what to say when the cap is spent, where to send someone
 * whose profile is not ready, and which of the three buttons this thread's turn actually allows.
 */
class OfferController extends Controller {
  /** @param {{offerService, listingService, applicationService}} deps */
  constructor(deps) {
    super(deps);
    this.offers = deps.offerService;
    this.listings = deps.listingService;
    this.applications = deps.applicationService;
    // The offer page prints the listing's price twice — in "Apply at …" and in the fee block — so it asks
    // the same question the listing page asked. Without it the page would show the asking rent while the
    // listing it came from showed a discount, and a seeker would be choosing a number against a figure
    // they cannot see anywhere else.
    this.promotions = deps.promotionService || null;
  }

  static id(req) {
    const id = Controller.idParam(req.params.id);
    if (!id) throw HttpError.notFound('That listing does not exist.');
    return id;
  }

  /**
   * GET /listing/:id/offer — the number, on a page, with the range the landlord hinted at.
   *
   * A listing that is not open to offers is not an error page: the seeker is sent back to it with the
   * reason, because they got here from a button that was true when the page was drawn and pricing
   * mode is a thing a landlord can change between the two.
   */
  async page(req, res) {
    const user = RoleGate.requireVerifiedMember(req.user);
    const id = OfferController.id(req);
    const { listing } = await this.listings.findViewable(id);
    if (this.promotions) await this.promotions.attachOne(listing);
    const face = await this.offers.offerFace(listing, user);
    if (!face || !face.can_offer) {
      req.flash('error', face && face.message
        ? face.message
        : `${listing.title} is not taking offers right now. Apply at the price on the page instead.`);
      return res.redirect(302, `/listing/${listing.id}`);
    }
    const myApplication = await this.applications.forListing(listing.id, user.id).catch(() => null);
    const gate = await this.applications.gateFor(user, this.cookieHeader(req));

    return this.render(req, res, 'offer', {
      listing,
      face,
      myApplication,
      applyGate: gate,
      // Their own last number, so a second attempt after a refusal is not typed from memory.
      values: OfferController.#values(req, listing, face),
      errors: {},
      title: `Make an offer — ${listing.title}`,
      description: `Offer a rent for ${listing.title}. The accommodation provider sees your number, your move-in date and your area — never your address.`,
      canonical: '',
      activeNav: 'find',
      scripts: ['forms.js'],
    });
  }

  /** POST /listing/:id/offer — the <form> fallback of the same write. */
  async offerForm(req, res) {
    const back = `/listing/${req.params.id}/offer`;
    try {
      const result = await this.#place(req);
      req.flash('success', result.message);
      return res.redirect(302, result.thread ? `/offers/${result.thread.id}` : '/offers');
    } catch (err) {
      return this.#refused(req, res, err, back);
    }
  }

  /** POST /api/listings/:id/offer — the fetch() and phone version of the same write. */
  async offerApi(req, res) {
    const result = await this.#place(req);
    return this.json(res, {
      negotiation: result.thread,
      outcome: result.outcome,
      application: result.application,
      message: result.message,
      status_url: result.thread ? `/offers/${result.thread.id}` : '/offers',
      redirect_url: '/offers',
      duplicate: result.duplicate,
    }, 201);
  }

  /** The write both faces share: an offer is filed, and its thread is the answer. */
  async #place(req) {
    const user = RoleGate.requireVerifiedMember(req.user);
    const id = OfferController.id(req);
    const { listing } = await this.listings.findViewable(id);
    return this.offers.place({ listing, user, body: req.body || {}, cookie: this.cookieHeader(req) });
  }

  /** GET /offers — every thread this seeker has, with the cap their next form must respect. */
  async index(req, res) {
    const user = RoleGate.requireUser(req.user);
    const mine = await this.offers.threads(user);
    if (!mine) {
      return this.render(req, res, 'offers', {
        threads: [], open: null, unavailable: true,
        title: 'My offers — AccoFinder',
        activeNav: 'applications',
        scripts: ['forms.js'],
      });
    }
    return this.render(req, res, 'offers', {
      threads: mine.negotiations || [],
      open: mine.open || null,
      unavailable: false,
      title: 'My offers — AccoFinder',
      description: 'Every offer you have made, who is deciding it, and what it comes to if it is accepted.',
      activeNav: 'applications',
      scripts: ['forms.js'],
    });
  }

  /** GET /offers/:id — one thread, its history, and the buttons this turn allows. */
  async show(req, res) {
    const user = RoleGate.requireUser(req.user);
    const id = OfferController.id(req);
    const looked = await this.offers.thread(user, id);
    if (looked && looked.missing) throw HttpError.notFound('You have no offer with that id.');
    if (!looked) return this.render(req, res, 'offers', {
      threads: [], open: null, unavailable: true, thread: null,
      title: 'My offers — AccoFinder', activeNav: 'applications', scripts: ['forms.js'],
    });
    const thread = looked.negotiation;
    const listing = thread.listing && thread.listing.id
      ? await this.listings.findViewable(thread.listing.id).then((v) => v.listing).catch(() => null)
      : null;
    return this.render(req, res, 'offer-thread', {
      thread,
      listing,
      // A counter is an offer, so it carries the same fields — prefilled with the number on the table
      // rather than left blank, because the seeker is answering that number, not starting over.
      values: OfferController.#counterValues(thread),
      errors: {},
      title: `Offer — ${thread.listing.title}`,
      description: 'What the accommodation provider was asked, what they said, and what is left to decide.',
      activeNav: 'applications',
      scripts: ['forms.js'],
    });
  }

  /** POST /offers/:id/respond — accept, counter or withdraw, from the page. */
  async respondForm(req, res) {
    const back = `/offers/${req.params.id}`;
    try {
      const result = await this.#reply(req);
      if (!result.ok) {
        req.flash('error', result.message || 'The accommodation provider service is not answering. Try again in a moment.');
        return res.redirect(302, back);
      }
      req.flash('success', result.message || 'Done.');
      return res.redirect(302, back);
    } catch (err) {
      return this.#refused(req, res, err, back);
    }
  }

  /** POST /api/offers/:id/respond — the same reply for the phone. */
  async respondApi(req, res) {
    const result = await this.#reply(req);
    if (!result.ok) {
      throw new HttpError(result.status || 503, result.code || 'offer_reply_failed',
        result.message || 'The offer could not be answered.', result.details || undefined);
    }
    return this.json(res, {
      negotiation: result.negotiation,
      outcome: result.outcome,
      message: result.message || '',
      status_url: `/offers/${req.params.id}`,
      redirect_url: '/offers',
    });
  }

  /**
   * The reply both faces share. A refusal is data, not an exception, because the page has to show the
   * landlord's own sentence (portal wrote it) next to the form that produced it — and a 409 that the
   * round cap is spent reads very differently from one that the landlord is not taking lower numbers.
   */
  async #reply(req) {
    const user = RoleGate.requireUser(req.user);
    const id = OfferController.id(req);
    return this.offers.respond(user, id, req.body || {}, this.cookieHeader(req));
  }

  /**
   * A refused POST or a refused API call, in the shape the rest of the site uses: the profile gate
   * sends a seeker to the profile that fixes it, everything else keeps them on the form with the
   * sentence that explains it.
   */
  #refused(req, res, err, back) {
    if (err instanceof HttpError && err.code === 'profile_incomplete') {
      const missing = err.details && err.details.missing_labels && err.details.missing_labels.length
        ? ` Still needed: ${err.details.missing_labels.join(', ')}.`
        : '';
      req.flash('error', `Your profile is not ready to offer with.${missing} Nothing was sent.`);
      return res.redirect(302, '/profile');
    }
    const message = err instanceof HttpError
      ? err.message
      : 'That offer could not be sent. Nothing was changed.';
    req.flash('error', message);
    return res.redirect(302, Controller.safeNext(req.body && req.body.next, back));
  }

  /** What the offer form holds when the page opens: the asking price, or the number just refused. */
  static #values(req, listing, face) {
    const posted = req.body && Object.keys(req.body).length ? req.body : null;
    const suggested = face.suggested || null;
    return {
      rent_zar: posted ? posted.rent_zar : (suggested ? suggested.high : listing.rentZar),
      deposit_zar: posted ? posted.deposit_zar : '',
      lease_months: posted ? posted.lease_months : String(listing.minLeaseMonths || 12),
      move_in_date: posted ? posted.move_in_date : (listing.availableFrom || ''),
      occupants: posted ? posted.occupants : '',
      employment: posted ? posted.employment : '',
      monthly_income: posted ? posted.monthly_income : '',
      message: posted ? posted.message : '',
    };
  }

  /** The same shape for a counter, read off the open offer rather than off the listing. */
  static #counterValues(thread) {
    const open = thread.open_offer || {};
    return {
      rent_zar: open.rent_zar === null || open.rent_zar === undefined ? '' : open.rent_zar,
      deposit_zar: open.deposit_zar === null || open.deposit_zar === undefined ? '' : open.deposit_zar,
      lease_months: open.lease_months === null || open.lease_months === undefined ? '' : open.lease_months,
      move_in_date: open.move_in_date || '',
      message: '',
    };
  }
}

module.exports = OfferController;
