'use strict';
const crypto = require('crypto');
const { HttpError } = require('./HttpError');
const { IdentityClient } = require('./IdentityClient');

/**
 * ProviderAuth — this portal's access rule, on top of IdentityClient (CONTRACTS §2):
 *
 *   the account holds the `provider` grant AND is_verified AND NOT is_suspended
 *
 * Pages answer 302 → account login when anonymous and render `errors/forbidden`
 * (with a link to the provider application on the mart) when signed in but not entitled.
 * JSON APIs answer 401 / 403 in the platform error shape.
 *
 * A passing provider also gets their maintenance.provider_profile row created
 * lazily (INSERT … ON CONFLICT DO NOTHING) so /profile and /directory always have
 * something to edit — remembered per process so it is one write, not one per hit.
 *
 * This class contains NO identity SQL: who you are comes from HTTP only.
 */
class ProviderAuth {
  constructor({ config, identity, profiles, logger }) {
    this.config = config;
    this.identity = identity;
    this.profiles = profiles;
    this.logger = logger;
    /** @type {Set<string>} provider ids whose profile row we already ensured */
    this.ensured = new Set();
  }

  static hashToken(token) {
    return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
  }

  static selfUrl(req, config) {
    // The gateway rewrites Host to 127.0.0.1:PORT; x-forwarded-host is the subdomain the
    // browser typed and the only origin that receives the shared cf_session cookie.
    const host = req.headers['x-forwarded-host'] || req.get('host') || `127.0.0.1:${config.port}`;
    return `${req.protocol}://${host}${req.originalUrl}`;
  }

  /** Reads the cf_session cookie; req.sessionToken stays raw (identity calls need it). */
  readToken() {
    return (req, res, next) => {
      const raw = req && req.cookies ? req.cookies[this.config.cookieName] : undefined;
      req.sessionToken = IdentityClient.looksLikeToken(raw) ? raw : null;
      req.tokenHash = req.sessionToken ? ProviderAuth.hashToken(req.sessionToken) : null;
      req.user = null;
      res.locals.user = null;
      next();
    };
  }

  /**
   * Does this account hold the provider desk?
   *
   * Brief §6 makes this the sentence that matters: a tradesperson reaches this desk through an approved
   * `role_application(kind='provider')`, not through the role radio they used to tick at sign-up.
   *
   * `core/IdentityClient.capabilities()` is the whole rule, including the compatibility arm: an identity payload
   * that carries grants is answered from the grants, and one from a service older than §3 falls back to the
   * `provider` word inside the fold. Comparing `user.role` again here — as a previous draft did when the list
   * came back empty — would let the label override a withdrawal (§11.4), which is precisely what a revocation
   * looks like on the wire. `config.role` is a literal in Config with no `CF_` setting behind it, so nothing is
   * lost by not reading it for authority.
   * @param {object|null} user @returns {boolean}
   */
  holdsProvider(user) {
    if (!user) return false;
    return IdentityClient.capabilities(user).includes('provider');
  }

  /** Why a signed-in user may not use this portal: null = allowed. */
  denialFor(user) {
    if (!user) return null;
    if (!this.holdsProvider(user)) return { status: 403, code: 'wrong_role', reason: 'role' };
    if (user.is_suspended) return { status: 403, code: 'suspended', reason: 'suspended' };
    if (!user.is_verified) return { status: 403, code: 'unverified', reason: 'unverified' };
    return null;
  }

  /** Resolve identity for a request (throws 503 identity_unavailable if account is down). */
  async resolve(req, res) {
    const user = req.sessionToken
      ? await this.identity.validate(req.sessionToken, req.headers.cookie)
      : null;
    req.user = user;
    res.locals.user = user;
    return user;
  }

  /** Provider profile row created on demand (idempotent, once per process per user). */
  async ensureProfile(userId) {
    const key = String(userId);
    if (this.ensured.has(key)) return false;
    const id = Number.parseInt(key, 10);
    if (!Number.isFinite(id)) return false;
    try {
      await this.profiles.ensure(id);
      this.ensured.add(key);
      return true;
    } catch (err) {
      if (this.logger) this.logger.error(`provider_profile ensure failed user=${key}: ${err.message}`);
      return false;
    }
  }

  #denialMessage(reason) {
    return {
      role: 'This portal is for service provider accounts',
      suspended: 'Your provider account is suspended — contact AccoFinder support',
      // R13: this 403 is shown to a human, so the address it names is the configured one, and
      // it is the account verification (is_verified) — not provider_profile.verification.
      unverified: `Verify your AccoFinder account first at ${this.config.accountUrl}`,
    }[reason] || 'Not allowed';
  }

  /** Pages: 302 login → 403 page → profile row → next. */
  requireProviderPage() {
    return async (req, res, next) => {
      try {
        const user = await this.resolve(req, res);
        if (!user) return res.redirect(this.config.loginUrl(ProviderAuth.selfUrl(req, this.config)));
        const denial = this.denialFor(user);
        if (denial) {
          return res.status(denial.status).render('errors/forbidden', {
            title: 'Service provider access only',
            user,
            reason: denial.reason,
            loginUrl: this.config.loginUrl(ProviderAuth.selfUrl(req, this.config)),
            // The provider desk is applied for on the mart, not registered for here (brief §2.5).
            applyUrl: this.config.deskApplyUrl,
            accountUrl: this.config.accountUrl,
          });
        }
        await this.ensureProfile(user.id);
        // R2: a suspension is a state on every provider surface, not a 403 page, so the profile
        // column travels with the render. `denialFor` above stays the account-flag check only.
        const mine = await this.profiles.find(user.id);
        res.locals.verification = (mine && mine.verification) || 'unverified';
        next();
      } catch (err) {
        next(err);
      }
    };
  }

  /** APIs: 401 / 403 JSON in the CONTRACTS §4 error shape. */
  requireProviderApi() {
    return async (req, res, next) => {
      try {
        const user = await this.resolve(req, res);
        if (!user) throw HttpError.unauthenticated('Sign in with your service provider account');
        const denial = this.denialFor(user);
        if (denial) throw new HttpError(denial.status, denial.code, this.#denialMessage(denial.reason));
        await this.ensureProfile(user.id);
        next();
      } catch (err) {
        next(err);
      }
    };
  }

  /** Identity-only middleware (navbar /api/me, /api/logout): no role requirement. */
  optionalIdentity() {
    return async (req, res, next) => {
      try {
        await this.resolve(req, res);
        next();
      } catch (err) {
        next(err);
      }
    };
  }

  /**
   * Identity required, role irrelevant.
   *
   * Thread media is read by the tenant and by the host, and neither of them has a provider
   * profile — `requireProviderApi` would refuse exactly the people the report belongs to. This is
   * the guard for a route whose authority comes from the row, not from a desk: signed in, then
   * whatever the handler checks against the data.
   */
  requireAnyUser() {
    return async (req, res, next) => {
      try {
        const user = await this.resolve(req, res);
        if (!user) throw HttpError.unauthenticated('Sign in to open this file');
        next();
      } catch (err) {
        next(err);
      }
    };
  }
}

module.exports = { ProviderAuth };
