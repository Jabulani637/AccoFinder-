'use strict';

/**
 * NotifyClient — CONTRACTS §6: the provider portal asks the notification engine
 * whenever one of its job moves is news to somebody else; it writes no notification
 * rows and sends no email/SMS of its own.
 *
 *   POST <CF_NOTIFY>/api/notify {recipient_user_id, kind, vars, link, channels}
 *
 * `send` cannot throw. The transition is already committed and the page must show it,
 * so a dead engine costs one dropped notice, not a 500 (ARCHITECTURE §9.1 rule 3).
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
    this.stats = { sent: 0, failed: 0 };
    this.lastProblem = null;
  }

  /**
   * @param {{recipient: number|string, kind: string, vars?: object, link?: string}} notice
   * @returns {Promise<{ok: boolean, notification_id?: string, problem?: string}>}
   */
  async send({ recipient, kind, vars = {}, link = '' }) {
    const to = Number(recipient);
    if (!Number.isInteger(to) || to <= 0) return { ok: false, problem: 'no recipient' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.bellTimeoutMs);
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
      const body = await response.json().catch(() => null);
      if (!body || !body.notification_id) {
        const message = (body && body.error && (body.error.message || body.error.code)) || `notify answered ${response.status}`;
        return this.#failed(kind, to, message);
      }
      this.stats.sent += 1;
      return { ok: true, notification_id: String(body.notification_id) };
    } catch (err) {
      return this.#failed(kind, to, err.name === 'AbortError' ? 'timed out' : err.message);
    } finally {
      clearTimeout(timer);
    }
  }

  #failed(kind, to, message) {
    this.stats.failed += 1;
    this.lastProblem = message;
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
      const body = await response.json().catch(() => null);
      const shape = method === 'GET' ? (body && Array.isArray(body.items)) : (body && typeof body.updated === 'number');
      if (!response.ok || !shape) {
        return this.#failed('bell', to, (body && body.error && (body.error.message || body.error.code)) || `notify answered ${response.status}`);
      }
      return { ok: true, ...body };
    } catch (err) {
      return this.#failed('bell', to, err.name === 'AbortError' ? 'timed out' : err.message);
    } finally {
      clearTimeout(timer);
    }
  }
}

module.exports = { NotifyClient };
