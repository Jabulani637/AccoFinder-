'use strict';

/**
 * LedgerRepo — the three tables that make the money trail auditable, and the ONLY place
 * that writes them:
 *
 *   gateway_event    what the gateway told us (UNIQUE(source,event_id) = idempotency)
 *   money_history    every state change of a charge / payout / subscription / lease / bill / mandate (§5)
 *   payments.events  the outbox every other service pulls (§3.4)
 *
 * `recordEvent` is deliberately the FIRST statement of the webhook transaction:
 * ON CONFLICT DO NOTHING means a duplicate delivery either returns no row (already
 * processed → the transaction does nothing) or blocks on the unique index until the
 * first delivery commits. That is the whole idempotency design — no "have I seen this?"
 * SELECT that a concurrent retry could slip past.
 */
const HISTORY_TABLES = ['charge', 'payout', 'subscription', 'lease', 'bill', 'mandate'];

class LedgerRepo {
  constructor(db) {
    this.db = db;
  }

  static get TABLES() { return HISTORY_TABLES; }

  /** Whitelisted fields kept in gateway_event.payload — no PANs, no raw card blobs. */
  static sanitisePayload(data) {
    if (!data || typeof data !== 'object') return {};
    const keep = ['id', 'domain', 'status', 'message', 'reason', 'reference', 'amount', 'currency',
      'channel', 'gateway', 'paid_at', 'created_at', 'timestamp', 'transfer_code', 'refund_status',
      'next_bill_date', 'transaction_date', 'metadata'];
    const out = {};
    for (const key of keep) if (data[key] !== undefined) out[key] = data[key];
    if (data.customer && typeof data.customer === 'object') {
      out.customer = {
        id: data.customer.id,
        email: data.customer.email,
        code: data.customer.code || data.customer.customer_code,
      };
    }
    if (data.authorization && typeof data.authorization === 'object') {
      out.authorization = {
        authorization_code: data.authorization.authorization_code,
        last4: data.authorization.last4,
        brand: data.authorization.brand,
      };
    }
    if (data.subscription && typeof data.subscription === 'object') {
      out.subscription = { id: data.subscription.id, plan: data.subscription.plan };
    }
    if (Array.isArray(data.transfers)) {
      out.transfers = data.transfers.slice(-2).map((t) => ({
        id: t.id, status: t.status, reference: t.reference, amount: t.amount,
      }));
    }
    return out;
  }

  /**
   * @returns {Promise<{id:number|null, duplicate:boolean}>}
   */
  async recordEvent(target, { source, eventId, type, payload }) {
    const row = await target.one(
      `INSERT INTO payments.gateway_event (source, event_id, type, payload)
       VALUES ($1, $2, $3, $4::jsonb)
       ON CONFLICT (source, event_id) DO NOTHING
       RETURNING id`,
      [String(source), String(eventId).slice(0, 190), String(type).slice(0, 90),
        JSON.stringify(LedgerRepo.sanitisePayload(payload || {}))]
    );
    return row ? { id: Number(row.id), duplicate: false } : { id: null, duplicate: true };
  }

  /** CONTRACTS §5: every transition appends to money_history before anyone sees it. */
  async insertHistory(target, { table, rowId, fromState, toState, actor = 'system' }) {
    if (!HISTORY_TABLES.includes(String(table))) {
      throw new Error(`money_history table_name must be one of ${HISTORY_TABLES.join(', ')}`);
    }
    return target.exec(
      `INSERT INTO payments.money_history (table_name, row_id, from_state, to_state, by_actor)
       VALUES ($1, $2, $3, $4, $5)`,
      [String(table), Number(rowId), fromState ? String(fromState) : null, String(toState), String(actor).slice(0, 60)]
    );
  }

  /** CONTRACTS §3.4 outbox: charge.paid / payout.completed / subscription.* (§5 names). */
  async insertEvent(target, { type, actor = '', payload = {} }) {
    return target.one(
      `INSERT INTO payments.events (type, actor, payload)
       VALUES ($1, $2::text, $3::jsonb)
       RETURNING id`,
      [String(type), String(actor === null || actor === undefined ? '' : actor), JSON.stringify(payload || {})]
    );
  }

  /** The audit trail of one or more rows — the receipt page and /internal/charges/:id. */
  async historyFor({ table, rowIds = [], limit = 60, target = this.db }) {
    if (!HISTORY_TABLES.includes(String(table)) || !rowIds.length) return [];
    return (target || this.db).all(
      `SELECT id, table_name, row_id, from_state, to_state, by_actor, at
         FROM payments.money_history
        WHERE table_name = $1 AND row_id = ANY($2::bigint[])
        ORDER BY at DESC, id DESC
        LIMIT $3`,
      [table, rowIds.map(Number), Math.min(Number(limit) || 60, 200)]
    );
  }

  /** Newest webhook deliveries — staff ledger oversight and the /api/ready detail. */
  async recentGatewayEvents({ limit = 20, source = null } = {}) {
    const params = [Math.min(Number(limit) || 20, 100)];
    let sql = `SELECT id, source, event_id, type, processed_at
                 FROM payments.gateway_event`;
    if (source) {
      params.push(String(source));
      sql += ` WHERE source = $${params.length}`;
    }
    sql += ' ORDER BY id DESC LIMIT $1';
    return this.db.all(sql, params);
  }

  async countGatewayEvents() {
    const n = await this.db.value(`SELECT COUNT(*)::bigint AS n FROM payments.gateway_event`);
    return Number(n) || 0;
  }
}

module.exports = { LedgerRepo };
