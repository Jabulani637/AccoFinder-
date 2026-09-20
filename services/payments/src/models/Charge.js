'use strict';
const { StateMachine } = require('./StateMachine');
const { Money } = require('../core/Money');

/**
 * Charge — money IN, as a data class: the §5 state machine, the kind rules and the
 * ZAR/platform-fee maths. No SQL here (that is ChargeRepo) and no HTTP (that is the
 * controller); this is the single definition of "what a charge may do next".
 *
 * Kinds (CONTRACTS §8.4 + §4): `application_fee` (seeker → platform at apply time),
 * `deposit` (seeker → held for the landlord, refundable), `plan` (landlord → platform
 * subscription, price always taken from the `plan` table), `invoice` (landlord →
 * provider job, the only commission-bearing kind), `usage` (landlord → platform for
 * premium email/SMS metered by services/notify).
 *
 * Platform fee (CF_PLATFORM_FEE_PCT, default 10 %): `charge` has no fee column and the
 * schema is not ours to redesign, so the split is recorded inside the existing
 * `receipt` JSONB under `fee` — same place the sanitised gateway answer goes — and
 * published on every outbox event, so portal/provider/web can render the breakdown
 * without re-deriving it.
 */
class Charge {
  /** @returns {StateMachine} pending → auth → paid | failed; paid → refunded */
  static get machine() {
    if (!Charge._machine) {
      Charge._machine = new StateMachine({
        name: 'charge',
        label: 'Charge',
        states: ['pending', 'auth', 'paid', 'failed', 'refunded'],
        edges: {
          pending: ['auth', 'failed'],
          auth: ['paid', 'failed'],
          paid: ['refunded'],
          failed: [],
          refunded: [],
        },
      });
    }
    return Charge._machine;
  }

  static get KINDS() {
    return ['application_fee', 'deposit', 'plan', 'invoice', 'usage'];
  }

  static get STATUSES() {
    return Charge.machine.states;
  }

  /** Which kinds pay the platform a commission on what flows through us. */
  static feePolicy(kind) {
    if (kind === 'invoice') return 'commission';
    if (Charge.KINDS.includes(kind)) return 'none';
    return null;
  }

  static isKind(value) {
    return Charge.KINDS.includes(String(value));
  }

  /** Human label for the billing page + receipts. */
  static kindLabel(kind) {
    return {
      application_fee: 'Application fee',
      deposit: 'Security deposit',
      plan: 'Landlord plan',
      invoice: 'Provider job invoice',
      usage: 'Premium email/SMS usage',
    }[String(kind)] || String(kind || 'Charge');
  }

  /**
   * @returns {null|{pct:number, policy:string, gross_zar:string, platform_fee_zar:string,
   *          net_zar:string, platform_revenue_zar:string}} exact decimal strings, cents maths
   */
  static feeOf(kind, amountCents, feePct) {
    const policy = Charge.feePolicy(kind);
    if (!policy) return null;
    const gross = Money.round(Number(amountCents) || 0);
    if (policy === 'commission') {
      const { fee_cents: fee, net_cents: net } = Money.split(gross, feePct);
      return {
        pct: Number(feePct) || 0,
        policy,
        gross_zar: Money.sql(gross),
        platform_fee_zar: Money.sql(fee),
        net_zar: Money.sql(net),
        platform_revenue_zar: Money.sql(fee),
      };
    }
    // No commission: the platform is the payee (a deposit is held, not earned).
    return {
      pct: Number(feePct) || 0,
      policy,
      gross_zar: Money.sql(gross),
      platform_fee_zar: Money.sql(0),
      net_zar: Money.sql(gross),
      platform_revenue_zar: Money.sql(kind === 'deposit' ? 0 : gross),
    };
  }

  /**
   * Build the receipt JSONB payload we persist at creation time.
   * `receipt` is the schema's bagged-JSON column: `meta` = caller's plain ids,
   * `fee` = the platform split, `initiation` = what the gateway handed back.
   */
  static receiptOf({ kind, amountCents, feePct, meta = {}, initiation = null, error = null }) {
    const receipt = { meta: Charge.cleanMeta(meta) };
    const fee = Charge.feeOf(kind, amountCents, feePct);
    if (fee) receipt.fee = fee;
    if (initiation) {
      receipt.initiation = {
        at: new Date().toISOString(),
        gateway: initiation.gateway || '',
        reference: initiation.reference || '',
        checkout_url: initiation.checkout_url || null,
        customer_ref: initiation.customer_ref || null,
      };
    }
    if (error) {
      receipt.gateway_error = { at: new Date().toISOString(), message: String(error).slice(0, 300) };
    }
    return receipt;
  }

  /** Metadata stays small and JSON-safe: plain scalars only, 12 keys max. */
  static cleanMeta(meta = {}) {
    const out = {};
    for (const [key, value] of Object.entries(meta || {}).slice(0, 12)) {
      if (!/^[a-z][a-z0-9_]{0,30}$/i.test(key)) continue;
      if (value === null || value === undefined) continue;
      const type = typeof value;
      if (type === 'number' || type === 'boolean') out[key] = value;
      else if (type === 'string') out[key] = value.slice(0, 240);
      else out[key] = String(value).slice(0, 240);
    }
    return out;
  }

  // ------------------------------------------------------------------- shaping

  /** pg row → API/JSON shape (NUMERIC strings stay exact, ids stay plain). */
  static fromRow(row) {
    if (!row) return null;
    const cents = Money.centsOf(row.amount_zar);
    return {
      id: Number(row.id),
      user_id: Number(row.user_id),
      kind: row.kind,
      kind_label: Charge.kindLabel(row.kind),
      listing_id: row.listing_id === null || row.listing_id === undefined ? null : Number(row.listing_id),
      request_id: row.request_id === null || row.request_id === undefined ? null : Number(row.request_id),
      amount_zar: Money.decimal(cents),
      currency: 'ZAR',
      status: row.status,
      gateway_ref: row.gateway_ref || null,
      checkout_url: Charge.checkoutUrlOf(row),
      paid: row.status === 'paid',
      refundable: row.status === 'paid',
      can_pay: row.status === 'pending' || row.status === 'auth',
      next_states: Charge.machine.nextStates(row.status),
      // These three helpers take the ROW (they unwrap `row.receipt` themselves); passing
      // `row.receipt` here silently zeroed the fee split on every API shape and outbox event.
      fee: Charge.feeOfJson(row),
      meta: Charge.metaOfJson(row),
      gateway_error: Charge.gatewayErrorOfJson(row),
      created_at: Charge.iso(row.created_at),
      updated_at: Charge.iso(row.updated_at),
    };
  }

  /** The stored receipt (JSONB) may be null / partial — every reader copes. */
  static receiptOfJson(row) {
    const value = row && row.receipt;
    if (!value || typeof value !== 'object') return {};
    return value;
  }

  static checkoutUrlOf(row) {
    const receipt = Charge.receiptOfJson(row);
    const initiation = receipt.initiation || {};
    if (initiation.checkout_url) return initiation.checkout_url;
    const gateway = receipt.gateway || {};
    return gateway.authorization_url || null;
  }

  static feeOfJson(row) {
    const receipt = Charge.receiptOfJson(row);
    return receipt.fee || null;
  }

  static metaOfJson(row) {
    const receipt = Charge.receiptOfJson(row);
    return receipt.meta || {};
  }

  static gatewayErrorOfJson(row) {
    const receipt = Charge.receiptOfJson(row);
    return receipt.gateway_error ? receipt.gateway_error.message : null;
  }

  static iso(value) {
    if (!value) return null;
    const d = value instanceof Date ? value : new Date(value);
    return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
  }

  /** "R 199.00 · Provider job invoice" — the one-line description used on the stub page. */
  static describe(row) {
    const shape = typeof row === 'object' ? row : null;
    const cents = shape ? Money.centsOf(shape.amount_zar) : Number(row);
    return `${Money.format(cents)} · ${Charge.kindLabel(shape ? shape.kind : '')}`;
  }
}

module.exports = { Charge };
