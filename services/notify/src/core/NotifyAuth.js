'use strict';
const { HttpError } = require('./HttpError');
const { IdentityClient } = require('./IdentityClient');

/**
 * NotifyAuth — the browser access rule for this service, on top of IdentityClient
 * (docs/CONTRACTS.md §1 + §2).
 *
 *   pages  /            → 302 to account login when anonymous
 *   APIs   /api/mine/*  → 401 unauthenticated when anonymous, 403 wrong_role JSON
 *
 * The inbox belongs to ANY signed-in role (a seeker gets application updates too),
 * while the premium channel toggle belongs to the owner accounts it is billed to —
 * `landlord` (and `admin` for support), per CONTRACTS §4 "GET/PUT /api/mine/entitlements
 * (landlord only)". `is_suspended` blocks everywhere (§2).
 *
 * Side effect worth knowing about: every successful identity resolution hands this
 * engine the user's email address, which ContactRepo snapshots into
 * `notify.recipient_contact`. That is how the engine can address an email for a
 * recipient it was only given an id for — the account service's `/api/users/:id`
 * card deliberately carries no PII, so the address has to come from the recipient's
 * own authenticated visit (or from a caller that passes `to.email`).
 *
 * NO identity SQL happens here; there is nothing in this service that can read it.
 */
class NotifyAuth {
  constructor({ config, identity, contacts, logger }) {
    this.config = config;
    this.identity = identity;
    this.contacts = contacts;
    this.logger = logger;
    /** @type {Set<string>} users whose contact row we already snapshotted this process */
    this.remembered = new Set();
  }

  /** Reads the cf_session cookie; req.sessionToken stays raw (identity calls need it). */
  readToken() {
    return (req, res, next) => {
      const raw = req && req.cookies ? req.cookies[this.config.cookieName] : undefined;
      req.sessionToken = IdentityClient.looksLikeToken(raw) ? raw : null;
      req.user = null;
      res.locals.user = null;
      next();
    };
  }

  static selfUrl(req, config) {
    // The gateway rewrites Host to the upstream 127.0.0.1:PORT; only x-forwarded-host
    // carries the subdomain the browser typed, and only that origin receives the shared
    // cf_session cookie — a ?next= pointing at 127.0.0.1 lands signed-out.
    const host = req.headers['x-forwarded-host'] || req.get('host') || `127.0.0.1:${config.port}`;
    return `${req.protocol}://${host}${req.originalUrl}`;
  }

  /** Why a signed-in user may not do this: null = allowed. */
  denialFor(user, { roles = null } = {}) {
    if (!user) return null;
    if (user.is_suspended) return { status: 403, code: 'suspended', reason: 'suspended' };
    if (roles && !roles.includes(user.role)) return { status: 403, code: 'wrong_role', reason: 'role' };
    return null;
  }

  /** Resolve identity for a request (throws 503 identity_unavailable if account is down). */
  async resolve(req, res, { roles = null } = {}) {
    const user = req.sessionToken
      ? await this.identity.validate(req.sessionToken, req.headers.cookie)
      : null;
    req.user = user;
    res.locals.user = user;
    if (user) this.rememberContact(user);
    if (user && roles) {
      const denial = this.denialFor(user, { roles });
      if (denial) throw new HttpError(denial.status, denial.code, this.#denialMessage(denial.reason));
    }
    return user;
  }

  /** Fire-and-forget address snapshot — one write per process per user, never blocks a page. */
  rememberContact(user) {
    const id = String(user.id);
    if (this.remembered.has(id)) return;
    if (!user.email && !user.phone) { this.remembered.add(id); return; }
    this.remembered.add(id);
    Promise.resolve(this.contacts.remember(id, { email: user.email, name: user.full_name }))
      .catch((err) => {
        this.remembered.delete(id);
        if (this.logger) this.logger.warn(`contact snapshot failed user=${id}: ${err.message}`);
      });
  }

  #denialMessage(reason) {
    return {
      role: 'The premium channel settings belong to the property owner account they are billed to',
      suspended: 'Your account is suspended — contact AccoFinder support',
      unverified: 'Verify your account first at account.accofinder.localhost',
    }[reason] || 'Not allowed';
  }

  /** Pages: 302 login → friendly 503 when identity is down → next. */
  requireUserPage() {
    return async (req, res, next) => {
      try {
        const user = await this.resolve(req, res);
        if (!user) return res.redirect(this.config.loginUrl(NotifyAuth.selfUrl(req, this.config)));
        next();
      } catch (err) {
        next(err);
      }
    };
  }

  /** APIs: 401 / 403 JSON in the CONTRACTS §4 error shape. */
  requireUserApi(opts = {}) {
    return async (req, res, next) => {
      try {
        const user = await this.resolve(req, res, { roles: opts.roles || null });
        if (!user) throw HttpError.unauthenticated('Sign in with your AccoFinder account');
        next();
      } catch (err) {
        next(err);
      }
    };
  }

  /** Owner-only API (premium entitlement read/write, CONTRACTS §4 services/notify). */
  requireOwnerApi() {
    return this.requireUserApi({ roles: this.config.ownerRoles });
  }

  requireOwnerPage() {
    return async (req, res, next) => {
      try {
        const user = await this.resolve(req, res);
        if (!user) return res.redirect(this.config.loginUrl(NotifyAuth.selfUrl(req, this.config)));
        const denial = this.denialFor(user, { roles: this.config.ownerRoles });
        if (denial) {
          return res.status(denial.status).render('errors/forbidden', {
            title: 'Owner accounts only',
            user,
            reason: denial.reason,
            loginUrl: this.config.loginUrl(NotifyAuth.selfUrl(req, this.config)),
            registerUrl: `${this.config.registerUrl}&next=${encodeURIComponent(NotifyAuth.selfUrl(req, this.config))}`,
            accountUrl: this.config.accountUrl,
          });
        }
        next();
      } catch (err) {
        next(err);
      }
    };
  }

  /** Identity-only middleware (navbar /api/me): no role requirement, anonymous is fine. */
  optionalIdentity() {
    return async (req, res, next) => {
      try {
        if (req.sessionToken) await this.resolve(req, res);
        next();
      } catch (err) {
        // /api/me must still answer "anonymous" when account is down; the bell
        // degrades instead of breaking the host page (ARCHITECTURE §9.3).
        req.identityProblem = err && err.message ? err.message : 'identity unavailable';
        next();
      }
    };
  }
}

module.exports = { NotifyAuth };
