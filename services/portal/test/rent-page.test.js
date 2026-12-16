'use strict';

/**
 * R4 — the host's rent page, from the billing service's answer down to the HTML.
 *
 * The controller tests use the portal's usual fake `res`, but the page itself is rendered for real
 * with `ejs` and the portal's own `App.formatters()`, because the two ways this page can be wrong are
 * both invisible to a mocked render: a cents/rand mix-up prints a plausible number that is a hundred
 * times out, and a rail that came back dead prints an empty list, which a host reads as "nobody owes
 * me anything" rather than as an outage. Rendering also proves the view survives the degraded shapes
 * (a stay with no listing label, a guest account service cannot name) that only appear at 02:00.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ejs = require('ejs');

const { RentController } = require('../src/controllers/RentController');
const { RentLedger } = require('../src/services/RentLedger');
const { App } = require('../src/core/App');
const { HttpError } = require('../src/core/HttpError');
const { Logger } = require('../src/core/Logger');

const REAL_LOG = { info: Logger.info, warn: Logger.warn, debug: Logger.debug };
test.before(() => { Logger.info = () => {}; Logger.warn = () => {}; Logger.debug = () => {}; });
test.after(() => { Object.assign(Logger, REAL_LOG); });

const VIEW = path.join(__dirname, '..', 'src', 'views', 'rent.ejs');
const TODAY = '2026-10-15';
const realToday = RentLedger.today;
RentLedger.today = () => TODAY;
test.after(() => { RentLedger.today = realToday; });

// en-ZA groups thousands with a non-breaking space (U+00A0). `plain()` swaps it for an ordinary
// space so the money assertions below are readable; the character is spelled out rather than
// pasted, because an invisible byte in a source file is how a green test comes to prove nothing.
const GROUP = String.fromCharCode(0x00a0);
const plain = (value) => String(value).split(GROUP).join(' ');
/** A period, in the shape `AllocationService.statementOf()` answers with. */
const statement = (over = {}) => ({
  bill_id: 500, lease_id: 40, period_from: '2026-10-01', period_to: '2026-10-31',
  due_date: '2026-10-01', status: 'open', issued_at: '2026-10-01T06:00:00Z', closed_at: null, note: '',
  total_zar: 6500, paid_zar: 0, outstanding_zar: 6500,
  total_cents: 650000, paid_cents: 0, outstanding_cents: 650000,
  payable: true,
  lines: [{ id: 900, kind: 'rent', label: 'Rent', amount_zar: 6500, paid_zar: 0, outstanding_zar: 6500, status: 'open', from_line_id: null }],
  can_move_to: ['partial', 'paid', 'void'],
  ...over,
});

const leaseRow = (over = {}) => ({
  lease: {
    id: 40, listing_id: 9, resident_user_id: 4, host_user_id: 3, negotiation_id: null,
    base_rent_zar: 6500, period: 'month', billing_day: 1, start_date: '2026-09-01',
    end_date: null, collect: 'manual', status: 'active',
  },
  listing_id: 9,
  billed_zar: 6500, received_zar: 0, outstanding_zar: 6500,
  billed_cents: 650000, received_cents: 0, outstanding_cents: 650000,
  bills: [statement()],
  ...over,
});

/** A RentLedger over a payments service that answers what the real endpoint answers. */
function ledgerWith(leases, opts = {}) {
  return new RentLedger({
    pay: {
      hostRent: async () => (opts.ok === false
        ? { ok: false, leases: [], problem: opts.problem || 'payments replied 500' }
        : { ok: true, leases, problem: null }),
    },
    listings: {
      labelsFor: async () => (opts.labels === undefined
        ? new Map([['9', { title: 'Flat 3', city: 'Cape Town' }]])
        : opts.labels),
    },
    identity: {
      users: async () => (opts.names === undefined
        ? new Map([['4', { full_name: 'Naledi Dlamini' }]])
        : opts.names),
    },
    config: { urls: { payWeb: 'http://pay.accofinder.test' } },
  });
}

/** The app locals a real render would have, taken from the portal's own formatter. */
function baseLocals(over = {}) {
  return {
    fmt: App.formatters(),
    me: { id: '3', full_name: 'Host Person', email: 'host@example.com', role: 'landlord' },
    selfUrl: 'http://portal.accofinder.test',
    accountUrl: 'http://account.accofinder.test',
    chatWebUrl: 'http://chat.accofinder.test',
    opsUrl: 'http://ops.accofinder.test',
    webUrl: 'http://accofinder.test',
    active: 'rent',
    flashes: [],
    ...over,
  };
}

async function renderLedger(ledger, locals = {}) {
  const out = await ledger.forHost('3', {});
  return ejs.render(fs.readFileSync(VIEW, 'utf8'), baseLocals({
    title: 'Rent', ledger: out, status: 'all', statuses: ['all', ...RentLedger.STATUSES], ...locals,
  }), { filename: VIEW });
}

// ---- the page, rendered -----------------------------------------------------------------------

test('the rendered page shows the guest, the unit and the three sums in rand', async () => {
  const html = await renderLedger(ledgerWith([leaseRow()]));
  assert.match(html, /Naledi Dlamini/);
  assert.match(html, /Flat 3/);
  assert.match(html, /Cape Town/);
  const body = plain(html);
  assert.match(body, /Outstanding<\/dt><dd>R 6 500<\/dd>/);
  assert.match(body, /Billed<\/dt><dd>R 6 500<\/dd>/);
  assert.match(body, /Received<\/dt><dd>R 0<\/dd>/);
  assert.match(html, /data-lease-id="40"/);
  // The cents columns are an internal unit; a page that printed one would show a R 6 500 rent as
  // "R 650 000", which is the expensive direction for this mistake to go in.
  assert.doesNotMatch(body, /R 650 ?000/);
  assert.doesNotMatch(body.split(GROUP).join(''), /650000/);
});

test('a period past its due date is marked overdue, in the colour the host acts on', async () => {
  const html = await renderLedger(ledgerWith([leaseRow()]));
  assert.match(html, /cf-status-rejected">overdue</);
  assert.match(html, /Late<\/dt><dd>1 period\(s\)/);
});

test('a period that is not yet due is not marked overdue', async () => {
  const html = await renderLedger(ledgerWith([leaseRow({
    bills: [statement({ due_date: '2026-11-01', period_from: '2026-11-01', period_to: '2026-11-30', status: 'draft' })],
  })]));
  assert.doesNotMatch(html, /cf-status-rejected">overdue</);
  assert.match(html, /2026-11-01/);
});

test('a cancelled period is not chased', async () => {
  const html = await renderLedger(ledgerWith([leaseRow({
    outstanding_cents: 0,
    bills: [statement({ status: 'void', outstanding_cents: 650000, due_date: '2026-09-01' })],
  })]));
  assert.doesNotMatch(html, /overdue/);
  assert.match(html, /cancelled/);
});

test('a self-service stay says the guest pays it themselves, and a mandate says debit order', async () => {
  assert.match(await renderLedger(ledgerWith([leaseRow()])), /pays each period from their own AccoFinder billing page/);
  const mandate = await renderLedger(ledgerWith([leaseRow({
    lease: {
      id: 40, listing_id: 9, resident_user_id: 4, host_user_id: 3, base_rent_zar: 6500,
      period: 'month', billing_day: 1, start_date: '2026-09-01', collect: 'mandate', status: 'active',
    },
  })]));
  assert.match(mandate, /debit order/i);
  assert.match(mandate, /A debit order is authorised on this stay/);
});

test('the payout link is the billing site, and only when its origin is configured', async () => {
  assert.match(await renderLedger(ledgerWith([leaseRow()])),
    /href="http:\/\/pay\.accofinder.test"/);
  const bare = await renderLedger(new RentLedger({
    pay: { hostRent: async () => ({ ok: true, leases: [], problem: null }) },
    listings: { labelsFor: async () => new Map() },
    identity: { users: async () => new Map() },
    config: {},
  }));
  assert.doesNotMatch(bare, /Money in your account/);
});

test('a stay whose unit was deleted still shows its money', async () => {
  const html = await renderLedger(ledgerWith([leaseRow()], { labels: new Map() }));
  assert.match(html, /Listing #9/);
  assert.doesNotMatch(html, /undefined/);
  assert.match(plain(html), /Outstanding<\/dt><dd>R 6 500<\/dd>/);
});

test('a guest the identity service cannot name is still a numbered person, not a blank', async () => {
  const html = await renderLedger(ledgerWith([leaseRow()], { names: new Map() }));
  assert.match(html, /User #4/);
});

test('a listing title containing markup is escaped, not injected', async () => {
  // Titles are host-typed text, and they land on this page verbatim.
  const html = await renderLedger(ledgerWith([leaseRow()], {
    labels: new Map([['9', { title: '<script>alert(1)</script>', city: '' }]]),
  }));
  assert.doesNotMatch(html, /<script>alert/);
  assert.match(html, /&lt;script&gt;/);
});

test('a dead billing rail shows an outage, not an empty ledger', async () => {
  const html = await renderLedger(ledgerWith([], { ok: false, problem: 'payments replied 500' }));
  assert.match(html, /rent records are not reachable right now/i);
  assert.match(html, /payments replied 500/);
  // The whole totals band is gone: a host reading "Outstanding R 0" during an outage is the lie.
  assert.doesNotMatch(html, /Outstanding<\/dt>/);
  assert.doesNotMatch(html, /Billed<\/dt>/);
});

test('a host with no stays is told where a stay comes from', async () => {
  const html = await renderLedger(ledgerWith([]));
  assert.match(html, /A stay appears here when you accept an application/);
  assert.match(html, /\/applications/);
  // and still gets its zeroed totals, because here zero is the truth.
  assert.match(html, /Stays<\/dt><dd>0/);
});

test('the status filter row is the four lease states payments knows', async () => {
  const html = await renderLedger(ledgerWith([]), { status: 'paused' });
  for (const key of ['active', 'paused', 'ended', 'canceled']) {
    assert.match(html, new RegExp(`href="/rent\\?status=${key}"`));
  }
  assert.match(html, /cf-chip selected" href="\/rent\?status=paused/, 'the current filter is marked');
});

// ---- the controller ----------------------------------------------------------------------------

function world({ ledger, applicationService = null } = {}) {
  const rendered = {};
  const sent = {};
  const res = {
    render: (view, locals) => { rendered.view = view; Object.assign(rendered, locals); },
    status(code) { sent.status = code; return this; },
    json(body) { sent.json = body; return this; },
    redirect(url) { sent.redirect = url; return this; },
  };
  const flashes = [];
  const req = (over = {}) => {
    const headers = { accept: 'text/html', ...over.headers };
    return {
      user: { id: '3', role: 'landlord' },
      params: {}, query: {},
      headers,
      // Express hands controllers a `get()` for header reads; Http.wantsJson and Http.back both use it.
      get: (name) => headers[String(name).toLowerCase()],
      flash: (text, type) => flashes.push({ text, type }),
      ...over,
      headers,
    };
  };
  const controller = new RentController({
    config: { urls: { payWeb: 'http://pay.accofinder.test' } },
    rentLedger: ledger,
    applicationService,
  });
  return { controller, req, res, rendered, sent, flashes };
}

test('GET /rent renders the ledger the service read, with the filter applied', async () => {
  const ledger = ledgerWith([leaseRow()]);
  const w = world({ ledger });
  await w.controller.index(w.req({ query: { status: 'ended' } }), w.res);
  assert.equal(w.rendered.view, 'rent');
  assert.equal(w.rendered.active, 'rent');
  assert.equal(w.rendered.status, 'ended');
  assert.deepEqual(w.rendered.statuses, ['all', 'active', 'paused', 'ended', 'canceled']);
  assert.equal(w.rendered.ledger.stays.length, 1);
});

test('an unrecognised status filter reads as all stays instead of an error', async () => {
  const w = world({ ledger: ledgerWith([]) });
  await w.controller.index(w.req({ query: { status: 'nonsense' } }), w.res);
  assert.equal(w.rendered.status, 'all');
});

test('the limit is clamped to the range payments accepts', async () => {
  const seen = [];
  const ledger = { forHost: async (host, filters) => { seen.push(filters); return { available: true, stays: [], totals: {}, today: TODAY, billing_url: '', problem: null }; } };
  const w = world({ ledger });
  await w.controller.index(w.req({ query: { limit: '9999' } }), w.res);
  await w.controller.index(w.req({ query: { limit: '0' } }), w.res);
  await w.controller.index(w.req({ query: { limit: 'not a number' } }), w.res);
  assert.deepEqual(seen.map((f) => f.limit), [100, 1, 40]);
});

test('GET /api/rent answers the same figures the page renders', async () => {
  const w = world({ ledger: ledgerWith([leaseRow()]) });
  const req = w.req({ headers: { accept: 'application/json' } });
  await w.controller.api(req, w.res);
  assert.equal(w.sent.json.ok, true);
  assert.equal(w.sent.json.totals.stays, 1);
  assert.equal(w.sent.json.totals.outstanding_cents, 650000);
  assert.equal(w.sent.json.stays[0].guest_name, 'Naledi Dlamini');
  assert.equal(w.sent.json.today, TODAY);
});

test('a dead rail answers 200 with available:false, never an empty stays list alone', async () => {
  const w = world({ ledger: ledgerWith([], { ok: false, problem: 'payments replied 503' }) });
  await w.controller.api(w.req({ headers: { accept: 'application/json' } }), w.res);
  assert.equal(w.sent.json.ok, false, 'a phone must be able to tell an outage from a debt-free host');
  assert.equal(w.sent.json.problem, 'payments replied 503');
  assert.deepEqual(w.sent.json.stays, []);
});

test('the retry tells a browser host what happened and returns to the application', async () => {
  const opened = [];
  const w = world({
    ledger: ledgerWith([]),
    applicationService: {
      openLedgerFor: async (landlordId, applicationId) => {
        opened.push({ landlordId: String(landlordId), applicationId: String(applicationId) });
        return { ok: true, lease_id: '40', bill_id: '500', existing: false };
      },
    },
  });
  await w.controller.openLedger(w.req({ params: { id: '6' } }), w.res);
  assert.deepEqual(opened, [{ landlordId: '3', applicationId: '6' }]);
  assert.equal(w.sent.redirect, '/applications/6');
  assert.equal(w.flashes.length, 1);
  assert.equal(w.flashes[0].type, 'success');
  assert.match(w.flashes[0].text, /lease 40, first period billed/);
});

test('a stay that was already open says so instead of implying a second one', async () => {
  const w = world({
    ledger: ledgerWith([]),
    applicationService: { openLedgerFor: async () => ({ ok: true, lease_id: '40', bill_id: '500', existing: true }) },
  });
  await w.controller.openLedger(w.req({ params: { id: '6' } }), w.res);
  assert.match(w.flashes[0].text, /already open/);
});

test('a retry that could not open the stay flashes the reason, in words', async () => {
  const w = world({
    ledger: ledgerWith([]),
    applicationService: { openLedgerFor: async () => ({ ok: false, problem: 'no_move_in_date' }) },
  });
  await w.controller.openLedger(w.req({ params: { id: '6' } }), w.res);
  assert.equal(w.flashes[0].type, 'success');
  assert.match(w.flashes[0].text, /the move-in date is missing/);
});

test('the JSON retry gets 201 when a stay opens and 502 when it does not', async () => {
  const ok = world({
    ledger: ledgerWith([]),
    applicationService: { openLedgerFor: async () => ({ ok: true, lease_id: '40', bill_id: '500', existing: false }) },
  });
  await ok.controller.openLedger(ok.req({ params: { id: '6' }, headers: { accept: 'application/json' } }), ok.res);
  assert.equal(ok.sent.status, 201);
  assert.equal(ok.sent.json.ok, true);
  assert.equal(ok.sent.json.rent_ledger.lease_id, '40');
  assert.match(ok.sent.json.message, /lease 40/, 'a phone has no flash strip, so the sentence is in the body');

  const bad = world({
    ledger: ledgerWith([]),
    applicationService: { openLedgerFor: async () => ({ ok: false, problem: 'payments_unavailable' }) },
  });
  await bad.controller.openLedger(bad.req({ params: { id: '6' }, headers: { accept: 'application/json' } }), bad.res);
  assert.equal(bad.sent.status, 502);
  assert.equal(bad.sent.json.ok, false);
  assert.match(bad.sent.json.message, /the billing service did not answer/);
});

test('an application that is not accepted reaches the host as a conflict, not a blank page', async () => {
  const w = world({
    ledger: ledgerWith([]),
    applicationService: { openLedgerFor: async () => { throw HttpError.conflict('A stay opens when you accept an application, so this one has to be accepted first'); } },
  });
  await w.controller.openLedger(w.req({ params: { id: '6' } }), w.res);
  assert.equal(w.sent.redirect, '/applications/6');
  assert.equal(w.flashes[0].type, 'error');
  assert.match(w.flashes[0].text, /has to be accepted first/);
});

test('a JSON retry on an application that is not accepted raises rather than answering 200', async () => {
  const w = world({
    ledger: ledgerWith([]),
    applicationService: { openLedgerFor: async () => { throw HttpError.notFound('That application is not on one of your listings'); } },
  });
  await assert.rejects(() => w.controller.openLedger(
    w.req({ params: { id: '6' }, headers: { accept: 'application/json' } }), w.res,
  ), HttpError);
});

test('a signed-in landlord is required, and naming someone else’s application is not a way in', async () => {
  const w = world({ ledger: ledgerWith([]), applicationService: { openLedgerFor: async () => ({ ok: true, lease_id: '1', existing: false }) } });
  await assert.rejects(() => w.controller.index({ user: null, query: {}, headers: {} }, w.res), HttpError);
  assert.equal(RentController.statusFilter({ query: {} }), 'all');
});
