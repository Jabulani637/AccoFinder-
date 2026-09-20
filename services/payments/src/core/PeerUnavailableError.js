'use strict';

/**
 * PeerUnavailableError — "the service we depend on could not be reached" (connection
 * refused, DNS failure, timeout, or its circuit breaker is open). It is NOT an
 * HttpError on purpose: each caller maps it to the right status for its own contract —
 *
 *   identity  → 503 identity_unavailable  (App renders the friendly outage page)
 *   gateway   → 424 gateway_unavailable   (the charge/payout row is still saved)
 *   notify    → 424 usage_unavailable     (no usage charge created; nothing lost)
 *
 * so a dead dependency always degrades one feature instead of 500-ing a money path
 * (ARCHITECTURE §9.1 rule 3).
 */
class PeerUnavailableError extends Error {
  constructor(peer, cause, { breakerOpen = false } = {}) {
    super(`${peer} is not reachable right now${cause ? ` (${cause})` : ''}`);
    this.name = 'PeerUnavailableError';
    this.peer = peer;
    this.cause = cause || '';
    this.breakerOpen = breakerOpen;
  }
}

module.exports = { PeerUnavailableError };
