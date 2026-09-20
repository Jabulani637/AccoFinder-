'use strict';

/**
 * EntitlementController — the landlord-facing premium switch
 * (docs/CONTRACTS.md §4 `GET/PUT /api/mine/entitlements`, landlord only).
 *
 * Reads are cheap and safe; the write is the one place in this service where money
 * intent is expressed, so when `CF_REQUIRE_SUBSCRIPTION=1` it is the write that has
 * to be able to refuse with 403 `subscription_required` (CONTRACTS §8.6 confirms the
 * plan with services/payments). The engine keeps honouring the flags it already has
 * either way — this route only controls the future.
 */
class EntitlementController {
  constructor({ entitlementService, billing, config }) {
    this.entitlements = entitlementService;
    this.billing = billing;
    this.config = config;
    this.apiShow = this.apiShow.bind(this);
    this.apiUpdate = this.apiUpdate.bind(this);
    this.settingsPage = this.settingsPage.bind(this);
    this.usagePage = this.usagePage.bind(this);
  }

  /** GET /api/mine/entitlements (alias GET /api/entitlement). */
  async apiShow(req, res, next) {
    try {
      res.json({ entitlement: await this.entitlements.show(req.user) });
    } catch (err) {
      next(err);
    }
  }

  /**
   * PUT /api/mine/entitlements {email_enabled?, sms_enabled?}
   * Omitted flags keep their current value — a client toggling one channel must not
   * be able to switch the other one off by accident.
   */
  async apiUpdate(req, res, next) {
    try {
      const body = req.body || {};
      const current = await this.entitlements.show(req.user);
      const entitlement = await this.entitlements.update(req.user, {
        email_enabled: body.email_enabled === undefined ? current.email_enabled : body.email_enabled,
        sms_enabled: body.sms_enabled === undefined ? current.sms_enabled : body.sms_enabled,
      });
      res.json({ ok: true, entitlement });
    } catch (err) {
      next(err);
    }
  }

  /** GET /settings — the same thing as a Facebook-style card for humans. */
  async settingsPage(req, res, next) {
    try {
      const [entitlement, usage] = await Promise.all([
        this.entitlements.show(req.user),
        this.billing ? this.billing.summaryFor(req.user) : Promise.resolve(null),
      ]);
      res.render('settings', {
        title: 'Notification settings',
        entitlement,
        usage,
        costs: this.config.costs,
        requireSubscription: this.config.requireSubscription,
        autoGranted: this.config.autoGrantPremium,
      });
    } catch (err) {
      next(err);
    }
  }

  /** GET /usage — the billable trail, so a landlord can audit before payments invoices. */
  async usagePage(req, res, next) {
    try {
      const usage = this.billing ? await this.billing.summaryFor(req.user) : null;
      res.render('usage', { title: 'Notification usage', usage, costs: this.config.costs });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = { EntitlementController };
