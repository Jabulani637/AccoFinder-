'use strict';
const { Money } = require('../core/Money');

/**
 * CollectionRepo — SQL over `payments.mandate_collection`, the attempt log of the DebiCheck rail.
 *
 * `insert` infers the PARTIAL unique index (`UNIQUE (bill_id) WHERE status IN ('scheduled','submitted')`)
 * with the same predicate, so a second live attempt on one bill is a silent null rather than an error, and
 * a bill whose previous attempt already failed is free to have a new one. That single line is what stops
 * the batch builder from putting the same rent debit on the wire twice.
 */
const COLLECTION_COLUMNS = `
  id, mandate_id, bill_id, lease_id, action_date, amount_zar, status, provider, batch_ref,
  collection_ref, failure_reason, note, scheduled_at, submitted_at, settled_at, created_at, updated_at`;

const PATCHABLE = {
  status: { column: 'status', cast: 'text' },
  batch_ref: { column: 'batch_ref', cast: 'text' },
  collection_ref: { column: 'collection_ref', cast: 'text' },
  failure_reason: { column: 'failure_reason', cast: 'text' },
  note: { column: 'note', cast: 'text' },
  action_date: { column: 'action_date', cast: 'date' },
  amount_cents: { column: 'amount_zar', cast: 'numeric', money: true },
  submitted_at: { column: 'submitted_at', cast: 'timestamptz' },
  settled_at: { column: 'settled_at', cast: 'timestamptz' },
};

class CollectionRepo {
  constructor(db) {
    this.db = db;
  }

  async insert(target, {
    mandateId, billId, leaseId, actionDate, amountCents, provider = 'stitch', status = 'scheduled', note = '',
  }) {
    return target.one(
      `INSERT INTO payments.mandate_collection
         (mandate_id, bill_id, lease_id, action_date, amount_zar, status, provider, note)
       VALUES ($1, $2, $3, $4::date, $5, $6, $7, $8)
       ON CONFLICT (bill_id) WHERE status IN ('scheduled','submitted')
       DO NOTHING
       RETURNING ${COLLECTION_COLUMNS}`,
      [
        Number(mandateId), Number(billId), Number(leaseId), String(actionDate).slice(0, 10),
        Money.sql(Money.round(Number(amountCents) || 0)), String(status), String(provider),
        String(note || '').slice(0, 300),
      ]
    );
  }

  /** The same guarded-update shape as the other money tables. */
  async apply(target, { collectionId, from = null, patch = {} }) {
    const sets = ['updated_at = now()'];
    const params = [Number(collectionId)];
    for (const [field, value] of Object.entries(patch)) {
      const spec = PATCHABLE[field];
      if (!spec) continue;
      const bound = spec.money
        ? Money.sql(Money.round(Number(value) || 0))
        : spec.cast === 'timestamptz'
          ? (value ? new Date(value) : null)
          : value === null || value === undefined ? null
            : spec.cast === 'date' ? String(value).slice(0, 10) : String(value);
      params.push(bound);
      sets.push(`${spec.column} = $${params.length}::${spec.cast}`);
    }
    let sql = `UPDATE payments.mandate_collection SET ${sets.join(', ')} WHERE id = $1`;
    if (from) {
      params.push(String(from));
      sql += ` AND status = $${params.length}`;
    }
    return target.one(`${sql} RETURNING ${COLLECTION_COLUMNS}`, params);
  }

  // --------------------------------------------------------------------- reads

  async find({ collectionId, target = this.db }) {
    return target.one(
      `SELECT ${COLLECTION_COLUMNS} FROM payments.mandate_collection WHERE id = $1`,
      [Number(collectionId)]
    );
  }

  /** A provider callback names its own row; that is the only way back to ours. */
  async byCollectionRef({ provider, collectionRef, target = this.db }) {
    const ref = String(collectionRef || '').trim();
    if (!ref) return null;
    return target.one(
      `SELECT ${COLLECTION_COLUMNS} FROM payments.mandate_collection
        WHERE provider = $1 AND collection_ref = $2
        ORDER BY id DESC LIMIT 1`,
      [String(provider), ref]
    );
  }

  async liveForBill({ billId, target = this.db }) {
    return target.one(
      `SELECT ${COLLECTION_COLUMNS} FROM payments.mandate_collection
        WHERE bill_id = $1 AND status IN ('scheduled','submitted')
        ORDER BY id DESC LIMIT 1`,
      [Number(billId)]
    );
  }

  async forBill({ billId, limit = 10, target = this.db }) {
    return target.all(
      `SELECT ${COLLECTION_COLUMNS} FROM payments.mandate_collection
        WHERE bill_id = $1 ORDER BY id DESC LIMIT $2`,
      [Number(billId), Math.min(Number(limit) || 10, 50)]
    );
  }

  async forLease({ leaseId, limit = 40, target = this.db }) {
    return target.all(
      `SELECT ${COLLECTION_COLUMNS} FROM payments.mandate_collection
        WHERE lease_id = $1 ORDER BY action_date DESC, id DESC LIMIT $2`,
      [Number(leaseId), Math.min(Number(limit) || 40, 200)]
    );
  }

  /**
   * The attempts a mandate cancellation can still call back: `scheduled`, so still inside our own queue and
   * not yet in a file the bank holds. A `submitted` row is deliberately absent — we cannot recall it, and
   * marking it cancelled here would delete the only record that we asked the bank for that money. The
   * provider's result settles it, one way or the other.
   */
  async scheduledForMandate({ mandateId, limit = 50, target = this.db }) {
    return target.all(
      `SELECT ${COLLECTION_COLUMNS} FROM payments.mandate_collection
        WHERE mandate_id = $1 AND status = 'scheduled' ORDER BY action_date, id LIMIT $2`,
      [Number(mandateId), Math.min(Number(limit) || 50, 200)]
    );
  }

  /**
   * The rows the next file may carry: still scheduled, and dated no earlier than `fromDate`.
   *
   * `fromDate` is the earliest action date the bank will still accept for a file handed in today — the
   * caller works it out with `Dates.businessDaysAfter(today, 3)` so weekends are already handled, which is
   * the same rule seen from the other side as `Collection.lastSubmitDate(actionDate)`. A row dated before
   * that window is not "early", it has missed the notice period and the bank would reject the file, so it
   * is left out and the guest pays that bill at checkout instead.
   *
   * There is no upper bound by default: a mandate is monthly and recurring, so a file built today may
   * legitimately carry next month's debit. Pass `toDate` to build a file for one period (a monthly upload,
   * or a per-host split) rather than everything outstanding.
   */
  async readyForBatch({ fromDate, toDate = null, limit = 500, target = this.db }) {
    const from = String(fromDate).slice(0, 10);
    if (toDate === null || toDate === undefined) {
      return target.all(
        `SELECT ${COLLECTION_COLUMNS} FROM payments.mandate_collection
          WHERE status = 'scheduled' AND action_date >= $1::date
          ORDER BY action_date, id LIMIT $2`,
        [from, Math.min(Number(limit) || 500, 2000)]
      );
    }
    return target.all(
      `SELECT ${COLLECTION_COLUMNS} FROM payments.mandate_collection
        WHERE status = 'scheduled' AND action_date >= $1::date AND action_date <= $2::date
        ORDER BY action_date, id LIMIT $3`,
      [from, String(toDate).slice(0, 10), Math.min(Number(limit) || 500, 2000)]
    );
  }

  /** Anything we have asked and not been answered for — the daily "where is my batch" read. */
  async awaiting({ limit = 200, target = this.db }) {
    return target.all(
      `SELECT ${COLLECTION_COLUMNS} FROM payments.mandate_collection
        WHERE status = 'submitted' ORDER BY submitted_at NULLS LAST, id LIMIT $1`,
      [Math.min(Number(limit) || 200, 500)]
    );
  }
}

module.exports = { CollectionRepo, COLLECTION_COLUMNS, PATCHABLE };
