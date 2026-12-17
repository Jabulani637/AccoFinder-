'use strict';
const { HttpError } = require('../core/HttpError');
const { ProviderBoardService } = require('../services/ProviderBoardService');

/**
 * ProviderController — `/admin/providers` on the ops console: the trade-profile board (CONTRACTS §8.2, §8).
 *
 * Three reads and two writes, each with the JSON twin staff's desk exposed:
 *
 *   GET  /admin/providers                  board      queue, both lanes per row
 *   GET  /admin/providers/:user_id         detail     one profile, its grant, this console's history
 *   POST /admin/providers/:user_id/verify  decide     the profile state, and nothing else
 *   GET  /api/provider-queue · /api/providers/:user_id · POST /api/providers/:user_id/verify
 *
 * The HTML decision is a form post that redirects, because ops has no `data-post` fetch layer (staff's view had
 * one) and a refresh must not repeat a decision. The JSON twins are kept for the browser proofs and for the other
 * consoles, which is why the same service call answers both.
 *
 * Every failure below 500 comes back to the page it came from with the peer's sentence, for one reason: this board
 * shows two states that legitimately disagree, and a reviewer whose click was refused needs to still be looking at
 * the row when they read why. A 500 and above goes to the App error page, which says the same thing less politely.
 */
class ProviderController {
  constructor({ providerBoard }) {
    /* `desk`, not `board`. This class has a route handler called `board` (the queue page), and a class field is
       initialised before the constructor body runs — so `this.board = providerBoard` silently replaced that
       handler with the service, and `GET /admin/providers` died in Router.wrap as "fn is not a function". The
       service is the thing being renamed here because every caller of `controller.board` is the router. */
    this.desk = providerBoard;
  }

  /** @param {Error} err */
  #status(err) {
    return err instanceof HttpError ? err.status : 500;
  }

  #message(err) {
    return err && err.message ? err.message : 'Something went wrong on our side. Try again.';
  }

  #denied(err) {
    return err instanceof HttpError && err.status === 403;
  }

  #forbidden(res, user) {
    return res.status(403).render('forbidden', { title: 'Service provider profiles', reason: 'admin', user });
  }

  /**
   * The filters that survive a decision (requirement of §8): a reviewer searching the pending Bellville plumbers
   * who then verifies one must land back on the pending Bellville plumbers, not on the whole board.
   *
   * `?notice=` is dropped from the carried set and re-added last, so a chain of decisions cannot stack notices.
   */
  #carry(query = {}) {
    const { notice, verification, status, trade, area, q, page } = query;
    return {
      verification: String(verification || status || '').trim(),
      trade: String(trade || '').trim(),
      area: String(area || '').trim(),
      q: String(q || '').trim(),
      page: String(page || '').trim(),
    };
  }

  #qs(query = {}) {
    const kept = Object.entries(this.#carry(query)).filter(([, value]) => value !== '');
    // Empty filters are left out rather than sent as `?q=&area=`, so a plain board redirects to a plain board.
    return kept.length ? `${new URLSearchParams(kept).toString()}&` : '';
  }

  // ------------------------------------------------------------------- the board

  renderQueue = async (req, res, { status = 200, error = null, notice = null } = {}) => {
    try {
      const result = await this.desk.queue(req.user, req.query || {});
      return res.status(status).render('providers', {
        title: 'Service provider profiles',
        user: req.user,
        mode: 'queue',
        result,
        states: ProviderBoardService.STATES,
        stateWords: ProviderBoardService.STATE_WORDS,
        statePills: ProviderBoardService.STATE_PILL,
        canDecide: this.desk.mayDecide(req.user),
        notice: notice || (typeof req.query.notice === 'string' ? req.query.notice : null),
        error,
        active: 'providers',
      });
    } catch (err) {
      if (this.#denied(err)) return this.#forbidden(res, req.user);
      throw err;
    }
  };

  board = (req, res) => this.renderQueue(req, res);

  // ---------------------------------------------------------------- one profile

  renderOne = async (req, res, { status = 200, error = null, notice = null } = {}) => {
    const filters = this.desk.normalise(req.query || {});
    try {
      const detail = await this.desk.detail(req.user, req.params.user_id);
      return res.status(status).render('providers', {
        title: `Provider ${detail.provider.display_name}`,
        user: req.user,
        mode: 'detail',
        result: {
          verification: filters.verification,
          trade: filters.trade,
          area: filters.area,
          q: filters.q,
          page: filters.page,
          rows: [detail.provider],
          totals: ProviderBoardService.totalsFor([detail.provider]),
          desk: detail.desk,
          source: detail.source,
          outage: false,
          note: null,
        },
        detail,
        profile: detail.provider,
        grant: detail.grant,
        application: detail.application,
        history: detail.history,
        states: ProviderBoardService.STATES,
        stateWords: ProviderBoardService.STATE_WORDS,
        statePills: ProviderBoardService.STATE_PILL,
        canDecide: this.desk.mayDecide(req.user),
        notice: notice || (typeof req.query.notice === 'string' ? req.query.notice : null),
        error,
        active: 'providers',
      });
    } catch (err) {
      if (this.#denied(err)) return this.#forbidden(res, req.user);
      // A profile that cannot be read is the queue with a sentence on it: the outage banner the queue renders is
      // the accurate statement of what happened, and it is the page with the filters still on it.
      if (err instanceof HttpError && (err.status === 404 || err.status === 503)) {
        return this.renderQueue(req, res, { status: err.status, error: this.#message(err) });
      }
      throw err;
    }
  };

  detail = (req, res) => this.renderOne(req, res);

  // ------------------------------------------------------------------- decision

  /**
   * The reviewer's sentence, which has to distinguish three things the staff desk used one word for: the desk took
   * it, the desk refused it, and the desk never answered. Only the first is a change, and the member's notice is a
   * fourth fact that rides along quietly (requirement of §8: the decision reached the desk or it did not).
   */
  static sentence(out) {
    const told = out.notified ? ' The provider has been told.' : ' Their notice could not be sent.';
    const state = String(out.state || '');
    const words = {
      verified: `Verified — the provider desk took the profile, so hosts searching on these trades see the tick.${told}`,
      suspended: `Suspended — the provider desk took it, and its directory no longer lists this profile.${told}`,
      unverified: `Reset to not verified on the provider desk.${told}`,
      pending: `Set back to waiting for a check on the provider desk.${told}`,
    };
    return words[state] || `The provider desk now says “${state || 'unknown'}”.${told}`;
  }

  decide = async (req, res) => {
    const userId = req.params.user_id;
    const carried = this.#qs(req.query || {});
    const onDetail = String((req.body || {}).from || '') === 'detail';
    const from = onDetail ? `/admin/providers/${userId}` : '/admin/providers';
    const back = (extra) => `${from}?${carried}${extra}`;
    try {
      const out = await this.desk.decide({
        user: req.user,
        userId,
        decision: (req.body || {}).decision,
        state: (req.body || {}).state,
        note: (req.body || {}).note || (req.body || {}).reason || '',
      });
      return res.redirect(303, back(new URLSearchParams({ notice: ProviderController.sentence(out) })));
    } catch (err) {
      if (this.#denied(err)) return this.#forbidden(res, req.user);
      if (err instanceof HttpError && this.#status(err) < 500) {
        return onDetail
          ? this.renderOne(req, res, { status: err.status, error: this.#message(err) })
          : this.renderQueue(req, res, { status: err.status, error: this.#message(err) });
      }
      // 503 `provider_unavailable` lands here on purpose: the desk not answering is the one outcome a reviewer has
      // to be shown on the board they were using, with the outage banner, rather than as a bare error page.
      if (err instanceof HttpError && err.code === 'provider_unavailable') {
        return this.renderQueue(req, res, { status: 503, error: this.#message(err) });
      }
      throw err;
    }
  };

  // ------------------------------------------------------------------ the twins

  apiQueue = async (req, res) => {
    const result = await this.desk.queue(req.user, req.query || {});
    res.json({
      ok: true,
      count: result.rows.length,
      matched: result.matched,
      page: result.page,
      perPage: result.perPage,
      hasOlder: result.hasOlder,
      totals: result.totals,
      grantIssues: result.grantIssues,
      source: result.source,
      // The distinction a client must not lose: `providers: []` with `desk.ok === false` is an outage, with it
      // true is a genuinely empty filter.
      desk: result.desk,
      filters: {
        verification: result.verification, trade: result.trade, area: result.area, q: result.q, page: result.page,
      },
      providers: result.rows,
    });
  };

  apiDetail = async (req, res) => {
    const detail = await this.desk.detail(req.user, req.params.user_id);
    res.json({ ok: true, ...detail });
  };

  apiDecide = async (req, res) => {
    const body = req.body || {};
    const out = await this.desk.decide({
      user: req.user,
      userId: req.params.user_id,
      decision: body.decision,
      state: body.state,
      note: body.note || body.reason || '',
    });
    res.json(out);
  };
}

module.exports = { ProviderController };
