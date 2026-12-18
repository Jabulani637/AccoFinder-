'use strict';

/**
 * #51 stage 2 — the host pays a service provider through the platform, from the portal's side.
 *
 * A confirmed job owes somebody money, and the brief is explicit about who gets to say how much: the
 * provider, with the quote they recorded when they started the work. What portal adds is three
 * judgements, none of which a live page would notice being wrong for weeks:
 *
 *   • **which numbers** — the invoice is built from the row provider answered with (`quote_zar`,
 *     `provider_id`, `landlord_id`), never from the browser's copy of them. A stale page must not be
 *     able to re-price a repair or move the money to a different provider.
 *   • **what happens when payments is down** — the job stays confirmed and the desk says the invoice
 *     was not raised. A 502 on a close-out reads as "the confirm failed", and a host who believes that
 *     presses it again.
 *   • **what the desk may claim about money** — an invoice the page could not read is shown as
 *     unknown, never as unpaid. "Unpaid" is a statement about somebody's debt.
 *
 * The house convention holds: no Postgres, no sockets. The fakes answer the way `MaintenanceService`
 * actually reads provider (`{ok, status, data}` from `http.request`) and the way `PayClient` actually
 * answers (`{ok, chargeId, checkoutUrl, …}` / `{ok, charges}`), and `Logger` is silenced because this
 * file makes the machine warn on purpose.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { MaintenanceService } = require('../src/services/MaintenanceService');
const { MaintenanceController } = require('../src/controllers/MaintenanceController');
const { HttpError } = require('../src/core/HttpError');
const { Logger } = require('../src/core/Logger');

const REAL_LOG = { info: Logger.info, warn: Logger.warn, error: Logger.error, debug: Logger.debug };
test.before(() => { Logger.info = () => {}; Logger.warn = () => {}; Logger.error = () => {}; Logger.debug = () => {}; });
test.after(() => { Object.assign(Logger, REAL_LOG); });

/**
 * One work order, in the shape provider's `GET /internal/requests` answers with (its
 * `REQUEST_COLUMNS`, plus the joined category name the desk renders). Only the fields this test
 * exercises are filled in.
 */
const requestRow = (over = {}) => ({
  id: 7, listing_id: 9, tenant_id: 4, landlord_id: 3, category_id: 2, provider_id: 55,
  title: 'Geyser not firing', description: 'No hot water since Monday', urgency: 'high',
  status: 'completed', quote_zar: '1000.00', scheduled_for: '2026-10-12',
  completion_notes: 'Element replaced', confirmed_at: null, rating: null,
  ...over,
});

/** The shape `PayClient.invoice()` answers with for a raise that worked. */
const raised = (over = {}) => ({
  ok: true, chargeId: '410', checkoutUrl: '/pay/checkout/410', reference: 'CFSTUB410',
  status: 'pending', amountZar: 1000, paid: false,
  fee: { pct: 10, policy: 'commission', face_zar: '1000.00', gross_zar: '1000.00', platform_fee_zar: '100.00', net_zar: '900.00' },
  ...over,
});

/** The shape `Charge.fromRow` gives payments' API, which is what `hostInvoices` returns. */
const chargeShape = (over = {}) => ({
  id: 410, user_id: 3, kind: 'invoice', request_id: 7, listing_id: 9,
  amount_zar: 1000, status: 'paid', paid: true, can_pay: false,
  checkout_url: '/pay/checkout/410', fee: { pct: 10, platform_fee_zar: '100.00', net_zar: '900.00' },
  ...over,
});

/**
 * A desk wired the way Portal.js wires it: `http` answers provider, `pay` answers payments, `notify`
 * collects the notices a move owes.
 *
 * @returns {{svc: MaintenanceService, provider: {calls: Array<object>, data: object},
 *            pay: {calls: Array<object>, raises: object, reads: object}, tells: Array<object>}}
 */
function world({ requests = [requestRow()], transition = null, raises = null, reads = null, pay } = {}) {
  const provider = { calls: [], data: {} };
  const http = {
    async request(route, { method, body } = {}) {
      provider.calls.push({ route, method, body });
      if (method === 'POST') {
        const moved = transition ? { ...requestRow(), ...transition } : requestRow({ status: 'confirmed' });
        return { ok: true, status: 200, data: { ok: true, request: moved } };
      }
      if (route.startsWith('/internal/requests?')) {
        const params = new URLSearchParams(route.split('?')[1]);
        const only = params.get('request_id');
        const list = requests.filter((r) => !only || String(r.id) === String(only));
        return { ok: true, status: 200, data: { requests: list, total: list.length } };
      }
      return { ok: true, status: 200, data: { providers: [] } };
    },
  };
  const calls = { raises: [], reads: [] };
  const payPeer = pay === undefined
    ? {
      async invoice(input) { calls.raises.push(input); return raises || raised(); },
      async hostInvoices(host, opts) { calls.reads.push({ host, opts }); return reads || { ok: true, charges: [] }; },
    }
    : pay;
  if (pay && pay.invoice) {
    const inner = pay.invoice.bind(pay);
    payPeer.invoice = async (input) => { calls.raises.push(input); return inner(input); };
  }
  if (pay && pay.hostInvoices) {
    const inner = pay.hostInvoices.bind(pay);
    payPeer.hostInvoices = async (host, opts) => { calls.reads.push({ host, opts }); return inner(host, opts); };
  }
  const tells = [];
  const svc = new MaintenanceService({
    config: { internalSecret: 's', urls: { providerWeb: 'http://provider.test', web: 'http://web.test', payWeb: 'http://pay.test' } },
    http,
    notify: { async send(n) { tells.push(n); } },
    pay: payPeer,
  });
  return { svc, provider, calls, tells };
}

// ---------------------------------------------------------------- the raise

test('confirming a job bills the host for the provider’s own quote, from the stored row', async () => {
  const { svc, calls, tells } = world();
  const request = await svc.decide(3, 7, 'confirm', { rating: '5' }, 'Ann Mahoney');

  assert.equal(calls.raises.length, 1, 'one invoice for one confirmed job');
  const input = calls.raises[0];
  assert.equal(input.hostUserId, 3, 'the host on the row, not the id the browser posted');
  assert.equal(input.providerUserId, 55, 'the provider on the row is the payee');
  assert.equal(input.amountZar, '1000.00', 'the quote as provider stored it, untouched');
  assert.equal(input.requestId, 7);
  assert.equal(input.listingId, 9);
  assert.equal(input.note, 'Geyser not firing', 'the job title rides along as the invoice note');

  assert.equal(request.invoice.raised, true);
  assert.equal(request.invoice.charge_id, 410);
  assert.equal(request.invoice.amount_zar, 1000);
  assert.equal(request.invoice.payable, true, 'a pending invoice is one the host can pay');
  assert.equal(request.invoice.checkout_url, 'http://pay.test/pay/checkout/410', 'a path is made against the billing origin');
  assert.equal(request.invoice.receipt_url, 'http://pay.test/invoices/410');
  assert.equal(request.invoice.fee.net_zar, '900.00', 'the split comes from payments, not from this service');
  assert.equal(tells.length, 1, 'the move still sends its notice');
  assert.equal(tells[0].kind, 'job.status');
});

test('a move that does not close the job raises no money', async () => {
  for (const decision of ['approve', 'decline', 'assign']) {
    const fields = decision === 'decline' ? { note: 'Not urgent' } : (decision === 'assign' ? { provider_id: '55' } : {});
    const { svc, calls } = world({ transition: { status: MaintenanceService.DECISIONS[decision].to } });
    await svc.decide(3, 7, decision, fields, 'Ann');
    assert.equal(calls.raises.length, 0, `${decision} is not a bill`);
  }
});

test('a job confirmed without a price is confirmed anyway, and says there is nothing to bill', async () => {
  const { svc, calls } = world({
    raises: { ok: false, problem: 'the job has no agreed price yet' },
  });
  const request = await svc.decide(3, 7, 'confirm', {}, 'Ann');

  assert.equal(request.status, 'confirmed', 'the job closed; the money question is a separate fact');
  assert.equal(request.invoice.raised, false);
  assert.equal(request.invoice.unknown, false, 'this is not a connectivity problem, so the desk may state it');
  assert.match(request.invoice.problem, /has not put a price on this job/);
  assert.equal(calls.raises.length, 1);
});

test('a payments outage leaves the confirmed job on screen and the invoice unraised', async () => {
  const { svc, tells } = world({ raises: { ok: false, problem: 'ECONNREFUSED 127.0.0.1:3500' } });
  const request = await svc.decide(3, 7, 'confirm', {}, 'Ann');

  assert.equal(request.status, 'confirmed');
  assert.equal(request.invoice.raised, false);
  assert.equal(request.invoice.problem, 'ECONNREFUSED 127.0.0.1:3500', 'payments’ own words, not a generic shrug');
  assert.equal(tells.length, 1, 'the provider is still told the job is confirmed');
});

test('a raise that throws cannot turn a closed job into a 502', async () => {
  const { svc } = world({ pay: { invoice: async () => { throw new Error('breaker open'); }, hostInvoices: async () => ({ ok: true, charges: [] }) } });
  const request = await svc.decide(3, 7, 'confirm', {}, 'Ann');
  assert.equal(request.status, 'confirmed');
  assert.equal(request.invoice.raised, false);
  assert.equal(request.invoice.unknown, true, 'nothing was proved about the money, only that the call died');
});

test('a desk built without the payments rail says so instead of pretending the job is unpaid', async () => {
  const { svc, calls } = world({ pay: null });
  const request = await svc.decide(3, 7, 'confirm', {}, 'Ann');
  assert.equal(request.status, 'confirmed');
  assert.equal(request.invoice.raised, false);
  assert.match(request.invoice.problem, /not connected to the billing service/);
  assert.equal(calls.raises.length, 0, 'nothing was attempted, so nothing is claimed');
});

test('the second press reports the invoice that already exists rather than raising another', async () => {
  const { svc, calls } = world({ raises: raised({ reused: true, status: 'paid', paid: true, checkoutUrl: '' }) });
  const request = await svc.decide(3, 7, 'confirm', {}, 'Ann');

  assert.equal(calls.raises.length, 1, 'portal presses once; PayClient decides whether that is a new charge');
  assert.equal(request.invoice.reused, true);
  assert.equal(request.invoice.paid, true);
  assert.equal(request.invoice.payable, false, 'a paid invoice has no pay button');
  assert.equal(request.invoice.checkout_url, '');
});

// ------------------------------------------------------------- the desk list

test('the desk reads every invoice on the page in one payments call', async () => {
  const rows = [
    requestRow({ id: 7, status: 'confirmed' }),
    requestRow({ id: 8, status: 'confirmed' }),
    requestRow({ id: 9, status: 'pending' }),
  ];
  const { svc, calls } = world({
    requests: rows,
    reads: { ok: true, charges: [chargeShape({ id: 410, request_id: 7 }), chargeShape({ id: 411, request_id: 8, status: 'pending', paid: false })] },
  });
  const out = await svc.forLandlord(3);

  assert.equal(calls.reads.length, 1, 'one read for the whole desk, not one per job');
  assert.equal(calls.reads[0].host, 3, 'filtered by the payer, which is the host');
  assert.equal(out.requests[0].invoice.charge_id, 410);
  assert.equal(out.requests[0].invoice.paid, true);
  assert.equal(out.requests[1].invoice.payable, true);
  assert.equal(out.requests[2].invoice, undefined, 'a pending job has no money question yet');
});

test('a confirmed job with no invoice on it is left without one, and the view offers the retry', async () => {
  const { svc } = world({ requests: [requestRow({ id: 7, status: 'confirmed' })], reads: { ok: true, charges: [] } });
  const out = await svc.forLandlord(3);
  assert.equal(out.requests[0].invoice, undefined);
});

test('an unreachable payments leaves the jobs on screen and withdraws the money claim', async () => {
  const { svc } = world({
    requests: [requestRow({ id: 7, status: 'confirmed' }), requestRow({ id: 9, status: 'pending' })],
    reads: { ok: false, charges: [], problem: 'fetch failed' },
  });
  const out = await svc.forLandlord(3);

  assert.equal(out.requests.length, 2, 'the desk still shows the work');
  assert.equal(out.requests[0].invoice.raised, false);
  assert.equal(out.requests[0].invoice.unknown, true);
  assert.match(out.requests[0].invoice.problem, /not reachable right now/);
  assert.equal(out.requests[1].invoice, undefined, 'a pending job is not told a money story it did not ask for');
});

test('a charge with no request_id on it is not shown against some other job', async () => {
  const { svc } = world({ reads: { ok: true, charges: [chargeShape({ request_id: null })] } });
  const out = await svc.forLandlord(3);
  assert.equal(out.requests[0].invoice, undefined);
});

// ------------------------------------------------------------- the retry door

test('the retry re-reads the job from provider before it dares to name an amount', async () => {
  const { svc, provider, calls } = world({ requests: [requestRow({ id: 7, status: 'confirmed' })] });
  const request = await svc.raiseInvoiceFor(3, 7);

  const read = provider.calls[0];
  assert.equal(read.method, 'GET', 'the retry asks for the row, it does not move the job');
  assert.match(read.route, /^\/internal\/requests\?/);
  const params = new URLSearchParams(read.route.split('?')[1]);
  assert.equal(params.get('landlord_id'), '3', 'only a job on this host’s properties can be re-billed');
  assert.equal(params.get('request_id'), '7');
  assert.equal(calls.raises[0].amountZar, '1000.00', 'the amount comes from the row provider just answered with');
  assert.equal(request.invoice.charge_id, 410);
});

test('the retry door refuses a job that is not closed, and one that is not the host’s', async () => {
  const open = world({ requests: [requestRow({ id: 7, status: 'completed' })] });
  await assert.rejects(() => open.svc.raiseInvoiceFor(3, 7), (err) => err.status === 400);

  const stranger = world({ requests: [] });
  await assert.rejects(() => stranger.svc.raiseInvoiceFor(3, 999), (err) => err.status === 404);

  const nonsense = world({});
  await assert.rejects(() => nonsense.svc.raiseInvoiceFor(3, 'zero'), (err) => err instanceof HttpError && err.status === 400);
});

// ------------------------------------------------------------------ the links

test('a gateway’s absolute checkout page is kept as it was given, and a missing origin mends nothing', () => {
  const { svc } = world();
  const external = svc.invoiceOf({ id: 410, status: 'pending', amount_zar: 1000, checkout_url: 'https://checkout.paystack.com/abc' });
  assert.equal(external.checkout_url, 'https://checkout.paystack.com/abc');

  const noOrigin = new MaintenanceService({ config: { internalSecret: 's', urls: {} }, http: { async request() { return { ok: true, data: {} }; } } });
  const bare = noOrigin.invoiceOf({ id: 410, status: 'pending', amount_zar: 1000, checkout_url: '/pay/checkout/410' });
  assert.equal(bare.checkout_url, '', 'a path with no origin to hang it on is not a link');
  assert.equal(bare.receipt_url, '');
  assert.equal(bare.payable, false);
});

test('a charge the desk cannot name an id for is reported as a problem, never as a payable invoice', () => {
  const { svc } = world();
  assert.equal(svc.invoiceOf({ status: 'pending' }).raised, false);
  assert.equal(svc.invoiceOf({ id: 'abc', status: 'pending' }).raised, false);
});

// ------------------------------------------------------------------ the words

test('the flash sentence tells a host where the money went', () => {
  const billed = MaintenanceController.movedLabel('confirm', { status: 'confirmed', invoice: { raised: true, paid: false, problem: null } });
  assert.match(billed, /Work confirmed and closed\. \(now confirmed\)/);
  assert.match(billed, /An invoice was raised — pay it from this job/);

  const settled = MaintenanceController.movedLabel('confirm', { status: 'confirmed', invoice: { raised: true, paid: true } });
  assert.match(settled, /Invoice already paid/);

  const missing = MaintenanceController.movedLabel('confirm', { status: 'confirmed', invoice: { raised: false, problem: 'payments replied 503' } });
  assert.match(missing, /No invoice yet: payments replied 503/);

  const plain = MaintenanceController.movedLabel('approve', { status: 'approved' });
  assert.equal(plain, 'Approved — now pick a provider to send. (now approved)');
});

// ----------------------------------------------------- the wiring, pinned to source

test('portal wires the payments rail into the maintenance desk', () => {
  const source = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', 'Portal.js'), 'utf8');
  assert.match(source, /new MaintenanceService\(\{[^}]*pay: this\.pay[^}]*\}\)/s);
  assert.match(source, /form\('\/maintenance\/:id\(\\\\d\+\)\/invoice', c\.maintenance, 'invoice'\)/);
});

test('the desk renders the pay link, the receipt and the retry button', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const read = (...names) => fs.readFileSync(path.join(__dirname, '..', 'src', 'views', ...names), 'utf8');
  /*
   * The invoice block moved out of the queue card and into the partial the queue and the job page share
   * (`views/partials/job-moves.ejs`, included by both `maintenance.ejs` and `maintenance-job.ejs`), so that a
   * host cannot see a pay button on one screen and not the other. The pin therefore covers the desk as it
   * actually renders: the page plus the partials it pulls in.
   */
  const view = [read('maintenance.ejs'), read('partials', 'job-moves.ejs')].join('\n');
  assert.match(view, /bill\.payable && bill\.checkout_url/);
  assert.match(view, /Pay now/);
  assert.match(view, /bill\.receipt_url/);
  assert.match(view, /action="\/maintenance\/<%= request\.id %>\/invoice"/);
  assert.match(view, /Payment status not reachable|bill && bill\.problem/, 'the withheld state has words on the page');
  assert.match(view, /platform_fee_zar/, 'the fee split the host pays is shown, not hidden');
});

test('the job page carries the same moves as the queue, because it includes the same partial', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const read = (...names) => fs.readFileSync(path.join(__dirname, '..', 'src', 'views', ...names), 'utf8');
  for (const page of ['maintenance.ejs', 'maintenance-job.ejs']) {
    assert.match(read(page), /include\('partials\/job-moves'/, `${page} renders the shared moves`);
  }
  assert.match(read('maintenance-job.ejs'), /enctype="multipart\/form-data"/, 'a host can answer with the clip they shot');
  assert.match(read('maintenance-job.ejs'), /\/maintenance\/<%= t\.request_id %>\/reply/);
});
