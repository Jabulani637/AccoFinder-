'use strict';
/**
 * check-job-payout.js — the whole §51 claim, end to end, against the dev Postgres:
 *
 *   a host's job invoice is raised → the host pays it → the platform's commission is carved out →
 *   the provider's transfer is funded by that payment → both portals can read the trail back.
 *
 * Nothing here is mocked except the gateway (the stub, as in every other check) and the identity peer
 * (read from `account.users` in this same database, so the run proves the money path rather than
 * whether PHP is listening on 8000). The charge is raised through `Validators.internalCharge` and
 * `ChargeService.create` exactly as `POST /internal/charges` does it when the host's portal asks, and
 * the payment arrives through `WebhookService.ingest` — the same entry point the gateway's POST hits —
 * because a payout that only exists when a hand-written repository method is called is a payout that
 * never happens in production.
 *
 * The three numbers are DERIVED from `config.platformFeePct` rather than hard-coded: this script
 * asserting "10%" would be asserting a fact about `.env`, not about the split, and an operator who
 * sets 7.5% would get a red run for a correct build.
 *
 * It is NOT rolled back, so every row hangs off two sentinel job ids (999007 / 999008) and it deletes
 * what it made at the end, in FK order, and fails if any of it survives. Run it with
 * `node scripts/check-job-payout.js`.
 *
 * The two cases that are deliberately tested as broken outcomes are the ones the provider page has to
 * name: a redelivered payment that must not pay the provider twice, and a paid invoice that names no
 * payee (`payee_missing`), where the platform has taken its fee and owes somebody money.
 */
const { Config } = require('../src/core/Config');
const { Logger } = require('../src/core/Logger');
const { Db } = require('../src/core/Db');
const { Money } = require('../src/core/Money');
const { Validators } = require('../src/core/Validators');
const { StubGateway } = require('../src/gateways/StubGateway');
const { ChargeRepo } = require('../src/repositories/ChargeRepo');
const { PayoutRepo } = require('../src/repositories/PayoutRepo');
const { LedgerRepo } = require('../src/repositories/LedgerRepo');
const { PayerRepo } = require('../src/repositories/PayerRepo');
const { ChargeService } = require('../src/services/ChargeService');
const { PayoutService } = require('../src/services/PayoutService');
const { WebhookService } = require('../src/services/WebhookService');

const JOB = 999007;
const NO_PAYEE_JOB = 999008;
const GROSS_CENTS = 185000;
const ACTOR = 'check-job-payout';

const steps = [];
let failures = 0;

function check(label, ok, detail = '') {
  steps.push({ label, ok: !!ok, detail });
  if (!ok) failures += 1;
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `  — ${detail}` : ''}\n`);
}

/**
 * The delivery report is {changes:[{table,id,from,to}]} — one entry PER HOP, because §5 walks
 * pending → auth → paid rather than teleporting a charge to its answer. So "did this delivery pay the
 * charge" asks whether any hop landed on `paid`, and the payout is matched by its own table name.
 */
function changed(delivery, table) {
  return (delivery.changes || []).find((c) => c.table === table) || null;
}

function hasHop(delivery, table, to) {
  return (delivery.changes || []).some((c) => c.table === table && c.to === to);
}

async function main() {
  const config = new Config();
  const logger = new Logger('check-job-payout', 'error');
  const db = new Db(config, logger);

  if (!config.stubGatewayActive()) {
    process.stderr.write(
      `\n[check-job-payout] refused: the gateway resolves to "${config.resolveGateway()}", not the stub.\n`
      + 'This script feeds a stub webhook delivery, so against a live gateway it would be paying out a real transfer.\n',
    );
    process.exit(2);
  }

  // The split this run expects, computed by the same helper the charge uses.
  const pct = Number(config.platformFeePct) || 0;
  const split = Money.split(GROSS_CENTS, pct);
  const GROSS = Money.sql(GROSS_CENTS);
  const FEE = Money.sql(split.fee_cents);
  const NET = Money.sql(split.net_cents);

  const charges = new ChargeRepo(db);
  const payouts = new PayoutRepo(db);
  const ledger = new LedgerRepo(db);
  const payers = new PayerRepo(db);
  const gateway = new StubGateway({ config, logger });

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
  const payoutSvc = new PayoutService({ db, config, logger, gateway, payouts, ledger, identity });
  // The same collaborator list `server.js` builds, minus the rails this job never touches: no plan is
  // bought here and no rent bill is settled, so a null subscriptions/rent is not a fake path.
  const webhook = new WebhookService({
    db, config, logger, gateway, charges, payouts, subscriptions: null, ledger,
    subscriptionsSvc: null, payoutSvc, notify: null, rent: null,
  });

  const users = await db.all('SELECT id FROM account.users ORDER BY id LIMIT 2');
  if (users.length < 2) throw new Error('this database needs at least two account.users rows (host and provider)');
  const host = Number(users[0].id);
  const provider = Number(users[1].id);

  const madeCharges = [];
  const madePayouts = [];
  const eventIds = [];
  let finalPayoutStatus = '';

  // The delivery report says which event id got recorded, so cleanup can name them exactly instead of
  // guessing what the stub would have called it.
  const eventIdOf = (body) => gateway.normalizeEvent(body).event_id;

  try {
    // ------------------------------------------------ 1. the host's portal raises the bill
    const { values, errors } = Validators.internalCharge({
      user_id: host,
      kind: 'invoice',
      amount_zar: GROSS,
      request_id: JOB,
      listing_id: 9,
      metadata: { provider_user_id: provider, job_title: 'Kitchen tap leaking' },
      note: 'Kitchen tap leaking',
      initiate: false,
    });
    check('the invoice the host portal sends validates', Object.keys(errors).length === 0, JSON.stringify(errors));
    check('and its payee survives the metadata filter', Number(values.meta.provider_user_id) === provider, JSON.stringify(values.meta));

    const raised = await chargeSvc.create({
      userId: values.user_id, kind: values.kind, amountCents: values.amount_cents,
      listingId: values.listing_id, requestId: values.request_id, meta: values.meta,
      actor: ACTOR, initiate: false,
    });
    const chargeId = Number(raised.charge.id);
    madeCharges.push(chargeId);
    check('the bill is a pending charge on the host', raised.charge.status === 'pending' && Number(raised.charge.user_id) === host, `charge #${chargeId}`);
    check('…joined to the job by request_id, which is the only link provider has',
      Number(raised.charge.request_id) === JOB, String(raised.charge.request_id));
    check('the fee is carved OUT of the bill rather than added on top',
      raised.charge.fee && raised.charge.fee.policy === 'commission'
        && raised.charge.fee.gross_zar === GROSS && raised.charge.fee.platform_fee_zar === FEE && raised.charge.fee.net_zar === NET,
      raised.charge.fee ? `${raised.charge.fee.platform_fee_zar} / ${raised.charge.fee.net_zar} at ${raised.charge.fee.pct}%` : 'no fee recorded');
    check('so the host is asked for exactly the agreed amount', String(raised.charge.amount_zar) === String(Money.decimal(GROSS_CENTS)), `${raised.charge.amount_zar} at ${pct}%`);

    // ------------------------------------------------ 2. the host pays, by webhook
    const paidEvent = gateway.chargeEvent({ charge: raised.charge, outcome: 'success' });
    eventIds.push(eventIdOf(paidEvent));
    const delivery = await webhook.ingest({ body: paidEvent, internalTokenMatches: true, actor: ACTOR });
    check('the delivery moves the charge to paid',
      delivery.processed === true && hasHop(delivery, 'charge', 'paid'),
      JSON.stringify(delivery.changes));
    const payoutChange = changed(delivery, 'payout');
    check('…in the same delivery, funds the provider’s payout', !!payoutChange, JSON.stringify(payoutChange || {}));
    if (payoutChange) madePayouts.push(Number(payoutChange.id));

    const payoutRow = await db.one('SELECT * FROM payments.payout WHERE charge_id = $1', [chargeId]);
    check('the payout is one row, and it names the provider — not the host who paid',
      !!payoutRow && Number(payoutRow.user_id) === provider, payoutRow ? `payout #${payoutRow.id} to user ${payoutRow.user_id}` : 'none');
    check('payout.amount_zar stores the GROSS bill, so the ledger and the invoice agree',
      String(payoutRow.amount_zar) === GROSS, String(payoutRow && payoutRow.amount_zar));
    check('the commission trail is written on the note the provider reads back',
      (payoutRow.note || '').includes(`platform fee R${FEE} (${pct}%)`) && (payoutRow.note || '').includes(`net paid R${NET}`),
      payoutRow.note);
    check('it is queued, not sent: the gateway call never happens inside the delivery',
      payoutRow.status === 'pending' && !payoutRow.gateway_ref, `${payoutRow.status} / ${payoutRow.gateway_ref || 'no ref'}`);

    // ------------------------------ 3. a redelivery must not pay the provider twice
    const forged = { ...paidEvent, event_id: 'forged-redelivery-1' };
    eventIds.push('forged-redelivery-1');
    const again = await webhook.ingest({ body: forged, internalTokenMatches: true, actor: ACTOR });
    const stillOne = await db.value('SELECT COUNT(*)::int FROM payments.payout WHERE charge_id = $1', [chargeId]);
    check('a second delivery of the same payment creates no second transfer',
      stillOne === 1 && !changed(again, 'payout') && !!again.skipped,
      `${stillOne} payouts, ${JSON.stringify(again.skipped || again.summary || again.changes)}`);

    // ------------------------------- 4. what the provider portal reads back (§8.4)
    const readCharge = (await chargeSvc.search({ request_id: JOB, kind: 'invoice', limit: '5' }))[0];
    check('provider’s first read finds the invoice by job', !!readCharge && Number(readCharge.id) === chargeId, readCharge ? readCharge.status : 'nothing');
    const readPayout = (await payoutSvc.search({ charge_id: chargeId, limit: '5' }))[0];
    check('provider’s second read finds the transfer by charge', !!readPayout && Number(readPayout.id) === Number(payoutRow.id), readPayout ? readPayout.status : 'nothing');
    check('the shape carries the payee id, which is what lets provider refuse to show a stranger’s transfer',
      Number(readPayout.user_id) === provider, `user_id ${readPayout && readPayout.user_id}`);
    check('and the split parses back to the numbers on the invoice',
      readPayout.fee && readPayout.fee.net_zar === NET && readPayout.fee.platform_fee_zar === FEE,
      JSON.stringify(readPayout.fee));

    // --------------------------------------- 5. the transfer goes out and lands
    const initiated = await payoutSvc.initiateExisting(readPayout.id, { actor: ACTOR });
    // `initiate` hands the money to the gateway and records its reference; the STATUS still only moves
    // on a gateway event (§5), so a queued row that was sent is `pending` with a reference on it.
    check('the queued transfer is handed to the gateway for the NET amount',
      initiated.initiated === true && Number(initiated.payout.id) === Number(readPayout.id) && !!initiated.payout.gateway_ref,
      `${initiated.payout.status} / ${initiated.payout.gateway_ref || initiated.problem || 'no ref'}`);
    check('…and asking twice does not send it twice',
      (await payoutSvc.initiateExisting(readPayout.id, { actor: ACTOR })).problem === 'transfer already initiated; waiting for the gateway to confirm it',
      'second initiation refused');
    const beginEvent = gateway.payoutEvent({ payout: initiated.payout, stage: 'initiated' });
    eventIds.push(eventIdOf(beginEvent));
    const started = await webhook.ingest({ body: beginEvent, internalTokenMatches: true, actor: ACTOR });
    const inTransit = (await payoutSvc.search({ charge_id: chargeId, limit: '5' }))[0];
    finalPayoutStatus = inTransit.status;
    check('the bank’s "we have it" moves the row to in_transit',
      started.processed === true && inTransit.status === 'in_transit', JSON.stringify(started.changes));
    const transferEvent = gateway.payoutEvent({ payout: inTransit, stage: 'success' });
    eventIds.push(eventIdOf(transferEvent));
    const landed = await webhook.ingest({ body: transferEvent, internalTokenMatches: true, actor: ACTOR });
    const after = (await payoutSvc.search({ charge_id: chargeId, limit: '5' }))[0];
    finalPayoutStatus = after.status;
    check('the bank’s answer moves it to paid',
      landed.processed === true && after.status === 'paid', JSON.stringify(landed.changes));
    check('and the reference the provider can quote to their bank is on the row',
      !!(after.bank_ref || after.gateway_ref), `${after.bank_ref || ''} ${after.gateway_ref || ''}`);
    check('the money still shows as the gross bill, with the net in the note the provider reads',
      after.amount_zar === Number(GROSS) && after.fee && after.fee.net_zar === NET, `${after.amount_zar} / net ${after.fee && after.fee.net_zar}`);

    // ------------------------- 6. a paid invoice with no payee names itself honestly
    const orphan = Validators.internalCharge({
      user_id: host, kind: 'invoice', amount_zar: '600.00', request_id: NO_PAYEE_JOB, initiate: false,
    });
    const orphanRaised = await chargeSvc.create({
      userId: orphan.values.user_id, kind: orphan.values.kind, amountCents: orphan.values.amount_cents,
      requestId: orphan.values.request_id, meta: orphan.values.meta, actor: ACTOR, initiate: false,
    });
    const orphanId = Number(orphanRaised.charge.id);
    madeCharges.push(orphanId);
    const orphanEvent = gateway.chargeEvent({ charge: orphanRaised.charge, outcome: 'success' });
    eventIds.push(eventIdOf(orphanEvent));
    const orphanDelivery = await webhook.ingest({ body: orphanEvent, internalTokenMatches: true, actor: ACTOR });
    const orphanPayouts = await db.value('SELECT COUNT(*)::int FROM payments.payout WHERE charge_id = $1', [orphanId]);
    // The error log this delivery writes is the platform telling itself somebody is unpaid; the page must
    // not turn that into a queue, which is why provider has a `payee_missing` state at all.
    check('a paid invoice that names no provider funds nothing and says so',
      orphanDelivery.processed === true && !changed(orphanDelivery, 'payout') && orphanPayouts === 0,
      JSON.stringify({ changes: orphanDelivery.changes, skipped: orphanDelivery.skipped || null }));
    const orphanCharge = (await chargeSvc.search({ request_id: NO_PAYEE_JOB, kind: 'invoice' }))[0];
    check('…while the charge itself is still paid, so provider’s page can print payee_missing',
      orphanCharge && orphanCharge.status === 'paid', orphanCharge ? orphanCharge.status : 'unreadable');

    // --------------------------------------------- 7. the money trail is auditable
    const trail = await ledger.historyFor({ table: 'payout', rowIds: madePayouts, limit: 20 });
    check('every move of the transfer left a trace naming who did it',
      trail.length >= 3 && trail.every((t) => String(t.by_actor).startsWith(ACTOR)),
      trail.map((t) => `${t.from_state}→${t.to_state} by ${t.by_actor}`).join(', '));
    check('the transfer walked pending → in_transit → paid and nothing else',
      ['pending', 'in_transit', 'paid'].join(',') === trail.slice().reverse().map((t) => t.to_state).join(','),
      trail.map((t) => t.to_state).join(','));
    const chargeTrail = await ledger.historyFor({ table: 'charge', rowIds: [chargeId], limit: 20 });
    check('the invoice reached paid once, by the machine’s own hops, and never through a state it does not have',
      chargeTrail.filter((t) => t.to_state === 'paid').length === 1
        && !chargeTrail.some((t) => t.to_state === 'settled'),
      chargeTrail.map((t) => `${t.from_state}→${t.to_state}`).join(', '));
  } finally {
    // ------------------------------------------------------------------- cleanup
    const sentinelCharges = await db.all(
      'SELECT id FROM payments.charge WHERE request_id = ANY($1::bigint[])', [[JOB, NO_PAYEE_JOB]]
    );
    const ids = sentinelCharges.map((r) => Number(r.id));
    const payoutIds = ids.length
      ? (await db.all('SELECT id FROM payments.payout WHERE charge_id = ANY($1::bigint[])', [ids])).map((r) => Number(r.id))
      : [];
    // Compared as TEXT, not cast: `payload->>'charge_id'` is JSONB-as-string and any other outbox row in
    // this database could hold a non-numeric one, which a `::bigint` cast would refuse to parse.
    if (payoutIds.length) {
      await db.exec(`DELETE FROM payments.money_history WHERE table_name = 'payout' AND row_id = ANY($1::bigint[])`, [payoutIds]);
      await db.exec(`DELETE FROM payments.events WHERE payload->>'payout_id' = ANY($1::text[])`, [payoutIds.map(String)]);
    }
    await db.exec('DELETE FROM payments.payout WHERE id = ANY($1::bigint[])', [payoutIds.length ? payoutIds : [0]]);
    if (ids.length) {
      await db.exec(`DELETE FROM payments.money_history WHERE table_name = 'charge' AND row_id = ANY($1::bigint[])`, [ids]);
      await db.exec(`DELETE FROM payments.events WHERE payload->>'charge_id' = ANY($1::text[])`, [ids.map(String)]);
    }
    if (eventIds.length) await db.exec('DELETE FROM payments.gateway_event WHERE event_id = ANY($1::text[])', [eventIds]);
    await db.exec('DELETE FROM payments.charge WHERE id = ANY($1::bigint[])', [ids.length ? ids : [0]]);

    const leftCharges = await db.value('SELECT COUNT(*)::int FROM payments.charge WHERE request_id = ANY($1::bigint[])', [[JOB, NO_PAYEE_JOB]]);
    const leftPayouts = await db.value('SELECT COUNT(*)::int FROM payments.payout WHERE charge_id = ANY($1::bigint[])', [ids.length ? ids : [0]]);
    const leftHistory = await db.value(
      `SELECT COUNT(*)::int FROM payments.money_history
        WHERE (table_name = 'charge' AND row_id = ANY($1::bigint[])) OR (table_name = 'payout' AND row_id = ANY($2::bigint[]))`,
      [ids.length ? ids : [0], payoutIds.length ? payoutIds : [0]]
    );
    const leftEvents = await db.value('SELECT COUNT(*)::int FROM payments.gateway_event WHERE event_id = ANY($1::text[])', [eventIds.length ? eventIds : ['__none__']]);
    check('the run cleaned up after itself',
      leftCharges === 0 && leftPayouts === 0 && leftHistory === 0 && leftEvents === 0,
      `${leftCharges} charges, ${leftPayouts} payouts, ${leftHistory} history rows, ${leftEvents} deliveries left`);
    await db.close();
  }

  process.stdout.write(`\n${steps.length - failures}/${steps.length} checks passed${finalPayoutStatus ? ` (payout ended ${finalPayoutStatus})` : ''}\n`);
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  process.stderr.write(`\n[check-job-payout] FATAL ${error.stack || error.message}\n`);
  process.exit(1);
});
