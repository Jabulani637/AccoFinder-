'use strict';
const { HttpError } = require('./HttpError');

/**
 * Scoped — resolves the property a request works in (MembershipService.scopeFor) and
 * puts it on req.scope / res.locals. Runs AFTER the session gate, so a scope without a
 * building is a real answer ("you have no property here yet") rather than a login loop.
 */
class Scoped {
  constructor({ membership, identity = null, logger = null }) {
    this.membership = membership;
    /** Identity is only needed by `internal()`: a peer call arrives with an id, not with a person. */
    this.identity = identity;
    this.logger = logger;
  }

  page() {
    return async (req, res, next) => {
      try {
        const scope = await this.membership.scopeFor(req.user, req.query.property);
        req.scope = scope;
        res.locals.scope = scope;
        res.locals.property = scope.property;
        if (scope.kind === 'none') {
          return res.status(403).render('no_property', { title: 'No property yet', user: req.user });
        }
        return next();
      } catch (err) {
        return next(err);
      }
    };
  }

  api() {
    return async (req, res, next) => {
      try {
        const scope = await this.membership.scopeFor(req.user, req.query.property || (req.body && req.body.property_id));
        if (scope.kind === 'none') throw HttpError.forbidden('No property is linked to this account yet');
        req.scope = scope;
        res.locals.scope = scope;
        res.locals.property = scope.property;
        return next();
      } catch (err) {
        return next(err);
      }
    };
  }

  /**
   * The scope of an `/internal/*` call, built from `X-Acting-User` instead of from a cookie.
   *
   * This is the gate that makes the peer surface worth having, and the reason `core/InternalAuth.js` stops at the
   * id. A token proves which *service* is asking; only `account` can prove who the *person* is, so the id is looked
   * up (`IdentityClient.user()`, §4) and the scope is resolved from that card exactly as `api()` resolves it from a
   * session. The consequence is the point: a caller cannot buy a scope by naming an id. Hand portal a user id with
   * no building behind it and it answers 403 `no_scope`, because `MembershipService.scopeFor` finds no owner, member
   * or agency row — the same empty answer the console gives that person when they log in themselves.
   *
   * Three refusals, each with its own code, because "the acting-user header was missing" and "that user is
   * suspended" are different incidents and one `forbidden` would make the first look like the second:
   * `no_acting_user` (caller sent nothing), `unknown_acting_user` (identity has no such card, or cannot answer),
   * `suspended_account` (the card exists and account has switched it off).
   *
   * What is deliberately *not* here is the host-desk permission test. `AgreementService.mayWorkDesk` owns the
   * housekeeper boundary and says so at its head: a desk with forty routes and one state machine must enforce the
   * rule in the service, or the day a third controller appears it is a gate with a door beside it. This middleware
   * mirrors `api()` — a scope, not a verdict — and a suspended or housekeeper caller is refused by the code that
   * already refuses them on the session path.
   *
   * `req.user` is set to the identity card, which carries the same keys a session user does (`id`, `email`,
   * `full_name`, `role`, `capabilities`) because both come out of `IdentityClient.staffRecord`.
   */
  internal() {
    return async (req, res, next) => {
      try {
        if (!req.actingUserId) {
          throw new HttpError(403, 'no_acting_user', 'An internal call must name the person it acts for (X-Acting-User)');
        }
        if (!this.identity) {
          throw HttpError.unavailable('This console cannot resolve acting users (no identity client)', { peer: 'account' });
        }
        const card = await this.identity.user(req.actingUserId);
        if (!card) {
          if (this.logger) this.logger.warn(`internal call names an unknown user (${req.actingUserId} on ${req.method} ${req.originalUrl})`);
          throw new HttpError(403, 'unknown_acting_user', 'No account matches the acting user');
        }
        if (card.is_suspended) throw new HttpError(403, 'suspended_account', 'That account is suspended');
        req.user = card;
        // `res.locals.user` because an error page rendered from this chain must not read as a stranger's session.
        res.locals.user = card;
        const scope = await this.membership.scopeFor(card, req.query.property || (req.body && req.body.property_id));
        if (scope.kind === 'none') {
          throw new HttpError(403, 'no_scope', `No property is linked to account ${card.id}`,
            { acting_service: req.actingService || 'unknown' });
        }
        req.scope = scope;
        res.locals.scope = scope;
        res.locals.property = scope.property;
        return next();
      } catch (err) {
        return next(err);
      }
    };
  }
}

module.exports = { Scoped };
