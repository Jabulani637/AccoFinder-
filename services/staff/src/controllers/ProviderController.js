'use strict';
const { ProviderService } = require('../services/ProviderService');

/**
 * ProviderController — the provider-approval queue (docs/CONTRACTS.md §8.2).
 *
 * HTML:  GET  /providers                       queue, ?verification= to filter
 * JSON:  GET  /api/provider-queue              the same rows as JSON
 *        GET  /api/providers/:user_id          one profile
 *        POST /api/providers/:user_id/verify   {decision|state, note}
 *
 * The row itself belongs to services/provider: this portal only calls its internal
 * verification endpoint and writes its own audit line.
 */
class ProviderController {
  constructor({ providers }) {
    this.providers = providers;
  }

  index = async (req, res) => {
    const result = await this.providers.queue(req.query);
    res.render('providers', { title: 'Provider approvals', states: ProviderService.STATES, result, user: req.user });
  };

  apiQueue = async (req, res) => {
    const result = await this.providers.queue(req.query);
    res.json({ ok: true, count: result.rows.length, totals: result.totals, source: result.source, providers: result.rows });
  };

  apiDetail = async (req, res) => {
    const detail = await this.providers.detail(req.params.user_id);
    res.json({ ok: true, ...detail });
  };

  decide = async (req, res) => {
    const body = req.body || {};
    const out = await this.providers.decide({
      admin: req.user,
      userId: req.params.user_id,
      decision: body.decision,
      state: body.state,
      note: body.note || body.reason || '',
    });
    res.json(out);
  };
}

module.exports = { ProviderController };
