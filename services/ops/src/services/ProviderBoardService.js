'use strict';
const { HttpError } = require('../core/HttpError');
const { Grants } = require('../core/Grants');
const { IdentityClient } = require('../core/IdentityClient');
const { ApplicationQueueService } = require('./ApplicationQueueService');

/**
 * ProviderBoardService — `/admin/providers`, the trade-profile lane (CONTRACTS §8.2, moved off staff's desk by §8).
 *
 * What this page is authoritative about, and what it is not, is the whole design of the class:
 *
 *   **it owns** — `maintenance.provider_profile.verification`: whether the platform has checked the trades, areas
 *   and references a service professional declared. That row lives in the provider desk, and the only write here is
 *   the same internal route staff's queue drove (`POST /internal/provider-profiles/:user_id/verification`).
 *   **it does not own** — the desk grant. `account.role_application.status` and `account.users.can_provider` decide
 *   whether this person may open a provider portal and receive work at all, and they are decided on
 *   `/admin/applications` (`services/ApplicationQueueService.js`). A reviewer must never be able to approve a desk
 *   from this page, so this class never calls `/api/internal/applications/:id/decide` or the §4 admin route.
 *
 * Because two services hold the two answers, the two answers disagree in ordinary operation: a desk approved last
 * week has a profile nobody has looked at (`pending` beside `approved`), a seeded profile is verified while its
 * grant was taken back on the other screen (`verified` beside `suspended`). Showing one column would make a
 * reviewer read that as the other. So every row carries both, plus the sentence that says why they differ, and the
 * row's grant is *never* derived from the profile state.
 *
 * Reads are HTTP only — ops holds no query against `maintenance.*`, which is exactly how staff's portal worked. The
 * one table it writes is `staff.user_admin_log`, the back office's own audit feed: `acco_service` has DML on it
 * (`tools/db-apply.js:212`) and staff's `/audit` already reads the same rows, so a decision moved to this console
 * still lands in the same story with the same action words.
 *
 * Peer behaviour follows this desk's house rule rather than staff's: `core/ProviderClient.js` answers with a
 * result object instead of throwing, and a desk that does not answer is reported as an outage that costs the
 * reviewer their read *and* blocks the decision — never an empty list that reads like "nobody applied" (requirement
 * of §8; see `services/staff/test/peer-resilience.test.js` for why a peer problem is a state, not a silence).
 */
class ProviderBoardService {
  /** staff's `ProviderService.STATES`, verbatim: the queue's tabs and the only states `decide()` accepts. */
  static STATES = ['all', 'pending', 'verified', 'unverified', 'suspended'];
  static DECISIONS = {
    approve: 'verified',
    suspend: 'suspended',
    reset: 'unverified',
    pending: 'pending',
  };

  /** The profile lane in reviewer words. `STATES[0]` is a filter, not a state, so it has no word. */
  static STATE_WORDS = {
    pending: 'Waiting for a check',
    verified: 'Profile verified',
    unverified: 'Not verified',
    suspended: 'Profile suspended',
  };

  /** `cf-status-*` modifiers already in shared/ui/accofinder.css — no new CSS. */
  static STATE_PILL = {
    pending: 'pending',
    verified: 'live',
    unverified: 'draft',
    suspended: 'deactivated',
  };

  /** The grant lane's words are the approval queue's words, imported rather than restated, so one status cannot
   *  read "Approved" on /admin/applications and "approved" here. */
  static GRANT_WORDS = ApplicationQueueService.STATUS_WORDS;
  static GRANT_PILL = ApplicationQueueService.STATUS_PILL;

  static PER_PAGE = 25;
  /** staff's `detail()` showed the fifteen newest lines of the account's back-office history. */
  static HISTORY_LIMIT = 15;

  constructor({ provider, identity, db, logger, config, notify = null }) {
    this.provider = provider;
    this.identity = identity;
    /** ops' `Db`: used for one statement, the INSERT into `staff.user_admin_log`, plus its history read. */
    this.db = db;
    this.logger = logger;
    this.config = config;
    /** The notification engine (CONTRACTS §6). Absent means no mail is claimed, never that the decision failed. */
    this.notify = notify;
  }

  // -------------------------------------------------------------------- access

  /**
   * The two tiers, asked of the service rather than trusted from the router.
   *
   * `core/SessionAuth.js` gates these routes (`requireBoardPage`/`requireBoardApi` for the reads,
   * `requireAdminPage`/`requireAdminApi` for the decision), and this repeats the check for the reason
   * ApplicationQueueService.assertAdmin gives: the vocabulary lives in `core/Config.js` and a route someone
   * registers without its guard must not turn a reader into a reviewer. Both answers come from `core/Grants.js`,
   * so the router and the service are reading the same rule about grants, columns and the lagging mirror word (#59).
   */
  mayRead(user) {
    return Grants.board(user, this.config);
  }

  mayDecide(user) {
    return Grants.administrator(user, this.config);
  }

  assertBoard(user) {
    if (!this.mayRead(user)) throw HttpError.forbidden('The provider board is for platform staff');
  }

  assertAdmin(user) {
    if (!this.mayDecide(user)) throw HttpError.forbidden('Only an AccoFinder administrator can change a provider profile');
  }

  /** The filters, normalised the way staff normalised them. `page` is new because the board pages, like `/admin/applications`. */
  normalise({ verification, status, trade = '', area = '', q = '', page = '' } = {}) {
    // `verification` is staff's parameter name and the board's own column, so it wins; `status` is accepted as an
    // alias because that is the word the rest of this console uses for a state filter. On this page `status` can
    // only ever mean the profile lane — the grant lane has no filter, it is decided elsewhere.
    const asked = String(verification !== undefined && verification !== '' ? verification : (status || 'all')).toLowerCase();
    return {
      verification: ProviderBoardService.STATES.includes(asked) ? asked : 'all',
      trade: String(trade || '').trim().slice(0, 60),
      area: String(area || '').trim().slice(0, 60),
      q: String(q || '').trim().slice(0, 120),
      page: Math.max(1, Number.parseInt(page, 10) || 1),
    };
  }

  // -------------------------------------------------------------------- the queue

  /**
   * The board: every provider profile the desk will list, oldest first, with both lanes on each row.
   *
   * @param {object} user the signed-in staff member (read tier)
   * @param {object} params `verification|status`, `trade`, `area`, `q`, `page`
   * @returns {Promise<object>} `{ verification, trade, area, q, page, perPage, rows, all, totals, grantIssues, desk, source, outage, note }`
   */
  async queue(user, params = {}) {
    this.assertBoard(user);
    const opts = this.normalise(params);
    const seen = await this.provider.directory({ trade: opts.trade, area: opts.area, q: opts.q });
    const desk = this.#desk(seen);

    // Requirement of §8: an unreadable desk is an outage, and an outage may never be shown as an empty queue. The
    // read stays a page rather than a 503 — a reviewer who is debugging the outage needs the filters and the banner
    // — but with `outage` set the view says why there is nothing in it, and `decide()` refuses on its own account.
    if (!desk.ok) {
      this.logger.warn(`provider board: desk unreadable (${desk.problem || 'no reason given'})`);
      return {
        ...opts, rows: [], all: [], totals: ProviderBoardService.emptyTotals(), grantIssues: 0,
        desk, source: desk.source, outage: true, hasOlder: false, perPage: ProviderBoardService.PER_PAGE,
        note: 'The provider desk did not answer, so this board has no profiles to show. That is not a statement '
          + 'that nobody applied, and no verification can be decided until it answers.',
      };
    }

    // §8.2 has no verification filter, so the states are filtered after one call and the totals recomputed from the
    // same slice the reviewer is looking at — staff's rule, kept because the desk's own `totals` counts a different
    // thing (every non-suspended row, not this filter).
    const all = (seen.providers || []).map((row) => this.normaliseRow(row));
    const matched = opts.verification === 'all'
      ? all
      : all.filter((row) => row.verification === opts.verification);
    // FIFO: the longest-waiting provider is reviewed first.
    matched.sort((a, b) => new Date(a.created_at || 0) - new Date(b.created_at || 0));

    const perPage = ProviderBoardService.PER_PAGE;
    const start = (opts.page - 1) * perPage;
    const page = matched.slice(start, start + perPage);

    const [cards, grants] = await Promise.all([
      this.#cards(page),
      this.#grants(page),
    ]);
    const rows = page.map((row) => this.decorate(row, cards, grants));

    return {
      ...opts,
      rows,
      all,
      totals: ProviderBoardService.totalsFor(all),
      grantIssues: rows.filter((row) => row.lane === 'conflict').length,
      desk,
      source: desk.source,
      outage: false,
      // The one case where a filtered-empty list is a fact about the desk rather than about the members: provider's
      // own directory query excludes `suspended` rows (`DirectoryRepo.js:47`), so this tab cannot be complete.
      note: opts.verification === 'suspended'
        ? 'The provider desk leaves suspended profiles out of its list endpoint, so this tab shows only a '
          + 'suspension that is still readable there. Opening a provider by account id always shows the real state.'
        : null,
      hasOlder: start + perPage < matched.length,
      matched: matched.length,
      perPage,
    };
  }

  /**
   * One profile, as the board sees it: the declared trade profile, the grant as account holds it, and the console's
   * own decision history for that account.
   *
   * @returns {Promise<{provider:object, grant:object, history:Array, application:object|null, desk:object, source:string}>}
   */
  async detail(user, rawUserId) {
    this.assertBoard(user);
    const target = ProviderBoardService.target(rawUserId);
    const seen = await this.provider.verificationProfile(target);

    if (!seen || !seen.ok) {
      // A profile the board cannot read is not a profile that does not exist: 404 only when the peer actually
      // answered "no row" (status 404), and an outage otherwise, so the reviewer is never sent to a not-found page
      // for a desk that is restarting.
      if (seen && Number(seen.status) === 404) throw HttpError.notFound('provider profile');
      throw new HttpError(503, 'provider_unavailable',
        `The provider desk is not answering, so this profile cannot be shown (${(seen && seen.problem) || 'no reason given'}).`,
        { peer: 'provider' });
    }
    if (!seen.profile) throw HttpError.notFound('provider profile');
    const desk = this.#desk(seen);

    const row = this.normaliseRow(seen.profile);
    const [cards, grants] = await Promise.all([
      this.#cards([row]),
      this.#grants([row]),
    ]);
    const decorated = this.decorate(row, cards, grants);

    return {
      provider: decorated,
      grant: decorated.grant,
      // The declared references and answers are the application's copy, read through identity: the profile row
      // itself carries trades and areas, but references were never a directory column.
      application: decorated.grant.application || null,
      card: decorated.account,
      history: await this.history(target),
      desk,
      source: desk.source,
      outage: false,
    };
  }

  // ------------------------------------------------------------------- decision

  /**
   * The board's only write, and the only one staff's queue could make either: a profile state, on the desk that
   * owns the row, attributed to the reviewer who clicked.
   *
   * The validations are staff's, in staff's order, with staff's codes: a numeric account id, one of the four real
   * states, and a note for a verification (an approval with nothing checked is the thing an audit is asked about
   * later). `assertAdmin` sits in front of all of it — an ordinary staff member reads this board and cannot decide
   * on it, whatever the page shows them.
   *
   * A peer that does not answer throws 503 `provider_unavailable` rather than returning a failure, because on this
   * page the desk *is* the system of record: unlike a desk approval, nothing has been committed anywhere, and a
   * reviewer must not be left with a green light on a state that never changed. Either way the attempt is logged
   * with `ok = false`, which is how a refused decision stays readable in `/audit`.
   *
   * @returns {Promise<object>} staff's `ProviderService.decide()` shape, plus the desk's own previous state
   */
  async decide({ user, userId, decision = 'approve', state = '', note = '' }) {
    const target = ProviderBoardService.target(userId);
    this.assertAdmin(user);
    const adminId = Number(user && user.id) || 0;
    if (!adminId) throw HttpError.forbidden('A provider decision has to be made by a signed-in account');

    const wanted = state || ProviderBoardService.DECISIONS[String(decision).toLowerCase()];
    if (!ProviderBoardService.STATES.slice(1).includes(wanted)) {
      throw HttpError.badRequest('bad_state', `state must be one of ${ProviderBoardService.STATES.slice(1).join(', ')}`);
    }
    if (wanted === 'verified' && !String(note || '').trim()) {
      throw HttpError.badRequest('note_required', 'Record what was checked before approving a provider');
    }

    const comment = String(note || '').slice(0, 500);
    const action = `provider_${wanted}`;

    const out = await this.provider.setVerification(target, { state: wanted, byStaff: adminId, note: comment });
    if (!out || !out.ok) {
      const problem = (out && out.problem) || 'the provider desk did not answer';
      await this.log({ adminId, target, action, ok: false, detail: `${(out && out.status) || 'peer'}: ${problem}` });
      this.logger.error(`provider_decision ${wanted} user=${target} by=${adminId} FAILED ${problem}`);
      if (!out || out.outage) {
        throw new HttpError(503, 'provider_unavailable',
          `The provider desk did not take the decision, so the profile has not changed (${problem}).`, { peer: 'provider' });
      }
      const status = Number(out.status) >= 500 ? 502 : Number(out.status) || 502;
      throw new HttpError(status, 'provider_refused', `The provider desk refused the decision: ${problem}`, {
        peer: 'provider', status: Number(out.status) || null,
      });
    }

    await this.log({ adminId, target, action, ok: true, detail: comment ? `note=${comment}` : '' });
    this.logger.info(`provider_decision ${wanted} user=${target} by=${adminId}`);

    const notice = await this.notifyDecision({ target, wanted, comment });
    const cards = await this.#cards([{ user_id: target }]);
    const provider = this.decorate(this.normaliseRow(out.provider || { user_id: target, verification: wanted }),
      cards, new Map());

    return {
      ok: true,
      target_id: target,
      action,
      state: out.verification || wanted,
      previous: out.previous || null,
      provider: out.provider ? provider : null,
      source: 'provider-api',
      notified: !!(notice && notice.ok),
      noticeProblem: notice ? (notice.ok ? null : notice.problem || 'the notification engine did not answer') : 'no notification engine wired',
      message: `${IdentityClient.displayName(cards.get(String(target)), target)} marked ${wanted}`,
      desk: { ok: true, status: Number(out.status) || 200 },
    };
  }

  /**
   * The provider hears the verdict, on their own desk — staff's §6 mail, same kinds, same links, same sentence.
   *
   * It cannot fail the decision: the profile has already changed and an undelivered notice is a dropped message,
   * which is why `notified` is reported separately instead of folded into `ok`.
   */
  async notifyDecision({ target, wanted, comment }) {
    if (!this.notify) return { ok: false, problem: 'no notification engine wired' };
    const desk = this.config.providerUrl || this.config.maintUrl || this.config.portalUrl || '';
    try {
      return await this.notify.send(wanted === 'verified'
        ? { recipient: target, kind: 'provider.verified', link: `${desk}/dashboard` }
        : {
          recipient: target,
          kind: 'generic',
          title: `Your provider profile is now "${wanted}"`,
          body: comment || 'A staff member updated your provider verification state.',
          link: `${desk}/profile`,
        });
    } catch (err) {
      // staff relied on its client never throwing; the same rule is asserted here rather than inherited, because a
      // notice that dies must not read as a decision that died.
      this.logger.warn(`provider notice dropped user=${target}: ${err.message}`);
      return { ok: false, problem: err.message };
    }
  }

  // ---------------------------------------------------------------------- audit

  /**
   * `staff.user_admin_log` — the same statement staff's `UserAdminRepo.record()` wrote, with the same action words
   * (`provider_verified`, `provider_suspended`, …) and the outcome of the remote call in `detail`, so `/audit`
   * reads one feed across both consoles. Schema-qualified because ops' pool has no `staff` search path.
   */
  async log({ adminId, target, action, ok, detail }) {
    if (!this.db) {
      this.logger.warn(`user_admin_log write skipped (no db) action=${action} target=${target}`);
      return null;
    }
    try {
      return await this.db.one(
        `INSERT INTO staff.user_admin_log (admin_id, target_id, action, detail, ok, at)
         VALUES ($1, $2, $3, $4, $5, now())
         RETURNING id, at`,
        [adminId, target, action, String(detail).slice(0, 2000), !!ok]
      );
    } catch (err) {
      this.logger.error(`user_admin_log write failed action=${action} target=${target}: ${err.message}`);
      return null;
    }
  }

  /** Recent console actions on one account (staff's `forTarget(user_id, 15)`). Degrades to no history. */
  async history(userId) {
    if (!this.db) return [];
    try {
      return await this.db.all(
        `SELECT id, admin_id, action, detail, ok, at
           FROM staff.user_admin_log
          WHERE target_id = $1
          ORDER BY at DESC, id DESC
          LIMIT $2`,
        [userId, ProviderBoardService.HISTORY_LIMIT]
      );
    } catch (err) {
      this.logger.warn(`user_admin_log history unreadable target=${userId}: ${err.message}`);
      return [];
    }
  }

  // ------------------------------------------------------------------- shaping

  /**
   * staff's `ProviderGateway.normalise()`, kept field for field so the board renders the same columns the staff
   * desk did. A raw peer row arrives with whatever the directory query selected; a missing list must not become a
   * `undefined.length` on a queue page.
   */
  normaliseRow(row = {}) {
    const flag = (v) => v === true || v === 1 || v === 't' || v === '1';
    return {
      user_id: String(row.user_id ?? row.id ?? ''),
      business_name: String(row.business_name || ''),
      trades: Array.isArray(row.trades) ? row.trades : [],
      trade_names: Array.isArray(row.trade_names) ? row.trade_names : [],
      service_areas: Array.isArray(row.service_areas) ? row.service_areas : [],
      bio: String(row.bio || ''),
      phone_public: String(row.phone_public || ''),
      available: flag(row.available),
      verification: String(row.verification || 'unverified'),
      created_at: row.created_at || null,
      avg_rating: row.avg_rating === null || row.avg_rating === undefined ? null : Number(row.avg_rating),
      rated_jobs: Number(row.rated_jobs) || 0,
      confirmed_jobs: Number(row.confirmed_jobs) || 0,
      active_jobs: Number(row.active_jobs) || 0,
      display_name: row.display_name || '',
    };
  }

  /**
   * The row the view renders: staff's decorations (display names filled from identity, never copied) plus the two
   * lanes side by side and the sentence that keeps a reviewer from reading one as the other.
   *
   * @param {object} row a `normaliseRow()` result
   * @param {Map<string,object>|null} cards identity cards, keyed by user id
   * @param {Map<string,object>|null} grants grant reads, keyed by user id
   */
  decorate(row, cards, grants) {
    const card = cards ? cards.get(String(row.user_id || '')) : null;
    const grant = grants ? (grants.get(String(row.user_id || '')) || null) : null;
    const profile = {
      state: row.verification,
      word: ProviderBoardService.STATE_WORDS[row.verification] || row.verification,
      pill: ProviderBoardService.STATE_PILL[row.verification] || 'draft',
    };
    const shaped = {
      ...row,
      display_name: row.business_name || row.display_name || IdentityClient.displayName(card, row.user_id),
      user_name: IdentityClient.displayName(card, row.user_id),
      user_email: card && card.email ? card.email : '',
      trade_labels: (row.trade_names && row.trade_names.length ? row.trade_names : row.trades).map(String),
      account_verified: card ? card.is_verified : null,
      account_suspended: card ? card.is_suspended : null,
      account: card || null,
      profile,
    };
    const grantRow = this.grantRow(grant, card, shaped);
    const lane = this.laneFor(shaped, grantRow);
    const decorated = { ...shaped, grant: grantRow, lane };
    return { ...decorated, meaning: ProviderBoardService.explanation(decorated) };
  }

  /**
   * The desk grant, as account holds it. `known` is the load-bearing field: when identity did not answer, the row
   * says so instead of saying "never applied", because a grant nobody could read is not a missing grant.
   */
  grantRow(grant, card, row) {
    const state = grant && grant.known ? (grant.state || 'not_started') : null;
    const canProvider = card && Array.isArray(card.capabilities) ? card.capabilities.includes('provider') : null;
    const open = state === 'approved' || canProvider === true;
    const closed = ['suspended', 'declined', 'withdrawn'].includes(String(state));
    return {
      known: Boolean(state),
      state,
      word: state ? (state === 'not_started' ? 'Never applied for this desk' : (ProviderBoardService.GRANT_WORDS[state] || state)) : 'Desk grant unreadable',
      pill: state ? (ProviderBoardService.GRANT_PILL[state] || 'draft') : 'draft',
      canProvider,
      application: grant && grant.application ? grant.application : null,
      applicationId: grant && grant.applicationId ? grant.applicationId : null,
      decidedAt: grant && grant.decidedAt ? grant.decidedAt : null,
      open,
      // The case §8 moves onto this board: a profile still marked verified after the desk was taken back. It is
      // the desk's own `hidden_by_grant` filter (MaintenanceService.listProviders) that usually removes such a row
      // from the directory, so when it does reach the board the disagreement is worth naming out loud.
      revoked: closed || canProvider === false,
      // Whether the profile's own verified flag is backed by an open desk.
      backed: open,
      userId: row.user_id,
    };
  }

  /**
   * Which lane this row's story lives in, and the sentence for a reviewer.
   *
   * @param {object} row a decorated row (`profile.state` set)
   * @param {object} grant the shaped grant read
   * @returns {'agrees'|'conflict'|'unreadable'}
   */
  laneFor(row, grant) {
    if (!grant.known) return 'unreadable';
    if (row.profile.state === 'verified' && !grant.open) return 'conflict';
    return 'agrees';
  }

  /**
   * The explanation the view prints beside a disagreeing pair. A page that shows `pending` next to `approved` has
   * to say why, or the next reviewer "fixes" the wrong one — and the wrong fix here is a verification tick on
   * somebody whose desk was closed.
   */
  static explanation(row) {
    const g = row.grant;
    if (g.state === null) {
      return 'The account service did not answer, so this row cannot say whether the desk grant is still open. '
        + 'The verification state on the left is the provider desk\'s own answer and stands on its own.';
    }
    if (row.profile.state === 'verified' && !g.open) {
      return `This platform verified the trades and areas they declared, but the desk grant reads `
        + `“${g.word}”. Verification does not open a desk: until the grant is approved on the applications queue `
        + 'this provider cannot receive work, whatever the profile says.';
    }
    if (row.profile.state !== 'verified' && g.open) {
      return `Their desk is ${g.word.toLowerCase()}, so they can already be assigned work — that approval was made `
        + `on the applications queue. What is “${row.profile.word}” here is the trade profile itself: nobody has `
        + 'checked the trades, areas and references they declared yet — two records in two services, this page '
        + 'decides the profile, /admin/applications decides the desk.';
    }
    if (g.state === 'not_started') {
      return 'There is no provider application behind this account at all, so only the profile state is knowable '
        + 'here. A profile with no application is usually seeded or migrated data.';
    }
    return `The profile reads “${row.profile.word}” and the desk reads “${g.word}”. These are two records in two `
      + 'services: this page decides the first, /admin/applications decides the second.';
  }

  /** The verification-state counts, from one directory read (staff recomputed these for the same reason). */
  static totalsFor(rows) {
    const byState = (state) => rows.filter((row) => row.verification === state).length;
    return {
      providers: rows.length,
      pending: byState('pending'),
      verified: byState('verified'),
      suspended: byState('suspended'),
      unverified: byState('unverified'),
      available_now: rows.filter((row) => row.available).length,
    };
  }

  static emptyTotals() {
    return {
      providers: 0, pending: 0, verified: 0, suspended: 0, unverified: 0, available_now: 0,
    };
  }

  /** staff's numeric-account-id rule, in staff's words: the audit row and the peer both key on it. */
  static target(rawUserId) {
    const target = String(rawUserId || '').trim();
    if (!/^\d+$/.test(target)) throw HttpError.badRequest('bad_user_id', 'Provider user id must be numeric');
    return target;
  }

  /**
   * What the peer read cost and said. `ok:false` always means "these rows are not a population sample", which is
   * the difference between an empty board and an unreadable one.
   */
  #desk(seen, forcedProblem = null) {
    const ok = Boolean(seen && seen.ok) && !forcedProblem;
    const problem = forcedProblem || (seen && seen.problem) || null;
    return {
      ok,
      problem: ok ? null : (problem || 'the provider desk did not answer'),
      totals: (seen && seen.totals) || null,
      filters: (seen && seen.filters) || null,
      status: seen && seen.status !== undefined ? Number(seen.status) : null,
      source: ok ? 'provider-api' : 'provider-unavailable',
    };
  }

  /** Identity cards for the visible page. staff's `identity.users()` is cache-friendly and never throws. */
  async #cards(rows) {
    const ids = rows.map((row) => row.user_id).filter(Boolean);
    if (!ids.length || typeof this.identity.users !== 'function') return new Map();
    try {
      return await this.identity.users(ids);
    } catch (err) {
      this.logger.warn(`identity cards unreadable for the provider board: ${err.message}`);
      return new Map();
    }
  }

  /**
   * The grant lane, one bounded read per visible row.
   *
   * `GET /api/internal/users/:id/applications` is the only identity endpoint that answers "what is this account's
   * provider application" for an arbitrary set of ids: `applications()` filters to a work list when the status is
   * empty (`RoleApplicationRepository::queue`), so it cannot name the grant behind a row that was approved months
   * ago. The reads run together and the page is capped at PER_PAGE, so the cost is one concurrent batch.
   *
   * A row whose read returned null is marked `known:false` rather than defaulted: unknown is not the same as
   * no-grant, which is the rule `DeskSyncService` had to learn for the same peer.
   */
  async #grants(rows) {
    const out = new Map();
    if (!rows.length || typeof this.identity.userApplications !== 'function') return out;
    const looked = await Promise.all(rows.map(async (row) => {
      try {
        const desk = await this.identity.userApplications(row.user_id);
        const provider = desk && desk.provider ? desk.provider : null;
        if (!desk || !provider) return { key: row.user_id, value: { known: false } };
        return {
          key: row.user_id,
          value: {
            known: true,
            state: String(provider.state || 'not_started'),
            application: provider.application || null,
            applicationId: provider.application && provider.application.id ? Number(provider.application.id) : null,
            decidedAt: provider.application && provider.application.decided_at ? provider.application.decided_at : null,
            maySubmit: provider.may_submit === undefined ? null : Boolean(provider.may_submit),
          },
        };
      } catch (err) {
        this.logger.warn(`grant read failed user=${row.user_id}: ${err.message}`);
        return { key: row.user_id, value: { known: false } };
      }
    }));
    for (const { key, value } of looked) out.set(String(key), value);
    return out;
  }
}

module.exports = { ProviderBoardService };
