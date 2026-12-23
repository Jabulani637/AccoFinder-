'use strict';

/**
 * PendingItemRepo — SQL over `ops.pending_item`, the approvals inbox (`db/migrations/2026-12-20-approvals-inbox.sql`,
 * docs/ops-stage-2-approvals-inbox.md §3).
 *
 * This is the only table the inbox writes, and that is the point: the brief's rule is that the console may
 * *aggregate* pending state but must not *decide* it, and `acco_service` holds UPDATE on `listings.listing`,
 * `support.ticket` and `staff.review_log` already (measured with `.scratch/baseproof/privileges.mjs`), so the
 * database cannot enforce the boundary. It is enforced here, by this being the only file in the desk that holds
 * an INSERT, UPDATE or DELETE at all, and by every statement in it naming one table.
 *
 * `Db.js` gives `all`, `one` and `exec` on the app role — no search_path, so every relation is qualified, as in
 * each of these repositories (repositories/DeskSyncRepo.js:11 states the convention).
 */
class PendingItemRepo {
  /** The read projection, in column order. Named once because four methods return the same shape. */
  static COLUMNS = 'id, kind, subject_id, subject_label, actor_user_id, desk_path, age_anchor, priority, '
    + 'state, claimed_by, claimed_name, claimed_at, resolved_at, void_reason, first_seen_at, last_seen_at, updated_at';

  /** What the page counts as "owed": an item somebody has claimed is still owed until it is settled. */
  static PENDING_STATES = ['open', 'claimed'];

  /** The terminal states, and the only two a prune may remove. */
  static SETTLED_STATES = ['done', 'void'];

  /** The reason an unclaimed item leaves the queue on its own — written down so the page can quote it. */
  static VOID_UNREPORTED = 'the desk no longer reports it pending';

  constructor({ db }) {
    this.db = db;
  }

  /**
   * Record that a source reported these items on this pass, and reopen any that had settled.
   *
   * One statement per kind, built from parallel arrays rather than one round trip per row: a queue read on a
   * Tuesday morning after a weekend of applications is a few hundred rows, and a reconciler that issues an INSERT
   * for each is a reconciler that gets switched off for being slow. `UNIQUE (kind, subject_id)` is what makes this
   * an UPSERT instead of a diff — the same construction `desk_sync` gets from keying on `application_id`.
   *
   * Two rules the page depends on, both inside the ON CONFLICT arm:
   *   * a claimed item keeps its claim. A pass that silently dropped somebody's claim would make the queue
   *     untrustworthy in the one way that matters — "who is on this" has to survive a reload.
   *   * an item whose desk reports it again after it settled comes back to `open`. The row is reused (that is what
   *     the unique key is for), so the earlier resolution is overwritten: the queue is not the audit log, and
   *     `staff.review_log` / `staff.user_admin_log` are where a decision is kept.
   *
   * @param {string} kind
   * @param {Array<object>} rows source projection rows: subject_id, subject_label, actor_user_id, age_anchor,
   *                            priority, desk_path
   * @returns {Promise<number>} rows offered to the statement (0 means nothing to write, and no query is made)
   */
  async touch(kind, rows = []) {
    if (!rows.length) return 0;
    // No source can return the same subject twice today — all six key on a primary key (`listing.id`,
    // `provider_profile.user_id`, `mandate.id`, `ticket.id`, `desk_sync.application_id`, `role_application.id`) —
    // but a future source that joins across a one-to-many would make this statement throw
    // "ON CONFLICT DO UPDATE command cannot affect row a second time" and lose the whole kind for the pass. One
    // array pass is cheaper than that failure, and last-write-wins keeps whatever the desk reported most recently.
    const unique = new Map();
    for (const row of rows) unique.set(Number(row.subject_id), row);
    const out = Array.from(unique.keys());
    const byId = new Map(rows.map((r) => [Number(r.subject_id), r]));
    const picked = out.map((id) => byId.get(id));
    const ids = picked.map((r) => Number(r.subject_id));
    const labels = picked.map((r) => String(r.subject_label ?? ''));
    const actors = picked.map((r) => (r.actor_user_id === null || r.actor_user_id === undefined ? null : Number(r.actor_user_id)));
    const paths = picked.map((r) => String(r.desk_path ?? ''));
    const ages = picked.map((r) => r.age_anchor);
    const priorities = picked.map((r) => String(r.priority ?? 'normal'));
    const written = await this.db.exec(
      `INSERT INTO ops.pending_item
                (kind, subject_id, subject_label, actor_user_id, desk_path, age_anchor, priority,
                 first_seen_at, last_seen_at, updated_at)
        SELECT $1::text, s.subject_id, s.subject_label, s.actor_user_id, s.desk_path, s.age_anchor, s.priority,
               now(), now(), now()
          FROM unnest($2::bigint[], $3::text[], $4::bigint[], $5::text[], $6::timestamptz[], $7::text[])
                 AS s(subject_id, subject_label, actor_user_id, desk_path, age_anchor, priority)
        ON CONFLICT (kind, subject_id) DO UPDATE
           SET subject_label = EXCLUDED.subject_label,
               actor_user_id = EXCLUDED.actor_user_id,
               desk_path     = EXCLUDED.desk_path,
               age_anchor    = EXCLUDED.age_anchor,
               priority      = EXCLUDED.priority,
               state = CASE WHEN pending_item.state IN ('done','void') THEN 'open' ELSE pending_item.state END,
               resolved_at = CASE WHEN pending_item.state IN ('done','void') THEN NULL ELSE pending_item.resolved_at END,
               void_reason = CASE WHEN pending_item.state IN ('done','void') THEN '' ELSE pending_item.void_reason END,
               claimed_at  = CASE WHEN pending_item.state = 'claimed' THEN pending_item.claimed_at ELSE NULL END,
               claimed_by  = CASE WHEN pending_item.state = 'claimed' THEN pending_item.claimed_by ELSE NULL END,
               claimed_name= CASE WHEN pending_item.state = 'claimed' THEN pending_item.claimed_name ELSE '' END,
               last_seen_at = now(),
               updated_at   = now()`,
      [kind, ids, labels, actors, paths, ages, priorities],
    );
    // Db.exec answers with rowCount, the number of rows the UPSERT touched — insert or refresh alike, since a
    // DO UPDATE arm counts as a written row.
    return Number(written) || 0;
  }

  /**
   * Settle the rows this desk no longer reports.
   *
   * Called only for a kind whose read *succeeded*. That single condition is the rule the whole reconciler turns
   * on: if `support` is unreachable and a failed read is treated as an empty set, every open ticket flips to
   * `done` and the queue lies precisely while the platform is already in trouble. `ops.desk_sync` learned this the
   * same way — a refused push leaves the row `owed`, never `synced`.
   *
   * A claimed item leaves as `done` (somebody was on it, and the desk has moved on); an unclaimed one leaves as
   * `void` with the reason, because nothing resolved it — the world did. `void` otherwise belongs to a person
   * marking an item not actionable from the page, and `void_reason` cannot tell the two apart, which is why the
   * automatic wording is a sentence rather than a code.
   *
   * @param {string} kind @param {Array<number>} seenIds @returns {Promise<number>} rows settled
   */
  async settle(kind, seenIds = []) {
    const moved = await this.db.exec(
      `UPDATE ops.pending_item
          SET state = CASE WHEN state = 'claimed' THEN 'done' ELSE 'void' END,
              void_reason = CASE WHEN state = 'claimed' THEN '' ELSE $2::text END,
              resolved_at = now(),
              updated_at = now()
        WHERE kind = $1
          AND state IN ('open','claimed')
          AND NOT (subject_id = ANY ($3::bigint[]))`,
      [kind, PendingItemRepo.VOID_UNREPORTED, seenIds.map((id) => Number(id))],
    );
    return Number(moved) || 0;
  }

  /** The queue page's read: unsettled rows oldest first, optionally narrowed to one kind. */
  async list({ kind = '', limit = 50, offset = 0 } = {}) {
    return this.db.all(
      `SELECT ${PendingItemRepo.COLUMNS},
              -- Hours, as a number: an interval comes back from the driver as {days, hours, minutes, seconds},
              -- which every view would have to flatten anyway. The page formats it; nothing here spells "3 weeks".
              EXTRACT(EPOCH FROM (now() - age_anchor)) / 3600.0 AS age_hours
         FROM ops.pending_item
        WHERE state IN ('open','claimed')
          AND ($1::text = '' OR kind = $1)
        ORDER BY age_anchor ASC, id ASC
        LIMIT $2 OFFSET $3`,
      [kind || '', Math.min(Math.max(Number(limit) || 50, 1), 200), Math.max(0, Number(offset) || 0)],
    );
  }

  /** One row, for a claim's refusal message. */
  async get(id) {
    return this.db.one(`SELECT ${PendingItemRepo.COLUMNS} FROM ops.pending_item WHERE id = $1`, [Number(id)]);
  }

  /**
   * The header's numbers, per kind, over the whole table: what is owed, what is claimed, what is urgent, the
   * oldest item, and when each kind was last read — which is how the page can mark a kind stale instead of
   * showing an empty queue as "nothing owed".
   */
  async counts() {
    return this.db.all(`
      SELECT kind,
             count(*) FILTER (WHERE state = 'open')::int                      AS open,
             count(*) FILTER (WHERE state = 'claimed')::int                   AS claimed,
             count(*) FILTER (WHERE state IN ('open','claimed')
                                AND priority IN ('high','urgent'))::int       AS raised,
             count(*) FILTER (WHERE state IN ('done','void'))::int            AS settled,
             min(age_anchor) FILTER (WHERE state IN ('open','claimed'))       AS oldest,
             max(last_seen_at)                                                AS last_read,
             max(updated_at)                                                  AS last_write
        FROM ops.pending_item
       GROUP BY kind`);
  }

  /**
   * Take a claim. One statement, with the guard in its WHERE clause rather than in a read-then-write, so two
   * reviewers clicking at the same moment cannot both believe they hold it — the same construction
   * `RecoveryCodeRepository.consume()` uses for a code that must be spent once.
   *
   * @returns {Promise<object|null>} the row, or null when somebody else already holds it
   */
  async claim(id, { staffId = null, name = '' }) {
    return this.db.one(
      `UPDATE ops.pending_item
          SET state = 'claimed', claimed_by = $2, claimed_name = left($3, 120), claimed_at = now(),
              updated_at = now()
        WHERE id = $1
          AND state = 'open'
        RETURNING ${PendingItemRepo.COLUMNS}`,
      [Number(id), staffId, name],
    );
  }

  /**
   * Release a claim. `anyHolder` is the administrator override: an administrator may clear a claim that names
   * somebody else, because a person who leaves mid-shift must not strand the queue, and the register has no
   * delete path that would otherwise do it. A plain reviewer gets their own claim alone.
   *
   * "Their own" needs two arms, and the second one is the shipped reality rather than an edge case. `claimed_by`
   * holds an `ops.staff_account.id`, and no console screen writes that register yet (InboxService.claim's note),
   * so a claim from the platform's own administrator lands with `claimed_by IS NULL` and only a name. Matching on
   * the id alone there would ask Postgres whether `NULL = NULL`, get NULL back, and refuse the holder their own
   * release — every claim in the queue would be releasable only by an administrator. So: when this reader *is* in
   * the register, match the id; when they are not, match the name the claim recorded. The loose arm is bounded by
   * `claimed_by IS NULL`, so it can only ever fire for a claim that has no stronger key, and a claim locks nothing
   * — the worst two same-named reviewers can do to each other is lose a sticky note.
   */
  async unclaim(id, { staffId = null, name = '', anyHolder = false }) {
    return this.db.one(
      `UPDATE ops.pending_item
          SET state = 'open', claimed_by = NULL, claimed_name = '', claimed_at = NULL, updated_at = now()
        WHERE id = $1
          AND state = 'claimed'
          AND ($4::boolean
               OR ($2::bigint IS NOT NULL AND claimed_by = $2)
               OR ($2::bigint IS NULL AND coalesce(claimed_name, '') = $3))
        RETURNING ${PendingItemRepo.COLUMNS}`,
      [Number(id), staffId === null ? null : Number(staffId), String(name || ''), !!anyHolder],
    );
  }

  /**
   * Release everything a person held, when their register seat ends (brief §3.2: "reassign their … claimed
   * inbox items"; docs/ops-stage-3-staff-register.md §7).
   *
   * Released rather than reassigned, and that is the honest reading of the sentence. The brief's verb needs a
   * target, and this desk has no basis for choosing one: a claim says who was on an item, not who should be, and
   * picking a successor would be the queue deciding who works a desk it knows nothing about. An item the moment it
   * is released is back in the open list with its age intact, which is what "reassigned" would have to become
   * anyway once somebody chooses.
   *
   * The same two arms `unclaim` needs, for the same shipped reason: a claim taken before the register had a
   * writer carries `claimed_by IS NULL` and only a name, so an id-only match would leave every one of those
   * claims held by a person who no longer works here. The name arm is bounded by `claimed_by IS NULL`, so it
   * cannot reach into a claim that has a stronger key.
   * @returns {Promise<number>} claims released — the number the redirect notice names
   */
  async releaseClaimsHeldBy({ staffId = null, name = '' }) {
    const holder = staffId === null || staffId === undefined ? null : Number(staffId);
    const moved = await this.db.exec(
      `UPDATE ops.pending_item
          SET state = 'open', claimed_by = NULL, claimed_name = '', claimed_at = NULL, updated_at = now()
        WHERE state = 'claimed'
          AND (($1::bigint IS NOT NULL AND claimed_by = $1)
               OR (claimed_by IS NULL AND coalesce(claimed_name, '') = $2))`,
      [holder, String(name || '')],
    );
    return Number(moved) || 0;
  }

  /** A person's judgement that the queue should not be showing this. Writes only this table. */
  async voidItem(id, reason) {
    return this.db.one(
      `UPDATE ops.pending_item
          SET state = 'void', void_reason = left($2, 300), resolved_at = now(), updated_at = now()
        WHERE id = $1
          AND state IN ('open','claimed')
        RETURNING ${PendingItemRepo.COLUMNS}`,
      [Number(id), reason],
    );
  }

  /** How many terminal rows a prune would remove, so the button can say what it will do before it does it. */
  async countSettled(days) {
    return this.db.one(
      `SELECT count(*)::int AS n FROM ops.pending_item
        WHERE state IN ('done','void') AND resolved_at IS NOT NULL
          AND resolved_at <= now() - make_interval(days => $1::int)`,
      [Math.max(1, Number(days) || 90)],
    );
  }

  /**
   * The retention cut, and deliberately not a timer: docs/ops-stage-2-approvals-inbox.md §8.5 recommends 90 days
   * with a manual button, because automatically deleting audit-adjacent rows on a schedule nobody watches is the
   * kind of behaviour that turns a queue into something a reviewer has to trust blindly.
   */
  async prune(days) {
    const removed = await this.db.exec(
      `DELETE FROM ops.pending_item
        WHERE state IN ('done','void') AND resolved_at IS NOT NULL
          AND resolved_at <= now() - make_interval(days => $1::int)`,
      [Math.max(1, Number(days) || 90)],
    );
    return Number(removed) || 0;
  }

  /** The table's totals, for the health line and for a test that asserts a rebuild really rebuilt. */
  async totals() {
    return this.db.one(`
      SELECT count(*)::int AS total,
             count(*) FILTER (WHERE state IN ('open','claimed'))::int AS pending,
             count(*) FILTER (WHERE state = 'void')::int AS voided,
             min(first_seen_at) AS first_run, max(last_seen_at) AS last_run
        FROM ops.pending_item`);
  }
}

module.exports = { PendingItemRepo };
