'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * LeadController — /agencies/leads, the agency's recruitment board.
 *
 * Reachable without a property scope on purpose: recruiting happens before any mandate
 * exists, so a brand-new agency with no buildings must still be able to open its book.
 * LeadService resolves which agency the session acts for and re-checks it on every write.
 */
class LeadController {
  constructor({ leads }) {
    this.leads = leads;
  }

  render = async (req, res, { status = 200, error = null, form = {} } = {}) => {
    try {
      const data = await this.leads.overview(req.user, req.query.agency);
      return res.status(status).render('leads', {
        title: 'Recruitment',
        user: req.user,
        sections: data.sections,
        selectedAgency: Number.parseInt(String(req.query.agency || ''), 10) || 0,
        notice: typeof req.query.notice === 'string' ? req.query.notice : null,
        error,
        form,
        active: 'agencies',
      });
    } catch (err) {
      if (err instanceof HttpError && err.status === 403) {
        return res.status(403).render('leads_forbidden', { title: 'Recruitment', user: req.user });
      }
      throw err;
    }
  };

  page = async (req, res) => this.render(req, res);

  create = async (req, res) => {
    try {
      await this.leads.create(req.user, req.body || {});
      const agencyId = Number.parseInt(String((req.body || {}).agency_id || ''), 10) || 0;
      return res.redirect(303, `/agencies/leads${agencyId ? `?agency=${agencyId}` : ''}`);
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.render(req, res, { status: err.status, error: err.message, form: req.body || {} });
      }
      throw err;
    }
  };

  update = async (req, res) => {
    const id = Number.parseInt(req.params.id, 10) || 0;
    try {
      await this.leads.update(req.user, id, req.body || {});
      return res.redirect(303, this.backTo(req));
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.render(req, res, { status: err.status, error: err.message });
      }
      throw err;
    }
  };

  link = async (req, res) => {
    const id = Number.parseInt(req.params.id, 10) || 0;
    try {
      const { mandate } = await this.leads.link(req.user, id, req.body || {});
      return res.redirect(303, this.backTo(req, mandate.status === 'proposed'
        ? 'Linked — the lead signs itself when the landlord activates the mandate.'
        : null));
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.render(req, res, { status: err.status, error: err.message });
      }
      throw err;
    }
  };

  backTo(req, notice = null) {
    const agencyId = Number.parseInt(String((req.body || {}).agency_id || ''), 10) || 0;
    const query = new URLSearchParams();
    if (agencyId) query.set('agency', String(agencyId));
    if (notice) query.set('notice', notice);
    const suffix = query.toString();
    return `/agencies/leads${suffix ? `?${suffix}` : ''}`;
  }
}

module.exports = { LeadController };
