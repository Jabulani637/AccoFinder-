'use strict';

/**
 * docs/CONTRACTS.md §8.4, read side: what the provider portal may say about the money on a job.
 *
 * Three judgements are pinned here and they are the only three that matter on this page:
 *
 *  1. Which number is whose. `payout.amount_zar` is what the host was billed, `fee.net_zar` is what
 *     the provider receives, and the split comes from the record payments wrote when the invoice was
 *     created — never from this service's idea of the current platform percentage.
 *  2. What the portal may claim when payments does not answer. With `available: false` the page gets no
 *     number and no absence either: "you are owed nothing" and "it is on its way" are both statements
 *     this service has no evidence for.
 *  3. Who a transfer belongs to. A payout recorded against somebody other than the viewer is never
 *     rendered on this page, and never dropped quietly either.
 *
 * Offline throughout: `PayClient` takes a `fetchImpl` for exactly this, and `JobService` is built with
 * faked repos, so no Postgres and no socket is involved. Two cases run against a real loopback port
 * because only a real port proves the header set and the URL the client actually dialled.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const { PayClient } = require('../src/core/PayClient');
const { JobService } = require('../src/services/JobService');
const { ViewHelpers } = require('../src/core/ViewHelpers');

const SECRET = 'test-secret';
const VIEWER = 7;

const payConfig = {
  payApiUrl: 'http://pay.test',
  payWebUrl: 'http://pay.accofinder.localhost',
  internalSecret: SECRET,
  payTimeoutMs: 2000,
  breakerThreshold: 3,
  breakerMs: 15000,
};

// ------------------------------------------------------------------ fakes

/** A payments that answers with whatever `reply(n, url)` returns for the n-th dial. */
function client(reply, over = {}) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, headers: init.headers, method: init.method });
    return reply(calls.length, url);
  };
  return { pay: new PayClient({ config: { ...payConfig, ...over }, fetchImpl }), calls };
}

const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const charges = (list) => json(200, { charges: list, count: list.length });
const payouts = (list) => json(200, { payouts: list, count: list.length });
const down = (message = 'socket hang up') => () => { throw new Error(message); };

/** The invoice charge a confirmed job leaves behind, in payments' own shape. */
function invoiceCharge(over = {}) {
  return {
    id: 410,
    user_id: 20,
    kind: 'invoice',
    request_id: 412,
    status: 'pending',
    amount_zar: '1850.00',
    paid: false,
    checkout_url: '/pay/checkout/410',
    fee: { pct: 10, policy: 'commission', gross_zar: '1850.00', platform_fee_zar: '185.00', net_zar: '1665.00' },
    ...over,
  };
}

/** The transfer that invoice funded. GROSS on the row, net in the note — payments' own doctrine. */
function payoutRow(over = {}) {
  return {
    id: 88,
    user_id: VIEWER,
    charge_id: 410,
    amount_zar: '1850.00',
    status: 'pending',
    bank_ref: '',
    gateway_ref: '',
    fee: { pct: 10, gross_zar: '1850.00', platform_fee_zar: '185.00', net_zar: '1665.00' },
    ...over,
  };
}

/** The job row `findOwned` would hand back, plus the desk built around it. */
function desk({ pay, quote = '1850.00', status = 'confirmed' } = {}) {
  const row = {
    id: 412, listing_id: 9, landlord_id: 20, tenant_id: 30, provider_id: VIEWER,
    status, title: 'Kitchen tap leaking', category_name: 'Plumbing', urgency: 'standard',
    quote_zar: quote, completion_notes: '', rating: 5,
  };
  const logs = { warn: [], error: [], info: [] };
  const jobs = {
    findOwned: async () => row,
    history: async () => [],
  };
  const service = new JobService({
    db: null,
    jobs,
    profiles: {},
    identity: { users: async () => new Map(), displayName: (card, id) => `user ${id}` },
    market: null,
    config: { chatUrl: '' },
    logger: { warn: (m) => logs.warn.push(m), error: (m) => logs.error.push(m), info: (m) => logs.info.push(m) },
    pay,
  });
  return { service, logs, row };
}

/** A pay rail with a canned answer, so the money branch is tested without a socket. */
function rail(answer) {
  return {
    forJob: async () => answer,
    receiptUrl: (id) => `http://pay.accofinder.localhost/invoices/${id}`,
  };
}

// ------------------------------------------------------- PayClient: the two reads

test('an uninvoiced job costs one read, not two', async () => {
  const { pay, calls } = client(() => charges([]));
  const out = await pay.forJob(412, { viewer: VIEWER });
  assert.equal(out.ok, true);
  assert.equal(out.invoice, null);
  assert.equal(out.payout, null);
  assert.equal(calls.length, 1, 'a job nobody has billed must not go asking for a payout');
});

test('the join is job → charge → payout, in that order and by those keys', async () => {
  const { pay, calls } = client((n) => (n === 1 ? charges([invoiceCharge()]) : payouts([payoutRow()])));
  const out = await pay.forJob(412, { viewer: VIEWER });
  assert.equal(out.ok, true);
  assert.equal(out.invoice.id, 410);
  assert.equal(out.payout.id, 88);
  const [first, second] = calls.map((c) => new URL(c.url));
  assert.equal(first.pathname, '/internal/charges');
  assert.equal(first.searchParams.get('request_id'), '412');
  assert.equal(first.searchParams.get('kind'), 'invoice', 'a job also carries a holding fee; the invoice is the bill');
  assert.equal(second.pathname, '/internal/payouts');
  assert.equal(second.searchParams.get('charge_id'), '410', 'payout has no request_id column to filter on');
  assert.equal(second.searchParams.get('request_id'), null, 'a filter payments could not honour would answer with every payout');
});

test('the internal headers name the service and the viewer, nothing else', async () => {
  const { pay, calls } = client(() => charges([]));
  await pay.jobInvoice(412, { viewer: VIEWER });
  const headers = calls[0].headers;
  assert.equal(headers['x-internal-token'], SECRET);
  assert.equal(headers['x-acting-service'], 'provider');
  assert.equal(headers['x-acting-user'], '7', 'payments logs whose job this was, not merely that a peer asked');
  assert.equal(calls[0].method, 'GET', 'this portal has no door to move money');
});

test('a payments outage is an answer, not an exception', async () => {
  const { pay } = client(down('connect ECONNREFUSED'));
  const out = await pay.forJob(412, { viewer: VIEWER });
  assert.equal(out.ok, false);
  assert.match(out.problem, /ECONNREFUSED/);
});

test('a bad status keeps payments\' own words', async () => {
  const { pay } = client(() => json(503, { error: { code: 'unavailable', message: 'billing is down for maintenance' } }));
  const out = await pay.jobInvoice(412);
  assert.equal(out.ok, false);
  assert.equal(out.problem, 'billing is down for maintenance');
});

test('an invoice read that succeeded outranks a payout read that failed', async () => {
  const { pay, calls } = client((n) => {
    if (n === 2) throw new Error('timed out');
    return charges([invoiceCharge()]);
  });
  const out = await pay.forJob(412, { viewer: VIEWER });
  assert.equal(out.ok, true, 'the bill is a fact this page may still show');
  assert.equal(out.invoice.id, 410);
  assert.equal(out.payout, null);
  assert.match(out.problem, /timed out/);
  assert.equal(calls.length, 2);
});

test('a nonsense job or charge id never dials', async () => {
  const { pay, calls } = client(() => charges([]));
  assert.equal((await pay.jobInvoice('abc')).problem, 'no job id');
  assert.equal((await pay.payoutForCharge(0)).problem, 'no charge id');
  assert.equal(calls.length, 0);
});

test('the breaker stops the dialling once payments is down three times', async () => {
  const { pay, calls } = client(down());
  for (let i = 0; i < 3; i += 1) assert.equal((await pay.jobInvoice(412)).ok, false);
  const before = calls.length;
  const out = await pay.jobInvoice(412);
  assert.equal(out.ok, false);
  assert.match(out.problem, /circuit open/);
  assert.equal(calls.length, before, 'while the breaker is open this portal does not retry a dead peer');
  assert.equal(pay.stats.breakerSkips, 1);
});

test('a working peer giving a bad status does not open the breaker', async () => {
  const { pay } = client(() => json(500, { error: { message: 'no' } }));
  for (let i = 0; i < 4; i += 1) await pay.jobInvoice(412);
  assert.equal(pay.breaker.state, 'closed', 'payments answered every time; that is not an outage');
});

test('the receipt link is only made when a browser origin is known', () => {
  const { pay } = client(() => charges([]));
  assert.equal(pay.receiptUrl(410), 'http://pay.accofinder.localhost/invoices/410');
  const bare = new PayClient({ config: { ...payConfig, payWebUrl: '' }, fetchImpl: async () => charges([]) });
  assert.equal(bare.receiptUrl(410), '', 'a link to an origin this launch does not serve is worse than no link');
  assert.equal(pay.receiptUrl(0), '');
});

test('a real socket sees the loopback URL, not a made-up one', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ url: req.url, token: req.headers['x-internal-token'], actor: req.headers['x-acting-user'] });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ charges: [invoiceCharge()], count: 1 }));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    const pay = new PayClient({ config: { ...payConfig, payApiUrl: url } });
    const out = await pay.jobInvoice(412, { viewer: VIEWER });
    assert.equal(out.ok, true);
    assert.equal(seen[0].token, SECRET);
    assert.equal(seen[0].actor, '7');
    assert.match(seen[0].url, /^\/internal\/charges\?request_id=412&kind=invoice&limit=5$/);
  } finally {
    await new Promise((done) => {
      if (server.closeAllConnections) server.closeAllConnections();
      server.close(done);
    });
  }
});

// ------------------------------------------------ JobService.#money: what may be said

test('a desk with no billing rail withholds the strip entirely', async () => {
  const { service } = desk({ pay: null });
  const { money } = await service.detail({ id: VIEWER }, 412);
  assert.equal(money.available, false);
  assert.equal(money.state, 'not_wired');
  assert.equal(money.billed_zar, null);
  assert.equal(money.net_zar, null);
  assert.equal(money.quoted_zar, null, 'not even the provider\'s own quote belongs in the money block');
});

test('an unreachable payments says "cannot tell you", never "you are owed nothing"', async () => {
  const { service, logs } = desk({ pay: rail({ ok: false, invoice: null, payout: null, problem: 'circuit open (unreachable)' }) });
  const { money } = await service.detail({ id: VIEWER }, 412);
  assert.equal(money.available, false);
  assert.equal(money.state, 'unavailable');
  assert.equal(money.problem, 'circuit open (unreachable)');
  assert.equal(logs.warn.length, 1);
});

test('an unbilled job shows the quote and says the bill is not raised', async () => {
  const { service } = desk({ pay: rail({ ok: true, invoice: null, payout: null, problem: null }) });
  const { money } = await service.detail({ id: VIEWER }, 412);
  assert.equal(money.available, true);
  assert.equal(money.state, 'not_invoiced');
  assert.equal(money.quoted_zar, 1850);
  assert.equal(money.billed_zar, null);
});

test('a job with no price has no number at all, quoted or billed', async () => {
  const { service } = desk({ quote: null, pay: rail({ ok: true, invoice: null, payout: null, problem: null }) });
  const { money } = await service.detail({ id: VIEWER }, 412);
  assert.equal(money.state, 'not_invoiced');
  assert.equal(money.quoted_zar, null);
});

test('the commission split comes from the invoice, and the fee is not this service\'s arithmetic', async () => {
  const { service } = desk({
    pay: rail({ ok: true, invoice: invoiceCharge({ fee: { pct: 12.5, platform_fee_zar: '231.25', net_zar: '1618.75' } }), payout: null, problem: null }),
  });
  const { money } = await service.detail({ id: VIEWER }, 412);
  assert.equal(money.billed_zar, '1850.00');
  assert.equal(money.fee_zar, '231.25');
  assert.equal(money.net_zar, '1618.75');
  assert.equal(money.fee_pct, 12.5, 'the percentage written when the bill was raised, whatever the platform charges now');
});

test('a pending invoice with no transfer is the host\'s move, not a stuck payout', async () => {
  const { service } = desk({ pay: rail({ ok: true, invoice: invoiceCharge(), payout: null, problem: null }) });
  const { money } = await service.detail({ id: VIEWER }, 412);
  assert.equal(money.state, 'awaiting_payment');
  assert.equal(money.waiting_for_host, true);
  assert.equal(money.payout_id, null);
});

for (const [status, state] of [['pending', 'queued'], ['in_transit', 'in_transit'], ['paid', 'paid'], ['reversed', 'reversed']]) {
  test(`a payout row in ${status} renders as ${state}`, async () => {
    const { service } = desk({
      pay: rail({ ok: true, invoice: invoiceCharge({ status: 'paid', paid: true }), payout: payoutRow({ status, bank_ref: `STITCH-${status}` }), problem: null }),
    });
    const { money } = await service.detail({ id: VIEWER }, 412);
    assert.equal(money.state, state);
    assert.equal(money.payout_status, status);
    assert.equal(money.waiting_for_host, false);
    if (state !== 'queued') assert.equal(money.payout_ref, `STITCH-${status}`, 'the reference a provider quotes to their bank');
  });
}

test('a paid invoice with no transfer is a support case, not a queue', async () => {
  const { service } = desk({
    pay: rail({ ok: true, invoice: invoiceCharge({ status: 'paid', paid: true }), payout: null, problem: null }),
  });
  const { money } = await service.detail({ id: VIEWER }, 412);
  assert.equal(money.state, 'payee_missing');
  assert.equal(money.net_zar, '1665.00', 'the provider is owed this and the page must say so');
});

test('a payout this page could not read is not reported as a missing payout', async () => {
  const { service } = desk({
    pay: rail({ ok: true, invoice: invoiceCharge({ status: 'paid', paid: true }), payout: null, problem: 'timed out' }),
  });
  const { money } = await service.detail({ id: VIEWER }, 412);
  assert.equal(money.state, 'payout_unread');
  assert.notEqual(money.state, 'payee_missing');
  assert.equal(money.invoice_url, 'http://pay.accofinder.localhost/invoices/410', 'the bill it did read stays on the page');
});

test('somebody else\'s transfer is never rendered, and never silent', async () => {
  const { service, logs } = desk({
    pay: rail({ ok: true, invoice: invoiceCharge({ status: 'paid', paid: true }), payout: payoutRow({ user_id: 999, status: 'paid' }), problem: null }),
  });
  const { money } = await service.detail({ id: VIEWER }, 412);
  assert.equal(money.state, 'not_mine');
  assert.equal(money.net_zar, null, 'another user\'s split is not this provider\'s to see');
  assert.equal(money.payout_id, null);
  assert.equal(money.billed_zar, '1850.00', 'the bill on the job is still this provider\'s own fact');
  assert.equal(logs.error.length, 1);
  assert.match(logs.error[0], /not provider 7/);
});

test('every state the service can name has words and a colour', () => {
  const fmt = new ViewHelpers({});
  const states = ['not_wired', 'unavailable', 'not_invoiced', 'awaiting_payment', 'payout_unread',
    'queued', 'in_transit', 'paid', 'reversed', 'payee_missing', 'not_mine'];
  for (const state of states) {
    const chip = fmt.moneyState(state);
    assert.match(chip.cls, /^cf-status cf-status-/, `${state} has no chip`);
    assert.ok(chip.label.length > 0 && chip.line.length > 30, `${state} has no sentence`);
  }
  // The one sentence that must be unique to one state: only `paid` may say the money has arrived.
  const claiming = states.filter((s) => /reached your account/i.test(fmt.moneyState(s).line));
  assert.deepEqual(claiming, ['paid']);
});

test('an unrecognised state borrows nobody else\'s promise', () => {
  const fmt = new ViewHelpers({});
  const chip = fmt.moneyState('partially_settled');
  assert.equal(chip.cls, 'cf-status cf-status-draft');
  assert.equal(chip.label, 'partially settled');
  assert.match(chip.line, /no words for/);
  assert.equal(fmt.moneyState('').label, 'no state');
});

// ---------------------------------------------------------------- the page itself

test('the money block is on the job page and prints no number it was not given', () => {
  const view = fs.readFileSync(path.join(__dirname, '..', 'src', 'views', 'job-detail.ejs'), 'utf8');
  assert.match(view, /Payment for this job/);
  assert.match(view, /money\.available/, 'the figures are behind the licence to speak about money');
  assert.match(view, /money\.net_zar !== null/);
  assert.match(view, /class="pf-money-net"/);
  assert.match(view, /money\.invoice_url/, 'the invoice link only appears when an origin is known');
  assert.match(view, /money\.problem/, 'the reason a state was chosen is shown with it');
  assert.doesNotMatch(view, /CF_PLATFORM_FEE_PCT|feePct/, 'the page must not do the commission maths');
});

test('the rail is wired at boot and the two origins are configuration', () => {
  const server = fs.readFileSync(path.join(__dirname, '..', 'src', 'server.js'), 'utf8');
  assert.match(server, /require\('\.\/core\/PayClient'\)/);
  assert.match(server, /pay: this\.pay/);
  const config = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'Config.js'), 'utf8');
  assert.match(config, /this\.payApiUrl = this\.str\('CF_PAY_INTERNAL'/);
  assert.match(config, /this\.payWebUrl = this\.str\('CF_PAY_URL'/);
  const sample = fs.readFileSync(path.join(__dirname, '..', '.env.sample'), 'utf8');
  assert.match(sample, /CF_PAY_INTERNAL=/);
  assert.match(sample, /CF_PAY_URL=/);
});

test('the controller hands the strip to the view', () => {
  const controller = fs.readFileSync(path.join(__dirname, '..', 'src', 'controllers', 'JobController.js'), 'utf8');
  assert.match(controller, /const \{ job, history, chatUrl, evidence, money \} = await this\.jobs\.detail/);
  assert.match(controller, /res\.render\('job-detail'[\s\S]*?money,/);
});
