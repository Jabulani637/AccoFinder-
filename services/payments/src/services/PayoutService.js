'use strict';
const crypto = require('crypto');
const { Payout } = require('../models/Payout');
const { Charge } = require('../models/Charge');
const { Money } = require('../core/Money');
const { HttpError } = require('../core/HttpError');
const { Validators } = require('../core/Validators');

/**
 * PayoutService — money OUT (CONTRACTS §8.4):
 *
 *   POST /internal/payouts {user_id, amount_zar, note}   (landlord → provider, less fee)
 *
 * The 10 % platform commission (`CF_PLATFORM_FEE_PCT`) is applied HERE, once, in integer
 * cents: the stored `amount_zar` is the GROSS the landlord's job cost, and the note
 * carries the gross/fee/net trail so the ledger reads like an invoice. Consumers get the
 * same numbers as data on the outbox event rather than having to parse prose.
 *
 * Like charges, only WebhookService moves `payout.status`. A live Paystack transfer also
 * needs bank details we do not store (identity is the account service's job, and bank
 * details are not in it): without them the payout stays `pending` and the response says
 * what is missing, instead of failing — that is the degrade ARCHITECTURE §9 asks for.
 */
class PayoutService {
  constructor({ db, config, logger, gateway, payouts, ledger, identity }) {
    this.db = db;
    this.config = config;
    this.logger = logger.child ? logger.child('payout') : logger;
    this.gateway = gateway;
    this.payouts = payouts;
    this.ledger = ledger;
    this.identity = identity;
  }

  /** Deterministic per payout: a retry of the same payout re-uses the transfer reference. */
  static referenceFor(id) {
    const salt = crypto.createHash('sha1').update(`payout:${id}`).digest('hex');
    return `CFPO${id}${salt.slice(0, 8).toUpperCase()}`;
  }

  static actorOf(actor) {
    if (!actor) return 'system';
    if (typeof actor === 'string') return actor.slice(0, 60);
    const id = Number(actor.id || actor.user_id);
    return Number.isFinite(id) ? `user:${id}` : 'system';
  }

  shape(row) {
    const json = Payout.fromRow(row);
    if (json) json.gross_cents = Money.centsOf(row.amount_zar);
    return json;
  }

  /**
   * Create a payout (row + money_history + outbox in one transaction), then try to hand
   * it to the gateway OUTSIDE that transaction. The row is `pending` either way.
   */
  async create(input = {}, { actor = 'service:peer' } = {}) {
    const { values, errors } = Validators.internalPayout(input || {});
    if (Object.keys(errors).length) throw HttpError.validation('Check the highlighted fields', errors);

    const grossCents = values.amount_cents;
    const split = Payout.split({
      grossCents,
      feePct: this.config.platformFeePct,
      request_id: values.request_id,
      note: values.note,
    });

    const row = await this.db.withTransaction(async (tx) => {
      const created = await this.payouts.insert(tx, {
        userId: values.user_id,
        amountCents: grossCents,
        note: split.note,
      });
      await this.ledger.insertHistory(tx, {
        table: 'payout', rowId: Number(created.id), fromState: null, toState: 'pending', actor,
      });
      await this.ledger.insertEvent(tx, {
        type: 'payout.created',
        actor,
        payload: PayoutService.eventPayload(created, { trail: split.trail, actor, request_id: values.request_id }),
      });
      return created;
    });

    this.logger.info(`payout #${row.id} created user=${values.user_id} gross=${Money.sql(grossCents)} fee=${Money.sql(split.fee_cents)} net=${Money.sql(split.net_cents)} by=${actor}`);

    if (!values.initiate) {
      return { payout: this.shape(row), net_cents: split.net_cents, trail: split.trail, gateway: { ok: true, skipped: true } };
    }
    const attempt = await this.initiate(row, { actor, bank: values.bank, netCents: split.net_cents });
    return {
      payout: this.shape(attempt.row || row),
      net_cents: split.net_cents,
      trail: split.trail,
      gateway: { ok: attempt.ok, ...(attempt.problem ? { problem: attempt.problem, code: attempt.code } : {}) },
    };
  }

  /**
   * The payout a paid invoice funds: the provider's share of money that has actually arrived.
   *
   * Called by `WebhookService` inside the `charge.success` delivery's own transaction, which is the only
   * place it belongs. Outside it, the platform would have spent money it had not yet received — the host's
   * card payment settling and the provider's transfer queueing are one fact to the ledger or they are a
   * window in which AccoFinder owes somebody money it does not have.
   *
   * Three rules decide everything here:
   *
   *   • **the payee comes from the charge, never from a foreign table.** `receipt.meta.provider_user_id`
   *     is the number the caller posted with `POST /internal/charges`; payments does not read
   *     `maintenance.*`, so a job that was reassigned after the invoice was raised cannot move the money
   *     to somebody else behind the host's back. No payee recorded → nothing is paid out, and the reason
   *     is logged, because a silent skip is how a provider ends up owed and unpaid.
   *   • **the fee is the one the charge already recorded**, via `Payout.fromChargeFee`, never a fresh
   *     `Money.split()` of `CF_PLATFORM_FEE_PCT`. Re-cutting a settled payment at today's percentage would
   *     apply the commission twice over — once to the amount the host was charged, once to the amount the
   *     provider is paid — and the two would disagree the moment an operator changed the setting.
   *   • **one payout per charge**, by `charge_id`. The insert says `ON CONFLICT DO NOTHING` and the read
   *     comes first, so a webhook redelivery reports what exists instead of creating a second transfer.
   *
   * The transfer is NOT initiated here: a gateway call inside the delivery transaction would hold row
   * locks across the network, and `create()` has the same rule for the same reason. The row sits `pending`
   * with no `gateway_ref`, which is exactly what `awaitingInitiation` / `POST /internal/payouts/:id/initiate`
   * are for.
   *
   * @returns {Promise<{created:boolean, already:boolean, row:object|null, payee_user_id:number|null,
   *          net_cents:number|null, trail:object|null, skipped:string|null}>}
   */
  async createFromCharge(target, { chargeRow, actor = 'webhook' }) {
    const chargeId = Number(chargeRow && chargeRow.id);
    if (!chargeId) return PayoutService.noPayout('a charge row with no id', null);
    if (chargeRow.kind !== 'invoice') {
      return PayoutService.noPayout(`charge #${chargeId} is "${chargeRow.kind}", not an invoice`, null);
    }

    const existing = await this.payouts.findByCharge({ chargeId, target });
    if (existing) {
      return PayoutService.payoutOf(existing, { already: true });
    }

    const meta = Charge.metaOfJson(chargeRow);
    const payeeId = Validators.positiveId(meta.provider_user_id);
    if (!payeeId) {
      this.logger.error(
        `paid invoice #${chargeId} names no provider_user_id in its receipt meta — nothing was paid out. `
        + 'Raise it with POST /internal/payouts once the payee is known.'
      );
      return PayoutService.noPayout(`charge #${chargeId} records no provider_user_id in its receipt meta`, null);
    }

    const grossCents = Money.centsOf(chargeRow.amount_zar);
    const split = Payout.fromChargeFee({
      fee: Charge.feeOfJson(chargeRow),
      grossCents,
      request_id: chargeRow.request_id === null || chargeRow.request_id === undefined ? null : Number(chargeRow.request_id),
      note: meta.note ? String(meta.note) : `invoice paid by user ${chargeRow.user_id}`,
    });
    if (!split) {
      this.logger.error(
        `paid invoice #${chargeId} carries no usable platform-fee trail — nothing was paid out to user ${payeeId}`
      );
      return PayoutService.noPayout(`charge #${chargeId} has no fee trail its numbers agree with`, payeeId);
    }

    const row = await this.payouts.insert(target, {
      userId: payeeId,
      amountCents: grossCents,
      note: split.note,
      chargeId,
    });
    if (!row) {
      // The unique index won a race with an earlier delivery of the same payment.
      return PayoutService.payoutOf(await this.payouts.findByCharge({ chargeId, target }), { already: true });
    }
    await this.ledger.insertHistory(target, {
      table: 'payout', rowId: Number(row.id), fromState: null, toState: 'pending', actor,
    });
    await this.ledger.insertEvent(target, {
      type: 'payout.created',
      actor,
      payload: PayoutService.eventPayload(row, {
        trail: split.trail,
        actor,
        request_id: chargeRow.request_id === null || chargeRow.request_id === undefined ? null : Number(chargeRow.request_id),
      }),
    });
    this.logger.info(
      `invoice #${chargeId} paid out: payout #${row.id} to user ${payeeId} `
      + `gross=${Money.sql(grossCents)} fee=${Money.sql(split.fee_cents)} net=${Money.sql(split.net_cents)} by=${actor}`
    );
    return { created: true, already: false, row, payee_user_id: payeeId, net_cents: split.net_cents, trail: split.trail, skipped: null };
  }

  static noPayout(skipped, payeeUserId) {
    return { created: false, already: false, row: null, payee_user_id: payeeUserId, net_cents: null, trail: null, skipped };
  }

  /** An existing payout row reported back in `createFromCharge`'s shape — the trail is parsed, never recomputed. */
  static payoutOf(row, { already = true } = {}) {
    if (!row) return PayoutService.noPayout('the payout row disappeared under us', null);
    const trail = Payout.feeFromNote(row.note);
    return {
      created: false,
      already,
      row,
      payee_user_id: Number(row.user_id),
      net_cents: trail ? Money.cents(trail.net_zar) : null,
      trail,
      skipped: null,
    };
  }

  /**
   * Ask the gateway to move the net amount. Returns {ok,row,problem,code} — never
   * throws for an outage, because a failed transfer attempt must not take the caller's
   * request down with it (the row is queued for a retry).
   *
   * The row is read `FOR UPDATE` and held while the gateway is dialled. Two callers that
   * both saw "pending, no reference" used to submit the same transfer twice; now the
   * second blocks on the lock, reads a fresh row after the first commits, and answers
   * `already_initiated`. The lock lasts only as long as the gateway's own timeout.
   */
  async initiate(row, { actor = 'system', bank = {}, netCents = null } = {}) {
    const payoutId = Number(row.id);
    return this.db.withTransaction(async (tx) => {
      const current = await this.payouts.lock({ payoutId, target: tx });
      if (!current) return { ok: false, row, problem: 'payout row disappeared', code: 'not_found' };
      if (current.status !== 'pending') {
        return { ok: false, row: current, problem: `payout #${payoutId} is "${current.status}"`, code: 'not_initiable' };
      }
      if (current.gateway_ref) {
        return { ok: true, row: current, problem: 'transfer already initiated; waiting for the gateway to confirm it', code: 'already_initiated' };
      }

      if (this.gateway.breaker && !this.gateway.breaker.available) {
        const problem = `gateway breaker is open (${this.gateway.breaker.lastProblem || 'recent failures'})`;
        this.logger.warn(`payout initiation skipped payout=${payoutId} ${problem}`);
        return { ok: false, row: current, problem, code: 'gateway_circuit_open' };
      }

      const trail = Payout.feeFromNote(current.note);
      const amountCents = netCents !== null
        ? Money.round(Number(netCents))
        : (trail ? Money.cents(trail.net_zar) : Money.centsOf(current.amount_zar));
      const reference = PayoutService.referenceFor(payoutId);

      try {
        const result = await this.gateway.initiatePayout({
          payout: current,
          amountCents,
          reference,
          bank: { ...bank, account_name: bank.account_name || this.identity.displayName(await this.identity.user(current.user_id), current.user_id) },
        });
        const attached = await this.payouts.attachGatewayRef(tx, {
          payoutId,
          gatewayRef: result.transfer_ref || reference,
          bankRef: result.bank_ref || null,
        });
        this.logger.info(`payout #${payoutId} handed to ${this.gateway.name} ref=${result.transfer_ref || reference} net=${Money.sql(amountCents)}`);
        return { ok: true, row: attached || current, reference: result.transfer_ref || reference };
      } catch (err) {
        const code = err.code || 'gateway_unavailable';
        const problem = `${err.code ? `${err.code}: ` : ''}${err.message || 'the gateway refused the transfer'}`;
        // Not an error response: the payout stays queued and the caller is told what to do.
        this.logger.error(`payout #${payoutId} initiation failed: ${problem}`);
        return { ok: false, row: current, problem, code, reference };
      }
    });
  }

  /** POST /internal/payouts/:id/initiate — the DB-backed retry (missing details/outage). */
  async initiateExisting(rawId, { actor = 'service:peer' } = {}) {
    const payoutId = Validators.positiveId(rawId);
    if (!payoutId) throw HttpError.notFound('No such payout');
    const row = await this.payouts.find({ payoutId });
    if (!row) throw HttpError.notFound('No such payout');
    const attempt = await this.initiate(row, { actor });
    return {
      payout: this.shape(attempt.row || row),
      initiated: attempt.ok,
      ...(attempt.problem ? { problem: attempt.problem, code: attempt.code } : {}),
    };
  }

  /** Payouts still waiting to be handed to the gateway — worker/ops view. */
  async queue({ limit = 20 } = {}) {
    const rows = await this.payouts.awaitingInitiation({ limit });
    return rows.map((r) => this.shape(r));
  }

  async listForUser(userId, { statuses = [], limit = 30 } = {}) {
    const rows = await this.payouts.listForUser({ userId, statuses, limit });
    return rows.map((r) => this.shape(r));
  }

  async search(query = {}) {
    const { values } = Validators.payoutQuery(query);
    const rows = await this.payouts.search({
      userId: values.userId, statuses: values.statuses, chargeId: values.chargeId, limit: values.limit,
    });
    return rows.map((r) => this.shape(r));
  }

  async summary(userId) {
    return this.payouts.summary(userId);
  }

  /**
   * `payout.completed` (CONTRACTS §5) carries the commission split as DATA, so the
   * provider portal can render "R1 000.00 paid out, R100.00 platform fee" without
   * reading a text note.
   *
   * `charge_id` is on the event for the same reason it is on the row: a consumer that has to answer "which
   * of my jobs is this money for, and what did the platform keep" should be able to do it from the feed,
   * without a round trip back to the ledger.
   */
  static eventPayload(row, { trail = null, actor = null, request_id: requestId = null, status = null, gateway_ref: gatewayRef = null } = {}) {
    const json = Payout.fromRow(row) || {};
    return {
      payout_id: json.id,
      user_id: json.user_id,
      charge_id: json.charge_id === undefined ? null : json.charge_id,
      amount_zar: json.amount_zar,
      currency: 'ZAR',
      status: status || json.status,
      net_zar: trail ? Money.decimal(Money.cents(trail.net_zar)) : json.amount_zar,
      request_id: requestId,
      bank_ref: gatewayRef || json.bank_ref,
      gateway_ref: gatewayRef || json.gateway_ref,
      fee: trail || json.fee || null,
      actor,
      money_state: `payout.${status || json.status}`,
    };
  }
}

module.exports = { PayoutService };
