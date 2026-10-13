'use strict';

/** Error carrying an HTTP status + contract error code ({"error":{"code","message"}}). */
class HttpError extends Error {
  constructor(status, code, message, details = null) {
    super(message || code);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.expose = true;
  }

  static badRequest(msg, details) { return new HttpError(400, 'bad_request', msg, details); }
  static forbidden(msg = 'Not allowed') { return new HttpError(403, 'forbidden', msg); }
  static notFound(msg = 'Not found') { return new HttpError(404, 'not_found', msg); }
  static unavailable(msg, details) { return new HttpError(503, 'map_unavailable', msg, details); }
}

module.exports = { HttpError };
