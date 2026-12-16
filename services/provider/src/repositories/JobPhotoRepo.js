'use strict';

/**
 * JobPhotoRepo — SQL over `maintenance.request_photo`, the table the schema declared at
 * `db/schema.sql:476` and no service ever wrote to.
 *
 * Every statement is joined through `maintenance.service_request r` with `r.provider_id = $me`:
 * a guessed photo id from somebody else's job reads as "not yours", never as somebody's picture.
 *
 * The two rules the desk is designed around are enforced here, in the statement, not in a check
 * that runs before it:
 *  - R5 (the window) is in the INSERT's and DELETE's `EXISTS`, so a landlord confirming the job
 *    between the page read and the press closes the window for real rather than for show.
 *  - R6 (the owner) is `added_by = $me` on the DELETE. A provider who did not add a photo cannot
 *    remove it, and neither can anyone else — that is why `added_by` had to become a real column.
 * `position` is the order the strip renders in, so it is assigned by the row that goes in first.
 */
const WINDOW = `r.status IN ('in_progress','completed') AND r.confirmed_at IS NULL`;

const PHOTO_COLUMNS = `
  p.id, p.request_id, p.path, p.position, p.added_by, p.created_at`;

const PHOTO_FROM = `
  FROM maintenance.request_photo p
  JOIN maintenance.service_request r ON r.id = p.request_id`;

class JobPhotoRepo {
  constructor(db) {
    this.db = db;
  }

  /** The job must be mine to read its evidence at all; the window is reported, not filtered. */
  async listForJob({ providerId, jobId }) {
    return this.db.all(
      `SELECT ${PHOTO_COLUMNS}, (${WINDOW}) AS window_open
       ${PHOTO_FROM}
       WHERE r.provider_id = $1 AND r.id = $2
       ORDER BY p.position, p.id`,
      [providerId, jobId]
    );
  }

  async countForJob({ providerId, jobId }) {
    const n = await this.db.value(
      `SELECT COUNT(*)::int
       ${PHOTO_FROM}
       WHERE r.provider_id = $1 AND r.id = $2`,
      [providerId, jobId]
    );
    return Number(n || 0);
  }

  /** The job's current status, or null when it is not this provider's row. */
  async jobState({ providerId, jobId }) {
    return this.db.one(
      `SELECT r.id, r.status, r.confirmed_at, r.completed_at
         FROM maintenance.service_request r
        WHERE r.provider_id = $1 AND r.id = $2`,
      [providerId, jobId]
    );
  }

  async #nextPosition({ providerId, jobId }) {
    const n = await this.db.value(
      `SELECT COALESCE(MAX(p.position), -1) + 1
       ${PHOTO_FROM}
       WHERE r.provider_id = $1 AND r.id = $2`,
      [providerId, jobId]
    );
    return Number(n || 0);
  }

  /**
   * One row per accepted file. The `EXISTS` carries ownership AND R5's window, so this returns
   * null when the landlord confirmed mid-upload — the service turns that into a 409 that says so.
   */
  async insert({ providerId, jobId, path, addedBy, position = null }) {
    const pos = position === null ? await this.#nextPosition({ providerId, jobId }) : position;
    return this.db.one(
      // `AS p` is what makes the shared PHOTO_COLUMNS usable in RETURNING: an INSERT's RETURNING
      // clause sees only the target table, and unaliased it is named `request_photo`, not `p`.
      `INSERT INTO maintenance.request_photo AS p (request_id, path, position, added_by)
       SELECT $1::bigint, $2, $3, $4::bigint
        WHERE EXISTS (
          SELECT 1 FROM maintenance.service_request r
           WHERE r.id = $1 AND r.provider_id = $5 AND ${WINDOW}
        )
        RETURNING ${PHOTO_COLUMNS}`,
      [jobId, path, pos, addedBy, providerId]
    );
  }

  /** Read one photo on one of my jobs, whoever added it and whatever the job's status is. */
  async findOnMyJob({ providerId, photoId }) {
    return this.db.one(
      `SELECT ${PHOTO_COLUMNS}
       ${PHOTO_FROM}
       WHERE p.id = $2 AND r.provider_id = $1`,
      [providerId, photoId]
    );
  }

  /** R6 + R5 as one statement: returns the deleted row, or null when either rule refuses. */
  async delete({ providerId, photoId }) {
    const rows = await this.db.all(
      `DELETE FROM maintenance.request_photo p
        USING maintenance.service_request r
        WHERE p.id = $2 AND r.id = p.request_id AND r.provider_id = $1
          AND p.added_by = $1 AND ${WINDOW.replace('r.', 'r.')}
        RETURNING p.id, p.request_id, p.path, p.position, p.added_by`,
      [providerId, photoId]
    );
    return rows[0] || null;
  }
}

module.exports = { JobPhotoRepo };
