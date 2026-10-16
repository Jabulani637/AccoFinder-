'use strict';
/**
 * check-notices.js — proves what the rent rail SAYS, against the dev Postgres.
 *
 * `check-rent-pass.js` proves the arithmetic: a bill is the right total, a payment lands on the right
 * lines, a debit order is scheduled on the right day. It says nothing about the sentence a guest receives,
 * and the notices are the half of this feature the user actually sees. So this run drives the real
 * repositories, the real `ChargeService`, the real `WebhookService` and the real `RentService` against a
 * database, with the gateway stubbed and the notification engine stood in for, and asks four questions of
 * every money fact the rail produces:
 *
 *   1. was it said ONCE — not twice for a redelivered grant, not at all for a bill that was already there?
 *   2. was it said to the RIGHT person — the obligation to the guest who owes it, the money to the host
 *      who is owed it, the receipt to whoever paid?
 *   3. is the kind one `notify` can actually name, and flagged `transactional` so a lapsed host still gets
 *      their own money facts past the entitlement gate (§52)?
 *   4. do the numbers in it agree with the rows in the table — because a notice that quotes a figure the
 *      bill does not hold is a dispute waiting to happen?
 *
 * The engine is stood in for by a recorder, and `Templates.js` is read as TEXT rather than required: a
 * payments script must not load another service's module graph (the same rule as
 * `test/money-notice-kinds.test.js`). What this proves over that unit test is the ORDERING — that a bill
 * announced inside a transaction only reaches the recorder after that transaction committed, and that the
 * host's settlement notice comes out of the WEBHOOK's rail rather than the rent rail's own, because
 * `settleCharge` runs inside the delivery's transaction and must not speak before it lands.
 *
 * The last section is the one that matters most operationally: a notification engine that refuses, or dies
 * mid-send, must not stop a bill being issued or a payment being settled. Money is the thing we cannot
 * redo; the email can be re-sent by hand.
 *
 * It is NOT rolled back, so every row hangs off one sentinel listing (999005) and it deletes what it made
 * at the end, in FK order, and fails if any of it survives. Run it with `node scripts/check-notices.js`.
 *
 * Every `today` is pinned: the pass's behaviour depends on where today sits relative to a billing day, and
 * a check that only passes in three weeks is not a check. Amounts are compared through `Money.format`
 * rather than typed, because the formatter groups with a no-break space (U+00A0) — a literal "R 5 400.00"
 * in an assertion would compare unequal to the same figure on screen.
 */
const fs = require('node:fs');
const path = require('node:path');

const { Config } = require('../src/core/Config');
const { Logger } = require('../src/core/Logger');
const { Db } = require('../src/core/Db');
const { Money } = require('../src/core/Money');
const { Validators } = require('../src/core/Validators');

const { StubGateway } = require('../src/gateways/StubGateway');
const { ChargeRepo } = require('../src/repositories/ChargeRepo');
const { PayerRepo } = require('../src/repositories/PayerRepo');
const { LedgerRepo } = require('../src/repositories/LedgerRepo');
const { LeaseRepo } = require('../src/repositories/LeaseRepo');
const { BillRepo } = require('../src/repositories/BillRepo');
const { AllocationRepo } = require('../src/repositories/AllocationRepo');
const { MandateRepo } = require('../src/repositories/MandateRepo');
const { CollectionRepo } = require('../src/repositories/CollectionRepo');
const { ChargeService } = require('../src/services/ChargeService');
const { AllocationService } = require('../src/services/AllocationService');
const { RentService } = require('../src/services/RentService');
const { WebhookService } = require('../src/services/WebhookService');

const LISTING = 999005;
const START = '2026-10-05';
const RENT_CENTS = 620000;
const PART_CENTS = 200000;
const ACTOR = 'check-notices';

/** The en dash the period labels use (`5–31 October 2026`), typed as a code point so a stray hyphen fails. */
const DASH = String.fromCharCode(0x2013);
/** The thousands separator `Money.format` groups with — a no-break space, not a plain one. */
const NBSP = String.fromCharCode(0xa0);

const steps = [];
let failures = 0;

function check(label, ok, detail = '') {
  steps.push({ label, ok: !!ok, detail });
  if (!ok) failures += 1;
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `  — ${detail}` : ''}\n`);
}

/**
 * Notices are announced off the caller's path (`Promise.resolve().then(…)`) so a slow engine can never
 * hold a lease's row locks open, which means the recorder has not been written to by the time the call
 * returns. A few macrotask turns drain the chain — the announce awaits each send in order, so this also
 * proves the ORDER the notices go out in.
 */
async function flush() {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => { setImmediate(resolve); });
}

/** Delivery reports list one entry per hop (§5 walks pending → auth → paid), so "did it pay" is a scan. */
function hasHop(delivery, table, to) {
  return (delivery.changes || []).some((c) => c.table === table && c.to === to);
}

// --------------------------------------------------------------------------- notify as text
//
// The same read-the-other-service-don't-import-it rule the unit tests use. `static CATALOG = {` is where
// the kinds live; entries open with a quoted key and a brace, so the icon block's `'kind': 'i-wallet'`
// lines cannot be mistaken for one.
const TEMPLATES_FILE = path.join(__dirname, '..', '..', 'notify', 'src', 'models', 'Templates.js');
const CATALOG_SOURCE = (() => {
  const source = fs.readFileSync(TEMPLATES_FILE, 'utf8');
  const start = source.indexOf('static CATALOG = {');
  if (start < 0) throw new Error(`${TEMPLATES_FILE} no longer declares static CATALOG = {`);
  return source.slice(start);
})();

/** The body of one catalog entry — everything from after its key line to the next entry's key line. */
function catalogEntry(kind) {
  const lines = CATALOG_SOURCE.split('\n');
  const needle = String(kind).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const from = lines.findIndex((line) => new RegExp(`^\\s+'?${needle}'?\\s*:\\s*\\{`).test(line));
  if (from < 0) return null;
  const after = lines.slice(from + 1).findIndex((line) => /^\s+'?[a-z][a-z0-9_.]*'?\s*:\s*\{/.test(line));
  return lines.slice(from + 1, after < 0 ? undefined : from + 1 + after).join('\n');
}

/**
 * The engine stand-in: it records what it was asked to send and says yes. `refuse` and `boom` variants
 * answer the outage questions at the end of the run — a `{ok:false}` is what `NotifyClient` returns when
 * notify is down, and a throw is what happens when the socket dies mid-request.
 */
function notifyRecorder(mode = 'ok', problem = 'ECONNREFUSED') {
  const asks = [];
  return {
    asks,
    kinds: () => asks.map((a) => a.kind).join(','),
    /** Everything recorded from index `from` on — so a section can count only its own notices. */
    since: (from) => asks.slice(from),
    async paymentNotice(notice) {
      if (mode === 'boom') throw new Error('socket hang up');
      asks.push(notice);
      if (mode === 'refuse') return { ok: false, problem };
      return { ok: true, notification_id: asks.length };
    },
  };
}

/**
 * A logger that keeps what it was told instead of printing it. The outage cases below are only half
 * proved by "the money still moved"; the other half is that the refusal LEFT A TRACE, because a guest who
 * never got their bill email has to be findable in the log even though their bill is perfectly fine.
 */
function recordingLogger() {
  const lines = [];
  return {
    lines,
    info(message) { lines.push(String(message)); },
    warn(message) { lines.push(String(message)); },
    error(message) { lines.push(String(message)); },
    child() { return this; },
  };
}

/** The provider stand-in: a DebiCheck consent request that answers with a reference of its own. */
function stubMandateProvider() {
  const calls = [];
  return {
    name: 'stub-debicheck',
    calls,
    async createMandate({ mandate, lease, amountCents, returnUrl }) {
      calls.push({ mandate_id: Number(mandate.id), lease_id: Number(lease.id), amount_cents: amountCents });
      return {
        consent_ref: `consent_${mandate.id}`,
        mandate_ref: `MDSTUB${mandate.id}`,
        authentication_url: `https://bank.example/consent/${mandate.id}?returnUrl=${encodeURIComponent(returnUrl || '')}`,
        status: 'authenticating',
      };
    },
  };
}

async function main() {
  const config = new Config();
  const logger = new Logger('check-notices', 'error');
  const db = new Db(config, logger);

  if (!config.stubGatewayActive()) {
    process.stderr.write(
      `\n[check-notices] refused: the gateway resolves to "${config.resolveGateway()}", not the stub.\n`
      + 'This script feeds a stub webhook delivery to a real database, so against a live gateway it would\n'
      + 'be settling real charges and emailing real guests about them.\n',
    );
    process.exit(2);
  }

  const leases = new LeaseRepo(db);
  const bills = new BillRepo(db);
  const allocations = new AllocationRepo(db);
  const mandates = new MandateRepo(db);
  const collections = new CollectionRepo(db);
  const charges = new ChargeRepo(db);
  const ledger = new LedgerRepo(db);
  const payers = new PayerRepo(db);
  const gateway = new StubGateway({ config, logger });

  // Same shape as `check-rent-pass.js`: the payer's address is read from `account.users` in this database
  // instead of over HTTP, so the run proves the notice path and not whether PHP is listening on 8000.
  const identity = {
    async user(id) {
      return db.one('SELECT id, full_name, email FROM account.users WHERE id = $1', [Number(id)]);
    },
    displayName(card, id) {
      return String((card && card.full_name) || `User ${id}`);
    },
    emailFor(card, id) {
      return String((card && card.email) || '') || `user${id}@accofinder.invalid`;
    },
  };

  const chargeSvc = new ChargeService({ db, config, logger, gateway, charges, ledger, payers, identity, plans: null });
  const allocator = new AllocationService({ db, bills, allocations, ledger, logger });
  const provider = stubMandateProvider();

  const railSpy = notifyRecorder();
  const webhookSpy = notifyRecorder();
  const base = { db, config, logger, leases, bills, mandates, collections, allocations, allocator, chargeSvc, ledger };

  // The rail that does the announcing, and the one wired into the webhook, which does not. That second
  // instance is not a shortcut: in production both are the same object, and `settleCharge` still only
  // BUILDS the host's notice and hands it back, because the delivery's transaction has not committed yet.
  // With `notify: null` on the webhook's rail, any `bill.paid` that shows up on the rail side would be a
  // notice sent from inside an uncommitted transaction — the exact bug §54 exists to avoid.
  const rail = new RentService({ ...base, notify: railSpy, mandateGateway: provider });
  const webhookRent = new RentService({ ...base, notify: null });
  const webhook = new WebhookService({
    db, config, logger, gateway, charges, payouts: null, subscriptions: null, ledger,
    subscriptionsSvc: null, payoutSvc: null, notify: webhookSpy, rent: webhookRent,
  });

  const users = await db.all('SELECT id FROM account.users ORDER BY id LIMIT 2');
  if (users.length < 2) throw new Error('this database needs at least two account.users rows (guest and host)');
  const resident = { id: Number(users[0].id), role: 'resident' };
  const host = { id: Number(users[1].id), role: 'host' };

  const madeCharges = [];
  const eventIds = [];
  let leaseId = null;
  const eventIdOf = (body) => gateway.normalizeEvent(body).event_id;

  /** One stub delivery, exactly as `/api/webhooks/stub` hands it over. */
  async function deliver(chargeRow, outcome = 'success') {
    const body = gateway.chargeEvent({ charge: chargeRow, outcome });
    eventIds.push(eventIdOf(body));
    return webhook.ingest({ body, internalTokenMatches: true, actor: ACTOR });
  }

  try {
    // --------------------------------------------------- 1. a bill is announced when it is issued
    const values = Validators.lease({
      listing_id: LISTING, resident_user_id: resident.id, host_user_id: host.id,
      base_rent_zar: Money.decimal(RENT_CENTS), period: 'month', billing_day: 1, start_date: START, collect: 'manual',
    });
    check('the lease shape validates clean', Object.keys(values.errors).length === 0, JSON.stringify(values.errors));

    const opened = await rail.openLease(values.values, { actor: ACTOR });
    leaseId = Number(opened.lease.id);
    const octBill = Number(opened.bill && opened.bill.bill_id);
    await flush();

    check('opening a stay raised one bill and said it once', !!octBill && railSpy.asks.length === 1,
      `bill #${octBill}, ${railSpy.kinds()}`);
    const billNotice = railSpy.asks[0];
    check('…to the guest who owes it, metered against the host who owns the flat',
      billNotice.recipientUserId === resident.id && billNotice.ownerUserId === host.id,
      `to ${billNotice.recipientUserId} (owner ${billNotice.ownerUserId})`);
    check('…as a kind notify can name, not a slug it would drop into `generic`',
      !!catalogEntry(billNotice.kind) && billNotice.kind === 'bill.issued', billNotice.kind);

    const octStatement = await rail.statement(octBill, { viewer: resident });
    check('the amount the guest is told is the total the bill row actually holds',
      billNotice.vars.amount === Money.format(octStatement.total_cents)
        && octStatement.total_cents < RENT_CENTS,
      `${billNotice.vars.amount} of a ${Money.format(RENT_CENTS)} month`);
    check('the first period is named by the days it covers, not by the month it falls in',
      billNotice.vars.period === `5${DASH}31 October 2026`, billNotice.vars.period);
    check('…and its due date is the day the lease started', billNotice.vars.due_date === START, billNotice.vars.due_date);
    check('the money is grouped the way notify will print it', billNotice.vars.amount.includes(NBSP),
      JSON.stringify([...billNotice.vars.amount].map((c) => c.codePointAt(0))));
    check('the notice sends facts, not a sentence of its own',
      billNotice.title === undefined && billNotice.body === undefined, JSON.stringify(Object.keys(billNotice)));

    // ------------------------------------------------- 2. the next period, and a pass that adds nothing
    const november = await rail.issueBills({ today: '2026-11-01', leaseId });
    await flush();
    const novNotice = railSpy.since(1)[0];
    check('a new period gets its own notice', november.bills_issued === 1 && railSpy.asks.length === 2,
      JSON.stringify(november.bills));
    check('…which can call a whole calendar month by its name', novNotice && novNotice.vars.period === 'November 2026',
      novNotice ? novNotice.vars.period : 'nothing announced');

    const repeated = await rail.issueBills({ today: '2026-11-01', leaseId });
    await flush();
    check('a pass that raises no bill tells nobody anything',
      repeated.bills_issued === 0 && repeated.bills_already_there === 2 && railSpy.asks.length === 2,
      `${repeated.bills_issued} issued, ${railSpy.asks.length} notices`);

    // --------------------------------- 3. a part payment: the guest's receipt and the host's news
    const beforeOct = railSpy.asks.length;
    const webBeforePart = webhookSpy.asks.length;
    const part = await rail.payBill(resident, octBill, { amountCents: PART_CENTS });
    madeCharges.push(Number(part.row.id));
    await flush();
    check('raising a payment announces nothing — no money has arrived',
      railSpy.asks.length === beforeOct && webhookSpy.asks.length === 0, railSpy.kinds());

    const partDelivery = await deliver(part.row);
    await flush();
    const partNotices = webhookSpy.since(webBeforePart);
    const octAfterPart = await rail.statement(octBill, { viewer: resident });
    const hostAfterPart = await rail.statement(octBill, { viewer: host });

    check('the delivery paid the charge', hasHop(partDelivery, 'charge', 'paid'), JSON.stringify(partDelivery.changes));
    check('…and two people hear about it, in the order the facts happened', partNotices.length === 2,
      partNotices.map((n) => `${n.kind}→${n.recipientUserId}`).join(' '));
    check('the first is the payer\'s own receipt',
      partNotices[0] && partNotices[0].kind === 'payment.received'
        && partNotices[0].recipientUserId === resident.id
        && partNotices[0].vars.amount === Money.format(PART_CENTS),
      partNotices[0] ? partNotices[0].vars.amount : 'none');
    check('…addressed at the receipt page that payments actually serves',
      partNotices[0] && partNotices[0].link === `/invoices/${Number(part.row.id)}`, partNotices[0] && partNotices[0].link);
    check('the second is the host\'s, and it is the amount that LANDS on the bill, not the amount charged',
      partNotices[1] && partNotices[1].kind === 'bill.partial'
        && partNotices[1].recipientUserId === host.id
        && partNotices[1].vars.amount === Money.format(PART_CENTS),
      partNotices[1] ? `${partNotices[1].kind} ${partNotices[1].vars.amount}` : 'none');
    check('…with the balance the host\'s own ledger reads',
      partNotices[1] && partNotices[1].vars.balance === Money.format(hostAfterPart.outstanding_cents)
        && hostAfterPart.outstanding_cents === octAfterPart.outstanding_cents,
      partNotices[1] ? `${partNotices[1].vars.balance} of ${Money.format(hostAfterPart.outstanding_cents)}` : 'none');
    check('the rent rail said nothing during the delivery: the webhook speaks for the settled bill',
      railSpy.asks.length === beforeOct, railSpy.kinds());

    // --------------------------------------------- 4. a declined attempt says only what it refused
    const webBeforeFail = webhookSpy.asks.length;
    const declined = await rail.payBill(resident, Number(november.bills[0].bill_id), { amountCents: 100000 });
    madeCharges.push(Number(declined.row.id));
    const failDelivery = await deliver(declined.row, 'failed');
    await flush();
    const failNotices = webhookSpy.since(webBeforeFail);
    check('a refused payment is reported to the guest, once, and to nobody else',
      hasHop(failDelivery, 'charge', 'failed') && failNotices.length === 1
        && failNotices[0].kind === 'payment.failed' && failNotices[0].recipientUserId === resident.id,
      failNotices.map((n) => n.kind).join(','));
    check('…and the reason is the gateway\'s own words, not a diagnosis we invented',
      /declined/i.test(failNotices[0].vars.reason || ''), failNotices[0].vars.reason);
    check('the host is not told about money that did not arrive',
      (await rail.statement(Number(november.bills[0].bill_id), { viewer: host })).status === 'open',
      'the November bill is still open');

    // ---------------------------------------------- 5. the bill closes, and the notice changes tense
    const webBeforePaid = webhookSpy.asks.length;
    const balance = await rail.payBill(resident, octBill);
    madeCharges.push(Number(balance.row.id));
    check('the charge asks for exactly what the bill still owed',
      Money.centsOf(balance.row.amount_zar) === octAfterPart.outstanding_cents,
      `${balance.row.amount_zar} against ${Money.format(octAfterPart.outstanding_cents)}`);

    const paidDelivery = await deliver(balance.row);
    await flush();
    const paidNotices = webhookSpy.since(webBeforePaid);
    const octClosed = await rail.statement(octBill, { viewer: host });
    check('the settled bill is announced as money in, to the host',
      paidDelivery.processed === true && paidNotices.length === 2
        && paidNotices[1].kind === 'bill.paid' && paidNotices[1].recipientUserId === host.id,
      paidNotices.map((n) => n.kind).join(','));
    check('…and says nothing is owing, in the same words the ledger page will use',
      paidNotices[1].vars.balance === '' && octClosed.status === 'paid' && octClosed.outstanding_cents === 0,
      `balance "${paidNotices[1].vars.balance}" / ${Money.format(octClosed.paid_cents)} received`);

    // ------------------------------------------------- 6. a redelivery is a duplicate, not an audience
    const webBeforeReplay = webhookSpy.asks.length;
    const replay = await webhook.ingest({
      body: gateway.chargeEvent({ charge: balance.row, outcome: 'success' }),
      internalTokenMatches: true, actor: ACTOR,
    });
    await flush();
    check('a second delivery of the same payment announces nothing',
      replay.duplicate === true && webhookSpy.asks.length === webBeforeReplay,
      `${webhookSpy.since(webBeforeReplay).map((n) => n.kind).join(',') || 'silent'}`);

    // ------------------------------------------ 7. the consent: asked, granted, ended
    await rail.setCollect(leaseId, 'mandate');
    const railBeforeMandate = railSpy.asks.length;
    const asked = await rail.requestMandate(resident, leaseId, {
      bank: 'capitec', account_last4: '4471', account_holder_name: 'Stub Payer',
    });
    await flush();
    check('asking a guest to approve a debit order confirms nothing yet',
      asked.mandate.status === 'authenticating' && railSpy.asks.length === railBeforeMandate,
      railSpy.kinds());

    const mandateId = Number(asked.mandate.id);
    const grant = await rail.grantMandate({
      mandateId, provider: 'stub-debicheck', consentRef: `consent_${mandateId}`, mandateRef: `MDSTUB${mandateId}`,
    });
    await flush();
    const grantNotice = railSpy.since(railBeforeMandate)[0];
    check('the bank\'s grant is the guest\'s receipt for a consent',
      grant.mandate.status === 'active' && railSpy.asks.length === railBeforeMandate + 1
        && grantNotice.kind === 'mandate.granted' && grantNotice.recipientUserId === resident.id,
      railSpy.since(railBeforeMandate).map((n) => n.kind).join(','));
    check('…which names the day the rent comes out and the reference they can quote',
      grantNotice.vars.day === '1' && grantNotice.vars.reference === `MDSTUB${mandateId}`,
      JSON.stringify(grantNotice.vars));
    check('…for the RENT it was authorised at, not the bills that have since grown',
      grantNotice.vars.amount === Money.format(RENT_CENTS), grantNotice.vars.amount);

    const redelivered = await rail.grantMandate({
      mandateId, provider: 'stub-debicheck', consentRef: `consent_${mandateId}`, mandateRef: `MDSTUB${mandateId}`,
    });
    await flush();
    check('a provider that repeats its grant does not send a second email',
      redelivered.duplicate === 'already_granted' && railSpy.asks.length === railBeforeMandate + 1,
      railSpy.kinds());

    const cancel = await rail.cancelMandate({ mandateId, reason: 'by_guest', user: resident, actor: ACTOR });
    await flush();
    const cancelNotice = railSpy.since(railBeforeMandate + 1)[0];
    check('the end of a consent is told to the guest in their own words',
      cancel.already === false && cancelNotice && cancelNotice.kind === 'mandate.cancelled'
        && cancelNotice.recipientUserId === resident.id && cancelNotice.vars.by === 'you cancelled it here',
      cancelNotice ? `${cancelNotice.kind}: ${cancelNotice.vars.by}` : 'nothing announced');
    const cancelledRow = await mandates.find({ mandateId });
    check('…and the row says who stopped it, which is what a dispute six months from now runs on',
      cancelledRow && cancelledRow.cancel_reason === 'by_guest', cancelledRow && cancelledRow.cancel_reason);
    check('…while the stay itself is back to paying by hand',
      cancel.collect === 'manual' && cancel.mandate.status === 'cancelled', `${cancel.collect} / ${cancel.mandate.status}`);

    const secondPress = await rail.cancelMandate({ mandateId, reason: 'by_guest', user: resident, actor: ACTOR });
    await flush();
    check('pressing cancel again is a quiet answer, not a second email',
      secondPress.already === true && railSpy.asks.length === railBeforeMandate + 2, railSpy.kinds());

    // ------------------------------------------- 8. what the notices never contain
    const everything = [...railSpy.asks, ...webhookSpy.asks];
    const serialised = everything.map((n) => JSON.stringify(n)).join('\n');
    check('no notice carries copy, a listing, a name, an address or bank data',
      everything.every((n) => n.title === undefined && n.body === undefined && n.listing_title === undefined)
        && !/listing_title|account_number|holder_name/i.test(serialised)
        && !serialised.includes('Stub Payer')
        && !serialised.includes('4471')
        && !/@/.test(serialised),
      `${everything.length} notices scanned`);
    check('every one of them links to a page payments actually serves',
      everything.every((n) => n.link === '/' || /^\/invoices\/\d+$/.test(String(n.link))),
      [...new Set(everything.map((n) => n.link))].join(' '));
    check('every one of them asks for the facts to be rendered, so a var is never left an object',
      everything.every((n) => Object.values(n.vars || {}).every((v) => typeof v === 'string' || typeof v === 'number')),
      '');

    const kinds = [...new Set(everything.map((n) => n.kind))];
    for (const kind of kinds) {
      const entry = catalogEntry(kind);
      check(`${kind} is a catalogued money kind and bypasses the landlord-plan gate`,
        !!entry && /transactional:\s*true/.test(entry),
        entry ? `${entry.split('\n').filter((l) => l.includes('premium') || l.includes('transactional')).join(' ').trim()}` : 'not in notify\'s catalog');
    }

    // ------------------------------------ 9. a dead notification engine cannot stop the money
    const darkLog = recordingLogger();
    const darkRail = new RentService({ ...base, logger: darkLog, notify: notifyRecorder('refuse') });
    const december = await darkRail.issueBills({ today: '2026-12-01', leaseId });
    await flush();
    check('a bill whose notice cannot be sent is still a bill',
      december.bills_issued === 1 && december.errors.length === 0
        && !!(await bills.findByPeriod({ leaseId, periodFrom: '2026-12-01' })),
      JSON.stringify({ issued: december.bills_issued, errors: december.errors }));
    check('…and the refusal is logged against the kind and the guest, so it is findable afterwards',
      darkLog.lines.some((line) => /bill\.issued/.test(line) && /user \d+/.test(line) && /ECONNREFUSED/.test(line)),
      darkLog.lines.join(' | ') || 'nothing logged');

    const boomLog = recordingLogger();
    const boomRail = new RentService({ ...base, logger: boomLog, notify: notifyRecorder('boom') });
    const january = await boomRail.issueBills({ today: '2027-01-01', leaseId });
    await flush();
    check('an engine that dies mid-send cannot fail the pass',
      january.bills_issued === 1 && january.errors.length === 0
        && !!(await bills.findByPeriod({ leaseId, periodFrom: '2027-01-01' })),
      JSON.stringify(january.bills));
    check('…and the throw is caught where it happens, not thrown back at the caller',
      boomLog.lines.some((line) => /socket hang up/.test(line)), boomLog.lines.join(' | ') || 'nothing logged');

    const boomHookLog = recordingLogger();
    const boomWebhook = new WebhookService({
      db, config, logger: boomHookLog, gateway, charges, payouts: null, subscriptions: null, ledger,
      subscriptionsSvc: null, payoutSvc: null, notify: notifyRecorder('boom'), rent: webhookRent,
    });
    const february = await darkRail.issueBills({ today: '2027-02-01', leaseId });
    await flush();
    const febBill = Number(february.bills[0].bill_id);
    const febCharge = await rail.payBill(resident, febBill);
    madeCharges.push(Number(febCharge.row.id));
    const febEvent = gateway.chargeEvent({ charge: febCharge.row, outcome: 'success' });
    eventIds.push(eventIdOf(febEvent));
    const febDelivery = await boomWebhook.ingest({ body: febEvent, internalTokenMatches: true, actor: ACTOR });
    await flush();
    const febStatement = await rail.statement(febBill, { viewer: host });
    check('a webhook whose notify throws still settles the money it was told about',
      febDelivery.processed === true && hasHop(febDelivery, 'charge', 'paid')
        && febStatement.status === 'paid' && febStatement.outstanding_cents === 0,
      `${febStatement.status} / ${Money.format(febStatement.paid_cents)} received`);
    check('…and the notice it could not send is the only thing the delivery lost',
      boomHookLog.lines.some((line) => /notify after webhook failed/.test(line)),
      boomHookLog.lines.join(' | ') || 'nothing logged');

    // ------------------------------- 10. the rail is silent with no engine wired at all (§54's contract)
    const railBeforeMute = railSpy.asks.length;
    const mute = new RentService({ ...base });
    const muteRun = await mute.issueBills({ today: '2027-03-01', leaseId });
    await flush();
    check('a rail with no notification engine still bills, and says nothing',
      muteRun.bills_issued === 1 && railSpy.asks.length === railBeforeMute
        && !!(await bills.findByPeriod({ leaseId, periodFrom: '2027-03-01' })),
      `${JSON.stringify(muteRun.bills)} / ${railSpy.kinds()}`);
  } finally {
    // ------------------------------------------------------------------- cleanup
    if (leaseId) {
      const billIds = (await db.all('SELECT id FROM payments.bill WHERE lease_id = $1', [leaseId])).map((r) => Number(r.id));
      await db.exec('DELETE FROM payments.payment_allocation WHERE bill_item_id IN (SELECT id FROM payments.bill_item WHERE bill_id = ANY($1::bigint[]))', [billIds]);
      await db.exec('DELETE FROM payments.mandate_collection WHERE lease_id = $1', [leaseId]);
      // History before the rows it names: the mandate clause below is a subquery on `mandate`, and once
      // those rows are gone there is no way left to find which history entries belonged to them.
      await db.exec(`DELETE FROM payments.money_history
                      WHERE (table_name = 'bill' AND row_id = ANY($1::bigint[]))
                         OR (table_name = 'lease' AND row_id = $2)
                         OR (table_name = 'mandate' AND row_id IN (SELECT id FROM payments.mandate WHERE lease_id = $2))`,
        [billIds, leaseId]);
      await db.exec('DELETE FROM payments.mandate WHERE lease_id = $1', [leaseId]);
      await db.exec('DELETE FROM payments.bill_item WHERE bill_id = ANY($1::bigint[])', [billIds]);
      await db.exec('DELETE FROM payments.events WHERE payload ? \'lease_id\' AND (payload->>\'lease_id\')::bigint = $1', [leaseId]);
      await db.exec('DELETE FROM payments.bill WHERE lease_id = $1', [leaseId]);
      await db.exec('DELETE FROM payments.lease_line WHERE lease_id = $1', [leaseId]);
      await db.exec('DELETE FROM payments.lease WHERE id = $1', [leaseId]);
      if (madeCharges.length) {
        await db.exec('DELETE FROM payments.money_history WHERE table_name = \'charge\' AND row_id = ANY($1::bigint[])', [madeCharges]);
        await db.exec(`DELETE FROM payments.events
                        WHERE (payload ? 'charge_id' AND (payload->>'charge_id')::bigint = ANY($1::bigint[]))
                           OR (payload ? 'id' AND (payload->>'id')::bigint = ANY($1::bigint[]))`, [madeCharges]);
        await db.exec('DELETE FROM payments.charge WHERE id = ANY($1::bigint[])', [madeCharges]);
      }
      if (eventIds.length) await db.exec('DELETE FROM payments.gateway_event WHERE event_id = ANY($1::text[])', [eventIds]);

      const leftLease = await db.value('SELECT COUNT(*)::int AS n FROM payments.lease WHERE listing_id = $1', [LISTING]);
      const leftBills = await db.value('SELECT COUNT(*)::int AS n FROM payments.bill WHERE lease_id = $1', [leaseId]);
      const leftCharges = await db.value('SELECT COUNT(*)::int AS n FROM payments.charge WHERE id = ANY($1::bigint[])', [madeCharges.length ? madeCharges : [0]]);
      const leftHistory = await db.value(`SELECT COUNT(*)::int AS n FROM payments.money_history
        WHERE (table_name = 'charge' AND row_id = ANY($1::bigint[]))
           OR (table_name IN ('bill','lease','mandate') AND row_id = $2)`,
        [madeCharges.length ? madeCharges : [0], leaseId]);
      const leftEvents = await db.value('SELECT COUNT(*)::int AS n FROM payments.gateway_event WHERE event_id = ANY($1::text[])',
        [eventIds.length ? eventIds : ['__none__']]);
      const leftAllocations = await db.value(`SELECT COUNT(*)::int AS n FROM payments.payment_allocation
        WHERE charge_id = ANY($1::bigint[])`, [madeCharges.length ? madeCharges : [0]]);
      check('the run cleaned up after itself',
        leftLease === 0 && leftBills === 0 && leftCharges === 0 && leftHistory === 0 && leftEvents === 0 && leftAllocations === 0,
        `${leftLease} leases, ${leftBills} bills, ${leftCharges} charges, ${leftHistory} history, ${leftEvents} deliveries, ${leftAllocations} allocations left`);
    }
    await db.close();
  }

  process.stdout.write(`\n${steps.length - failures}/${steps.length} checks passed\n`);
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  process.stderr.write(`\n[check-notices] FATAL ${error.stack || error.message}\n`);
  process.exit(1);
});
