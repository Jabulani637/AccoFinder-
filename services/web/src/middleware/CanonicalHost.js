'use strict';

/**
 * CanonicalHost — one address for the public site.
 *
 * The apex (`accofinder.com`) and `www.accofinder.com` are bound to this app, and both
 * resolve, so without a rule here the same page is reachable under two hosts. That costs
 * the member-facing site a split identity: cookies, canonical tags, shared links and any
 * analytics all see two names for one thing. The chosen shape is the boring one — the
 * apex answers only with a permanent redirect to `www`, so an address typed without www
 * still arrives, and everything the platform emits keeps pointing at one host.
 *
 * Deliberately inert unless `CF_PUBLIC_URL` actually names a `www.` host. Local dev runs
 * on `accofinder.test` or `127.0.0.1:3020`, and the deployed `*.azurewebsites.net` fallback
 * must stay reachable for the health probe and for a day when DNS misbehaves; a redirect
 * that fires in those places turns a convenience into an outage.
 *
 * Only the host is rewritten. The path, query and hash are passed through untouched, and
 * 301 (not 302) because the mapping never changes once DNS does.
 */
class CanonicalHost {
  /** @param {{config}} deps */
  constructor({ config }) {
    this.origin = '';
    this.bare = '';
    try {
      const url = new URL(config.publicUrl);
      const host = url.hostname.toLowerCase();
      if (host.startsWith('www.')) {
        this.origin = url.origin;
        this.bare = host.slice(4);
      }
    } catch {
      // A malformed CF_PUBLIC_URL is Config's problem to report, not this middleware's
      // to guess at; serving the request under whatever host arrived is the safe fallback.
    }
  }

  /** @returns {(req: object, res: object, next: function) => void} */
  middleware() {
    return (req, res, next) => {
      if (!this.bare) return next();
      const raw = String(req.headers['x-forwarded-host'] || req.headers.host || '')
        .split(',')[0].trim().toLowerCase();
      const host = raw.replace(/:\d+$/, '');
      if (host !== this.bare) return next();
      return res.redirect(301, `${this.origin}${req.originalUrl || '/'}`);
    };
  }
}

module.exports = CanonicalHost;
