'use strict';
const crypto = require('crypto');
const { Transport } = require('./Transport');

/**
 * ConsoleMail — the dev email transport (Phase 5 brief §4: in dev there are no real
 * SMTP credentials, exactly like the account service's ConsoleSms for OTPs). It does
 * the whole hand-off except the network: builds a real RFC-822 message (the same
 * `rawMessage()` SmtpMail puts on the wire) and appends it to logs/notify.log, so the
 * delivery trail, the usage row and the /api/events outbox entry are identical to what
 * a production relay produces. Flipping CF_MAIL_TRANSPORT=smtp changes nothing else.
 */
class ConsoleMail extends Transport {
  get name() { return 'console+mail'; }

  get channel() { return 'email'; }

  /** @param {ChannelMessage} message */
  async send(message) {
    const ref = `console-${crypto.randomUUID()}`;
    if (this.logger) {
      this.logger.info(`EMAIL (dev console transport) to=${Transport.redact(message.to)} notification=${message.notificationId} ref=${ref}`, this.rawMessage(message, ref));
    }
    return this.ok(ref, 'sent');
  }
}

module.exports = { ConsoleMail };
