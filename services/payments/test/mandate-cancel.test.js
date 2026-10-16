'use strict';

/**
 * Ending a debit order — the one money-adjacent action a guest is allowed to take against a rail that takes
 * money out of their bank account without asking again.
 *
 * `RentService.cancelMandate` writes three rows in one transaction and refuses to write a fourth, and none of
 * those choices are visible in the row it returns:
 *
 *   • the consent goes `cancelled` with a REASON, because `cancel_reason` is what a dispute six months from
 *     now reads to work out who stopped the debit — so the browser door fixes it at `by_guest` and the machine
 *     door has to name it;
 *   • an attempt still `scheduled` goes with it, and one already `submitted` does NOT. That asymmetry is the
 *     whole shape of the thing: a submitted row is inside a file the bank holds, so overwriting it with
 *     `cancelled` would erase the only evidence that we asked for that money at all;
 *   • the lease's `collect` goes back to `manual`, because the collection pass would skip the stay silently
 *     and the guest's own page would keep promising a debit that nobody is coming for.
 *
 * As every test in this service, no Postgres and no HTTP: an in-memory stand-in for the four repositories, and
 * the route table read out of `core/Router.js` as text. A controller method that Router mounts detached
 * (`h(billing.cancelRentMandate)`) would throw at request time if it were not bound, so the binding is proved
 * here rather than left to the first guest to press the button.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { HttpError } = require('../src/core/HttpError');
const { Mandate } = require('../src/models/Mandate');
const { RentService } = require('../src/services/RentService');
const { BillingController } = require('../src/controllers/BillingController');
const { RentController } = require('../src/controllers/RentController');

const ROUTER = path.join(__dirname, '..', 'src', 'core', 'Router.js');

// ------------------------------------------------------------------ the stand-ins

const mandateRow = (over = {}) => ({
  id: 5,
  lease_id: 3,
  user_id: 12,
  provider: 'stub',
  mandate_ref: 'MDSTUB5',
  bank_id: 'capitec',
  account_type: 'cheque',
  masked_account: '4417',
  account_holder_name: 'N Mahlangu',
  authorised_amount_zar: '5800.00',
  frequency: 'monthly',
  status: 'active',
  authentication_url: null,
  provider_consent_ref: 'consent_5',
  cancelled_at: null,
  cancel_reason: '',
  created_at: '2026-02-20T08:00:00.000Z',
  updated_at: '2026-02-21T08:00:00.000Z',
  ...over,
});

const leaseRow = (over = {}) => ({
  id: 3,
  listing_id: 7,
  resident_user_id: 12,
  host_user_id: 8,
  base_rent_zar: '5800.00',
  period: 'month',
  billing_day: 1,
  start_date: '2026-02-01',
  end_date: null,
  collect: 'mandate',
  status: 'active',
  ...over,
});

const attempt = (id, status, over = {}) => ({
  id, mandate_id: 5, bill_id: 9 + id, lease_id: 3, action_date: '2026-04-01',
  amount_zar: '5800.00', status, provider: 'stub', note: '', ...over,
});

/**
 * A stand-in that keeps the guards the real repositories keep: `apply` only moves a row that is still in the
 * state the caller expected, so a test that writes a stale `from` gets the same `null` the database gives.
 */
function harness({ mandate = mandateRow(), lease = leaseRow(), attempts = [] } = {}) {
  const state = {
    mandate: { ...mandate },
    lease: { ...lease },
    attempts: attempts.map((a) => ({ ...a })),
    history: [],
    events: [],
    writes: [],
    collectCalls: 0,
  };
  const tx = { tx: true };
  const db = { withTransaction: async (fn) => fn(tx) };

  const merge = (row, patch) => {
    for (const [key, value] of Object.entries(patch)) {
      if (value === null || value === undefined) continue;
      row[key] = value;
    }
    return row;
  };

  const mandates = {
    async find({ mandateId }) {
      return Number(state.mandate.id) === Number(mandateId) ? { ...state.mandate } : null;
    },
    async liveForLease({ leaseId }) {
      if (Number(state.mandate.lease_id) !== Number(leaseId)) return null;
      return Mandate.isLive(state.mandate.status) ? { ...state.mandate } : null;
    },
    async latestForLease({ leaseId }) {
      return Number(state.mandate.lease_id) === Number(leaseId) ? { ...state.mandate } : null;
    },
    async apply(_target, { mandateId, from = null, patch = {} }) {
      if (Number(state.mandate.id) !== Number(mandateId)) return null;
      if (from && String(state.mandate.status) !== String(from)) return null;
      merge(state.mandate, patch);
      state.writes.push({ table: 'mandate', id: state.mandate.id, patch });
      return { ...state.mandate };
    },
  };

  const collections = {
    async scheduledForMandate({ mandateId }) {
      return state.attempts
        .filter((a) => Number(a.mandate_id) === Number(mandateId) && a.status === 'scheduled')
        .map((a) => ({ ...a }));
    },
    async apply(_target, { collectionId, from = null, patch = {} }) {
      const row = state.attempts.find((a) => Number(a.id) === Number(collectionId));
      if (!row) return null;
      if (from && String(row.status) !== String(from)) return null;
      merge(row, patch);
      state.writes.push({ table: 'mandate_collection', id: row.id, patch });
      return { ...row };
    },
  };

  const leases = {
    async find({ leaseId }) {
      return Number(state.lease.id) === Number(leaseId) ? { ...state.lease } : null;
    },
    async setCollect(_target, { leaseId, collect }) {
      if (Number(state.lease.id) !== Number(leaseId)) return null;
      state.collectCalls += 1;
      state.lease.collect = String(collect);
      state.writes.push({ table: 'lease', id: state.lease.id, patch: { collect } });
      return { ...state.lease };
    },
  };

  const ledger = {
    async insertHistory(_target, row) { state.history.push(row); },
    async insertEvent(_target, row) { state.events.push(row); },
  };

  const rent = new RentService({
    db, config: null, logger: null,
    leases, bills: {}, mandates, collections, allocations: {}, allocator: {}, chargeSvc: {}, ledger,
    mandateGateway: { name: 'stub' },
  });

  return { rent, state, db, mandates, collections, leases, ledger };
}

const guest = { id: 12, role: 'seeker' };
const other = { id: 99, role: 'seeker' };

async function failure(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected this to fail, and it was allowed');
}

// ------------------------------------------------------------------- the writes

test('a guest ending their debit order cancels the consent, the queued debits, and the rail flag at once', async () => {
  const { rent, state } = harness({ attempts: [attempt(77, 'scheduled'), attempt(78, 'scheduled')] });
  const out = await rent.cancelMandate({ leaseId: 3, user: guest, reason: 'by_guest' });

  assert.equal(state.mandate.status, 'cancelled');
  assert.equal(state.mandate.cancel_reason, 'by_guest');
  assert.ok(state.mandate.cancelled_at, 'an ended consent needs the moment it ended');
  assert.deepEqual(state.attempts.map((a) => a.status), ['cancelled', 'cancelled']);
  assert.equal(state.lease.collect, 'manual');

  assert.equal(out.mandate.status, 'cancelled');
  assert.equal(out.already, false);
  assert.equal(out.from, 'active');
  assert.equal(out.collect, 'manual');
  assert.deepEqual(out.cancelled_collection_ids, [77, 78]);

  const patch = state.writes.find((w) => w.table === 'mandate').patch;
  assert.deepEqual(Object.keys(patch).sort(), ['cancel_reason', 'cancelled_at', 'status']);
  assert.equal(patch.status, 'cancelled', 'the only thing this door may do to a consent is end it');
});

test('a debit already handed to the bank is left for the bank to answer', async () => {
  const { rent, state } = harness({ attempts: [attempt(77, 'scheduled'), attempt(78, 'submitted'), attempt(79, 'success')] });
  const out = await rent.cancelMandate({ leaseId: 3, user: guest });

  assert.equal(state.attempts[0].status, 'cancelled');
  assert.equal(state.attempts[1].status, 'submitted', 'we cannot recall a file the bank holds');
  assert.equal(state.attempts[2].status, 'success', 'money that arrived is not un-arrived by cancelling');
  assert.deepEqual(out.cancelled_collection_ids, [77]);
  assert.equal(state.writes.filter((w) => w.table === 'mandate_collection').length, 1,
    'a cancellation writes the rows it can actually stop, and no others');
});

test('the stay is only taken off the rail when the rail was pointing at it', async () => {
  const { rent, state } = harness({ lease: leaseRow({ collect: 'manual' }) });
  const out = await rent.cancelMandate({ mandateId: 5, user: guest });
  assert.equal(out.collect, 'manual');
  assert.equal(state.collectCalls, 0, 'no write for a value that already reads the way the answer says');

  const paused = harness({ mandate: mandateRow({ status: 'paused' }), lease: leaseRow({ collect: 'mandate' }) });
  const second = await paused.rent.cancelMandate({ mandateId: 5, user: guest });
  assert.equal(second.from, 'paused');
  assert.equal(second.collect, 'manual');
});

test('the trail names the hop, who asked, and what went with it', async () => {
  const { rent, state } = harness({ attempts: [attempt(77, 'scheduled')] });
  await rent.cancelMandate({ leaseId: 3, user: guest, actor: 'service:portal' });

  assert.equal(state.history.length, 1);
  assert.deepEqual(
    { table: state.history[0].table, from: state.history[0].fromState, to: state.history[0].toState },
    { table: 'mandate', from: 'active', to: 'cancelled' },
  );
  assert.equal(state.history[0].actor, 'service:portal', 'the actor the caller named, not the guest it was about');

  assert.equal(state.events.length, 1);
  assert.equal(state.events[0].type, 'mandate.cancelled');
  assert.equal(state.events[0].actor, '12', 'the event is addressed to the account whose consent ended');
  assert.deepEqual(state.events[0].payload, {
    mandate_id: 5, lease_id: 3, from: 'active', reason: 'by_guest',
    cancelled_collection_ids: [77], collect_after: 'manual', provider: 'stub',
  });
});

// ---------------------------------------------------------------- the refusals

test('a cancellation has to name one of the five reasons the model knows', async () => {
  const { rent, state } = harness();
  const err = await failure(rent.cancelMandate({ leaseId: 3, user: guest, reason: 'host_asked_nicely' }));
  assert.equal(err.code, 'validation_failed');
  assert.equal(err.status, 422);
  assert.ok(err.details.reason.includes('by_guest'), 'the answer lists what it will accept');
  assert.deepEqual(state.writes, [], 'a refusal writes nothing, not even a history row');

  for (const reason of Mandate.CANCEL_REASONS) {
    const one = harness({ mandate: mandateRow({ status: 'pending' }) });
    const out = await one.rent.cancelMandate({ mandateId: 5, user: guest, reason });
    assert.equal(one.state.mandate.cancel_reason, reason);
    assert.equal(out.mandate.status, 'cancelled');
  }
});

test('nobody but the guest whose bank is debited can end the consent', async () => {
  const { rent, state } = harness();
  const err = await failure(rent.cancelMandate({ leaseId: 3, user: other }));
  assert.equal(err.status, 403);
  assert.deepEqual(state.writes, []);

  // The order matters: an already-ended consent still belongs to somebody, and "it was already cancelled"
  // is not an answer to hand the person who was refused.
  const ended = harness({ mandate: mandateRow({ status: 'cancelled', cancel_reason: 'by_guest' }) });
  const second = await failure(ended.rent.cancelMandate({ leaseId: 3, user: other }));
  assert.equal(second.status, 403, 'ownership is checked before the idempotent answer');
});

test('a stay with no debit order at all is a 404, not a success nobody asked for', async () => {
  const { rent } = harness();
  const err = await failure(rent.cancelMandate({ leaseId: 404, user: guest }));
  assert.equal(err.status, 404);
  const byId = await failure(rent.cancelMandate({ mandateId: 404, user: guest }));
  assert.equal(byId.status, 404);
});

test('a second click finds the end that already happened', async () => {
  const { rent, state } = harness({ mandate: mandateRow({ status: 'cancelled', cancel_reason: 'at_bank', cancelled_at: '2026-03-01T08:00:00.000Z' }) });
  const out = await rent.cancelMandate({ leaseId: 3, user: guest });
  assert.equal(out.already, true);
  assert.equal(out.from, 'cancelled');
  assert.deepEqual(out.cancelled_collection_ids, []);
  assert.equal(out.collect, 'mandate', 'nothing to flip, and the answer says what the row says');
  assert.deepEqual(state.writes, [], 'a duplicate leaves no trace at all');
});

test('a consent the bank never took up cannot be cancelled, and says which state it is in', async () => {
  for (const status of ['declined', 'expired']) {
    const { rent, state } = harness({ mandate: mandateRow({ status, mandate_ref: null }) });
    const err = await failure(rent.cancelMandate({ mandateId: 5, user: guest, reason: 'by_guest' }));
    assert.equal(err.code, 'invalid_transition', `${status} is terminal`);
    assert.equal(err.status, 409);
    assert.match(err.message, new RegExp(`"${status}"`));
    assert.deepEqual(state.writes, []);
  }
});

test('a mandate that moved while the request was in flight is refused rather than written twice', async () => {
  const { rent, mandates } = harness();
  mandates.apply = async () => null;
  const err = await failure(rent.cancelMandate({ leaseId: 3, user: guest }));
  assert.equal(err.code, 'stale_state');
});

// ----------------------------------------------------- what the guest's page can see

test('an ended mandate still reaches the page, so the page can explain itself', async () => {
  const { rent, mandates } = harness({ mandate: mandateRow({ status: 'cancelled', cancel_reason: 'by_guest', cancelled_at: '2026-03-04T08:00:00.000Z' }) });
  const seenLease = { ...leaseRow() };
  leasesOf(rent, [seenLease]);
  mandates.latestForLease = async () => ({ ...mandateRow({ status: 'cancelled', cancel_reason: 'by_guest', cancelled_at: '2026-03-04T08:00:00.000Z' }) });

  const rows = await rent.residentLease(12);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].mandate, null, 'a cancelled consent is not the stay\'s live mandate');
  assert.equal(rows[0].last_mandate.status, 'cancelled');
  assert.equal(rows[0].last_mandate.cancel_reason_label, 'you cancelled it here',
    'the page prints the model\'s words, never the slug');
  assert.equal(rows[0].last_mandate.cancelled_at, '2026-03-04T08:00:00.000Z');
});

test('a live consent reads as both fields, and a stay that never had one as neither', async () => {
  const live = harness();
  leasesOf(live.rent, [leaseRow()]);
  const [one] = await live.rent.residentLease(12);
  assert.equal(one.mandate.status, 'active');
  assert.equal(one.last_mandate.id, 5, 'the same row, so a page never has to ask which field to read');

  const never = harness();
  never.mandates.liveForLease = async () => null;
  never.mandates.latestForLease = async () => null;
  leasesOf(never.rent, [leaseRow()]);
  const [two] = await never.rent.residentLease(12);
  assert.equal(two.mandate, null);
  assert.equal(two.last_mandate, null);
});

/** `forResident` is the one read `residentLease` needs that the money harness does not carry. */
function leasesOf(rent, rows) {
  rent.leases.forResident = async () => rows.map((r) => ({ ...r }));
}

test('the reason words come from the model, and an unknown one stays readable', () => {
  assert.equal(Mandate.reasonLabel('at_bank'), 'you stopped it at your bank');
  assert.equal(Mandate.reasonLabel('revoked'), 'the debit-order provider revoked it');
  assert.equal(Mandate.reasonLabel(''), '', 'no reason reads as no sentence, so the page falls back to the status');
  assert.equal(Mandate.reasonLabel(null), '');
  assert.equal(Mandate.reasonLabel('provider_invented_a_new_one'), 'provider invented a new one',
    'an unmapped slug is still English rather than a crash');
  const shaped = Mandate.fromRow(mandateRow({ status: 'cancelled', cancel_reason: 'expired' }));
  assert.equal(shaped.cancel_reason_label, 'it expired before your bank approved it');
});

// ------------------------------------------------------------------ the two doors

/** A Router-mounted handler is called detached, so a method that is not bound throws at request time. */
function detached(method, { body = {}, user = guest, params = {}, internal = null } = {}) {
  const res = { statusCode: 200, body: null };
  res.status = (n) => { res.statusCode = n; return res; };
  res.json = (payload) => { res.body = payload; return res; };
  const box = { error: null };
  const req = { body, params, query: {}, user, userId: user ? user.id : null, internal };
  return { req, res, box, call: () => method(req, res, (err) => { box.error = err; }) };
}

function billingHarness(rent) {
  return new BillingController({
    config: {}, logger: { warn() {}, info() {} },
    billing: { rentBlock: async () => ({ payables: [] }) },
    charges: {}, payouts: {}, subscriptions: {}, rent,
  });
}

test('the browser door fixes the reason to what a browser can honestly claim', async () => {
  const asked = [];
  const rent = {
    cancelMandate: async (opts) => {
      asked.push(opts);
      return { mandate: { lease_id: 3, status: 'cancelled' }, already: false, from: 'active', cancelled_collection_ids: [77], collect: 'manual' };
    },
  };
  const ctrl = billingHarness(rent);
  // Posted by a page, for a page: the body's `reason` is ignored, because `at_bank` is the bank's word and a
  // guest typing it would write the wrong person's name into the dispute record.
  const run = detached(ctrl.cancelRentMandate, { body: { lease_id: 5, reason: 'at_bank' } });
  await run.call();
  assert.equal(run.box.error, null, JSON.stringify(run.box.error && run.box.error.message));
  assert.equal(asked[0].reason, 'by_guest');
  assert.equal(asked[0].leaseId, 5);
  assert.equal(asked[0].user, run.req.user, 'the cookie is the identity, never the body');
  assert.equal(run.res.statusCode, 200);
  assert.equal(run.res.body.redirect, '/', 'the page reloads and shows the state it just caused');
  assert.equal(run.res.body.cancelled_collections, 1);
  assert.match(run.res.body.message, /1 debit still waiting/i);
});

test('the browser door answers a missing period and an ended consent without paying anyone', async () => {
  const ctrl = billingHarness({ cancelMandate: async () => { throw new Error('must not be reached'); } });
  const noLease = detached(ctrl.cancelRentMandate, { body: {} });
  await noLease.call();
  assert.equal(noLease.box.error.status, 422);
  assert.ok(noLease.box.error.details.lease_id);

  const quiet = billingHarness({
    cancelMandate: async () => ({ mandate: { lease_id: 3, status: 'cancelled' }, already: true, from: 'cancelled', cancelled_collection_ids: [], collect: 'manual' }),
  });
  const twice = detached(quiet.cancelRentMandate, { body: { lease_id: 3 } });
  await twice.call();
  assert.equal(twice.box.error, null);
  assert.equal(twice.res.body.already, true);
  assert.match(twice.res.body.message, /already cancelled/i);
  assert.doesNotMatch(twice.res.body.message, /debit still waiting/, 'nothing was recalled, so nothing says it was');
});

test('the machine door makes the reason say itself and never guesses it', async () => {
  const asked = [];
  const rent = {
    cancelMandate: async (opts) => {
      asked.push(opts);
      return { mandate: { lease_id: 3, status: 'cancelled' }, already: false, from: 'authenticating', cancelled_collection_ids: [], collect: 'manual' };
    },
  };
  const ctrl = new RentController({ config: {}, logger: { child: () => ({ info() {}, warn() {} }) }, rent });

  const missing = detached(ctrl.cancelMandate, { params: { id: '5' }, body: {}, internal: { actor: 'provider:stitch' } });
  await missing.call();
  assert.equal(missing.box.error.status, 422);
  assert.ok(/by_guest/.test(missing.box.error.details.reason));

  const wrong = detached(ctrl.cancelMandate, { params: { id: '5' }, body: { reason: 'by_browser' }, internal: { actor: 'provider:stitch' } });
  await wrong.call();
  assert.equal(wrong.box.error.status, 422);
  assert.equal(asked.length, 0, 'a reason this door will not accept never reaches the service');

  const ok = detached(ctrl.cancelMandate, { params: { id: '5' }, body: { reason: 'At_Bank', note: 'the bank said so' }, internal: { actor: 'provider:stitch' } });
  await ok.call();
  assert.equal(ok.box.error, null);
  assert.equal(asked[0].reason, 'at_bank', 'case-folded, not invented');
  assert.equal(asked[0].mandateId, 5);
  assert.equal(asked[0].actor, 'provider:stitch', 'the i-token\'s actor is who the trail names');
  assert.equal(asked[0].note, 'the bank said so');
  assert.match(ok.res.body.message, /authenticating → cancelled/);
});

test('a peer cannot pass ownership to the machine door by naming a user', async () => {
  // `user` is what makes `cancelMandate` refuse a stranger, and only the cookie door supplies it. The
  // machine door passes `actor` (for the trail) instead — a peer service acting for a guest is named in
  // `money_history`, it is not given a body field that could be pointed at somebody else's consent.
  const seen = [];
  const rent = { cancelMandate: async (opts) => { seen.push(Object.keys(opts).sort()); return { mandate: { lease_id: 3 }, already: false, from: 'active', cancelled_collection_ids: [], collect: 'manual' }; } };
  const ctrl = new RentController({ config: {}, logger: { child: () => ({ info() {}, warn() {} }) }, rent });
  const run = detached(ctrl.cancelMandate, { params: { id: '5' }, body: { reason: 'revoked', user_id: 12, user: { id: 12 } }, internal: { actor: 'service:portal' } });
  await run.call();
  assert.deepEqual(seen[0], ['actor', 'mandateId', 'note', 'reason']);
});

// -------------------------------------------------------------------- route table

const registrations = () => [...fs.readFileSync(ROUTER, 'utf8').matchAll(/this\.http\.(get|post|put|delete)\(\s*'([^']+)',([^\n]*)/g)]
  .map(([, method, pattern, guards]) => ({ method: method.toUpperCase(), pattern: pattern.replace(/\\\\/g, '\\'), guards }));

function serves(method, requestPath) {
  return registrations().some((route) => {
    if (route.method !== method) return false;
    const want = route.pattern.split('/');
    const got = requestPath.split('/');
    if (want.length !== got.length) return false;
    return want.every((piece, i) => {
      if (!piece.startsWith(':')) return piece === got[i];
      const constraint = /\((.*)\)$/.exec(piece);
      return !constraint || new RegExp(`^${constraint[1]}$`).test(got[i]);
    });
  });
}

test('both cancel doors are registered, and each behind the guard its surface needs', () => {
  const table = registrations();
  const browser = table.find((r) => r.pattern === '/api/mine/rent/mandate/cancel');
  const machine = table.find((r) => r.pattern === '/internal/mandates/:id(\\d+)/cancel');
  assert.ok(browser, 'the guest door is in the table');
  assert.equal(browser.method, 'POST');
  assert.match(browser.guards, /writeGuard/, 'a cookie write needs the X-Requested-With rule and the session gate');
  assert.ok(machine, 'the machine door is in the table');
  assert.match(machine.guards, /\bi\(\)/, 'the peer door is behind the internal token, not a cookie');
  assert.match(machine.guards, /h\(rent\.cancelMandate\)/, 'mounted from the method this file proved bound');

  assert.ok(serves('POST', '/api/mine/rent/mandate/cancel'));
  assert.ok(serves('POST', '/internal/mandates/7/cancel'));
  assert.ok(!serves('POST', '/internal/mandates/seven/cancel'), 'the door demands a real mandate id');
  assert.ok(!serves('GET', '/api/mine/rent/mandate/cancel'), 'ending a consent is not something a link may do');
});

test('the methods the router mounts detached are bound on the instance', async () => {
  const answered = { statusCode: 200, body: null };
  const res = { status: (n) => { answered.statusCode = n; return res; }, json: (b) => { answered.body = b; return res; } };
  const req = { body: { lease_id: 3, reason: 'at_bank' }, params: { id: '5' }, query: {}, user: guest, userId: 12, internal: { actor: 'service:portal' } };

  const billing = billingHarness({
    cancelMandate: async () => ({ mandate: { lease_id: 3, status: 'cancelled' }, already: false, from: 'active', cancelled_collection_ids: [], collect: 'manual' }),
  });
  const rentCtrl = new RentController({
    config: {}, logger: { child: () => ({ info() {}, warn() {} }) },
    rent: { cancelMandate: async () => ({ mandate: { lease_id: 3, status: 'cancelled' }, already: false, from: 'active', cancelled_collection_ids: [], collect: 'manual' }) },
  });

  const loose = billing.cancelRentMandate;
  const looseRent = rentCtrl.cancelMandate;
  const captured = [];
  // Express calls what `h(...)` was handed, with no receiver, so a method that was not bound in the
  // constructor fails on `this.rent` — and because these handlers are async, that failure arrives as a
  // rejected promise, which is why this awaits instead of asserting that nothing throws.
  await Promise.all([loose(req, res, (err) => captured.push(err)), looseRent(req, res, (err) => captured.push(err))]);
  const typeErrors = captured.filter((err) => err instanceof TypeError);
  assert.deepEqual(typeErrors, [], 'unbound handlers would show up here as a 500 for the first guest to press the button');
  assert.deepEqual(captured, [], JSON.stringify(captured.map((e) => e && e.message)));
  assert.equal(answered.statusCode, 200);
  assert.equal(answered.body.already, false);
});

test('the guest page can offer the way out and can say why a consent ended', () => {
  const view = fs.readFileSync(path.join(__dirname, '..', 'src', 'views', 'billing.ejs'), 'utf8');
  assert.match(view, /data-api="\/api\/mine\/rent\/mandate\/cancel"/, 'the form posts to the door that exists');
  assert.match(view, /name="lease_id"/);
  assert.match(view, /data-confirm=/, 'a button that stops money leaving a bank account asks first');
  assert.match(view, /lease\.last_mandate/, 'the ended consent is read from the field that carries it');
  assert.match(view, /cancel_reason_label/, 'and in the model\'s words');
  assert.ok(!/lease\.mandate\.cancel_reason/.test(view),
    'the old branch tested the LIVE mandate\'s cancel_reason, which is always empty — the sentence could never render');

  // The host's one line about which rail pays, spelled the way the column stores it.
  assert.doesNotMatch(view, /collect === 'debit_order'/, '`mandate` and `manual` are the only values payments.lease.collect holds');
  assert.match(view, /collect === 'mandate'/);
});
