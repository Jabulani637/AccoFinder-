'use strict';

const { HttpError } = require('../core/HttpError');

/**
 * MovedController — the staff URLs that Operations now owns, kept alive (§8).
 *
 * Three answers, and the difference between them is the design:
 *
 * **301** for a URL whose page still exists, somewhere else. A bookmark, a line in a runbook, a link in an old
 * mail all read `staff.accofinder.test/review`; none of them may die on the day the console moves. The query
 * string travels untouched, because `?status=submitted&q=clare` *is* the reviewer's work list and dropping it
 * sends them back to the default filter. That is why the raw `originalUrl` is spliced rather than `req.query`
 * re-serialised: a re-encode would reorder keys and re-quote a search phrase.
 *
 * **410** for a URL whose *action* moved. Redirecting a write would point a decision at a different desk's
 * authorization rules without the caller having agreed to that, and most clients quietly turn a 301 into a GET,
 * so a reviewer's approve click would read as "nothing happened". Gone answers in one sentence and names the
 * Operations endpoint, which is the opposite of a silent no-op.
 *
 * **Nothing** for the surfaces that did not move: `/`, `/listings`, `/maintenance`, `/accommodations`, and the
 * §3.4 outbox at `/api/events` — a machine consumer's URL is not ours to move.
 *
 * These handlers carry no session gate, deliberately. A redirect discloses no member data, so gating one buys an
 * extra bounce and protects nothing; Operations applies its own two-tier check on arrival
 * (`services/ops/src/core/SessionAuth.js` — board read, administrator write), and *that* is what guards the row.
 */
class MovedController {
  constructor({ config }) {
    this.base = String(config.opsUrl || 'http://ops.accofinder.test').replace(/\/+$/, '');
  }

  /**
   * The caller's own query string, byte for byte, including the leading `?` — or '' when there was none.
   * `req.url` is the fallback because a mounted sub-request has no `originalUrl` in a unit test.
   */
  static query(req) {
    const raw = String((req && (req.originalUrl || req.url)) || '');
    const at = raw.indexOf('?');
    return at === -1 ? '' : raw.slice(at);
  }

  /** Operations' absolute URL for one of its paths, with this request's query still on the end. */
  target(path, req) {
    return this.base + path + MovedController.query(req);
  }

  /**
   * `no-store` on a permanent redirect is not a contradiction: the *mapping* is permanent and worth keeping,
   * the URL being redirected carries a staff member's search phrase, and a shared browser must not hold that in
   * its redirect cache for the next person who opens the desk.
   */
  #redirect(req, res, path) {
    res.set('Cache-Control', 'no-store');
    res.redirect(301, this.target(path, req));
  }

  /** @param {string} path the Operations endpoint the action moved to */
  #refuse(req, res, next, path) {
    next(new HttpError(
      410,
      'moved_to_operations',
      `This action is now taken on the Operations console: ${this.base}${path}`,
      { moved_to: this.base + path, surface: 'operations' },
    ));
  }

  // ------------------------------------------------------------------ pages

  /** GET /review → /admin/review */
  reviewQueue = (req, res) => this.#redirect(req, res, '/admin/review');
  /** GET /review/:id → /admin/review/:id (the id comes from staff's own URL, so it cannot be a table row) */
  reviewDetail = (req, res) => this.#redirect(req, res, `/admin/review/${req.params.id}`);
  /** GET /users → /admin/users */
  users = (req, res) => this.#redirect(req, res, '/admin/users');
  /** GET /users/:id → /admin/users/:id */
  user = (req, res) => this.#redirect(req, res, `/admin/users/${req.params.id}`);
  /** GET /providers → /admin/providers */
  providers = (req, res) => this.#redirect(req, res, '/admin/providers');
  /** GET /audit → /admin/audit */
  audit = (req, res) => this.#redirect(req, res, '/admin/audit');

  // ------------------------------------------------------------------- reads

  /** GET /api/review-queue → /api/admin/review — the same rows, the same filters. */
  apiReviewQueue = (req, res) => this.#redirect(req, res, '/api/admin/review');
  /** GET /api/review/:id → /api/admin/review/:id */
  apiReview = (req, res) => this.#redirect(req, res, `/api/admin/review/${req.params.id}`);
  /** GET /api/users → /api/admin/users */
  apiUsers = (req, res) => this.#redirect(req, res, '/api/admin/users');
  /** GET /api/users/:id → /api/admin/users/:id */
  apiUser = (req, res) => this.#redirect(req, res, `/api/admin/users/${req.params.id}`);
  /** GET /api/provider-queue → /api/admin/providers */
  apiProviderQueue = (req, res) => this.#redirect(req, res, '/api/admin/providers');
  /** GET /api/providers/:user_id → /api/admin/providers/:user_id */
  apiProvider = (req, res) => this.#redirect(req, res, `/api/admin/providers/${req.params.user_id}`);
  /** GET /api/audit → /api/admin/audit */
  apiAudit = (req, res) => this.#redirect(req, res, '/api/admin/audit');

  // ------------------------------------------------------------------ writes

  /** POST /api/review/:listing_id — a listing decision is Operations' to take. */
  apiDecide = (req, res, next) => this.#refuse(req, res, next, `/api/admin/review/${req.params.listing_id}`);
  apiSuspend = (req, res, next) => this.#refuse(req, res, next, `/api/admin/users/${req.params.id}/suspend`);
  apiUnsuspend = (req, res, next) => this.#refuse(req, res, next, `/api/admin/users/${req.params.id}/unsuspend`);
  apiVerify = (req, res, next) => this.#refuse(req, res, next, `/api/admin/users/${req.params.id}/verify`);
  apiUnverify = (req, res, next) => this.#refuse(req, res, next, `/api/admin/users/${req.params.id}/unverify`);
  apiSetRole = (req, res, next) => this.#refuse(req, res, next, `/api/admin/users/${req.params.id}/set-role`);
  apiVerifyProvider = (req, res, next) => this.#refuse(req, res, next, `/api/admin/providers/${req.params.user_id}/verify`);
}

/**
 * The moved table, in the order the old staff router listed it. `#69`'s test reads this against the URLs a
 * 301 must cover, so adding an Operations surface without a redirect here is a failing test rather than a
 * broken bookmark.
 */
MovedController.PAGES = ['/review', '/review/:id', '/users', '/users/:id', '/providers', '/audit'];
MovedController.READS = [
  '/api/review-queue', '/api/review/:id', '/api/users', '/api/users/:id',
  '/api/provider-queue', '/api/providers/:user_id', '/api/audit',
];
MovedController.WRITES = [
  '/api/review/:listing_id', '/api/users/:id/suspend', '/api/users/:id/unsuspend',
  '/api/users/:id/verify', '/api/users/:id/unverify', '/api/users/:id/set-role',
  '/api/providers/:user_id/verify',
];

module.exports = { MovedController };
