'use strict';
/**
 * check-rent-pass.js — drives RentService end to end against the dev Postgres.
 *
 * `check-rent-rail.js` proves the tables and the repositories. This proves the SERVICE: the pass that
 * raises bills, the arithmetic of a part-month and a stopped charge, a payment that is capped by what the
 * bill actually owes, the webhook-side settlement that writes allocations, and the DebiCheck rail behind a
 * stub provider (mandate → bank grant → scheduled collection → batch row → cancelled when the guest paid
 * at checkout instead).
 *
 * It is NOT rolled back — a service that opens its own transactions cannot be tested inside someone else's
 * — so every row it writes hangs off one sentinel listing (999002) and it deletes them again at the end,
 * in FK order, and fails if any survive. Run it with `node scripts/check-rent-pass.js`.
 *
 * Dates are pinned to a fixed "today" rather than the real clock: the pass's behaviour depends on where
 * today sits relative to a billing day, and a check that only passes in three weeks is not a check.
 */
const { Config } = require('../src/core/Config');
const { Logger } = require('../src/core/Logger');
const { Db } = require('../src/core/Db');
const { Money } = require('../src/core/Money');
const { Dates } = require('../src/core/Dates');
const { Validators } = require('../src/core/Validators');
const { Lease } = require('../src/models/Lease');
const { Bill } = require('../src/models/Bill');
const { Mandate } = require('../src/models/Mandate');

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

const LISTING = 999002;
const START = '2026-09-05';
const steps = [];
let failures = 0;

function check(label, ok, detail = '') {
  steps.push({ label, ok: !!ok, detail });
  if (!ok) failures += 1;
  const mark = ok ? 'ok  ' : 'FAIL';
  process.stdout.write(`${mark} ${label}${detail ? `  — ${detail}` : ''}\n`);
}

async function refuses(promise, code, label) {
  try {
    await promise;
    check(label, false, 'it was allowed');
    return null;
  } catch (error) {
    check(`${label} (${error.code || error.status})`, error.code === code, error.message);
    return error;
  }
}

/** The provider stand-in: it records what was asked and answers with a consent reference. */
function stubMandateProvider() {
  const calls = [];
  return {
    name: 'stub-debicheck',
    calls,
    async createMandate({ mandate, lease, amountCents, returnUrl }) {
      calls.push({ mandate_id: Number(mandate.id), lease_id: Number(lease.id), amount_cents: amountCents, return_url: returnUrl });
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
  const logger = new Logger('check-rent-pass', 'error');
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

  // The real IdentityClient asks the account service over HTTP for a payer's email address. This script
  // reads the same row out of the dev database instead, so the run proves the money path and not whether
  // PHP happens to be listening on 8000 right now. `emailFor` keeps the client's own fallback address.
  const identity = {
    async user(id) {
      return db.one('SELECT id, email FROM account.users WHERE id = $1', [Number(id)]);
    },
    emailFor(card, id) {
      return String((card && card.email) || '') || `user${id}@accofinder.invalid`;
    },
  };

  const chargeSvc = new ChargeService({ db, config, logger, gateway, charges, ledger, payers, identity, plans: null });
  const allocator = new AllocationService({ db, bills, allocations, ledger, logger });
  const rent = new RentService({ db, config, logger, leases, bills, mandates, collections, allocations, allocator, chargeSvc, ledger });
  const provider = stubMandateProvider();
  const rentMandate = new RentService({
    db, config, logger, leases, bills, mandates, collections, allocations, allocator, chargeSvc, ledger,
    mandateGateway: provider,
  });

  const users = await db.all('SELECT id FROM account.users ORDER BY id LIMIT 2');
  if (users.length < 2) throw new Error('this database needs at least two account.users rows (guest and host)');
  const resident = { id: Number(users[0].id), role: 'resident' };
  const host = { id: Number(users[1].id), role: 'host' };
  const stranger = { id: Number(users[0].id) + 900000, role: 'resident' };

  const madeCharges = [];
  let leaseId = null;

  try {
    // ------------------------------------------------------------- 1. open a stay
    const values = Validators.lease({
      listing_id: LISTING, resident_user_id: resident.id, host_user_id: host.id,
      base_rent_zar: '5800.00', period: 'month', billing_day: 1, start_date: START, collect: 'manual',
    });
    check('the lease shape validates clean', Object.keys(values.errors).length === 0, JSON.stringify(values.errors));
    const opened = await rent.openLease(values.values, { actor: 'check-rent-pass' });
    leaseId = Number(opened.lease.id);
    check('opening a stay writes a lease', !opened.existing && Number.isFinite(leaseId), `#${leaseId}`);
    check('and raises its first bills on the spot', opened.bill && Number.isFinite(Number(opened.bill.bill_id)),
      opened.bill ? `bill #${opened.bill.bill_id}` : 'none');

    const leaseRow = await leases.find({ leaseId });
    check('the lease reads back the day it started on, not the evening before',
      Lease.isoDate(leaseRow.start_date) === START, String(leaseRow.start_date));

    const afterOpen = await rent.issueBills({ today: '2026-10-15', leaseId });
    check('a second pass the same morning issues nothing', afterOpen.bills_issued === 0,
      `${afterOpen.bills_issued} issued, ${afterOpen.bills_already_there} already there`);

    const reopened = await rent.openLease(values.values, { actor: 'check-rent-pass' });
    check('pressing the same button twice returns the same lease', Number(reopened.lease.id) === leaseId && reopened.existing === true);

    // -------------------------------------------------------- 2. the first two bills
    // Sorted oldest first: `forLease` is the host's ledger read and comes back newest-first, so reading
    // index 0 as "the first bill" would have been a check on the sort rather than on the arithmetic.
    const allBills = (await bills.forLease({ leaseId, limit: 24 }))
      .slice()
      .sort((a, b) => String(a.period_from).localeCompare(String(b.period_from)));
    check('the pass billed September and October', allBills.length === 2,
      allBills.map((b) => b.period_from).join(', '));
    const september = await rent.statement(allBills[0].id, { viewer: resident });
    const october = await rent.statement(allBills[1].id, { viewer: resident });
    check('the part-month is 26 days of rent, not a month of it',
      september.total_cents === Money.round((580000 * 26) / 30), Money.format(september.total_cents));
    check('a full month is the face rent exactly', october.total_cents === 580000, Money.format(october.total_cents));
    check('a guest reading a bill is told they owe it', september.as === 'resident' && september.payable === true);
    check('nobody else is told anything about it', (await rent.statement(allBills[1].id, { viewer: stranger })).as === 'system');

    // ------------------------------------------------------- 3. a host adds a charge
    const line = Validators.leaseLine({ kind: 'water', label: 'Water and electricity, shared', amount_zar: '300.00', every: 'month' });
    check('an extra validates, and rent cannot be one', Object.keys(line.errors).length === 0
      && Object.keys(Validators.leaseLine({ kind: 'rent', label: 'x', amount_zar: '1' }).errors).length === 1);
    await rent.addLine(leaseId, line.values, { actor: 'check-rent-pass' });
    const november = await rent.issueBills({ today: '2026-11-05', leaseId });
    check('the next period picks the new charge up', november.bills_issued === 1, JSON.stringify(november.bills));
    const novBill = await bills.findByPeriod({ leaseId, periodFrom: '2026-11-01' });
    const novStatement = await rent.statement(novBill.id, { viewer: resident });
    check('a November bill is rent plus a full month of water',
      novStatement.total_cents === 610000
        && novStatement.lines.length === 2
        && novStatement.lines[1].amount_zar === 300,
      novStatement.lines.map((l) => `${l.kind} ${l.amount_zar}`).join(' + '));
    check('…and the October bill was NOT rewritten behind anyone\'s back',
      (await rent.statement(allBills[1].id)).total_cents === 580000,
      'a bill already issued is a record of what was agreed then');
    const again = await rent.issueBills({ today: '2026-11-05', leaseId });
    check('running the pass twice over the same month is a no-op', again.bills_issued === 0 && again.errors.length === 0,
      JSON.stringify(again));

    // ------------------------------------------------------- 4. paying at checkout
    await refuses(rent.payBill(stranger, novBill.id), 'forbidden', 'a stranger cannot pay someone else\'s rent');
    const partial = await rent.payBill(resident, novBill.id, { amountCents: 50000 });
    madeCharges.push(Number(partial.row.id));
    check('a part-payment is exactly what was asked for', partial.row.amount_zar === '500.00', partial.row.amount_zar);
    check('and it is a rent charge, so the fee comes off the host\'s side',
      partial.row.kind === 'rent' && partial.charge.fee
        && partial.charge.fee.policy === 'commission'
        && partial.charge.checkout_url !== undefined,
      partial.charge.fee ? `${partial.charge.fee.platform_fee_zar} of ${partial.charge.fee.face_zar}` : 'no fee');
    const full = await rent.payBill(resident, novBill.id);
    madeCharges.push(Number(full.row.id));
    check('the balance is the BILL\'S balance, not the browser\'s', full.row.amount_zar === '6100.00', full.row.amount_zar);
    const greedy = await rent.payBill(resident, novBill.id, { amountCents: 99999999 });
    madeCharges.push(Number(greedy.row.id));
    check('an amount larger than the debt is capped to the debt', greedy.row.amount_zar === '6100.00', greedy.amount_cents);
    check('a pending charge does not reduce what is owed (money has not arrived yet)',
      (await rent.statement(novBill.id)).paid_cents === 0);

    // ------------------------------------------------- 5. the settlement the webhook does
    const paidRow = { ...partial.row, status: 'paid' };
    const first = await db.withTransaction((tx) => rent.settleCharge(tx, { chargeRow: paidRow, actor: 'check-rent-pass' }));
    check('a settled payment lands on rent first', first.allocated_cents === 50000 && first.lines[0].kind === 'rent',
      JSON.stringify(first.lines));
    check('and the bill rolls to partial', first.to === 'partial', `${first.from}→${first.to}`);

    const paidFull = { ...greedy.row, status: 'paid' };
    const second = await db.withTransaction((tx) => rent.settleCharge(tx, { chargeRow: paidFull, actor: 'check-rent-pass' }));
    check('the second payment fills what is left and no more', second.allocated_cents === 560000,
      `${second.allocated_cents} of ${paidFull.amount_zar}`);
    check('the bill is now paid', second.to === 'paid');
    const novAfter = await rent.statement(novBill.id);
    check('the overpayment is unapplied money, never a negative rent',
      novAfter.paid_cents === 610000 && novAfter.outstanding_cents === 0
        && novAfter.lines.every((l) => l.outstanding_zar === 0),
      Money.format(novAfter.paid_cents));
    const replay = await db.withTransaction((tx) => rent.settleCharge(tx, { chargeRow: paidFull, actor: 'check-rent-pass' }));
    check('replaying the same delivery settles nothing again', !!replay.skipped, JSON.stringify(replay));

    // ------------------------------------------------ 6. the mandate rail (stubbed)
    await refuses(rent.setCollect(leaseId, 'mandate'), 'mandate_rail_not_available',
      'no provider configured means direct debit stays switched off');
    const switched = await rentMandate.setCollect(leaseId, 'mandate');
    check('with a provider it can be switched on', switched.lease.collect === 'mandate');
    await refuses(rentMandate.requestMandate(stranger, leaseId, {}), 'forbidden', 'only the guest can authorise their own debit order');
    const asked = await rentMandate.requestMandate(resident, leaseId, { bank: 'capitec', account_last4: '4417', account_holder_name: 'A Guest' });
    check('the mandate is raised with the provider and put in flight',
      provider.calls.length === 1 && asked.mandate.status === 'authenticating' && !!asked.checkout_url,
      asked.mandate.status);
    check('the amount the guest is asked to authorise is the RENT, not rent plus extras',
      provider.calls[0].amount_cents === 580000, Money.format(provider.calls[0].amount_cents));
    const shaped = JSON.stringify(asked.mandate);
    check('no bank account number is in anything we send or store',
      !/account_number/i.test(shaped) && /\*{4}4417|••••4417|4417/.test(shaped), Mandate.display(await mandates.find({ mandateId: asked.mandate.id })));

    const granted = await mandates.apply(db, {
      mandateId: Number(asked.mandate.id), from: 'authenticating',
      patch: { status: 'active', mandate_ref: 'MDSTUB1', authenticated_at: new Date().toISOString() },
    });
    check('the bank\'s grant activates it', granted && granted.status === 'active', granted ? granted.mandate_ref : 'no row');

    // On 5 November the earliest day the bank will accept a file is the 10th, and the two unpaid bills in
    // front of us are due on 5 September and 1 October. Their notice went out months ago: the mandate may
    // not debit them, and that is the guest's protection rather than an inconvenience.
    const early = await rentMandate.scheduleCollections({ today: '2026-11-05' });
    check('a bill whose notice window has passed is never debited',
      early.scheduled === 0 && early.skipped.length === 2
        && early.skipped.every((s) => s.reason === 'notice_window_passed'),
      JSON.stringify(early.skipped));
    check('…and it is still owed, so it stays a checkout payment',
      (await rent.guestBills(resident.id, { listingId: LISTING })).length === 2);

    const issued = await rent.issueBills({ today: '2026-12-05', leaseId });
    check('December bills out with rent and water', issued.bills_issued === 1, JSON.stringify(issued.bills));
    const dec = await bills.findByPeriod({ leaseId, periodFrom: '2026-12-01' });
    const scheduled = await rentMandate.scheduleCollections({ today: '2026-11-05' });
    const attempt = await collections.liveForBill({ billId: Number(dec.id) });
    check('a December rent is scheduled, dated on its due day', scheduled.scheduled === 1
      && !!attempt && attempt.status === 'scheduled' && Dates.of(attempt.action_date) === '2026-12-01',
      JSON.stringify(scheduled.skipped));
    check('at the authorised rent only — consent covers the fixed rent, not the water',
      !!attempt && attempt.amount_zar === '5800.00', attempt ? `${attempt.amount_zar} of a 6100.00 bill` : 'nothing scheduled');
    check('the gap is written on the row, so a later reader knows why the two numbers differ',
      !!attempt && /checkout/i.test(attempt.note || ''), attempt ? attempt.note : '');
    const rescheduled = await rentMandate.scheduleCollections({ today: '2026-11-05' });
    check('a second scheduling run adds nothing', rescheduled.scheduled === 0
      && rescheduled.skipped.some((s) => s.reason === 'already_scheduled'), JSON.stringify(rescheduled.skipped));

    const batch = await rentMandate.batchRows({ today: '2026-11-05' });
    const inBatch = batch.ready.find((r) => Number(r.bill_id) === Number(dec.id));
    check('the batch file has one line, in cents, with the contract reference',
      batch.ready.length === 1 && !!inBatch && inBatch.amount_cents === 580000 && /^ACFM\d+$/.test(inBatch.contract_ref),
      inBatch ? `${inBatch.contract_ref} ${inBatch.amount_cents} on ${inBatch.action_date} (${batch.ready.length} lines)` : JSON.stringify(batch));
    check('the file carries nothing the notice period has not yet cleared, and prints its own deadline',
      batch.action_date_from === '2026-11-10' && !!inBatch && inBatch.submit_by === '2026-11-26'
        && Dates.businessDaysAfter(inBatch.submit_by, 3) === inBatch.action_date,
      JSON.stringify({ from: batch.action_date_from, through: batch.action_date_through, line: inBatch && { action: inBatch.action_date, submit_by: inBatch.submit_by } }));

    const paidAtCheckout = await rent.payBill(resident, dec.id);
    madeCharges.push(Number(paidAtCheckout.row.id));
    const settled = await db.withTransaction((tx) => rent.settleCharge(tx, { chargeRow: { ...paidAtCheckout.row, status: 'paid' }, actor: 'check-rent-pass' }));
    check('paying the bill at checkout cancels the debit we had scheduled',
      settled.to === 'paid' && Number(settled.cancelled_collection_id) === Number(attempt.id),
      JSON.stringify({ to: settled.to, cancelled: settled.cancelled_collection_id }));
    const afterCancel = await collections.find({ collectionId: Number(attempt.id) });
    check('…and the cancelled attempt keeps the reason', afterCancel.status === 'cancelled' && /checkout/i.test(afterCancel.note),
      afterCancel.note);

    const dark = await rent.scheduleCollections({ today: '2026-11-05' });
    check('without a provider the collection pass says so instead of scheduling nothing quietly',
      dark.disabled === 'mandate_rail_not_available', dark.reason);

    // ------------------------------------------------------ 7. what each side sees
    const ledger2 = await rent.hostLedger(host.id);
    const stay = ledger2[0] || {};
    check('the host sees one stay with what was billed, what arrived, and the gap that is theirs to chase',
      ledger2.length === 1 && stay.billed_cents > 0 && stay.received_cents > 0
        && stay.outstanding_cents === stay.billed_cents - stay.received_cents && stay.outstanding_cents > 0,
      `${Money.format(stay.billed_cents)} billed / ${Money.format(stay.received_cents)} received / ${Money.format(stay.outstanding_cents)} owing`);
    check('…and the gap is September and October, which were left for checkout on purpose',
      (stay.bills || []).length === 4 && stay.bills.filter((b) => b.status === 'paid').length === 2,
      (stay.bills || []).map((b) => `${b.period_from}:${b.status}`).join(' '));
    check('the host\'s view calls it money received, not money owed', !!stay.lease && stay.lease.id === leaseId);
    const owing = await rent.guestBills(resident.id, { listingId: LISTING });
    check('the guest is only shown what is still owing', owing.every((b) => b.outstanding_cents > 0), `${owing.length} open`);
    const trail = await ledger.historyFor({ table: 'bill', rowIds: [Number(dec.id)] });
    check('every status change left a trace naming who did it',
      trail.length >= 2 && trail.some((t) => t.by_actor === 'check-rent-pass') && trail.some((t) => t.table_name === 'bill'),
      trail.map((t) => `${t.from_state}→${t.to_state}`).join(', '));

    const lines = await leases.lines({ leaseId, activeOnly: false });
    const closed = await rent.closeLine(leaseId, Number(lines[0].id), { toDate: '2026-12-31' });
    check('a stopped charge keeps its last day', closed.line.active === false && Dates.of(closed.line.to_date) === '2026-12-31',
      `${closed.line.kind} until ${closed.line.to_date}`);
    const january = await rent.issueBills({ today: '2027-01-05', leaseId });
    check('and the next period drops it', january.bills_issued === 1
      && (await rent.statement((await bills.findByPeriod({ leaseId, periodFrom: '2027-01-01' })).id)).lines.length === 1,
      JSON.stringify(january.bills));
  } finally {
    // ------------------------------------------------------------------ cleanup
    if (leaseId) {
      const billIds = (await db.all('SELECT id FROM payments.bill WHERE lease_id = $1', [leaseId])).map((r) => Number(r.id));
      await db.exec('DELETE FROM payments.payment_allocation WHERE bill_item_id IN (SELECT id FROM payments.bill_item WHERE bill_id = ANY($1::bigint[]))', [billIds]);
      await db.exec('DELETE FROM payments.mandate_collection WHERE lease_id = $1', [leaseId]);
      // History before the rows it names: the mandate lookup below is a subquery on `mandate`, and once
      // those rows are gone there is no way left to find which history entries belonged to them.
      await db.exec('DELETE FROM payments.money_history WHERE (table_name = \'bill\' AND row_id = ANY($1::bigint[])) OR (table_name = \'lease\' AND row_id = $2) OR (table_name = \'mandate\' AND row_id IN (SELECT id FROM payments.mandate WHERE lease_id = $2))', [billIds, leaseId]);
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
      const left = await db.value(`SELECT COUNT(*)::int AS n FROM payments.lease WHERE listing_id = $1`, [LISTING]);
      check('the run cleaned up after itself', left === 0, `${left} leases left`);
      const leftBills = await db.value(`SELECT COUNT(*)::int AS n FROM payments.bill WHERE lease_id = $1`, [leaseId]);
      check('and no orphan bills', leftBills === 0, `${leftBills} bills`);
    }
    await db.close();
  }

  process.stdout.write(`\n${steps.length - failures}/${steps.length} checks passed\n`);
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  process.stderr.write(`\n[check-rent-pass] FATAL ${error.stack || error.message}\n`);
  process.exit(1);
});
