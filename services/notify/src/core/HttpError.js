'use strict';

/**
 * HttpError — an error carrying its own HTTP status + machine code, serialised to
 * the platform contract `{"error":{"code","message"}}` (docs/CONTRACTS.md §4).
 *
 * The 503 helpers are what makes fault isolation visible (ARCHITECTURE §9):
 * "dependency down" is a named, degradable state, never an unhandled 500.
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

  static unauthenticated(message = 'Sign in to continue') {
    return new HttpError(401, 'unauthenticated', message);
  }

  static forbidden(message = 'Not allowed', code = 'forbidden') {
    return new HttpError(403, code, message);
  }

  static notFound(message = 'Not found') {
    return new HttpError(404, 'not_found', message);
  }

  static conflict(message = 'Conflict') {
    return new HttpError(409, 'conflict', message);
  }

  static validation(message, details) {
    return new HttpError(422, 'validation_failed', message, details);
  }

  static identityUnavailable(message = 'Identity service unavailable') {
    return new HttpError(503, 'identity_unavailable', message);
  }

  static databaseUnavailable(message = 'Notification store unavailable') {
    return new HttpError(503, 'database_unavailable', message);
  }

  static dependencyUnavailable(message = 'Dependent service unavailable') {
    return new HttpError(503, 'dependency_unavailable', message);
  }

  /** CONTRACTS §8: internal endpoints are authenticated by the shared secret. */
  static badInternalToken(message = 'Missing or wrong X-Internal-Token') {
    return new HttpError(403, 'bad_internal_token', message);
  }

  static subscriptionRequired(message = 'This is a premium channel — activate a landlord Pro plan first') {
    return new HttpError(403, 'subscription_required', message);
  }
}

module.exports = { HttpError };
