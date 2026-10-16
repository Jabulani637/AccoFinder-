'use strict';
const { Money } = require('../core/Money');

/**
 * PayoutRepo — SQL over `payments.payout` (money OUT: platform → landlord/provider bank).
 *
 * Same shape as ChargeRepo: `bank_ref`/`gateway_ref` are how a transfer webhook finds
 * the row again, and the status UPDATE carries the current status in its WHERE clause so
 * only a verified gateway event can walk pending → in_transit → paid | reversed (§5).
 *
 * `payout` has no JSONB column, so the 10 % commission trail is composed by
 * models/Payout.js into `note` and also published on the outbox event.
 *
 * `charge_id` is the payout's pedigree — which incoming payment funded it. It is what lets a webhook
 * redelivery of `charge.success` be recognised as "this invoice has already been paid out", and the
 * partial unique index `payout_one_per_charge` is what makes that recognition a hard fact rather than a
 * hope: two `payout.created` rows for one charge would mean the platform paid a provider twice.
 */
const PAYOUT_COLUMNS = `
  id, user_id, amount_zar, bank_ref, status, gateway_ref, charge_id, note, created_at, updated_at`;

class PayoutRepo {
  constructor(db) {
    this.db = db;
  }

  // -------------------------------------------------------------------- reads

  async find({ payoutId, target = this.db }) {
    return target.one(`SELECT ${PAYOUT_COLUMNS} FROM payments.payout WHERE id = $1`, [Number(payoutId)]);
  }

  async findOwned({ userId, payoutId, target = this.db }) {
    return target.one(
      `SELECT ${PAYOUT_COLUMNS} FROM payments.payout WHERE id = $1 AND user_id = $2`,
      [Number(payoutId), Number(userId)]
    );
  }

  async lock({ payoutId, target }) {
    return target.one(
      `SELECT ${PAYOUT_COLUMNS} FROM payments.payout WHERE id = $1 FOR UPDATE`,
      [Number(payoutId)]
    );
  }

  /**
   * The payout one charge already funded, if any. This is the question a `charge.success` delivery asks
   * before it creates anything: an invoice paid out twice is money the platform cannot get back.
   */
  async findByCharge({ chargeId, target = this.db }) {
    return target.one(
      `SELECT ${PAYOUT_COLUMNS} FROM payments.payout WHERE charge_id = $1 ORDER BY id ASC LIMIT 1`,
      [Number(chargeId)]
    );
  }

  async listForUser({ userId, statuses = [], limit = 30 }) {
    const params = [userId];
    let sql = `SELECT ${PAYOUT_COLUMNS} FROM payments.payout WHERE user_id = $1`;
    if (statuses.length) {
      params.push(statuses);
      sql += ` AND status = ANY($${params.length}::text[])`;
    }
    params.push(Math.min(Number(limit) || 30, 200));
    sql += ` ORDER BY id DESC LIMIT $${params.length}`;
    return this.db.all(sql, params);
  }

  /**
   * The ops/peer read. Every filter here is a column: a parameter this method could not honour in SQL
   * would answer "the payout for this charge" with every payout on the platform.
   */
  async search({ userId, statuses, chargeId = null, limit = 50 }) {
    const params = [];
    const where = [];
    if (userId) { params.push(userId); where.push(`user_id = $${params.length}`); }
    if (chargeId) { params.push(chargeId); where.push(`charge_id = $${params.length}`); }
    if (statuses && statuses.length) { params.push(statuses); where.push(`status = ANY($${params.length}::text[])`); }
    params.push(Math.min(Number(limit) || 50, 200));
    return this.db.all(
      `SELECT ${PAYOUT_COLUMNS} FROM payments.payout
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY id DESC LIMIT $${params.length}`,
      params
    );
  }

  /** transfer.success / transfer.failed arrive with OUR transfer reference. */
  async byGatewayRef(reference, { target = this.db } = {}) {
    const ref = String(reference || '').trim();
    if (!ref) return null;
    return target.one(
      `SELECT ${PAYOUT_COLUMNS} FROM payments.payout
        WHERE gateway_ref = $1 OR bank_ref = $1
        ORDER BY id DESC LIMIT 1`,
      [ref]
    );
  }

  async summary(userId) {
    const row = await this.db.one(
      `SELECT
         COUNT(*) FILTER (WHERE status = 'paid')::bigint          AS paid_count,
         COALESCE(SUM(amount_zar) FILTER (WHERE status = 'paid'), 0)     AS paid_total,
         COUNT(*) FILTER (WHERE status IN ('pending','in_transit'))::bigint AS open_count,
         COALESCE(SUM(amount_zar) FILTER (WHERE status IN ('pending','in_transit')), 0) AS open_total,
         COUNT(*) FILTER (WHERE status = 'reversed')::bigint       AS reversed_count
       FROM payments.payout WHERE user_id = $1`,
      [userId]
    );
    return {
      paid_count: Number(row && row.paid_count) || 0,
      paid_cents: Money.centsOf(row && row.paid_total),
      open_count: Number(row && row.open_count) || 0,
      open_cents: Money.centsOf(row && row.open_total),
      reversed_count: Number(row && row.reversed_count) || 0,
    };
  }

  /**
   * DB-backed retry queue: payouts we created but could not hand to the gateway
   * (bank details missing on a live adapter, or the gateway was down). A worker or the
   * next internal call can initiate them — the state never lives in process memory.
   */
  async awaitingInitiation({ limit = 20, olderThanMinutes = 0 }) {
    return this.db.all(
      `SELECT ${PAYOUT_COLUMNS} FROM payments.payout
        WHERE status = 'pending' AND gateway_ref IS NULL
          AND created_at <= now() - ($2 || ' minutes')::interval
        ORDER BY id ASC LIMIT $1`,
      [Math.min(Number(limit) || 20, 100), Number(olderThanMinutes) || 0]
    );
  }

  // ----------------------------------------------------------------- writes

  /**
   * @param {number|null} [chargeId] the charge that funded this payout, for payouts raised by a payment
   *   rather than by a peer's call. `ON CONFLICT DO NOTHING` is not a courtesy: on a webhook redelivery it
   *   makes "already paid out" a returned `null` instead of an exception that rolls the whole delivery back
   *   and invites the gateway to retry a payment we have already honoured.
   */
  async insert(target, { userId, amountCents, note = '', bankRef = null, chargeId = null }) {
    const params = [
      Number(userId),
      Money.sql(amountCents),
      bankRef ? String(bankRef) : null,
      String(note || '').slice(0, 400),
      chargeId === null || chargeId === undefined ? null : Number(chargeId),
    ];
    return target.one(
      `INSERT INTO payments.payout (user_id, amount_zar, bank_ref, status, note, charge_id)
       VALUES ($1, $2, $3, 'pending', $4, $5)
       ON CONFLICT (charge_id) WHERE charge_id IS NOT NULL DO NOTHING
       RETURNING ${PAYOUT_COLUMNS}`,
      params
    );
  }

  /** pending → in_transit (+ the gateway transfer reference) — called by the webhook only. */
  async transition(target, { payoutId, from, to, gatewayRef = null, bankRef = null }) {
    const params = [Number(payoutId), String(from), String(to)];
    const sets = ['status = $3'];
    if (gatewayRef !== null && gatewayRef !== undefined) {
      params.push(String(gatewayRef));
      sets.push(`gateway_ref = $${params.length}`);
    }
    if (bankRef !== null && bankRef !== undefined) {
      params.push(String(bankRef));
      sets.push(`bank_ref = $${params.length}`);
    }
    sets.push('updated_at = now()');
    return target.one(
      `UPDATE payments.payout
          SET ${sets.join(', ')}
        WHERE id = $1 AND status = $2
        RETURNING ${PAYOUT_COLUMNS}`,
      params
    );
  }

  /** Records the transfer we asked for, WITHOUT touching status (that is the webhook). */
  async attachGatewayRef(target, { payoutId, gatewayRef, bankRef = null }) {
    const params = [Number(payoutId), String(gatewayRef)];
    let sql = `UPDATE payments.payout SET gateway_ref = $2`;
    if (bankRef) { params.push(String(bankRef)); sql += `, bank_ref = $${params.length}`; }
    sql += `, updated_at = now() WHERE id = $1 AND gateway_ref IS NULL RETURNING ${PAYOUT_COLUMNS}`;
    return target.one(sql, params);
  }

  async appendNote(target, { payoutId, note }) {
    return target.one(
      `UPDATE payments.payout
          SET note = TRIM(BOTH ' · ' FROM COALESCE(note, '') || ' · ' || $2), updated_at = now()
        WHERE id = $1
        RETURNING ${PAYOUT_COLUMNS}`,
      [Number(payoutId), String(note || '').slice(0, 300)]
    );
  }
}

module.exports = { PayoutRepo };
