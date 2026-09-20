'use strict';
const { Money } = require('../core/Money');

/**
 * ChargeRepo — SQL over `payments.charge` (money IN). No business rules here: the §5
 * state machine and the platform-fee maths live in models/Charge.js, the transaction
 * orchestration in services/WebhookService.js.
 *
 * Two invariants this file enforces mechanically:
 *   1. Every UPDATE that changes `status` carries the CURRENT status in its WHERE clause,
 *      so a lost race updates 0 rows instead of overwriting — the caller then re-reads
 *      and reports 409, it never silently writes.
 *   2. Amounts are written from integer cents via Money.sql() (exact decimal strings);
 *      no UPDATE anywhere accepts a client-supplied amount.
 */
const CHARGE_COLUMNS = `
  id, user_id, kind, listing_id, request_id, amount_zar, status,
  gateway_ref, receipt, created_at, updated_at`;

class ChargeRepo {
  constructor(db) {
    this.db = db;
  }

  // -------------------------------------------------------------------- reads

  async find({ chargeId, target = this.db }) {
    return target.one(
      `SELECT ${CHARGE_COLUMNS} FROM payments.charge WHERE id = $1`,
      [Number(chargeId)]
    );
  }

  /** Owner-scoped read — "each role sees only its own money" (CONTRACTS §4). */
  async findOwned({ userId, chargeId, target = this.db }) {
    return target.one(
      `SELECT ${CHARGE_COLUMNS} FROM payments.charge WHERE id = $1 AND user_id = $2`,
      [Number(chargeId), Number(userId)]
    );
  }

  /** Row lock for the webhook transaction: two deliveries for one charge serialise. */
  async lock({ chargeId, target }) {
    return target.one(
      `SELECT ${CHARGE_COLUMNS} FROM payments.charge WHERE id = $1 FOR UPDATE`,
      [Number(chargeId)]
    );
  }

  async byGatewayRef(reference, { target = this.db } = {}) {
    const ref = String(reference || '').trim();
    if (!ref) return null;
    return target.one(
      `SELECT ${CHARGE_COLUMNS} FROM payments.charge
        WHERE gateway_ref = $1 OR receipt->'initiation'->>'reference' = $1
        ORDER BY id DESC LIMIT 1`,
      [ref]
    );
  }

  /**
   * Refund webhooks come back with the gateway's TRANSACTION id, not our reference
   * (`data.transaction`), so resolve the charge by the id we kept in its receipt.
   */
  async byGatewayTxn(txnId, { target = this.db } = {}) {
    const value = String(txnId === undefined || txnId === null ? '' : txnId).trim();
    if (!value) return null;
    return target.one(
      `SELECT ${CHARGE_COLUMNS} FROM payments.charge
        WHERE receipt->'gateway'->>'id' = $1
        ORDER BY id DESC LIMIT 1`,
      [value]
    );
  }

  async listForUser({ userId, statuses = [], kind = null, limit = 40 }) {
    const params = [userId];
    let sql = `SELECT ${CHARGE_COLUMNS} FROM payments.charge WHERE user_id = $1`;
    if (statuses.length) {
      params.push(statuses);
      sql += ` AND status = ANY($${params.length}::text[])`;
    }
    if (kind) {
      params.push(kind);
      sql += ` AND kind = $${params.length}`;
    }
    params.push(Math.min(Number(limit) || 40, 200));
    sql += ` ORDER BY id DESC LIMIT $${params.length}`;
    return this.db.all(sql, params);
  }

  /** GET /internal/charges?user_id=|listing_id=|request_id=|kind=|status= (§8.4). */
  async search({ userId, listingId, requestId, kind, statuses, chargeId, limit = 50 }) {
    const params = [];
    const where = [];
    for (const [column, value] of [['user_id', userId], ['listing_id', listingId], ['request_id', requestId], ['kind', kind], ['id', chargeId]]) {
      if (value === null || value === undefined) continue;
      params.push(value);
      where.push(`${column} = $${params.length}`);
    }
    if (statuses && statuses.length) {
      params.push(statuses);
      where.push(`status = ANY($${params.length}::text[])`);
    }
    params.push(Math.min(Number(limit) || 50, 200));
    const sql = `SELECT ${CHARGE_COLUMNS} FROM payments.charge
                  ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY id DESC LIMIT $${params.length}`;
    return this.db.all(sql, params);
  }

  /** The pending/auth charge the browser is allowed to pay for a (kind, listing|request). */
  async pendingFor({ userId, kind, listingId = null, requestId = null }) {
    const params = [userId, kind];
    let sql = `SELECT ${CHARGE_COLUMNS} FROM payments.charge
                WHERE user_id = $1 AND kind = $2 AND status IN ('pending','auth')`;
    if (listingId) { params.push(listingId); sql += ` AND listing_id = $${params.length}`; }
    if (requestId) { params.push(requestId); sql += ` AND request_id = $${params.length}`; }
    sql += ' ORDER BY id DESC LIMIT 1';
    return this.db.one(sql, params);
  }

  /** Totals for the billing page's stat cards — one round trip. */
  async summary(userId) {
    const row = await this.db.one(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'paid')::bigint        AS paid_count,
         COALESCE(SUM(amount_zar) FILTER (WHERE status = 'paid'), 0)     AS paid_total,
         COUNT(*) FILTER (WHERE status IN ('pending','auth'))::bigint AS open_count,
         COALESCE(SUM(amount_zar) FILTER (WHERE status IN ('pending','auth')), 0) AS open_total,
         COUNT(*) FILTER (WHERE status = 'failed')::bigint       AS failed_count,
         COUNT(*) FILTER (WHERE status = 'refunded')::bigint     AS refunded_count,
         COALESCE(SUM(amount_zar) FILTER (WHERE status = 'refunded'), 0)  AS refunded_total,
         COALESCE(SUM(amount_zar) FILTER (WHERE status = 'paid' AND kind = 'invoice'
                   AND (receipt->'fee'->>'platform_fee_zar')::numeric IS NOT NULL), 0) AS commission_total
       FROM payments.charge WHERE user_id = $1`,
      [userId]
    );
    return {
      paid_count: Number(row && row.paid_count) || 0,
      paid_cents: Money.centsOf(row && row.paid_total),
      open_count: Number(row && row.open_count) || 0,
      open_cents: Money.centsOf(row && row.open_total),
      failed_count: Number(row && row.failed_count) || 0,
      refunded_count: Number(row && row.refunded_count) || 0,
      refunded_cents: Money.centsOf(row && row.refunded_total),
      commission_cents: Money.centsOf(row && row.commission_total),
    };
  }

  /**
   * The card currently on file, derived from the last PAID charge's sanitised gateway
   * answer — `payer.default_auth_id` is the code, this is what we can show a human.
   */
  async lastCard({ userId }) {
    return this.db.one(
      `SELECT receipt->'gateway'->'authorization'->>'authorization_code' AS auth_code,
              receipt->'gateway'->'authorization'->>'last4'              AS last4,
              receipt->'gateway'->'authorization'->>'brand'              AS brand,
              gateway_ref, id
         FROM payments.charge
        WHERE user_id = $1 AND status = 'paid'
          AND receipt->'gateway'->'authorization'->>'authorization_code' IS NOT NULL
        ORDER BY id DESC LIMIT 1`,
      [userId]
    );
  }

  /** Unsettled charges older than `ms` — reconciliation candidates (never auto-paid). */
  async unresolved({ olderThanMinutes = 30, limit = 25 }) {
    return this.db.all(
      `SELECT ${CHARGE_COLUMNS} FROM payments.charge
        WHERE status IN ('pending','auth') AND created_at < now() - ($1 || ' minutes')::interval
        ORDER BY id ASC LIMIT $2`,
      [Number(olderThanMinutes) || 30, Math.min(Number(limit) || 25, 100)]
    );
  }

  // ----------------------------------------------------------------- writes

  /**
   * Money is created HERE and only here on the "in" side. `status` starts at 'pending'
   * (the CHECK default) and nothing but a verified gateway event can move it.
   */
  async insert(target, { userId, kind, listingId, requestId, amountCents, receipt = {} }) {
    return target.one(
      `INSERT INTO payments.charge (user_id, kind, listing_id, request_id, amount_zar, status, receipt)
       VALUES ($1, $2, $3, $4, $5, 'pending', $6::jsonb)
       RETURNING ${CHARGE_COLUMNS}`,
      [
        Number(userId),
        String(kind),
        listingId === null || listingId === undefined ? null : Number(listingId),
        requestId === null || requestId === undefined ? null : Number(requestId),
        Money.sql(amountCents),
        JSON.stringify(receipt || {}),
      ]
    );
  }

  /**
   * Guarded state change (the ONLY UPDATE that touches charge.status).
   * @param {string} from expected current status — in the WHERE clause, so a race is a
   *                      0-row no-op rather than a clobber
   * @param {object|null} receiptPatch shallow-merged into `receipt` (top-level keys)
   * @param {string[]} dropReceiptKeys receipt keys to remove (e.g. gateway_error on retry)
   */
  async transition(target, { chargeId, from, to, gatewayRef = null, receiptPatch = null, dropReceiptKeys = [] }) {
    const params = [Number(chargeId), String(from), String(to)];
    const sets = ['status = $3'];

    if (gatewayRef !== null && gatewayRef !== undefined) {
      params.push(String(gatewayRef));
      sets.push(`gateway_ref = $${params.length}`);
    }

    let receipt = 'receipt';
    if (receiptPatch) {
      params.push(JSON.stringify(receiptPatch));
      receipt = `receipt || $${params.length}::jsonb`;
    }
    if (dropReceiptKeys.length) {
      params.push(dropReceiptKeys.map(String));
      receipt = `(${receipt}) - $${params.length}::text[]`;
    }
    sets.push(`receipt = ${receipt}`, 'updated_at = now()');

    return target.one(
      `UPDATE payments.charge
          SET ${sets.join(', ')}
        WHERE id = $1 AND status = $2
        RETURNING ${CHARGE_COLUMNS}`,
      params
    );
  }

  /** Receipt-only write (gateway initiation / gateway failure): never touches status. */
  async mergeReceipt(target, { chargeId, receiptPatch, dropReceiptKeys = [] }) {
    const params = [Number(chargeId)];
    let receipt = 'receipt';
    if (receiptPatch) {
      params.push(JSON.stringify(receiptPatch));
      receipt = `receipt || $${params.length}::jsonb`;
    }
    if (dropReceiptKeys.length) {
      params.push(dropReceiptKeys.map(String));
      receipt = `(${receipt}) - $${params.length}::text[]`;
    }
    return target.one(
      `UPDATE payments.charge
          SET receipt = ${receipt}, updated_at = now()
        WHERE id = $1
        RETURNING ${CHARGE_COLUMNS}`,
      params
    );
  }
}

module.exports = { ChargeRepo };
