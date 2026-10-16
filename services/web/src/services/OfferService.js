'use strict';

const Application = require('../models/Application');
const ApplicationService = require('./ApplicationService');
const HttpError = require('../core/HttpError');

/**
 * OfferService — the seeker's half of hybrid pricing (docs/hybrid-pricing-brief.md §2, §4).
 *
 * The rules are not here. Whose turn it is, how many rounds are left, whether a number is at or
 * above the auto-accept amount, what the private floor is: all of that is decided in
 * `services/portal/src/services/NegotiationService.js`, and this service's job is to ask for the
 * same thing in the seeker's own words and to make the two halves of the platform agree about one
 * fact — that an offer is an application with a number on it.
 *
 * That sentence is why `place()` files the application before it opens the thread. The brief's §8
 * decision is that a negotiation hangs off a real `applications.application` row rather than
 * replacing one, and the row only means something to a landlord if the personal details behind it
 * can be read — which is the disclosure freeze `ApplicationService.apply()` already performs. Filing
 * the offer without it would hand the landlord a number and no way to assess the person offering it.
 */
class OfferService {
  /** @param {{portal, applicationService, profileService, config, logger?}} deps */
  constructor({ portal, applicationService, profileService = null, config, logger = null }) {
    this.portal = portal;
    this.applications = applicationService;
    this.profiles = profileService;
    this.config = config;
    this.logger = logger ? logger.child('offers') : null;
  }

  /**
   * May this unit be offered on at all, as far as *this* service can tell? The rollout lives in two
   * keys that portal and web both read (§10), and the local answer is enough to decide what a card
   * draws — the peer is only asked when a seeker is about to type a number.
   */
  allowedFor(listing) {
    return Boolean(listing && !listing.isFixture
      && this.config.hybridPricingFor(listing.landlordId));
  }

  /**
   * Everything the CTA and the offer form need, in one call, or `null` when there is nothing to ask.
   * A portal outage degrades to "no offer button on this page" (ARCHITECTURE §9) rather than a 500:
   * a fixed-rent card is a smaller promise than an offer form that cannot be answered.
   *
   * @returns {Promise<{can_offer: boolean, mode: string, asking_zar: number, suggested: object,
   *                    open: {count: number, cap: number}, message: string}|null>}
   */
  async offerFace(listing, user = null) {
    if (!this.allowedFor(listing)) return null;
    const looked = await this.portal.pricing(listing.id);
    if (!looked || !looked.pricing) return null;
    const pricing = looked.pricing;
    // Portal's `can_offer` already folds its own flag, its allowlist and the unit's mode together.
    // Web adds the two things a listing id cannot answer: whether *this* seeker is at their
    // open-offer cap, and whether this seeker already has a rent agreed on this very unit. The
    // application behind an accepted thread deliberately stays `pending` (brief §2 — the landlord
    // still approves or declines the person), so no column on the listing says "this one is
    // settled", and portal refuses the bid. Saying it here is the difference between a button and a
    // dead end the seeker only discovers on submit.
    let open = { count: 0, cap: 0 };
    let agreed = false;
    if (user && pricing.can_offer) {
      const mine = await this.portal.myThreads(user);
      if (mine && mine.open) open = mine.open;
      agreed = Boolean(mine && Array.isArray(mine.negotiations)
        && mine.negotiations.some((row) => String(row.listing && row.listing.id) === String(listing.id)
          && row.status === 'accepted'));
    }
    const reason = agreed
      ? 'You have a rent agreed on this listing, so there is nothing left to offer on it. The '
        + 'landlord still has to approve your application, and the agreed price is on your offer page.'
      : (open.cap > 0 && open.count >= open.cap
        ? `You already have ${open.count} offer${open.count === 1 ? '' : 's'} open, and the platform `
          + `caps it at ${open.cap}. Answer or withdraw one at <a href="/offers">my offers</a> `
          + 'before starting another.'
        : '');
    return {
      can_offer: Boolean(pricing.can_offer) && !agreed && (open.cap === 0 || open.count < open.cap),
      agreed,
      mode: pricing.mode,
      asking_zar: pricing.asking_zar,
      period: pricing.period,
      min_lease_months: pricing.min_lease_months,
      max_rounds: pricing.max_rounds,
      turn_hours: pricing.turn_hours,
      // §4's collection window, in hours, 0 meaning "reply as they arrive". `|| 0` rather than a
      // bare pass-through: a portal that has not been redeployed yet does not send the key, and a
      // missing key is the same promise as a zero — the landlord wants answers as offers land.
      collect_hours: Number(pricing.collect_hours) || 0,
      suggested: pricing.suggested || null,
      open,
      message: reason,
    };
  }

  /**
   * A seeker's own threads, for `/offers`. `null` means the portal did not answer — the page says so
   * instead of printing an empty list, which would read as "you have made no offers" to someone who
   * has three waiting on a landlord.
   */
  async threads(user) {
    return this.portal.myThreads(user);
  }

  /** One thread as its seeker sees it, or `null` for "cannot tell" and `{missing:true}` for "not yours". */
  async thread(user, id) {
    return this.portal.thread(user, id);
  }

  /**
   * The seeker's answer to a counter: accept, counter or withdraw.
   *
   * A counter goes through the same shape as a first offer, because the portal reads one payload for
   * both and the round number is its business, not ours.
   */
  async respond(user, id, body, cookie = '') {
    const action = String(body.action || '').trim().toLowerCase();
    if (!['accept', 'counter', 'withdraw'].includes(action)) {
      throw HttpError.badRequest('Choose accept, counter or withdraw.');
    }
    if (action === 'counter') {
      const rentZar = this.#checkNumber(body.rent_zar);
      const seekerArea = await this.seekerArea(user, cookie);
      const reply = await this.portal.respond(user, id, {
        action,
        rent_zar: rentZar,
        deposit_zar: OfferService.normaliseAmount(body.deposit_zar),
        lease_months: body.lease_months,
        move_in_date: body.move_in_date,
        message: body.message || '',
        seeker_area: seekerArea,
      });
      // A refusal stays data on this path (the page prints portal's own sentence next to the form that
      // produced it), but a *field* refusal has to say which field. Portal's opener is generic and the
      // sentence lives in `details`, so the two are joined here — the same words on the no-JavaScript
      // flash and in the API body, rather than one face of the write being wiser than the other.
      if (reply && !reply.ok && OfferService.fieldText(reply.details)) {
        return { ...reply, message: OfferService.refusalSentence(reply) };
      }
      return reply;
    }
    return this.portal.respond(user, id, { action, note: body.note || '' });
  }

  /**
   * Put a number on the table, and file the application it belongs to.
   *
   * @param {{listing: object, user: object, body: object, cookie?: string}} input
   * @returns {Promise<{thread: object, application: object|null, message: string}>}
   */
  async place({ listing, user, body = {}, cookie = '' }) {
    const rentZar = this.#checkNumber(body.rent_zar);
    const check = Application.validate(body, { allowEmptyMessage: false });
    if (!check.ok) throw ApplicationService.invalidForm(check);

    // The same gate as applying, for the same reason: an offer is an application, and a landlord who
    // cannot read the person behind a number cannot answer it.
    const gate = await this.applications.gateFor(user, cookie);
    if (gate && !gate.ready) throw ApplicationService.profileIncomplete(gate);

    // A thread already open on this very listing is not a new one, so the cap does not count it — and
    // a second number on it would be silently dropped, because portal writes one offer per press and
    // returns the live row when the pair already has one. So: send the seeker to the thread they have
    // instead of filing a second application for a number nobody will read.
    const mine = await this.portal.myThreads(user);
    const live = mine && Array.isArray(mine.negotiations)
      ? mine.negotiations.find((row) => String(row.listing && row.listing.id) === String(listing.id)
        && (row.status === 'awaiting_landlord' || row.status === 'awaiting_applicant'))
      : null;
    if (live) {
      return {
        thread: live, outcome: live.status, duplicate: true, application: null,
        message: `You already have an offer open on ${listing.title}. Answer that one from its page `
          + 'rather than starting a second.',
      };
    }
    // The same fact the page needed its button for: a rent already agreed on this pair. Portal
    // refuses it too, but its refusal reaches the seeker wrapped in "your application is filed",
    // which is the wrong sentence about a place they have already been answered on.
    const settled = mine && Array.isArray(mine.negotiations)
      ? mine.negotiations.find((row) => String(row.listing && row.listing.id) === String(listing.id)
        && row.status === 'accepted')
      : null;
    if (settled) {
      const err = new HttpError(409, 'offer_agreed',
        'You already have an agreed rent on this listing, so there is nothing left to offer on it. '
        + 'The landlord still has to approve your application, and the agreed price is on your '
        + 'offer page.');
      err.details = { negotiation: settled.id };
      throw err;
    }
    // The cap is asked before anything is written. Filing an application and then being refused the
    // thread would leave the seeker in a landlord's list for a place they only wanted to bid on.
    if (mine && mine.open && mine.open.cap > 0 && mine.open.count >= mine.open.cap) {
      throw new HttpError(409, 'offer_cap',
        `You already have ${mine.open.count} offers open, and the platform caps it at `
        + `${mine.open.cap}. Answer or withdraw one before starting another.`);
    }

    const seekerArea = await this.seekerArea(user, cookie);
    const existing = await this.applications.forListing(listing.id, user.id);
    // An offer on a place they already applied for reuses that row (one row per seeker per listing
    // for ever); a bare offer files the application now, with the disclosure the landlord needs.
    const application = existing
      ? existing
      : (await this.applications.apply({ listingId: listing.id, user, body, cookie, gate })).application;

    const result = await this.portal.openOffer(user, {
      listing_id: listing.id,
      application_id: application ? application.id : null,
      rent_zar: rentZar,
      deposit_zar: OfferService.normaliseAmount(body.deposit_zar),
      lease_months: body.lease_months,
      move_in_date: body.move_in_date,
      message: body.message,
      seeker_area: seekerArea,
    });

    if (!result || !result.ok) {
      // The application is real and stays real — withdrawing it is the seeker's own button on
      // /applications, and saying so here is the difference between "nothing happened" and a record
      // they can still act on.
      //
      // 409 and 422 keep their own status; everything else is reported as an outage. The 422 is the one
      // that would otherwise hurt: portal's `#checkLease` refuses six months on a listing that needs
      // twelve, and that is a field the seeker can go back and change. Flatly wrapped in "the landlord
      // service is not answering" they would retry the same number forever, so the code, the status and
      // the field sentences travel on, and the page can say *which* box is wrong.
      const status = result && (result.status === 409 || result.status === 422) ? result.status : 503;
      const err = new HttpError(status,
        result && result.code ? `offer_${result.code}` : 'offer_failed',
        `${OfferService.refusalSentence(result)} Your application for ${listing.title} is filed, `
        + 'so the landlord has you; the offer is not, and you can try it again.');
      err.details = result && result.details ? result.details : null;
      throw err;
    }

    if (this.logger) {
      this.logger.info(`offer opened on listing ${listing.id} by user ${user.id}`,
        { thread: result.negotiation && result.negotiation.id, outcome: result.outcome });
    }
    return {
      thread: result.negotiation,
      outcome: result.outcome,
      duplicate: Boolean(result.duplicate),
      application: application ? { id: application.id, status: application.status } : null,
      message: result.message || 'Your offer is with the landlord.',
      charge: result.charge || null,
    };
  }

  /**
   * The coarse label brief §4 lets a landlord see — suburb, or city when the profile has no suburb.
   * Never a street: that address reaches a landlord through the sealed disclosure, and a column on a
   * negotiation row is the wrong place for it (see `db/schema.sql`'s `seeker_area`).
   */
  async seekerArea(user, cookie = '') {
    if (!this.profiles || !user) return '';
    const { available, tenant } = await this.profiles.tenant(user, cookie);
    if (!available || !tenant) return '';
    return String(tenant.suburb || tenant.city || '').slice(0, 60);
  }

  /** A rand amount the seeker can be held to; the range rules are portal's, the sanity check is ours. */
  #checkNumber(raw) {
    const value = OfferService.amount(raw);
    if (value === null || value <= 0) {
      const err = HttpError.badRequest('Enter the rent you are offering, in rand.');
      err.code = 'validation_failed';
      err.details = { rent_zar: 'Enter a rent in rand, e.g. 5800.' };
      throw err;
    }
    return value;
  }

  /** "5 800" and "5,800" are the money a South African types; `null` is "not a number". */
  static amount(raw) {
    const text = String(raw === undefined || raw === null ? '' : raw).replace(/[,\s]/g, '');
    if (!text) return null;
    const value = Number(text);
    return Number.isFinite(value) ? value : null;
  }

  /**
   * The same money in the spelling the peer parses: `Validators.#num` in portal does a plain
   * `Number()`, so a `R5 800` this side accepted would come back as "Rent must be a number" — an
   * error about a field the seeker filled in correctly. Anything that does not parse at all is
   * forwarded untouched so portal can still refuse it by name rather than have web drop it.
   */
  static normaliseAmount(raw) {
    if (raw === undefined || raw === null || String(raw).trim() === '') return raw;
    const value = OfferService.amount(raw);
    return value === null ? raw : value;
  }

  /**
   * The sentences portal put against field names, as one line. `HttpError.validation` carries a field
   * map because the landlord's own form needs it; a seeker who is not looking at a marked-up form
   * needs the same words in the sentence they are handed.
   */
  static fieldText(details) {
    if (!details || typeof details !== 'object' || Array.isArray(details)) return '';
    return Object.values(details)
      .filter((text) => typeof text === 'string' && text.trim() !== '')
      .map((text) => text.trim().replace(/\.+$/, ''))
      .filter((text) => text)
      .join('. ');
  }

  /**
   * A refusal in the words a seeker can act on. Portal's own opener ("The offer could not be sent")
   * says that something failed; the field sentences say what to change. Both are needed, and neither
   * reads as an outage — which matters because a seeker who is told the landlord service is down will
   * retry the same number until they give up.
   */
  static refusalSentence(reply) {
    const problem = String((reply && reply.message) || 'The offer could not be sent.').trim();
    const fields = OfferService.fieldText(reply && reply.details);
    if (!fields) return /[.!?]$/.test(problem) ? problem : `${problem}.`;
    return `${problem.replace(/[.!?]$/, '')}. ${fields}.`;
  }
}

module.exports = OfferService;
