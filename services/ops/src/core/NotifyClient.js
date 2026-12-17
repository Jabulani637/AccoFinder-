'use strict';
const { HttpClient } = require('./HttpClient');

/**
 * NotifyClient — CONTRACTS §6: a moderation decision is told to the affected account by the notification
 * engine, never by this console. Ported from `services/staff/src/core/NotifyClient.js`.
 *
 *   POST <CF_NOTIFY>/api/notify {recipient_user_id, kind, vars, link, channels}
 *
 * `send` cannot throw, by design: the decision has already moved the listing and written its audit row, and a
 * dead engine must not make a successful approve look like a failure. The drop is logged and counted instead,
 * and the caller reads `ok` off the result.
 *
 * One line is deliberately not a copy: `X-Acting-Service` says `ops`. The engine records it per notification
 * (`services/notify/src/core/InternalAuth.js:49`) as who sent it, so a decision made on this host under the old
 * `staff` label would put the wrong service in that audit trail. Endpoint, payload, kind, vars, channels and
 * the degradation rules are unchanged — which is what decides the text the member receives.
 */
class NotifyClient {
  constructor({ config, logger = null, http = null }) {
    this.secret = config.internalSecret;
    this.logger = logger;
    this.http = http || new HttpClient({
      baseUrl: config.notifyApi,
      name: 'notify',
      timeoutMs: config.peerTimeoutMs,
      logger,
      threshold: config.breakerThreshold,
      openMs: config.breakerOpenMs,
    });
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
    try {
      const { status, data } = await this.http.post(
        '/api/notify',
        { recipient_user_id: to, kind: String(kind), vars, link: String(link || ''), channels: ['inapp'] },
        { 'X-Internal-Token': this.secret, 'X-Acting-Service': 'ops' }
      );
      if (!data || !data.notification_id) {
        return this.#failed(kind, to, (data && data.error && (data.error.message || data.error.code)) || `notify replied ${status}`);
      }
      this.stats.sent += 1;
      return { ok: true, notification_id: String(data.notification_id) };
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
}

module.exports = { NotifyClient };
