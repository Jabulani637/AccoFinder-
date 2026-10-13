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

  constructor({ db, applications, events, chat, identity, config, notify = null }) {
    this.db = db;
    this.applications = applications;
    this.events = events;
    this.chat = chat;
    this.identity = identity;
    this.notify = notify;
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
      const decided = await this.applications.decide(
        landlordId, applicationId, status, note || null, letter ? letter.body : '',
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
    const application = (await this.#hydrate([result.decided]))[0];
    return {
      application,
      from: before.status,
      to: result.decided.status,
      event_id: result.event?.id ?? null,
      chat_available: result.decided.status === 'accepted',
      notified: !!(notice && notice.ok),
      letter: letter ? letter.body : (application.decision_letter || ''),
      letter_channels: letter ? letter.channels : [],
    };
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
   * Opens (or re-uses) the chat conversation for an accepted application and returns the
   * browser URL to redirect to. Chat being down surfaces as an upstream error the caller flashes.
   */
  async openChat(landlordId, applicationId, { cookie, firstMessage } = {}) {
    const application = await this.get(landlordId, applicationId);
    if (application.status !== 'accepted') {
      throw HttpError.conflict('You can only message an applicant you have accepted');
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
