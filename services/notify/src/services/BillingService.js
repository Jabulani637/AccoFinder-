'use strict';
const { HttpError } = require('../core/HttpError');
const { Validators } = require('../core/Validators');

/**
 * BillingService — the money-adjacent read side of the engine, exposed only to
 * services/payments over the internal endpoints (docs/CONTRACTS.md §4
 * `GET /internal/usage`, `POST /internal/billing/mark-billed`; §8.5).
 *
 * Phase 5 brief §5: the notification engine never charges anybody. It records what a
 * send cost (a gateway price snapshot in ZAR cents, `billed = false`) and payments
 * turns those rows into an invoice, then tells us the invoice happened so the same
 * cents are never billed twice. `mark-billed` is idempotent for exactly that reason.
 */
class BillingService {
  static BILLABLE = ['all', 'unbilled', 'billed'];

  constructor({ usage, events, config, logger }) {
    this.usage = usage;
    this.events = events;
    this.config = config;
    this.logger = logger;
  }

  /** ?from=&to= accept ISO dates; a bad one is a 422, not an unbounded table scan. */
  static window(query = {}) {
    const from = Validators.timestamp(query.from, { name: 'from' });
    const to = Validators.timestamp(query.to, { name: 'to' });
    const errors = {};
    if (from.error) errors.from = from.error;
    if (to.error) errors.to = to.error;
    if (Object.keys(errors).length) throw HttpError.validation('Check the period you asked for', errors);
    return { from: from.value, to: to.value };
  }

  static billedFilter(raw) {
    const v = String(raw || 'unbilled').toLowerCase();
    return BillingService.BILLABLE.includes(v) ? v : 'unbilled';
  }

  /** GET /internal/usage?owner_user_id=&from=&to=&billed= */
  async usageFor(query = {}) {
    const owner = Validators.id(query.owner_user_id ?? query.owner, { name: 'owner_user_id' });
    if (owner.error) throw HttpError.validation('Check the owner you asked for', { owner_user_id: owner.error });
    const { from, to } = BillingService.window(query);
    const billed = BillingService.billedFilter(query.billed);
    const limit = Validators.int(query.limit, { min: 1, max: 2000, fallback: 500, name: 'limit' });
    if (limit.error) throw HttpError.validation('Check the limit you asked for', { limit: limit.error });

    const rows = await this.usage.list({ ownerUserId: owner.value, from, to, billed, limit: limit.value });
    const summary = await this.usage.summary({ ownerUserId: owner.value, billed });
    return {
      owner_user_id: owner.value,
      from: from ? from.toISOString() : null,
      to: to ? to.toISOString() : null,
      billed,
      costs: this.config.costs,
      summary: {
        sends: Number(summary.sends || 0),
        cost_minor: Number(summary.cost_minor || 0),
        emails: Number(summary.emails || 0),
        sms: Number(summary.sms || 0),
        unbilled_sends: Number(summary.unbilled_sends || 0),
        unbilled_cost_minor: Number(summary.unbilled_cost_minor || 0),
      },
      rows: rows.map((r) => ({ ...r, id: String(r.id), notification_id: String(r.notification_id) })),
      count: rows.length,
    };
  }

  /**
   * The same numbers `GET /internal/usage` gives payments, but scoped to the
   * signed-in owner so the notify panel can show a landlord what they are being
   * billed for (Phase 5 §5: "usage is metered per owner").
   */
  async summaryFor(user) {
    const ownerUserId = Validators.positiveId(user && user.id);
    if (!ownerUserId) return null;
    const [summary, rows] = await Promise.all([
      this.usage.summary({ ownerUserId, billed: 'all' }),
      this.usage.list({ ownerUserId, billed: 'all', limit: 10 }),
    ]);
    return {
      owner_user_id: ownerUserId,
      costs: this.config.costs,
      sends: Number(summary.sends || 0),
      cost_minor: Number(summary.cost_minor || 0),
      emails: Number(summary.emails || 0),
      sms: Number(summary.sms || 0),
      unbilled_sends: Number(summary.unbilled_sends || 0),
      unbilled_cost_minor: Number(summary.unbilled_cost_minor || 0),
      recent: rows.map((r) => ({
        id: String(r.id),
        channel: r.channel,
        notification_id: String(r.notification_id),
        cost_minor: r.cost_minor,
        billed: r.billed,
        created_at: r.created_at,
      })),
    };
  }

  /**
   * POST /internal/billing/mark-billed {ids:[…]} — called after payments puts the
   * rows on a settled invoice. Re-sending the same ids changes 0 rows and still
   * answers 200, because an invoice retry must not fail.
   */
  async markBilled(input = {}) {
    let ids = input.ids;
    if (typeof ids === 'string') {
      try { ids = JSON.parse(ids); } catch (err) { ids = ids.split(/[\s,]+/); }
    }
    if (!Array.isArray(ids)) ids = ids === undefined || ids === null ? [] : [ids];
    const clean = ids.map((v) => Validators.positiveId(v)).filter(Boolean);
    if (!clean.length) throw HttpError.validation('Pass {"ids":[1,2]} — at least one usage_log id', { ids: 'no valid ids supplied' });

    const owner = Validators.id(input.owner_user_id ?? input.owner, { name: 'owner_user_id' });
    if (owner.error) throw HttpError.validation('Check the owner you scoped this to', { owner_user_id: owner.error });

    const result = await this.usage.markBilled(clean, { ownerUserId: owner.value });
    if (this.events) {
      await this.events.insert('billing.marked_billed', {
        actor: 'service:payments',
        payload: { ids: clean.map(String), updated: result.updated, owner_user_id: owner.value },
      }).catch((err) => { if (this.logger) this.logger.warn(`billing event failed: ${err.message}`); });
    }
    if (this.logger) {
      this.logger.info(`mark-billed asked=${clean.length} updated=${result.updated} owner=${owner.value || 'any'}`);
    }
    return { requested: clean.length, updated: result.updated, ids: clean.map(String), owner_user_id: owner.value };
  }
}

module.exports = { BillingService };
