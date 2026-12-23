'use strict';

const { StaffDesks } = require('../core/staffDesks');

/**
 * StaffInviteRepo — SQL over `ops.staff_invite` (`db/migrations/2026-12-20-staff-register.sql`,
 * docs/ops-stage-3-staff-register.md §4).
 *
 * One table, four statements that write it, and no statement in this file that touches any other. That is the
 * boundary the register needs: `acco_service` holds UPDATE on `account`-adjacent and neighbour schemas alike
 * (Stage 2 §2 measured it for `listings`, `support` and `staff`), so the database will not stop a console from
 * reaching past its own desk — only this file being the only holder of the write can, which is why the seat
 * half lives in `StaffAccountRepo.js` and not here.
 *
 * `Db.js` gives `all`, `one` and `exec` on the app role, with no search_path, so every relation is qualified,
 * as in `repositories/PendingItemRepo.js:13`.
 */
class StaffInviteRepo {
  static COLUMNS = 'id, work_email, full_name, title, department, role_bundle, permissions, token, invited_by, '
    + 'invited_name, expires_at, state, accepted_user_id, accepted_at, cancel_reason, created_at, updated_at';

  /**
   * The state the page and the gate agree on, spelled once.
   *
   * A row is stored `pending` until somebody acts on it, and the DDL has no timer (migration §4's sixth bullet:
   * an expired invite has to stay reconstructable, and a row that vanishes at its deadline cannot answer "who was
   * invited to what"). So "expired" is derived at read time from `expires_at`, everywhere or nowhere. Doing it in
   * the projection rather than in the service is what lets the register's badge, the accept route's refusal and
   * the verifier's count quote the same word.
   */
  static STATE_EXPR = `CASE WHEN state = 'pending' AND expires_at <= now() THEN 'expired' ELSE state END`;

  constructor({ db }) {
    this.db = db;
  }

  /** Project a read with the derived state beside the stored one. */
  static get projection() {
    return `${StaffInviteRepo.COLUMNS}, ${StaffInviteRepo.STATE_EXPR} AS live_state, `
      + `(state = 'pending' AND expires_at > now()) AS is_open`;
  }

  /**
   * Record an invitation. Every column the caller may fill is validated before it gets here, in
   * `services/StaffRegisterService.js` — this method exists so the INSERT is written once.
   *
   * The mailbox is stored as given and folded only by the index, which is the `users.email_normalized` decision
   * reversed for a reason: the register has to show the person what it was invited with, and an address that
   * arrives mixed-case from an HR sheet should stay readable. Uniqueness asks the fold.
   *
   * @returns {Promise<object|null>} the row, or null when the partial unique refused a second live invite
   * @throws when the DDL refuses (an unknown `role_bundle` or `state` word) — the service never sends one
   */
  async insert({
    workEmail, fullName, title = '', department = '', roleBundle = 'support',
    permissions = [], token, invitedBy = null, invitedName = '', days = 30,
  }) {
    const clean = StaffDesks.descope(permissions);
    try {
      return await this.db.one(
        `INSERT INTO ops.staff_invite
                  (work_email, full_name, title, department, role_bundle, permissions, token,
                   invited_by, invited_name, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6::text[], $7, $8, $9, now() + make_interval(days => $10::int))
         RETURNING ${StaffInviteRepo.projection}`,
        [
          String(workEmail).trim(), String(fullName).trim(), String(title).slice(0, 120),
          String(department).slice(0, 120), roleBundle, clean.tokens, token,
          invitedBy === null || invitedBy === undefined ? null : Number(invitedBy),
          String(invitedName).slice(0, 120), Math.max(1, Number(days) || 30),
        ],
      );
    } catch (err) {
      // 23505 is the one refusal the caller must turn into a sentence rather than a stack: this mailbox already
      // has a live invite. Every other code is a real fault and goes up.
      if (err && err.code === '23505') return null;
      throw err;
    }
  }

  /** The accept route's read, by credential. State is not filtered here: unknown, used and expired answer alike. */
  async byToken(token) {
    return this.db.one(`SELECT ${StaffInviteRepo.projection} FROM ops.staff_invite WHERE token = $1`, [String(token)]);
  }

  async get(id) {
    return this.db.one(`SELECT ${StaffInviteRepo.projection} FROM ops.staff_invite WHERE id = $1`, [Number(id)]);
  }

  /** Live invitations for one mailbox, whichever token they carry. */
  async liveByEmail(email) {
    return this.db.all(
      `SELECT ${StaffInviteRepo.projection} FROM ops.staff_invite
        WHERE lower(work_email) = lower($1) AND state = 'pending' AND expires_at > now()
        ORDER BY id DESC`,
      [String(email)],
    );
  }

  /**
   * The register page's pending list. `state` accepts a live word (`pending` here means "still open", which is
   * the derived reading rather than the stored one) or `all`; `expired` and `cancelled` are the two lists a
   * person checks when an invitation seems to have gone nowhere.
   */
  async list({ state = 'pending', limit = 50, offset = 0 } = {}) {
    const want = String(state || 'pending').toLowerCase();
    const params = [];
    let clause = '';
    if (want !== 'all') {
      params.push(want);
      clause = `WHERE live_state = $${params.length}`;
    }
    params.push(Math.min(Math.max(Number(limit) || 50, 1), 200), Math.max(0, Number(offset) || 0));
    return this.db.all(
      `SELECT * FROM (SELECT ${StaffInviteRepo.projection},
                             EXTRACT(EPOCH FROM (expires_at - now())) / 86400.0 AS days_left
                        FROM ops.staff_invite) q
        ${clause}
        ORDER BY CASE live_state WHEN 'pending' THEN 0 WHEN 'expired' THEN 1 ELSE 2 END, updated_at DESC, id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
  }

  /** The three numbers the page's header prints, in one pass. */
  async counts() {
    return this.db.one(`
      SELECT count(*) FILTER (WHERE live = 'pending')::int AS open,
             count(*) FILTER (WHERE live = 'expired')::int AS expired,
             count(*) FILTER (WHERE live = 'cancelled')::int AS cancelled,
             count(*) FILTER (WHERE live = 'accepted')::int AS accepted,
             count(*)::int AS total,
             count(*) FILTER (WHERE live = 'pending' AND expires_at < now() + interval '7 days')::int AS expiring,
             max(updated_at) AS last_write
        FROM (SELECT ${StaffInviteRepo.STATE_EXPR} AS live, expires_at, updated_at FROM ops.staff_invite) q`);
  }

  /**
   * Withdraw an invitation. Narrowing, so it needs no owner tier — and it is the only write here that a
   * non-owner seat may make (`services/StaffRegisterService.js` §7's rule: a seat may shrink, only the owner
   * tier may widen).
   *
   * The credential is rewritten rather than cleared, and that is a difference the DDL forces: `token` is NOT NULL
   * with a UNIQUE key, so the estate's habit of nulling a consumed token (`OrgRepo.activate`, which is what makes
   * a member link single-use) would let the first cancelled invite take the slot and refuse the second. Rewriting
   * it to `cancelled-<id>` keeps the unique promise, leaves the row readable as history, and puts the value
   * outside the accept route's `:token([0-9a-fA-F]{48})` shape, so a spent link in a browser history cannot even
   * be requested. Same construction on accept below.
   * @returns {Promise<object|null>} null when the row already settled, which the caller reports as "already gone"
   */
  async cancel(id, reason) {
    return this.db.one(
      `UPDATE ops.staff_invite
          SET state = 'cancelled', cancel_reason = left($2, 300), token = 'cancelled-' || id, updated_at = now()
        WHERE id = $1 AND state = 'pending'
        RETURNING ${StaffInviteRepo.projection}`,
      [Number(id), String(reason || '')],
    );
  }

  /**
   * Turn the credential in, and hand the row to the account that used it.
   *
   * The guard is in the WHERE clause rather than in a read-then-write for the same reason `PendingItemRepo.claim`
   * puts its guard there: two accounts can hold the same link (it is shown in the page and mailed), and only one
   * of them may become a seat. `accepted_user_id` is written by the caller from the *validated session*, never
   * from the form.
   *
   * `token = 'accepted-' || id` is the estate's consumption habit (`OrgRepo.activate` nulls a member token) with
   * the one thing this DDL forces changed: the column is NOT NULL and UNIQUE, so nulling could happen exactly
   * once across the whole table. Rewriting it keeps the single-use guarantee, keeps every settled row addressable
   * by its own id, and moves the value outside the accept route's 48-hex shape. Clearing it is what makes a spent
   * link inert rather than merely stale: the lookup finds nothing and the route answers its one generic 404.
   */
  async markAccepted(id, userId) {
    return this.db.one(
      `UPDATE ops.staff_invite
          SET state = 'accepted', accepted_user_id = $2, accepted_at = now(),
              token = 'accepted-' || id, updated_at = now()
        WHERE id = $1 AND state = 'pending' AND expires_at > now()
        RETURNING ${StaffInviteRepo.projection}`,
      [Number(id), Number(userId)],
    );
  }

  /**
   * Record the transition the reader already saw. Called when somebody acts on a row the deadline passed, so
   * `expired` is written at the moment it becomes a fact on screen rather than by a third sweep on a host that
   * already runs two (migration §4's sixth bullet).
   */
  async markExpired(id) {
    return this.db.one(
      `UPDATE ops.staff_invite SET state = 'expired', updated_at = now()
        WHERE id = $1 AND state = 'pending' AND expires_at <= now()
        RETURNING ${StaffInviteRepo.projection}`,
      [Number(id)],
    );
  }

  /**
   * Every row whose stored state still says `pending` past its deadline, newest deadline first.
   *
   * Bounded and read-only: this is what `tools/verify-staff-register.mjs` counts, and what the register page
   * offers to settle in one click. The 500 ceiling is not a page size — a table that has more than 500 rows
   * waiting on a deadline nobody settled is a hiring plan that stopped being read, and the verifier says so.
   */
  async stale({ limit = 500 } = {}) {
    return this.db.all(
      `SELECT id, work_email, expires_at FROM ops.staff_invite
        WHERE state = 'pending' AND expires_at <= now()
        ORDER BY expires_at DESC
        LIMIT $1`,
      [Math.min(Math.max(Number(limit) || 500, 1), 500)],
    );
  }
}

module.exports = { StaffInviteRepo };
