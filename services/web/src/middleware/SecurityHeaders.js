'use strict';

/**
 * SecurityHeaders — baseline response hardening for the public site.
 *
 * Deliberately narrow CSP: scripts and styles must be same-origin files (views
 * ship no inline handlers), while images stay loose because listing photos are
 * served by services/portal on another subdomain and the chat service is a
 * separate WebSocket origin for /location.
 */
class SecurityHeaders {
  /** @param {{config}} deps */
  constructor({ config }) {
    this.config = config;
    const chatWs = config.chatPublicUrl.replace(/^http/, 'ws');
    this.policy = [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data: blob: http: https:",
      `connect-src 'self' ${chatWs} ${config.chatPublicUrl} ${config.publicUrl}`,
      "font-src 'self' data:",
      "frame-ancestors 'self'",
      "base-uri 'self'",
      "form-action 'self'",
      "object-src 'none'",
    ].join('; ');
  }

  middleware() {
    return (req, res, next) => {
      res.setHeader('content-security-policy', this.policy);
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('x-frame-options', 'SAMEORIGIN');
      res.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
      res.setHeader('permissions-policy', 'geolocation=(self), camera=(), microphone=()');
      next();
    };
  }
}

module.exports = SecurityHeaders;
