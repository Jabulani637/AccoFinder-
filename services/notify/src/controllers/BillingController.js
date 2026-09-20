'use strict';

/**
 * BillingController — the two machine endpoints services/payments owns the other half
 * of (docs/CONTRACTS.md §4 `GET /internal/usage`, `POST /internal/billing/mark-billed`,
 * §8.5). Both sit behind `X-Internal-Token`; there is no browser route here, because a
 * landlord's invoice is the payments service's UI, not this one's.
 */
class BillingController {
  constructor({ billing }) {
    this.billing = billing;
    this.usage = this.usage.bind(this);
    this.markBilled = this.markBilled.bind(this);
  }

  /** GET /internal/usage?owner_user_id=&from=&to=&billed= */
  async usage(req, res, next) {
    try {
      res.json(await this.billing.usageFor(req.query));
    } catch (err) {
      next(err);
    }
  }

  /** POST /internal/billing/mark-billed {ids:[…], owner_user_id?} — idempotent. */
  async markBilled(req, res, next) {
    try {
      res.json(await this.billing.markBilled(req.body || {}));
    } catch (err) {
      next(err);
    }
  }
}

module.exports = { BillingController };
