'use strict';

/**
 * DeskSyncRepo — SQL over `ops.desk_sync`, the outbox that carries a reviewer's desk decision to the peer service
 * that has to act on it (roles brief §6, `db/migrations/2026-12-16-desk-sync.sql`).
 *
 * One row per application, holding only what the *last* decision owed. Nothing in this class decides anything: it
 * writes the state it is handed and reads the rows that are due. The vocabulary lives in DeskSyncService, because
 * "what does an approval owe?" is a rule, and rules do not belong next to their own placeholders.
 *
 * Every table is schema-qualified, as in each of these repositories — the app role has no search_path trick, and
 * `maintenance.*`/`listings.*` reads elsewhere here prove the convention (SupportRepo.js:64, AgencyRepo.js:161).
 */
class DeskSyncRepo {
  /** The read projection, in column order. Named once because five methods return the same shape. */
  static COLUMNS = 'application_id, user_id, kind, desk, target_state, status, attempts, '
    + 'last_error, requested_by, created_at, updated_at, synced_at';

  /** The two statuses the drain may act on; the rest are terminal. */
  static OPEN_STATUSES = ['pending_decision', 'owed'];

  /** How long a row the last touch wrote is left to the request that wrote it. See `due()`. */
  static SETTLE_SECONDS = 10;

  constructor({ db }) {
    this.db = db;
  }

  /**
   * Write the intent BEFORE the decision is sent, which is the whole reason the table exists: an approval that
   * account committed and ops never recorded is unrecoverable, while an approval recorded as `pending_decision` is
   * merely late — the drain reconciles it from the peer instead of pushing a provisional target.
   *
   * Re-deciding an application reuses the row and spends a fresh retry budget (`attempts = 0`), because the new
   * decision supersedes whatever the old one was waiting for.
   *
   * @returns {Promise<object|null>} the row
   */
  async declare({ applicationId, userId, kind, desk, targetState, requestedBy = null }) {
    return this.db.one(
      `INSERT INTO ops.desk_sync
               (application_id, user_id, kind, desk, target_state, status, attempts, last_error, requested_by)
         VALUES ($1, $2, $3, $4, $5, 'pending_decision', 0, '', $6)
         ON CONFLICT (application_id) DO UPDATE
            SET user_id      = EXCLUDED.user_id,
                kind         = EXCLUDED.kind,
                desk         = EXCLUDED.desk,
                target_state = EXCLUDED.target_state,
                status       = 'pending_decision',
                attempts     = 0,
                last_error   = '',
                requested_by = EXCLUDED.requested_by,
                synced_at    = NULL,
                updated_at   = now()
         RETURNING ${DeskSyncRepo.COLUMNS}`,
      [applicationId, userId, kind, desk, targetState, requestedBy],
    );
  }

  /** Every state change after the intent is written goes through here: one UPDATE, `updated_at` always moved. */
  async setState(applicationId, {
    status, targetState = null, lastError = null, bumpAttempts = false, clearError = false,
  }) {
    return this.db.one(
      `UPDATE ops.desk_sync
          SET status       = $2,
              target_state = COALESCE($3, target_state),
              last_error   = CASE WHEN $4::text IS NULL THEN CASE WHEN $6 THEN '' ELSE last_error END
                                 ELSE left($4, 400) END,
              attempts     = attempts + CASE WHEN $5 THEN 1 ELSE 0 END,
              synced_at    = CASE WHEN $2 = 'synced' THEN now() ELSE synced_at END,
              updated_at   = now()
        WHERE application_id = $1
        RETURNING ${DeskSyncRepo.COLUMNS}`,
      [applicationId, status, targetState, lastError, bumpAttempts, clearError],
    );
  }

  /**
   * Rows the drain may act on, oldest touch first — the partial index `desk_sync_due_idx` exists for this scan.
   *
   * The wait grows with `attempts` and stops growing at six, so a peer that is down for an hour costs a handful of
   * dials rather than sixty.
   *
   * `settleSeconds` is why an unattempted row is not due the instant it is written. A reviewer's approval pushes
   * inline, in the same request, and until that push lands the row still reads `owed` — so a timer firing beside it
   * takes the same row and dials the provider a second time. Measured on a dev desk: one approval, two
   * `provider.profile.published` events. The data survives it (the provider's seeding is idempotent and there is
   * still one profile row), but a reviewer's audit trail should show one publication per decision, so the drain
   * leaves a freshly written row alone for a few seconds — long enough for the click that created it to finish,
   * short enough that a crashed inline attempt is still picked up on the same pass it would have been.
   *
   * @param {{limit?:number, baseSeconds?:number, ceiling?:number, settleSeconds?:number}} opts
   */
  async due({ limit = 10, baseSeconds = 60, ceiling = 6, settleSeconds = DeskSyncRepo.SETTLE_SECONDS } = {}) {
    return this.db.all(
      `SELECT ${DeskSyncRepo.COLUMNS}
         FROM ops.desk_sync
        WHERE status = ANY ($4::text[])
          AND updated_at <= now() - make_interval(secs => (GREATEST($1::int * LEAST(attempts, $2::int), $5::int)))
        ORDER BY updated_at
        LIMIT $3`,
      [
        Math.max(1, Math.floor(baseSeconds)),
        Math.max(1, Math.floor(ceiling)),
        Math.max(1, Math.floor(limit)),
        DeskSyncRepo.OPEN_STATUSES,
        Math.max(0, Math.floor(settleSeconds)),
      ],
    );
  }

  async get(applicationId) {
    return this.db.one(
      `SELECT ${DeskSyncRepo.COLUMNS} FROM ops.desk_sync WHERE application_id = $1`,
      [applicationId],
    );
  }

  /**
   * The panels for a list of applications, keyed by id. One read for a whole queue page: a reviewer scanning
   * twenty-five decisions should not cost twenty-five queries, and a queue that cannot show its owed rows is the
   * queue that quietly loses them.
   *
   * @param {Array<number|string>} applicationIds
   * @returns {Promise<Map<string, object>>}
   */
  async forApplications(applicationIds = []) {
    const ids = [...new Set(applicationIds.map((id) => Number(id)).filter((id) => Number.isInteger(id) && id > 0))]
      .slice(0, 100);
    if (!ids.length) return new Map();
    const rows = await this.db.all(
      `SELECT ${DeskSyncRepo.COLUMNS} FROM ops.desk_sync WHERE application_id = ANY ($1::bigint[])`,
      [ids],
    );
    return new Map(rows.map((row) => [String(row.application_id), row]));
  }

  /** The queue header's counts, so an owed row is visible from the list page and not only on the application. */
  async stats() {
    const rows = await this.db.all('SELECT status, COUNT(*)::int AS n FROM ops.desk_sync GROUP BY status');
    const out = { pending_decision: 0, owed: 0, synced: 0, failed: 0, void: 0 };
    for (const row of rows) {
      if (out[row.status] !== undefined) out[row.status] = row.n;
    }
    out.owed_total = out.pending_decision + out.owed;
    out.failed_total = out.failed;
    return out;
  }

  /** Diagnostics only — the queue's manual retry is an UPDATE, never a delete, so nothing else calls this. */
  async forget(applicationId) {
    return this.db.exec('DELETE FROM ops.desk_sync WHERE application_id = $1', [applicationId]);
  }
}

module.exports = { DeskSyncRepo };
