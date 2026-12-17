'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * AuditFeedService — the audit log, on the Operations desk (project task #67).
 *
 * This is staff's `GET /audit` moved, not reinterpreted: two feeds side by side, newest first, from the two tables
 * this platform keeps decisions in.
 *
 *   staff.review_log      listing decisions, with the snapshot taken before the change (`repositories/ReviewRepo.js`)
 *   staff.user_admin_log  register writes — suspensions, reinstatements, role words, verification — **including the
 *                         ones a peer service refused**, kept with `ok = false` (`repositories/AdminLogRepo.js`)
 *
 * The tables keep their `staff.*` names. Nothing here creates, renames or migrates a table: the reads are the two
 * repository methods that already exist, and those headers explain why the schema name stays. What moved is the
 * desk that shows them, because listing moderation, the provider board and the member register now live here, and
 * a decision you cannot review next to the surface that made it is a decision nobody audits.
 *
 * One deliberate difference from staff: `services/staff/src/controllers/AuditController.js:50` also served
 * `GET /api/events`, the §3.4 outbox tail. That endpoint stays on staff — consumers tail it from there today, and
 * moving a machine endpoint breaks callers rather than pages.
 *
 * Read-only by construction. There is no write method here, so there is no write route to mis-guard: the page needs
 * the back-office read tier (`core/SessionAuth.js:183`), the same tier the register, the queue and the provider
 * board are served from, and an ordinary member of staff gets further than a host but no further than that.
 *
 * Attribution is the property this file exists to protect. Every row keeps the account number that acted, and a
 * name is hung beside it over HTTP — never by joining another domain's table. A peer that cannot answer leaves the
 * number in the cell (`#7`), because an audit row that says "someone" is not evidence.
 */
class AuditFeedService {
  /** staff's page asked for 25 rows per feed (`AuditController.js:26-27`); its JSON twin took the 50 default. */
  static PER_PAGE = 25;
  static API_PER_PAGE = 50;
  static MAX_PER_PAGE = 200;

  /** `ReviewDecision.DECISIONS` — the four verdicts this console can write, so a filter can only ask for one. */
  static DECISIONS = ['approve', 'reject', 'takedown', 'restore'];

  /**
   * The register's own vocabulary, plus `set_verified`, which staff's `UserAdminService` wrote before the move and
   * which `AdminLogRepo.todaySplit()` still counts. Dropping it from the list would make those historical rows
   * unreachable by filter while the unfiltered feed still shows them.
   */
  static ACTIONS = ['suspend', 'unsuspend', 'set_role', 'verify', 'unverify', 'set_verified'];

  /**
   * @param {object} deps
   * @param {import('../repositories/AdminLogRepo').AdminLogRepo} deps.adminLog  staff.user_admin_log
   * @param {import('../repositories/ReviewRepo').ReviewRepo} deps.reviews       staff.review_log
   * @param {import('../core/IdentityClient').IdentityClient} deps.identity     reviewer / admin / target names
   * @param {object} [deps.logger]
   */
  constructor({ adminLog, reviews, identity, logger } = {}) {
    this.adminLog = adminLog;
    this.reviews = reviews;
    this.identity = identity;
    this.logger = logger || { info() {}, warn() {}, error() {}, debug() {} };
  }

  // ------------------------------------------------------------------- the query

  /**
   * Query → the four filters, clamped the way staff clamped them.
   *
   * An unknown word is dropped instead of reaching SQL. `decision = $1` with a made-up value answers "no such row",
   * which reads to a reviewer as "nobody decided anything today" when the truth is "you typed a word the log does
   * not hold" — so the view is given the applied filter back and shows the choice as a list.
   *
   * @param {object} query req.query
   * @param {number} defaultPerPage what a request without `?limit=` asks for
   */
  normaliseParams(query = {}, defaultPerPage = AuditFeedService.PER_PAGE) {
    const q = query || {};
    const raw = (value) => String(value === undefined || value === null ? '' : value).trim().toLowerCase();
    const decision = raw(q.decision);
    const action = raw(q.action);
    const who = String(q.who === undefined || q.who === null ? '' : q.who).trim();
    return {
      decision: decision === 'all' ? '' : (AuditFeedService.DECISIONS.includes(decision) ? decision : ''),
      action: action === 'all' ? '' : (AuditFeedService.ACTIONS.includes(action) ? action : ''),
      // One "who" for both feeds — admin_id in the register, reviewer_id in the moderation log. That is the
      // question an audit page is actually asked ("everything this person did"), and it opens nothing: the
      // unfiltered feed already shows every account's entries to the same tier.
      who: /^\d{1,12}$/.test(who) ? who : '',
      page: Math.max(1, parseInt(q.page, 10) || 1),
      perPage: Math.min(Math.max(parseInt(q.limit, 10) || defaultPerPage, 1), AuditFeedService.MAX_PER_PAGE),
    };
  }

  /** The moderation-log predicate the repo takes; empty strings would become `WHERE decision = ''`. */
  static decisionFilter(p) {
    return { decision: p.decision || null, reviewerId: p.who || null };
  }

  /** The register-log predicate, same shape, different column names. */
  static registerFilter(p) {
    return { action: p.action || null, adminId: p.who || null };
  }

  // ------------------------------------------------------------------ the surface

  /**
   * Both feeds for one page number.
   *
   * The counts are read first and the page is clamped to them before any row is fetched: staff passed the raw
   * `?page=` straight into the offset, so `/audit?page=9999` rendered two empty tables and a footer that still said
   * "page 9999 of 1". A link to a page that has rolled off the end now lands on the last page that holds rows.
   *
   * @param {object} query req.query
   * @param {object} [opts]
   * @param {number} [opts.defaultPerPage]
   * @returns {Promise<{decisions:Array, actions:Array, total:number, page:number, pages:number, filter:object}>}
   */
  async feed(query = {}, { defaultPerPage = AuditFeedService.PER_PAGE } = {}) {
    const params = this.normaliseParams(query, defaultPerPage);
    const problems = [];

    const decisionTotal = await this.#guard('listing decisions', problems, 'count', () => this.#reviews(),
      (repo) => repo.feedCount(AuditFeedService.decisionFilter(params)), null);
    const actionTotal = await this.#guard('register actions', problems, 'count', () => this.#adminLog(),
      (repo) => repo.feedCount(AuditFeedService.registerFilter(params)), null);

    if (decisionTotal === null && actionTotal === null) {
      // Two empty tables would claim the platform has done nothing. It has not: this desk cannot read what it did.
      throw HttpError.badGateway('The audit log could not be read from either table', { problems }, 'audit_unavailable');
    }

    const pages = Math.max(1, Math.ceil(
      Math.max(AuditFeedService.#count(decisionTotal), AuditFeedService.#count(actionTotal)) / params.perPage,
    ));
    const page = Math.min(params.page, pages);
    const offset = (page - 1) * params.perPage;

    // A feed whose count failed is not read again: the same database that refused the count refuses the rows, and
    // the second failure would land as a second problem note over one honest one.
    const [decisionRows, actionRows] = await Promise.all([
      decisionTotal === null ? Promise.resolve([])
        : this.#guard('listing decisions', problems, 'rows', () => this.#reviews(),
          (repo) => repo.feed({ limit: params.perPage, offset, ...AuditFeedService.decisionFilter(params) }), []),
      actionTotal === null ? Promise.resolve([])
        : this.#guard('register actions', problems, 'rows', () => this.#adminLog(),
          (repo) => repo.feed({ limit: params.perPage, offset, ...AuditFeedService.registerFilter(params) }), []),
    ]);

    const cards = await this.#cards(decisionRows, actionRows);
    const decisions = (decisionRows || []).map((row) => this.decisionRow(row, cards));
    const actions = (actionRows || []).map((row) => this.actionRow(row, cards));

    return {
      decisions,
      actions,
      total: AuditFeedService.#count(decisionTotal) + AuditFeedService.#count(actionTotal),
      page,
      pages,
      filter: {
        decision: params.decision,
        action: params.action,
        who: params.who,
        perPage: params.perPage,
        counts: {
          decisions: AuditFeedService.#count(decisionTotal),
          actions: AuditFeedService.#count(actionTotal),
        },
        problems,
      },
    };
  }

  /**
   * The JSON twin of the page — one read path, so the two cannot drift. Only the default page size differs, which
   * is the one thing staff's `/api/audit` did differently from its page.
   */
  async api(query = {}) {
    return this.feed(query, { defaultPerPage: AuditFeedService.API_PER_PAGE });
  }

  /**
   * The console dashboard's "the register is awake" split.
   *
   * `register` is genuinely since local midnight — that is what `AdminLogRepo.todaySplit()` measures. `decisions`
   * is **all time**: `ReviewRepo.feedCount` takes no time predicate, and adding one means editing staff's table
   * access in the phase that promised not to touch it. The number therefore ships with the scope word it was
   * counted under rather than being silently filed next to a daily figure.
   *
   * @returns {Promise<{register:object, decisions:object, problems:Array}>}
   */
  async today() {
    const problems = [];
    const register = await this.#guard('register today', problems, 'split', () => this.#adminLog(),
      (repo) => repo.todaySplit(), null);
    const logged = await this.#guard('decisions logged', problems, 'count', () => this.#reviews(),
      (repo) => repo.feedCount({}), null);

    return {
      register: register || {
        total: 0, suspensions: 0, reinstatements: 0, verification_changes: 0, refused: 0,
      },
      decisions: { logged: AuditFeedService.#count(logged), scope: 'all_time' },
      problems,
    };
  }

  // -------------------------------------------------------------------- the rows

  /** One moderation row, in the keys staff's audit view bound: the repo's columns plus the two names. */
  decisionRow(row, cards) {
    return {
      ...row,
      reviewer_name: this.nameOf(cards, row.reviewer_id),
      landlord_name: this.nameOf(cards, row.snapshot_landlord_id),
    };
  }

  /** One register row: same keys, with the actor and the acted-on named and the outcome forced to a boolean. */
  actionRow(row, cards) {
    return {
      ...row,
      admin_name: this.nameOf(cards, row.admin_id),
      target_name: this.nameOf(cards, row.target_id),
      // `ok` is what makes a refused suspension legible a month later, so it must never be a string the view
      // reads as truth. Postgres hands back a boolean; a driver or a fixture that hands back 'false' must not
      // turn "refused" into "done".
      ok: AuditFeedService.accepted(row.ok),
    };
  }

  static accepted(value) {
    if (value === false || value === 'false' || value === 0 || value === '0') return false;
    return true;
  }

  /**
   * Who acted, in words. A card that cannot be fetched still leaves its account number on the row: `#7` is
   * traceable, an empty cell is not.
   */
  nameOf(cards, id) {
    if (id === null || id === undefined || id === '') return '—';
    const card = cards && cards.get ? cards.get(String(id)) : null;
    const name = String((card && card.full_name) || '').trim();
    return name || `#${id}`;
  }

  // ----------------------------------------------------------------- the plumbing

  /**
   * One read, fenced. The failure is logged, named and carried to the view as a sentence — a feed that quietly
   * returned [] is indistinguishable from a log that has nothing in it, which is the one thing an audit page must
   * not be allowed to say by accident.
   *
   * @param {string} label   which feed, for the note
   * @param {Array} problems collects the sentences
   * @param {string} phase   'count' | 'rows' | 'split', so the note says what failed
   * @param {Function} repoGetter answers the collaborator, or null when it is not wired
   * @param {Function} work       called with the repo
   * @param {*} fallback          what the caller sees while this half is down
   */
  async #guard(label, problems, phase, repoGetter, work, fallback) {
    const repo = repoGetter();
    if (!repo) {
      problems.push(`${label} (${phase}): no repository is wired to this desk`);
      this.logger.error(`audit ${label} ${phase}: missing repository`);
      return fallback;
    }
    try {
      return await work(repo);
    } catch (err) {
      problems.push(`${label} (${phase}): ${err.message}`);
      this.logger.warn(`audit ${label} ${phase} read failed: ${err.message}`);
      return fallback;
    }
  }

  #reviews() {
    return this.reviews && typeof this.reviews.feed === 'function' ? this.reviews : null;
  }

  #adminLog() {
    return this.adminLog && typeof this.adminLog.feed === 'function' ? this.adminLog : null;
  }

  /**
   * Every name the two feeds need, in one batch.
   *
   * `core/IdentityClient.js` resolves a card per id, so the ask is de-duplicated first: a page written by two
   * reviewers over fifty rows is two calls, not fifty. A peer that is down costs names, never rows — the whole
   * page must not go blank because a display field could not be fetched.
   */
  async #cards(decisionRows, actionRows) {
    if (!this.identity || typeof this.identity.users !== 'function') return new Map();
    const ids = [];
    for (const row of decisionRows || []) ids.push(row.reviewer_id, row.snapshot_landlord_id);
    for (const row of actionRows || []) ids.push(row.admin_id, row.target_id);
    const unique = Array.from(new Set(ids.filter((id) => id !== null && id !== undefined && id !== '')
      .map((id) => String(id)))).slice(0, 100);
    if (!unique.length) return new Map();
    try {
      return (await this.identity.users(unique)) || new Map();
    } catch (err) {
      this.logger.warn(`audit names unavailable, falling back to account numbers: ${err.message}`);
      return new Map();
    }
  }

  /** A count the database could not answer is not a zero: it is a gap, and the caller decides what to show. */
  static #count(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }
}

module.exports = { AuditFeedService };
