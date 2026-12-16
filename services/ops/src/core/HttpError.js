'use strict';

/**
 * HttpError — the single error type controllers/services throw. The App error
 * middleware renders it as JSON {"error":{"code","message"}} for /api routes and
 * as an HTML error page otherwise (docs/CONTRACTS.md §4).
 */
class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message || code || 'error');
    this.name = 'HttpError';
    this.status = status || 500;
    this.code = code || 'internal_error';
    this.details = details;
  }

  static notFound(what = 'resource') {
    return new HttpError(404, 'not_found', `${what} not found`);
  }

  static badRequest(code, message, details) {
    return new HttpError(400, code, message, details);
  }

  static unauthorized(message = 'Login required') {
    return new HttpError(401, 'unauthenticated', message);
  }

  static forbidden(message = 'Staff access required') {
    return new HttpError(403, 'forbidden', message);
  }

  static conflict(code, message) {
    return new HttpError(409, code, message);
  }

  /** A peer service answered 5xx / refused the action: this portal is not at fault. */
  static badGateway(message, details, code = 'peer_error') {
    return new HttpError(502, code, message, details);
  }

  /** ARCHITECTURE §9.1 rule 3: a dependency is down or its breaker is open. */
  static unavailable(message, details) {
    return new HttpError(503, 'service_unavailable', message, details);
  }

  /** The identity service owns a flag we cannot write anywhere else (§1, §4). */
  static tooLarge(message = 'That file is too large') {
    return new HttpError(413, 'file_too_large', message);
  }

  static unsupported(message = 'That file type is not accepted') {
    return new HttpError(415, 'unsupported_type', message);
  }

  static identityActionUnsupported(message, details) {
    return new HttpError(502, 'identity_action_unsupported', message, details);
  }

  toJSON() {
    return { error: { code: this.code, message: this.message, ...(this.details ? { details: this.details } : {}) } };
  }
}

module.exports = { HttpError };
