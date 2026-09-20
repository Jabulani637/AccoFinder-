'use strict';

/**
 * DashboardController — GET / : the provider's FB-Business-style home.
 * Stat cards (awaiting accept / active / awaiting confirmation / rating), the
 * verification pill, the next scheduled visit and the "complete your profile" CTA.
 */
class DashboardController {
  constructor({ profile, jobs }) {
    this.profile = profile;
    this.jobs = jobs;
    this.index = this.index.bind(this);
  }

  async index(req, res, next) {
    try {
      const summary = await this.profile.summary(req.user);
      const workspace = await this.jobs.workspace(req.user);
      res.render('dashboard', {
        title: 'Job desk',
        heading: (summary.profile && summary.profile.business_name) || req.user.full_name,
        summary,
        workspace,
        counts: workspace.counts,
        verification: summary.verification,
      });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = { DashboardController };
