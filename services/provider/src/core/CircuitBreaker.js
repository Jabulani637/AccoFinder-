'use strict';

/**
 * CircuitBreaker — ARCHITECTURE §9.2 rule 2: after N consecutive *transport* failures a
 * peer is marked open for a cool-off window and calls fail fast, so a listings service
 * that is down cannot queue a hung socket behind every job card.
 *
 * One instance per downstream peer (account, listings, notify), because a dead
 * listings service must not stop account being tried. Same shape as services/payments'
 * breaker; the services stay independent by copying rather than sharing a package (§8).
 *
 * An HTTP status is never a failure here: 404 and 500 both prove the peer answered, and
 * a caller that cannot learn "that endpoint does not exist yet" is worse off than one
 * that retries it.
 */
class CircuitBreaker {
  constructor({ name = 'peer', threshold = 3, openMs = 15000, logger = null } = {}) {
    this.name = name;
    this.threshold = Math.max(1, threshold);
    this.openMs = Math.max(1000, openMs);
    this.logger = logger;
    this.failures = 0;
    this.openedAt = 0;
    this.halfOpen = false;
    this.probing = false;
    this.lastProblem = null;
    this.stats = { successes: 0, failures: 0, rejected: 0, trips: 0 };
  }

  get state() {
    if (!this.openedAt) return 'closed';
    // halfOpen is only ever set once the cool-off has elapsed, so a window check can
    // never see it: ask it first, or a recovery probe in flight reports as healthy.
    if (this.halfOpen) return 'half_open';
    return Date.now() - this.openedAt < this.openMs ? 'open' : 'closed';
  }

  /** False while the peer is still cooling off. */
  get available() {
    if (!this.openedAt) return true;
    if (Date.now() - this.openedAt >= this.openMs) {
      this.halfOpen = true;
      return true;
    }
    return false;
  }

  /** In half_open only one probe goes through — that is what avoids a stampede. */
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

  /** @param {string} [problem] transport message, surfaced by /api/ready. */
  onFailure(problem) {
    this.failures += 1;
    this.stats.failures += 1;
    this.lastProblem = problem || 'failure';
    this.probing = false;
    if (this.halfOpen) {
      this.openedAt = Date.now();
      this.halfOpen = false;
      this.stats.trips += 1;
      if (this.logger) this.logger.warn(`${this.name} still failing (${this.lastProblem}) — breaker re-opened`);
      return;
    }
    if (this.failures >= this.threshold && !this.openedAt) {
      this.openedAt = Date.now();
      this.stats.trips += 1;
      if (this.logger) this.logger.error(`${this.name} failing fast for ${this.openMs}ms after ${this.failures} transport failures (${this.lastProblem})`);
    }
  }

  /** True when this peer is the sick one — what /api/ready and /api/health report. */
  isBroken() {
    return this.state === 'open' || this.state === 'half_open';
  }

  stateJson() {
    return {
      name: this.name,
      state: this.state,
      failures: this.failures,
      threshold: this.threshold,
      open_ms: this.openMs,
      retry_in_ms: this.openedAt ? Math.max(0, this.openMs - (Date.now() - this.openedAt)) : 0,
      last_problem: this.lastProblem,
      ...this.stats,
    };
  }
}

module.exports = { CircuitBreaker };
