'use strict';

/**
 * SubscriptionRepo — SQL over `payments.subscription` joined to `payments.plan`, which
 * is how entitlements are answered (§8.6: notify asks "is this landlord premium?").
 *
 * A subscription row is only ever made live by a paid `plan` charge — i.e. by
 * WebhookService — so this repository has no "activate" method; `insert` creates the
 * intent (status per §5) and `transition` is always a guarded from-status UPDATE.
 */
const SUB_COLUMNS = `
  s.id, s.user_id, s.plan_id, s.status, s.gateway_sub, s.renews_at, s.created_at,
  p.code AS plan_code, p.name AS plan_name, p.amount_zar, p.period, p.perks`;

const SUB_FROM = `FROM payments.subscription s JOIN payments.plan p ON p.id = s.plan_id`;

class SubscriptionRepo {
  constructor(db) {
    this.db = db;
  }

  /** The landlord's current plan relationship — newest row, whatever its status. */
  async currentForUser(userId, { target = this.db } = {}) {
    return target.one(
      `SELECT ${SUB_COLUMNS} ${SUB_FROM} WHERE s.user_id = $1 ORDER BY s.id DESC LIMIT 1`,
      [Number(userId)]
    );
  }

  /** Only active/past_due subscriptions count as money still owed or entitlement live. */
  async liveForUser(userId, { target = this.db } = {}) {
    return target.one(
      `SELECT ${SUB_COLUMNS} ${SUB_FROM}
        WHERE s.user_id = $1 AND s.status IN ('active','past_due')
        ORDER BY s.id DESC LIMIT 1`,
      [Number(userId)]
    );
  }

  async byId(subscriptionId, { target = this.db } = {}) {
    return target.one(
      `SELECT ${SUB_COLUMNS} ${SUB_FROM} WHERE s.id = $1`,
      [Number(subscriptionId)]
    );
  }

  async lock({ subscriptionId, target }) {
    return target.one(
      `SELECT ${SUB_COLUMNS} ${SUB_FROM} WHERE s.id = $1 FOR UPDATE`,
      [Number(subscriptionId)]
    );
  }

  /** Gateway subscription code, used by `subscription.renew` / `invoice.payment_failed`. */
  async byGatewaySub(code, { target = this.db } = {}) {
    const value = String(code || '').trim();
    if (!value) return null;
    return target.one(
      `SELECT ${SUB_COLUMNS} ${SUB_FROM} WHERE s.gateway_sub = $1 ORDER BY s.id DESC LIMIT 1`,
      [value]
    );
  }

  /**
   * Rows joined by user (GET /internal/subscriptions, §8.4's `/internal/subscriptions`
   * line in ARCHITECTURE §3).
   */
  async search({ userId, status, limit = 50 } = {}) {
    const params = [];
    const where = [];
    if (userId) { params.push(Number(userId)); where.push(`s.user_id = $${params.length}`); }
    if (status) { params.push(String(status)); where.push(`s.status = $${params.length}`); }
    params.push(Math.min(Number(limit) || 50, 200));
    return this.db.all(
      `SELECT ${SUB_COLUMNS} ${SUB_FROM}
        ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY s.id DESC LIMIT $${params.length}`,
      params
    );
  }

  async history({ userId, limit = 40 }) {
    return this.db.all(
      `SELECT id, row_id, from_state, to_state, by_actor, at
         FROM payments.money_history
        WHERE table_name = 'subscription'
          AND row_id IN (SELECT id FROM payments.subscription WHERE user_id = $1)
        ORDER BY at DESC, id DESC LIMIT $2`,
      [Number(userId), Math.min(Number(limit) || 40, 200)]
    );
  }

  // ----------------------------------------------------------------- writes

  async insert(target, { userId, planId, gatewaySub = null, renewsAt = null, status = 'active' }) {
    return target.one(
      `INSERT INTO payments.subscription (user_id, plan_id, status, gateway_sub, renews_at)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [Number(userId), Number(planId), String(status), gatewaySub ? String(gatewaySub) : null, renewsAt]
    );
  }

  /** Guarded from→to (§5). renews_at/gateway_sub are optional side-writes. */
  async transition(target, { subscriptionId, from, to, renewsAt = null, gatewaySub = undefined }) {
    const params = [Number(subscriptionId), String(from), String(to)];
    const sets = ['status = $3'];
    if (renewsAt !== null) { params.push(renewsAt); sets.push(`renews_at = $${params.length}`); }
    if (gatewaySub !== undefined) { params.push(gatewaySub ? String(gatewaySub) : null); sets.push(`gateway_sub = $${params.length}`); }
    return target.one(
      `UPDATE payments.subscription SET ${sets.join(', ')}
        WHERE id = $1 AND status = $2
        RETURNING id`,
      params
    );
  }

  /** Plan switch of a still-live subscription: same row, new plan + next billing date. */
  async replan(target, { subscriptionId, planId, renewsAt, gatewaySub = undefined, expectStatus = 'active' }) {
    const params = [Number(subscriptionId), Number(planId), renewsAt, String(expectStatus)];
    const sets = ['plan_id = $2', 'renews_at = $3', "status = 'active'"];
    if (gatewaySub !== undefined) {
      params.push(gatewaySub ? String(gatewaySub) : null);
      sets.push(`gateway_sub = $${params.length}`);
    }
    return target.one(
      `UPDATE payments.subscription
          SET ${sets.join(', ')}
        WHERE id = $1 AND status = $4
        RETURNING id`,
      params
    );
  }
}

module.exports = { SubscriptionRepo };
