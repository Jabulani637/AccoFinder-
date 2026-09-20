'use strict';

/**
 * CircuitBreaker — the bulkhead helper from docs/ARCHITECTURE.md §9.2: after N
 * consecutive failures against a downstream peer the peer is marked *open* for a
 * cool-off window and calls fail fast instead of piling up on a dead service.
 *
 * One instance per peer (account, payments, SMTP, SMS gateway). Success closes it.
 */
class CircuitBreaker {
  constructor({ threshold = 3, openMs = 15000, name = 'peer', logger = null } = {}) {
    this.name = name;
    this.threshold = Number(threshold) || 3;
    this.openMs = Number(openMs) || 15000;
    this.logger = logger;
    this.failures = 0;
    this.openUntil = 0;
    this.since = 0;
    this.lastProblem = '';
    this.trips = 0;
  }

  /** false while open — the caller then degrades instead of calling. */
  get allow() { return Date.now() >= this.openUntil; }

  get available() { return this.allow; }

  recordSuccess() {
    if (this.failures && this.logger) this.logger.info(`circuit ${this.name} closed again`);
    this.failures = 0;
    this.openUntil = 0;
    this.since = 0;
    this.lastProblem = '';
  }

  recordFailure(problem) {
    this.failures += 1;
    this.lastProblem = problem || 'unreachable';
    if (this.failures >= this.threshold && this.allow) {
      this.openUntil = Date.now() + this.openMs;
      this.since = this.since || Date.now();
      this.trips += 1;
      if (this.logger) this.logger.error(`circuit ${this.name} OPEN for ${this.openMs}ms (${this.lastProblem})`);
    }
  }

  state() {
    return {
      name: this.name,
      available: this.allow,
      failures: this.failures,
      trips: this.trips,
      open_until: this.openUntil ? new Date(this.openUntil).toISOString() : null,
      last_problem: this.lastProblem || null,
    };
  }
}

module.exports = { CircuitBreaker };
