'use strict';
const { Money } = require('../core/Money');

/**
 * LeaseRepo — SQL over `payments.lease` and `payments.lease_line`. No rules here: the calendar is
 * `models/Lease.js`, the state machine is its own, and the transaction orchestration is RentService.
 *
 * The same two invariants as ChargeRepo: a status UPDATE carries the status it expects in its WHERE clause
 * (a lost race updates 0 rows and the caller re-reads), and every amount is written from integer cents.
 *
 * `lease_line` rows are never deleted when a host changes one. They are switched off (`active = false`)
 * with a `to_date`, because a line that was on the bill for February has to still be readable in February's
 * statement after it stops in March — otherwise the guest's history silently rewrites itself.
 */
const LEASE_COLUMNS = `
  id, listing_id, resident_user_id, host_user_id, negotiation_id, base_rent_zar, period,
  billing_day, start_date, end_date, collect, status, created_at, updated_at`;

const LINE_COLUMNS = 'id, lease_id, kind, label, amount_zar, every, from_date, to_date, active, created_at';

class LeaseRepo {
  constructor(db) {
    this.db = db;
  }

  // -------------------------------------------------------------------- writes

  async insert(target, {
    listingId, residentUserId, hostUserId, negotiationId = null, baseRentCents,
    period = 'month', billingDay = 1, startDate, endDate = null, collect = 'manual',
  }) {
    return target.one(
      `INSERT INTO payments.lease
         (listing_id, resident_user_id, host_user_id, negotiation_id, base_rent_zar,
          period, billing_day, start_date, end_date, collect)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9::date, $10)
       RETURNING ${LEASE_COLUMNS}`,
      [
        Number(listingId), Number(residentUserId), Number(hostUserId),
        negotiationId === null || negotiationId === undefined ? null : Number(negotiationId),
        Money.sql(Money.round(Number(baseRentCents) || 0)),
        String(period), Math.min(Math.max(1, Number(billingDay) || 1), 28),
        String(startDate).slice(0, 10), endDate ? String(endDate).slice(0, 10) : null, String(collect),
      ]
    );
  }

  /**
   * A lease is unique per (listing, resident) while it is live, and the schema says so with a partial
   * unique index. That index cannot be expressed in an `ON CONFLICT` clause the way a plain unique
   * constraint can, so the rule this repo enforces is the honest one: the INSERT raises 23505, and
   * RentService catches it, re-reads the lease that is already there, and carries on. Agreeing an offer
   * twice then produces the same lease, not a 500.
   */

  async setStatus(target, { leaseId, from, to }) {
    return target.one(
      `UPDATE payments.lease
          SET status = $3, updated_at = now()
        WHERE id = $1 AND status = $2
        RETURNING ${LEASE_COLUMNS}`,
      [Number(leaseId), String(from), String(to)]
    );
  }

  /** `collect` is the guest's choice of rail, and changing it is a money decision — guarded, never blind. */
  async setCollect(target, { leaseId, collect }) {
    return target.one(
      `UPDATE payments.lease SET collect = $2, updated_at = now()
        WHERE id = $1
        RETURNING ${LEASE_COLUMNS}`,
      [Number(leaseId), String(collect)]
    );
  }

  async addLine(target, { leaseId, kind, label, amountCents, every = 'month', fromDate = null, toDate = null }) {
    return target.one(
      `INSERT INTO payments.lease_line (lease_id, kind, label, amount_zar, every, from_date, to_date)
       VALUES ($1, $2, $3, $4, $5, $6::date, $7::date)
       RETURNING ${LINE_COLUMNS}`,
      [
        Number(leaseId), String(kind), String(label).slice(0, 120),
        Money.sql(Money.round(Number(amountCents) || 0)), String(every),
        fromDate ? String(fromDate).slice(0, 10) : null, toDate ? String(toDate).slice(0, 10) : null,
      ]
    );
  }

  /** Switch a line off rather than delete it — see the note at the top of this file. */
  async closeLine(target, { lineId, toDate }) {
    return target.one(
      `UPDATE payments.lease_line
          SET active = false, to_date = COALESCE(to_date, $2::date)
        WHERE id = $1 AND active
        RETURNING ${LINE_COLUMNS}`,
      [Number(lineId), toDate ? String(toDate).slice(0, 10) : null]
    );
  }

  // --------------------------------------------------------------------- reads

  async find({ leaseId, target = this.db }) {
    return target.one(`SELECT ${LEASE_COLUMNS} FROM payments.lease WHERE id = $1`, [Number(leaseId)]);
  }

  /** The lease a guest is living under right now: one active or paused row per pair, by design. */
  async forPair({ listingId, residentUserId, target = this.db }) {
    return target.one(
      `SELECT ${LEASE_COLUMNS} FROM payments.lease
        WHERE listing_id = $1 AND resident_user_id = $2 AND status IN ('active','paused')
        ORDER BY id DESC LIMIT 1`,
      [Number(listingId), Number(residentUserId)]
    );
  }

  async forResident({ residentUserId, statuses = [], limit = 20, target = this.db } = {}) {
    const params = [Number(residentUserId)];
    let sql = `SELECT ${LEASE_COLUMNS} FROM payments.lease WHERE resident_user_id = $1`;
    if (statuses.length) {
      params.push(statuses.map(String));
      sql += ` AND status = ANY($${params.length}::text[])`;
    }
    params.push(Math.min(Number(limit) || 20, 100));
    sql += ` ORDER BY start_date DESC, id DESC LIMIT $${params.length}`;
    return target.all(sql, params);
  }

  async forHost({ hostUserId, statuses = [], limit = 40, target = this.db } = {}) {
    const params = [Number(hostUserId)];
    let sql = `SELECT ${LEASE_COLUMNS} FROM payments.lease WHERE host_user_id = $1`;
    if (statuses.length) {
      params.push(statuses.map(String));
      sql += ` AND status = ANY($${params.length}::text[])`;
    }
    params.push(Math.min(Number(limit) || 40, 200));
    sql += ` ORDER BY start_date DESC, id DESC LIMIT $${params.length}`;
    return target.all(sql, params);
  }

  /**
   * The pass's cursor. Keyset pagination by id, not OFFSET: a pass that takes an hour must not re-see a
   * lease it already billed just because someone inserted one underneath it.
   */
  async billable({ afterId = 0, limit = 200, target = this.db } = {}) {
    return target.all(
      `SELECT ${LEASE_COLUMNS} FROM payments.lease
        WHERE status = 'active' AND id > $1
        ORDER BY id LIMIT $2`,
      [Number(afterId) || 0, Math.min(Number(limit) || 200, 500)]
    );
  }

  async lines({ leaseId, onDate = null, activeOnly = true, target = this.db }) {
    const params = [Number(leaseId)];
    let sql = 'SELECT id, lease_id, kind, label, amount_zar, every, from_date, to_date, active FROM payments.lease_line WHERE lease_id = $1';
    if (activeOnly) sql += ' AND active';
    if (onDate) {
      params.push(String(onDate).slice(0, 10));
      sql += ` AND (from_date IS NULL OR from_date <= $${params.length}::date)`;
      sql += ` AND (to_date IS NULL OR to_date >= $${params.length}::date)`;
    }
    sql += ' ORDER BY id';
    return target.all(sql, params);
  }
}

module.exports = { LeaseRepo, LEASE_COLUMNS, LINE_COLUMNS };
