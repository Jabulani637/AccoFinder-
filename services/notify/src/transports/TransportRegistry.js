'use strict';
const { ConsoleMail } = require('./ConsoleMail');
const { ConsoleSms } = require('./ConsoleSms');
const { SmtpMail } = require('./SmtpMail');
const { TwilioSms } = require('./TwilioSms');
const { CircuitBreaker } = require('../core/CircuitBreaker');

/**
 * TransportRegistry — picks the adapter per channel from configuration
 * (`CF_MAIL_TRANSPORT=console|smtp`, `CF_SMS_TRANSPORT=console|twilio`) and gives
 * every real gateway its own circuit breaker, which is what docs/ARCHITECTURE.md
 * §9.2 asks for ("one breaker per downstream peer"): a relay that keeps refusing
 * stops being dialled for CF_CIRCUIT_OPEN_MS and the engine records `skipped`
 * instead of hanging the trigger.
 *
 * The console pair needs no breaker — writing to logs/notify.log cannot time out.
 */
class TransportRegistry {
  static MAIL = { console: ConsoleMail, smtp: SmtpMail };

  static SMS = { console: ConsoleSms, twilio: TwilioSms };

  /** Premium channels only: in-app is a DB row, not a transport. */
  static CHANNELS = ['email', 'sms'];

  constructor({ config, logger, http = null } = {}) {
    this.config = config;
    this.logger = logger;
    this.http = http;
    /** @type {Map<string,Transport>} */
    this.instances = new Map();
    /** @type {Map<string,CircuitBreaker>} */
    this.breakers = new Map();
    this.counters = { sent: 0, failed: 0, skipped: 0 };
  }

  static classNameFor(channel, kind) {
    const table = channel === 'email' ? TransportRegistry.MAIL : TransportRegistry.SMS;
    return table[String(kind || 'console').toLowerCase()] || null;
  }

  /** @returns {Transport|null} the adapter for `email` / `sms` (null for `inapp`). */
  transportFor(channel) {
    if (!TransportRegistry.CHANNELS.includes(channel)) return null;
    if (this.instances.has(channel)) return this.instances.get(channel);
    const kind = channel === 'email' ? this.config.mail.transport : this.config.sms.transport;
    const Klass = TransportRegistry.classNameFor(channel, kind);
    if (!Klass) {
      if (this.logger) this.logger.error(`unknown ${channel} transport "${kind}" — falling back to console`);
    }
    const Fallback = Klass || (channel === 'email' ? ConsoleMail : ConsoleSms);
    const instance = new Fallback({
      config: this.config,
      logger: this.logger ? this.logger.child(channel) : null,
      http: this.http,
    });
    this.instances.set(channel, instance);
    if (instance.name.startsWith('console')) {
      this.breakers.set(instance.name, { available: true, recordSuccess() {}, recordFailure() {}, state: () => ({ name: instance.name, available: true }) });
    } else {
      this.breakers.set(instance.name, new CircuitBreaker({
        name: instance.name,
        threshold: this.config.breaker.threshold,
        openMs: this.config.breaker.openMs,
        logger: this.logger,
      }));
    }
    return instance;
  }

  /** false while that gateway's circuit is open → the caller degrades to `skipped`. */
  circuitAvailable(channel) {
    const transport = this.transportFor(channel);
    return !transport || this.breakers.get(transport.name).available;
  }

  /**
   * The only send path the engine uses.
   * @param {ChannelMessage} message
   * @returns {Promise<{ok:boolean,provider_ref:string|null,status:string,error:string|null}>}
   */
  async send(message) {
    const transport = this.transportFor(message.channel);
    if (!transport) return { ok: false, provider_ref: null, status: 'skipped', error: `no ${message.channel} transport` };
    const breaker = this.breakers.get(transport.name);
    if (!breaker.available) {
      this.counters.skipped += 1;
      return { ok: false, provider_ref: null, status: 'skipped', error: `transport_down:${breaker.lastProblem || 'circuit open'}` };
    }
    let receipt;
    try {
      receipt = await transport.send(message);
    } catch (err) {
      // A throwing adapter is a bug or a dead socket: either way the trigger survives.
      if (this.logger) this.logger.error(`${transport.name} threw: ${err.stack || err.message}`);
      receipt = { ok: false, provider_ref: null, status: 'failed', error: String(err.message || err).slice(0, 300) };
    }
    if (receipt.ok) { breaker.recordSuccess(); this.counters.sent += 1; } else { breaker.recordFailure(receipt.error); this.counters.failed += 1; }
    return receipt;
  }

  describe() {
    return TransportRegistry.CHANNELS.reduce((acc, channel) => {
      const transport = this.transportFor(channel);
      acc[channel] = transport.describe ? transport.describe() : { transport: transport.name };
      acc[channel].circuit = this.breakers.get(transport.name).state();
      return acc;
    }, { inapp: { transport: 'database' } });
  }

  get stats() { return { ...this.counters, transports: this.describe() }; }
}

module.exports = { TransportRegistry };
