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

  /**
   * Which grant each legacy role word stood for (docs/roles-applications-contracts-brief.md §3).
   *
   * The engine's own rules were written as role lists in Config — `ownerRoles: ['landlord','admin']` — and those
   * two words are now two permissions a member can hold alongside others. Translating the list rather than
   * replacing it means every caller keeps its own vocabulary and the answer comes from the grant.
   *
   * A word that is not in this table is passed through lower-cased, so a caller that already speaks in capability
   * tokens (`['host']`) works, and a word that stands for no grant of theirs (`manager`, which is `ops`) keeps the
   * answer it always gave: not the premium channel's owner.
   */
  static ROLE_CAPABILITY = { landlord: 'host', provider: 'provider', staff: 'staff', admin: 'staff' };

  static tokensFor(roles) {
    return [...new Set((roles || [])
      .map((role) => NotifyAuth.ROLE_CAPABILITY[role] || String(role || '').toLowerCase())
      .filter(Boolean))];
  }

  /** Why a signed-in user may not do this: null = allowed. */
  denialFor(user, { roles = null } = {}) {
    if (!user) return null;
    if (user.is_suspended) return { status: 403, code: 'suspended', reason: 'suspended' };
    if (!roles) return null;
    if (!this.holdsRole(user, roles)) return { status: 403, code: 'wrong_role', reason: 'role' };
    return null;
  }

  /**
   * Does this account hold the grant that one of these legacy role words stood for?
   *
   * The same translation `denialFor` makes, without the suspension clause — for a caller that decorates a page
   * rather than gating it. The premium card beside the bell belongs to an owner (brief §2.4 of CONTRACTS), and a
   * `manager` or `agency` account that was approved for the host desk is one, even though `grant()` deliberately
   * leaves its mirrored `role` alone (RoleApplicationService's guard): the role word would answer "no".
   *
   * The question is asked of `core/IdentityClient.capabilities()`, which carries both arms of the rule: a payload
   * from an identity service older than §3 still answers from its role word inside that fold, and a payload that
   * states grants answers only from them. A second `roles.includes(user.role)` arm here — which an earlier draft
   * fell back to whenever the list came back empty — looked like that compatibility and was the opposite, since an
   * empty list is what a revocation looks like on the wire (§11.4).
   */
  holdsRole(user, roles) {
    if (!user || !roles || !roles.length) return false;
    const caps = IdentityClient.capabilities(user);
    return NotifyAuth.tokensFor(roles).some((token) => caps.includes(token));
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
      unverified: 'Verify your account first at account.accofinder.test',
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
            // Owner status comes from an approved host desk, so this is an application, not a sign-up (§2.5).
            applyUrl: this.config.deskApplyUrl,
            accountUrl: this.config.accountUrl,
          });
        }
        // The two pages this admits — /settings and /usage — render the sidebar without computing an owner
        // answer of their own, so the same gate that opened the door tells the bar to keep its doors lit.
        // Left to the view it reads `user.role`, and a manager approved for the host desk would sit on the
        // premium page with no link to it.
        res.locals.isOwner = true;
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
