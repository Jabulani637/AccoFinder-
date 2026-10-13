'use strict';
const crypto = require('crypto');
const { Transport } = require('./Transport');
const { SmtpClient } = require('./SmtpClient');

/**
 * SmtpMail — the production email adapter. Drop-in replacement for ConsoleMail:
 * `CF_MAIL_TRANSPORT=smtp` + CF_SMTP_* credentials and the engine is unchanged,
 * because both classes implement `Transport.send(ChannelMessage)` and return the
 * same `{ok, provider_ref, status, error}` receipt (Phase 5 brief §4: the
 * notification engine has its OWN SMTP credentials, separate from everything else).
 *
 * A refused address or an unreachable relay is a FAILED DELIVERY, not an exception
 * (docs/ARCHITECTURE.md §9.1: degrade, never cascade) — the in-app row already
 * exists, so the user still sees the notification.
 */
class SmtpMail extends Transport {
  constructor(options) {
    super(options);
    this.client = null;
  }

  get name() { return 'smtp+mail'; }

  get channel() { return 'email'; }

  get configured() { return !!(this.config.mail && this.config.mail.host); }

  get smtpClient() {
    if (!this.client) {
      const mail = this.config.mail;
      this.client = new SmtpClient({
        host: mail.host,
        port: mail.port,
        secure: mail.secure,
        user: mail.user,
        password: mail.password,
        timeoutMs: mail.timeoutMs || this.config.transportTimeoutMs,
        logger: this.logger,
      });
    }
    return this.client;
  }

  /** @param {ChannelMessage} message */
  async send(message) {
    if (!this.configured) {
      return this.fail('CF_MAIL_TRANSPORT=smtp but CF_SMTP_HOST is empty');
    }
    if (!message.to) return this.fail('no recipient address');

    const ref = `${crypto.randomUUID()}@${(this.config.mail.host || 'localhost').replace(/[^a-z0-9.-]/gi, '')}`;
    const raw = this.rawMessage(message, ref);
    const result = await this.smtpClient.deliver({ to: message.to, from: this.from, raw });
    if (!result.ok) return this.fail(result.error);
    if (this.logger) this.logger.info(`email sent to=${Transport.redact(message.to)} notification=${message.notificationId} ref=${ref}`);
    return this.ok(ref, 'sent');
  }

  /** Ops hint surfaced by GET /internal/engine. */
  describe() {
    const mail = this.config.mail;
    return { transport: 'smtp', host: mail.host || null, port: mail.port, secure: mail.secure, authed: !!mail.user, from: this.from };
  }
}

module.exports = { SmtpMail };
