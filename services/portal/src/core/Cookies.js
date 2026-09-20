'use strict';

/**
 * Cookie option helper. The SSO cookie is owned by services/account; the portal only
 * reads it, clears it on logout, and sets its own short-lived flash cookie.
 * The shared `Domain=.accofinder.localhost` attribute is only emitted when the request
 * really is on that domain (so hitting 127.0.0.1:3100 directly during tests still works).
 */
class Cookies {
  constructor(config) {
    this.config = config;
  }

  /** @param {string} host request host (may include :port) */
  static hostMatchesDomain(host, domain) {
    const bare = String(host || '').split(':')[0].toLowerCase();
    const d = String(domain || '').replace(/^\./, '').toLowerCase();
    if (!d) return false;
    return bare === d || bare.endsWith('.' + d);
  }

  /** Base attributes for every cookie this service sets. */
  options(host, { maxAge } = {}) {
    const c = this.config.cookie;
    const opts = {
      httpOnly: c.httpOnly,
      sameSite: c.sameSite,
      path: c.path,
      secure: c.secure,
    };
    if (Cookies.hostMatchesDomain(host, c.domain)) opts.domain = c.domain;
    if (maxAge !== undefined) opts.maxAge = maxAge;
    return opts;
  }

  read(req, name) {
    const raw = req.cookies?.[name];
    return typeof raw === 'string' && raw.length > 0 ? raw : null;
  }

  session(req) { return this.read(req, this.config.cookie.name); }

  clearSession(res, host) {
    res.clearCookie(this.config.cookie.name, this.options(host));
  }
}

module.exports = { Cookies };
