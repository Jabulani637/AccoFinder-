'use strict';
const { HttpClient } = require('./HttpClient');
const { CircuitBreaker } = require('./CircuitBreaker');
const { Money } = require('./Money');

/**
 * NotifyClient — the only reason payments ever calls another service besides account:
 * the notification engine meters premium email/SMS sends per owner (CONTRACTS §8.5),
 * and the landlord's monthly `usage` charge is built from those rows.
 *
 *   GET  <CF_NOTIFY>/internal/usage?owner_user_id=&from=&to=   → { rows:[{id,cost_minor,…}] }
 *   POST <CF_NOTIFY>/internal/billing/mark-billed {ids}        → { marked:n }
 *
 * Both are ≤ 2 s, retried once on connection errors, behind a per-peer breaker.
 * If notify is down, invoicing returns an explicit "usage unavailable" result and
 * creates nothing — a half-billed month is far worse than a retryable 424, and the
 * billing page still renders (ARCHITECTURE §9.1 rule 3).
 */
class NotifyClient {
  constructor({ config, logger, http }) {
    this.config = config;
    this.logger = logger;
    this.breaker = new CircuitBreaker({
      name: 'notify',
      threshold: config.identityBreakerThreshold || 3,
      openMs: config.httpBreakerMs || 15000,
      logger,
    });
    this.http = http || new HttpClient({
      baseUrl: config.notifyUrl,
      name: 'notify',
      timeoutMs: config.httpTimeoutMs || 2000,
      logger,
      breaker: this.breaker,
      defaultHeaders: { 'x-internal-token': config.internalSecret },
    });
  }

  get available() {
    return this.breaker.available;
  }

  /**
   * @returns {Promise<{ok:boolean, rows:Array<{id:number, channel:string, cost_cents:number, notification_id:number, created_at:string}>, problem?:string}>}
   */
  async unbilledUsage({ ownerUserId, from, to }) {
    try {
      const res = await this.http.get('/internal/usage', {
        query: { owner_user_id: ownerUserId, from, to },
      });
      if (!res.ok) {
        const code = (res.body && res.body.error && res.body.error.code) || `notify_${res.status}`;
        this.lastProblem = `notify answered ${res.status} (${code})`;
        return { ok: false, rows: [], problem: this.lastProblem, code };
      }
      const rows = (res.body && (res.body.rows || res.body.usage)) || [];
      const costCents = Number.isFinite(Number(res.body && res.body.cost_minor_total))
        ? Money.round(Number(res.body.cost_minor_total))
        : rows.reduce((sum, r) => sum + (Number(r.cost_minor) || 0), 0);
      return {
        ok: true,
        rows: rows.map((r) => ({
          id: Number(r.id),
          channel: String(r.channel || ''),
          notification_id: Number(r.notification_id) || null,
          cost_cents: Number(r.cost_minor) || 0,
          created_at: r.created_at || null,
        })),
        cost_cents: costCents,
      };
    } catch (err) {
      this.lastProblem = err.cause || err.message;
      return { ok: false, rows: [], problem: `notify is not reachable (${this.lastProblem})`, code: 'notify_unavailable' };
    }
  }

  /** Tell notify those rows are billed — only after our usage charge row is committed. */
  async markBilled(ids) {
    if (!ids || !ids.length) return { ok: true, marked: 0 };
    try {
      const res = await this.http.post('/internal/billing/mark-billed', { ids: ids.map(Number) });
      if (!res.ok) {
        this.lastProblem = `notify refused mark-billed (${res.status})`;
        return { ok: false, marked: 0, problem: this.lastProblem };
      }
      this.breaker.onSuccess();
      return { ok: true, marked: Number(res.body && res.body.marked) || ids.length };
    } catch (err) {
      this.lastProblem = err.cause || err.message;
      return { ok: false, marked: 0, problem: `notify is not reachable (${this.lastProblem})` };
    }
  }

  /**
   * CONTRACTS §4/§6: payments never sends email/SMS itself — it asks the notification engine after
   * a money transaction has committed. Deliberately cannot throw: a dead notify engine must never
   * roll back or hide a payment.
   *
   * `vars` are the facts and notify writes the sentence (§52): a kind that is in notify's catalog
   * renders its own copy, icon and channel set, so a new money notice no longer means editing two
   * services. `title`/`body` remain for the notice whose wording only the ledger knows, and are sent
   * only when given — the caller's copy wins in `Templates.render()`, so a default of our own would
   * silently override the catalog every time. Hence no default title here, where the old one was.
   *
   * All three channels are asked for on purpose: `DeliveryPolicy` is what decides, per kind, per
   * entitlement, per recipient consent and per address, and a transactional money kind gets past the
   * plan gate there rather than being pre-filtered here.
   */
  async paymentNotice({
    recipientUserId, ownerUserId = null, kind, title = '', body = '', vars = {}, link = '/',
    channels = ['inapp', 'email', 'sms'],
  }) {
    if (!recipientUserId) return { ok: false, problem: 'no recipient' };
    if (!kind) return { ok: false, problem: 'no notice kind' };
    try {
      const res = await this.http.post('/api/notify', {
        recipient_user_id: Number(recipientUserId),
        kind: String(kind),
        ...(String(title || '').trim() ? { title: String(title).slice(0, 120) } : {}),
        ...(String(body || '').trim() ? { body: String(body).slice(0, 500) } : {}),
        vars: vars && typeof vars === 'object' ? vars : {},
        link: this.absoluteLink(link),
        channels,
        owner_user_id: Number(ownerUserId || recipientUserId),
      });
      if (!res.ok) {
        this.lastProblem = `notify answered ${res.status}`;
        return { ok: false, problem: this.lastProblem };
      }
      this.breaker.onSuccess();
      return { ok: true, notification_id: Number(res.body && res.body.notification_id) || null };
    } catch (err) {
      this.lastProblem = err.cause || err.message;
      return { ok: false, problem: `notify is not reachable (${this.lastProblem})` };
    }
  }

  /**
   * A notice's link is a page on payments' own site — the receipt, the plan page — so it
   * leaves with the origin that serves it. Left relative, both the engine's email and the
   * website's bell read it against accofinder.localhost, where `/invoices/17` is no page.
   */
  absoluteLink(link) {
    const raw = String(link || '/').trim();
    if (!raw || /^https?:\/\//i.test(raw)) return raw;
    const base = String(this.config.publicUrl || '').replace(/\/+$/, '');
    return base ? `${base}${raw.startsWith('/') ? '' : '/'}${raw}` : raw;
  }

  state() {
    return { available: this.available, breaker: this.breaker.stateJson(), last_problem: this.lastProblem || null };
  }
}

module.exports = { NotifyClient };
