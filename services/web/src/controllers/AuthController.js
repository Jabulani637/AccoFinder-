'use strict';

const Controller = require('./Controller');
const HttpError = require('../core/HttpError');

/**
 * AuthController — the identity surface shared with the navbar script.
 *
 * Login and registration live on services/account (CONTRACTS §1: one place ever
 * sets `cf_session`); this service only answers "who is calling?" and implements
 * the logout that clears the cookie and hard-invalidates the session row.
 * GET /api/me is deliberately exempt from the X-Requested-With guard because the
 * navbar fetches it before any state exists.
 */
class AuthController extends Controller {
  /** @param {{sessionAuth}} deps */
  constructor(deps) {
    super(deps);
    this.session = deps.sessionAuth;
  }

  /** GET /api/me → {user} | 401 {error} */
  async me(req, res) {
    const user = req.user || null;
    if (!user) return this.json(res, { error: { code: 'unauthenticated', message: 'No active session.' } }, 401);
    return this.json(res, { user: user.toJSON(), role: user.role, is_verified: user.isVerified });
  }

  /** POST /api/logout — deletes the session row, then clears our copy. */
  async logoutApi(req, res) {
    const token = this.readToken(req);
    if (!token) throw HttpError.unauthenticated('No session cookie to log out.');
    const destroyed = await this.session.destroy(token);
    this.clearCookie(res);
    if (this.logger) this.logger.info(`logout ${destroyed ? 'invalidated' : 'already gone'}`, { userId: req.user ? req.user.id : null });
    return this.json(res, { ok: true, destroyed });
  }

  /** POST /logout (button in the account menu / no-JS). */
  async logoutForm(req, res) {
    const token = this.readToken(req);
    if (token) {
      try { await this.session.destroy(token); } catch (err) {
        if (this.logger) this.logger.error('logout form failed', { message: err.message });
      }
    }
    this.clearCookie(res);
    return res.redirect(this.config.publicUrl === 'http://accofinder.localhost' ? '/' : '/');
  }

  readToken(req) {
    const name = this.config.cookie.name;
    const fromJar = req.cookies ? req.cookies[name] : undefined;
    if (fromJar) return String(fromJar);
    const header = req.headers && req.headers.cookie;
    if (!header) return '';
    for (const part of String(header).split(';')) {
      const eq = part.indexOf('=');
      if (eq > 0 && part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
    }
    return '';
  }

  /** Clears the SSO cookie at both scopes (with and without Domain) so a stale
   *  host-only copy cannot survive a logout through the gateway. */
  clearCookie(res) {
    const { name, domain, path, httpOnly, sameSite, secure } = this.config.cookie;
    const base = { path: path || '/', httpOnly, sameSite, secure };
    if (domain) res.clearCookie(name, { ...base, domain });
    res.clearCookie(name, base);
  }
}

module.exports = AuthController;
