'use strict';

/**
 * ChannelMessage — the one shape every transport receives, so an SMTP server or a
 * Twilio REST call can be swapped in without touching the engine (Phase 5 brief §4:
 * "SMTP/SMS credentials separate from Phase 3's auth flow"; CONVENTIONS: classes).
 *
 *   { channel:'email'|'sms', to, recipient:{id,name}, subject, text, html,
 *     notificationId, kind, link, owner:{id} }
 */
class ChannelMessage {
  constructor(fields = {}) {
    this.channel = fields.channel;
    this.to = fields.to || '';
    this.recipient = fields.recipient || {};
    this.subject = fields.subject || '';
    this.text = fields.text || '';
    this.html = fields.html || '';
    this.link = fields.link || '';
    this.kind = fields.kind || 'generic';
    this.notificationId = fields.notificationId || null;
    this.owner = fields.owner || null;
  }
}

/**
 * Transport — the adapter interface. `send()` resolves to
 *   { ok: boolean, provider_ref: string|null, status: 'sent'|'delivered'|'failed', error: string|null }
 * and NEVER throws for a delivery problem (a bad address or a dead gateway is data,
 * not a bug — ARCHITECTURE §9.1). Programming errors still throw.
 */
class Transport {
  constructor({ config, logger } = {}) {
    this.config = config;
    this.logger = logger;
  }

  get name() { return 'abstract'; }

  get channel() { return 'unknown'; }

  /** Envelope/signature sender for this channel (email only; SMS overrides it). */
  get from() {
    return (this.config && this.config.mail && this.config.mail.from) || 'notifications@accofinder.localhost';
  }

  /** @param {ChannelMessage} _message */
  // eslint-disable-next-line no-unused-vars
  async send(_message) {
    throw new Error(`${this.constructor.name}: send() not implemented`);
  }

  /** Contract §5: a gateway receipt may arrive later; adapters may implement it. */
  // eslint-disable-next-line no-unused-vars
  async receipt(_providerRef) {
    return null;
  }

  ok(providerRef = null, status = 'sent') {
    return { ok: true, provider_ref: providerRef, status, error: null };
  }

  fail(error) {
    return { ok: false, provider_ref: null, status: 'failed', error: String(error).slice(0, 300) };
  }

  /**
   * The RFC-822 message: ConsoleMail logs exactly these bytes and SmtpMail puts them
   * on the wire, so a dev delivery and a production delivery leave the same trail.
   */
  rawMessage(message, ref) {
    const lines = [
      `Date: ${new Date().toUTCString()}`,
      `From: AccoFinder Notifications <${this.from}>`,
      `To: <${message.to}>`,
      `Subject: ${message.subject}`,
      `Message-ID: <${ref}>`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      `X-AccoFinder-Kind: ${message.kind}`,
      '',
      String(message.text || ''),
      message.link ? `Open it here: ${message.link}` : '',
      '-- AccoFinder notification engine (services/notify)',
    ];
    return lines.filter((l) => l !== '').join('\r\n');
  }

  htmlEscape(value) { return Transport.escapeHtml(value); }

  static escapeHtml(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  /**
   * The address a receipt is about, in a form safe to write to a log: a log line copies
   * the member's email or phone into a file that outlives the delivery and is readable by
   * whoever holds the machine, so it keeps just enough to match a send to a notification.
   */
  static redact(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const at = raw.indexOf('@');
    if (at > 0) {
      const local = raw.slice(0, at);
      const head = local.length > 1 ? `${local[0]}${'*'.repeat(Math.min(6, local.length - 1))}` : '***';
      return `${head}@${raw.slice(at + 1)}`;
    }
    const digits = raw.replace(/\D/g, '');
    return digits.length <= 4 ? `${digits.slice(0, 1)}***` : `...${digits.slice(-4)}`;
  }
}

module.exports = { Transport, ChannelMessage };
