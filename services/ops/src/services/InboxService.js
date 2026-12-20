'use strict';

const { SOURCES, BY_KIND, derivePriority, label } = require('./inboxSources');
const { Grants } = require('../core/Grants');
const { PendingItemRepo } = require('../repositories/PendingItemRepo');

/**
 * InboxService — the approvals inbox: one queue of every decision AccoFinder owes somebody, with its age
 * (docs/ops-console-brief.md §4, docs/ops-stage-2-approvals-inbox.md).
 *
 * It has exactly two jobs, and the boundary between them is the reason the desk is allowed to exist at all. It
 * **reconciles**: read each desk's own pending predicate, put the answer in `ops.pending_item`, and settle rows the
 * desk no longer reports. It **presents**: hand the page its rows, its counts, and an honest statement of which
 * kinds it could not read. It never decides. There is no method here that writes a table other than
 * `ops.pending_item`, no HTTP call that changes another service's state, and the page it feeds has no control
 * capable of approving, declining, verifying or refunding anything — which is a test, not an aspiration
 * (test/inbox.test.js).
 *
 * Why a table at all, when the six reads could run at page-render time: an inbox that queries six neighbours on
 * every load is a page that is only as available as its weakest peer, and the moment one of them is down the
 * reviewer sees an error where they should see a queue. `ops.pending_item` turns "what is owed" into something the
 * console owns — rebuilt on a timer, readable during an outage, and stamped with when each kind was last actually
 * read. That is also the whole cost: the table can be wrong for one interval, which is why every row carries
 * `last_seen_at` and the page marks a kind stale rather than showing its old number as current.
 */
class InboxService {
  /**
   * The pages this desk links to, resolved against the router it links into. `requires` on a source says which
   * door owns the destination, and the same three words are what `core/Router.js` gates its routes with —
   * `pageGuard` admits any ops session, `boardPage` the review tier, `adminPage` the write tier.
   */
  static DOORS = { page: 'pageGuard', board: 'boardPage', admin: 'adminPage' };

  /**
   * Is this claim the reader's own? One spelling, because the page's tooltip and the repo's release guard have to
   * agree — a button that offers "Release" over somebody else's name is the refusal the queue then has to explain.
   * Mirrors `PendingItemRepo.unclaim` exactly: id when the claim has one, recorded name when it has none.
   * @param {object|null} row a `ops.pending_item` row @param {{staffId?:number|null, name?:string}} holder
   * @returns {boolean}
   */
  static holds(row, holder = {}) {
    if (!row || row.state !== 'claimed') return false;
    if (holder.staffId !== null && holder.staffId !== undefined) {
      return row.claimed_by !== null && Number(row.claimed_by) === Number(holder.staffId);
    }
    // No register row for this person: the claim can only carry a name, so the name is the key. `&& !!holder.name`
    // keeps an anonymous session (no id, no name) from matching a claim recorded as ''.
    return (row.claimed_by === null || row.claimed_by === undefined)
      && !!holder.name && String(row.claimed_name || '') === String(holder.name);
  }

  /** Pages per queue read for the HTTP source before the pass gives up and calls the kind unread. */
  static PAGES = 3;

  /** The account service caps `GET /api/internal/applications` at 200 (InternalController.php:382). */
  static PAGE_LIMIT = 200;

  /**
   * @param {object} deps
   * @param {PendingItemRepo} deps.repo
   * @param {import('../core/Db').Db} deps.db the ops pool, for the five SQL sources
   * @param {import('../core/IdentityClient').IdentityClient} deps.identity role applications, over HTTP
   * @param {import('../core/Config').Config} deps.config
   * @param {import('../core/Logger').Logger} deps.logger
   */
  constructor({ repo, db, identity, config, logger }) {
    this.repo = repo || new PendingItemRepo({ db });
    this.db = db;
    this.identity = identity;
    this.config = config || {};
    this.logger = logger || { info() {}, warn() {}, error() {} };
    this.running = false;
    /**
     * What the last pass did, per kind: `{ ok, rows, error, at }`. In memory on purpose. A table for it would
     * outlive the process that wrote it and then read as truth after a restart — "support was last read 4
     * minutes ago" is only a fact while the sweeper that made it is alive, and the page says as much by falling
     * back to the rows' own `last_seen_at` when this is empty.
     */
    this.lastPass = null;
  }

  /** The configured vocabularies, in one place so a page and a pass cannot drift on what "stale" costs. */
  get limits() {
    return {
      staleHours: this.config.inboxStaleHours || 48,
      giveUpAttempts: this.config.deskSyncMaxAttempts || 12,
      retentionDays: this.config.inboxRetentionDays || 90,
      intervalMs: this.config.inboxIntervalMs === undefined ? 60000 : this.config.inboxIntervalMs,
    };
  }

  /**
   * One pass over every source.
   *
   * The order is fixed: read, write what was seen, then settle what was not. Never the reverse — a pass that
   * settled first would show every row `void` for the length of a slow read, and a page refreshed in that window
   * would report an empty queue.
   *
   * A source that throws is recorded and skipped: no touch, no settle, its rows keep their state and their age.
   * This is the rule the whole reconciler turns on, and it is the one easiest to get wrong, because the cheap
   * implementation — `rows = await read().catch(() => [])` — voids an entire desk's queue the first time that desk
   * has a bad afternoon. `ops.desk_sync` refused the same mistake for the same reason: a push that was not
   * answered leaves the row `owed`, never `synced`.
   *
   * @param {{trigger?: string}} opts
   * @returns {Promise<object>} the summary the timer logs and the "recount now" button returns
   */
  async reconcile({ trigger = 'timer' } = {}) {
    if (this.running) return { skipped: 'already running', kinds: {} };
    this.running = true;
    const at = new Date();
    const kinds = {};
    const summary = { trigger, at, kinds, read: 0, written: 0, settled: 0, failed: 0 };
    try {
      for (const source of SOURCES) {
        let rows;
        try {
          rows = await this.#read(source);
        } catch (err) {
          kinds[source.kind] = { ok: false, rows: 0, error: err.message, at };
          summary.failed += 1;
          // Loud, because the failure this line exists for is the silent one: an unread desk is not an empty one.
          this.logger.error(`inbox source ${source.kind} unread: ${err.message} — its rows keep their state`);
          continue;
        }
        const offered = rows.map((row) => this.#shape(source, row));
        const written = await this.repo.touch(source.kind, offered);
        const seen = offered.map((row) => row.subject_id);
        const settled = await this.repo.settle(source.kind, seen);
        kinds[source.kind] = { ok: true, rows: offered.length, written, settled, at };
        summary.read += offered.length;
        summary.written += written;
        summary.settled += settled;
      }
      this.lastPass = { ...summary, at };
      if (summary.read || summary.settled || summary.failed) {
        this.logger.info(`inbox ${trigger} ${JSON.stringify({
          read: summary.read, written: summary.written, settled: summary.settled, failed: summary.failed,
        })}`);
      }
    } catch (err) {
      // The table is ops' own; if *this* throws, the desk is sick rather than empty.
      this.logger.error(`inbox reconcile threw: ${err.message}`);
      summary.error = err.message;
    } finally {
      this.running = false;
    }
    return summary;
  }

  /** @returns {Promise<Array<object>>} raw source rows; a throw means "unknown", never "nothing pending". */
  async #read(source) {
    if (source.http) return this.#readApplications();
    return this.db.all(source.sql);
  }

  /**
   * The desk applications, paged until the read is short.
   *
   * Paging is not politeness. `settle()` voids every row of a kind the source did not return, so a capped read
   * would void the applications that arrived after the cap — the queue would lose the newest work first. A read
   * that hits the page ceiling therefore throws, and the kind is recorded as unread: twenty fewer applications on
   * the page than exist is a failure a reviewer can survive, an inbox that quietly dropped them is not.
   */
  async #readApplications() {
    const rows = [];
    for (let page = 0; page < InboxService.PAGES; page += 1) {
      const out = await this.identity.applications({
        limit: InboxService.PAGE_LIMIT, offset: page * InboxService.PAGE_LIMIT,
      });
      const batch = (out && out.applications) || [];
      // Normalised here, into the same seven columns the SQL sources return, so `#shape` and the repository stay
      // ignorant of which desk an item came from. `toQueueRow()` (RoleApplication.php:226) is deliberately not
      // copied further: no answer, no contact detail and no masked ID belongs in a queue cache.
      rows.push(...batch.map((row) => {
        const words = row.kind === 'host' ? 'Host desk' : 'Service provider desk';
        return {
          subject_id: row.id,
          subject_label: label(`${words} · ${row.status === 'action_required'
            ? (row.requested_item ? `waiting on the applicant: ${row.requested_item}` : 'waiting on the applicant')
            : 'needs a decision'}`, words),
          actor_user_id: row.user_id,
          age_anchor: row.submitted_at || row.created_at,
          own_priority: 'normal',
          attempts: null,
          desk_path: `/admin/applications/${row.id}`,
        };
      }));
      if (batch.length < InboxService.PAGE_LIMIT) return rows;
    }
    throw new Error(`more than ${InboxService.PAGES * InboxService.PAGE_LIMIT} applications are queued — the read was capped`);
  }

  /** One source row → one inbox row, with the priority derived and the label trimmed. */
  #shape(source, row) {
    const anchor = row.age_anchor instanceof Date ? row.age_anchor : new Date(row.age_anchor);
    const ageHours = Number.isNaN(anchor.getTime()) ? 0 : (Date.now() - anchor.getTime()) / 3600000;
    // Every source — SQL or HTTP — supplies the same seven columns now, so nothing here branches on where a row
    // came from. `attempts` is null for five of the six kinds, and `derivePriority` ignores a null.
    return {
      subject_id: Number(row.subject_id ?? row.id),
      subject_label: label(row.subject_label, source.words),
      actor_user_id: row.actor_user_id ?? null,
      desk_path: String(row.desk_path ?? ''),
      age_anchor: anchor,
      priority: derivePriority(
        { own: row.own_priority, ageHours, attempts: row.attempts },
        this.limits,
      ),
    };
  }

  /**
   * The page's payload: rows, per-kind numbers, and what the reader in front of it can actually open.
   *
   * That last part is not decoration. Four of the six kinds link to a page an ordinary `staff` reviewer is
   * refused — the applications queue and the support desk re-check the administrator tier in their services, by
   * design, because those two hold every applicant's documents and every customer's mailbag. A queue that sends a
   * reader to a 403 teaches them to stop reading the queue, so the row says what it is: linkable, or listed for
   * awareness with the tier named.
   *
   * @param {object} query `kind`, `page`
   * @param {object} user the session card
   */
  async feed(query = {}, user = null) {
    const kind = String(query.kind || '').toLowerCase();
    const page = Math.max(1, Number(query.page) || 1);
    const perPage = 50;
    const [rows, counts, totals, holder] = await Promise.all([
      this.repo.list({ kind, limit: perPage, offset: (page - 1) * perPage }),
      this.repo.counts(),
      this.repo.totals(),
      // One indexed read for the register, and a session with no row still gets a holder key — its name. Without a
      // card at all (the JSON route called by a script with no user) there is nobody's claim to mark.
      user ? this.#holder(user) : Promise.resolve({ staffId: null, name: '' }),
    ]);
    const byKind = new Map(counts.map((row) => [row.kind, row]));
    const limits = this.limits;
    const staleAfterMs = Math.max(limits.intervalMs * 3, 180000);
    const can = {
      page: Grants.desk(user, this.config),
      board: Grants.board(user, this.config),
      admin: Grants.administrator(user, this.config),
    };
    return {
      kind,
      page,
      perPage,
      rows: rows.map((row) => {
        // `requires` lives on the source map, not in `ops.pending_item`: the queue caches what a desk is waiting
        // on, not which door owns the desk. Reading it from the row would work only as long as nobody removed the
        // column, and the plan's whole argument for one source file is that the map is the single spelling.
        const source = BY_KIND.get(row.kind) || {};
        return {
          ...row,
          age_hours: Math.round((Number(row.age_hours) || 0) * 10) / 10,
          requires: source.requires || 'page',
          words: source.words || row.kind,
          // The path the row links to, and whether this reader would get through that door.
          openable: !!can[source.requires || 'page'],
          // Whether the claim on this row is the reader's own — the same test the release guard runs, so the
          // button's promise and the server's answer cannot disagree.
          mine: InboxService.holds(row, holder),
        };
      }),
      kinds: SOURCES.map((source) => {
        const stat = byKind.get(source.kind) || {};
        const pass = this.lastPass && this.lastPass.kinds && this.lastPass.kinds[source.kind];
        const lastRead = (pass && pass.at) || stat.last_read || null;
        return {
          kind: source.kind,
          words: source.words,
          requires: source.requires,
          openable: !!can[source.requires],
          door: InboxService.DOORS[source.requires] || 'pageGuard',
          note: source.note,
          open: (stat.open || 0) + (stat.claimed || 0),
          claimed: stat.claimed || 0,
          raised: stat.raised || 0,
          settled: stat.settled || 0,
          oldest: stat.oldest || null,
          last_read: lastRead,
          // Unread rather than empty: the two have to look different on the page, and they have to look
          // different now rather than after somebody wonders why a ticket is missing.
          stale: !lastRead || (Date.now() - new Date(lastRead).getTime()) > staleAfterMs,
          failed: !!(pass && pass.ok === false),
          error: (pass && pass.error) || '',
        };
      }),
      totals: totals || { total: 0, pending: 0, voided: 0 },
      limits,
      lastPass: this.lastPass ? {
        at: this.lastPass.at, trigger: this.lastPass.trigger,
        failed: this.lastPass.failed, error: this.lastPass.error || '',
      } : null,
    };
  }

  /**
   * Claim an item for the signed-in person.
   *
   * The register may not have a row for them — Stage 1 shipped `ops.staff_account` and no console screen writes it,
   * so today every claim comes from an administrator who is not in it. That is why `claimed_name` is a column
   * rather than a join: the claim's whole job is to say who the queue thinks is on it, and it has to be able to
   * say that before the register exists.
   */
  async claim(id, user = {}) {
    const holder = await this.#holder(user);
    const row = await this.repo.claim(id, holder);
    if (row) return { ok: true, row };
    const current = await this.repo.get(id);
    if (!current) return { ok: false, code: 'not_found', message: 'No such inbox item.' };
    if (current.state !== 'open') {
      // Re-claiming what I already hold is not a failure. A reviewer who double-clicks, or who reloads and presses
      // Claim again to check the queue noticed them, should not be shown a red box for it.
      if (current.state === 'claimed' && InboxService.holds(current, holder)) {
        return { ok: true, row: current, note: 'already yours' };
      }
      return {
        ok: false, code: 'held', state: current.state,
        // Names who holds it, which is the one thing a refused claim has to say: "it failed" is not actionable,
        // "claimed by Nomsa since 09:14" is.
        message: current.state === 'claimed'
          ? `Claimed by ${current.claimed_name || 'another reviewer'}.`
          : `Already ${current.state}.`,
        row: current,
      };
    }
    return { ok: false, code: 'stale', message: 'The queue changed while you were clicking — reload.', row: current };
  }

  /** Release a claim. An administrator may release anybody's; a reviewer only their own. */
  async unclaim(id, user = {}) {
    const holder = await this.#holder(user);
    const anyHolder = Grants.administrator(user, this.config);
    const row = await this.repo.unclaim(id, { staffId: holder.staffId, name: holder.name, anyHolder });
    if (row) return { ok: true, row };
    const current = await this.repo.get(id);
    if (!current) return { ok: false, code: 'not_found', message: 'No such inbox item.' };
    if (current.state !== 'claimed') return { ok: true, row: current, note: 'not claimed' };
    return {
      ok: false, code: 'held',
      message: `Claimed by ${current.claimed_name || 'another reviewer'} — only an administrator can release it.`,
      row: current,
    };
  }

  /** A person's judgement that the queue should stop showing this. Writes `ops.pending_item` and nothing else. */
  async markVoid(id, reason, user = {}) {
    const text = String(reason || '').trim();
    // A void without a reason is a row nobody can explain later, which is the failure §3's retention argument is
    // built on — so the reason is required here rather than defaulted.
    if (!text) return { ok: false, code: 'reason_required', message: 'Say why the queue should drop this.' };
    if (!Grants.administrator(user, this.config)) {
      return { ok: false, code: 'forbidden', message: 'Only an administrator can take an item out of the queue.' };
    }
    const row = await this.repo.voidItem(id, text);
    if (row) return { ok: true, row };
    const current = await this.repo.get(id);
    if (!current) return { ok: false, code: 'not_found', message: 'No such inbox item.' };
    return { ok: false, code: 'settled', message: `Already ${current.state}.`, row: current };
  }

  /** The retention cut, asked for by a person on the page rather than run by a timer (§8.5). */
  async prune(user = {}, days) {
    if (!Grants.administrator(user, this.config)) {
      return { ok: false, code: 'forbidden', message: 'Only an administrator can clear settled items.' };
    }
    const limit = Number(days) || this.limits.retentionDays;
    const ahead = await this.repo.countSettled(limit);
    return { ok: true, removed: await this.repo.prune(limit), older_than_days: limit, counted: (ahead && ahead.n) || 0 };
  }

  /** The signed-in person's register row, when the register has one. */
  async #holder(user) {
    const userId = Number(user && user.id);
    const fallback = {
      staffId: null,
      name: label((user && (user.full_name || user.name || user.email)) || 'a reviewer', 'a reviewer'),
    };
    if (!Number.isInteger(userId) || userId <= 0) return fallback;
    try {
      const row = await this.db.one(
        `SELECT id, full_name FROM ops.staff_account WHERE user_id = $1 AND status <> 'ended'`,
        [userId],
      );
      if (!row) return fallback;
      return { staffId: row.id, name: label(row.full_name, fallback.name) };
    } catch (err) {
      // A claim is advisory. If the register cannot be read, the claim still records the name the session
      // carries, because refusing to note who is on a ticket is worse than noting it without an id.
      this.logger.warn(`inbox claim ran without the register: ${err.message}`);
      return fallback;
    }
  }
}

module.exports = { InboxService };
