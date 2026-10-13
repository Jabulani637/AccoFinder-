'use strict';
const { Transport } = require('./Transport');
const { Http } = require('../core/Http');

const DEFAULT_HTTP = new Http({ timeoutMs: 5000, retries: 0 });

/**
 * TwilioSms — the production SMS adapter for PRODUCT traffic (job assigned, rent
 * reminder). It is deliberately a different credential set from the account
 * service's auth-flow Twilio keys used for OTPs: CONTRACTS §2 and the Phase 5 brief
 * §4 insist the two never share a number, so an OTP outage and a marketing outage
 * stay separate incidents and separate invoices.
 *
 * Speaks the Messages.json REST endpoint over HTTPS with Basic auth — no SDK, no
 * extra dependency. Bounded by CF_SMS_TIMEOUT_MS through the shared Http helper.
 */
class TwilioSms extends Transport {
  constructor(options) {
    super(options);
    this.http = options.http || DEFAULT_HTTP;
  }

  get name() { return 'twilio+sms'; }

  get channel() { return 'sms'; }

  get settings() { return this.config.sms || {}; }

  get configured() {
    const s = this.settings;
    return !!(s.accountSid && s.authToken && s.from);
  }

  get from() { return this.settings.from || ''; }

  get endpoint() {
    const base = String(this.settings.url || 'https://api.twilio.com').replace(/\/+$/, '');
    return `${base}/2010-04-01/Accounts/${encodeURIComponent(this.settings.accountSid)}/Messages.json`;
  }

  /** Twilio takes form-encoded POST bodies, not JSON. */
  static form(fields) {
    const usp = new URLSearchParams();
    for (const [key, value] of fields) if (value !== undefined && value !== null && value !== '') usp.append(key, value);
    return usp.toString();
  }

  /** @param {ChannelMessage} message */
  async send(message) {
    if (!this.configured) return this.fail('CF_SMS_TRANSPORT=twilio but CF_TWILIO_ACCOUNT_SID / _AUTH_TOKEN / _FROM are incomplete');
    if (!message.to) return this.fail('no recipient phone number');

    const body = TwilioSms.form([
      ['To', message.to],
      ['From', this.from],
      ['Body', String(message.text || '')],
    ]);
    const auth = Buffer.from(`${this.settings.accountSid}:${this.settings.authToken}`, 'utf8').toString('base64');
    const res = await this.http.request(this.endpoint, {
      method: 'POST',
      timeoutMs: this.settings.timeoutMs || this.config.transportTimeoutMs,
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8',
      },
      body,
    });

    if (res.problem) return this.fail(`twilio unreachable: ${res.problem}`);
    if (res.status < 200 || res.status >= 300) {
      const detail = res.body && (res.body.message || res.body.code);
      return this.fail(`twilio HTTP ${res.status}${detail ? `: ${detail}` : ''}`);
    }
    const sid = res.body && res.body.sid ? String(res.body.sid) : null;
    // Twilio accepts with status "queued"; the real receipt arrives on the webhook
    // (out of scope this phase — brief §5: receipts land later, read state never does).
    const providerStatus = res.body && res.body.status ? String(res.body.status) : 'queued';
    if (this.logger) this.logger.info(`sms sent to=${Transport.redact(message.to)} from=${this.from} notification=${message.notificationId} ref=${sid} provider=${providerStatus}`);
    return this.ok(sid, providerStatus === 'delivered' ? 'delivered' : 'sent');
  }

  describe() {
    const s = this.settings;
    return { transport: 'twilio', account_sid: s.accountSid ? `${String(s.accountSid).slice(0, 6)}…` : null, from: s.from || null, timeout_ms: s.timeoutMs || null };
  }
}

module.exports = { TwilioSms };
