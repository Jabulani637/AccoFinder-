'use strict';

/**
 * The in-memory stand-in `test/negotiation-flow.test.js` and `test/collect-window.test.js` share.
 *
 * It is written from the SQL in `src/repositories/NegotiationRepository.js`, not from its methods, so
 * the four facts the database is the only author of still have to hold here: one live thread per
 * (listing, applicant), one offer per round, a compare-and-set on the status or the clock a caller
 * read, and the open offer being the only number a thread answers to. The computed flags —
 * `turn_over`, `collecting`, `collect_due` — are re-derived from the fake clock the same way the
 * SELECT derives them from Postgres's, which is what lets a test write 'the window has passed' as a
 * timestamp rather than as a stub.
 */
const { NegotiationService } = require('../../src/services/NegotiationService');
const { HttpError } = require('../../src/core/HttpError');

const HOUR = 3600000;
const LANDLORD = 3;
const SEEKER = 4;
const OTHER_SEEKER = 6;

/**
 * Fixture dates are relative to the day the suite runs, not typed into the file. A fixed
 * move-in date is a test that starts failing the morning the calendar passes it, for a
 * reason that has nothing to do with the code under test.
 */
const soon = (days) => new Date(Date.now() + days * 24 * HOUR).toISOString().slice(0, 10);
const MOVE_IN = soon(30);

/** The row `NegotiationRepository.findListing` returns — every column a pricing rule reads. */
const LISTING = {
  id: 7, property_id: 2, landlord_id: LANDLORD, title: 'Flat 3, Klipfontein Court',
  description: 'Two rooms with own entrance.', address: '12 Klipfontein Rd, Cape Town',
  city: 'Cape Town', suburb: 'Klipfontein', lat: -33.92, lng: 18.42, status: 'live',
  rent_zar: 6500, deposit_zar: 6500, period: 'month', min_lease_months: 12, capacity: 2,
  rooms: 2, bathrooms: 1, area_sqm: 48, type_id: 3, approval_letter: null,
  available_from: soon(7), pricing_mode: 'negotiable', pricing_tier: 'standard',
  price_floor_zar: null, auto_accept_zar: null, auto_reject_zar: null,
  max_offer_rounds: 3, offer_turn_hours: 24, offer_collect_hours: 0,
};
const APPLICATION = {
  id: 9, listing_id: LISTING.id, applicant_id: SEEKER, status: 'pending',
  message: 'Two of us, both working nearby.', occupants: 2, monthly_income: null, employment: '',
  move_in_date: MOVE_IN, decision_note: null, disclosure_token: 'tok-9',
  quoted_rent_zar: null, agreed_rent_zar: null, price_source: 'listed', price_locked_at: null,
};

/** The offer whose turn it is, in the same LATERAL … LIMIT 1 shape the real read uses. */
const openOf = (store, threadId) => store.offers
  .filter((offer) => offer.negotiation_id === threadId && offer.outcome === 'open')
  .sort((a, b) => b.round - a.round)[0] || null;

/**
 * The joined row `NegotiationRepository.SELECT_SQL` returns, assembled from the same three tables:
 * listing columns under their `listing_` names, the application's two price columns, and the open
 * offer on its own. `turn_over` is computed, not stored, exactly as the SQL computes it.
 */
function joined(store, thread) {
  const listing = store.listings.get(String(thread.listing_id));
  const application = store.applications.get(String(thread.application_id));
  const open = openOf(store, thread.id);
  const at = (key) => (open ? open[key] : null);
  return {
    ...thread,
    listing_title: listing.title, listing_city: listing.city, listing_status: listing.status,
    listing_rent: listing.rent_zar, listing_period: listing.period,
    listing_deposit: listing.deposit_zar, listing_deposit_zar: listing.deposit_zar,
    listing_suburb: listing.suburb, listing_available_from: listing.available_from,
    min_lease_months: listing.min_lease_months, listing_min_lease: listing.min_lease_months,
    listing_min_lease_months: listing.min_lease_months,
    pricing_mode: listing.pricing_mode, pricing_tier: listing.pricing_tier,
    price_floor_zar: listing.price_floor_zar, auto_accept_zar: listing.auto_accept_zar,
    auto_reject_zar: listing.auto_reject_zar, max_offer_rounds: listing.max_offer_rounds,
    offer_turn_hours: listing.offer_turn_hours, offer_collect_hours: listing.offer_collect_hours,
    application_status: application.status, application_occupants: application.occupants,
    application_move_in_date: application.move_in_date,
    disclosure_token: application.disclosure_token,
    quoted_rent_zar: application.quoted_rent_zar, agreed_rent_zar: application.agreed_rent_zar,
    price_source: application.price_source, price_locked_at: application.price_locked_at,
    offer_id: at('id'), offer_round: at('round'), offer_author_role: at('author_role'),
    offer_author_id: at('author_id'), offer_rent_zar: at('rent_zar'),
    offer_deposit_zar: at('deposit_zar'), offer_lease_months: at('lease_months'),
    offer_move_in_date: at('move_in_date'), offer_message: at('message'),
    offer_created_at: at('created_at'),
    turn_over: NegotiationService.LIVE.includes(thread.status)
      && thread.turn_expires_at && new Date(thread.turn_expires_at) <= new Date() ? 1 : 0,
    // The §4 collection flags, same rule and same clock as turn_over above: a window is a fact about
    // now, not a column anybody sets, and the fake that pretends to be Postgres has to say so too.
    collecting: NegotiationService.LIVE.includes(thread.status)
      && thread.collect_until && new Date(thread.collect_until) > new Date() ? 1 : 0,
    collect_due: thread.status === 'awaiting_landlord' && thread.collect_until
      && new Date(thread.collect_until) <= new Date() && !thread.turn_expires_at ? 1 : 0,
    offer_count: store.offers.filter((offer) => offer.negotiation_id === thread.id).length,
  };
}

/**
 * @param {object} [seed] `listing`/`application` patch the default rows, `otherListing` and
 *   `extraApplications` add rows, `threads`/`offers` start the store with live data, `config` patches
 *   the pricing numbers, `hybridOff` drops the landlord off the rollout, `pay`/`payMode`/`notifyMode`
 *   /`chatMode`/`identityDown` fail one peer at a time, `listingService: false` unwires the save.
 */
function world(seed = {}) {
  const store = {
    listings: new Map(),
    applications: new Map(),
    threads: (seed.threads || []).map((row) => ({ ...row })),
    offers: (seed.offers || []).map((row) => ({ ...row })),
    nextThread: Math.max(0, ...(seed.threads || []).map((row) => row.id)) + 1,
    nextOffer: Math.max(0, ...(seed.offers || []).map((row) => row.id)) + 1,
    nextApp: 100,
  };
  store.listings.set(String(LISTING.id), { ...LISTING, ...(seed.listing || {}) });
  if (seed.otherListing) store.listings.set(String(seed.otherListing.id), { ...LISTING, ...seed.otherListing });
  store.applications.set(String(APPLICATION.id), { ...APPLICATION, ...(seed.application || {}) });
  for (const extra of seed.extraApplications || []) {
    store.applications.set(String(extra.id), { ...APPLICATION, ...extra });
  }

  const byPair = (listingId, applicantId) => store.threads
    .filter((row) => String(row.listing_id) === String(listingId)
      && String(row.applicant_id) === String(applicantId));

  // ---------------------------------------------------------------- the repository half
  const negotiations = {
    findListing: async (listingId, landlordId = null) => {
      const row = store.listings.get(String(listingId));
      if (!row) return null;
      if (landlordId && String(row.landlord_id) !== String(landlordId)) return null;
      return { ...row };
    },
    find: async (id) => {
      const row = store.threads.find((t) => String(t.id) === String(id));
      return row ? joined(store, row) : null;
    },
    findOwned: async (landlordId, id) => {
      const row = store.threads.find((t) => String(t.id) === String(id)
        && String(t.landlord_id) === String(landlordId));
      return row ? joined(store, row) : null;
    },
    findForApplicant: async (applicantId, id) => {
      const row = store.threads.find((t) => String(t.id) === String(id)
        && String(t.applicant_id) === String(applicantId));
      return row ? joined(store, row) : null;
    },
    liveForPair: async (listingId, applicantId) => {
      const row = byPair(listingId, applicantId)
        .filter((t) => NegotiationService.LIVE.includes(t.status))
        .sort((a, b) => b.id - a.id)[0];
      return row ? joined(store, row) : null;
    },
    agreedForPair: async (listingId, applicantId) => {
      const row = byPair(listingId, applicantId)
        .filter((t) => t.status === 'accepted')
        .sort((a, b) => b.id - a.id)[0];
      if (!row) return null;
      const application = store.applications.get(String(row.application_id));
      return {
        id: row.id, accepted_at: row.accepted_at, application_id: row.application_id,
        agreed_rent_zar: application.agreed_rent_zar, price_source: application.price_source,
      };
    },
    /**
     * `NegotiationRepository.agreedForListing` — a rent agreed on this unit by *anybody*, newest
     * thread first. Phase 4's sweep reads it as the only guard a cross-thread accept has, so the
     * fake has to answer for the second seeker too, not just the pair.
     */
    // The real accept paths lock the unit row before this read. The fake's `tx` is one
    // synchronous client over one in-memory store, so there is nothing to serialise.
    lockListing: async () => {},
    agreedForListing: async (listingId) => {
      const row = store.threads
        .filter((t) => String(t.listing_id) === String(listingId) && t.status === 'accepted')
        .sort((a, b) => b.id - a.id)[0];
      if (!row) return null;
      const application = store.applications.get(String(row.application_id));
      return {
        id: row.id, applicant_id: row.applicant_id, application_id: row.application_id,
        accepted_at: row.accepted_at, holding_fee_charge_id: row.holding_fee_charge_id,
        agreed_rent_zar: application.agreed_rent_zar, price_source: application.price_source,
      };
    },
    /**
     * `NegotiationRepository.dueForListing`, ORDER BY included.
     *
     * The order is the decision, so the fake cannot hand back the queue in insertion order or the
     * service would appear to pick a winner while the database would have named another. `NULLS
     * LAST` is spelled out rather than trusted to Postgres's default: a thread with no open offer
     * must land at the bottom of a DESC, or an offer that does not exist becomes the best one on the
     * unit. `test/best-offer.test.js` compares this against `NegotiationService.bestFirst`, which is
     * the same order written against the page shape.
     */
    dueForListing: async (listingId) => store.threads
      .filter((t) => String(t.listing_id) === String(listingId))
      .map((t) => joined(store, t))
      .filter((row) => Number(row.collect_due) === 1)
      .sort((a, b) => {
        const rent = (row) => (row.offer_rent_zar === null || row.offer_rent_zar === undefined
          ? -1 : Number(row.offer_rent_zar));
        const born = (row) => (row.offer_created_at
          ? new Date(row.offer_created_at).getTime() : Number.MAX_SAFE_INTEGER);
        if (rent(b) !== rent(a)) return rent(b) - rent(a);
        if (born(a) !== born(b)) return born(a) - born(b);
        return Number(a.id) - Number(b.id);
      }),
    openCountForApplicant: async (applicantId) => store.threads
      .filter((t) => String(t.applicant_id) === String(applicantId)
        && NegotiationService.LIVE.includes(t.status)).length,
    listForLandlord: async (landlordId) => store.threads
      .filter((t) => String(t.landlord_id) === String(landlordId))
      .map((t) => joined(store, t)),
    listForApplicant: async (applicantId) => store.threads
      .filter((t) => String(t.applicant_id) === String(applicantId))
      .map((t) => joined(store, t)),
    pendingSummary: async (landlordId) => {
      // The same eight keys the real read initialises (`NegotiationRepository.pendingSummary`), not
      // only the statuses that happen to exist: a page that adds `rejected + withdrawn + expired`
      // renders NaN against a sparse object while the deployed page prints 0, and a harness that
      // cannot tell those apart is a harness that hides a bug.
      const out = {
        awaiting_landlord: 0, awaiting_applicant: 0, accepted: 0,
        rejected: 0, withdrawn: 0, expired: 0, total: 0, collecting: 0,
      };
      for (const row of store.threads.filter((t) => String(t.landlord_id) === String(landlordId))) {
        out[row.status] = (out[row.status] || 0) + 1;
        if (row.status === 'awaiting_landlord' && row.collect_until
          && new Date(row.collect_until) > new Date()) out.collecting += 1;
        out.total += 1;
      }
      out.open = out.awaiting_landlord + out.awaiting_applicant;
      return out;
    },
    offers: async (id) => store.offers.filter((offer) => offer.negotiation_id === Number(id))
      .map((offer) => ({ ...offer })).sort((a, b) => a.round - b.round),
    openOffer: async (id) => openOf(store, Number(id)),
    insert: async (row) => {
      // `negotiation_one_live_per_pair` emulated: ON CONFLICT DO NOTHING, then the live row wins.
      const live = byPair(row.listingId, row.applicantId)
        .find((t) => NegotiationService.LIVE.includes(t.status));
      if (live) return { id: live.id, created: false };
      const created = {
        id: store.nextThread++, listing_id: Number(row.listingId),
        applicant_id: Number(row.applicantId), landlord_id: Number(row.landlordId),
        application_id: Number(row.applicationId), seeker_area: row.seekerArea || '',
        status: row.status, rounds: row.rounds || 1, turn_expires_at: row.turnExpiresAt || null,
        collect_until: row.collectUntil || null,
        holding_fee_charge_id: null, accepted_at: row.status === 'accepted' ? new Date() : null,
        created_at: new Date(), updated_at: new Date(),
      };
      store.threads.push(created);
      return { id: created.id, created: true };
    },
    insertOffer: async (offer) => {
      if (store.offers.some((row) => row.negotiation_id === Number(offer.negotiationId)
        && row.round === Number(offer.round))) {
        throw HttpError.conflict('This round has already been offered');
      }
      const created = {
        id: store.nextOffer++, negotiation_id: Number(offer.negotiationId), round: Number(offer.round),
        author_role: offer.authorRole, author_id: Number(offer.authorId),
        rent_zar: Number(offer.rentZar),
        deposit_zar: offer.depositZar === undefined || offer.depositZar === null
          ? null : Number(offer.depositZar),
        lease_months: offer.leaseMonths === undefined || offer.leaseMonths === null
          ? null : Number(offer.leaseMonths),
        move_in_date: offer.moveInDate || null, message: offer.message || '',
        outcome: offer.outcome || 'open', created_at: new Date(),
      };
      store.offers.push(created);
      return { ...created };
    },
    settleOffer: async (offerId, outcome) => {
      const row = store.offers.find((offer) => offer.id === Number(offerId));
      if (!row || row.outcome !== 'open') return false;
      row.outcome = outcome;
      return true;
    },
    advance: async (id, change) => {
      const row = store.threads.find((t) => String(t.id) === String(id));
      const from = change.from || NegotiationService.LIVE;
      if (!row || !from.includes(row.status)) return { row: null, settled: false };
      row.status = change.to;
      row.updated_at = new Date();
      if (change.round !== null && change.round !== undefined) row.rounds = change.round;
      if (change.accepted) { row.accepted_at = new Date(); row.turn_expires_at = null; }
      else if (change.expiresAt !== undefined) row.turn_expires_at = change.expiresAt;
      if (change.chargeId !== undefined) row.holding_fee_charge_id = change.chargeId;
      return { row: { ...row }, settled: true };
    },
    startTurnAfterCollection: async (id, expiresAt) => {
      const row = store.threads.find((t) => String(t.id) === String(id));
      if (!row || row.status !== 'awaiting_landlord' || !row.collect_until
        || new Date(row.collect_until) > new Date() || row.turn_expires_at) {
        return { row: null, settled: false };
      }
      row.turn_expires_at = expiresAt;
      row.updated_at = new Date();
      return { row: { ...row }, settled: true };
    },
    lockPrice: async (applicationId, { quoted = null, agreed = null }) => {
      const row = store.applications.get(String(applicationId));
      if (agreed !== null) { row.agreed_rent_zar = Number(agreed); row.price_source = 'offer'; }
      if (quoted !== null) row.quoted_rent_zar = Number(quoted);
      row.price_locked_at = new Date();
      return { ...row };
    },
  };

  // ---------------------------------------------------------------- the application half
  const applications = {
    findForPair: async (applicantId, listingId) => {
      const row = [...store.applications.values()].find((a) => String(a.applicant_id) === String(applicantId)
        && String(a.listing_id) === String(listingId));
      return row ? { ...row } : null;
    },
    findForApplicant: async (applicantId, applicationId) => {
      const row = store.applications.get(String(applicationId));
      return row && String(row.applicant_id) === String(applicantId) ? { ...row } : null;
    },
    createFromOffer: async (applicantId, listingId) => {
      const row = {
        ...APPLICATION, id: store.nextApp, applicant_id: Number(applicantId),
        listing_id: Number(listingId), message: '', quoted_rent_zar: null, agreed_rent_zar: null,
        price_source: 'listed', price_locked_at: null,
      };
      store.applications.set(String(store.nextApp), row);
      store.nextApp += 1;
      return { ...row };
    },
  };

  // ---------------------------------------------------------------- the peers
  const log = { events: [], notices: [], cards: [], holds: [], saved: null };
  const config = {
    pricing: { holdingFeeZar: 500, maxOpenOffers: 5, ...(seed.config || {}) },
    urls: { web: 'http://accofinder.test' },
    hybridPricingFor: (id) => seed.hybridOff !== true && String(id) === String(LANDLORD),
  };
  const notify = {
    send: async (message) => {
      if (seed.notifyMode === 'down') return { ok: false, problem: 'notify is down' };
      log.notices.push(message);
      return { ok: true };
    },
  };
  const chat = {
    addOfferMessage: async (card) => {
      if (seed.chatMode === 'no_conversation') return { ok: false, problem: 'no conversation for that pair' };
      log.cards.push(card);
      return { ok: true, messageId: String(log.cards.length) };
    },
  };
  const pay = seed.pay === null ? null : {
    hold: async (request) => {
      if (seed.payMode === 'down') return { ok: false, problem: 'payments did not answer' };
      log.holds.push(request);
      const id = 4000 + log.holds.length;
      return { ok: true, chargeId: String(id), checkoutUrl: `http://pay.test/c/${id}` };
    },
  };
  const identity = {
    users: async (ids) => {
      if (seed.identityDown) throw new Error('account is not answering');
      const out = new Map();
      for (const id of ids) {
        out.set(String(id), {
          full_name: Number(id) === SEEKER ? 'Naledi Mokoena' : 'Dawn Estate Agents',
          avatar_seed: `u${id}`, city: 'Cape Town',
        });
      }
      return out;
    },
  };
  const events = { record: async (kind, actor, payload) => { log.events.push({ kind, actor, payload }); } };

  const listingService = seed.listingService === false ? null : {
    save: async (landlordId, body, options) => {
      log.saved = { landlordId, body, options };
      return { listing: { ...store.listings.get(String(LISTING.id)), ...body }, errors: {}, requeued: null };
    },
    get: async () => ({ ...store.listings.get(String(LISTING.id)) }),
  };

  const svc = new NegotiationService({
    db: { tx: async (fn) => fn(null) },
    negotiations, applications, events, notify, chat, pay, identity, config, listingService,
  });
  return { svc, store, log, config, negotiations, applications };
}

const offer = (over = {}) => ({
  rent_zar: 6000, deposit_zar: 6000, lease_months: 12, move_in_date: MOVE_IN,
  message: 'Two of us, both working nearby.', ...over,
});

/** A thread already open on the listing, with the seeker's number still on the table. */
function openThread(w, { status = 'awaiting_landlord', rounds = 1, rent = 6000, applicant = SEEKER,
  expiresAt = new Date(Date.now() + 20 * HOUR), collectUntil = null, id = null } = {}) {
  const threadId = id || w.store.nextThread++;
  w.store.threads.push({
    id: threadId, listing_id: LISTING.id, applicant_id: applicant, landlord_id: LANDLORD,
    application_id: APPLICATION.id, seeker_area: 'Klipfontein', status, rounds,
    turn_expires_at: expiresAt, collect_until: collectUntil,
    holding_fee_charge_id: null, accepted_at: null,
    created_at: new Date(), updated_at: new Date(),
  });
  w.store.offers.push({
    id: w.store.nextOffer++, negotiation_id: threadId, round: rounds,
    author_role: rounds === 1 ? 'applicant' : 'landlord',
    author_id: rounds === 1 ? applicant : LANDLORD, rent_zar: rent, deposit_zar: null,
    lease_months: null, move_in_date: MOVE_IN, message: 'Two of us.', outcome: 'open',
    created_at: new Date(),
  });
  return threadId;
}

const appRow = (w, id = APPLICATION.id) => w.store.applications.get(String(id));
const threadRow = (w, id) => w.store.threads.find((row) => String(row.id) === String(id));

module.exports = {
  HOUR, LANDLORD, SEEKER, OTHER_SEEKER, LISTING, APPLICATION,
  openOf, joined, world, offer, openThread, appRow, threadRow,
};
