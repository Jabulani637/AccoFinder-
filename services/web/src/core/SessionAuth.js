'use strict';

const IdentityClient = require('./IdentityClient');
const TokenHash = require('./TokenHash');
const User = require('../models/User');

/**
 * SessionAuth — the shared SSO component every protected route goes through.
 *
 * CONTRACTS §1, literally: read `cf_session`, ask the *account service* over HTTP
 * who it belongs to (`GET /api/session/validate` with `X-Internal-Token` +
 * `X-Session-Token`), and cache the answer for 60 s. No SQL against `account.*`
 * happens anywhere in this service any more — the actual call, the cache and the
 * outage handling live in `IdentityClient`.
 *
 * When the identity service cannot be reached this does NOT 500: the request is
 * resolved from the last known-good cache entry when it is still inside the grace
 * window, and otherwise as "anonymous", with `req.identityUnavailable = true`.
 * Public pages keep rendering as a guest (the layout shows a "sign-in
 * unavailable" note), and the route guards turn that flag into the degraded 503
 * `identity_unavailable` page rather than a login redirect that cannot work.
 *
 * It deliberately knows nothing about roles — that is RoleGate's job.
 */
class SessionAuth {
  /** @param {{config, logger?, identity?: IdentityClient, ttlMs?: number, maxEntries?: number}} deps */
  constructor({ config, logger, identity, ttlMs, maxEntries = 5000 } = {}) {
    if (!config) throw new Error('SessionAuth needs config');
    this.config = config;
    this.logger = logger ? logger.child('session') : null;
    this.ttlMs = ttlMs || config.sessionCacheMs;
    this.maxEntries = maxEntries;
    this.cookieName = config.cookie.name;
    this.identity = identity || new IdentityClient({ config, logger });
  }

  /** Resolves the caller of a request. @returns {Promise<User|null>} */
  async resolve(req) {
    const token = SessionAuth.readToken(req, this.cookieName);
    if (!token) {
      req.identityUnavailable = this.identity.available === false;
      return this.demoSeeker(req);
    }
    const user = await this.resolveToken(token);
    if (user) {
      // handy for controllers/views: the token is needed for cookie forwarding
      req.sessionToken = token;
      req.tokenHash = TokenHash.of(token);
      req.rawCookie = (req.headers && req.headers.cookie) || `${this.cookieName}=${token}`;
      req.identityUnavailable = false;
      return user;
    }
    req.identityUnavailable = this.identity.available === false;
    // No usable session — but a fixtures-only host has no account service to send the visitor to,
    // so it stands in as the sample seeker rather than bouncing a member page off a dead login host.
    return this.demoSeeker(req);
  }

  /**
   * The sample seeker a fixtures-only demo resolves as (see `Config.demoSeeker`), or `null` on
   * every other host. A real session always wins: this is only reached once no token resolved.
   * @returns {User|null}
   */
  demoSeeker(req) {
    const props = this.config.demoSeeker;
    if (!props) return null;
    req.demoSeeker = true;
    return new User(props);
  }

  /** Resolves a raw cookie value. @returns {Promise<User|null>} */
  async resolveToken(token) {
    if (!TokenHash.looksValid(token)) return null;
    try {
      return await this.identity.validate(token);
    } catch (err) {
      // A broken peer must not take the site down: fall back to "anonymous".
      if (this.logger) this.logger.error('identity lookup failed', { message: err.message });
      return null;
    }
  }

  /**
   * Logout: forwarded to the account service (CONTRACTS §4 — only PHP ever owns
   * `account.sessions`), then the local cache entry is dropped.
   * @returns {Promise<boolean>} true when account confirmed the revocation
   */
  async destroy(token) {
    if (!TokenHash.looksValid(token)) return false;
    const hash = TokenHash.of(token);
    const revoked = await this.identity.logout(token);
    this.identity.forget(hash);
    return revoked;
  }

  /** Express middleware: attaches req.user (User|null) before every handler. */
  middleware() {
    return async (req, res, next) => {
      try {
        req.user = await this.resolve(req);
      } catch (err) {
        req.user = null;
        req.identityUnavailable = true;
        if (this.logger) this.logger.error('middleware', { message: err.message });
      }
      next();
    };
  }

  static readToken(req, cookieName) {
    const fromJar = req.cookies ? req.cookies[cookieName] : undefined;
    if (fromJar) return String(fromJar);
    // defensive: no cookie-parser? still honour the header (same value, same rules)
    const header = req.headers && req.headers.cookie;
    if (!header) return null;
    for (const part of String(header).split(';')) {
      const eq = part.indexOf('=');
      if (eq < 0) continue;
      if (part.slice(0, eq).trim() === cookieName) return decodeURIComponent(part.slice(eq + 1).trim());
    }
    return null;
  }

  // ---- 60 s in-process cache (kept on SessionAuth for the existing tests) ----

  get cache() { return this.identity.cache; }
  set cache(map) { this.identity.cache = map; }

  cacheGet(hash) { return this.identity.cacheGet(hash); }
  cacheSet(hash, user) { return this.identity.cacheSet(hash, user); }
  purgeExpired() { return this.identity.purgeExpired(); }
  clearCache() { this.identity.clearCache(); }
  get cacheSize() { return this.identity.cacheSize; }

  /** Health/state for /healthz and the "sign-in unavailable" banner. */
  identityState() { return this.identity.state(); }
}

module.exports = SessionAuth;
