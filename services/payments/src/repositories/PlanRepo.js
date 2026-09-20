'use strict';
const { Money } = require('../core/Money');

/**
 * PlanRepo + SubscriptionRepo live in separate files (CONVENTIONS: one class per file);
 * this is the plan read side — the price list, which the schema seeds and staff may
 * reconfigure (Phase 7.1). Prices are read from HERE and nowhere else: a browser can
 * never choose what a plan costs.
 */
const PLAN_COLUMNS = 'id, code, name, amount_zar, period, perks';

class PlanRepo {
  constructor(db) {
    this.db = db;
  }

  async all() {
    const rows = await this.db.all(`SELECT ${PLAN_COLUMNS} FROM payments.plan ORDER BY amount_zar ASC, id ASC`);
    return rows.map(PlanRepo.shape);
  }

  async byCode(code) {
    const row = await this.db.one(`SELECT ${PLAN_COLUMNS} FROM payments.plan WHERE code = $1`, [String(code)]);
    return row ? PlanRepo.shape(row) : null;
  }

  async byId(id) {
    const row = await this.db.one(`SELECT ${PLAN_COLUMNS} FROM payments.plan WHERE id = $1`, [Number(id)]);
    return row ? PlanRepo.shape(row) : null;
  }

  /** Staff plan config (Phase 7.1): price/period/name/perks — never called by a browser flow. */
  async update(target, { code, amountCents, period, name, perks }) {
    const params = [String(code)];
    const sets = [];
    if (amountCents !== null && amountCents !== undefined) {
      params.push(Money.sql(amountCents));
      sets.push(`amount_zar = $${params.length}`);
    }
    if (period) {
      params.push(String(period));
      sets.push(`period = $${params.length}`);
    }
    if (name) {
      params.push(String(name));
      sets.push(`name = $${params.length}`);
    }
    if (perks && Object.keys(perks).length) {
      params.push(JSON.stringify(perks));
      sets.push(`perks = $${params.length}::jsonb`);
    }
    if (!sets.length) return this.byCode(code);
    const row = await target.one(
      `UPDATE payments.plan SET ${sets.join(', ')} WHERE code = $1 RETURNING ${PLAN_COLUMNS}`,
      params
    );
    return row ? PlanRepo.shape(row) : null;
  }

  /** plan row → the shape the billing page + models/Subscription consume. */
  static shape(row) {
    const perks = row.perks && typeof row.perks === 'object' ? row.perks : {};
    const cents = Money.centsOf(row.amount_zar);
    return {
      id: Number(row.id),
      code: row.code,
      name: row.name,
      amount_zar: Money.decimal(cents),
      amount_cents: cents,
      currency: 'ZAR',
      period: row.period,
      perks,
      max_listings: Number.isFinite(Number(perks.max_listings)) ? Number(perks.max_listings) : null,
      email_sms: perks.email_sms === true,
      renewal_label: row.period === 'year' ? 'per year' : 'per month',
    };
  }
}

module.exports = { PlanRepo };
