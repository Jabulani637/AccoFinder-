'use strict';

const HttpError = require('../core/HttpError');

/**
 * RoleGate — the server-side half of CONTRACTS §2 (roles) and the "applying
 * needs a *verified* seeker" rule.
 *
 * Browsing the marketplace is open to everyone (logged out, landlord, staff,
 * admin — a landlord researching competitors must still see listings); only the
 * write paths are gated. Each guard picks its own failure language: JSON for
 * `/api/*` and fetch calls, a login redirect + flash for plain page posts, so
 * progressive enhancement never sees a 401 HTML page.
 *
 * One exception, for the sake of honesty: while the identity *service* itself is
 * unreachable (`req.identityUnavailable`, set by SessionAuth) a login redirect
 * is a dead end — services/account is the thing serving that page. So protected
 * routes render the degraded 503 `identity_unavailable` page instead, exactly as
 * services/portal does (ARCHITECTURE §9: a peer outage degrades, never 500s).
 */
class RoleGate {
  /** @param {{config, logger?: object}} deps */
  constructor({ config, logger }) {
    this.config = config;
    this.logger = logger;
  }

  static wantsJson(req) {
    const path = String(req.path || req.url || '');
    if (path.startsWith('/api/')) return true;
    const accept = String(req.headers.accept || '');
    if (accept.includes('application/json') && !accept.includes('text/html')) return true;
    return false;
  }

  static isXmlHttpRequest(req) {
    return String(req.headers['x-requested-with'] || '').toLowerCase() === 'fetch'
      || String(req.headers['x-requested-with'] || '').toLowerCase() === 'xmlhttprequest';
  }

  /** Shown when a protected route cannot resolve because account is not answering. */
  static IDENTITY_DOWN_MESSAGE = 'Sign-in is unavailable right now — the identity service is not answering. Try again in a moment; listings and search still work.';

  /** Throws 401 unless logged in. */
  static requireUser(user) {
    if (!user) throw HttpError.unauthenticated('Log in to continue');
    return user;
  }

  /**
   * Throws 403 unless the caller is a verified member.
   *
   * It was `requireVerifiedSeeker`, and the difference is the whole point of brief §2.6: applying to a listing
   * is an act a person does, not a role. Landlords/staff browsing are allowed everywhere else — this is only
   * for apply / withdraw / open-conversation, and it asks the one question that matters, whether the account
   * is confirmed and in good standing.
   */
  static requireVerifiedMember(user) {
    const u = RoleGate.requireUser(user);
    if (u.canApply) return u;
    throw HttpError.forbidden('Verify your account before applying — it takes a minute.', 'account_not_verified');
  }

  /** @deprecated the seeker-only gate is gone; `requireVerifiedMember` is the same call without the role test. */
  static requireVerifiedSeeker(user) {
    return RoleGate.requireVerifiedMember(user);
  }

  /** Logged-in-or-die middleware. */
  requireUser(opts = {}) {
    return async (req, res, next) => {
      const user = await this.userOf(req);
      if (user) return next();
      return this.deny(req, res, next, {
        status: 401,
        code: 'unauthenticated',
        message: 'Log in to continue',
        login: true,
        ...opts,
      });
    };
  }

  /** Verified-member-or-die middleware. */
  requireVerifiedMember(opts = {}) {
    return async (req, res, next) => {
      const user = await this.userOf(req);
      if (user && user.canApply) return next();
      const detail = !user
        ? { status: 401, code: 'unauthenticated', message: 'Log in to continue', login: true }
        : { status: 403, code: 'account_not_verified', message: 'Your account still needs verification before you can apply.' };
      return this.deny(req, res, next, { ...detail, ...opts });
    };
  }

  /** @deprecated renamed; see requireVerifiedMember. */
  requireVerifiedSeeker(opts = {}) {
    return this.requireVerifiedMember(opts);
  }

  async userOf(req) {
    if (req.user !== undefined) return req.user;
    // Guard used standalone (tests): resolve lazily when a resolver was given.
    if (typeof req.resolveUser === 'function') return req.resolveUser();
    return null;
  }

  deny(req, res, next, info) {
    if (info.login && req.identityUnavailable) {
      // Identity itself is not answering: a login redirect would be a dead end.
      return next(new HttpError(503, 'identity_unavailable', RoleGate.IDENTITY_DOWN_MESSAGE));
    }
    if (RoleGate.wantsJson(req) || RoleGate.isXmlHttpRequest(req)) {
      return next(new HttpError(info.status, info.code, info.message));
    }
    const nextUrl = `${req.originalUrl || req.url}`;
    if (info.login) {
      if (this.logger) this.logger.info('redirecting anonymous visitor to account service', { path: req.path });
      req.flash && req.flash('info', 'Log in to apply & chat about listings.');
      return res.redirect(this.config.loginUrl(nextUrl));
    }
    req.flash && req.flash('error', info.message);
    return res.redirect(req.returnTo || this.config.publicUrl + '/');
  }
}

module.exports = RoleGate;
