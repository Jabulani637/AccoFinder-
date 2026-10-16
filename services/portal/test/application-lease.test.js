'use strict';

/**
 * R4 — an acceptance opens the stay, and nothing else does.
 *
 * The brief's flow is "tenant pays rent and agreed accommodation charges online", and the object that
 * makes that sentence true is a `lease` in `services/payments`: every later bill, obligation and
 * receipt is read from it. This file pins the one moment it comes into existence — the host clicking
 * Accept — and the three ways that moment can go wrong in production:
 *
 *   • the acceptance is recorded, the letter is sent, and the money service is not there. The host must
 *     still see "accepted" (a 502 there invites a second click on the same applicant, which sends the
 *     letter twice), so the lease call is best-effort and the missing stay is retried from the page.
 *   • the rent the guest is billed is not the rent that was agreed. The row carries `agreed_rent_zar`
 *     (from an accepted offer), `quoted_rent_zar` (the price the seeker saw) and the listing's own
 *     current rent, and the letter quotes the first two — so the lease reads in that order too.
 *   • the move-in day arrives as a `Date` at local midnight, because that is what this service's pg
 *     driver can hand back. Read carelessly it becomes the day before, or "no date at all", and a guest
 *     who has a start date gets no bills.
 *
 * No Postgres and no HTTP (the portal convention): `pay`, `notify`, `chat` and `negotiations` are
 * fakes that answer the way their clients do — a shape, and in one case a deliberate throw.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { ApplicationService } = require('../src/services/ApplicationService');
const { HttpError } = require('../src/core/HttpError');
const { Logger } = require('../src/core/Logger');

const REAL_LOG = { info: Logger.info, warn: Logger.warn, debug: Logger.debug };
test.before(() => { Logger.info = () => {}; Logger.warn = () => {}; Logger.debug = () => {}; });
test.after(() => { Object.assign(Logger, REAL_LOG); });

const LANDLORD = '3';
const APPLICATION = '6';
const ACTOR = { id: LANDLORD, role: 'landlord' };

/** The pending row `findOwned` answers with — the columns BASE_SQL joins onto an application. */
const pendingRow = (over = {}) => ({
  id: APPLICATION, listing_id: '9', applicant_id: '4', status: 'pending', message: 'Can move in November.',
  move_in_date: '2026-11-01', occupants: 2, monthly_income: '21000', employment: 'employed',
  decision_note: null, decision_letter: '', disclosure_token: 'tok-6',
  quoted_rent_zar: '6800.00', agreed_rent_zar: null, price_source: 'listed',
  created_at: new Date('2026-10-10T08:00:00Z'), decided_at: null,
  listing_title: 'Flat 3', listing_city: 'Cape Town', listing_status: 'live',
  listing_rent: '7200.00', listing_period: 'month',
  approval_letter: null, approval_channels: null, property_id: '1', property_name: 'Klipfontein Court',
  ...over,
});

function world(opts = {}) {
  const before = opts.before || pendingRow();
  const after = opts.after || { ...before, status: 'accepted', decided_at: new Date('2026-10-15T09:00:00Z') };
  const calls = { lease: [], notify: [], decide: [], findOwned: [], thread: 0 };

  const applications = {
    findOwned: async (landlordId, applicationId) => {
      calls.findOwned.push({ landlordId: String(landlordId), applicationId: String(applicationId) });
      if (opts.notOwned) return null;
      return opts.rewritten ? { ...before, ...after } : before;
    },
    decide: async (landlordId, applicationId, status, note, letterBody) => {
      calls.decide.push({ landlordId: String(landlordId), status, note, letterBody });
      return after;
    },
  };
  const events = { record: async () => ({ id: '900' }) };
  const identity = { users: async () => new Map([[LANDLORD, { full_name: 'Host Person' }]]) };
  const config = { urls: { web: 'http://accofinder.localhost' } };
  const notify = { send: async (message) => { calls.notify.push(message); return { ok: true }; } };
  const pay = opts.noPay ? null : {
    openLease: async (args) => {
      calls.lease.push(args);
      if (opts.leaseThrows) throw new Error('PayClient.openLease died');
      return opts.leaseAnswer || { ok: true, leaseId: '40', billId: '500', existing: false };
    },
  };
  const negotiations = opts.noNegotiations ? null : {
    threadIdForApplication: async (applicationId) => {
      calls.thread += 1;
      if (opts.threadThrows) throw new Error('negotiation read failed');
      return opts.thread === undefined ? '77' : opts.thread;
    },
  };

  const service = new ApplicationService({
    db: { tx: async (fn) => fn({}) },
    applications, events, identity, config, notify,
    chat: { createConversation: async () => ({ conversation: { id: '1' }, url: 'http://chat/1' }) },
    pay, negotiations,
  });
  return { service, calls, before, after };
}

const accept = (w, payload = { decision: 'accept', note: 'Welcome.' }) =>
  w.service.decide(LANDLORD, APPLICATION, payload, ACTOR);

// ---- the acceptance opens the stay --------------------------------------------------------------

test('accepting opens the lease at the agreed rent, for this host and this guest', async () => {
  const w = world();
  const out = await accept(w);

  assert.equal(w.calls.lease.length, 1, 'one stay per acceptance');
  assert.deepEqual(w.calls.lease[0], {
    listingId: 9, residentUserId: 4, hostUserId: 3, rentZar: 6800,
    startDate: '2026-11-01', period: 'month', negotiationId: '77',
  });
  assert.deepEqual(out.rent_ledger, { ok: true, lease_id: '40', bill_id: '500', existing: false });
  assert.equal(out.chat_available, true);
  assert.equal(out.to, 'accepted');
});

test('the rent a guest is billed is the rent they agreed, not the price on the page today', async () => {
  // brief §6 lets a host re-price a unit after an application exists; the letter already quotes the
  // agreed figure, so the obligation has to agree with the letter.
  const negotiated = world({ before: pendingRow({ agreed_rent_zar: '6000.00', price_source: 'offer' }) });
  await accept(negotiated);
  assert.equal(negotiated.calls.lease[0].rentZar, 6000);

  const quoted = world({ before: pendingRow({ quoted_rent_zar: '6800.00' }) });
  await accept(quoted);
  assert.equal(quoted.calls.lease[0].rentZar, 6800);

  // An application from before the pricing rail has no quoted figure, so the list price is the answer.
  const plain = world({ before: pendingRow({ quoted_rent_zar: null }) });
  await accept(plain);
  assert.equal(plain.calls.lease[0].rentZar, 7200);
});

test('a move-in date the driver returned as a Date still bills from the day the guest named', async () => {
  // A Date at local midnight is what this service's pg type parser can hand back for a DATE column.
  // Its UTC text is the day before for anyone east of Greenwich, and String() of it would send
  // payments a start date the guest never asked for.
  const w = world({ before: pendingRow({ move_in_date: new Date(2026, 10, 1) }) });
  await accept(w);
  assert.equal(w.calls.lease[0].startDate, '2026-11-01');
});

test('a weekly unit opens a weekly stay', async () => {
  const w = world({ before: pendingRow({ listing_period: 'week' }) });
  await accept(w);
  assert.equal(w.calls.lease[0].period, 'week');
});

test('declining opens nothing at all', async () => {
  const w = world({
    after: { ...pendingRow(), status: 'declined' },
  });
  const out = await accept(w, { decision: 'decline', note: 'Full.' });
  assert.equal(w.calls.lease.length, 0);
  assert.equal(out.rent_ledger, null);
  assert.equal(out.chat_available, false);
});

test('a portal with no money peer still decides, and says nothing about a stay', async () => {
  const w = world({ noPay: true });
  const out = await accept(w);
  assert.equal(out.rent_ledger, null, 'null is “this build has no payments”, not “the stay failed”');
  assert.equal(out.to, 'accepted');
});

// ---- when the money side cannot be reached -------------------------------------------------------

test('a stay that cannot be opened does not fail the acceptance', async () => {
  const w = world({ leaseAnswer: { ok: false, problem: 'payments replied 503', leaseId: '', billId: '', existing: false } });
  const out = await accept(w);
  assert.equal(out.to, 'accepted', 'the applicant already has the letter; the page must not say the click failed');
  assert.deepEqual(out.rent_ledger, { ok: false, problem: 'payments replied 503' });
});

test('a lease call that throws is still only a missing stay', async () => {
  // PayClient turns transport failures into {ok: false}, so a throw here is our own bug — and the
  // decision, its letter and its outbox row are committed by then.
  const w = world({ leaseThrows: true });
  const out = await accept(w);
  assert.equal(out.to, 'accepted');
  assert.deepEqual(out.rent_ledger, { ok: false, problem: 'payments_unavailable' });
});

test('an application with no move-in date is not billed retroactively', async () => {
  const w = world({ before: pendingRow({ move_in_date: null }) });
  const out = await accept(w);
  assert.equal(w.calls.lease.length, 0, 'a stay with no start date would bill from an invented day');
  assert.deepEqual(out.rent_ledger, { ok: false, problem: 'no_move_in_date' });
  assert.equal(out.to, 'accepted');
});

test('an application with no rent figure at all opens nothing', async () => {
  const w = world({ before: pendingRow({ quoted_rent_zar: null, listing_rent: '0.00' }) });
  const out = await accept(w);
  assert.equal(w.calls.lease.length, 0);
  assert.deepEqual(out.rent_ledger, { ok: false, problem: 'no_rent_amount' });
});

test('a broken negotiation lookup still opens the stay', async () => {
  // The thread id is traceability, not money: losing the link is one log line, not a lost lease.
  const w = world({ threadThrows: true });
  const out = await accept(w);
  assert.equal(w.calls.lease.length, 1);
  assert.equal(w.calls.lease[0].negotiationId, undefined);
  assert.equal(out.rent_ledger.ok, true);
});

test('an offer-less acceptance asks for no thread', async () => {
  const w = world({ noNegotiations: true });
  await accept(w);
  assert.equal(w.calls.lease.length, 1);
  assert.equal(w.calls.lease[0].negotiationId, undefined);
});

// ---- the retry ---------------------------------------------------------------------------------

test('the retry opens the stay from the stored row without re-running the decision', async () => {
  const w = world({ rewritten: true });
  const out = await w.service.openLedgerFor(LANDLORD, APPLICATION);
  assert.equal(w.calls.decide.length, 0, 'a retry must not send the acceptance letter a second time');
  assert.equal(w.calls.notify.length, 0, 'and must not notify the guest a second time');
  assert.deepEqual(out, { ok: true, lease_id: '40', bill_id: '500', existing: false });
  assert.equal(w.calls.lease[0].rentZar, 6800);
  assert.equal(w.calls.lease[0].startDate, '2026-11-01');
});

test('a retry that finds the stay already open reports it as open', async () => {
  const w = world({ rewritten: true, leaseAnswer: { ok: true, leaseId: '40', billId: '', existing: true } });
  const out = await w.service.openLedgerFor(LANDLORD, APPLICATION);
  assert.deepEqual(out, { ok: true, lease_id: '40', bill_id: null, existing: true });
});

test('a retry on an application that is not accepted is refused', async () => {
  for (const status of ['pending', 'declined', 'withdrawn']) {
    const w = world({ rewritten: true, after: { status } });
    await assert.rejects(() => w.service.openLedgerFor(LANDLORD, APPLICATION), (err) => {
      assert.ok(err instanceof HttpError, `${status}: ${err.message}`);
      assert.equal(err.status, 409, status);
      return true;
    });
    assert.equal(w.calls.lease.length, 0, `${status} opens no stay`);
  }
});

test('a retry on somebody else’s application is not found, not forbidden', async () => {
  const w = world({ notOwned: true });
  await assert.rejects(() => w.service.openLedgerFor(LANDLORD, APPLICATION), (err) => {
    assert.equal(err.status, 404);
    return true;
  });
});

test('a retry in a portal with no money peer says so instead of answering null', async () => {
  // RentController used to branch on a null that openLedgerFor can no longer return: a caller that
  // asks for a stay in a build with no payments service gets a 502 it can name.
  const w = world({ noPay: true, rewritten: true });
  await assert.rejects(() => w.service.openLedgerFor(LANDLORD, APPLICATION), (err) => {
    assert.equal(err.status, 502);
    assert.equal(err.retryable, true);
    return true;
  });
});

test('the retry reads the row by itself, so no applicant name is fetched for it', async () => {
  const w = world({ rewritten: true });
  await w.service.openLedgerFor(LANDLORD, APPLICATION);
  assert.deepEqual(w.calls.findOwned, [{ landlordId: LANDLORD, applicationId: APPLICATION }]);
});

// ---- the letter and the lease read one price, in one order --------------------------------------

test('the acceptance letter quotes the price the seeker applied at, not the unit\'s rent today',
  async () => {
    // §3 and §6 together: a window can be showing R6 800 on a unit whose `rent_zar` is R7 200, and the
    // row freezes what the seeker was shown. A letter that fell through to the listing would tell the
    // guest one number while the first bill the same acceptance opened charges them another.
    const w = world({ before: pendingRow({ price_source: 'promotion' }) });
    await accept(w);
    const letter = w.calls.decide[0].letterBody;
    assert.match(letter, /R6 800/, 'the figure the seeker held on the day');
    assert.equal(letter.includes('R7 200'), false, 'and not the asking rent they never applied against');
    assert.equal(w.calls.lease[0].rentZar, 6800, 'the letter and the obligation agree, by construction');
  });

test('an agreed number still outranks the quote, and a row with neither falls back to the listing',
  async () => {
    const negotiated = world({
      before: pendingRow({ agreed_rent_zar: '6000.00', price_source: 'offer' }),
    });
    await accept(negotiated);
    assert.match(negotiated.calls.decide[0].letterBody, /R6 000/);
    assert.equal(negotiated.calls.decide[0].letterBody.includes('R6 800'), false,
      'the counters moved the number, so the opening quote is history');

    const old = world({ before: pendingRow({ quoted_rent_zar: null }) });
    await accept(old);
    assert.match(old.calls.decide[0].letterBody, /R7 200/, 'a pre-§6 row has nothing else to say');
  });

test('one chain, one place: `rentOf` is what both the letter and the lease read', () => {
  const { AcceptanceLetter } = require('../src/services/AcceptanceLetter');
  assert.equal(AcceptanceLetter.rentOf({ agreed_rent_zar: '6000.00', quoted_rent_zar: '6800.00', listing_rent: '7200.00' }), '6000.00');
  assert.equal(AcceptanceLetter.rentOf({ agreed_rent_zar: null, quoted_rent_zar: '6800.00', listing_rent: '7200.00' }), '6800.00');
  assert.equal(AcceptanceLetter.rentOf({ agreed_rent_zar: null, quoted_rent_zar: null, listing_rent: '7200.00' }), '7200.00');
  assert.equal(AcceptanceLetter.rentOf({ agreed_rent_zar: '', quoted_rent_zar: '', listing_rent: '7200.00' }), '7200.00',
    'an empty string is not a rent, whatever the column default says');
});
