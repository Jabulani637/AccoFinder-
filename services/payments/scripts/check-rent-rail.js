'use strict';

/**
 * check-rent-rail.js — prove the lease → bill → allocation → mandate → collection SQL against a real
 * Postgres, then throw every row away.
 *
 * The unit tests under `test/` cover the maths (which is why they need no database). This script covers
 * the things only the server can say: that the column lists match the deployed schema, that
 * `ON CONFLICT (bill_id) WHERE status IN (…)` really infers the partial unique index, that a guarded
 * UPDATE against the wrong status updates nothing, and that money_history accepts the new table names.
 *
 *   node scripts/check-rent-rail.js           # against CF_DB_* / the defaults in core/Config.js
 *
 * It writes NOTHING: the whole run happens inside one transaction that is deliberately rolled back, so
 * running it against a database with real leases in it is safe.
 */
const { Config } = require('../src/core/Config');
const { Db } = require('../src/core/Db');
const { Logger } = require('../src/core/Logger');
const { Money } = require('../src/core/Money');
const { Lease } = require('../src/models/Lease');
const { Bill } = require('../src/models/Bill');
const { Mandate } = require('../src/models/Mandate');
const { Collection } = require('../src/models/Collection');
const { Charge } = require('../src/models/Charge');
const { LeaseRepo } = require('../src/repositories/LeaseRepo');
const { BillRepo } = require('../src/repositories/BillRepo');
const { AllocationRepo } = require('../src/repositories/AllocationRepo');
const { MandateRepo } = require('../src/repositories/MandateRepo');
const { CollectionRepo } = require('../src/repositories/CollectionRepo');
const { ChargeRepo } = require('../src/repositories/ChargeRepo');
const { LedgerRepo } = require('../src/repositories/LedgerRepo');

const ROLLBACK = Symbol('rent-rail-rollback');
const steps = [];
let failures = 0;

function check(label, ok, detail = '') {
  steps.push({ label, ok: !!ok, detail });
  if (!ok) failures += 1;
}

async function main() {
  const config = new Config();
  const logger = new Logger({ quiet: true });
  const db = new Db(config, logger);
  const leases = new LeaseRepo(db);
  const bills = new BillRepo(db);
  const allocations = new AllocationRepo(db);
  const mandates = new MandateRepo(db);
  const collections = new CollectionRepo(db);
  const charges = new ChargeRepo(db);
  const ledger = new LedgerRepo(db);

  const today = Lease.today();

  try {
    await db.withTransaction(async (tx) => {
      const users = await tx.all('SELECT id FROM account.users ORDER BY id LIMIT 2');
      if (users.length < 1) throw new Error('this database has no account.users rows to hang a lease on');
      const residentId = Number(users[0].id);
      const hostId = Number((users[1] || users[0]).id);
      check('a dev database with at least one user exists', true, `resident=${residentId} host=${hostId}`);

      // ------------------------------------------------------------------ lease
      const start = Lease.addDays(today, -40);
      const lease = await leases.insert(tx, {
        listingId: 999001,
        residentUserId: residentId,
        hostUserId: hostId,
        negotiationId: null,
        baseRentCents: Money.cents('5800.00'),
        period: 'month',
        billingDay: 1,
        startDate: start,
        endDate: null,
        collect: 'manual',
      });
      check('lease inserts and RETURNs its columns', !!lease && Number(lease.billing_day) === 1,
        lease ? `#${lease.id} from ${lease.start_date}` : 'no row');

      const line = await leases.addLine(tx, {
        leaseId: lease.id, kind: 'water', label: 'Water and electricity, shared',
        amountCents: Money.cents('300.00'), every: 'month', fromDate: start,
      });
      check('lease_line inserts', !!line, line ? `#${line.id} ${line.label}` : 'no row');

      const paused = await leases.setStatus(tx, { leaseId: lease.id, from: 'active', to: 'paused' });
      check('a lease status change is guarded by the status it expects', !!paused && paused.status === 'paused');
      const stale = await leases.setStatus(tx, { leaseId: lease.id, from: 'active', to: 'ended' });
      check('…and a stale one updates nothing', stale === null);
      await leases.setStatus(tx, { leaseId: lease.id, from: 'paused', to: 'active' });

      const found = await leases.forPair({ listingId: 999001, residentUserId: residentId, target: tx });
      check('forPair finds the live lease', !!found && Number(found.id) === Number(lease.id));
      const billable = await leases.billable({ limit: 500, target: tx });
      check('the pass cursor sees an active lease', billable.some((r) => Number(r.id) === Number(lease.id)),
        `${billable.length} billable`);

      // ------------------------------------------------------------------- bill
      const calendarish = {
        start_date: lease.start_date, period: lease.period, billing_day: Number(lease.billing_day),
        base_rent_zar: lease.base_rent_zar, end_date: null,
      };
      const periods = Lease.periodsDue(calendarish, { today, lead: Lease.DEFAULT_LEAD });
      check('the calendar hands the pass at least two periods', periods.length >= 2,
        periods.map((p) => p.from).join(', '));

      const rentCents = Lease.rentFor(calendarish, periods[0]);
      const bill = await bills.insert(tx, {
        leaseId: lease.id, periodFrom: periods[0].from, periodTo: periods[0].to, dueDate: periods[0].due,
      });
      check('bill inserts against the idempotence key', !!bill, bill ? `#${bill.id} ${bill.period_from}` : 'no row');
      const again = await bills.insert(tx, {
        leaseId: lease.id, periodFrom: periods[0].from, periodTo: periods[0].to, dueDate: periods[0].due,
      });
      check('the same period twice creates NOTHING second time', again === null,
        'this is the rule the monthly pass depends on');
      const existing = await bills.findByPeriod({ leaseId: lease.id, periodFrom: periods[0].from, target: tx });
      check('the pass can re-read the bill it just found existing', !!existing && Number(existing.id) === Number(bill.id));

      const items = await bills.addItems(tx, bill.id, [
        { kind: 'rent', label: 'Rent', amountCents: rentCents, fromLineId: null },
        { kind: 'water', label: 'Water and electricity, shared', amountCents: Money.cents('300.00'), fromLineId: line.id },
      ]);
      check('a bill writes all its lines in one statement', items.length === 2,
        items.map((i) => `${i.kind} ${i.amount_zar}`).join(' + '));
      check('the rent line carries the pro-rated first period',
        Money.centsOf(items[0].amount_zar) === rentCents, `${items[0].amount_zar} of 5800.00`);

      const moved = await bills.setStatus(tx, { billId: bill.id, from: 'open', to: 'partial' });
      check('bill status moves with its guard', !!moved && moved.status === 'partial');
      const badMove = await bills.setStatus(tx, { billId: bill.id, from: 'open', to: 'paid' });
      check('…and refuses from the wrong status', badMove === null);

      // -------------------------------------------------------------- allocation
      const charge = await charges.insert(tx, {
        userId: residentId, kind: 'rent', listingId: 999001, requestId: null,
        amountCents: Money.cents('1000.00'), receipt: Charge.receiptOf({
          kind: 'rent', amountCents: Money.cents('1000.00'), feePct: config.platformFeePct,
          meta: { bill_id: bill.id },
        }),
      });
      check('a rent charge inserts', !!charge && charge.kind === 'rent', charge ? `#${charge.id}` : 'no row');

      const alloc = await allocations.insert(tx, {
        chargeId: charge.id, billItemId: items[0].id, amountCents: Money.cents('700.00'),
      });
      check('an allocation inserts', !!alloc, alloc ? `${alloc.amount_zar} against item ${alloc.bill_item_id}` : 'no row');
      const dupe = await allocations.insert(tx, {
        chargeId: charge.id, billItemId: items[0].id, amountCents: Money.cents('999.00'),
      });
      check('a second allocation of the same charge for the same line keeps the FIRST amount',
        !!dupe && Money.centsOf(dupe.amount_zar) === Money.cents('700.00'),
        dupe ? `still ${dupe.amount_zar}` : 'no row');

      const paidMap = await allocations.paidForBill({ billId: bill.id, target: tx });
      check('paid-by-item sums in cents', typeof paidMap === 'object' && Number(paidMap[items[0].id]) === 70000,
        JSON.stringify(paidMap));
      const unallocated = await allocations.unallocatedCents({
        chargeId: charge.id, chargeAmountCents: Money.cents('1000.00'), target: tx,
      });
      check('the unallocated remainder is arithmetic, not a guess', Number(unallocated) === 30000, `${unallocated} cents`);

      const statement = Bill.statement({ bill, items, paidByItem: paidMap });
      check('the statement adds up', Money.centsOf(statement.paid_zar) + Money.centsOf(statement.outstanding_zar)
        === Money.centsOf(statement.total_zar),
        `${statement.paid_zar} paid of ${statement.total_zar}`);
      check('and rolls up to partial', Bill.rollup(statement.lines) === 'partial', statement.lines.map((l) => l.status).join(','));

      // ---------------------------------------------------------------- mandate
      const mandate = await mandates.insert(tx, {
        leaseId: lease.id, userId: residentId, provider: 'stub',
        authorisedCents: Money.cents('5800.00'), frequency: Mandate.frequencyFor({ period: 'month' }),
        contractRef: Mandate.contractRef(lease.id), bankId: 'capitec', accountType: 'cheque',
        maskedAccount: '4417', accountHolderName: 'Test Resident', providerConsentRef: 'consent_1',
      });
      check('a mandate inserts with no account number column at all',
        !!mandate && mandate.masked_account === '4417' && !('account_number' in mandate),
        mandate ? `#${mandate.id} ${mandate.contract_ref}` : 'no row');
      const live = await mandates.liveForLease({ leaseId: lease.id, target: tx });
      check('liveForLease finds the pending mandate', !!live && live.status === 'pending');
      const granted = await mandates.apply(tx, {
        mandateId: mandate.id, from: 'pending',
        patch: { status: 'active', mandate_ref: 'MDTEST0001', authenticated_at: new Date().toISOString() },
      });
      check('a provider grant moves pending → active and sets the bank reference',
        !!granted && granted.status === 'active' && granted.mandate_ref === 'MDTEST0001');
      const reneger = await mandates.apply(tx, { mandateId: mandate.id, from: 'pending', patch: { status: 'active' } });
      check('…guarded, so a replayed grant updates nothing', reneger === null);
      const byConsent = await mandates.byProviderRef({ provider: 'stub', consentRef: 'consent_1', target: tx });
      const byMandate = await mandates.byProviderRef({ provider: 'stub', mandateRef: 'MDTEST0001', target: tx });
      check('a callback finds the mandate by either reference',
        !!byConsent && !!byMandate && Number(byConsent.id) === Number(mandate.id));
      const collectable = await mandates.collectable({ limit: 500, target: tx });
      check('the batch read returns active mandates on active leases',
        collectable.some((r) => Number(r.id) === Number(mandate.id)), `${collectable.length} rows`);

      // ------------------------------------------------------------- collection
      // A DebiCheck collection is dated in the FUTURE: the file is handed to the bank at least three
      // business days before the day the money moves, so a scheduled row whose action date has passed is
      // not 'ready', it is stale. The start date here is 40 days ago, so the period's own due date would
      // have been in the past and the assertion below would have proved nothing.
      const actionDate = Lease.addDays(today, 5);
      const attempt = await collections.insert(tx, {
        mandateId: mandate.id, billId: bill.id, leaseId: lease.id,
        actionDate, amountCents: Money.cents('5800.00'), provider: 'stub',
      });
      check('a collection attempt schedules', !!attempt, attempt ? `#${attempt.id} for ${attempt.action_date}` : 'no row');
      const secondLive = await collections.insert(tx, {
        mandateId: mandate.id, billId: bill.id, leaseId: lease.id,
        actionDate, amountCents: Money.cents('5800.00'), provider: 'stub',
      });
      check('the partial unique index allows ONE live attempt per bill', secondLive === null,
        'this is what stops a second rent debit in one month');
      const byDate = await collections.readyForBatch({ fromDate: today, toDate: Lease.addDays(today, 10), target: tx });
      check('the batch builder finds the scheduled row', byDate.some((r) => Number(r.id) === Number(attempt.id)),
        `${byDate.length} ready`);
      // The other half of the same window: a row whose action date has passed is not "ready", it missed the
      // three-business-day notice and the bank will not take the file. The next period is used because
      // periodsDue only hands over periods whose raise date has arrived, so index 1 is usually still ahead.
      const nextPeriod = Lease.periodFor(calendarish, 1) || { from: Lease.addDays(today, 40), to: Lease.addDays(today, 69), due: Lease.addDays(today, 40) };
      const secondBill = await bills.insert(tx, {
        leaseId: lease.id, periodFrom: nextPeriod.from, periodTo: nextPeriod.to, dueDate: nextPeriod.due,
      });
      await bills.addItems(tx, secondBill.id, [{ kind: 'rent', label: 'Rent', amountCents: rentCents, fromLineId: null }]);
      const missedNotice = await collections.insert(tx, {
        mandateId: mandate.id, billId: secondBill.id, leaseId: lease.id,
        actionDate: Lease.addDays(today, -2), amountCents: Money.cents('5800.00'), provider: 'stub',
      });
      check('a past-dated attempt can still be scheduled (the schema does not police the future)', !!missedNotice,
        missedNotice ? `#${missedNotice.id} for ${missedNotice.action_date}` : 'no row');
      const still = await collections.readyForBatch({ fromDate: today, toDate: Lease.addDays(today, 10), target: tx });
      check('an attempt whose action date has passed is NOT handed to the batch',
        !still.some((r) => Number(r.id) === Number(missedNotice.id)), `${still.length} ready`);
      check('…and the same window still keeps the one dated ahead',
        still.some((r) => Number(r.id) === Number(attempt.id)));
      const submitted = await collections.apply(tx, {
        collectionId: attempt.id, from: 'scheduled',
        patch: { status: 'submitted', batch_ref: 'BATCHTEST1', collection_ref: 'col_test_1' },
      });
      check('submitting stamps the batch and reference',
        !!submitted && submitted.status === 'submitted' && submitted.batch_ref === 'BATCHTEST1');
      const settled = await collections.apply(tx, {
        collectionId: attempt.id, from: 'submitted',
        patch: { status: 'failed', failure_reason: 'insufficientFunds', settled_at: new Date().toISOString() },
      });
      check('a failure is recorded with the provider reason', !!settled && settled.status === 'failed');
      const freed = await collections.insert(tx, {
        mandateId: mandate.id, billId: bill.id, leaseId: lease.id,
        actionDate: Lease.addDays(actionDate, 3), amountCents: Money.cents('5800.00'), provider: 'stub',
      });
      check('a failed attempt frees the way for a retry', !!freed, freed ? `#${freed.id}` : 'no row');
      const shaped = Collection.fromRow(settled);
      check('the failure sentence is attached at the shape, not the view',
        /not enough funds/i.test(shaped.failure_message), shaped.failure_message);

      // ----------------------------------------------------------- ledger trail
      for (const [table, rowId, to] of [['lease', lease.id, 'active'], ['bill', bill.id, 'partial'], ['mandate', mandate.id, 'active']]) {
        await ledger.insertHistory(tx, { table, rowId, fromState: null, toState: to, actor: 'check-rent-rail' });
      }
      const history = await ledger.historyFor({ table: 'bill', rowIds: [bill.id], target: tx });
      check('money_history accepts lease / bill / mandate', history.length === 1 && history[0].to_state === 'partial',
        `${history.length} bill rows`);

      const payable = await bills.payableForResident({ residentUserId: residentId, listingId: 999001, target: tx });
      check('the guest\'s payables read joins bill → lease', payable.some((r) => Number(r.id) === Number(bill.id)));

      throw ROLLBACK;
    });
  } catch (err) {
    if (err !== ROLLBACK) {
      failures += 1;
      steps.push({ label: 'the run itself', ok: false, detail: `${err.code || ''} ${err.message}`.trim() });
    }
  }

  // Nothing above may survive: confirm the rollback really emptied the tables we touched.
  const leftover = await db.value(
    `SELECT COUNT(*)::bigint AS n FROM payments.lease WHERE listing_id = 999001`
  );
  check('the transaction rolled back — no rows left behind', Number(leftover || 0) === 0, `${leftover} rows`);
  await db.close();

  for (const step of steps) {
    console.log(`${step.ok ? 'ok  ' : 'FAIL'} ${step.label}${step.detail ? `  — ${step.detail}` : ''}`);
  }
  console.log(`\n${steps.length - failures}/${steps.length} checks passed`);
  process.exitCode = failures ? 1 : 0;
}

main().catch((err) => {
  console.error(`rent rail check could not run: ${err.message}`);
  console.error('Is Postgres up on CF_DB_HOST:CF_DB_PORT (default 127.0.0.1:5433) with the payments schema applied?');
  process.exitCode = 1;
});
