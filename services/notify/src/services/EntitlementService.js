'use strict';
const { Entitlement } = require('../models/Entitlement');
const { HttpError } = require('../core/HttpError');
const { Validators } = require('../core/Validators');

/**
 * EntitlementService — decides whether a premium channel may be used for one owner,
 * and lets that owner switch channels on/off (docs/CONTRACTS.md §4
 * `GET/PUT /api/mine/entitlements`, §6 "email/SMS are premium", Phase 5 brief §4).
 *
 * Resolution order for `premiumAvailable`:
 *   1. CF_AUTO_GRANT_PREMIUM=1        → dev shortcut, `premium_reason: 'auto_grant'`
 *   2. notify.entitlement row         → the landlord's own toggle, `'table'`
 *   3. CF_REQUIRE_SUBSCRIPTION=1      → ask services/payments (§8.6), `'subscription'`
 *
 * Results are cached in-process for CF_ENTITLEMENT_CACHE_MS (a trigger reads them on
 * every notification) and dropped on write, so a landlord's toggle takes effect
 * immediately on this instance and within the TTL on the others.
 */
class EntitlementService {
  static PREMIUM_PLANS = ['landlord_agency', 'landlord_pro'];

  constructor({ entitlements, config, payments = null, logger = null, events = null }) {
    this.entitlements = entitlements;
    this.config = config;
    this.payments = payments;
    this.logger = logger;
    this.events = events;
    /** @type {Map<string,{value:Entitlement,expires:number}>} */
    this.cache = new Map();
  }

  static toId(value) {
    const id = Validators.positiveId(value && value.id !== undefined ? value.id : value);
    if (!id) throw HttpError.unauthenticated('Sign in again to continue');
    return id;
  }

  // -------------------------------------------------------------- the gate

  /** @returns {Promise<Entitlement>} never throws for a missing row — that IS an entitlement (all off). */
  async forOwner(ownerUserId) {
    const key = String(ownerUserId);
    const hit = this.cache.get(key);
    if (hit && hit.expires > Date.now()) return hit.value;

    const row = await this.entitlements.find(ownerUserId);
    const entitlement = Entitlement.fromRow(row, this.config);
    if (row) entitlement.planCode = row.plan_code || '';

    if (!entitlement.premiumAvailable && this.config.requireSubscription && this.payments) {
      const sub = await this.payments.activeSubscription(ownerUserId, EntitlementService.PREMIUM_PLANS);
      entitlement.subscriptionChecked = true;
      if (sub.problem) {
        // Payments is down: do not grant, but say why in the log (never a 500 here —
        // a notification trigger must survive a billing outage, ARCHITECTURE §9.1).
        if (this.logger) this.logger.warn(`subscription unverifiable owner=${ownerUserId}: ${sub.problem}`);
        entitlement.premiumReason = 'payments_unreachable';
      } else if (sub.active) {
        entitlement.premiumAvailable = true;
        entitlement.premiumReason = 'subscription';
        entitlement.planCode = sub.plan_code || entitlement.planCode;
      }
    }

    this.cache.set(key, { value: entitlement, expires: Date.now() + (this.config.entitlementCacheMs || 30000) });
    if (this.cache.size > 5000) this.#prune();
    return entitlement;
  }

  #prune() {
    const now = Date.now();
    for (const [k, v] of this.cache) if (v.expires <= now) this.cache.delete(k);
  }

  forget(ownerUserId) {
    this.cache.delete(String(ownerUserId));
    if (this.payments) this.payments.forget(ownerUserId);
  }

  // ------------------------------------------------------- owner-facing API

  /** GET /api/mine/entitlements — the flags, whether they can be used, and the spend. */
  async show(user) {
    const ownerUserId = EntitlementService.toId(user);
    const entitlement = await this.forOwner(ownerUserId);
    return entitlement.toJSON();
  }

  /**
   * PUT /api/mine/entitlements {email_enabled, sms_enabled}
   * Enabling a premium channel is the one place a subscription is MANDATORY when
   * CF_REQUIRE_SUBSCRIPTION=1 (CONTRACTS §4: "enabling email/SMS requires an active
   * landlord_pro+ subscription, checked against payments §8.6").
   */
  async update(user, input = {}) {
    const ownerUserId = EntitlementService.toId(user);
    const current = await this.entitlements.find(ownerUserId);
    const next = {
      email: Validators.bool(input.email_enabled ?? input.email, current ? current.email_enabled === true : false),
      sms: Validators.bool(input.sms_enabled ?? input.sms, current ? current.sms_enabled === true : false),
    };

    const turningOn = (next.email && !(current && current.email_enabled))
      || (next.sms && !(current && current.sms_enabled));

    let planCode = current && current.plan_code ? current.plan_code : '';
    if (turningOn && (next.email || next.sms) && !this.config.autoGrantPremium && this.config.requireSubscription) {
      if (!this.payments) throw HttpError.dependencyUnavailable('The subscription service is not configured (CF_PAY_INTERNAL)');
      const sub = await this.payments.activeSubscription(ownerUserId, EntitlementService.PREMIUM_PLANS);
      if (sub.problem) {
        throw HttpError.dependencyUnavailable(`Cannot confirm your subscription right now (${sub.problem}) — try again shortly`);
      }
      if (!sub.active) throw HttpError.subscriptionRequired();
      planCode = sub.plan_code || planCode;
    }

    const row = await this.entitlements.set({
      ownerUserId,
      emailEnabled: next.email,
      smsEnabled: next.sms,
      planCode,
    });
    this.forget(ownerUserId);
    if (this.events) {
      await this.events.insert('entitlement.updated', {
        actor: `user:${ownerUserId}`,
        payload: { owner_user_id: ownerUserId, email_enabled: row.email_enabled, sms_enabled: row.sms_enabled, plan_code: row.plan_code || null },
      }).catch((err) => this.logger && this.logger.warn(`entitlement event failed: ${err.message}`));
    }
    if (this.logger) this.logger.info(`entitlement owner=${ownerUserId} email=${row.email_enabled} sms=${row.sms_enabled} plan=${row.plan_code || '-'}`);
    const fresh = Entitlement.fromRow(row, this.config);
    return fresh.toJSON();
  }

  /** Panel/ops totals. */
  async stats() {
    return this.entitlements.countAll();
  }
}

module.exports = { EntitlementService };
