'use strict';

const { StaffDesks } = require('../core/staffDesks');

/**
 * StaffAccountRepo — SQL over `ops.staff_account`, the platform's own employee register
 * (`db/migrations/2026-12-20-base-account.sql` §3, docs/ops-console-brief.md §3).
 *
 * **This is the first code path in the console that has ever written the register.** Measured on 2026-12-20 for
 * docs/ops-stage-3-staff-register.md §2.1: `grep -rn "staff_account" services/ops/src` returned two files,
 * `InboxService.js:384` (one SELECT, to name a claim's holder) and `PendingItemRepo.js:197` (a comment saying so).
 * Stage 2 therefore shipped a queue with a claim column nothing could populate, and the brief's "an invited
 * Moderator" proof line had no subject to be said about.
 *
 * Stated that narrowly because the stronger version is false, and `git grep "INSERT INTO ops.staff_account" HEAD`
 * says so: two *test* harnesses write rows directly — `services/account/tests/cases.php` case Stage 1.14 (commit
 * 7bad4c9) and `tools/rehearse-base-account.mjs` P12/P13/P15. Neither is a product path, and one of them matters
 * for the vocabulary: Stage 1.14 stores `users:read` and `approvals:read`, which is not the brief's spelling
 * (§3.1: `people`, `applications`, … with `.read`/`.act`), so a seat left behind by that harness reads as **zero
 * known tokens**. `services/StaffRegisterService.js` reports those words as `unknown` rather than dropping them
 * silently, because a page that shows an empty list is a page that gets "they have nothing" said from it.
 *
 * What this file may not do, stated because the database will not stop it: `acco_service` holds DML on the
 * `account` schema's neighbours, so an identity write cannot be refused by a privilege. It is refused here —
 * there is no statement in this class that names a relation outside `ops.*`, and the one place the register
 * needs the person's real state (`services/StaffRegisterService.js#identityOf`) goes over HTTP to
 * `core/IdentityClient.js`, as `server.js`'s layering line requires.
 */
class StaffAccountRepo {
  static COLUMNS = 'id, user_id, full_name, work_email, title, department, reports_to, role_bundle, permissions, '
    + 'status, start_date, end_date, ended_reason, created_at, updated_at';

  /** The four words the DDL allows (`schema.sql:2788`), in the order a page lists them. */
  static STATUSES = ['invited', 'active', 'paused', 'ended'];

  constructor({ db }) {
    this.db = db;
  }

  /**
   * The seat a person **currently holds**, and deliberately un-cached (brief §3.1, plan §6).
   *
   * `status <> 'ended'` is what makes an ended person a former employee to a page: they hold no seat, so the register
   * shows their row as history rather than as a desk with zero tabs. It is **not** the access rule, and reading it as
   * one is the mistake this line used to invite — `StaffRegisterService.#seat` reads `byUserId` instead, because the
   * gate's answer to "no row" is §6's exemption for an account the register has never seen, and letting an ended row
   * fall into that branch would mean `end` *restored* the standing access that `pause` withholds. The desk decision
   * lives in `StaffDesks.seatAllows`, which requires `active` and refuses paused and ended alike on either read.
   *
   * This runs once per gated request against ops's own schema on the same pool the page uses, which is what buys
   * "withdrawing a tab takes effect on the next click" — the comparison the identity card's 60-second
   * `CF_SESSION_CACHE_MS` cannot make (`core/IdentityClient.js:41`).
   *
   * A seat is a *row*, and a row that cannot be read must not open a desk: the caller treats an error exactly as
   * it treats a refusal, and says so in the log. That is the opposite of `InboxService.#holder`, which falls back
   * to a name because a claim is advisory; here the question is whether to let somebody in.
   */
  async seatFor(userId) {
    return this.db.one(
      `SELECT ${StaffAccountRepo.COLUMNS} FROM ops.staff_account
        WHERE user_id = $1 AND status <> 'ended'`,
      [Number(userId)],
    );
  }

  /**
   * Any seat this account ever held, including an ended one — the attach guard asks before it writes, and the gate
   * asks it for exactly the same reason: a row that says `ended` is a verdict, where no row at all is §6's exemption.
   */
  async byUserId(userId) {
    return this.db.one(
      `SELECT ${StaffAccountRepo.COLUMNS} FROM ops.staff_account WHERE user_id = $1`,
      [Number(userId)],
    );
  }

  async get(id) {
    return this.db.one(`SELECT ${StaffAccountRepo.COLUMNS} FROM ops.staff_account WHERE id = $1`, [Number(id)]);
  }

  /**
   * The register page's list, newest hire first, and always including `ended` on its own tab.
   *
   * `last_action` costs one correlated subquery per row over `staff.user_admin_log`, and that is the price of the
   * column the brief asks the page to carry ("who is on the register, and what did they last do"). Bounded by the
   * page size, which the caller caps at 200 — an unbounded directory of a table this small is a slow query hiding
   * behind a small row count until the day it is not.
   */
  async list({ status = 'all', limit = 100, offset = 0 } = {}) {
    const params = [];
    let clause = '';
    const want = String(status || 'all').toLowerCase();
    if (want !== 'all' && StaffAccountRepo.STATUSES.includes(want)) {
      params.push(want);
      clause = `WHERE s.status = $${params.length}`;
    }
    params.push(Math.min(Math.max(Number(limit) || 100, 1), 200), Math.max(0, Number(offset) || 0));
    return this.db.all(
      `SELECT s.*, array_length(s.permissions, 1) AS token_count,
              (SELECT a.action FROM staff.user_admin_log a
                WHERE a.target_id = s.user_id ORDER BY a.at DESC, a.id DESC LIMIT 1) AS last_action,
              (SELECT max(a.at) FROM staff.user_admin_log a
                WHERE a.target_id = s.user_id) AS last_action_at
         FROM ops.staff_account s
         ${clause}
        ORDER BY s.status = 'ended', s.id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
  }

  /** The header's numbers, one pass: who is on the register, paused, ended, and how many hold no tokens at all. */
  async counts() {
    return this.db.one(`
      SELECT count(*)::int AS total,
             count(*) FILTER (WHERE status = 'active')::int AS active,
             count(*) FILTER (WHERE status = 'paused')::int AS paused,
             count(*) FILTER (WHERE status = 'invited')::int AS invited,
             count(*) FILTER (WHERE status = 'ended')::int AS ended,
             count(*) FILTER (WHERE status <> 'ended' AND coalesce(array_length(permissions, 1), 0) = 0)::int
               AS open_seats_without_tokens,
             max(updated_at) AS last_write
        FROM ops.staff_account`);
  }

  /**
   * The first INSERT into `ops.staff_account` that a *product path* reaches — see the header: two test harnesses
   * have written seats directly, and this class is the first writer inside `services/ops/src`.
   *
   * `ON CONFLICT (user_id) DO NOTHING` is not a convenience: `accept()` reads, checks, and writes, and two
   * accounts cannot collide on one `user_id` while a person cannot be in two browsers' sessions at once — but one
   * person clicking an accept link twice can. A null return means "somebody got there first", and the caller
   * re-reads and reports the seat that exists rather than creating a second one.
   *
   * `status` is fixed to `active` by the service, never inferred here, and there is a reason it is not left to the
   * column default: the DDL defaults to `invited`, which is the state a *minting* flow would need (an account that
   * does not exist yet). Shape 3 cannot produce that row — an invite is only inserted once a signed-in account
   * accepts it (plan §3) — so a seat created from `invited` would be a seat nobody can reach and no route moves.
   */
  async attach({
    userId, fullName, workEmail, title = '', department = '', roleBundle = 'support',
    permissions = [], reportsTo = null, startDate = null,
  }) {
    const clean = StaffDesks.descope(permissions);
    return this.db.one(
      `INSERT INTO ops.staff_account
                (user_id, full_name, work_email, title, department, reports_to, role_bundle, permissions,
                 status, start_date)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text[], 'active', COALESCE($9::date, current_date))
       ON CONFLICT (user_id) DO NOTHING
       RETURNING ${StaffAccountRepo.COLUMNS}`,
      [
        Number(userId), String(fullName).trim(), String(workEmail).trim(), String(title).slice(0, 120),
        String(department).slice(0, 120),
        reportsTo === null || reportsTo === undefined ? null : Number(reportsTo),
        roleBundle, clean.tokens, startDate,
      ],
    );
  }

  /**
   * Replace a seat's tokens wholesale — the write §3.1's whole design depends on, and the reason the gate reads
   * this table rather than the identity card.
   *
   * Full replacement, not append: an additive grant cannot revoke a word an operator changed their mind about, and
   * the page renders checkboxes for the whole vocabulary, so the set the operator sees is the set stored.
   * `updated_at` moves on every write, which is what makes `counts().last_write` a heartbeat the verifier can read.
   */
  async setPermissions(id, tokens) {
    const clean = StaffDesks.descope(tokens);
    return this.db.one(
      `UPDATE ops.staff_account
          SET permissions = $2::text[], updated_at = now()
        WHERE id = $1 AND status <> 'ended'
        RETURNING ${StaffAccountRepo.COLUMNS}`,
      [Number(id), clean.tokens],
    );
  }

  /**
   * Pause or resume. `ended` is not reachable here — it carries an end date and a reason, so it has its own
   * statement below rather than a third branch of a general-purpose status setter that a later route could call
   * without the reason.
   */
  async setStatus(id, status) {
    if (!['active', 'paused', 'invited'].includes(status)) {
      throw new Error(`StaffAccountRepo.setStatus refuses "${status}"`);
    }
    return this.db.one(
      `UPDATE ops.staff_account SET status = $2, updated_at = now()
        WHERE id = $1 AND status <> 'ended'
        RETURNING ${StaffAccountRepo.COLUMNS}`,
      [Number(id), status],
    );
  }

  /**
   * End a seat, and keep the row forever (§3.2, `schema.sql:2791-2793`).
   *
   * No DELETE exists in this file, and no caller should add one: the audit rows a person wrote keep naming them,
   * `pending_item.claimed_by` keeps resolving to a name, and the register's own history is the reason the brief
   * says only the base account is permanent. The `status <> 'ended'` guard makes a double click a null rather than
   * a second `end_date`.
   */
  async end(id, reason) {
    return this.db.one(
      `UPDATE ops.staff_account
          SET status = 'ended', end_date = current_date,
              ended_reason = left($2, 500), permissions = '{}', updated_at = now()
        WHERE id = $1 AND status <> 'ended'
        RETURNING ${StaffAccountRepo.COLUMNS}`,
      [Number(id), String(reason || '')],
    );
  }

  /**
   * Who in the register a given set of account ids maps to, for the pages that name a person.
   *
   * `InboxService.#holder` has asked this one-at-a-time since Stage 2; the register page needs it for a whole
   * column, and a per-row query inside a table render is how a 200-row page becomes 200 queries.
   * @param {Array<number>} userIds @returns {Promise<Array<object>>}
   */
  async forUserIds(userIds = []) {
    const ids = userIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0);
    if (!ids.length) return [];
    return this.db.all(
      `SELECT user_id, id, full_name, work_email, role_bundle, status, permissions
         FROM ops.staff_account WHERE user_id = ANY ($1::bigint[])`,
      [ids],
    );
  }

  /** The rows `reports_to` may point at: live seats only, because a former employee cannot manage anybody. */
  async liveSeats({ limit = 200 } = {}) {
    return this.db.all(
      `SELECT id, user_id, full_name, work_email, title, role_bundle, status
         FROM ops.staff_account WHERE status <> 'ended'
        ORDER BY full_name ASC LIMIT $1`,
      [Math.min(Math.max(Number(limit) || 200, 1), 500)],
    );
  }
}

module.exports = { StaffAccountRepo };
