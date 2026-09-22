'use strict';
const { HttpClient } = require('./HttpClient');
const { CircuitBreaker } = require('./CircuitBreaker');
const { Logger } = require('./Logger');

/**
 * NotifyClient — CONTRACTS §6: a service that wants a user notified asks the
 * notification engine, it never writes notification rows and never sends email/SMS.
 *
 *   POST <CF_NOTIFY>/api/notify {recipient_user_id, owner_user_id, kind, title?, body?,
 *                                vars, link, channels}
 *
 * `send` deliberately cannot throw. The landlord decision that triggered it has
 * already committed; a dead engine must not turn a successful approve into a 502, so
 * the notice is dropped, counted and logged instead (ARCHITECTURE §9.1 rule 3).
 *
 * Most callers pass a `kind` plus `vars` and let the engine's catalog write the copy.
 * The acceptance letter (§10) is the exception: a landlord wrote it in their own portal,
 * so it is passed as `title`/`body`, and the landlord's `owner` is named because it is
 * their plan that pays for the email or SMS and their usage that grows.
 */
class NotifyClient {
  constructor({ config, http = null }) {
    this.internalSecret = config.internalSecret;
    this.http = http || new HttpClient({
      baseUrl: config.urls.notifyApi,
      name: 'notify',
      timeoutMs: Number(config.notifyTimeoutMs || config.httpTimeoutMs),
      // A POST that is answered twice would notify a landlord twice, so this one is
      // allowed to time out but never to repeat.
      retries: 0,
      breaker: new CircuitBreaker({
        name: 'notify', threshold: config.breakerThreshold, openMs: config.breakerOpenMs, logger: Logger,
      }),
    });
    /** A bell poll is background work: an empty badge costs more than a slow one. */
    this.bellHttp = http || new HttpClient({
      baseUrl: config.urls.notifyApi,
      name: 'notify-bell',
      timeoutMs: Number(config.notifyBellTimeoutMs || 4000),
      // Read-only, so the extra attempt is free.
      breaker: new CircuitBreaker({
        name: 'notify-bell', threshold: config.breakerThreshold, openMs: config.breakerOpenMs, logger: Logger,
      }),
    });
    this.stats = { sent: 0, failed: 0 };
    this.lastProblem = null;
  }

  /**
   * @param {{recipient: number|string, kind: string, vars?: object, link?: string,
   *          title?: string, body?: string, channels?: string[], owner?: number|string}} notice
   * @returns {Promise<{ok: boolean, notification_id?: string, problem?: string}>}
   */
  async send({ recipient, kind, vars = {}, link = '', title = '', body = '', channels = null, owner = null }) {
    const to = Number(recipient);
    if (!Number.isInteger(to) || to <= 0) return { ok: false, problem: 'no recipient' };
    const ownerUser = Number(owner);
    try {
      const { status, data } = await this.http.request('/api/notify', {
        method: 'POST',
        body: {
          recipient_user_id: to,
          owner_user_id: Number.isInteger(ownerUser) && ownerUser > 0 ? ownerUser : undefined,
          kind: String(kind),
          vars,
          link: String(link || ''),
          title: String(title || ''),
          body: String(body || ''),
          channels: Array.isArray(channels) && channels.length ? channels : ['inapp'],
        },
        headers: { 'X-Internal-Token': this.internalSecret, 'X-Acting-Service': 'portal' },
      });
      if (!data || !data.notification_id) {
        const message = (data && data.error && (data.error.message || data.error.code)) || `notify replied ${status}`;
        this.stats.failed += 1;
        this.lastProblem = message;
        Logger.warn(`notify ${kind} → user ${to} refused: ${message}`);
        return { ok: false, problem: message };
      }
      this.stats.sent += 1;
      return { ok: true, notification_id: String(data.notification_id) };
    } catch (err) {
      this.stats.failed += 1;
      this.lastProblem = err.message;
      Logger.warn(`notify ${kind} → user ${to} dropped: ${err.message}`);
      return { ok: false, problem: err.message };
    }
  }

  /** Which engine face is failing fast, for /api/ready (§9.2). */
  peerStatus() {
    const out = {};
    for (const [key, client] of [['notify', this.http], ['notify_bell', this.bellHttp]]) {
      const breaker = client && client.breaker;
      out[key] = breaker && breaker.isBroken() ? `circuit_open (${breaker.lastProblem})` : 'ok';
    }
    return out;
  }

  headers() {
    return { 'X-Internal-Token': this.internalSecret, 'X-Acting-Service': 'portal' };
  }

  /**
   * §9 one bell: the portal's navbar asks the engine for one member's feed instead of
   * keeping notification SQL of its own. Never throws — a missing badge is not worth
   * losing the page it hangs off (ARCHITECTURE §9.1).
   * @returns {Promise<{ok:boolean, items?:Array, unread?:number, problem?:string}>}
   */
  async inbox(userId, { limit = 12 } = {}) {
    const to = Number(userId);
    if (!Number.isInteger(to) || to <= 0) return { ok: false, problem: 'no user' };
    try {
      const { status, data } = await this.bellHttp.get(
        `/internal/inbox?user_id=${to}&limit=${Number(limit) || 12}`, this.headers(),
      );
      if (!data || !Array.isArray(data.items)) {
        const message = (data && data.error && (data.error.message || data.error.code)) || `notify replied ${status}`;
        this.lastProblem = message;
        return { ok: false, problem: message };
      }
      return { ok: true, ...data };
    } catch (err) {
      this.lastProblem = err.message;
      return { ok: false, problem: err.message };
    }
  }

  /** @returns {Promise<{ok:boolean, updated?:number, unread?:number, problem?:string}>} */
  async markRead(userId, ids = []) {
    const to = Number(userId);
    if (!Number.isInteger(to) || to <= 0) return { ok: false, problem: 'no user' };
    try {
      const { status, data } = await this.bellHttp.post('/internal/read', { user_id: to, ids }, this.headers());
      if (!data || typeof data.updated !== 'number') {
        const message = (data && data.error && (data.error.message || data.error.code)) || `notify replied ${status}`;
        this.lastProblem = message;
        return { ok: false, problem: message };
      }
      return { ok: true, ...data };
    } catch (err) {
      this.lastProblem = err.message;
      return { ok: false, problem: err.message };
    }
  }
}

module.exports = { NotifyClient };
