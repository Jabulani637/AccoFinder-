'use strict';
const { StateMachine } = require('./StateMachine');
const { Money } = require('../core/Money');

/**
 * Charge — money IN, as a data class: the §5 state machine, the kind rules and the
 * ZAR/platform-fee maths. No SQL here (that is ChargeRepo) and no HTTP (that is the
 * controller); this is the single definition of "what a charge may do next".
 *
 * Kinds (CONTRACTS §8.4 + §4): `application_fee` (seeker → platform at apply time),
 * `deposit` (seeker → held for the landlord, refundable), `holding_fee` (seeker → held
 * while an agreed price takes the listing off the market, see
 * docs/hybrid-pricing-brief.md §2), `plan` (landlord → platform subscription, price
 * always taken from the `plan` table), `invoice` (landlord → provider job, the only
 * commission-bearing kind), `usage` (landlord → platform for premium email/SMS metered
 * by services/notify), `rent` (resident → host, settling a lease bill — see
 * docs/rent-payments-brief.md) and `booking_fee` (guest → host for a confirmed stay).
 *
 * Platform fee (CF_PLATFORM_FEE_PCT, default 10 %): `charge` has no fee column and the
 * schema is not ours to redesign, so the split is recorded inside the existing
 * `receipt` JSONB under `fee` — same place the sanitised gateway answer goes — and
 * published on every outbox event, so portal/provider/web can render the breakdown
 * without re-deriving it. There are TWO mechanisms and the kind decides which one applies,
 * because "take a fee on every payment" means opposite things depending on whose money it
 * is: `commission` carves the fee OUT of what the payee receives (a guest's rent payment is
 * exactly their rent; the host settles short), and `surcharge` adds the fee ON TOP of the
 * face amount and shows both lines before anyone confirms (a booking payment; the host still
 * receives the full face). `Charge.collectCents()` is the only place that decides what the
 * gateway is asked for, so the stored amount, the webhook comparison and the receipt cannot
 * disagree about what "the amount" was.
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
    // The same list as payments.charge's `charge_kind_check` (db/schema.sql), in the same
    // order: Validators.kind() builds its rejection message from this array, so a kind the
    // database accepts and this list does not is a charge no caller can ever raise.
    // `holding-fee-kind-consistency.test.js` asserts the two lists agree, item for item.
    return ['application_fee', 'deposit', 'holding_fee', 'plan', 'invoice', 'usage', 'rent', 'booking_fee', 'hosting_fee'];
  }

  /**
   * Kinds where the platform's cut comes OUT of the money that was already owed: the payer pays the
   * face amount, the payee settles short, and we keep the difference. `invoice` was the only one
   * (CONTRACTS §8.4's 10 % on provider jobs); `rent` joins it because the rent-payments brief's rule is
   * that a guest's payment is exactly their rent and the platform's fee is the host's cost of using us.
   */
  static get COMMISSION_KINDS() {
    return ['invoice', 'rent'];
  }

  /**
   * Kinds where the fee rides ON TOP: the payer is asked for face + fee and BOTH lines are shown before
   * they confirm, so the payee still receives the full face. Only a payment the guest makes ON A BOOKING
   * (money destined for the host) belongs here. `application_fee` and `holding_fee` deliberately do NOT:
   * their whole face amount is already the platform's charge, so a fee "on top" of them would be the
   * platform charging itself twice on one flow, and a fee taken OUT of a holding fee would change money
   * whose entire purpose is to be refundable.
   */
  static get SURCHARGE_KINDS() {
    return ['booking_fee'];
  }

  static get STATUSES() {
    return Charge.machine.states;
  }

  /** Which kinds pay the platform a commission on what flows through us. */
  static feePolicy(kind) {
    if (Charge.COMMISSION_KINDS.includes(kind)) return 'commission';
    if (Charge.SURCHARGE_KINDS.includes(kind)) return 'surcharge';
    if (Charge.KINDS.includes(kind)) return 'none';
    return null;
  }

  /**
   * Money that arrives but is not earned: the platform holds it, and it can be handed
   * back. A `deposit` is refundable damage cover destined for the landlord; a
   * `holding_fee` is the seeker's money that keeps the listing off the market while the
   * paperwork finishes (docs/hybrid-pricing-brief.md §2). They are deliberately SEPARATE
   * KINDS — a deposit and a holding fee are different promises, and a ledger that cannot
   * tell them apart cannot answer §7's "show all fees up front" or settle a dispute about
   * which money was supposed to come back — but the policy they share is the held one:
   * no commission, and nothing recognised as platform revenue.
   */
  static isHeld(kind) {
    return ['deposit', 'holding_fee'].includes(String(kind));
  }

  static isKind(value) {
    return Charge.KINDS.includes(String(value));
  }

  /** Human label for the billing page + receipts. */
  static kindLabel(kind) {
    return {
      application_fee: 'Application fee',
      deposit: 'Security deposit',
      holding_fee: 'Holding fee',
      plan: 'Landlord plan',
      invoice: 'Provider job invoice',
      usage: 'Premium email/SMS usage',
      // 'Rent' and not 'Bill': one `rent` charge settles a whole lease bill, which may carry water or
      // electricity lines as well, and `payment_allocation` is what says which lines it covered.
      rent: 'Rent payment',
      booking_fee: 'Booking payment',
      // The built-in AccoFinder Hosting agency's share of a property's desk receipts. The whole
      // amount is platform revenue (`feePolicy` is `none`), so it is neither `invoice` nor `usage`.
      hosting_fee: 'AccoFinder hosting fee',
    }[String(kind)] || String(kind || 'Charge');
  }

  /**
   * The amount the gateway is actually asked for, given the kind's fee policy. For every kind except a
   * surcharge this is the face amount unchanged; for a surcharge the fee rides on top, so the payer is
   * charged more than the face and the payee still receives the face.
   *
   * This is the ONLY place that decision is made. ChargeService stores what this returns, the webhook
   * compares against what this returned, and a receipt prints `face + fee = collected` — three readers
   * of one number, which is why the maths sits in the model rather than in the caller that needs it.
   */
  static collectCents(kind, faceCents, feePct) {
    const face = Money.round(Number(faceCents) || 0);
    const fee = Charge.feeOf(kind, face, feePct);
    if (!fee || fee.policy !== 'surcharge') return face;
    return Money.centsOf(fee.gross_zar);
  }

  /**
   * The platform's share of one payment, from the FACE amount that was agreed.
   * @returns {null|{pct:number, policy:string, face_zar:string, gross_zar:string,
   *          platform_fee_zar:string, net_zar:string, platform_revenue_zar:string}}
   *          exact decimal strings, cents maths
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
        face_zar: Money.sql(gross),
        gross_zar: Money.sql(gross),
        platform_fee_zar: Money.sql(fee),
        net_zar: Money.sql(net),
        platform_revenue_zar: Money.sql(fee),
      };
    }
    if (policy === 'surcharge') {
      // Money round-trips through the exact decimal strings, so there is one arithmetic truth: the payer
      // is charged face + fee, the payee receives the face, and only the fee is ours.
      const { fee_cents: fee, gross_cents: total } = Money.surcharge(gross, feePct);
      return {
        pct: Number(feePct) || 0,
        policy,
        face_zar: Money.sql(gross),
        gross_zar: Money.sql(total),
        platform_fee_zar: Money.sql(fee),
        net_zar: Money.sql(gross),
        platform_revenue_zar: Money.sql(fee),
      };
    }
    // No commission: the platform is the payee. Held kinds (a deposit, a holding fee) are
    // money it is looking after, not money it has earned, so they book no revenue either —
    // see isHeld() for why the two kinds stay separate while sharing this policy.
    return {
      pct: Number(feePct) || 0,
      policy,
      face_zar: Money.sql(gross),
      gross_zar: Money.sql(gross),
      platform_fee_zar: Money.sql(0),
      net_zar: Money.sql(gross),
      platform_revenue_zar: Money.sql(Charge.isHeld(kind) ? 0 : gross),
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
