'use strict';

/**
 * HttpError — an error carrying its own HTTP status + machine code, serialised to the
 * platform contract `{"error":{"code","message"}}` (docs/CONTRACTS.md §4).
 *
 * The money-specific factories below exist so a client can tell the failure modes
 * apart without reading prose:
 *   401 bad_internal_token  — /internal/* called without the shared secret (§8)
 *   409 invalid_transition  — a state machine move CONTRACTS §5 does not allow
 *   409 duplicate_event     — a gateway event we already processed (idempotency)
 *   424 gateway_unavailable — the gateway is down; the row is saved, nothing crashed
 *                             (ARCHITECTURE §9: degrade, never cascade)
 */
class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message || code || 'Error');
    this.name = 'HttpError';
    this.status = Number(status) || 500;
    this.code = code || 'internal_error';
    this.details = details || null;
  }

  toJSON() {
    const error = { code: this.code, message: this.message };
    if (this.details) error.details = this.details;
    return { error };
  }

  static badRequest(code, message, details) {
    return new HttpError(400, code, message, details);
  }

  static unauthenticated(message = 'Sign in to continue') {
    return new HttpError(401, 'unauthenticated', message);
  }

  static badInternalToken(message = 'X-Internal-Token is missing or wrong') {
    return new HttpError(401, 'bad_internal_token', message);
  }

  static forbidden(message = 'Not allowed') {
    return new HttpError(403, 'forbidden', message);
  }

  static notFound(message = 'Not found') {
    return new HttpError(404, 'not_found', message);
  }

  static conflict(code, message, details) {
    return new HttpError(409, code, message, details);
  }

  /** The rule itself is CONTRACTS §5; the sentence a caller reads does not quote the document. */
  static invalidTransition(from, to, what = 'Record') {
    return new HttpError(409, 'invalid_transition', `${what} cannot go from "${from}" to "${to}"`);
  }

  static unprocessable(code, message, details) {
    return new HttpError(422, code, message, details);
  }

  static validation(message, details) {
    return new HttpError(422, 'validation_failed', message, details);
  }

  /** 424: the dependency (gateway / notify) is not answering. Our own row is fine. */
  static dependency(code, message, details) {
    return new HttpError(424, code, message, details);
  }

  static identityUnavailable(message = 'Identity service unavailable') {
    return new HttpError(503, 'identity_unavailable', message);
  }
}

module.exports = { HttpError };
