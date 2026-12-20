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
      /* HTTPS is the only shape this host answers in — http://www.accofinder.com answers 301 to the
         https URL (measured 2026-12-20, .scratch/qa/20-header-shapes.log) — so the browser is told so. Until
         today no desk in the estate sent the header at all, which means a visitor who types the bare host,
         or follows a link written as http:, makes one plain-text request before the redirect runs, and the
         redirect response says nothing that would stop them doing it again tomorrow.
         max-age is deliberately one day rather than a year: this estate had an http-scheme bug in its
         redirect chain as recently as 2026-12-14 (section 11K), and a year-long pin would turn the next one
         of those into an unreachable site instead of a fixable one. Raise it to 31536000 once a week of
         httpsOnly behaviour has been observed, then consider includeSubDomains and the preload list. Those
         are per-host decisions, and includeSubDomains is still absent on purpose: every desk is its own
         hostname on its own certificate. */
      if (this.config.isProduction) res.setHeader('strict-transport-security', 'max-age=86400');
      next();
    };
  }
}

module.exports = SecurityHeaders;
