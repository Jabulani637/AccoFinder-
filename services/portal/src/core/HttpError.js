'use strict';

/** Error carrying an HTTP status + contract error code ({"error":{"code","message"}}). */
class HttpError extends Error {
  /**
   * @param {number} status HTTP status
   * @param {string} code machine code, e.g. 'not_found'
   * @param {string} message human message
   * @param {object} [details] optional extras (e.g. per-field validation errors)
   */
  constructor(status, code, message, details = null) {
    super(message || code);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.expose = true;
  }

  static badRequest(msg, details) { return new HttpError(400, 'bad_request', msg, details); }
  static unauthenticated(msg = 'Sign in required') { return new HttpError(401, 'unauthenticated', msg); }
  static forbidden(msg = 'Not allowed') { return new HttpError(403, 'forbidden', msg); }
  static notFound(msg = 'Not found') { return new HttpError(404, 'not_found', msg); }
  static conflict(msg) { return new HttpError(409, 'conflict', msg); }
  static validation(details, msg = 'Please fix the highlighted fields') { return new HttpError(422, 'validation_failed', msg, details); }
  static unprocessable(msg, details) { return new HttpError(422, 'unprocessable', msg, details); }
  static tooLarge(msg) { return new HttpError(413, 'file_too_large', msg); }
  static unsupported(msg) { return new HttpError(415, 'unsupported_type', msg); }
  static upstream(msg = 'Dependent service unavailable') { const e = new HttpError(502, 'upstream_unavailable', msg); e.retryable = true; return e; }
}

module.exports = { HttpError };
