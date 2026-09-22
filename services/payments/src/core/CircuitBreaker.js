'use strict';

/**
 * CircuitBreaker — ARCHITECTURE §9.2 rule 2: "after N consecutive failures the peer is
 * marked open for a cool-off window and calls fail fast instead of piling up
 * threads/connections".
 *
 * One instance per downstream peer (account, notify, the gateway), so a dead Paystack
 * never stops the account service from being tried, and vice versa.
 *
 * Three states: closed → (threshold failures) → open → (cool-off elapsed) →
 * half_open → (one success) → closed. In half_open only a single probe goes through,
 * which is what keeps a recovering gateway from being stampeded.
 */
class CircuitBreaker {
  constructor({ name = 'peer', threshold = 3, openMs = 15000, logger = null } = {}) {
    this.name = name;
    this.threshold = threshold;
    this.openMs = openMs;
    this.logger = logger;
    this.failures = 0;
    this.openedAt = 0;
    this.halfOpen = false;
    this.probing = false;
    this.stats = { successes: 0, failures: 0, rejected: 0, trips: 0 };
  }

  get state() {
    if (!this.openedAt) return 'closed';
    // halfOpen is only ever set once the cool-off has elapsed, so a window check can
    // never see it: ask it first, or a recovery probe in flight reports as healthy.
    if (this.halfOpen) return 'half_open';
    return Date.now() - this.openedAt < this.openMs ? 'open' : 'closed';
  }

  get available() {
    if (!this.openedAt) return true;
    if (Date.now() - this.openedAt >= this.openMs) {
      this.halfOpen = true;
      return true;
    }
    return false;
  }

  /** False when the breaker is open (or another probe already owns half_open). */
  allow() {
    if (this.available) {
      if (this.halfOpen) {
        if (this.probing) return false;
        this.probing = true;
      }
      return true;
    }
    this.stats.rejected += 1;
    return false;
  }

  onSuccess() {
    this.stats.successes += 1;
    if (this.halfOpen && this.logger) this.logger.info(`${this.name} recovered — breaker closed`);
    this.failures = 0;
    this.openedAt = 0;
    this.halfOpen = false;
    this.probing = false;
  }

  /** @param {string} [problem] transport/gateway message kept for /api/ready. */
  onFailure(problem) {
    this.failures += 1;
    this.stats.failures += 1;
    this.lastProblem = problem || 'failure';
    this.probing = false;
    if (this.halfOpen) {
      // The recovery probe failed: open again for another cool-off.
      this.openedAt = Date.now();
      this.halfOpen = false;
      this.stats.trips += 1;
      if (this.logger) this.logger.warn(`${this.name} still failing (${this.lastProblem}) — breaker re-opened`);
      return;
    }
    if (this.failures >= this.threshold && !this.openedAt) {
      this.openedAt = Date.now();
      this.stats.trips += 1;
      if (this.logger) this.logger.error(`${this.name} unavailable for ${this.openMs}ms after ${this.failures} failures (${this.lastProblem})`);
    }
  }

  releaseProbe() {
    this.probing = false;
  }

  /** Forced trip, used by an operator (`POST /internal/breaker/open?peer=gateway`). */
  trip(problem = 'manual') {
    this.openedAt = Date.now();
    this.failures = this.threshold;
    this.lastProblem = problem;
    this.stats.trips += 1;
  }

  reset() {
    this.failures = 0;
    this.openedAt = 0;
    this.halfOpen = false;
    this.probing = false;
  }

  stateJson() {
    return {
      name: this.name,
      state: this.state,
      failures: this.failures,
      threshold: this.threshold,
      open_ms: this.openMs,
      retry_in_ms: this.openedAt ? Math.max(0, this.openMs - (Date.now() - this.openedAt)) : 0,
      last_problem: this.lastProblem || null,
      ...this.stats,
    };
  }
}

module.exports = { CircuitBreaker };
