'use strict';
const { Money } = require('../core/Money');

/**
 * BillRepo — SQL over `payments.bill` and `payments.bill_item`.
 *
 * `insert` relies on `UNIQUE (lease_id, period_from)` doing the de-duplication: the monthly pass is
 * allowed to ask for the same bill twice in a morning and must get `null` back the second time rather than
 * a second statement. That is the whole idempotence design, so it is written as `ON CONFLICT DO NOTHING`
 * here instead of a "does it exist yet?" SELECT — a SELECT leaves a window where two concurrent passes
 * both create one.
 *
 * There is no `paid_zar` column on this table and there never will be: what has been paid is a SUM over
 * `payment_allocation`, and a column that every writer must remember to update is a number that goes
 * quietly wrong.
 */
const BILL_COLUMNS = 'id, lease_id, period_from, period_to, due_date, status, issued_at, closed_at, note, created_at';
const ITEM_COLUMNS = 'id, bill_id, kind, label, amount_zar, status, from_line_id, created_at';

class BillRepo {
  constructor(db) {
    this.db = db;
  }

  // -------------------------------------------------------------------- writes

  async insert(target, { leaseId, periodFrom, periodTo, dueDate, status = 'open', note = '' }) {
    return target.one(
      `INSERT INTO payments.bill (lease_id, period_from, period_to, due_date, status, note)
       VALUES ($1, $2::date, $3::date, $4::date, $5, $6)
       ON CONFLICT (lease_id, period_from) DO NOTHING
       RETURNING ${BILL_COLUMNS}`,
      [Number(leaseId), String(periodFrom).slice(0, 10), String(periodTo).slice(0, 10),
        String(dueDate).slice(0, 10), String(status), String(note || '').slice(0, 300)]
    );
  }

  async find({ billId, target = this.db }) {
    return target.one(`SELECT ${BILL_COLUMNS} FROM payments.bill WHERE id = $1`, [Number(billId)]);
  }

  /** The pass re-reads through the idempotence key after a null insert, which is how "already issued" is answered. */
  async findByPeriod({ leaseId, periodFrom, target = this.db }) {
    return target.one(
      `SELECT ${BILL_COLUMNS} FROM payments.bill WHERE lease_id = $1 AND period_from = $2::date`,
      [Number(leaseId), String(periodFrom).slice(0, 10)]
    );
  }

  /**
   * One multi-row INSERT for the whole statement: a bill with three lines is either complete or absent.
   * A half-written bill is the worst thing this table can contain, because the guest is shown a total that
   * does not match its lines.
   */
  async addItems(target, billId, items = []) {
    if (!items.length) return [];
    const params = [Number(billId)];
    const tuples = items.map((item) => {
      params.push(
        String(item.kind),
        String(item.label || '').slice(0, 120),
        Money.sql(Money.round(Number(item.amountCents) || 0)),
        String(item.status || 'open'),
        item.fromLineId === null || item.fromLineId === undefined ? null : Number(item.fromLineId)
      );
      const base = params.length - 4;
      return `($1, $${base}, $${base + 1}, $${base + 2}, $${base + 3}, $${base + 4})`;
    });
    return target.all(
      `INSERT INTO payments.bill_item (bill_id, kind, label, amount_zar, status, from_line_id)
       VALUES ${tuples.join(', ')}
       RETURNING ${ITEM_COLUMNS}`,
      params
    );
  }

  /** Status transitions are guarded by the status they expect, exactly like a charge. */
  async setStatus(target, { billId, from, to, close = false }) {
    return target.one(
      `UPDATE payments.bill
          SET status = $3, closed_at = CASE WHEN $4::boolean THEN now() ELSE closed_at END
        WHERE id = $1 AND status = $2
        RETURNING ${BILL_COLUMNS}`,
      [Number(billId), String(from), String(to), close ? true : false]
    );
  }

  async setItemStatus(target, { itemId, status }) {
    return target.one(
      `UPDATE payments.bill_item SET status = $2 WHERE id = $1 RETURNING ${ITEM_COLUMNS}`,
      [Number(itemId), String(status)]
    );
  }

  // --------------------------------------------------------------------- reads

  async itemsOf({ billIds = [], target = this.db }) {
    if (!billIds.length) return [];
    return target.all(
      `SELECT ${ITEM_COLUMNS} FROM payments.bill_item
        WHERE bill_id = ANY($1::bigint[])
        ORDER BY bill_id, id`,
      [billIds.map(Number)]
    );
  }

  async item({ itemId, target = this.db }) {
    return target.one(`SELECT ${ITEM_COLUMNS} FROM payments.bill_item WHERE id = $1`, [Number(itemId)]);
  }

  /** Row lock for the webhook transaction: two allocations for one bill serialise instead of racing. */
  async lock({ billId, target }) {
    return target.one(
      `SELECT ${BILL_COLUMNS} FROM payments.bill WHERE id = $1 FOR UPDATE`,
      [Number(billId)]
    );
  }

  async forLease({ leaseId, statuses = [], limit = 24, target = this.db }) {
    const params = [Number(leaseId)];
    let sql = `SELECT ${BILL_COLUMNS} FROM payments.bill WHERE lease_id = $1`;
    if (statuses.length) {
      params.push(statuses.map(String));
      sql += ` AND status = ANY($${params.length}::text[])`;
    }
    params.push(Math.min(Number(limit) || 24, 120));
    sql += ` ORDER BY period_from DESC LIMIT $${params.length}`;
    return target.all(sql, params);
  }

  /**
   * What a guest can still pay, newest stay first: open or partial bills on their lease. `listing_id` and
   * `request_id` come from the lease so a checkout can be raised for one specific bill.
   */
  async payableForResident({ residentUserId, listingId = null, limit = 24, target = this.db }) {
    const params = [Number(residentUserId)];
    let sql = `
      SELECT b.id, b.lease_id, b.period_from, b.period_to, b.due_date, b.status, b.issued_at, b.closed_at,
             b.note, b.created_at, l.listing_id
        FROM payments.bill b
        JOIN payments.lease l ON l.id = b.lease_id
       WHERE l.resident_user_id = $1 AND b.status IN ('open','partial')`;
    if (listingId !== null && listingId !== undefined) {
      params.push(Number(listingId));
      sql += ` AND l.listing_id = $${params.length}`;
    }
    params.push(Math.min(Number(limit) || 24, 100));
    sql += ` ORDER BY b.due_date, b.id LIMIT $${params.length}`;
    return target.all(sql, params);
  }

  /** The pass's cursor, again keyset: bills still open, oldest id first. */
  async openBills({ afterId = 0, limit = 200, asOf = null, target = this.db } = {}) {
    const params = [Number(afterId) || 0];
    let sql = `
      SELECT b.id, b.lease_id, b.period_from, b.period_to, b.due_date, b.status, b.issued_at,
             b.closed_at, b.note, b.created_at
        FROM payments.bill b
        JOIN payments.lease l ON l.id = b.lease_id
       WHERE b.status IN ('open','partial') AND l.status = 'active' AND b.id > $1`;
    if (asOf) {
      params.push(String(asOf).slice(0, 10));
      sql += ` AND b.due_date <= $${params.length}::date`;
    }
    params.push(Math.min(Number(limit) || 200, 500));
    sql += ` ORDER BY b.id LIMIT $${params.length}`;
    return target.all(sql, params);
  }
}

module.exports = { BillRepo, BILL_COLUMNS, ITEM_COLUMNS };
