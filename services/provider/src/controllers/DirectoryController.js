'use strict';

/**
 * DirectoryController — GET /directory (+ GET /api/directory?trade=&area=): the
 * platform-wide provider search landlords use, with my own row and my rank among it.
 * Rows come from maintenance.provider_profile; names are added over HTTP.
 */
class DirectoryController {
  constructor({ profile }) {
    this.profile = profile;
    this.page = this.page.bind(this);
    this.api = this.api.bind(this);
  }

  async page(req, res, next) {
    try {
      const data = await this.profile.browse(req.user, req.query);
      res.render('directory', {
        title: 'Provider directory',
        rows: data.rows,
        me: data.me,
        totals: data.totals,
        filters: data.filters,
        options: data.options,
      });
    } catch (err) {
      next(err);
    }
  }

  async api(req, res, next) {
    try {
      const data = await this.profile.browse(req.user, req.query);
      res.json({
        totals: data.totals,
        filters: data.filters,
        me: data.me,
        providers: data.rows,
      });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = { DirectoryController };
