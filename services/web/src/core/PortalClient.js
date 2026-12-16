'use strict';

const HttpClient = require('./HttpClient');
const { CircuitBreaker } = require('./CircuitBreaker');

/**
 * PortalClient — services/web's route to the offer state machine (docs/hybrid-pricing-brief.md §8).
 *
 * A seeker never talks to the landlord's service: the number they type, the round it belongs to and
 * the rule that answers it are decided in `services/portal`, and the private floor never leaves that
 * service. So this is a loopback call carrying `X-Internal-Token`, plus `X-Acting-User` — which is
 * not a credential but a scope: portal hands back only threads that id appears on, and any other id
 * reads a 404.
 *
 * Reads return a shape, never a throw: an offer button that cannot be drawn is a listing page with
 * one fewer button, not a 500 (ARCHITECTURE §9). A write is different — its answer is the landlord's
 * own sentence about the number just put on the table, so a refusal is reported with the words the
 * portal chose (`ok:false, message`) and the page repeats them rather than inventing its own.
 *
 * Nothing here is retried. One POST to `/internal/negotiations` is one round of a negotiation; a
 * timeout that quietly retried would spend a seeker's third counter twice.
 */
class PortalClient {
  /** @param {{config: object, logger?: object, http?: HttpClient}} deps */
  constructor({ config, logger = null, http = null }) {
    this.config = config;
    this.logger = logger ? logger.child('portal') : null;
    this.http = http || new HttpClient({
      baseUrl: config.portalInternalUrl,
      name: 'portal',
      timeoutMs: config.portalTimeoutMs,
      logger,
      retries: 0,
      breaker: new CircuitBreaker({
        name: 'portal', threshold: config.breakerThreshold, openMs: config.breakerOpenMs, logger,
      }),
    });
    this.stats = { asked: 0, answered: 0, failed: 0 };
    this.lastProblem = null;
  }

  /**
   * Which peer is failing fast, for /api/ready (§9.2). An object, because Kernel merges every
   * client's status into one map — a bare string would be spread character by character.
   */
  peerStatus() {
    const breaker = this.http && this.http.breaker;
    return { portal: breaker && breaker.isBroken() ? `circuit_open (${breaker.lastProblem})` : 'ok' };
  }

  /**
   * The person the call acts for. `X-Acting-User` carries it in a header and the body/query repeat it
   * where the portal's own contract names it, so one call cannot be read as acting for nobody.
   */
  headers(user) {
    const id = user && user.id ? String(user.id) : '';
    const out = { 'x-internal-token': this.config.internalSecret };
    if (id) out['x-acting-user'] = id;
    return out;
  }

  /**
   * GET /internal/listings/:id/pricing — what a card may promise and what an offer form may ask for.
   *
   * `can_offer` already folds together portal's build flag, its allowlist and the unit's own mode,
   * which is why web does not re-derive it from a column: two services computing "is this negotiable"
   * is two answers. A null here means "draw the fixed-price card", and the seeker loses a button.
   *
   * @returns {Promise<{pricing: object, landlord_id: string, hybrid_enabled: boolean}|null>}
   */
  async pricing(listingId) {
    this.stats.asked += 1;
    try {
      const res = await this.http.get(`/internal/listings/${listingId}/pricing`,
        { headers: this.headers(null) });
      if (!res.ok) return this.#fail(`pricing lookup answered ${res.status}`);
      this.stats.answered += 1;
      return res.body;
    } catch (err) {
      return this.#fail(err.message);
    }
  }

  /**
   * GET /internal/listings/:id/promotions — the price a seeker may be *shown* for one unit.
   *
   * A discount is portal's arithmetic (§3): the window, the landlord's private floor it is measured
   * against, and the seven days a struck-through figure has to have been the real price. Web draws the
   * answer and does not recompute it, for the same reason it does not recompute `can_offer` — two
   * services working out one price is two prices.
   *
   * `null` is "keep the asking price you already have", so a portal that is down costs a seeker a
   * discount and not a page.
   *
   * @returns {Promise<{state: string, promotion: object|null, price: object|null,
   *                    strike: object, hybrid_enabled: boolean}|null>}
   */
  async promotion(listingId) {
    this.stats.asked += 1;
    try {
      const res = await this.http.get(`/internal/listings/${listingId}/promotions`,
        { headers: this.headers(null) });
      if (!res.ok) return this.#fail(`promotion lookup answered ${res.status}`);
      this.stats.answered += 1;
      return res.body;
    } catch (err) {
      return this.#fail(err.message);
    }
  }

  /**
   * GET /internal/promotions?ids=12,13 — the same answer for a page of cards, one round trip.
   *
   * Portal's contract is that a listing with nothing in force is *absent* from the answer, and this
   * client keeps that absence rather than inventing zeros: a search page of twenty-four cards gets one
   * call, and twenty-three of them simply never learn they were asked about.
   *
   * @param {Array<number|string>} listingIds
   * @returns {Promise<Map<string, object>|null>} keyed by listing id, as portal sends it
   */
  async promotions(listingIds = []) {
    const ids = listingIds.map((value) => Number(value)).filter((value) => Number.isInteger(value) && value > 0);
    if (!ids.length) return new Map();
    this.stats.asked += 1;
    try {
      const res = await this.http.get('/internal/promotions', {
        query: { ids: ids.join(',') },
        headers: this.headers(null),
      });
      if (!res.ok) return this.#fail(`promotion batch answered ${res.status}`);
      this.stats.answered += 1;
      const rows = res.body && Array.isArray(res.body.promotions) ? res.body.promotions : [];
      const out = new Map();
      for (const row of rows) {
        if (row && row.listing_id !== undefined && row.listing_id !== null) {
          out.set(String(row.listing_id), row);
        }
      }
      return out;
    } catch (err) {
      return this.#fail(err.message);
    }
  }

  /**
   * GET /internal/response-times?ids=12,13 — §5's "landlord reply time" for a page of units, one call.
   *
   * Portal measures a unit over every seeker who has ever offered on it and sends back counts and
   * hours; nothing in the answer is a person, which is why this call carries no acting user. Two
   * absences are kept apart by the shape: a listing with no threads is not in the map ("nobody has
   * offered here yet"), and a listing whose offers all sit unanswered *is* in it, with
   * `answered: 0` — the second is the sentence a seeker most needs to read, and a client that dropped
   * zero-row listings would print the first over it.
   *
   * `null` is "the peer did not answer", and the comparison page says that in its own words rather
   * than showing a dash that looks like a slow landlord.
   *
   * @param {Array<number|string>} listingIds
   * @returns {Promise<Map<string, object>|null>} keyed by listing id, as portal sends it
   */
  async responseTimes(listingIds = []) {
    const ids = listingIds.map((value) => Number(value))
      .filter((value) => Number.isInteger(value) && value > 0);
    if (!ids.length) return new Map();
    this.stats.asked += 1;
    try {
      const res = await this.http.get('/internal/response-times', {
        query: { ids: ids.join(',') },
        headers: this.headers(null),
      });
      if (!res.ok) return this.#fail(`response-time batch answered ${res.status}`);
      this.stats.answered += 1;
      const rows = res.body && Array.isArray(res.body.responses) ? res.body.responses : [];
      const out = new Map();
      for (const row of rows) {
        if (row && row.listing_id !== undefined && row.listing_id !== null) {
          out.set(String(row.listing_id), row);
        }
      }
      return out;
    } catch (err) {
      return this.#fail(err.message);
    }
  }

  /**
   * POST /internal/negotiations — the seeker's first offer, and the thread's birth.
   * @returns {Promise<object>} `{ok:true, …portal's reply}` or `{ok:false, status, code, message}`
   */
  async openOffer(user, body) {
    return this.#write(`/internal/negotiations`, body, user);
  }

  /**
   * GET /internal/negotiations — this seeker's threads plus the cap their next form must respect.
   * @returns {Promise<{negotiations: object[], count: number, open: {count: number, cap: number}}|null>}
   */
  async myThreads(user, { status = null } = {}) {
    this.stats.asked += 1;
    try {
      const res = await this.http.get('/internal/negotiations', {
        query: { applicant_user_id: user.id, ...(status ? { status } : {}) },
        headers: this.headers(user),
      });
      if (!res.ok) return this.#fail(`negotiation list answered ${res.status}`);
      this.stats.answered += 1;
      return res.body;
    } catch (err) {
      return this.#fail(err.message);
    }
  }

  /**
   * GET /internal/negotiations/:id — one thread as its seeker sees it. A 404 is a real answer ("you
   * have no thread with that id"), not an outage, so it is reported apart from a transport failure.
   */
  async thread(user, id) {
    this.stats.asked += 1;
    try {
      const res = await this.http.get(`/internal/negotiations/${id}`, {
        query: { applicant_user_id: user.id },
        headers: this.headers(user),
      });
      if (res.status === 404) {
        this.stats.answered += 1;
        return { missing: true };
      }
      if (!res.ok) return this.#fail(`negotiation read answered ${res.status}`);
      this.stats.answered += 1;
      return res.body;
    } catch (err) {
      return this.#fail(err.message);
    }
  }

  /** POST /internal/negotiations/:id/respond — accept, counter or withdraw. */
  async respond(user, id, body) {
    return this.#write(`/internal/negotiations/${id}/respond`, body, user);
  }

  /**
   * One write, one shape. Portal is the authority on what its own refusal means, so its error body
   * travels back whole: a 409 that the round cap is spent and a 409 that the landlord is not taking
   * lower numbers are different sentences, and this service has no business re-writing either.
   */
  async #write(path, body, user) {
    this.stats.asked += 1;
    try {
      const res = await this.http.post(path, { ...body, applicant_user_id: user.id },
        { headers: this.headers(user) });
      if (!res.ok) {
        const err = res.body && res.body.error ? res.body.error : {};
        this.#fail(err.message || `portal answered ${res.status}`);
        return {
          ok: false,
          status: res.status,
          code: err.code || 'portal_refused',
          message: err.message || 'The offer could not be sent. Nothing was charged.',
          details: err.details || null,
        };
      }
      this.stats.answered += 1;
      return { ok: true, status: res.status, ...res.body };
    } catch (err) {
      this.#fail(err.message);
      return {
        ok: false, status: 503, code: 'portal_unreachable',
        message: 'The accommodation provider service is not answering right now, so nothing was sent. '
          + 'Try again in a moment.',
      };
    }
  }

  #fail(message) {
    this.stats.failed += 1;
    this.lastProblem = message;
    if (this.logger) this.logger.warn('portal call unavailable', { message });
    return null;
  }
}

module.exports = PortalClient;
