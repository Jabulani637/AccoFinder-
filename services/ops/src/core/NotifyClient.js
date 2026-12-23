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
 * `staff` label would put the wrong service in that audit trail. Endpoint, payload, kind, vars and the
 * degradation rules are unchanged — which is what decides the text the member receives.
 *
 * `channels`, `owner`, `title` and `body` were added on 2026-12-20 for the signing desk (stage 3), which is the
 * first ops feature that must reach a member by email rather than only by bell: a tenant who has to sign a lease
 * is not watching the host's console. The default stays `['inapp']`, so every call site written before it is
 * unaffected. `owner` is whose premium entitlement and usage counters the send sits against (notify CONTRACTS §4),
 * which for a lease is the landlord, not the signer.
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
   * @param {{recipient: number|string, kind: string, vars?: object, link?: string,
   *          channels?: string[], owner?: number|string, title?: string, body?: string,
   *          email?: string, phone?: string}} notice
   * @returns {Promise<{ok: boolean, notification_id?: string, channels: string[]|null, problem?: string}>}
   */
  async send({ recipient, kind, vars = {}, link = '', channels = null, owner = null, title = '', body = '',
    email = '', phone = '' }) {
    const to = Number(recipient);
    if (!Number.isInteger(to) || to <= 0) return { ok: false, problem: 'no recipient' };
    const ownerUser = Number(owner);
    /* `email`/`phone` are the contact details the caller holds, which are not always the ones the account has.
       A lease party is added by the host typing an address into a field; notify resolves a recipient from the
       account snapshot and answers `skipped(no_channel_target)` when that account has nothing verified, and the
       signing desk was then telling a stranger "we emailed you a code" for a code that never left the building.
       The override is what notify's own contract offers (`to.email` / `to.phone`), so the recorded party detail
       is what the message goes to. */
    const contact = {};
    if (email) contact.email = String(email);
    if (phone) contact.phone = String(phone);
    try {
      const { status, data } = await this.http.post(
        '/api/notify',
        {
          recipient_user_id: to,
          owner_user_id: Number.isInteger(ownerUser) && ownerUser > 0 ? ownerUser : undefined,
          kind: String(kind),
          vars,
          link: String(link || ''),
          title: String(title || ''),
          body: String(body || ''),
          channels: Array.isArray(channels) && channels.length ? channels : ['inapp'],
          to: Object.keys(contact).length ? contact : undefined,
        },
        { 'X-Internal-Token': this.secret, 'X-Acting-Service': 'ops' }
      );
      if (!data || !data.notification_id) {
        return this.#failed(kind, to, (data && data.error && (data.error.message || data.error.code)) || `notify replied ${status}`);
      }
      this.stats.sent += 1;
      /* `effective_channels` is notify's answer to "what actually carried it", and contract §4 makes it the field
         a caller must read before claiming a message arrived. `null` means the peer did not answer the question,
         and a caller must then trust the 2xx rather than invent a failure. */
      return {
        ok: true,
        notification_id: String(data.notification_id),
        channels: Array.isArray(data.effective_channels) ? data.effective_channels.map(String) : null,
      };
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
