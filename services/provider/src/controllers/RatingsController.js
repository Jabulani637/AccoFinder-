'use strict';

/**
 * RatingsController — GET /ratings: the provider's reputation page. Confirmed jobs
 * with the landlord's 1–5 rating, the SQL-computed average, and the completion
 * history table (maintenance.request_status_history for my jobs).
 */
class RatingsController {
  constructor({ jobs }) {
    this.jobs = jobs;
    this.page = this.page.bind(this);
  }

  async page(req, res, next) {
    try {
      const data = await this.jobs.ratings(req.user);
      res.render('ratings', {
        title: 'Ratings & completions',
        jobs: data.jobs,
        history: data.history,
        stats: data.stats,
      });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = { RatingsController };
