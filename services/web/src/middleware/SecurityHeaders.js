'use strict';

/**
 * SecurityHeaders — baseline response hardening for the public site.
 *
 * Deliberately narrow CSP: scripts and styles must be same-origin files (views
 * ship no inline handlers), while images stay loose because listing photos are
 * served by services/portal on another subdomain and the chat service is a
 * separate WebSocket origin for /location.
 *
 * The one exception is the map. `public/js/map.js` fetches Mapbox GL JS from
 * api.mapbox.com and that host then answers the style, the tiles and the glyph
 * sheets, while the library builds its parsing worker from a blob URL and pings
 * events.mapbox.com with usage telemetry. A host with no `pk.` token renders the
 * server-built panel instead and keeps the narrow policy: the widening is tied to
 * the feature that needs it, not always on.
 */
class SecurityHeaders {
  /** @param {{config}} deps */
  constructor({ config }) {
    this.config = config;
    const chatWs = config.chatPublicUrl.replace(/^http/, 'ws');
    const mapCdn = config.hasBrowserMap ? ' https://api.mapbox.com' : '';
    const mapNet = config.hasBrowserMap ? ' https://api.mapbox.com https://events.mapbox.com' : '';
    this.policy = [
      "default-src 'self'",
      `script-src 'self'${mapCdn}`,
      `style-src 'self'${mapCdn}`,
      "img-src 'self' data: blob: http: https:",
      `connect-src 'self'${mapNet} ${chatWs} ${config.chatPublicUrl} ${config.publicUrl}`,
      `worker-src 'self'${config.hasBrowserMap ? ' blob:' : ''}`,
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
