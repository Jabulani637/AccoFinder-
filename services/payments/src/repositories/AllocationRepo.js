'use strict';
const { Money } = require('../core/Money');

/**
 * AllocationRepo — the small table that makes "what is still owed" answerable.
 *
 * One row says "R 4 800.00 of charge #210 settled bill item #33". Nothing else in the schema connects a
 * payment to an obligation, so every outstanding figure in the product — the host's dashboard, the guest's
 * "pay rent" page, the mandate batch that must not pull money that is already paid — is a SUM over this
 * table. Two rules are enforced here mechanically:
 *
 *   1. `UNIQUE (charge_id, bill_item_id)`: one charge may settle a line once. A split of the same line into
 *      two rows would look like two payments to a dispute.
 *   2. The SUM of a charge's allocations may not exceed the charge. Postgres cannot express that across two
 *      tables, so it is AllocationService's job — and the read below that returns the unallocated remainder
 *      exists so the service can never lose track of it.
 */
class AllocationRepo {
  constructor(db) {
    this.db = db;
  }

  async insert(target, { chargeId, billItemId, amountCents }) {
    // `DO UPDATE … = existing` rather than `DO NOTHING`: a duplicate allocation must return the row that is
    // already there so the caller can compare amounts, instead of a null that forces a second read inside
    // the same transaction. The value written is the one already stored, so nothing changes either way.
    return target.one(
      `INSERT INTO payments.payment_allocation (charge_id, bill_item_id, amount_zar)
       VALUES ($1, $2, $3)
       ON CONFLICT (charge_id, bill_item_id) DO UPDATE SET amount_zar = payments.payment_allocation.amount_zar
       RETURNING id, charge_id, bill_item_id, amount_zar, created_at`,
      [Number(chargeId), Number(billItemId), Money.sql(Money.round(Number(amountCents) || 0))]
    );
  }

  /** Cents already paid against each line — the map `Bill.statement()` expects. */
  async paidByItems({ billItemIds = [], target = this.db }) {
    if (!billItemIds.length) return {};
    const rows = await target.all(
      `SELECT bill_item_id, SUM((amount_zar * 100)::bigint)::bigint AS paid_cents
         FROM payments.payment_allocation
        WHERE bill_item_id = ANY($1::bigint[])
        GROUP BY bill_item_id`,
      [billItemIds.map(Number)]
    );
    const out = {};
    for (const row of rows) out[Number(row.bill_item_id)] = Number(row.paid_cents);
    return out;
  }

  /** The same for every line of one bill, in one round trip. */
  async paidForBill({ billId, target = this.db }) {
    const rows = await target.all(
      `SELECT i.id AS bill_item_id, COALESCE(SUM((a.amount_zar * 100)::bigint), 0)::bigint AS paid_cents
         FROM payments.bill_item i
         LEFT JOIN payments.payment_allocation a ON a.bill_item_id = i.id
        WHERE i.bill_id = $1
        GROUP BY i.id
        ORDER BY i.id`,
      [Number(billId)]
    );
    const out = {};
    for (const row of rows) out[Number(row.bill_item_id)] = Number(row.paid_cents);
    return out;
  }

  async forCharge({ chargeId, target = this.db }) {
    return target.all(
      `SELECT a.id, a.charge_id, a.bill_item_id, a.amount_zar, a.created_at,
              i.bill_id, i.kind, i.label, i.amount_zar AS item_amount_zar, i.status AS item_status
         FROM payments.payment_allocation a
         JOIN payments.bill_item i ON i.id = a.bill_item_id
        WHERE a.charge_id = $1
        ORDER BY a.id`,
      [Number(chargeId)]
    );
  }

  /**
   * Which payments settled which lines of one bill, with the charge's own state beside it. This is the read
   * behind "paid, and how" on a receipt: an allocation is only money that arrived once its charge reached
   * `paid`, so a `pending` charge here is a payment in flight rather than a payment made.
   */
  async forBill({ billId, limit = 40, target = this.db }) {
    return target.all(
      `SELECT a.id, a.charge_id, a.bill_item_id, a.amount_zar, a.created_at,
              i.kind, i.label, i.amount_zar AS item_amount_zar, i.status AS item_status,
              c.kind AS charge_kind, c.status AS charge_status, c.gateway_ref, c.created_at AS charged_at,
              c.user_id AS paid_by
         FROM payments.payment_allocation a
         JOIN payments.bill_item i ON i.id = a.bill_item_id
         JOIN payments.charge c ON c.id = a.charge_id
        WHERE i.bill_id = $1
        ORDER BY a.id DESC LIMIT $2`,
      [Number(billId), Math.min(Number(limit) || 40, 200)]
    );
  }

  /** What this charge has not been pointed at a line yet — the receipt's "unapplied" amount. */
  async unallocatedCents({ chargeId, chargeAmountCents, target = this.db }) {
    const used = await target.value(
      `SELECT COALESCE(SUM((amount_zar * 100)::bigint), 0)::bigint AS cents
         FROM payments.payment_allocation WHERE charge_id = $1`,
      [Number(chargeId)]
    );
    return Money.round(Number(chargeAmountCents) || 0) - Number(used || 0);
  }

  /** Which bills a lease has money sitting against — the host's history page in one read. */
  async forLease({ leaseId, limit = 100, target = this.db }) {
    return target.all(
      `SELECT a.id, a.charge_id, a.bill_item_id, a.amount_zar, a.created_at,
              i.bill_id, i.kind, i.label, b.period_from, b.period_to, b.due_date
         FROM payments.payment_allocation a
         JOIN payments.bill_item i ON i.id = a.bill_item_id
         JOIN payments.bill b ON b.id = i.bill_id
        WHERE b.lease_id = $1
        ORDER BY a.id DESC LIMIT $2`,
      [Number(leaseId), Math.min(Number(limit) || 100, 500)]
    );
  }
}

module.exports = { AllocationRepo };
