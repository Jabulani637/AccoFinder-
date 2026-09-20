'use strict';

/**
 * HttpError — an error that carries an HTTP status + machine code.
 *
 * Controllers throw these; the error middleware turns them into the platform
 * envelope `{"error": {"code", "message"}}` for /api/* and into a rendered
 * error page for HTML routes (CONTRACTS §4).
 */
class HttpError extends Error {
  /**
   * @param {number} status  HTTP status to answer with
   * @param {string} code    stable machine code, e.g. `not_found`
   * @param {string} message human sentence, safe to render (no SQL, no secrets)
   * @param {object} [details]
   */
  constructor(status, code, message, details = undefined) {
    super(message || code || 'error');
    this.name = 'HttpError';
    this.status = Number.isInteger(status) ? status : 500;
    this.code = code || 'error';
    this.details = details;
    this.expose = true;
  }

  toJSON() {
    return { error: { code: this.code, message: this.message, ...(this.details ? { details: this.details } : {}) } };
  }

  static badRequest(msg = 'Bad request', code = 'bad_request') { return new HttpError(400, code, msg); }
  static unauthenticated(msg = 'Log in to continue') { return new HttpError(401, 'unauthenticated', msg); }
  static forbidden(msg = 'Not allowed', code = 'forbidden') { return new HttpError(403, code, msg); }
  static notFound(msg = 'Not found') { return new HttpError(404, 'not_found', msg); }
  static conflict(msg = 'Already exists', code = 'conflict') { return new HttpError(409, code, msg); }
  static serverError(msg = 'Something went wrong') { return new HttpError(500, 'internal', msg); }
}

module.exports = HttpError;
