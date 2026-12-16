'use strict';

/**
 * ProviderRepo — all SQL over maintenance.provider_profile (+ the service_category
 * lookups used by the trade picker) and the provider's own job aggregates.
 * SQL only: no business rules, no HTTP, no HTML (docs/CONVENTIONS.md layering).
 */
class ProviderRepo {
  constructor(db) {
    this.db = db;
  }

  /** First visit: give the provider an (empty) profile row. Idempotent. */
  async ensure(userId, target = this.db) {
    return target.exec(
      `INSERT INTO maintenance.provider_profile (user_id)
       VALUES ($1)
       ON CONFLICT (user_id) DO NOTHING`,
      [userId]
    );
  }

  /**
   * The row as it stands, readable inside someone else's transaction.
   *
   * `target` exists for the publication write (§6): deciding which columns are still empty has to be answered
   * from the same snapshot the UPDATE runs against, or a provider saving their own profile between the read and
   * the write would be overwritten by a reviewer's stale copy of what they said on the form.
   */
  async find(userId, target = this.db) {
    return target.one(
      `SELECT user_id, business_name, trades, service_areas, bio, phone_public, available,
              verification, created_at
         FROM maintenance.provider_profile
        WHERE user_id = $1`,
      [userId]
    );
  }

  /**
   * Trading names for a whole page of rows in one read (§7's decoration pass).
   *
   * A host invites a business — "Demo Plumbing & Electrical" is what the directory card leads with — so a
   * roster that prints the account holder's personal name underneath shows them a stranger for a row they
   * created themselves. Providers who never opened the desk have no profile row and simply get no entry.
   *
   * @returns {Promise<Map<string, string>>} user id → business_name
   */
  async businessNames(userIds) {
    const ids = [];
    for (const raw of userIds || []) {
      const id = Number(raw);
      if (Number.isInteger(id) && id > 0 && !ids.includes(id)) ids.push(id);
    }
    if (!ids.length) return new Map();
    const rows = await this.db.all(
      `SELECT user_id, business_name
         FROM maintenance.provider_profile
        WHERE user_id = ANY($1::int[]) AND business_name IS NOT NULL AND business_name <> ''`,
      [ids]
    );
    return new Map(rows.map((row) => [String(row.user_id), row.business_name]));
  }

  /** PUT /api/mine/profile — the editable columns only (verification is staff-owned). */
  async save(userId, values) {
    return this.db.one(
      `UPDATE maintenance.provider_profile
          SET business_name = $2, trades = $3, service_areas = $4, bio = $5,
              phone_public = $6, available = $7
        WHERE user_id = $1
        RETURNING user_id, business_name, trades, service_areas, bio, phone_public, available,
                  verification, created_at`,
      [
        userId,
        values.business_name,
        values.trades,           // int[] — node-pg serialises a JS array
        values.service_areas,    // text[]
        values.bio,
        values.phone_public,
        values.available,
      ]
    );
  }

  /**
   * The publication write (roles brief §6): the four directory columns, each filled **only where it is still
   * empty**, plus `verification`, which is the one column this caller exists to set.
   *
   * The CASEs are the rule, not an optimisation. An approval carries what the member typed on `/become-provider`
   * before a reviewer read it, and a second approval — approve, suspend, approve again — carries the same
   * snapshot. A provider who has since edited their trades owns them, and a `COALESCE(new, old)` would be wrong
   * precisely because the incoming value is never NULL: it is `''` or `'{}'` for a field the form left blank.
   * Testing the column instead of the argument means an empty answer publishes nothing and a real answer can
   * never stomp a better one.
   *
   * `available` is the exception and takes it honestly: the switch belongs to the provider, so it is written
   * only on the row this call creates (`$6` arrives NULL otherwise). A provider who approved with "available
   * right now" ticked and never opened the desk is still findable at the top of the list.
   */
  async seedProfile(userId, values, target = this.db) {
    return target.one(
      `UPDATE maintenance.provider_profile
          SET business_name = CASE WHEN business_name = '' THEN $2::text ELSE business_name END,
              trades        = CASE WHEN cardinality(trades) = 0 THEN $3::int[] ELSE trades END,
              service_areas = CASE WHEN cardinality(service_areas) = 0 THEN $4::text[] ELSE service_areas END,
              bio           = CASE WHEN bio = '' THEN $5::text ELSE bio END,
              available     = COALESCE($6::boolean, available),
              verification  = $7
        WHERE user_id = $1
        RETURNING user_id, business_name, trades, service_areas, bio, phone_public, available,
                  verification, created_at`,
      [
        userId,
        values.business_name || '',
        values.trades || [],
        values.service_areas || [],
        values.bio || '',
        values.available === true || values.available === false ? values.available : null,
        values.verification,
      ]
    );
  }

  /** PUT /api/mine/availability — the one-tick "available for work" switch. */
  async setAvailability(userId, available) {
    return this.db.one(
      `UPDATE maintenance.provider_profile
          SET available = $2
        WHERE user_id = $1
        RETURNING user_id, business_name, trades, service_areas, bio, phone_public, available,
                  verification, created_at`,
      [userId, available]
    );
  }

  /** maintenance.service_category — the trade picker + trade-name lookup. */
  async categories(target = this.db) {
    return target.all(
      `SELECT id, slug, name FROM maintenance.service_category ORDER BY name`
    );
  }

  async categoryById(id, target = this.db) {
    return target.one(`SELECT id, slug, name FROM maintenance.service_category WHERE id = $1`, [id]);
  }

  async categoryBySlug(slug, target = this.db) {
    return target.one(`SELECT id, slug, name FROM maintenance.service_category WHERE slug = $1`, [slug]);
  }

  /**
   * Dashboard counters + reputation, one round trip.
   * Counters are cast ::int and AVG to float8 on purpose: node-pg hands bigint and
   * NUMERIC back as STRINGS, and these values are published verbatim as JSON by
   * GET /api/mine/profile and the §8.2 provider-profile route. avg_rating stays NULL
   * (not 0) when nothing is rated, because the dashboard renders "not rated yet".
   */
  async stats(userId) {
    return this.db.one(
      `SELECT
          COUNT(*) FILTER (WHERE status = 'assigned')::int                              AS open_jobs,
          COUNT(*) FILTER (WHERE status = 'in_progress')::int                           AS active_jobs,
          COUNT(*) FILTER (WHERE status = 'completed')::int                             AS awaiting_confirm,
          COUNT(*) FILTER (WHERE status = 'confirmed')::int                             AS confirmed_jobs,
          COUNT(*) FILTER (WHERE status = 'confirmed' AND rating IS NOT NULL)::int      AS rated_jobs,
          ROUND(AVG(rating) FILTER (WHERE status = 'confirmed' AND rating IS NOT NULL)::numeric, 2)::float8 AS avg_rating,
          COUNT(*)::int                                                                 AS all_jobs
         FROM maintenance.service_request
        WHERE provider_id = $1`,
      [userId]
    );
  }

  /**
   * The ?state= bucket counts on GET /jobs (and the sidebar badge).
   * Keys mirror JobService.STATES: open = assigned, active = in_progress,
   * done = completed + confirmed (still mine until the landlord confirms).
   * R14: `done` is one list but two waits, so the two COUNT FILTER shapes are published
   * separately as well. No new column — these are the same two predicates.
   */
  async stateCounts(userId) {
    const row = await this.db.one(
      `SELECT
          COUNT(*) FILTER (WHERE status = 'assigned')                        AS open,
          COUNT(*) FILTER (WHERE status = 'in_progress')                     AS active,
          COUNT(*) FILTER (WHERE status IN ('completed','confirmed'))        AS done,
          COUNT(*) FILTER (WHERE status = 'completed')                       AS waiting,
          COUNT(*) FILTER (WHERE status = 'confirmed')                       AS closed
         FROM maintenance.service_request
        WHERE provider_id = $1`,
      [userId]
    );
    return {
      open: Number(row.open),
      active: Number(row.active),
      done: Number(row.done),
      waiting: Number(row.waiting),
      closed: Number(row.closed),
    };
  }

  /** Next appointment on any live job (assigned or in progress). */
  async nextScheduled(userId) {
    return this.db.one(
      `SELECT id, title, status, to_char(scheduled_for, 'YYYY-MM-DD') AS scheduled_for, urgency
         FROM maintenance.service_request
        WHERE provider_id = $1
          AND status IN ('assigned','in_progress')
          AND scheduled_for IS NOT NULL
        ORDER BY scheduled_for ASC, id ASC
        LIMIT 1`,
      [userId]
    );
  }
}

module.exports = { ProviderRepo };
