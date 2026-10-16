'use strict';
/**
 * check-collection-result.js — the bank's answer to a debit order, put onto real rows.
 *
 * `test/rent-collection-result.test.js` pins the decisions with fakes. This runs the same flow through the
 * tables: a lease, a bill with an extra on it, an authenticated mandate, three scheduled collections, and
 * then the answers arriving — a refusal, a re-schedule, a confirmed debit, a redelivery, a contradiction.
 *
 * Three questions can only be answered by a database, and they are the reason the successful debit had to
 * become a `charge` row rather than a note on the collection:
 *
 *   1. `payment_allocation.charge_id` is NOT NULL, so money that settles a line must be a charge. Does a
 *      confirmed debit produce one, walk it to `paid`, and get its allocations accepted?
 *   2. `money_history`'s CHECK cannot name a `mandate_collection` row at all. So is the outbox event plus
 *      `submitted_at`/`settled_at` genuinely the whole audit trail, and does the run leave no history row
 *      pretending to be one?
 *   3. The unique index on `mandate_collection` is PARTIAL — one LIVE attempt per bill. Does a failed debit
 *      actually free the bill to be scheduled again, which is what "a failure is retryable" means in SQL?
 *
 * It is NOT rolled back — a service that opens its own transactions cannot be tested inside someone else's —
 * so every row hangs off one sentinel listing (999009) and it deletes what it made at the end, in FK order,
 * with leftovers failing the run. Run it with `node scripts/check-collection-result.js`.
 *
 * `notify` is a recorder rather than the engine: what matters here is which facts the rail produced, to
 * whom, and with which figures — and that a notice built inside the money transaction comes back on the
 * result instead of being sent (§54). `Templates.js` is read as TEXT, never required: a payments script must
 * not load another service's module graph (the same rule as `test/money-notice-kinds.test.js`).
 *
 * Amounts are compared through `Money.format` because the formatter groups with a no-break space
 * (U+00A0) — a typed "R 5 400.00" would compare unequal to the same figure on screen. Dates are pinned too:
 * the collection pass depends on where today sits against a due date, and a check that only passes in three
 * weeks is not a check.
 */
const fs = require('node:fs');
const path = require('node:path');

const { Config } = require('../src/core/Config');
const { Logger } = require('../src/core/Logger');
const { Db } = require('../src/core/Db');
const { Money } = require('../src/core/Money');
const { Dates } = require('../src/core/Dates');
const { Validators } = require('../src/core/Validators');
const { Collection } = require('../src/models/Collection');
const { Charge } = require('../src/models/Charge');

const { StubGateway } = require('../src/gateways/StubGateway');
const { EventRepo } = require('../src/repositories/EventRepo');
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

const LISTING = 999009;
const START = '2026-09-05';
const RENT_CENTS = 540000;
const WATER_CENTS = 30000;
const BILL_CENTS = RENT_CENTS + WATER_CENTS;

const steps = [];
let failures = 0;

function check(label, ok, detail = '') {
  steps.push({ label, ok: !!ok, detail });
  if (!ok) failures += 1;
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `  — ${detail}` : ''}\n`);
}

/** Notices are announced after the commit, on a microtask; give it a few turns before reading them. */
async function flush() {
  for (let i = 0; i < 8; i += 1) await new Promise((resolve) => { setImmediate(resolve); });
}

/** A callback naming a reference nobody holds must be a 404 rather than somebody else's row. */
async function assertNotFound(label, work) {
  try {
    await work();
    check(label, false, 'it found a row');
  } catch (error) {
    check(`${label} (${error.code || error.status})`, String(error.code) === 'not_found' || error.status === 404, error.message);
  }
}

/**
 * notify as a recorder. The engine's own catalogue is read below rather than trusted: a kind payments
 * invents is an email that never arrives, and nothing in this service would notice.
 */
function notifyRecorder() {
  const asks = [];
  return {
    asks,
    since: (from) => asks.slice(from),
    kinds: (from = 0) => asks.slice(from).map((a) => a.kind).join(','),
    async paymentNotice(notice) { asks.push(notice); return { ok: true }; },
  };
}

const TEMPLATES_FILE = path.join(__dirname, '..', '..', 'notify', 'src', 'models', 'Templates.js');
const CATALOG_KEYS = (() => {
  const source = fs.readFileSync(TEMPLATES_FILE, 'utf8');
  const start = source.indexOf('static CATALOG = {');
  if (start < 0) throw new Error(`${TEMPLATES_FILE} no longer declares static CATALOG = {`);
  return [...new Set([...source.slice(start).matchAll(/^\s+'?([a-z][a-z0-9_.]*)'?\s*:\s*\{/gm).map((m) => m[1])])];
})();

/** The provider stand-in: it records the consent request and hands back a reference, like a bank would. */
function stubMandateProvider() {
  const calls = [];
  return {
    name: 'stub-debicheck',
    calls,
    async createMandate({ mandate, lease, amountCents }) {
      calls.push({ mandate_id: Number(mandate.id), amount_cents: amountCents });
      return {
        consent_ref: `consent_${mandate.id}`,
        mandate_ref: `MDSTUB${mandate.id}`,
        authentication_url: `https://bank.example/consent/${mandate.id}`,
        status: 'authenticating',
      };
    },
  };
}

async function main() {
  const config = new Config();
  const logger = new Logger('check-collection-result', 'error');
  const db = new Db(config, logger);

  const leases = new LeaseRepo(db);
  const bills = new BillRepo(db);
  const allocations = new AllocationRepo(db);
  const mandates = new MandateRepo(db);
  const collections = new CollectionRepo(db);
  const charges = new ChargeRepo(db);
  const ledger = new LedgerRepo(db);
  const payers = new PayerRepo(db);
  const gateway = new StubGateway({ config, logger });

  // The identity client is stood in for by the same SELECT it would make over HTTP (see check-rent-pass):
  // this run proves the debit and its books, not whether the PHP service happens to be listening.
  const identity = {
    async user(id) { return db.one('SELECT id, email FROM account.users WHERE id = $1', [Number(id)]); },
    emailFor(card, id) { return String((card && card.email) || '') || `user${id}@accofinder.invalid`; },
  };

  const chargeSvc = new ChargeService({ db, config, logger, gateway, charges, ledger, payers, identity, plans: null });
  const allocator = new AllocationService({ db, bills, allocations, ledger, logger });
  const recorder = notifyRecorder();
  const provider = stubMandateProvider();

  // The rail that reads a bill and raises money — no debit-order provider, so it cannot schedule.
  const rent = new RentService({
    db, config, logger, leases, bills, mandates, collections, allocations, allocator, chargeSvc, charges,
    ledger, notify: recorder,
  });
  // …and the same rail with the stub bank wired, which is the only one the collection pass will run for.
  const rentMandate = new RentService({
    db, config, logger, leases, bills, mandates, collections, allocations, allocator, chargeSvc, charges,
    ledger, notify: recorder, mandateGateway: provider,
  });

  const users = await db.all('SELECT id FROM account.users ORDER BY id LIMIT 2');
  if (users.length < 2) throw new Error('this database needs at least two account.users rows (guest and host)');
  const resident = { id: Number(users[0].id), role: 'resident' };
  const host = { id: Number(users[1].id), role: 'host' };

  let leaseId = null;
  const madeCharges = [];

  /** Every collection row this lease has, oldest first — the pass is global, so the asserts read our rows. */
  async function attempts() {
    return db.all(`SELECT id, bill_id, status, amount_zar, action_date, batch_ref, collection_ref,
                          failure_reason, submitted_at, settled_at
                      FROM payments.mandate_collection
                     WHERE lease_id = $1 ORDER BY id`, [leaseId]);
  }
  async function attemptFor(billId) {
    return db.one(`SELECT id, status, amount_zar, action_date, batch_ref, collection_ref, note, failure_reason,
                          submitted_at, settled_at
                      FROM payments.mandate_collection
                     WHERE bill_id = $1 AND status IN ('scheduled','submitted') ORDER BY id DESC LIMIT 1`, [Number(billId)]);
  }
  async function eventsFor(type) {
    return db.all(`SELECT id, type, actor, payload FROM payments.events
                    WHERE payload ? 'lease_id' AND (payload->>'lease_id')::bigint = $1
                   ORDER BY id`, [leaseId]).then((rows) => rows.filter((r) => r.type === type));
  }
  async function historyFor(chargeId) {
    return db.all(`SELECT table_name, from_state, to_state, by_actor
                      FROM payments.money_history
                     WHERE table_name = 'charge' AND row_id = $1 ORDER BY id`, [Number(chargeId)]);
  }

  try {
    // ---------------------------------------------------- 1. a stay, a bill with an extra, a mandate
    const opened = await rent.openLease(Validators.lease({
      listing_id: LISTING, resident_user_id: resident.id, host_user_id: host.id,
      base_rent_zar: '5400.00', period: 'month', billing_day: 1, start_date: START, collect: 'manual',
    }).values, { actor: 'check-collection-result' });
    leaseId = Number(opened.lease.id);
    check('a lease is open and billed', Number.isFinite(leaseId), `#${leaseId}`);

    const line = Validators.leaseLine({ kind: 'water', label: 'Water and electricity, shared', amount_zar: '300.00', every: 'month' });
    await rent.addLine(leaseId, line.values, { actor: 'check-collection-result' });
    const issued = await rent.issueBills({ today: '2027-02-05', leaseId });
    check('the catch-up pass bills every period up to February', issued.bills_issued >= 4, `${issued.bills_issued} issued`);

    const december = await bills.findByPeriod({ leaseId, periodFrom: '2026-12-01' });
    const january = await bills.findByPeriod({ leaseId, periodFrom: '2027-01-01' });
    const february = await bills.findByPeriod({ leaseId, periodFrom: '2027-02-01' });
    check('three months ahead of us, each rent plus a full month of water',
      !!december && !!january && !!february,
      [december, january, february].map((b) => b && b.period_from).join(', '));
    const decStatement = await rent.statement(december.id, { viewer: resident });
    check('a bill is R5 700.00 while the rent inside it is R5 400.00',
      decStatement.total_cents === BILL_CENTS, Money.format(decStatement.total_cents));

    await rentMandate.setCollect(leaseId, 'mandate');
    const asked = await rentMandate.requestMandate(resident, leaseId, { bank: 'capitec', account_last4: '4417', account_holder_name: 'A Guest' });
    await mandates.apply(db, {
      mandateId: Number(asked.mandate.id), from: 'authenticating',
      patch: { status: 'active', mandate_ref: `MDSTUB${asked.mandate.id}`, authenticated_at: new Date().toISOString() },
    });
    check('the guest has authenticated a debit order at their bank',
      provider.calls.length === 1 && provider.calls[0].amount_cents === RENT_CENTS,
      `authorised ${Money.format(provider.calls[0].amount_cents || 0)} — rent only, never rent plus water`);

    const scheduled = await rentMandate.scheduleCollections({ today: '2026-11-05' });
    const live = await attempts();
    const november = await bills.findByPeriod({ leaseId, periodFrom: '2026-11-01' });
    check('three future bills get one live attempt each, dated on their due day',
      live.length === 3 && live.every((a) => a.status === 'scheduled'),
      live.map((a) => `${Dates.of(a.action_date)} ${a.amount_zar}`).join(' / '));
    check('the pass counted the same three, and a month whose notice window has passed stays for checkout',
      scheduled.scheduled >= 3 && !!november
        && scheduled.skipped.some((s) => s.reason === 'notice_window_passed' && Number(s.bill_id) === Number(november.id)),
      JSON.stringify({ scheduled: scheduled.scheduled, skipped: scheduled.skipped.map((s) => s.reason) }));
    const decAttempt = await attemptFor(december.id);
    check('a collection carries the AUTHORISED rent while the bill owes more, and says why on the row',
      Money.centsOf(decAttempt.amount_zar) === RENT_CENTS && /checkout/i.test(decAttempt.note || ''),
      `${decAttempt.amount_zar} of a ${Money.format(BILL_CENTS)} bill — ${decAttempt.note}`);

    // ------------------------------------------------------------- 2. the bank refuses it
    await collections.apply(db, {
      collectionId: Number(decAttempt.id), from: 'scheduled',
      patch: { status: 'submitted', submitted_at: new Date('2026-11-10T08:00:00Z').toISOString(), batch_ref: 'BATCH-CR-1' },
    });
    const noticesBefore = recorder.asks.length;
    const refusal = await rent.applyCollectionResult({
      collectionId: Number(decAttempt.id), outcome: 'failed', reason: 'insufficientfunds', actor: 'check-collection-result',
    });
    await flush();
    check('a submitted debit can be answered with a refusal', refusal.to === 'failed' && refusal.from === 'submitted',
      `${refusal.from}→${refusal.to}`);
    const failedRow = await db.one(`SELECT status, failure_reason, settled_at, batch_ref, submitted_at
                                      FROM payments.mandate_collection WHERE id = $1`, [decAttempt.id]);
    check('…and the answer is parked on the row, with both days it moved on',
      failedRow.status === 'failed' && !!failedRow.submitted_at && !!failedRow.settled_at,
      `submitted ${Dates.of(failedRow.submitted_at)}, settled ${Dates.of(failedRow.settled_at)}`);
    check('the live attempt is gone, which is what makes the bill eligible again',
      !(await attemptFor(december.id)), `batch ${failedRow.batch_ref}`);
    check('the reason is stored as the provider wrote it, not as prose',
      failedRow.failure_reason === 'insufficientfunds', failedRow.failure_reason);
    check('a refusal moves no money',
      (await db.value(`SELECT COUNT(*)::int AS n FROM payments.charge WHERE listing_id = $1`, [LISTING])) === 0);
    check('and the bill still owes everything it owed',
      (await rent.statement(december.id, { viewer: resident })).outstanding_cents === BILL_CENTS);
    const failedEvents = await eventsFor('collection.failed');
    check('the outbox carries the refusal, because no history row can',
      failedEvents.length === 1 && failedEvents[0].payload.reason === 'insufficientfunds'
        && failedEvents[0].payload.retryable === true, JSON.stringify(failedEvents[0] && failedEvents[0].payload));
    const told = recorder.since(noticesBefore);
    check('the guest is told, in the bank\'s words, with the arrears the bill actually holds',
      told.length === 1 && told[0].kind === 'collection.failed' && told[0].recipientUserId === resident.id
        && told[0].ownerUserId === host.id && told[0].vars.amount === Money.format(RENT_CENTS)
        && told[0].vars.balance === Money.format(BILL_CENTS)
        && told[0].vars.reason === Collection.failureMessage('insufficientfunds'),
      `${recorder.kinds(noticesBefore)} → ${Money.format(BILL_CENTS)} still owing`);
    check('and the reason is a sentence rather than a slug',
      !/insufficientfunds/i.test(told[0].vars.reason), told[0].vars.reason);

    // --------------------------------------------------- 3. a failed debit is retryable, in SQL
    const rescheduled = await rentMandate.scheduleCollections({ today: '2026-11-05' });
    const retry = await attemptFor(december.id);
    check('the same pass puts a NEW live attempt on the bill the old one failed on',
      !!retry && Number(retry.id) !== Number(decAttempt.id) && Money.centsOf(retry.amount_zar) === RENT_CENTS,
      `attempt #${retry ? retry.id : 'none'} after #${decAttempt.id} (${rescheduled.scheduled} scheduled this run)`);
    await rentMandate.scheduleCollections({ today: '2026-11-05' });
    check('a third pass adds nothing: one live attempt per bill is the index, not a courtesy',
      (await db.value(`SELECT COUNT(*)::int AS n FROM payments.mandate_collection WHERE bill_id = $1 AND status IN ('scheduled','submitted')`, [december.id])) === 1,
      `${(await attempts()).length} attempts on this lease`);

    // --------------------------------------------------- 4. the bank takes the money
    const before = recorder.asks.length;
    const debit = await rent.applyCollectionResult({
      collectionId: Number(retry.id), collectionRef: 'COL-CR-DEBIT-1', provider: 'stub-debicheck',
      outcome: 'success', reason: '', actor: 'check-collection-result',
    });
    await flush();
    check('a scheduled debit that never made it into a file can still be confirmed',
      debit.from === 'scheduled' && debit.to === 'success', `${debit.from}→${debit.to}`);
    const walk = await db.one(`SELECT status, submitted_at, settled_at, collection_ref, batch_ref
                                  FROM payments.mandate_collection WHERE id = $1`, [retry.id]);
    check('the hop the batch missed still gets its timestamp',
      !!walk.submitted_at && !!walk.settled_at && walk.status === 'success',
      `submitted ${Dates.of(walk.submitted_at)}, settled ${Dates.of(walk.settled_at)}`);
    check('a callback that names its own reference keeps it, so the next one can find this row with it',
      walk.collection_ref === 'COL-CR-DEBIT-1' && walk.batch_ref === null, String(walk.collection_ref));

    const chargeId = Number(debit.charge_id);
    madeCharges.push(chargeId);
    const chargeRow = await charges.find({ chargeId });
    check('a confirmed debit becomes a CHARGE, because only a charge can settle a line',
      !!chargeRow && chargeRow.kind === 'rent' && Number(chargeRow.user_id) === resident.id
        && Money.centsOf(chargeRow.amount_zar) === RENT_CENTS,
      chargeRow ? `charge #${chargeRow.id} ${chargeRow.kind} ${chargeRow.amount_zar}` : 'none');
    check('and it is PAID, on the rail that took it, with the bill it belongs to',
      chargeRow.status === 'paid' && Charge.receiptOfJson(chargeRow).meta.via === 'debi_check'
        && Number(Charge.receiptOfJson(chargeRow).meta.bill_id) === Number(december.id),
      JSON.stringify({ status: chargeRow.status, via: Charge.receiptOfJson(chargeRow).meta.via, gateway_ref: chargeRow.gateway_ref }));
    check('the provider\'s own reference is on the money row, not only on the attempt',
      chargeRow.gateway_ref === 'COL-CR-DEBIT-1', String(chargeRow.gateway_ref));

    const allocated = await db.all(`SELECT i.kind, a.amount_zar FROM payments.payment_allocation a
                                      JOIN payments.bill_item i ON i.id = a.bill_item_id
                                     WHERE a.charge_id = $1 ORDER BY i.id`, [chargeId]);
    check('the money lands on rent and nowhere else, to the cent',
      allocated.length === 1 && allocated[0].kind === 'rent' && Money.centsOf(allocated[0].amount_zar) === RENT_CENTS,
      allocated.map((a) => `${a.kind} ${a.amount_zar}`).join(' + '));
    const afterDebit = await rent.statement(december.id, { viewer: resident });
    check('the bill rolls to partial: the water was never the mandate\'s to take',
      afterDebit.status === 'partial' && afterDebit.paid_cents === RENT_CENTS
        && afterDebit.outstanding_cents === WATER_CENTS,
      `${Money.format(afterDebit.paid_cents)} in, ${Money.format(afterDebit.outstanding_cents)} left, still payable at checkout`);

    const trail = await historyFor(chargeId);
    check('the money row left a trace of every hop it took',
      trail.map((h) => `${h.from_state}→${h.to_state}`).join(',') === 'null→pending,pending→auth,auth→paid',
      trail.map((h) => `${h.from_state}→${h.to_state}`).join(', '));
    check('…and every one of them names who answered the bank',
      trail.every((h) => h.by_actor === 'check-collection-result'), trail[0] ? trail[0].by_actor : 'no rows');
    check('the ledger cannot name a collection row, and nothing tried',
      (await db.value(`SELECT COUNT(*)::int AS n FROM payments.money_history WHERE table_name = 'mandate_collection'`)) === 0,
      'the outbox event is the trail (money_history\'s CHECK is the reason)');
    let rejected = null;
    try {
      await db.exec(`INSERT INTO payments.money_history (table_name, row_id, from_state, to_state)
                      VALUES ('mandate_collection', $1, 'scheduled', 'success')`, [Number(retry.id)]);
    } catch (error) { rejected = error; }
    check('proving it: the schema itself refuses that row',
      !!rejected && /check constraint/i.test(rejected.message), rejected ? rejected.message.split('\n')[0] : 'the insert was accepted');

    const successEvents = await eventsFor('collection.succeeded');
    check('one event says the debit happened, with the charge and the figure it booked',
      successEvents.length === 1 && Number(successEvents[0].payload.charge_id) === chargeId
        && successEvents[0].payload.allocated_cents === RENT_CENTS,
      JSON.stringify(successEvents[0] && successEvents[0].payload));
    const moneyEvents = await db.all(`SELECT type, payload FROM payments.events
                                       WHERE type LIKE 'charge.%' AND (payload->>'charge_id')::bigint = $1
                                       ORDER BY id`, [chargeId]);
    check('the charge trail is on the outbox too, so a consumer sees one payment arrive',
      moneyEvents.map((e) => e.type).join(',') === 'charge.created,charge.authorized,charge.paid'
        && moneyEvents[2].payload.via === 'debi_check'
        && moneyEvents[2].payload.gateway_ref === 'COL-CR-DEBIT-1',
      moneyEvents.map((e) => e.type).join(', '));
    check('and the bill says so in its own words',
      (await eventsFor('bill.partial')).length === 1, (await eventsFor('bill.partial')).map((e) => e.type).join(','));
    const debitNotices = recorder.since(before);
    check('two people, two facts, one debit: the guest gets a receipt, the host gets the settlement',
      debitNotices.map((n) => n.kind).sort().join(',') === 'bill.partial,payment.received',
      `${recorder.kinds(before)} | partial because ${Money.format(WATER_CENTS)} of water is left`);
    const receipt = debitNotices.find((n) => n.kind === 'payment.received');
    const settlement = debitNotices.find((n) => n.kind === 'bill.partial');
    check('the receipt is the guest\'s and names the page that serves it',
      receipt.recipientUserId === resident.id && receipt.ownerUserId === host.id
        && receipt.link === `/invoices/${chargeId}` && receipt.vars.amount === Money.format(RENT_CENTS),
      `${receipt.link} ${receipt.vars.amount}`);
    check('the host\'s figure is the one their ledger shows, in the same transaction that wrote it',
      settlement.recipientUserId === host.id && settlement.vars.amount === Money.format(RENT_CENTS)
        && settlement.vars.balance === Money.format(WATER_CENTS),
      `${settlement.vars.amount} in, ${settlement.vars.balance} still owing`);

    // ------------------------------------------------------ 5. the same answer, twice
    const countsBefore = {
      charges: await db.value(`SELECT COUNT(*)::int AS n FROM payments.charge WHERE listing_id = $1`, [LISTING]),
      events: await db.value(`SELECT COUNT(*)::int AS n FROM payments.events WHERE payload ? 'lease_id' AND (payload->>'lease_id')::bigint = $1`, [leaseId]),
    };
    const noticeCount = recorder.asks.length;
    const replay = await rent.applyCollectionResult({ collectionId: Number(retry.id), outcome: 'success' });
    await flush();
    check('a redelivered answer is a no-op rather than a second payment',
      replay.duplicate === 'already_settled', JSON.stringify(replay.duplicate || replay));
    check('nothing was written and nobody was told twice',
      countsBefore.charges === (await db.value(`SELECT COUNT(*)::int AS n FROM payments.charge WHERE listing_id = $1`, [LISTING]))
        && countsBefore.events === (await db.value(`SELECT COUNT(*)::int AS n FROM payments.events WHERE payload ? 'lease_id' AND (payload->>'lease_id')::bigint = $1`, [leaseId]))
        && recorder.asks.length === noticeCount,
      `${recorder.asks.length - noticeCount} new notices`);

    // The provider's next callback will name its own id and nothing else. That row is the one the answer
    // belongs to precisely because this call stored it — the lookup and the storing are one proof.
    const byRef = await rent.applyCollectionResult({
      collectionRef: 'COL-CR-DEBIT-1', provider: 'stub-debicheck', outcome: 'success',
    });
    check('a callback that names only the provider\'s reference finds the same row by it',
      byRef.duplicate === 'already_settled' && Number(byRef.collection.id) === Number(retry.id),
      JSON.stringify({ id: byRef.collection && byRef.collection.id, status: byRef.collection && byRef.collection.status }));
    await assertNotFound('a reference nobody holds is not a collection', () => rent.applyCollectionResult({
      collectionRef: 'COL-CR-NOBODY', provider: 'stub-debicheck', outcome: 'success',
    }));

    // ------------------------------------- 6. a refusal that ends the consent at the bank
    const janAttempt = await attemptFor(january.id);
    const janMandate = await db.value(`SELECT mandate_id FROM payments.mandate_collection WHERE id = $1`, [janAttempt.id]);
    const febAttemptId = await db.value(`SELECT id FROM payments.mandate_collection WHERE bill_id = $1`, [february.id]);
    const janBefore = recorder.asks.length;
    const stopped = await rent.applyCollectionResult({
      collectionId: Number(janAttempt.id), outcome: 'failed', reason: 'accountstopped', actor: 'check-collection-result',
    });
    await flush();
    check('a refusal that names the consent ends the consent',
      stopped.mandate_ended && stopped.mandate_ended.reason === 'at_bank' && stopped.mandate_ended.collect_after === 'manual',
      JSON.stringify(stopped.mandate_ended));
    const mandateRow = await mandates.find({ mandateId: Number(janMandate) });
    check('…in the table, not just in the answer',
      mandateRow.status === 'cancelled' && mandateRow.cancel_reason === 'at_bank', `${mandateRow.status} / ${mandateRow.cancel_reason}`);
    check('and the stay is back on checkout, so the billing page can keep the sentence it prints',
      (await db.value(`SELECT collect FROM payments.lease WHERE id = $1`, [leaseId])) === 'manual');
    const febAfter = await db.one(`SELECT id, status, note FROM payments.mandate_collection WHERE id = $1`, [febAttemptId]);
    check('next month\'s debit is stopped with it, rather than left to fail',
      febAfter.status === 'cancelled' && /bank/i.test(febAfter.note || ''), `${febAfter.status}: ${febAfter.note}`);
    check('the guest hears the refusal and the cancellation, in that order',
      recorder.kinds(janBefore) === 'collection.failed,mandate.cancelled', recorder.kinds(janBefore));
    const stoppedRedelivery = await rent.applyCollectionResult({ collectionId: Number(janAttempt.id), outcome: 'failed', reason: 'accountstopped' });
    check('a redelivered refusal does not cancel the consent a second time',
      stoppedRedelivery.duplicate === 'already_settled'
        && (await db.value(`SELECT COUNT(*)::int AS n FROM payments.money_history WHERE table_name = 'mandate' AND row_id = $1 AND to_state = 'cancelled'`, [janMandate])) === 1,
      JSON.stringify(stoppedRedelivery.duplicate || stoppedRedelivery));
    await rentMandate.scheduleCollections({ today: '2026-11-05' });
    check('with the mandate gone the pass schedules nothing new',
      (await db.value(`SELECT COUNT(*)::int AS n FROM payments.mandate_collection WHERE lease_id = $1 AND status IN ('scheduled','submitted')`, [leaseId])) === 0);

    // ------------------------------------------- 7. answers for rows this service already closed
    const closed = await rent.applyCollectionResult({ collectionId: Number(febAfter.id), outcome: 'success' });
    check('money the bank says it took, for a debit we cancelled, is refused rather than booked',
      closed.refused && closed.refused.from === 'cancelled' && closed.refused.wants === 'success',
      JSON.stringify(closed.refused));
    check('and it creates no charge out of a row we closed',
      (await db.value(`SELECT COUNT(*)::int AS n FROM payments.charge WHERE listing_id = $1`, [LISTING])) === countsBefore.charges);

    const flipped = await rent.applyCollectionResult({ collectionId: Number(decAttempt.id), outcome: 'success' });
    check('a bank that says both things is a reconciliation case: logged, not obeyed',
      flipped.refused && flipped.refused.from === 'failed', JSON.stringify(flipped.refused));
    check('so the refused answer changed nothing on the row',
      (await db.value(`SELECT status FROM payments.mandate_collection WHERE id = $1`, [decAttempt.id])) === 'failed');
    check('…and it is not in the whitelist as a name nothing writes: both results are filterable',
      ['collection.scheduled', 'collection.succeeded', 'collection.failed']
        .every((type) => EventRepo.TYPES.includes(type)), EventRepo.TYPES.filter((t) => t.startsWith('collection.')).join(', '));

    // -------------------------------------------------- 8. what each side can see afterwards
    const ledger2 = await rent.hostLedger(host.id);
    const stay = ledger2.find((s) => Number(s.lease.id) === leaseId) || {};
    check('the host\'s ledger counts the debit as money received',
      stay.received_cents >= RENT_CENTS && stay.outstanding_cents === Math.max(0, stay.billed_cents - stay.received_cents),
      `${Money.format(stay.billed_cents || 0)} billed / ${Money.format(stay.received_cents || 0)} received`);
    const owing = await rent.guestBills(resident.id, { listingId: LISTING });
    check('the guest is left owing the water on the month the bank took, and all of the rest',
      owing.some((b) => Number(b.bill_id) === Number(december.id) && b.outstanding_cents === WATER_CENTS)
        && owing.some((b) => Number(b.bill_id) === Number(january.id) && b.outstanding_cents === BILL_CENTS),
      owing.map((b) => `${b.period_from}:${Money.format(b.outstanding_cents)}`).join(' '));
    check('every notice this run produced is one the engine can name',
      recorder.asks.every((a) => CATALOG_KEYS.includes(a.kind)),
      [...new Set(recorder.asks.map((a) => a.kind))].join(', '));
    check('and every one of them went to a real account, with an owner to bill it against',
      recorder.asks.every((a) => Number.isFinite(Number(a.recipientUserId)) && Number(a.recipientUserId) > 0
        && Number.isFinite(Number(a.ownerUserId))), `${recorder.asks.length} notices`);
  } finally {
    // ------------------------------------------------------------------ cleanup
    if (leaseId) {
      const billIds = (await db.all('SELECT id FROM payments.bill WHERE lease_id = $1', [leaseId])).map((r) => Number(r.id));
      const chargeIds = (await db.all('SELECT id FROM payments.charge WHERE listing_id = $1', [LISTING])).map((r) => Number(r.id));
      await db.exec('DELETE FROM payments.payment_allocation WHERE charge_id = ANY($1::bigint[])', [chargeIds]);
      await db.exec('DELETE FROM payments.payment_allocation WHERE bill_item_id IN (SELECT id FROM payments.bill_item WHERE bill_id = ANY($1::bigint[]))', [billIds]);
      await db.exec('DELETE FROM payments.mandate_collection WHERE lease_id = $1', [leaseId]);
      await db.exec(`DELETE FROM payments.money_history
                      WHERE (table_name = 'bill' AND row_id = ANY($1::bigint[]))
                         OR (table_name = 'lease' AND row_id = $2)
                         OR (table_name = 'mandate' AND row_id IN (SELECT id FROM payments.mandate WHERE lease_id = $2))
                         OR (table_name = 'charge' AND row_id = ANY($3::bigint[]))`, [billIds, leaseId, chargeIds]);
      await db.exec('DELETE FROM payments.mandate WHERE lease_id = $1', [leaseId]);
      await db.exec('DELETE FROM payments.bill_item WHERE bill_id = ANY($1::bigint[])', [billIds]);
      await db.exec(`DELETE FROM payments.events
                      WHERE (payload ? 'lease_id' AND (payload->>'lease_id')::bigint = $1)
                         OR (payload ? 'charge_id' AND (payload->>'charge_id')::bigint = ANY($2::bigint[]))
                         OR (payload ? 'id' AND (payload->>'id')::bigint = ANY($2::bigint[]))`, [leaseId, chargeIds]);
      await db.exec('DELETE FROM payments.charge WHERE id = ANY($1::bigint[])', [chargeIds]);
      await db.exec('DELETE FROM payments.bill WHERE lease_id = $1', [leaseId]);
      await db.exec('DELETE FROM payments.lease_line WHERE lease_id = $1', [leaseId]);
      await db.exec('DELETE FROM payments.lease WHERE id = $1', [leaseId]);

      const left = await db.value(`SELECT COUNT(*)::int AS n FROM payments.lease WHERE listing_id = $1`, [LISTING]);
      check('the run cleaned up after itself', left === 0, `${left} leases left`);
      const leftCollections = await db.value(`SELECT COUNT(*)::int AS n FROM payments.mandate_collection WHERE lease_id = $1`, [leaseId]);
      check('and no collection attempts, charges or events',
        leftCollections === 0
          && (await db.value(`SELECT COUNT(*)::int AS n FROM payments.charge WHERE listing_id = $1`, [LISTING])) === 0
          && (await db.value(`SELECT COUNT(*)::int AS n FROM payments.events WHERE payload ? 'lease_id' AND (payload->>'lease_id')::bigint = $1`, [leaseId])) === 0,
        `${leftCollections} attempts`);
    }
    await db.close();
  }

  process.stdout.write(`\n${steps.length - failures}/${steps.length} checks passed\n`);
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  process.stderr.write(`\n[check-collection-result] FATAL ${error.stack || error.message}\n`);
  process.exit(1);
});
