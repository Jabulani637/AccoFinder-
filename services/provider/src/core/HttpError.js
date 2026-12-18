'use strict';

/**
 * HttpError — an error carrying its own HTTP status + machine code, serialised to
 * the platform contract `{"error":{"code","message"}}` (docs/CONTRACTS.md §4).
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

  static badRequest(code = 'bad_request', message = 'Malformed request') {
    return new HttpError(400, code, message);
  }

  /** CONTRACTS §8: machine callers authenticate with X-Internal-Token only. */
  static internalUnauthenticated(message = 'Missing or wrong X-Internal-Token') {
    return new HttpError(401, 'bad_internal_token', message);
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

  /* The three refusals an upload can answer (design R7), with the same codes portal's
     landlord already sees, so one client rule covers both portals. */
  static tooLarge(message = 'That file is too large') {
    return new HttpError(413, 'file_too_large', message);
  }

  static unsupported(message = 'Only jpg, png and webp images are accepted') {
    return new HttpError(415, 'unsupported_type', message);
  }

  static unprocessable(message, details) {
    return new HttpError(422, 'unprocessable', message, details);
  }

  static identityUnavailable(message = 'Identity service unavailable') {
    return new HttpError(503, 'identity_unavailable', message);
  }
}

module.exports = { HttpError };
