'use strict';
const { Money } = require('../core/Money');
const { HttpError } = require('../core/HttpError');
const { Validators } = require('../core/Validators');

/**
 * UsageService — CONTRACTS §8.5's money half: services/notify meters every premium
 * email/SMS send per owner, and this turns a landlord's unbilled metering rows into ONE
 * `usage` charge on his account:
 *
 *   GET  <notify>/internal/usage?owner_user_id=&from=&to=   → rows + cost
 *   POST <payments>/internal/usage/invoice {user_id,from,to} → one `usage` charge
 *   POST <notify>/internal/billing/mark-billed {ids}         → only after our row exists
 *
 * If notify is unreachable the answer is a 424 and NOTHING is created: a half-billed
 * month that has to be reversed is worse than a retryable error, and the billing page
 * still renders (ARCHITECTURE §9.1 rule 3). The mark-billed call is best-effort after
 * commit — if notify is down by then, its rows stay unbilled and the next invoice picks
 * them up, which is the safe direction to fail.
 */
class UsageService {
  constructor({ db, config, logger, notify, chargeSvc, ledger }) {
    this.db = db;
    this.config = config;
    this.logger = logger.child ? logger.child('usage') : logger;
    this.notify = notify;
    this.charges = chargeSvc;
    this.ledger = ledger;
  }

  /** @returns {Promise<{ok:boolean, rows:object[], cost_cents:number, problem?:string}>} */
  async preview({ ownerUserId, from = null, to = null }) {
    const userId = Validators.positiveId(ownerUserId);
    if (!userId) throw HttpError.notFound('user_id must be a positive integer');
    const usage = await this.notify.unbilledUsage({ ownerUserId: userId, from, to });
    if (!usage.ok) {
      return { ok: false, rows: [], cost_cents: 0, problem: usage.problem, code: usage.code || 'notify_unavailable' };
    }
    return {
      ok: true,
      rows: usage.rows,
      cost_cents: usage.cost_cents,
      cost_zar: Money.decimal(usage.cost_cents),
      channels: UsageService.byChannel(usage.rows),
      range: { from, to },
    };
  }

  /** Raise the charge for a landlord's metered premium sends. */
  async invoice(input = {}, { actor = 'service:peer' } = {}) {
    const { values, errors } = Validators.usageInvoice(input || {});
    if (Object.keys(errors).length) throw HttpError.validation('Check the highlighted fields', errors);

    const usage = await this.notify.unbilledUsage({ ownerUserId: values.user_id, from: values.from, to: values.to });
    if (!usage.ok) {
      throw HttpError.dependency(
        'notify_unavailable',
        `The notification engine is not answering (${usage.problem}), so usage cannot be billed — nothing was created`,
        { user_id: values.user_id }
      );
    }
    if (!usage.rows.length || usage.cost_cents <= 0) {
      return { ok: true, charge: null, billed_rows: 0, cost_cents: 0, message: 'No unbilled premium email/SMS usage for that period.' };
    }

    const ids = usage.rows.map((r) => Number(r.id)).filter(Boolean);
    const created = await this.charges.create({
      userId: values.user_id,
      kind: 'usage',
      amountCents: usage.cost_cents,
      meta: {
        usage_rows: ids.length,
        usage_ids: ids.slice(0, 12).join(','),
        channels: UsageService.channelLabel(usage.rows),
        from: values.from,
        to: values.to,
      },
      actor: `${actor}/usage`,
    });

    // Our row exists and is committed → only now tell notify it is billed.
    const marked = await this.notify.markBilled(ids);
    this.logger.info(`usage invoice user=${values.user_id} rows=${ids.length} cost=${Money.sql(usage.cost_cents)} marked=${marked.ok ? marked.marked : 0}`);

    return {
      ok: true,
      charge: created.charge,
      checkout_url: created.checkout_url,
      reference: created.reference,
      gateway: created.gateway,
      billed_rows: ids.length,
      cost_cents: usage.cost_cents,
      cost_zar: Money.decimal(usage.cost_cents),
      marked_billed: marked.ok ? marked.marked : 0,
      ...(marked.ok ? {} : { notify_problem: marked.problem, message: 'Charge created but notify could not be told it is billed — its rows stay unbilled and will be picked up next time.' }),
    };
  }

  static byChannel(rows) {
    const out = {};
    for (const row of rows || []) {
      const key = String(row.channel || 'other');
      out[key] = (out[key] || 0) + 1;
    }
    return out;
  }

  static channelLabel(rows) {
    const counts = UsageService.byChannel(rows);
    const parts = Object.entries(counts).map(([channel, n]) => `${n} ${channel}`);
    return parts.length ? parts.join(' + ') : 'premium sends';
  }
}

module.exports = { UsageService };
