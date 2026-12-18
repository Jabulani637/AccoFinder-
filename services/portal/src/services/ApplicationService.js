'use strict';
const { HttpError } = require('../core/HttpError');
const { Validators } = require('../core/Validators');
const { Logger } = require('../core/Logger');
const { IdentityClient } = require('../core/IdentityClient');
const { ChatMessages } = require('./ChatMessages');
const { AcceptanceLetter } = require('./AcceptanceLetter');

/**
 * Landlord decisions on applications (CONTRACTS §5): pending -> accepted|declined, only ever on
 * the landlord's own listings, each decision appending a platform.events('application.status.changed')
 * outbox row. An acceptance composes the landlord's §10 letter and sends it as the notice, and
 * accepted applicants can then be messaged through the chat service.
 *
 * Applicant names/avatars are resolved over HTTP by IdentityClient (CONTRACTS §1) — this
 * service holds no SQL against the `account` schema.
 */
class ApplicationService {
  static DECISION_STATUS = { accept: 'accepted', decline: 'declined' };

  /**
   * @param {object} deps `pay` (the money peer) and `negotiations` (for the thread id that ties a
   *        rent to the rounds that agreed it) are optional so a caller that only reads applications
   *        — and every unit test of the decision machine — can be built without a payments service.
   */
  constructor({ db, applications, events, chat, identity, config, notify = null, pay = null, negotiations = null }) {
    this.db = db;
    this.applications = applications;
    this.events = events;
    this.chat = chat;
    this.identity = identity;
    this.notify = notify;
    this.pay = pay;
    this.negotiations = negotiations;
    this.config = config;
  }

  /** Stamps rows with the applicant's display fields from the identity API (60 s cached). */
  async #hydrate(rows) {
    if (!rows || !rows.length) return rows || [];
    const cards = await this.identity.users(rows.map((row) => row.applicant_id));
    return rows.map((row) => {
      const card = cards.get(String(row.applicant_id)) || null;
      return {
        ...row,
        applicant_name: IdentityClient.displayName(card, row.applicant_id),
        applicant_avatar: card ? card.avatar_seed : '',
        applicant_city: card ? card.city : '',
      };
    });
  }

  async forLandlord(landlordId, { status = null, listingId = null, limit = 200 } = {}) {
    return this.#hydrate(await this.applications.forLandlord(landlordId, { status, listingId, limit }));
  }

  async forListing(landlordId, listingId) {
    return this.#hydrate(await this.applications.forListing(landlordId, listingId));
  }

  async get(landlordId, applicationId) {
    const row = await this.applications.findOwned(landlordId, applicationId);
    if (!row) throw HttpError.notFound('That application is not on one of your listings');
    return (await this.#hydrate([row]))[0];
  }

  /**
   * The stored row alone, without the applicant's identity card. Acceptance needs only the room and
   * the move-in date before anything is decided, and paying for an identity round trip there would
   * buy a name the decision does not use.
   */
  async row(landlordId, applicationId) {
    const row = await this.applications.findOwned(landlordId, applicationId);
    if (!row) throw HttpError.notFound('That application is not on one of your listings');
    return row;
  }

  /**
   * Open the stay behind an application that was already accepted — the retry for the moment when
   * `services/payments` was unreachable, or for a listing accepted before this rail existed. The
   * decision is never re-run: this reads the same stored row, so the lease bills exactly the rent
   * and move-in date the host agreed to, and payments' own `UNIQUE (listing_id, resident_user_id)`
   * means pressing the button twice produces one stay, not two.
   *
   * Unlike the acceptance path — where a payments outage must not turn into a 502 that tempts the
   * host to accept the same applicant again — this call may raise. The host asked for a ledger and
   * was refused, so the reason has to reach the page instead of only the log.
   *
   * Read straight from the repository rather than through `get()`: the applicant's name costs an
   * identity round trip that opening a lease has no use for.
   *
   * @returns {Promise<object>} `{ok: true, lease_id, bill_id, existing}` or `{ok: false, problem}`
   */
  async openLedgerFor(landlordId, applicationId) {
    const row = await this.applications.findOwned(landlordId, applicationId);
    if (!row) throw HttpError.notFound('That application is not on one of your listings');
    if (row.status !== 'accepted') {
      throw HttpError.conflict('A stay opens when you accept an application, so this one has to be accepted first');
    }
    if (!this.pay) throw HttpError.upstream('This portal is not connected to the payments service');
    return this.#openLedger(row, landlordId);
  }

  /**
   * The applicant's rental details, as frozen when they applied. Ownership is checked
   * twice over: the row must be on one of this landlord's listings (SQL), and account
   * will not answer for a grant naming a different landlord (HTTP).
   *
   * Every failure here degrades to `{available: false}` — an application the landlord
   * can still decide must not turn into a 500 page because the identity service is
   * having a bad minute.
   *
   * @returns {Promise<{available: boolean, application_id: string, reason?: string, shared_at?: string, tenant?: object}>}
   */
  async identityFor(landlordId, applicationId, cookie = '') {
    const row = await this.applications.findOwned(landlordId, applicationId);
    if (!row) throw HttpError.notFound('That application is not on one of your listings');
    const base = { application_id: String(row.id) };
    const token = String(row.disclosure_token || '');
    if (!token) return { ...base, available: false, reason: 'not_shared' };

    let shared = null;
    try {
      shared = await this.identity.sharedProfile(token, cookie);
    } catch (err) {
      Logger.warn(`shared profile could not be read for application ${row.id}: ${err.message}`);
      return { ...base, available: false, reason: 'unavailable' };
    }
    if (!shared) return { ...base, available: false, reason: 'expired' };

    return { ...base, available: true, shared_at: shared.shared_at, tenant: shared.tenant };
  }

  /** Rows grouped per listing for the /applications page (Business-Manager style stack of cards). */
  async groupedForLandlord(landlordId, { status = null, listingId = null } = {}) {
    const rows = await this.forLandlord(landlordId, { status, listingId });
    const byListing = new Map();
    for (const row of rows) {
      const key = String(row.listing_id);
      if (!byListing.has(key)) {
        byListing.set(key, {
          listing_id: row.listing_id,
          listing_title: row.listing_title,
          listing_city: row.listing_city,
          listing_rent: row.listing_rent,
          listing_status: row.listing_status,
          applications: [],
        });
      }
      byListing.get(key).applications.push(row);
    }
    return { groups: [...byListing.values()], total: rows.length };
  }

  async pendingSummary(landlordId) {
    return this.applications.pendingSummary(landlordId);
  }

  /** L1's attention band: how many pending applications have been waiting `days` or longer. */
  async stalePending(landlordId, days = 3) {
    return this.applications.stalePending(landlordId, days);
  }

  /**
   * The one question another desk asks this service about a person and a unit: does this applicant hold an
   * application on this listing, in this state, and has the acceptance been answered? (`services/provider`'s
   * §5 tenancy proof, src/core/MarketClient.js:16.)
   *
   * Deliberately a pair lookup rather than a filtered list. `applications.application` carries a member's
   * message, income and employment, and an endpoint that would accept `listing_id` on its own could be used
   * to walk the platform's applicants out of the building. Scoping by the applicant id costs nothing — the
   * unique key is (listing_id, applicant_id) — and it means every answer this route gives is about one named
   * person asking about their own home.
   *
   * No landlord scope is applied, because there is no landlord here: the caller is a service acting on the
   * member's behalf, and it is provider's job to refuse a member who is not on the row.
   */
  async pair({ listingId, applicantId, status = null }) {
    const row = await this.applications.findForPair(applicantId, listingId);
    if (!row) return null;
    if (status && String(row.status) !== String(status)) return null;
    return row;
  }

  /**
   * @param {{decision: string, note?: string}} payload
   * @param {{id: string, role: string}} actor landlord identity
   */
  async decide(landlordId, applicationId, payload, actor) {
    const { decision, note, errors } = Validators.decision(payload);
    if (Object.keys(errors).length) throw HttpError.validation(errors, 'Decision could not be recorded');
    const status = ApplicationService.DECISION_STATUS[decision];
    const before = await this.get(landlordId, applicationId);
    if (before.status !== 'pending') {
      throw HttpError.conflict(`This application was already ${before.status}`);
    }
    // §10: only an acceptance carries a letter. It is composed here, once, from the listing's
    // wording — the applicant then reads the same text on their application page that the
    // engine delivered, even if the landlord edits the template tomorrow.
    const letter = status === 'accepted' ? await this.#letterFor(before, landlordId, note) : null;
    const result = await this.db.tx(async (client) => {
      // The status change and the outbox row commit together: a failed event insert must not
      // leave an accepted application whose `application.status.changed` notice was never queued.
      const decided = await this.applications.decide(
        landlordId, applicationId, status, note || null,
        letter ? letter.body : '', client,
      );
      const event = await this.events.record('application.status.changed', String(actor?.id ?? landlordId), {
        application_id: String(decided.id),
        listing_id: String(decided.listing_id),
        listing_title: decided.listing_title,
        landlord_id: String(landlordId),
        applicant_user_id: String(decided.applicant_id),
        applicant_name: before.applicant_name,
        from: before.status,
        to: decided.status,
        decision,
        note: note || null,
        channels: letter ? letter.channels.join(',') : null,
        decided_at: decided.decided_at,
      }, client);
      return { decided, event };
    });
    Logger.info(`application ${applicationId} ${before.status} -> ${result.decided.status}`);
    const notice = this.notify && await this.notify.send({
      recipient: result.decided.applicant_id,
      // The landlord's premium channels are the point of a letter, and the plan that pays
      // for them is the landlord's — so the send is metered against them, not the applicant.
      owner: landlordId,
      kind: 'application.decision',
      // The engine's template reads a status, not the button verb: "accept" would
      // render as "Application declined".
      vars: { decision: result.decided.status, listing_title: result.decided.listing_title, applicant_name: before.applicant_name },
      title: letter ? letter.title : undefined,
      body: letter ? letter.body : undefined,
      channels: letter ? letter.channels : undefined,
      link: `${this.config.urls.web}/applications/${result.decided.id}`,
    });
    // The rent rail's first call: an acceptance is the moment a stay begins, so the obligation every
    // later bill is read from is opened here — see #openLedger for why that is best-effort.
    const ledger = status === 'accepted' ? await this.#openLedger(result.decided, landlordId) : null;
    const application = (await this.#hydrate([result.decided]))[0];
    return {
      application,
      from: before.status,
      to: result.decided.status,
      event_id: result.event?.id ?? null,
      chat_available: result.decided.status === 'accepted',
      // What the money side of this acceptance did. `{ok: false, problem: …}` means the person is
      // accepted and the stay still has to be opened — a state /rent shows and can retry, not a
      // decision that failed and dares a second press.
      rent_ledger: ledger,
      notified: !!(notice && notice.ok),
      letter: letter ? letter.body : (application.decision_letter || ''),
      letter_channels: letter ? letter.channels : [],
    };
  }

  /**
   * Turn an acceptance into the obligation every later bill is read from: ask `services/payments` to
   * open the stay (CONTRACTS §8.4 — portal never writes a money row, it asks the service that owns
   * them, and `payments.lease` is where a rent is born).
   *
   * The number billed is the number the two of them reached, in that order: the price a negotiation
   * agreed, then the price the application was made at, then the listing's own rent. Never a figure
   * typed into the page the landlord just clicked.
   *
   * Best-effort and non-throwing, for the same reason the notice is: the decision and its letter have
   * already committed, and a payments service that is down must not become a 502 that tempts a
   * landlord to accept the same applicant twice. What it leaves behind instead is one log line and a
   * `rent_ledger: {ok: false, problem}` on the response, so the missing stay is visible on /rent and
   * can be opened from there.
   *
   * @param {object} decided the accepted row, joined with its listing
   * @param {string|number} landlordId
   * @returns {Promise<null|object>} null when no money peer is wired at all
   */
  async #openLedger(decided, landlordId) {
    if (!this.pay) return null;
    // One chain, in one place: the letter the seeker reads and the lease they will be billed under are
    // decided from the same figure, or §6's lock is a promise the money does not keep.
    const rentZar = Number(AcceptanceLetter.rentOf(decided));
    if (!Number.isFinite(rentZar) || rentZar <= 0) {
      // A stay with no rent figure would bill R 0 for ever, so say which half is missing rather than
      // opening an obligation nobody can collect.
      Logger.warn(`application ${decided.id} accepted with no rent amount: no lease opened`);
      return { ok: false, problem: 'no_rent_amount' };
    }
    // Validators.dateOnly, not String(): this service's pg driver hands a DATE back as the calendar
    // text, but a row built by a test, a peer or a differently configured driver can carry a Date at
    // local midnight — whose UTC form is the day before, and which would otherwise read as "no
    // move-in date" and quietly refuse to bill a guest who has one.
    const start = Validators.dateOnly(decided.move_in_date);
    if (!start) {
      Logger.warn(`application ${decided.id} accepted with no move-in date: no lease opened`);
      return { ok: false, problem: 'no_move_in_date' };
    }
    let negotiationId;
    if (this.negotiations) {
      try {
        negotiationId = await this.negotiations.threadIdForApplication(decided.id);
      } catch (err) {
        // Traceability is a nice-to-have; the stay is not. One line, then open it without the link.
        Logger.warn(`negotiation lookup for application ${decided.id}: ${err.message}`);
      }
    }
    let answer;
    try {
      answer = await this.pay.openLease({
        listingId: Number(decided.listing_id),
        residentUserId: Number(decided.applicant_id),
        hostUserId: Number(landlordId),
        rentZar,
        startDate: start,
        // listings.period also allows 'year'; a lease is billed weekly or monthly, and PayClient falls
        // anything that is not 'week' back to 'month'.
        period: decided.listing_period,
        negotiationId,
      });
    } catch (err) {
      // `PayClient.openLease` turns every transport failure into `{ok: false}`, so a throw reaching
      // here is a defect in this service's own call. It still must not fail the page: the decision, the
      // letter and the outbox row are already committed, and a 502 would tell a landlord their
      // acceptance did not happen when the applicant has already been told it did.
      Logger.warn(`application ${decided.id} accepted but the lease call threw: ${err.message}`);
      return { ok: false, problem: 'payments_unavailable' };
    }
    if (!answer.ok) {
      Logger.warn(`application ${decided.id} accepted but no lease: ${answer.problem || 'payments refused'}`);
      return { ok: false, problem: answer.problem || 'payments_unavailable' };
    }
    Logger.info(`application ${decided.id}: lease ${answer.leaseId}${answer.existing ? ' (already open)' : ''} at R ${rentZar} from ${start}`);
    return { ok: true, lease_id: answer.leaseId, bill_id: answer.billId || null, existing: answer.existing === true };
  }

  /**
   * @param {object} application the pending row, already joined with its listing's letter
   * @param {string|number} landlordId
   * @returns {Promise<{body: string, title: string, channels: string[]}>}
   */
  async #letterFor(application, landlordId, note = '') {
    const cards = await this.identity.users([landlordId]);
    return AcceptanceLetter.compose({
      application,
      landlordName: IdentityClient.displayName(cards.get(String(landlordId)), landlordId),
      note,
    });
  }

  /**
   * Opens (or re-uses) the chat conversation for an application and returns the browser URL to
   * redirect to. A host may message an applicant *before* deciding as well as after accepting — a
   * question about the move-in date or the room is exactly what a decision often waits on — so both
   * `pending` and `accepted` are allowed. A declined or withdrawn applicant is not: the decision is
   * final and there is no thread left to have. Chat being down surfaces as an upstream error the
   * caller flashes.
   */
  async openChat(landlordId, applicationId, { cookie, firstMessage } = {}) {
    const application = await this.get(landlordId, applicationId);
    if (!['pending', 'accepted'].includes(application.status)) {
      throw HttpError.conflict('You can message an applicant while their application is pending or after you have accepted them');
    }
    const { conversation, url } = await this.chat.createConversation({
      listingId: application.listing_id,
      applicantUserId: application.applicant_id,
      landlordUserId: landlordId,
      firstMessage: firstMessage || ChatMessages.for(application),
      cookie,
    });
    return { application, conversation, url };
  }

  toApi(application) {
    return {
      id: String(application.id),
      listing_id: String(application.listing_id),
      listing_title: application.listing_title,
      /** L7's and M3's header line: which unit, in which building ('' when it is not grouped yet). */
      unit: {
        id: String(application.listing_id),
        title: application.listing_title,
        city: application.listing_city,
        status: application.listing_status,
        property_id: application.property_id ? String(application.property_id) : null,
        property_name: application.property_name || '',
      },
      applicant: {
        id: String(application.applicant_id),
        name: application.applicant_name,
        avatar_seed: application.applicant_avatar || '',
        city: application.applicant_city || '',
      },
      status: application.status,
      message: application.message,
      /**
       * A DATE column arrives as a Date at local midnight. Left as it is, JSON.stringify
       * renders it as a UTC instant and a consumer that reads the first ten characters gets the
       * day before. The portal spells a calendar day `YYYY-MM-DD` everywhere else
       * (AvailabilityService.iso), so this is that same canonical form, not a new rule.
       */
      move_in_date: Validators.dateOnly(application.move_in_date) || null,
      occupants: application.occupants,
      monthly_income: application.monthly_income === null ? null : Number(application.monthly_income),
      employment: application.employment,
      decision_note: application.decision_note,
      /** §10 the letter as it went out, or '' for a decline / a pre-existing row. */
      decision_letter: application.decision_letter || '',
      /** true when this applicant's details were frozen for you at apply time. */
      disclosure_shared: String(application.disclosure_token || '') !== '',
      created_at: application.created_at,
      decided_at: application.decided_at,
    };
  }
}

module.exports = { ApplicationService };
