'use strict';

/**
 * MaintenanceRepo — the SQL side of the internal domain API (docs/CONTRACTS.md §8.2):
 * everything the other services need from `acco_maintenance`/the `maintenance` schema,
 * written here so no other service ever runs maintenance SQL itself.
 *
 * Difference from JobRepo (which is the provider's own desk): these rows are not
 * filtered by "mine" — they are the whole work-order table, and the guards are the
 * §5 state machine + the caller's filters.
 *
 * OWN SCHEMA ONLY. Not one table outside `maintenance` is named in this file (the only
 * join is service_category, which lives here): no `listings`, no `applications`, never
 * `account`. A request's property is decorated over HTTP by MarketClient (§8.1) and the
 * people on it come back from IdentityClient (§1). Dynamic WHERE clauses are built from
 * a fixed whitelist of column fragments with numbered parameters — no caller string
 * ever reaches the SQL text.
 */
const REQUEST_COLUMNS = `
  r.id, r.listing_id, r.tenant_id, r.landlord_id, r.category_id, r.provider_id,
  r.property_id, r.contract_id, r.source, r.raised_by,
  r.title, r.description, r.urgency, r.status,
  r.landlord_note, r.decided_at, r.assigned_at, r.quote_zar,
  to_char(r.scheduled_for, 'YYYY-MM-DD') AS scheduled_for,
  r.started_at, r.completed_at, r.completion_notes, r.confirmed_at, r.rating,
  r.created_at, r.updated_at,
  c.name AS category_name, c.slug AS category_slug,
  ct.status AS contract_status, ct.scope_note AS contract_scope, ct.rate_note AS contract_rate_note`;

/**
 * `maintenance.contract` is this schema's own table, so the terms a job runs under come with the row
 * rather than in a second read per card (§7). The join is on a primary key, so it cannot multiply rows.
 */
const REQUEST_FROM = `
  FROM maintenance.service_request r
  LEFT JOIN maintenance.service_category c ON c.id = r.category_id
  LEFT JOIN maintenance.contract ct ON ct.id = r.contract_id`;

/** Columns the state machine may write, mapped to their SQL expression. */
const TRANSITION_COLUMNS = {
  provider_id: 'provider_id',
  assigned_at: 'assigned_at',
  quote_zar: 'quote_zar',
  scheduled_for: 'scheduled_for',
  started_at: 'started_at',
  completed_at: 'completed_at',
  confirmed_at: 'confirmed_at',
  completion_notes: 'completion_notes',
  landlord_note: 'landlord_note',
  decided_at: 'decided_at',
  rating: 'rating',
  // §7: assigning the job under an agreement stamps the agreement on it. It is in the whitelist
  // because the assign move writes it in the SAME guarded UPDATE as provider_id — a job whose
  // provider and whose contract are set by two statements is a job that can be caught halfway.
  contract_id: 'contract_id',
};

/** `service_request.source` — the three ways work enters the table (migrations/2026-12-15-role-grants.sql §4). */
const SOURCES = ['tenant_report', 'host_request', 'scheduled'];

/** What an INSERT … RETURNING gives back (own columns only — no joins in an INSERT). */
const INSERT_RETURNING = `
  id, listing_id, tenant_id, landlord_id, category_id, provider_id,
  property_id, contract_id, source, raised_by,
  title, description, urgency, status,
  landlord_note, decided_at, assigned_at, quote_zar,
  to_char(scheduled_for, 'YYYY-MM-DD') AS scheduled_for,
  started_at, completed_at, completion_notes, confirmed_at, rating,
  created_at, updated_at`;

class MaintenanceRepo {
  constructor(db) {
    this.db = db;
  }

  // --------------------------------------------------------- create a request
  //
  // The two facts a new work order needs before it can exist — which landlord owns the
  // property, and whether this user really is its tenant (§5) — are NOT read here any
  // more: `listings.*` and `applications.*` belong to portal (`acco_market`), so
  // MaintenanceService asks portal over HTTP (MarketClient, §8.1) and only this
  // service's own INSERT happens in this file.

  async insert(target, { listingId, tenantId, landlordId, categoryId, title, description, urgency,
    propertyId = null, contractId = null, source = 'tenant_report', raisedBy = null }) {
    return target.one(
      `INSERT INTO maintenance.service_request
          (listing_id, tenant_id, landlord_id, category_id, title, description, urgency, status,
           property_id, contract_id, source, raised_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9, $10, $11)
       RETURNING ${INSERT_RETURNING}`,
      [listingId, tenantId, landlordId, categoryId, title, description, urgency,
        propertyId, contractId, source, raisedBy]
    );
  }

  async category(categoryId, target = this.db) {
    if (!categoryId) return null;
    return target.one(`SELECT id, slug, name FROM maintenance.service_category WHERE id = $1`, [categoryId]);
  }

  // ------------------------------------------------------------------- reads

  async find(requestId, target = this.db) {
    return target.one(`SELECT ${REQUEST_COLUMNS} ${REQUEST_FROM} WHERE r.id = $1`, [requestId]);
  }

  /** Row lock inside a transaction, so two racing transitions serialise (§5). */
  async lockForUpdate(requestId, target) {
    return target.one(`SELECT id, status FROM maintenance.service_request WHERE id = $1 FOR UPDATE`, [requestId]);
  }

  /** Filter set shared by the list endpoint and its count. */
  static where({ landlordId = null, tenantId = null, providerId = null, statuses = null,
    listingId = null, requestId = null, fromId = null,
    propertyId = null, contractId = null, source = null }) {
    const clauses = [];
    const params = [];
    const add = (fragment, value) => {
      params.push(value);
      clauses.push(fragment.replace('?', `$${params.length}`));
    };
    if (requestId) add('r.id = ?', requestId);
    if (landlordId) add('r.landlord_id = ?', landlordId);
    if (tenantId) add('r.tenant_id = ?', tenantId);
    if (providerId) add('r.provider_id = ?', providerId);
    if (listingId) add('r.listing_id = ?', listingId);
    // A host's desk asks "everything at this building", which is a question no listing id answers:
    // the boiler room, the parking gate and the empty flat on the top floor are one property and may
    // have no units published at all (brief §7).
    if (propertyId) add('r.property_id = ?', propertyId);
    if (contractId) add('r.contract_id = ?', contractId);
    if (source) add('r.source = ?', source);
    if (fromId) add('r.id > ?', fromId);
    if (statuses && statuses.length) add('r.status = ANY(?::text[])', statuses);
    return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
  }

  async list(filters, { limit = 100, offset = 0 } = {}) {
    const where = MaintenanceRepo.where(filters);
    return this.db.all(
      `SELECT ${REQUEST_COLUMNS} ${REQUEST_FROM} ${where.sql}
        ORDER BY (r.urgency = 'emergency') DESC, r.created_at DESC, r.id DESC
        LIMIT ${Math.min(Number(limit) || 100, 500)} OFFSET ${Math.max(Number(offset) || 0, 0)}`,
      where.params
    );
  }

  async count(filters) {
    const where = MaintenanceRepo.where(filters);
    const row = await this.db.one(
      `SELECT COUNT(*)::int AS total FROM maintenance.service_request r ${where.sql}`,
      where.params
    );
    return row ? Number(row.total) : 0;
  }

  // ------------------------------------------------------------------ writes

  /**
   * The single guarded UPDATE of the state machine: `WHERE id AND status = <from>`
   * (plus the assignee guard) means a concurrent move matches no row and the service
   * answers 409 instead of writing twice.
   * @param {object} p.set column → value; the string 'NOW' writes now().
   * @returns {Promise<object|null>} the moved row, or null when the guard matched nothing
   */
  async applyTransition(target, { requestId, from, to, set, expectProviderId = null }) {
    const assignments = ['status = $2', 'updated_at = now()'];
    const params = [requestId, to, from];
    for (const [column, value] of Object.entries(set || {})) {
      if (!(column in TRANSITION_COLUMNS)) continue; // whitelist
      if (value === 'NOW') {
        assignments.push(`${TRANSITION_COLUMNS[column]} = now()`);
      } else {
        params.push(value);
        assignments.push(`${TRANSITION_COLUMNS[column]} = $${params.length}`);
      }
    }
    let sql = `UPDATE maintenance.service_request
                  SET ${assignments.join(', ')}
                WHERE id = $1 AND status = $3`;
    if (expectProviderId !== null && expectProviderId !== undefined) {
      params.push(expectProviderId);
      sql += ` AND provider_id = $${params.length}`;
    }
    sql += ` RETURNING ${INSERT_RETURNING}`;
    return target.one(sql, params);
  }

  /** CONTRACTS §5: every transition appends to request_status_history. */
  async insertHistory(target, { requestId, fromStatus, toStatus, note, byUserId }) {
    return target.exec(
      `INSERT INTO maintenance.request_status_history
          (request_id, from_status, to_status, note, by_user_id)
       VALUES ($1, $2, $3, $4, $5)`,
      [requestId, fromStatus, toStatus, note || null, byUserId]
    );
  }

  // --------------------------------------------------- provider profiles (§8.2)

  /** maintenance.provider_profile + the rating aggregates landlords rank on. */
  async providerWithStats(userId) {
    return this.db.one(
      `SELECT p.user_id, p.business_name, p.trades, p.service_areas, p.bio, p.phone_public,
              p.available, p.verification, p.created_at,
              ROUND(COALESCE(AVG(r.rating) FILTER (WHERE r.status = 'confirmed' AND r.rating IS NOT NULL), 0)::numeric, 2)::float8 AS avg_rating,
              COUNT(r.rating) FILTER (WHERE r.status = 'confirmed' AND r.rating IS NOT NULL)::int                        AS rated_jobs,
              COUNT(*) FILTER (WHERE r.status = 'confirmed')::int                                                        AS confirmed_jobs,
              COUNT(*) FILTER (WHERE r.status IN ('assigned','in_progress'))::int                                        AS active_jobs,
              COUNT(*) FILTER (WHERE r.id IS NOT NULL)::int                                                              AS all_jobs
         FROM maintenance.provider_profile p
         LEFT JOIN maintenance.service_request r ON r.provider_id = p.user_id
        WHERE p.user_id = $1
        GROUP BY p.user_id`,
      [userId]
    );
  }

  /** staff's verify queue (POST /internal/provider-profiles/:id/verification). */
  async setVerification(target, userId, state) {
    return target.one(
      `UPDATE maintenance.provider_profile
          SET verification = $2
        WHERE user_id = $1
        RETURNING user_id, business_name, trades, service_areas, bio, phone_public,
                  available, verification, created_at`,
      [userId, state]
    );
  }

  /**
   * Assignee check inside the transition tx: null = that user has no provider row.
   * `available` is in here because being assignable is two columns, not one (R3).
   */
  async assigneeFor(userId, target = this.db) {
    const row = await target.one(
      `SELECT verification, available FROM maintenance.provider_profile WHERE user_id = $1`,
      [userId]
    );
    return row || null;
  }
}

module.exports = { MaintenanceRepo, REQUEST_SOURCES: SOURCES };
