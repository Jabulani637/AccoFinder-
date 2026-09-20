'use strict';

/**
 * CircuitBreaker — ARCHITECTURE §9.1 rule 2: after N consecutive *transport*
 * failures a peer is marked open for a cool-off window, so a dead service cannot
 * pile up requests (and staff pages keep rendering with a degraded notice).
 *
 * HTTP status codes are never failures here: a 404 means the peer answered, which
 * is exactly what a caller needs to learn ("that endpoint does not exist yet").
 */
class CircuitBreaker {
  constructor({ name = 'peer', threshold = 3, openMs = 15000, logger = null } = {}) {
    this.name = name;
    this.threshold = Math.max(1, threshold);
    this.openMs = Math.max(1000, openMs);
    this.logger = logger;
    this.failures = 0;
    this.openedAt = 0;
    this.state = 'closed';
  }

  /** true when calls may go out; false when the breaker is still cooling off. */
  available() {
    if (this.state !== 'open') return true;
    if (Date.now() - this.openedAt >= this.openMs) {
      // Half-open: let one probe through and decide from its result.
      this.state = 'half-open';
      return true;
    }
    return false;
  }

  recordSuccess() {
    if (this.state !== 'closed' && this.logger) this.logger.info(`breaker ${this.name} closed`);
    this.state = 'closed';
    this.failures = 0;
  }

  recordFailure() {
    this.failures += 1;
    if (this.failures >= this.threshold && this.state !== 'open') {
      this.state = 'open';
      this.openedAt = Date.now();
      if (this.logger) this.logger.warn(`breaker ${this.name} open for ${this.openMs}ms after ${this.failures} failures`);
    } else if (this.state === 'half-open') {
      this.state = 'open';
      this.openedAt = Date.now();
    }
  }

  snapshot() {
    return { state: this.state, failures: this.failures };
  }
}

module.exports = { CircuitBreaker };
