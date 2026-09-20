'use strict';
const { Templates } = require('../models/Templates');

/**
 * NotifyController — the machine-to-machine front door (docs/CONTRACTS.md §4
 * `POST /api/notify`, §8: shared-secret header, no cookie, no CSRF header).
 *
 * The controller adds nothing but the actor identity the router already parsed from
 * `X-Internal-Token` / `X-Acting-User` / `X-Acting-Service`; every decision
 * (template rendering, entitlement gate, transport choice) is NotifyService's.
 */
class NotifyController {
  constructor({ notify, config, logger, identity = null, payments = null, entitlementService = null, preferences = null }) {
    this.notify = notify;
    this.config = config;
    this.logger = logger;
    this.identity = identity;
    this.payments = payments;
    this.entitlementService = entitlementService;
    this.preferences = preferences;
    this.create = this.create.bind(this);
    this.kinds = this.kinds.bind(this);
    this.engine = this.engine.bind(this);
  }

  /** POST /api/notify — called by ANY service, and by the system itself. */
  async create(req, res, next) {
    try {
      const result = await this.notify.trigger(req.body || {}, { actor: req.actor || { service: 'unknown', userId: null } });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/notify/kinds — integration help for whoever is wiring a trigger up. */
  kinds(req, res) {
    res.json({
      kinds: Templates.KINDS,
      default_channels: Templates.DEFAULT_CHANNELS,
      channels: ['inapp', 'email', 'sms'],
      /** kind → the channels that kind may use ("sms where the kind allows"). */
      channel_policy: Templates.channelPolicy(),
      costs_minor: this.config.costs,
      quota: this.notify.stats.quota,
      /** What `delivery[].skipped` can say, and from which gate it came. */
      skip_reasons: {
        kind_policy: 'this kind never uses that channel',
        no_entitlement: 'the owner has no premium access at all',
        channel_disabled: 'the owner has premium but this channel is switched off',
        recipient_optout: 'the recipient muted that channel for themselves',
        kind_muted: 'the recipient muted this kind',
        quota_exceeded: 'the plan allowance for this period is spent',
        no_channel_target: 'no address is known for that recipient on that channel',
        transport_down: 'the email/SMS gateway circuit is open',
      },
      usage: 'POST /api/notify {recipient_user_id, kind, title?, body?, link?, channels?, owner_user_id?, vars?, to?}',
    });
  }

  /** GET /internal/engine — ops view of the live wiring (no PII, no message bodies). */
  async engine(req, res, next) {
    try {
      const [entitlements, preferences] = await Promise.all([
        Promise.resolve(this.entitlementService.stats()).catch(() => null),
        this.preferences ? Promise.resolve(this.preferences.countAll()).catch(() => null) : Promise.resolve(null),
      ]);
      res.json({
        service: 'notify',
        config: this.config.summary(),
        counters: this.notify.counters,
        transports: this.notify.stats.transports,
        quota: this.notify.stats.quota,
        identity: this.identity ? this.identity.stats : null,
        payments: this.payments ? this.payments.stats : null,
        entitlements,
        preferences,
      });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = { NotifyController };
