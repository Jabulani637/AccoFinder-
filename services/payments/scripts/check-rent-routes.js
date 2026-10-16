'use strict';
/**
 * check-rent-routes.js — boots the real payments service and drives the rent rail through HTTP.
 *
 * `check-rent-pass.js` calls RentService's methods directly. This one starts `PaymentsEngine` on its own
 * port with the environment a developer would set, and then behaves like the portal does: it posts JSON to
 * `/internal/…` with the shared token, reads the answers, and finishes the money by delivering the stub
 * gateway's own webhook body to `/api/webhooks/stub`. So what is proved here that nothing else proves:
 *
 *   • the composition root really wires LeaseRepo → RentService → RentController → Router (a service that
 *     works when constructed by hand but was never given to the server is a common way to ship nothing);
 *   • the validators run before the service does — an `account_number` in a mandate request is refused at
 *     the door, and the door says why;
 *   • a paid `rent` charge settles its bill through the WEBHOOK path, which is the only path production
 *     has: the delivery result names the bill it moved, and a redelivery of the same body moves nothing;
 *   • the debit-order rail is a capability, not a flag — with CF_DEBICHECK_PROVIDER unset the grant door
 *     does not exist and `collect='mandate'` answers 409 with the custody reason;
 *   • `POST /internal/mandates/:id/cancel` is the peer's only voice for "this consent ended": it has to name
 *     one of the five reasons before the service runs, and it ends the consent the same way the guest's own
 *     button does — the stay back on self-service collection, one `mandate.cancelled` event however many
 *     times the same signal is delivered. Unlike the grant door it is mounted even when no provider is
 *     named: ending a consent is never a capability a deployment should lose.
 *
 * Like the pass script, this is not rolled back (the service opens its own transactions), so everything
 * hangs off sentinel listing 999003 and is deleted again at the end, in FK order, with leftovers failing
 * the run. It boots a SECOND engine on another port for the rail-off checks, because "the door is not
 * there" has to be demonstrated against a process that was configured that way.
 */
process.env.CF_PORT = process.env.CF_RENT_PORT || '3511';
process.env.CF_GATEWAY = 'stub';
process.env.CF_DEBICHECK_PROVIDER = 'stub';
process.env.CF_ENV = process.env.CF_ENV || 'development';
// The engine's own logger reads this; the run's findings are the check lines, not its access log.
process.env.CF_LOG_LEVEL = process.env.CF_LOG_LEVEL || 'error';

const { Config } = require('../src/core/Config');
const { Logger } = require('../src/core/Logger');
const { Db } = require('../src/core/Db');
const { Money } = require('../src/core/Money');
const { Dates } = require('../src/core/Dates');
const { PaymentsEngine } = require('../src/server');

const LISTING = 999003;
const RAIL_OFF_PORT = String(Number(process.env.CF_PORT) + 1);
const steps = [];
let failures = 0;

function check(label, ok, detail = '') {
  steps.push({ label, ok: !!ok, detail });
  if (!ok) failures += 1;
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `  — ${detail}` : ''}\n`);
}

async function main() {
  const config = new Config();
  const logger = new Logger('check-rent-routes', 'error');
  const db = new Db(config, logger);

  // Identity is another service's schema over HTTP (CONTRACTS §1). The account service is not necessarily
  // listening while these checks run, so the engine is handed a stand-in that reads the same row — the
  // money path is what is under test, not the PHP.
  const identity = {
    async user(id) { return db.one('SELECT id, email FROM account.users WHERE id = $1', [Number(id)]); },
    emailFor(card, id) { return String((card && card.email) || '') || `user${id}@accofinder.invalid`; },
  };

  const users = await db.all('SELECT id FROM account.users ORDER BY id LIMIT 2');
  if (users.length < 2) throw new Error('this database needs at least two account.users rows (guest and host)');
  const residentId = Number(users[0].id);
  const hostId = Number(users[1].id);

  const engine = new PaymentsEngine({ logger, identity });
  await engine.start();
  const base = `http://127.0.0.1:${engine.config.port}`;
  const token = engine.config.internalSecret;

  /** The one HTTP shape this script needs: internal token, optional acting user, JSON both ways. */
  async function call(method, path, { body = null, acting = null, bearerToken = token } = {}) {
    const headers = {};
    if (bearerToken) headers['x-internal-token'] = bearerToken;
    if (acting) headers['x-acting-user'] = String(acting);
    if (body !== null) headers['content-type'] = 'application/json';
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body === null ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* an HTML error page is a finding in itself */ }
    return { status: res.status, json, text };
  }

  let leaseId = null;
  const chargeIds = [];
  const eventIds = [];

  try {
    // ------------------------------------------------------------ 1. the rail is wired
    check('the service comes up with a debit-order provider because the environment named one',
      !!engine.mandateGateway && engine.mandateGateway.name === 'stub'
        && !!engine.services.rent && !!engine.controllers.rent,
      engine.mandateGateway ? engine.mandateGateway.name : 'none');

    const health = await call('GET', '/api/health', { bearerToken: null });
    check('it answers its ops routes', health.status === 200, String(health.status));

    const noToken = await call('POST', '/internal/leases', { body: { listing_id: LISTING }, bearerToken: null });
    check('a lease cannot be opened without the internal token',
      noToken.status === 401 && noToken.json && noToken.json.error && noToken.json.error.code === 'bad_internal_token',
      `${noToken.status} ${noToken.json && noToken.json.error ? noToken.json.error.code : noToken.text.slice(0, 40)}`);

    const wrongToken = await call('POST', '/internal/rent/pass', { body: { today: '2026-12-05' }, bearerToken: 'not-the-secret-at-all' });
    check('nor with a token that is merely the wrong length or value',
      wrongToken.status === 401 && wrongToken.json && wrongToken.json.error.code === 'bad_internal_token',
      `${wrongToken.status} ${wrongToken.json && wrongToken.json.error ? wrongToken.json.error.code : wrongToken.text.slice(0, 40)}`);

    // ------------------------------------------------------------ 2. open a stay
    // Every validation failure in this service answers 422 `validation_failed` with the field named in
    // `error.details` (HttpError.validation), which is what the portal's forms read to highlight an input.
    const bad = await call('POST', '/internal/leases', {
      body: {
        listing_id: LISTING, resident_user_id: residentId, host_user_id: hostId,
        base_rent_zar: '5800.00', start_date: '2026-11-05', end_date: '2026-10-05',
      },
    });
    check('a stay that ends before it starts is refused at the door',
      bad.status === 422 && bad.json && bad.json.error.details && bad.json.error.details.end_date,
      `${bad.status} ${bad.json && bad.json.error ? JSON.stringify(bad.json.error.details) : bad.text.slice(0, 60)}`);

    const opened = await call('POST', '/internal/leases', {
      acting: hostId,
      body: {
        listing_id: LISTING, resident_user_id: residentId, host_user_id: hostId,
        base_rent_zar: '5800.00', start_date: '2026-10-05', end_date: '2027-10-04', billing_day: 1,
      },
    });
    leaseId = opened.json && opened.json.lease ? Number(opened.json.lease.id) : null;
    check('the portal can open a stay over HTTP', opened.status === 201 && !!leaseId,
      `${opened.status} ${opened.json && opened.json.lease ? `lease #${opened.json.lease.id} rent ${opened.json.lease.base_rent_zar}` : opened.text.slice(0, 80)}`);
    check('and its first bill is raised in the same call, so nobody waits for a cron',
      !!opened.json && !!opened.json.bill && Number(opened.json.bill.total_cents) > 0,
      JSON.stringify(opened.json && opened.json.bill));

    const again = await call('POST', '/internal/leases', {
      body: {
        listing_id: LISTING, resident_user_id: residentId, host_user_id: hostId,
        base_rent_zar: '5800.00', start_date: '2026-10-05', billing_day: 1,
      },
    });
    check('pressing the button twice returns the lease that exists instead of making a second one',
      again.status === 200 && again.json && again.json.existing === true && Number(again.json.lease.id) === leaseId,
      `${again.status} ${again.json ? `#${again.json.lease.id} existing=${again.json.existing}` : again.text.slice(0, 60)}`);

    // ------------------------------------------------------------ 3. the host's extras
    const rentLine = await call('POST', `/internal/leases/${leaseId}/lines`, {
      body: { kind: 'rent', label: 'Rent again', amount_zar: '5800.00', every: 'month' },
    });
    check('rent cannot be added as an extra, because it is already on the lease',
      rentLine.status === 422 && rentLine.json && rentLine.json.error.details && rentLine.json.error.details.kind,
      `${rentLine.status} ${rentLine.json && rentLine.json.error ? JSON.stringify(rentLine.json.error.details) : ''}`);

    const water = await call('POST', `/internal/leases/${leaseId}/lines`, {
      acting: hostId,
      body: { kind: 'water', label: 'Water (shared)', amount_zar: '300.00', every: 'month' },
    });
    check('a standing extra is accepted', water.status === 201 && water.json && water.json.line
      && Dates.of(water.json.line.from_date) === '2026-10-05',
      `${water.status} ${water.json && water.json.line ? `${water.json.line.kind} ${water.json.line.amount_zar} from ${water.json.line.from_date}` : water.text.slice(0, 80)}`);

    // ------------------------------------------------------------ 4. the bill pass
    // Scoped to this lease on purpose: the route accepts `lease_id` so an operator can run one stay, and
    // that is what keeps the counts below about the rows this script wrote rather than whatever another
    // developer's data left in the database. `check-rent-pass.js` covers the unscoped, whole-estate run.
    const pass = await call('POST', '/internal/rent/pass', { body: { today: '2026-12-05', lease_id: leaseId } });
    check('the pass raises the periods that came due, both of them, in one call',
      pass.status === 200 && pass.json && pass.json.bills_issued === 2 && pass.json.bills_already_there === 1,
      JSON.stringify(pass.json && { issued: pass.json.bills_issued, there: pass.json.bills_already_there, bills: pass.json.bills.length }));

    const rerun = await call('POST', '/internal/rent/pass', { body: { today: '2026-12-05', lease_id: leaseId } });
    check('running it again the same afternoon issues nothing',
      rerun.status === 200 && rerun.json.bills_issued === 0 && rerun.json.bills_already_there >= 1,
      JSON.stringify(rerun.json && { issued: rerun.json.bills_issued, there: rerun.json.bills_already_there }));

    const leaseView = await call('GET', `/internal/leases/${leaseId}?as_user=${hostId}`);
    const bills = (leaseView.json && leaseView.json.bills) || [];
    const oldest = bills.length ? bills[0] : null;
    const november = bills.find((b) => b.period_from === '2026-11-01') || null;
    const december = bills.find((b) => b.period_from === '2026-12-01') || null;
    check('one read gives the whole stay: lease, lines, every period, and who is asking',
      leaseView.status === 200 && bills.length === 3 && leaseView.json.lines.length === 1 && leaseView.json.as === 'host',
      `${bills.length} bills · ${leaseView.json ? leaseView.json.lines.length : 0} lines · as ${leaseView.json && leaseView.json.as}`);
    check('the periods come back oldest first, so bills[0] means what it looks like',
      oldest && oldest.period_from === '2026-10-05' && bills[bills.length - 1].period_from === '2026-12-01',
      bills.map((b) => b.period_from).join(', '));
    check('the part-month is 27 days of rent plus 27 days of water, not two full months',
      oldest && Number(oldest.total_zar) < 6100 && Number(oldest.total_zar) > 5000,
      oldest ? `R ${oldest.total_zar}` : 'no first bill');
    check('a full month is the rent and the water in full',
      november && Number(november.total_zar) === 6100, november ? `R ${november.total_zar}` : 'no November bill');

    // ------------------------------------------------------------ 5. pay at checkout
    const stranger = await call('POST', `/internal/bills/${november.bill_id}/pay`, {
      body: { user_id: hostId },
    });
    check('the host cannot pay a bill in the guest\'s name',
      stranger.status === 403 && stranger.json && stranger.json.error.code === 'forbidden',
      `${stranger.status} ${stranger.json && stranger.json.error ? stranger.json.error.message : stranger.text.slice(0, 60)}`);

    const part = await call('POST', `/internal/bills/${november.bill_id}/pay`, {
      acting: residentId, body: { user_id: residentId, amount_cents: 10000 },
    });
    check('a guest can ask to pay part of what they owe',
      part.status === 201 && part.json && Number(part.json.amount_cents) === 10000
        && part.json.charge && part.json.charge.status === 'pending',
      `${part.status} ${part.json ? `${part.json.amount_cents} of ${part.json.statement.outstanding_cents} · charge ${part.json.charge.status}` : part.text.slice(0, 80)}`);
    // Decision (4) in the brief, checked on the wire: rent is fee-FREE to the guest — the gateway is asked
    // for exactly the rent — and the platform's percentage comes off the host's settlement. Asserted against
    // the configured percentage rather than a literal, so a staging box running 7.5 % still proves the shape.
    const feePct = engine.config.platformFeePct;
    const expectedFee = Money.round((10000 * feePct) / 100);
    check('and the platform fee is carved out of the host\'s side, so the guest is billed the rent',
      part.json && part.json.fee && part.json.fee.policy === 'commission'
        && part.json.fee.face_zar === '100.00' && part.json.fee.gross_zar === '100.00'
        && part.json.fee.platform_fee_zar === Money.sql(expectedFee)
        && part.json.fee.net_zar === Money.sql(10000 - expectedFee),
      `${feePct}% · ${JSON.stringify(part.json && part.json.fee)}`);
    if (part.json && part.json.charge) chargeIds.push(Number(part.json.charge.id));

    const over = await call('POST', `/internal/bills/${november.bill_id}/pay`, {
      body: { user_id: residentId, amount_cents: 90000000 },
    });
    // Still the whole R 6 100: the R 100 asked for above is only `pending` — no gateway said the money
    // arrived, so it has reduced nothing. The cap is the bill's own outstanding balance, not a number the
    // caller sent and not a balance some earlier request had already written down.
    check('an amount bigger than the debt is capped by the bill, not by the request',
      over.status === 201 && Number(over.json.amount_cents) === 610000,
      over.json ? `${over.json.amount_cents} cents asked for ${over.json.statement.outstanding_cents} owed` : `${over.status} ${over.text.slice(0, 60)}`);
    if (over.json && over.json.charge) chargeIds.push(Number(over.json.charge.id));
    const overCharge = over.json && over.json.charge ? over.json.charge : null;

    const other = await call('POST', `/internal/bills/${december.bill_id}/pay`, {
      body: { user_id: residentId },
    });
    if (other.json && other.json.charge) chargeIds.push(Number(other.json.charge.id));

    // The gateway says the money arrived — the only way a charge becomes paid.
    const row = await db.one('SELECT * FROM payments.charge WHERE id = $1', [Number(overCharge.id)]);
    const delivery = engine.gateway.chargeEvent({ charge: row });
    eventIds.push(String(delivery.data.id));
    const web = await call('POST', '/api/webhooks/stub', { body: delivery, acting: null });
    const moved = web.status === 200 && web.json && Array.isArray(web.json.changes)
      ? web.json.changes.find((c) => c.table === 'bill') : null;
    check('the webhook delivery is what settles the bill, in the same call that marks the charge paid',
      !!moved && moved.to === 'paid',
      JSON.stringify(web.json && { status: web.status, changes: web.json.changes, summary: web.json.summary }));

    const replay = await call('POST', '/api/webhooks/stub', { body: delivery });
    check('a redelivery of the same body allocates nothing twice',
      replay.status === 200 && replay.json && (!replay.json.changes || replay.json.changes.every((c) => c.table !== 'bill')),
      JSON.stringify(replay.json && { duplicate: replay.json.duplicate, changes: replay.json.changes, summary: replay.json.summary }));

    const paidBill = await call('GET', `/internal/bills/${november.bill_id}`);
    check('the bill now reads paid, with every line filled rent-first',
      paidBill.status === 200 && paidBill.json.status === 'paid'
        && paidBill.json.lines[0].kind === 'rent' && Number(paidBill.json.lines[0].paid_zar) === 5800
        && Number(paidBill.json.outstanding_cents) === 0,
      paidBill.json ? JSON.stringify(paidBill.json.lines.map((l) => `${l.kind}:${l.paid_zar}/${l.amount_zar}`)) : `${paidBill.status}`);

    const payments = await call('GET', `/internal/bills/${november.bill_id}/payments`);
    check('and the receipts view shows which money landed on which line',
      payments.status === 200 && payments.json.payments.length >= 2
        && payments.json.payments.every((p) => p.charge_status === 'paid'),
      JSON.stringify(payments.json && payments.json.payments.map((p) => `${p.kind} ${p.amount_zar} ${p.charge_status}`)));

    const owing = await call('GET', `/internal/rent/guest/${residentId}?listing_id=${LISTING}`);
    check('the guest\'s payables drop the bill that was just paid',
      owing.status === 200 && owing.json.as === 'resident'
        && owing.json.bills.every((b) => Number(b.outstanding_cents) > 0) && owing.json.bills.length === 2,
      `${owing.json ? owing.json.bills.length : '?'} still owing`);

    // No `status` filter: the ledger is what a host sees, and this lease is `active` anyway. Passing
    // `status=all` would be a 400 — the route validates the value against Lease.STATUSES before the query.
    const ledger = await call('GET', `/internal/rent/host/${hostId}`);
    const mine = ((ledger.json && ledger.json.leases) || []).find((l) => Number(l.lease.id) === leaseId) || null;
    check('the host sees what has arrived as money received, not as money owed',
      ledger.status === 200 && !!mine && mine.received_cents === 610000 && mine.outstanding_cents === mine.billed_cents - mine.received_cents,
      mine ? `${Money.format(mine.billed_cents)} billed / ${Money.format(mine.received_cents)} received` : `${ledger.status} ${ledger.text.slice(0, 80)}`);

    // ------------------------------------------------------------ 6. the debit-order rail
    const mandate = await call('POST', '/internal/mandates', {
      acting: residentId,
      body: { lease_id: leaseId, user_id: residentId, bank: 'capitec', account_type: 'cheque', account_last4: '4417' },
    });
    check('a consent request is raised with the provider and put in flight',
      mandate.status === 201 && mandate.json && mandate.json.mandate.status === 'authenticating'
        && mandate.json.mandate.provider === 'stub' && mandate.json.mandate.authorised_cents === 580000,
      `${mandate.status} ${mandate.json ? `${mandate.json.mandate.status} · ${mandate.json.mandate.authorised_zar} authorised` : mandate.text.slice(0, 90)}`);

    const withAccount = await call('POST', '/internal/mandates', {
      body: { lease_id: leaseId, user_id: residentId, account_number: '6274448877', bank: 'capitec' },
    });
    check('a bank account number in the request is refused, and the answer says why',
      withAccount.status === 422 && withAccount.json && withAccount.json.error.details
        && /provider holds them/i.test(withAccount.json.error.details.account_number),
      `${withAccount.status} ${withAccount.json && withAccount.json.error ? withAccount.json.error.details.account_number : ''}`);
    const stored = await db.one('SELECT masked_account, provider_consent_ref, mandate_ref FROM payments.mandate WHERE lease_id = $1', [leaseId]);
    check('and no account number reached the row we keep',
      stored && stored.masked_account === '4417' && !/6274448877/.test(`${stored.masked_account}${stored.provider_consent_ref}${stored.mandate_ref}`),
      `${stored ? stored.masked_account : '?'} · consent ${stored ? stored.provider_consent_ref : '?'}`);

    const collect = await call('POST', `/internal/leases/${leaseId}/collect`, { body: { collect: 'mandate' } });
    check('the lease can be moved onto direct debit once a provider is wired',
      collect.status === 200 && collect.json && collect.json.lease.collect === 'mandate' && collect.json.mandate_rail === 'stub',
      JSON.stringify(collect.json && { collect: collect.json.lease.collect, rail: collect.json.mandate_rail }));

    // Now the lease IS on the mandate rail and the consent row exists, so if nothing is scheduled the only
    // remaining reason is the one being proved: the guest has not approved anything at their bank yet.
    const earlyCollections = await call('POST', '/internal/rent/collections', { body: { today: '2026-11-05' } });
    check('nothing is scheduled while the consent still needs the guest\'s bank',
      earlyCollections.status === 200 && earlyCollections.json.scheduled === 0
        && earlyCollections.json.mandates_seen === 0 && earlyCollections.json.skipped.length === 0,
      JSON.stringify(earlyCollections.json && { seen: earlyCollections.json.mandates_seen, scheduled: earlyCollections.json.scheduled }));

    const granted = await call('POST', `/internal/mandates/${mandate.json.mandate.id}/grant`, { body: {} });
    check('the stub door grants it, and the grant is the only way to active',
      granted.status === 200 && granted.json && granted.json.mandate.status === 'active'
        && /^MDSTUB/.test(granted.json.mandate.mandate_ref || ''),
      `${granted.status} ${granted.json && granted.json.mandate ? granted.json.mandate.mandate_ref : granted.text.slice(0, 80)}`);

    const grantAgain = await call('POST', `/internal/mandates/${mandate.json.mandate.id}/grant`, { body: {} });
    check('a second grant of the same consent is a duplicate, not a second authorisation',
      grantAgain.status === 200 && grantAgain.json && grantAgain.json.duplicate === 'already_granted',
      JSON.stringify(grantAgain.json && { status: grantAgain.json.mandate.status, duplicate: grantAgain.json.duplicate }));

    const scheduled = await call('POST', '/internal/rent/collections', { body: { today: '2026-11-05' } });
    const ourScheduled = await db.all('SELECT bill_id, action_date, amount_zar, status FROM payments.mandate_collection WHERE lease_id = $1', [leaseId]);
    // October's bill is the one inside the notice window: its due date is already past, so a file would
    // reach the bank late and debit the guest on a day they never agreed to. November is not in the list at
    // all because it is paid — the pass only looks at open, partial and draft bills.
    check('the collection pass schedules the December rent and skips the bill whose date has gone by',
      scheduled.status === 200 && ourScheduled.length === 1
        && Number(ourScheduled[0].bill_id) === Number(december.bill_id)
        && Dates.of(ourScheduled[0].action_date) === '2026-12-01' && ourScheduled[0].status === 'scheduled'
        && scheduled.json.skipped.some((s) => Number(s.bill_id) === Number(oldest.bill_id) && s.reason === 'notice_window_passed'),
      JSON.stringify(scheduled.json && { seen: scheduled.json.mandates_seen, scheduled: scheduled.json.scheduled, skipped: scheduled.json.skipped.map((s) => `${s.bill_id}:${s.reason}`) }));

    const batch = await call('GET', '/internal/rent/collections/batch?today=2026-11-05');
    const line = batch.json && batch.json.ready.find((r) => Number(r.bill_id) === Number(december.bill_id));
    check('the batch file is cents, contract reference, and a submit date the bank will accept',
      batch.status === 200 && !!line && Number(line.amount_cents) === 580000
        && /^ACFM\d+$/.test(line.contract_ref) && line.submit_by === '2026-11-26' && line.action_date === '2026-12-01'
        && batch.json.action_date_from === '2026-11-10' && batch.json.provider === 'stub',
      line ? `${line.contract_ref} ${line.amount_cents} on ${line.action_date}, in by ${line.submit_by}` : JSON.stringify(batch.json));
    check('and the file carries the R 5 800 the guest consented to, not the R 6 100 on the bill',
      !!line && Number(line.amount_cents) === 580000 && Money.centsOf(december.total_zar) === 610000,
      line ? `debit ${line.amount_cents} against a bill of ${Money.centsOf(december.total_zar)}` : 'no line');

    const extras = await call('GET', `/internal/bills/${december.bill_id}`);
    check('the December bill shows the debit that is coming and the extras it does not cover',
      extras.status === 200 && extras.json.scheduled && Number(extras.json.scheduled.amount_zar) === 5800
        && /checkout/i.test(extras.json.scheduled.note || '') && extras.json.mandate.status === 'active',
      extras.json && extras.json.scheduled ? `${extras.json.scheduled.amount_zar} scheduled · ${extras.json.scheduled.note}` : JSON.stringify(extras.json && Object.keys(extras.json)));

    // The guest pays December at checkout instead: the scheduled debit must be called back.
    const decPay = await call('POST', `/internal/bills/${december.bill_id}/pay`, { body: { user_id: residentId } });
    if (decPay.json && decPay.json.charge) chargeIds.push(Number(decPay.json.charge.id));
    const decRow = await db.one('SELECT * FROM payments.charge WHERE id = $1', [Number(decPay.json.charge.id)]);
    const decEvent = engine.gateway.chargeEvent({ charge: decRow });
    eventIds.push(String(decEvent.data.id));
    const decWeb = await call('POST', '/api/webhooks/stub', { body: decEvent });
    const cancelled = decWeb.json && Array.isArray(decWeb.json.changes)
      ? decWeb.json.changes.find((c) => c.table === 'mandate_collection') : null;
    check('paying it at checkout cancels the debit that was already scheduled, and the delivery says so',
      decWeb.status === 200 && !!cancelled && cancelled.to === 'cancelled',
      JSON.stringify(decWeb.json && decWeb.json.changes));

    const afterCancel = await call('GET', '/internal/rent/collections/awaiting');
    const ours = ((afterCancel.json && afterCancel.json.collections) || []).filter((c) => Number(c.lease_id) === Number(leaseId));
    check('nothing is left waiting on a bank answer',
      afterCancel.status === 200 && ours.length === 0,
      JSON.stringify(afterCancel.json && { total: afterCancel.json.collections.length, ours: ours.map((c) => `${c.id}:${c.status}`) }));

    // ------------------------------------------------- 6b. the machine door ending a consent
    // `/api/mine/*` is a browser speaking for itself; `/internal/*` is a peer reporting what happened to a
    // consent — the bank stopped it, the provider revoked it, it expired. Those have to name the reason, and
    // nothing else about them differs from the guest's own cancel: the same service call, the same queued
    // debits recalled, the same stay handed back to self-service checkout. The door is mounted whether or not
    // a provider is configured, so this lease's consent can still be ended after the rail is switched off —
    // which is exactly the situation a deployment lands in when a provider contract ends.
    const mandateId = Number(mandate.json.mandate.id);
    const noReason = await call('POST', `/internal/mandates/${mandateId}/cancel`, { body: {} });
    check('a machine cancel that does not say how the consent ended is refused before the service runs',
      noReason.status === 422 && noReason.json && noReason.json.error.details
        && /Expected one of/.test(noReason.json.error.details.reason || ''),
      `${noReason.status} ${noReason.json && noReason.json.error ? String(noReason.json.error.details.reason).slice(0, 70) : noReason.text.slice(0, 70)}`);

    const wrongReason = await call('POST', `/internal/mandates/${mandateId}/cancel`, { body: { reason: 'at_the_bank_i_think' } });
    check('a reason that is not one of the five is the same 422, with the list in the answer',
      wrongReason.status === 422 && wrongReason.json && wrongReason.json.error.code === 'validation_failed',
      `${wrongReason.status} ${wrongReason.json && wrongReason.json.error ? wrongReason.json.error.code : ''}`);

    const stillActive = await db.one('SELECT status FROM payments.mandate WHERE id = $1', [mandateId]);
    check('and neither of them changed the consent', stillActive && stillActive.status === 'active',
      String(stillActive && stillActive.status));

    const revoked = await call('POST', `/internal/mandates/${mandateId}/cancel`, { body: { reason: 'revoked' } });
    check('a provider\'s revocation ends it, and the stay drops off the rail in the same answer',
      revoked.status === 200 && revoked.json && revoked.json.mandate.status === 'cancelled'
        && revoked.json.mandate.cancel_reason === 'revoked' && revoked.json.already === false
        && revoked.json.from === 'active' && revoked.json.collect === 'manual'
        && Number(revoked.json.cancelled_collection_ids.length) === 0
        && /revoked/.test(revoked.json.message || ''),
      `${revoked.status} ${revoked.json ? `${revoked.json.mandate.status}/${revoked.json.mandate.cancel_reason} from ${revoked.json.from} → collect ${revoked.json.collect}` : revoked.text.slice(0, 90)}`);

    const revokedLease = await db.one('SELECT collect FROM payments.lease WHERE id = $1', [leaseId]);
    const revokedEvent = await db.one(
      `SELECT payload FROM payments.events
        WHERE type = 'mandate.cancelled' AND (payload->>'mandate_id')::bigint = $1 ORDER BY id DESC LIMIT 1`,
      [mandateId]);
    check('the database carries the same ending: manual collection, and an event that names the reason',
      revokedLease && revokedLease.collect === 'manual' && !!revokedEvent
        && String(revokedEvent.payload.reason) === 'revoked'
        && String(revokedEvent.payload.from) === 'active'
        && String(revokedEvent.payload.collect_after) === 'manual',
      JSON.stringify({ collect: revokedLease && revokedLease.collect, event: revokedEvent && revokedEvent.payload }));

    const revokedAgain = await call('POST', `/internal/mandates/${mandateId}/cancel`, { body: { reason: 'revoked' } });
    const cancelEvents = await db.value(
      `SELECT count(*)::int FROM payments.events WHERE type = 'mandate.cancelled'
        AND (payload->>'mandate_id')::bigint = $1`, [mandateId]);
    check('a redelivery of the same revocation reports the end instead of ending it twice',
      revokedAgain.status === 200 && revokedAgain.json && revokedAgain.json.already === true
        && revokedAgain.json.mandate.status === 'cancelled' && Number(cancelEvents) === 1,
      `${revokedAgain.status} ${revokedAgain.json ? `already=${revokedAgain.json.already}` : ''} · events ${cancelEvents}`);

    const noMandate = await call('POST', '/internal/mandates/99999999/cancel', { body: { reason: 'at_bank' } });
    check('a mandate that does not exist is a 404 on this door too',
      noMandate.status === 404, `${noMandate.status} ${noMandate.json && noMandate.json.error ? noMandate.json.error.code : ''}`);

    // ------------------------------------------------------- 7. the rail that is NOT configured
    const offConfig = new Config();
    offConfig.port = Number(RAIL_OFF_PORT);
    offConfig.mandateMode = '';
    const off = new PaymentsEngine({ config: offConfig, logger, identity });
    await off.start();
    const offBase = `http://127.0.0.1:${RAIL_OFF_PORT}`;
    try {
      check('with no provider named, the service comes up with the debit-order rail off',
        off.mandateGateway === null && offConfig.resolveMandateProvider() === 'none'
          && off.services.rent.mandateGateway === null,
        offConfig.resolveMandateProvider());

      const offCollect = await fetch(`${offBase}/internal/leases/${leaseId}/collect`, {
        method: 'POST',
        headers: { 'x-internal-token': off.config.internalSecret, 'content-type': 'application/json' },
        body: JSON.stringify({ collect: 'mandate' }),
      }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
      check('and that lease cannot be switched to direct debit: the answer names the custody reason',
        offCollect.status === 409 && offCollect.json && offCollect.json.error.code === 'mandate_rail_not_available'
          && /SARB|PASP|holding/.test(offCollect.json.error.message),
        `${offCollect.status} ${offCollect.json && offCollect.json.error ? offCollect.json.error.message : ''}`);

      const offGrant = await fetch(`${offBase}/internal/mandates/${leaseId}/grant`, {
        method: 'POST',
        headers: { 'x-internal-token': off.config.internalSecret, 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      check('the simulated grant door does not exist in that process at all',
        offGrant.status === 404, String(offGrant.status));
      await offGrant.text();

      const offPass = await fetch(`${offBase}/internal/rent/collections`, {
        method: 'POST',
        headers: { 'x-internal-token': off.config.internalSecret, 'content-type': 'application/json' },
        body: JSON.stringify({ today: '2026-11-05' }),
      }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) }));
      check('and the collection pass says why it scheduled nothing instead of quietly scheduling nothing',
        offPass.status === 200 && offPass.json.disabled === 'mandate_rail_not_available',
        JSON.stringify(offPass.json));
    } finally {
      await off.stop();
    }

    // ------------------------------------------------------------ 8. the trail
    const trail = await db.all(
      `SELECT table_name, from_state, to_state, by_actor FROM payments.money_history
        WHERE (table_name = 'lease' AND row_id = $1)
           OR (table_name = 'mandate' AND row_id IN (SELECT id FROM payments.mandate WHERE lease_id = $1))
           OR (table_name = 'bill' AND row_id IN (SELECT id FROM payments.bill WHERE lease_id = $1))
        ORDER BY id`,
      [leaseId],
    );
    // The actors here are the three kinds that are ever allowed to move money state: whoever called on our
    // behalf (`service:<id>` from X-Acting-User), the nightly passes (`rent-pass`, `collection-pass`), and
    // the gateway (`...+stub`). Nothing in this run came from a browser, and the trail is what proves it.
    check('every state change left a trace, and the traces say who asked',
      trail.length >= 6 && trail.every((t) => /^(service:|user:|webhook|rent-pass|collection-pass|provider)/.test(t.by_actor))
        && trail.some((t) => /^service:\d+$/.test(t.by_actor)) && trail.some((t) => t.table_name === 'mandate'),
      trail.map((t) => `${t.table_name} ${t.from_state}→${t.to_state} by ${t.by_actor}`).join(' · '));
  } finally {
    // ------------------------------------------------------------------ cleanup
    if (leaseId) {
      const billIds = (await db.all('SELECT id FROM payments.bill WHERE lease_id = $1', [leaseId])).map((r) => Number(r.id));
      await db.exec('DELETE FROM payments.payment_allocation WHERE bill_item_id IN (SELECT id FROM payments.bill_item WHERE bill_id = ANY($1::bigint[]))', [billIds]);
      await db.exec('DELETE FROM payments.mandate_collection WHERE lease_id = $1', [leaseId]);
      await db.exec(
        `DELETE FROM payments.money_history
          WHERE (table_name = 'bill' AND row_id = ANY($1::bigint[]))
             OR (table_name = 'lease' AND row_id = $2)
             OR (table_name = 'mandate' AND row_id IN (SELECT id FROM payments.mandate WHERE lease_id = $2))`,
        [billIds, leaseId],
      );
      await db.exec('DELETE FROM payments.mandate WHERE lease_id = $1', [leaseId]);
      await db.exec('DELETE FROM payments.bill_item WHERE bill_id = ANY($1::bigint[])', [billIds]);
      await db.exec('DELETE FROM payments.events WHERE payload ? \'lease_id\' AND (payload->>\'lease_id\')::bigint = $1', [leaseId]);
      await db.exec('DELETE FROM payments.bill WHERE lease_id = $1', [leaseId]);
      await db.exec('DELETE FROM payments.lease_line WHERE lease_id = $1', [leaseId]);
      await db.exec('DELETE FROM payments.lease WHERE id = $1', [leaseId]);
      if (chargeIds.length) {
        // The deliveries are the gateway's evidence for those charges; they belong to this run and go with it.
        await db.exec(`DELETE FROM payments.gateway_event WHERE (payload->'data'->>'id')::text = ANY($1::text[])`, [eventIds]);
        await db.exec('DELETE FROM payments.money_history WHERE table_name = \'charge\' AND row_id = ANY($1::bigint[])', [chargeIds]);
        await db.exec(`DELETE FROM payments.events
                        WHERE (payload ? 'charge_id' AND (payload->>'charge_id')::bigint = ANY($1::bigint[]))
                           OR (payload ? 'id' AND (payload->>'id')::bigint = ANY($1::bigint[]))`, [chargeIds]);
        await db.exec('DELETE FROM payments.charge WHERE id = ANY($1::bigint[])', [chargeIds]);
      }
      const left = await db.value('SELECT COUNT(*)::int AS n FROM payments.lease WHERE listing_id = $1', [LISTING]);
      check('the run cleaned up after itself', left === 0, `${left} leases left`);
      const leftCharges = await db.value('SELECT COUNT(*)::int AS n FROM payments.charge WHERE id = ANY($1::bigint[])', [chargeIds]);
      check('and every charge it raised', leftCharges === 0, `${leftCharges} charges left`);
    }
    await engine.stop();
    await db.close();
  }

  process.stdout.write(`\n${steps.length - failures}/${steps.length} checks passed\n`);
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  process.stderr.write(`\n[check-rent-routes] FATAL ${error.stack || error.message}\n`);
  process.exit(1);
});
