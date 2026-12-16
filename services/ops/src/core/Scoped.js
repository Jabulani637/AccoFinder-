'use strict';
const { HttpError } = require('./HttpError');

/**
 * Scoped — resolves the property a request works in (MembershipService.scopeFor) and
 * puts it on req.scope / res.locals. Runs AFTER the session gate, so a scope without a
 * building is a real answer ("you have no property here yet") rather than a login loop.
 */
class Scoped {
  constructor({ membership }) {
    this.membership = membership;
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
}

module.exports = { Scoped };
