'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * StatementController — /agencies/statements, the month split for one property and the
 * invoice that settles the operator's commission.
 *
 * The landlord and the operator both read it; only the landlord can raise the invoice,
 * because it is billed to the property's owner (StatementService enforces that again).
 */
class StatementController {
  constructor({ statements, membership, config }) {
    this.statements = statements;
    this.membership = membership;
    this.config = config;
  }

  /** payments hands back `/pay/checkout/:id`; only an absolute URL leaves this portal. */
  checkoutUrl(raw) {
    const value = String(raw || '');
    if (!value) return null;
    return /^https?:\/\//i.test(value) ? value : `${this.config.paymentsUrl}${value}`;
  }

  /**
   * The scope this request works in.
   *
   * No word is consulted (#59, brief §3). The two parties to a commission invoice are facts the databases can
   * state — ownership rows in `org.properties` for the landlord, an ACTIVE mandate in `ops.agency_mandate` for the
   * operator — and `MembershipService` already answers from them. `render` refuses a scope that is neither, and
   * `StatementService.raise` requires the owner's own scope before it bills anybody, so the gate that used to live
   * here was only a second, blunter opinion about the same question: it admitted an account labelled `agency` whose
   * mandate had been revoked, and refused one whose word simply lagged.
   */
  #scopeFor(user, propertyId) {
    if (!user) throw HttpError.forbidden('Commission statements are for the property owner and the operator');
    return this.membership.scopeFor(user, propertyId);
  }

  render = async (req, res, { status = 200, error = null, propertyId = null, month = null } = {}) => {
    const scope = await this.#scopeFor(req.user, propertyId || req.query.property);
    if (!['owner', 'agency'].includes(scope.kind) || !scope.property) {
      return res.status(403).render('no_property', { title: 'No property yet', user: req.user });
    }
    const data = await this.statements.preview(scope, {
      propertyId: scope.property.id,
      month: month || req.query.month,
    });
    const history = await this.statements.history(scope, scope.property.id);
    return res.status(status).render('statements', {
      title: 'Statements',
      user: req.user,
      scope,
      ...data,
      history: history.statements,
      paymentsUrl: this.config.paymentsUrl,
      error,
      active: 'agencies',
    });
  };

  page = async (req, res) => this.render(req, res);

  raise = async (req, res) => {
    let scope;
    try {
      scope = await this.#scopeFor(req.user, req.body && req.body.property_id);
      const out = await this.statements.raise(scope, req.body || {});
      const checkout = this.checkoutUrl(out.checkout_url);
      if (checkout) return res.redirect(303, checkout);
      return res.redirect(303, `/agencies/statements?property=${scope.property.id}`
        + `&month=${encodeURIComponent((req.body && req.body.month) || '')}`);
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.render(req, res, {
          status: err.status,
          error: err.message,
          propertyId: (req.body && req.body.property_id) || (scope && scope.property && scope.property.id),
          month: (req.body && req.body.month) || null,
        });
      }
      throw err;
    }
  };
}

module.exports = { StatementController };
