'use strict';
const crypto = require('crypto');
const { Transport } = require('./Transport');

/**
 * ConsoleSms — the dev SMS transport, the notification engine's twin of the account
 * service's ConsoleSms (services/account/src/Services/ConsoleSms.php). Separate
 * credentials by design: this is product traffic, not auth OTPs (Phase 5 brief §4,
 * CONTRACTS §2 "the notification engine uses its own separate SMTP/SMS credentials").
 *
 * Appends the message to logs/notify.log and returns a fake gateway sid so the
 * delivery row, the usage_log row and the outbox event carry the same shape a Twilio
 * receipt would.
 */
class ConsoleSms extends Transport {
  get name() { return 'console+sms'; }

  get channel() { return 'sms'; }

  get from() { return (this.config && this.config.sms && this.config.sms.from) || 'ACCOFIND'; }

  /** @param {ChannelMessage} message */
  async send(message) {
    const ref = `SMSCONSOLE${crypto.randomBytes(10).toString('hex').toUpperCase()}`;
    const text = String(message.text || '');
    if (this.logger) {
      this.logger.info(
        `SMS (dev console transport) to=${Transport.redact(message.to)} from=${this.from} segments=${ConsoleSms.segments(text)} `
        + `notification=${message.notificationId} ref=${ref}`,
        { body: text, kind: message.kind }
      );
    }
    return this.ok(ref, 'sent');
  }

  /** GSM-7 segments — the number a per-part billing model would multiply by. */
  static segments(text) {
    const len = String(text || '').length;
    if (!len) return 0;
    return Math.ceil(len / 160);
  }
}

module.exports = { ConsoleSms };
