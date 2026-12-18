'use strict';

const Application = require('../models/Application');
const HttpError = require('../core/HttpError');
const EventRepository = require('../repositories/EventRepository');

/**
 * ApplicationService — the seeker side of the marketplace flow
 * (browse → apply → landlord decides), and the only writer to
 * `applications.application` plus its outbox events.
 *
 * Rules enforced here:
 *  - you may only apply to a listing you are allowed to see (live),
 *  - your stored profile must hold everything a landlord needs before an application
 *    is filed (ProfileService.gate, whose REQUIRED list is account's),
 *  - applying freezes the seeker's identity for that landlord through account
 *    (ProfileService.share) *before* the row exists, and stores only the token,
 *  - the UNIQUE (listing_id, applicant_id) constraint decides duplicates → 409,
 *  - a bulk run asks the gate once, files what it can, and reports every listing's outcome —
 *    it never half-applies because account went quiet (that error is rethrown),
 *  - only your own `pending` application can be withdrawn,
 *  - every accepted transition appends `platform.events` (CONTRACTS §5).
 *
 * Fixture listings (CF_FIXTURES=1) have no `listings.listing` row, so an
 * application against one is kept in an in-process store with the same
 * duplicate/withdraw semantics — it cannot write to the DB without faking rows, and
 * it shares no identity because there is no landlord row to share it with. It also
 * publishes nothing: an outbox event or a landlord notice naming a real member, for an
 * application no one will ever assess, is worse than silence.
 */
class ApplicationService {
  /** Listings one bulk run may name — a ceiling, not a feature flag. */
  static get MAX_BULK() { return 20; }

  /**
   * The id the first seeded demo application carries. The in-memory sequence hands fixture rows a
   * negative id (they are not `applications.application` rows), but the demo rows are reached through
   * `/applications/:id`, whose controller refuses 0 and below — so these get a positive id high enough
   * to sit clear of any real serial, and the list's own "Track" link resolves.
   */
  static DEMO_APP_ID_BASE = 9000000;

  /** @param {{applicationRepo, listingService, eventRepo, profileService, notify, logger, config, promotionService?, community?}} deps */
  constructor({ applicationRepo, listingService, eventRepo, profileService, notify, logger, config, promotionService = null, community = null }) {
    this.applications = applicationRepo;
    this.listings = listingService;
    this.events = eventRepo;
    this.profiles = profileService || null;
    this.notify = notify || null;
    this.config = config;
    // §3's discount, asked for the listing the moment before it is filed against — the application row
    // has to remember the rent the seeker was actually shown, and after this request that number is gone
    // from every other place on the platform. Optional: no service, no discount, and a plain Apply at the
    // asking rent is a true price rather than a broken one.
    this.promotions = promotionService || null;
    /** Optional: no community service wired means confirmation stays a receipt and opens no room. */
    this.communities = community || null;
    this.logger = logger ? logger.child('applications') : null;
    /** @type {Map<string, Application>} key `${listingId}:${applicantId}` */
    this.fixtureStore = new Map();
    this.fixtureSeq = -1;
  }

  static key(listingId, applicantId) { return `${Number(listingId)}:${Number(applicantId)}`; }

  /**
   * The two price columns one plain Apply writes (§6).
   *
   * `quoted_rent_zar` is the figure the seeker was *shown*, which after `attachOne()` is
   * `listing.shownRentZar`: the discount while a window runs, the asking rent otherwise. The source travels
   * with the number because a figure below the listing's rent labelled 'listed' reads as a mistake, and it
   * is the word the decision letter and the seeker's own page choose between. A unit with no rent recorded
   * (a POA listing) quotes nothing at all — `null` is the truth, where a frozen zero would not be.
   */
  static priceSnapshot(listing) {
    const shown = listing && Number.isFinite(listing.shownRentZar) ? listing.shownRentZar : null;
    return {
      quotedRentZar: shown,
      priceSource: listing && listing.isDiscounted ? 'promotion' : 'listed',
    };
  }

  /**
   * The gate is asked once for the whole run, so a seeker applying to five places
   * makes one call to account rather than five.
   *
   * @param {{listingIds: Array<number|string>, user: object, body: object, cookie?: string}} input
   * @returns {Promise<{results: Array<object>, applied: number, already_applied: number}>}
   */
  async applyMany({ listingIds, user, body, cookie = '' }) {
    const ids = [...new Set((Array.isArray(listingIds) ? listingIds : [])
      .map((value) => Number(value)).filter((value) => Number.isInteger(value) && value > 0))];
    if (!ids.length) throw HttpError.badRequest('Choose at least one place to apply for.');
    if (ids.length > ApplicationService.MAX_BULK) {
      throw HttpError.badRequest(`Apply to ${ApplicationService.MAX_BULK} places at a time — you chose ${ids.length}.`);
    }

    const check = Application.validate(body || {});
    if (!check.ok) throw ApplicationService.invalidForm(check);

    const gate = await this.gateFor(user, cookie);
    if (gate && !gate.ready) throw ApplicationService.profileIncomplete(gate);

    const results = [];
    for (const id of ids) {
      try {
        const { application } = await this.apply({ listingId: id, user, body, cookie, gate });
        results.push({
          listing_id: id, outcome: 'applied', application_id: application.id,
          status: application.status, status_url: `/applications/${application.id}`,
        });
      } catch (err) {
        // A listing that is gone or already applied to is that row's news, not the run's.
        // Anything else — account down, portal refusing the grant — stops the run, because
        // an application the landlord cannot assess is worse than one that was never sent.
        if (err instanceof HttpError && err.code === 'already_applied') {
          results.push({
            listing_id: id, outcome: 'already_applied',
            application_id: err.application ? err.application.id : null,
          });
          continue;
        }
        if (err instanceof HttpError && err.status === 404) {
          results.push({ listing_id: id, outcome: 'not_available', reason: err.message });
          continue;
        }
        throw err;
      }
    }

    return {
      results,
      applied: results.filter((r) => r.outcome === 'applied').length,
      already_applied: results.filter((r) => r.outcome === 'already_applied').length,
    };
  }

  /** @returns {HttpError} the same 400 the single apply answers for a bad body */
  static invalidForm(check) {
    const err = HttpError.badRequest(
      check.errors.message || check.errors.move_in_date || check.errors.occupants
      || check.errors.monthly_income || 'Please fix the highlighted fields.',
    );
    err.code = 'validation_failed';
    err.details = check.errors;
    return err;
  }

  /** @returns {HttpError} the same 409 the single apply answers for an empty profile */
  static profileIncomplete(gate) {
    return new HttpError(409, 'profile_incomplete',
      'Fill in your details before you apply — a landlord cannot assess what is missing.',
      {
        missing: gate.missing, missing_labels: gate.missingLabels,
        percent: gate.percent, profile_url: '/profile',
      });
  }

  /**
   * @param {{listingId: number, user: object, body: object, cookie?: string, gate?: object|null}} input
   * @returns {Promise<{application: Application, duplicate: boolean, fixtures: boolean}>}
   */
  async apply({ listingId, user, body, cookie = '', gate }) {
    const { listing } = await this.listings.findViewable(listingId);
    // The discount is read here, and nowhere later: `quoted_rent_zar` is the figure this page showed, and
    // a window can be taken back by the landlord between this request and the landlord's decision.
    // Fixtures are refused by the rollout gate inside `attachOne`, so a demo row never asks portal.
    if (this.promotions) await this.promotions.attachOne(listing);
    const check = Application.validate(body || {});
    if (!check.ok) throw ApplicationService.invalidForm(check);

    const existing = await this.forListing(listing.id, user.id);
    if (existing) {
      const conflict = new HttpError(409, 'already_applied', 'You have already applied for this listing.');
      conflict.application = existing;
      throw conflict;
    }

    // The stored profile *is* the application form, so an empty one is not an
    // application: refused here, on the server, because POST /api/listings/:id/apply
    // is a public API and a hidden button is not a gate.
    const verdict = gate === undefined ? await this.gateFor(user, cookie) : gate;
    if (verdict && !verdict.ready) throw ApplicationService.profileIncomplete(verdict);

    // Applying is the consent act, so the freeze happens before the row: if account
    // cannot answer, nothing is filed rather than an application no one can assess.
    const disclosureToken = listing.isFixture ? '' : await this.disclose(listing, user, cookie);

    if (listing.isFixture) return this.applyFixture({ listing, user, values: check.values });
    return this.applyDatabase({ listing, user, values: check.values, disclosureToken });
  }

  /**
   * `null` when there is nothing to ask or nothing to ask it to: without a profile
   * service wired up, or while account is down, we have no verdict to enforce and
   * disclose() answers the outage in its own words a line later.
   *
   * @returns {Promise<{ready: boolean}|null>}
   */
  async gateFor(user, cookie) {
    if (!this.profiles || !user) return null;
    const gate = await this.profiles.gate(user, cookie);
    return gate.available ? gate : null;
  }

  /** @returns {Promise<string>} the token for `applications.application.disclosure_token` */
  async disclose(listing, user, cookie) {
    if (!this.profiles) {
      throw new HttpError(502, 'identity_unavailable', 'Applying needs the identity service, which is not wired up here.');
    }
    if (!listing.landlordId) {
      throw new HttpError(502, 'listing_has_no_landlord', 'This listing has no landlord to send your details to.');
    }
    return this.profiles.share({ user, listingId: listing.id, landlordUserId: listing.landlordId, cookie });
  }

  async applyDatabase({ listing, user, values, disclosureToken = '' }) {
    const price = ApplicationService.priceSnapshot(listing);
    const row = await this.applications.insertIfAbsent({
      listingId: listing.id,
      applicantId: user.id,
      message: values.message,
      moveInDate: values.moveInDate,
      occupants: values.occupants,
      monthlyIncome: values.monthlyIncome,
      employment: values.employment,
      disclosureToken,
      quotedRentZar: price.quotedRentZar,
      priceSource: price.priceSource,
    });

    if (!row) {
      const found = await this.forListing(listing.id, user.id);
      const conflict = new HttpError(409, 'already_applied', 'You have already applied for this listing.');
      conflict.application = found;
      throw conflict;
    }

    const application = Application.fromRow(row, { listing });
    await this.publishCreated({ application, listing, user });
    return { application, duplicate: false, fixtures: false };
  }

  /** CF_FIXTURES=1 path: in-memory, no DB writes, and no outbox event or notice — see the class note. */
  applyFixture({ listing, user, values }) {
    const key = ApplicationService.key(listing.id, user.id);
    if (this.fixtureStore.has(key)) {
      const conflict = new HttpError(409, 'already_applied', 'You have already applied for this listing.');
      conflict.application = this.fixtureStore.get(key);
      throw conflict;
    }
    const application = new Application({
      id: this.fixtureSeq--,
      listingId: listing.id,
      applicantId: user.id,
      status: 'pending',
      message: values.message,
      moveInDate: values.moveInDate,
      occupants: values.occupants,
      monthlyIncome: values.monthlyIncome,
      employment: values.employment,
      createdAt: new Date().toISOString(),
      // The same two fields the database row gets, so a view never has to know which face it is reading.
      // A fixture is outside the rollout gate, so its source is always 'listed' and its quote is the rent
      // the demo row carries — which is also the only price anyone ever saw on it.
      quotedRentZar: ApplicationService.priceSnapshot(listing).quotedRentZar,
      priceSource: 'listed',
      listing,
      isFixture: true,
    });
    this.fixtureStore.set(key, application);
    if (this.logger) this.logger.info('fixture application recorded (CF_FIXTURES=1, not written to DB)', {
      listingId: listing.id, applicantId: user.id,
    });
    return { application, duplicate: false, fixtures: true };
  }

  /** CONTRACTS §3.4 outbox + §6 notice: tell the portal, and tell the landlord. */
  async publishCreated({ application, listing, user }) {
    const event = await this.events.record(EventRepository.TYPES.APPLICATION_CREATED, String(user.id), {
      application_id: application.id,
      listing_id: listing.id,
      listing_title: listing.title,
      applicant_user_id: user.id,
      applicant_name: user.fullName || '',
      landlord_user_id: listing.landlordId || null,
      status: application.status,
      occupants: application.occupants,
      desired_move_in: application.moveInDate,
    });
    if (this.notify && listing.landlordId) {
      await this.notify.send({
        recipient: listing.landlordId,
        kind: 'application.new',
        vars: {
          applicant_name: user.fullName || '',
          listing_title: listing.title,
        },
        link: `${this.config.portalUrl}/applications/${application.id}`,
      });
    }
    return event;
  }

  /** @returns {Promise<Application|null>} */
  async forListing(listingId, applicantId) {
    if (!applicantId) return null;
    const fixture = this.fixtureStore.get(ApplicationService.key(listingId, applicantId));
    if (fixture) return fixture;
    const row = await this.applications.findForListingAndApplicant(Number(listingId), Number(applicantId));
    return row ? Application.fromRow(row) : null;
  }

  /**
   * Badges the feed/grid: which of these listings has my application, and where
   * it stands. Adds `applicationStatus` to each Listing in place.
   */
  async attachStatuses(items = [], user) {
    if (!user || !items.length) return items;
    const rows = await this.applications.statusByApplicant(items.map((i) => i.id), user.id).catch(() => []);
    const byId = new Map(rows.map((r) => [Number(r.listing_id), r.status]));
    for (const item of items) {
      const fixture = this.fixtureStore.get(ApplicationService.key(item.id, user.id));
      item.applicationStatus = byId.get(Number(item.id)) || (fixture ? fixture.status : null);
    }
    return items;
  }

  /** My applications, newest first, each carrying its Listing. */
  async listForUser(userId) {
    // A database that will not answer costs the seeker their DB rows, not the whole page: the
    // in-memory applications this process holds (CF_FIXTURES=1, and the demo seeker's history) are
    // still theirs to see. The same swallow-and-log the status badges use a few lines up.
    const rows = await this.applications.listForUser(userId).catch((err) => {
      if (this.logger) this.logger.warn('applications not read', { message: err.message });
      return [];
    });
    const out = rows.map((row) => Application.fromRow(row, {
      listing: {
        id: row.listing_id ?? row.listingId,
        title: row.listing_title,
        city: row.listing_city,
        rent_zar: row.listing_rent,
        period: row.listing_period,
        status: row.listing_status,
        capacity: row.listing_capacity,
        rooms: row.listing_rooms,
        bathrooms: row.listing_bathrooms,
        landlord_id: row.listing_landlord_id,
        photos: row.listing_photo ? [{ path: row.listing_photo, position: 0 }] : [],
      },
    }));
    const fixtures = [...this.fixtureStore.values()].filter((a) => Number(a.applicantId) === Number(userId));
    return this.#decoratePrices([...fixtures, ...out].sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)));
  }

  /**
   * CF_FIXTURES=1: give the sample seeker a short history, so /applications is a page of rows rather
   * than an empty state on a host that has neither a database nor an account service.
   *
   * Each row is filed through `applyFixture` — the same in-memory path a demo application made in
   * this process takes, with no outbox event and no notice — and the second is then walked to
   * `accepted`, because that is the row whose pill, letter and money link the page was laid out for.
   * Idempotent: `applyFixture` keys by (listing, seeker), so a second boot writes nothing new.
   *
   * @param {{userId: number, listingIds?: number[]}} spec
   * @returns {Promise<number>} how many rows were seeded
   */
  async seedDemo({ userId, listingIds = [] } = {}) {
    const who = Number(userId);
    if (!Number.isInteger(who) || who <= 0) return 0;
    const DAY = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const plan = [
      { status: 'pending', days: 2 },
      { status: 'accepted', days: 9 },
    ];
    let seeded = 0;
    for (let i = 0; i < listingIds.length && i < plan.length; i += 1) {
      if (this.fixtureStore.has(ApplicationService.key(listingIds[i], who))) continue;
      let listing;
      try {
        ({ listing } = await this.listings.findViewable(listingIds[i]));
      } catch (err) {
        if (this.logger) this.logger.warn('demo application skipped', { listingId: listingIds[i], message: err.message });
        continue;
      }
      const { application } = this.applyFixture({
        listing,
        user: { id: who },
        values: {
          message: 'I work nearby and keep a quiet routine — could I come and see the place this weekend?',
          moveInDate: new Date(now + 21 * DAY).toISOString().slice(0, 10),
          occupants: 1,
          monthlyIncome: 18000,
          employment: 'Employed full time',
        },
      });
      // A positive id, so the "Track" link the list prints resolves (see DEMO_APP_ID_BASE).
      application.id = ApplicationService.DEMO_APP_ID_BASE + i;
      application.createdAt = new Date(now - plan[i].days * DAY).toISOString();
      if (plan[i].status === 'accepted') {
        application.status = 'accepted';
        application.decidedAt = new Date(now - (plan[i].days - 2) * DAY).toISOString();
        application.decisionLetter = 'Welcome to the home. Your lease starts on the first of next month and the keys are with the caretaker.';
        application.decisionNote = 'Pleased to have you — please bring the signed lease on move-in day.';
      }
      seeded += 1;
    }
    return seeded;
  }

  /**
   * The listing beside each application, priced as it is advertised today.
   *
   * These pages quote their own frozen `quoted_rent_zar` first and only mention the unit's current figure
   * beside it, so the discount has to be read for that sentence to be true — a tracker that said "this
   * place shows R6 500 now" while the page it links to shows R6 000 is two prices for one unit on one
   * screen, which is what §6 exists to stop. Soft like every other peer read here: no answer, no mention,
   * and the frozen figure is the one the seeker came to check either way.
   */
  async #decoratePrices(applications = []) {
    if (!this.promotions) return applications;
    const listings = applications.map((application) => application.listing).filter(Boolean);
    if (listings.length) await this.promotions.attach(listings);
    return applications;
  }

  /** Ownership gate for /applications/:id/* — 404 unknown, 403 someone else's. */
  async getOwned(id, user) {
    const num = Number(id);
    if (!Number.isFinite(num) || num <= 0) throw HttpError.notFound('That application does not exist.');
    const fixture = [...this.fixtureStore.values()].find((a) => Number(a.id) === num);
    if (fixture) {
      if (Number(fixture.applicantId) !== Number(user.id)) throw HttpError.forbidden('Not your application.', 'not_yours');
      return fixture;
    }
    const row = await this.applications.findById(num);
    if (!row) throw HttpError.notFound('That application does not exist.');
    if (Number(row.applicant_id) !== Number(user.id)) {
      throw HttpError.forbidden('Not your application.', 'not_yours');
    }
    const one = Application.fromRow(row, {
      listing: {
        id: row.listing_id,
        title: row.listing_title,
        city: row.listing_city,
        rent_zar: row.listing_rent,
        period: row.listing_period,
        status: row.listing_status,
        landlord_id: row.listing_landlord_id,
        photos: row.listing_photo ? [{ path: row.listing_photo, position: 0 }] : [],
      },
    });
    // The tracking page repeats the same two figures — the one filed at and the one on the unit now — so
    // it reads the discount through the same door the list does, in a batch of one.
    await this.#decoratePrices([one]);
    return one;
  }

  /**
   * pending → withdrawn, own row only (CONTRACTS §5), plus the outbox event so
   * the portal can drop the applicant from its list.
   */
  async withdraw(id, user) {
    const application = await this.getOwned(id, user);
    if (!application.canWithdraw) {
      throw new HttpError(409, 'not_withdrawable', `An application that is already ${application.status} cannot be withdrawn.`);
    }

    if (application.isFixture) {
      application.status = 'withdrawn';
      this.fixtureStore.set(ApplicationService.key(application.listingId, application.applicantId), application);
    } else {
      const row = await this.applications.withdraw(application.id, user.id);
      if (!row) {
        throw new HttpError(409, 'not_withdrawable', 'This application was decided before you acted — refresh to see its status.');
      }
      application.status = 'withdrawn';
    }

    await this.events.record('application.status.changed', String(user.id), {
      application_id: application.id,
      listing_id: application.listingId,
      applicant_user_id: user.id,
      landlord_user_id: application.listing ? application.listing.landlordId : null,
      from_status: 'pending',
      to_status: 'withdrawn',
      reason: 'seeker withdrew',
    });
    return application;
  }

  /**
   * The member answers the acceptance: "yes, I am moving in".
   *
   * The status is deliberately untouched. Portal's `decide()` wrote `accepted`, and that row is the host's
   * record of what they decided — overwriting it with a fifth value would destroy the one fact the host's own
   * desk still shows, and would make a declined-then-appealed thread unreadable. `confirmed_at` is the
   * member's half of the same handshake, sitting beside it, which is why the guard is a status test plus a
   * null test rather than a state machine.
   *
   * Confirming is also the door into the building's community room, so it is the one place the join is
   * *pushed* rather than waited for. The join is soft: chat being down must not undo an acceptance the member
   * already has, and `CommunityService.ensure()` re-drives it from `/community` on the next read.
   *
   * @returns {Promise<{application: Application, confirmed: boolean}>} `confirmed: false` is the idempotent
   *   answer — the row was already confirmed, so nothing was written and the page says so.
   */
  async confirm(id, user) {
    const application = await this.getOwned(id, user);
    if (application.status !== 'accepted') {
      throw new HttpError(409, 'not_confirmable',
        `Only an approved application can be confirmed — this one is ${application.status}.`);
    }
    if (application.confirmedAt) return { application, confirmed: false };

    if (application.isFixture) {
      application.confirmedAt = new Date().toISOString();
      this.fixtureStore.set(ApplicationService.key(application.listingId, application.applicantId), application);
    } else {
      const row = await this.applications.confirm(application.id, user.id);
      // The row moved under us (withdrawn, or a second tab confirmed it) — report the truth, not a lie.
      if (!row) throw new HttpError(409, 'not_confirmable',
        'This application is no longer awaiting your confirmation — refresh to see where it stands.');
      application.confirmedAt = row.confirmed_at;
    }

    await this.events.record(EventRepository.TYPES.APPLICATION_CONFIRMED, String(user.id), {
      application_id: application.id,
      listing_id: application.listingId,
      applicant_user_id: user.id,
      landlord_user_id: application.listing ? application.listing.landlordId : null,
      confirmed_at: application.confirmedAt,
    });

    if (this.communities) {
      const joined = await this.communities.joinOnConfirmation({ user, application });
      if (joined && joined.error && this.logger) {
        this.logger.warn('community join deferred', { listingId: application.listingId, message: joined.error });
      }
    }
    return { application, confirmed: true };
  }
}

module.exports = ApplicationService;
