'use strict';

/**
 * JobRepo — SQL over maintenance.service_request for the provider side of the loop,
 * plus the transition bookkeeping (request_status_history + the outbox).
 *
 * OWN SCHEMA ONLY (docs/CONTRACTS.md §8, API-only mandate): the only join here is
 * `maintenance.service_category`, which lives in the database this service owns. A
 * job's property (title/address/city) is decorated over HTTP by MarketClient in the
 * service layer, because `listings.*` belongs to portal (`acco_market`).
 *
 * Every write is guarded twice: `provider_id = $me` AND `status = <expected from-state>`
 * live in the WHERE clause, so a job that is not mine or has already moved simply
 * updates 0 rows — the service turns that into 404 / 409 (CONTRACTS §5).
 *
 * `scheduled_for` is a DATE: it is read back as 'YYYY-MM-DD' text on purpose. Handing
 * node-pg a JS Date made the JSON API serialise the local midnight as UTC, which showed
 * the landlord's visit date a day early.
 */
const JOB_COLUMNS = `
  r.id, r.title, r.description, r.urgency, r.status,
  r.listing_id, r.tenant_id, r.landlord_id, r.category_id, r.provider_id,
  r.assigned_at, r.quote_zar,
  to_char(r.scheduled_for, 'YYYY-MM-DD') AS scheduled_for,
  r.started_at, r.completed_at,
  r.completion_notes, r.confirmed_at, r.rating, r.landlord_note, r.created_at, r.updated_at,
  c.name AS category_name, c.slug AS category_slug`;

const JOB_FROM = `
  FROM maintenance.service_request r
  LEFT JOIN maintenance.service_category c ON c.id = r.category_id`;

class JobRepo {
  constructor(db) {
    this.db = db;
  }

  // -------------------------------------------------------------------- reads

  async list({ providerId, statuses, limit = 100 }) {
    return this.db.all(
      `SELECT ${JOB_COLUMNS}
       ${JOB_FROM}
       WHERE r.provider_id = $1 AND r.status = ANY($2::text[])
       ORDER BY (r.urgency = 'emergency') DESC, r.created_at DESC
       LIMIT $3`,
      [providerId, statuses, Math.min(Number(limit) || 100, 200)]
    );
  }

  /**
   * R15 — jobs I handed back (assigned → approved). The hand-back clears the row's provider_id,
   * so it is unreachable from every other read here; the history is the only record that I was
   * ever given it. Read-only by construction: this list links to nothing.
   */
  async returned({ providerId, limit = 100 }) {
    return this.db.all(
      `SELECT h.request_id, h.at AS returned_at, h.note AS reason,
              r.title, r.listing_id, r.urgency, r.status,
              c.name AS category_name, c.slug AS category_slug
         FROM maintenance.request_status_history h
         JOIN maintenance.service_request r ON r.id = h.request_id
         LEFT JOIN maintenance.service_category c ON c.id = r.category_id
        WHERE h.by_user_id = $1 AND h.from_status = 'assigned' AND h.to_status = 'approved'
        ORDER BY h.at DESC
        LIMIT $2`,
      [providerId, Math.min(Number(limit) || 100, 200)]
    );
  }

  /** The tab number behind the returned lane — the same predicate as `returned()`. */
  async returnedCount(providerId) {
    const row = await this.db.one(
      `SELECT COUNT(*)::int AS n
         FROM maintenance.request_status_history
        WHERE by_user_id = $1 AND from_status = 'assigned' AND to_status = 'approved'`,
      [providerId]
    );
    return Number((row && row.n) || 0);
  }

  async findOwned({ providerId, jobId, target = this.db }) {
    return target.one(
      `SELECT ${JOB_COLUMNS}
       ${JOB_FROM}
       WHERE r.provider_id = $1 AND r.id = $2`,
      [providerId, jobId]
    );
  }

  /** Jobs awaiting my action, oldest first — used on the dashboard strip. */
  async awaitingAction({ providerId, limit = 5 }) {
    return this.db.all(
      `SELECT ${JOB_COLUMNS}
       ${JOB_FROM}
       WHERE r.provider_id = $1 AND r.status IN ('assigned','in_progress')
       ORDER BY (r.urgency = 'emergency') DESC, r.created_at ASC
       LIMIT $2`,
      [providerId, limit]
    );
  }

  /** Timeline of one job I own (CONTRACTS §5 history table). */
  async history({ providerId, jobId }) {
    return this.db.all(
      `SELECT h.id, h.from_status, h.to_status, h.note, h.by_user_id, h.at
         FROM maintenance.request_status_history h
         JOIN maintenance.service_request r ON r.id = h.request_id
        WHERE r.id = $1 AND r.provider_id = $2
        ORDER BY h.at DESC, h.id DESC`,
      [jobId, providerId]
    );
  }

  /** /ratings — confirmed close-outs with the landlord's star rating. */
  async ratedJobs({ providerId }) {
    return this.db.all(
      `SELECT ${JOB_COLUMNS}
       ${JOB_FROM}
       WHERE r.provider_id = $1 AND r.status = 'confirmed'
       ORDER BY r.confirmed_at DESC NULLS LAST, r.id DESC`,
      [providerId]
    );
  }

  /** Recent completion history across all my jobs (/ratings table). */
  async completionHistory({ providerId, limit = 40 }) {
    return this.db.all(
      `SELECT h.request_id, r.title, r.status AS job_status, r.completed_at, r.rating,
              h.from_status, h.to_status, h.at
         FROM maintenance.request_status_history h
         JOIN maintenance.service_request r ON r.id = h.request_id
        WHERE r.provider_id = $1 AND h.to_status IN ('completed','confirmed')
        ORDER BY h.at DESC, h.id DESC
        LIMIT $2`,
      [providerId, Math.min(Number(limit) || 40, 200)]
    );
  }

  // ----------------------------------------------------------------- writes

  /**
   * assigned → in_progress: started_at now, and the provider's quote/visit date
   * (only this service ever writes quote_zar — the landlord set it at assign time,
   * the provider's acceptance supersedes it).
   */
  async markAccepted(target, { jobId, providerId, quoteZar, scheduledFor }) {
    return target.one(
      `UPDATE maintenance.service_request
          SET status = 'in_progress', started_at = now(),
              quote_zar = COALESCE($3, quote_zar),
              scheduled_for = COALESCE($4, scheduled_for),
              updated_at = now()
        WHERE id = $1 AND provider_id = $2 AND status = 'assigned'
        RETURNING id, status, quote_zar,
                  to_char(scheduled_for, 'YYYY-MM-DD') AS scheduled_for,
                  started_at`,
      [jobId, providerId, quoteZar, scheduledFor]
    );
  }

  /** in_progress → completed: completion notes + completed_at. */
  async markCompleted(target, { jobId, providerId, completionNotes }) {
    return target.one(
      `UPDATE maintenance.service_request
          SET status = 'completed', completed_at = now(),
              completion_notes = $3, updated_at = now()
        WHERE id = $1 AND provider_id = $2 AND status = 'in_progress'
        RETURNING id, status, completed_at, completion_notes`,
      [jobId, providerId, completionNotes]
    );
  }

  /**
   * assigned → approved: handed back to the landlord's pool, so the assignment
   * columns are cleared (the landlord picks again — possibly the same provider).
   */
  async releaseToLandlord(target, { jobId, providerId }) {
    return target.one(
      `UPDATE maintenance.service_request
          SET status = 'approved', provider_id = NULL, assigned_at = NULL,
              quote_zar = NULL, scheduled_for = NULL, updated_at = now()
        WHERE id = $1 AND provider_id = $2 AND status = 'assigned'
        RETURNING id, status, title, landlord_id, tenant_id`,
      [jobId, providerId]
    );
  }

  /** CONTRACTS §5: every transition appends to the history table. */
  async insertHistory(target, { requestId, fromStatus, toStatus, note, byUserId }) {
    return target.exec(
      `INSERT INTO maintenance.request_status_history
          (request_id, from_status, to_status, note, by_user_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [requestId, fromStatus, toStatus, note || null, byUserId]
    );
  }

  /** CONTRACTS §3.4 outbox: providers announce their transitions to everyone else. */
  async insertEvent(target, { requestId, fromStatus, toStatus, actorUserId }) {
    return target.exec(
      `INSERT INTO platform.events (type, actor, payload)
       VALUES ('service_request.status.changed', $1::text, $2::jsonb)`,
      [
        String(actorUserId),
        JSON.stringify({ request_id: Number(requestId), from: fromStatus, to: toStatus }),
      ]
    );
  }
}

module.exports = { JobRepo };
