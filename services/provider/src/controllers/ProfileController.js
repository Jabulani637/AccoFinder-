'use strict';

/**
 * ProfileController — GET /profile (the business profile form) and
 * GET|PUT /api/mine/profile, PUT /api/mine/availability.
 *
 * The form posts JSON (window.cfApi sets X-Requested-With), trades come back as the
 * cf-chips multi-select value list and service_areas as a comma list that
 * Validators.list() turns into TEXT[].
 */
class ProfileController {
  constructor({ profile, jobs }) {
    this.profile = profile;
    this.jobs = jobs;
    this.page = this.page.bind(this);
    this.apiShow = this.apiShow.bind(this);
    this.apiUpdate = this.apiUpdate.bind(this);
    this.apiAvailability = this.apiAvailability.bind(this);
  }

  async page(req, res, next) {
    try {
      const [{ profile, trades }, stats] = await Promise.all([
        this.profile.view(req.user),
        this.profile.summary(req.user),
      ]);
      res.render('profile', {
        title: 'My business profile',
        profile,
        trades,
        stats: stats.stats,
        verification: stats.verification,
        discoverable: stats.discoverable,
      });
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/mine/profile */
  async apiShow(req, res, next) {
    try {
      const { profile, trades } = await this.profile.view(req.user);
      res.json({ profile, trades: profile.trades, trade_options: trades });
    } catch (err) {
      next(err);
    }
  }

  /** PUT /api/mine/profile {business_name, trades[], service_areas, bio, phone_public, available} */
  async apiUpdate(req, res, next) {
    try {
      const { profile } = await this.profile.update(req.user, req.body);
      res.json({ ok: true, profile, message: 'Profile saved.' });
    } catch (err) {
      next(err);
    }
  }

  /** PUT /api/mine/availability {available: true|false} */
  async apiAvailability(req, res, next) {
    try {
      const { profile, available } = await this.profile.setAvailability(req.user, req.body);
      res.json({ ok: true, available, profile, message: available ? 'You are marked available.' : 'You are marked unavailable.' });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = { ProfileController };
