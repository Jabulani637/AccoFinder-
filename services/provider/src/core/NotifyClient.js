'use strict';
const { CircuitBreaker } = require('./CircuitBreaker');

/**
 * NotifyClient — CONTRACTS §6: the provider portal asks the notification engine
 * whenever one of its job moves is news to somebody else; it writes no notification
 * rows and sends no email/SMS of its own.
 *
 *   POST <CF_NOTIFY>/api/notify {recipient_user_id, kind, vars, link, channels}
 *
 * `send` cannot throw. The transition is already committed and the page must show it,
 * so a dead engine costs one dropped notice, not a 500 (ARCHITECTURE §9.1 rule 3).
 *
 * §9.1.2 adds the breaker for this peer: while notify is failing fast, `send` records a
 * drop without dialling. Nothing here ever repeats a request — a POST answered twice
 * would notify the landlord twice, so a lost connection is a dropped notice, not a
 * second attempt.
 */
class NotifyClient {
  constructor({ config, logger = null, fetchImpl = null }) {
    this.baseUrl = String(config.notifyUrl || '').replace(/\/+$/, '');
    this.secret = config.internalSecret;
    this.timeoutMs = Math.max(200, Number(config.notifyTimeoutMs || 2000));
    /** A bell poll is background work: an empty badge costs more than a slow one. */
    this.bellTimeoutMs = Math.max(200, Number(config.notifyBellTimeoutMs || 4000));
    this.logger = logger;
    this.fetch = fetchImpl || ((url, init) => fetch(url, init));
    this.breaker = new CircuitBreaker({
      name: 'notify',
      threshold: Number(config.breakerThreshold) || 3,
      openMs: Number(config.breakerMs) || 15000,
      logger,
    });
    this.stats = { sent: 0, failed: 0, retried: 0, breakerSkips: 0 };
    this.lastProblem = null;
  }

  /**
   * @param {{recipient: number|string, kind: string, vars?: object, link?: string}} notice
   * @returns {Promise<{ok: boolean, notification_id?: string, problem?: string}>}
   */
  async send({ recipient, kind, vars = {}, link = '' }) {
    const to = Number(recipient);
    if (!Number.isInteger(to) || to <= 0) return { ok: false, problem: 'no recipient' };
    if (!this.breaker.allow()) {
      this.stats.breakerSkips += 1;
      return this.#failed(kind, to, `circuit open (${this.breaker.lastProblem || 'unreachable'})`, false);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetch(`${this.baseUrl}/api/notify`, {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-internal-token': this.secret,
          'x-acting-service': 'provider',
        },
        body: JSON.stringify({
          recipient_user_id: to,
          kind: String(kind),
          vars,
          link: String(link || ''),
          channels: ['inapp'],
        }),
        signal: controller.signal,
      });
      this.breaker.onSuccess();
      const body = await response.json().catch(() => null);
      if (!body || !body.notification_id) {
        const message = (body && body.error && (body.error.message || body.error.code)) || `notify answered ${response.status}`;
        return this.#failed(kind, to, message, false);
      }
      this.stats.sent += 1;
      return { ok: true, notification_id: String(body.notification_id) };
    } catch (err) {
      const message = err.name === 'AbortError' ? 'timed out' : err.message;
      return this.#failed(kind, to, message, true);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * @param {boolean} [transport] false when the engine answered: a status is a working
   *        peer giving a bad reply, not the peer being down (§9.2).
   */
  #failed(kind, to, message, transport = false) {
    this.stats.failed += 1;
    this.lastProblem = message;
    if (transport) this.breaker.onFailure(message);
    if (this.logger) this.logger.warn(`notify ${kind} → user ${to} dropped: ${message}`);
    return { ok: false, problem: message };
  }

  /**
   * §9 one bell: the inbox and the read state belong to this engine, so the portal's
   * navbar asks it for one member's feed rather than keeping a copy. Like `send`, these
   * never throw — an unreachable engine leaves the bell empty, not the page broken.
   * @returns {Promise<{ok:boolean, items?:Array, unread?:number, problem?:string}>}
   */
  async inbox(userId, { limit = 12 } = {}) {
    return this.#read('GET', `/internal/inbox?user_id=${encodeURIComponent(String(Number(userId) || 0))}&limit=${Number(limit) || 12}`, null, userId);
  }

  /** @returns {Promise<{ok:boolean, updated?:number, unread?:number, problem?:string}>} */
  async markRead(userId, ids = []) {
    return this.#read('POST', '/internal/read', { user_id: Number(userId), ids }, userId);
  }

  async #read(method, path, payload, userId) {
    const to = Number(userId);
    if (!Number.isInteger(to) || to <= 0) return { ok: false, problem: 'no user' };
    // Reading the bell is idempotent, so a socket that never opened gets one more dial.
    // Marking read is a POST and never repeats, and neither retries once its own deadline
    // has passed — that wait is already spent, so a second dial only doubles it.
    const attempts = method === 'GET' ? 2 : 1;
    let problem = 'no answer';
    let transport = false;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (attempt > 0) {
        this.stats.retried += 1;
        // eslint-disable-next-line no-await-in-loop
        await NotifyClient.sleep(120 + Math.floor(Math.random() * 180));
      }
      // eslint-disable-next-line no-await-in-loop
      const dial = await this.#dial(method, path, payload, to);
      if (dial.value) return dial.value;
      problem = dial.problem;
      transport = dial.transport;
      if (!dial.retry) break;
    }
    return this.#failed('bell', to, problem, transport);
  }

  /** One dial, never a throw: `{value}` when the engine gave an answer worth reporting. */
  async #dial(method, path, payload, to) {
    if (!this.breaker.allow()) {
      this.stats.breakerSkips += 1;
      return { value: this.#failed('bell', to, `circuit open (${this.breaker.lastProblem || 'unreachable'})`, false) };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.bellTimeoutMs);
    try {
      const response = await this.fetch(`${this.baseUrl}${path}`, {
        method,
        headers: {
          accept: 'application/json',
          ...(payload === null ? {} : { 'content-type': 'application/json' }),
          'x-internal-token': this.secret,
          'x-acting-service': 'provider',
        },
        body: payload === null ? undefined : JSON.stringify(payload),
        signal: controller.signal,
      });
      this.breaker.onSuccess();
      const body = await response.json().catch(() => null);
      const shape = method === 'GET' ? (body && Array.isArray(body.items)) : (body && typeof body.updated === 'number');
      if (!response.ok || !shape) {
        const message = (body && body.error && (body.error.message || body.error.code)) || `notify answered ${response.status}`;
        return { value: this.#failed('bell', to, message, false) };
      }
      return { value: { ok: true, ...body } };
    } catch (err) {
      const timedOut = err.name === 'AbortError';
      return { problem: timedOut ? 'timed out' : err.message, transport: true, retry: !timedOut };
    } finally {
      clearTimeout(timer);
    }
  }

  static sleep(ms) {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      if (timer.unref) timer.unref();
    });
  }
}

module.exports = { NotifyClient };
