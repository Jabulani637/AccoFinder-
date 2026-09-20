'use strict';

const HttpError = require('./HttpError');

/**
 * ServiceUnavailableError — thrown when a peer service (chat) cannot be reached
 * at all: connection refused, DNS failure or timeout. It is a 502 with a
 * distinguishable code so the browser gets the friendly "chat is waking up"
 * page instead of a generic crash.
 */
class ServiceUnavailableError extends HttpError {
  /**
   * @param {string} service  peer name, e.g. `chat`
   * @param {string} [cause]  transport message (logged, not rendered)
   */
  constructor(service, cause) {
    super(502, 'service_unavailable', `${service} is not reachable right now. Try again in a moment.`);
    this.name = 'ServiceUnavailableError';
    this.service = service;
    this.causeMessage = cause || '';
  }
}

module.exports = ServiceUnavailableError;
