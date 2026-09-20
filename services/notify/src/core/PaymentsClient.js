'use strict';
const { Http } = require('./Http');
const { CircuitBreaker } = require('./CircuitBreaker');

/**
 * PaymentsClient — asks services/payments (CONTRACTS §8.6) whether an owner's
 * subscription currently justifies a premium channel:
 *
 *   GET <CF_PAY_INTERNAL>/internal/subscriptions/active?owner_user_id=<id>&plan=landlord_pro
 *       X-Internal-Token: <CF_INTERNAL_SECRET>
 *   200 → { active: true, plan_code: 'landlord_pro', period_end: '…' }
 *
 * Two facts shape this class:
 *   1. payments does not exist yet in this dev checkout, so the whole path is
 *      behind `CF_REQUIRE_SUBSCRIPTION` (default off → the entitlement table alone
 *      decides, which is what Phase 5 ships first).
 *   2. When it IS on and payments cannot answer, we must not silently start billing
 *      channels we cannot verify — the call reports `{active:false, problem}` and
 *      EntitlementService decides: existing flags keep working (a landlord who
 *      already paid is not punished for our outage) but *new* enabling is refused.
 *
 * ≤2 s timeout + a dedicated breaker, exactly like IdentityClient (§9.2).
 */
class PaymentsClient {
  constructor({ config, logger, http = null } = {}) {
    this.config = config;
    this.logger = logger ? logger.child('payments') : null;
    this.http = http || new Http({ timeoutMs: config.payTimeoutMs, logger: this.logger });
    this.breaker = new CircuitBreaker({
      name: 'payments',
      threshold: config.breaker.threshold,
      openMs: config.breaker.openMs,
      logger: this.logger,
    });
    this.cache = new Map();
    this.cacheMs = config.entitlementCacheMs || 30000;
    this.counters = { checks: 0, active: 0, inactive: 0, problems: 0 };
  }

  get available() { return this.breaker.allow; }

  #get(key) {
    const hit = this.cache.get(key);
    if (!hit) return undefined;
    if (hit.expires <= Date.now()) { this.cache.delete(key); return undefined; }
    return hit.value;
  }

  #put(key, value) {
    if (this.cache.size > 1000) {
      const now = Date.now();
      for (const [k, v] of this.cache) if (v.expires <= now) this.cache.delete(k);
    }
    this.cache.set(key, { value, expires: Date.now() + this.cacheMs });
  }

  forget(ownerUserId) { this.cache.delete(`s:${ownerUserId}`); }

  /**
   * @param {number|string} ownerUserId
   * @param {string[]} plans acceptable plan codes, best tier first
   * @returns {Promise<{active:boolean, plan_code:string, problem:string|null}>}
   */
  async activeSubscription(ownerUserId, plans = ['landlord_agency', 'landlord_pro']) {
    const key = `s:${ownerUserId}`;
    const cached = this.#get(key);
    if (cached) return cached;
    this.counters.checks += 1;

    if (!this.available) {
      this.counters.problems += 1;
      return { active: false, plan_code: '', problem: `payments circuit open (${this.breaker.lastProblem || 'unreachable'})` };
    }

    const usp = new URLSearchParams({ owner_user_id: String(ownerUserId), plans: plans.join(',') });
    const res = await this.http.get(`${this.config.payInternalUrl}${this.config.subscriptionPath}?${usp}`, {
      headers: { 'X-Internal-Token': this.config.internalSecret },
    });
    if (res.problem || res.status >= 500 || res.status === 404 || res.status === 405) {
      const problem = res.problem || `HTTP ${res.status}`;
      this.breaker.recordFailure(problem);
      this.counters.problems += 1;
      if (this.logger) this.logger.warn(`subscription check owner=${ownerUserId} failed: ${problem}`);
      return { active: false, plan_code: '', problem };
    }
    this.breaker.recordSuccess();
    const body = res.body || {};
    const plan = body.active || body.plan_code ? String(body.plan_code || body.plan || '') : '';
    const active = body.active === true && plans.includes(plan);
    const value = { active, plan_code: active ? plan : '', problem: null };
    this.counters[active ? 'active' : 'inactive'] += 1;
    this.#put(key, value);
    return value;
  }

  get stats() {
    return { enabled: this.config.requireSubscription, base: this.config.payInternalUrl, ...this.counters, breaker: this.breaker.state() };
  }
}

module.exports = { PaymentsClient };
