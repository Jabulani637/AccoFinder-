'use strict';
const HttpClient = require('./HttpClient');
const { CircuitBreaker } = require('./CircuitBreaker');

/**
 * NotifyClient — CONTRACTS §6: a service that wants a user notified asks the
 * notification engine; it never writes notification rows and never sends email/SMS.
 *
 *   POST <CF_NOTIFY>/api/notify {recipient_user_id, kind, vars, link, channels}
 *
 * `send` deliberately cannot throw. The application that triggered it has already
 * committed, so a dead engine drops and counts the notice instead of turning a
 * successful apply into a 502 (ARCHITECTURE §9.1 rule 3). Only in-app is asked for:
 * premium channels are the recipient owner's entitlement and the engine decides them.
 */
class NotifyClient {
  /** @param {{config: object, logger?: object, http?: HttpClient}} deps */
  constructor({ config, logger = null, http = null }) {
    this.internalSecret = config.internalSecret;
    this.logger = logger ? logger.child('notify') : null;
    this.http = http || new HttpClient({
      baseUrl: config.notifyUrl,
      name: 'notify',
      timeoutMs: 2000,
      logger,
      // A POST that is answered twice would notify a landlord twice, so this one is
      // allowed to time out but never to repeat.
      retries: 0,
      breaker: new CircuitBreaker({ name: 'notify', threshold: config.breakerThreshold, openMs: config.breakerOpenMs, logger }),
    });
    /** A bell poll is background work: an empty badge costs a member more than a slow one. */
    this.bellHttp = http || new HttpClient({
      baseUrl: config.notifyUrl,
      name: 'notify-bell',
      timeoutMs: Number(config.notifyBellTimeoutMs || 4000),
      logger,
      // Read-only, so the extra attempt is free.
      breaker: new CircuitBreaker({ name: 'notify-bell', threshold: config.breakerThreshold, openMs: config.breakerOpenMs, logger }),
    });
    this.stats = { sent: 0, failed: 0 };
    this.lastProblem = null;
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

  /**
   * @param {{recipient: number|string, kind: string, vars?: object, link?: string}} notice
   * @returns {Promise<{ok: boolean, notification_id?: string, problem?: string}>}
   */
  async send({ recipient, kind, vars = {}, link = '' }) {
    const to = Number(recipient);
    if (!Number.isInteger(to) || to <= 0) return { ok: false, problem: 'no recipient' };
    try {
      const res = await this.http.post('/api/notify', {
        recipient_user_id: to,
        kind: String(kind),
        vars,
        link: String(link || ''),
        channels: ['inapp'],
      }, { headers: this.headers() });
      const id = res.body && res.body.notification_id;
      if (!res.ok || !id) return this.#failed(kind, to, (res.body && res.body.error && res.body.error.message) || `notify replied ${res.status}`);
      this.stats.sent += 1;
      return { ok: true, notification_id: String(id) };
    } catch (err) {
      return this.#failed(kind, to, err.message);
    }
  }

  #failed(kind, to, message) {
    this.stats.failed += 1;
    this.lastProblem = message;
    if (this.logger) this.logger.warn(`notify ${kind} → user ${to} dropped: ${message}`);
    return { ok: false, problem: message };
  }

  headers() {
    return { 'X-Internal-Token': this.internalSecret, 'X-Acting-Service': 'web' };
  }

  /**
   * §9 one bell: the engine owns the inbox and the read state, so the site's navbar
   * asks it for one member's feed instead of scanning an outbox table. Neither this
   * nor `markRead` throws — an unreachable engine leaves the bell empty rather than
   * taking the page down with it (ARCHITECTURE §9.1).
   * @returns {Promise<{ok:boolean, items?:Array, unread?:number, problem?:string}>}
   */
  async inbox(userId, { limit = 12 } = {}) {
    const to = Number(userId);
    if (!Number.isInteger(to) || to <= 0) return { ok: false, problem: 'no user' };
    try {
      const res = await this.bellHttp.get('/internal/inbox', { query: { user_id: to, limit }, headers: this.headers() });
      if (!res.ok || !res.body || !Array.isArray(res.body.items)) {
        return this.#failed('inbox', to, (res.body && res.body.error && res.body.error.message) || `notify replied ${res.status}`);
      }
      return { ok: true, ...res.body };
    } catch (err) {
      return this.#failed('inbox', to, err.message);
    }
  }

  /** @returns {Promise<{ok:boolean, updated?:number, unread?:number, problem?:string}>} */
  async markRead(userId, ids = []) {
    const to = Number(userId);
    if (!Number.isInteger(to) || to <= 0) return { ok: false, problem: 'no user' };
    try {
      const res = await this.bellHttp.post('/internal/read', { user_id: to, ids }, { headers: this.headers() });
      if (!res.ok || !res.body || typeof res.body.updated !== 'number') {
        return this.#failed('read', to, (res.body && res.body.error && res.body.error.message) || `notify replied ${res.status}`);
      }
      return { ok: true, ...res.body };
    } catch (err) {
      return this.#failed('read', to, err.message);
    }
  }
}

module.exports = NotifyClient;
