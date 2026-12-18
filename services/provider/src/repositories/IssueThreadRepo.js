'use strict';

/**
 * IssueThreadRepo — SQL over `maintenance.request_message` and `maintenance.request_attachment`
 * (db/migrations/2026-12-18-issue-thread.sql): the words written on a work order after it exists, and
 * the photos and clips attached to them.
 *
 * OWN SCHEMA ONLY, like every other repository here: the two tables are in `maintenance`, the join is
 * to `service_request` in the same schema, and the people on a post come back from IdentityClient over
 * HTTP rather than from an `account.users` join.
 *
 * Where the access rule is NOT here, on purpose: `JobPhotoRepo` can write R5 and R6 into its statements
 * because both are properties of the row it touches (a window on the job, one uploader column). A thread
 * post is allowed for whichever of three party columns the writer matches, and answering "not found" when
 * the writer is a real person who simply is not on the job would be a lie about the reason. So
 * `parties()` returns the three ids and the status, and IssueThreadService refuses with the sentence that
 * names the actual cause. What this file does enforce in SQL is that an attachment can never be born
 * pointing at a request it does not belong to — the INSERT re-reads the request under the same id it
 * writes, so a mismatched pair of arguments cannot create an orphan row.
 */
const MESSAGE_COLUMNS = `
  m.id, m.request_id, m.author_id, m.body, m.created_at`;

const ATTACHMENT_COLUMNS = `
  a.id, a.request_id, a.message_id, a.author_id, a.kind, a.path, a.mime, a.bytes, a.position, a.created_at`;

class IssueThreadRepo {
  constructor(db) {
    this.db = db;
  }

  /**
   * The three parties, the raiser and the state — everything the §5 "may this person post here" rule reads.
   * @returns {Promise<object|null>} null when there is no such request
   */
  async parties(requestId, target = this.db) {
    return target.one(
      `SELECT id, tenant_id, landlord_id, provider_id, raised_by, status, confirmed_at, title, created_at
         FROM maintenance.service_request
        WHERE id = $1`,
      [requestId]
    );
  }

  // -------------------------------------------------------------------- reads

  async messagesFor(requestId) {
    return this.db.all(
      `SELECT ${MESSAGE_COLUMNS}
         FROM maintenance.request_message m
        WHERE m.request_id = $1
        ORDER BY m.id`,
      [requestId]
    );
  }

  async attachmentsFor(requestId) {
    return this.db.all(
      `SELECT ${ATTACHMENT_COLUMNS}
         FROM maintenance.request_attachment a
        WHERE a.request_id = $1
        ORDER BY a.message_id NULLS FIRST, a.position, a.id`,
      [requestId]
    );
  }

  /**
   * The one attachment a stored file name belongs to — the row that turns
   * `/media/issue-media/<uuid>.jpg` back into "which job, whose thread".
   *
   * `path` carries the prefix (`issue-media/…`) exactly as MediaStore wrote it, and a deleted
   * attachment's row is gone with it, so a stale browser URL answers 404 rather than serving bytes
   * nobody can name.
   */
  async attachmentByPath(key) {
    return this.db.one(
      `SELECT ${ATTACHMENT_COLUMNS}
         FROM maintenance.request_attachment a
        WHERE a.path = $1
        ORDER BY a.id
        LIMIT 1`,
      [key]
    );
  }

  /**
   * Per-job counts for a list page, in one statement.
   *
   * `last_activity_at` is what makes a host's queue sortable by "is anybody waiting on me", which the row's
   * own `created_at` cannot answer: a job raised three weeks ago and answered an hour ago is not the stale
   * one it looks like. A job with no posts at all still comes back, with zeros — a queue that silently omits
   * rows is a queue a host stops trusting.
   *
   * The counts are per-request subqueries, not JOINs. Joining `request_message` to `request_attachment` on
   * the same request multiplies the two sets (a job with 4 posts and 8 files has 32 join rows), so a SUM over
   * the attachment column reports 32 photos for 8 files. An earlier draft of this statement did exactly that,
   * and the host's queue printed numbers no page could account for. Each subquery is driven by the index the
   * migration builds on `request_id` (`request_message_request_idx`, `request_attachment_request_idx`), and
   * the outer scan is `= ANY(...)` on the primary key, so the list page is one round trip either way.
   * @returns {Promise<Map<string, {photos:number,videos:number,posts:number,last_activity_at:Date|null}>>}
   */
  async summaryFor(requestIds) {
    const ids = (requestIds || []).map((id) => Number(id)).filter((id) => Number.isFinite(id) && id > 0);
    if (!ids.length) return new Map();
    const rows = await this.db.all(
      `SELECT r.id AS request_id,
              (SELECT COUNT(*)::int FROM maintenance.request_attachment a
                WHERE a.request_id = r.id AND a.kind = 'photo') AS photos,
              (SELECT COUNT(*)::int FROM maintenance.request_attachment a
                WHERE a.request_id = r.id AND a.kind = 'video') AS videos,
              (SELECT COUNT(*)::int FROM maintenance.request_message m
                WHERE m.request_id = r.id)                       AS posts,
              GREATEST(
                (SELECT MAX(m.created_at) FROM maintenance.request_message m WHERE m.request_id = r.id),
                (SELECT MAX(a.created_at) FROM maintenance.request_attachment a WHERE a.request_id = r.id),
                r.created_at
              )                                                  AS last_activity_at
         FROM maintenance.service_request r
        WHERE r.id = ANY($1::bigint[])`,
      [ids]
    );
    const out = new Map();
    for (const row of rows) out.set(String(row.request_id), row);
    return out;
  }

  // ------------------------------------------------------------------- writes

  async insertMessage(target, { requestId, authorId, body }) {
    return target.one(
      `INSERT INTO maintenance.request_message AS m (request_id, author_id, body)
       SELECT $1, $2, $3
        WHERE EXISTS (SELECT 1 FROM maintenance.service_request r WHERE r.id = $1)
        RETURNING ${MESSAGE_COLUMNS}`,
      [requestId, authorId, body]
    );
  }

  /**
   * One row per accepted file. `messageId` null means "attached to the report itself".
   * The `WHERE EXISTS` is the orphan guard described in the header: the request is re-read under the
   * same id the row claims, so a caller that mixed a request id with another job's message id writes
   * nothing rather than a row that reads under neither.
   */
  async insertAttachment(target, { requestId, messageId = null, authorId, kind, path, mime, bytes, position = 0 }) {
    return target.one(
      `INSERT INTO maintenance.request_attachment AS a
          (request_id, message_id, author_id, kind, path, mime, bytes, position)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8
        WHERE EXISTS (SELECT 1 FROM maintenance.service_request r WHERE r.id = $1)
          AND ($2::bigint IS NULL OR EXISTS (
                SELECT 1 FROM maintenance.request_message m
                 WHERE m.id = $2 AND m.request_id = $1
              ))
        RETURNING ${ATTACHMENT_COLUMNS}`,
      [requestId, messageId, authorId, kind, path, mime, bytes, position]
    );
  }

  /** Next free position within one post's strip, so the order a person chose survives a second upload. */
  async nextPosition({ requestId, messageId }) {
    const n = await this.db.value(
      `SELECT COALESCE(MAX(position), -1) + 1
         FROM maintenance.request_attachment
        WHERE request_id = $1 AND message_id IS NOT DISTINCT FROM $2`,
      [requestId, messageId]
    );
    return Number(n || 0);
  }

  /**
   * Media already on the job, by class. This is the number that keeps a thread from becoming an album:
   * a per-post allowance is what a person can pick, and a per-job ceiling is what the disk can hold, and
   * only the second one is worth a refusal the tenant can act on.
   */
  async countAttachments(requestId) {
    const row = await this.db.one(
      `SELECT COUNT(*)::int                                  AS total,
              COUNT(*) FILTER (WHERE a.kind = 'photo')::int  AS photos,
              COUNT(*) FILTER (WHERE a.kind = 'video')::int  AS videos
         FROM maintenance.request_attachment a
        WHERE a.request_id = $1`,
      [requestId]
    );
    return {
      total: Number((row && row.total) || 0),
      photos: Number((row && row.photos) || 0),
      videos: Number((row && row.videos) || 0),
    };
  }

  /**
   * The author's own attachment, whoever else may see the job. R6's shape — the uploader, not the
   * landlord and not staff — because a wrong photograph is corrected by the person who took it.
   * @returns {Promise<object|null>} the removed row, or null when it was not there or not theirs
   */
  async deleteOwn({ authorId, attachmentId }) {
    const rows = await this.db.all(
      `DELETE FROM maintenance.request_attachment a
        USING maintenance.service_request r
        WHERE a.id = $2 AND a.author_id = $1 AND r.id = a.request_id
          AND r.confirmed_at IS NULL AND r.status NOT IN ('confirmed','cancelled','declined')
        RETURNING a.id, a.request_id, a.message_id, a.path, a.kind`,
      [authorId, attachmentId]
    );
    return rows[0] || null;
  }

  /** The row a delete refused, so the service can say which rule stopped it rather than guessing. */
  async findOwn({ authorId, attachmentId }) {
    return this.db.one(
      `SELECT ${ATTACHMENT_COLUMNS}
         FROM maintenance.request_attachment a
        WHERE a.id = $2 AND a.author_id = $1`,
      [authorId, attachmentId]
    );
  }
}

module.exports = { IssueThreadRepo, MESSAGE_COLUMNS, ATTACHMENT_COLUMNS };
