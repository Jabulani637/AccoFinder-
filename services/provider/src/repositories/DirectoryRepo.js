'use strict';

/**
 * DirectoryRepo — the provider directory as landlords see it, built ONLY from
 * maintenance tables (provider_profile + service_request aggregates). Names/roles are
 * never selected from `account`: IdentityClient decorates the rows over HTTP later.
 *
 * Ranking rule (CONTRACTS §4 services/provider): staff-verified first, then pending,
 * then unverified; suspended providers are hidden entirely. Inside a verification band
 * it is average rating, then confirmed job count, then signup order — deterministic so
 * pages do not shuffle between loads.
 */
const RANKED = `
  WITH rated AS (
    SELECT provider_id,
           AVG(rating) FILTER (WHERE status = 'confirmed' AND rating IS NOT NULL)  AS avg_rating,
           COUNT(rating) FILTER (WHERE status = 'confirmed')                       AS rated_jobs,
           COUNT(*) FILTER (WHERE status = 'confirmed')                            AS confirmed_jobs,
           COUNT(*) FILTER (WHERE status = 'completed')                            AS awaiting_confirm,
           COUNT(*) FILTER (WHERE status IN ('assigned','in_progress'))            AS active_jobs,
           COUNT(*)                                                               AS all_jobs
      FROM maintenance.service_request
     WHERE provider_id IS NOT NULL
     GROUP BY provider_id
  ),
  ranked AS (
    SELECT p.user_id, p.business_name, p.trades, p.service_areas, p.bio, p.phone_public,
           p.available, p.verification, p.created_at,
           COALESCE(r.avg_rating, 0)::numeric(4,2)::float8  AS avg_rating,
           COALESCE(r.rated_jobs, 0)::int                   AS rated_jobs,
           COALESCE(r.confirmed_jobs, 0)::int               AS confirmed_jobs,
           COALESCE(r.awaiting_confirm, 0)::int             AS awaiting_confirm,
           COALESCE(r.active_jobs, 0)::int                  AS active_jobs,
           COALESCE(r.all_jobs, 0)::int                     AS all_jobs,
           RANK() OVER (
             ORDER BY CASE p.verification
                        WHEN 'verified'   THEN 0
                        WHEN 'pending'    THEN 1
                        WHEN 'unverified' THEN 2
                        ELSE 3 END,
                      COALESCE(r.avg_rating, 0) DESC,
                      COALESCE(r.confirmed_jobs, 0) DESC,
                      p.user_id
           )::int AS position
      FROM maintenance.provider_profile p
      LEFT JOIN rated r ON r.provider_id = p.user_id
     WHERE p.verification <> 'suspended'
       AND ($1::int IS NULL OR $1::int = ANY (p.trades))
       AND ($2::text IS NULL OR EXISTS (
             SELECT 1 FROM unnest(p.service_areas) AS area(name)
              WHERE lower(trim(area.name)) LIKE '%' || lower($2) || '%'
           ))
       AND ($4::text IS NULL OR lower(p.business_name) LIKE '%' || lower($4) || '%'
                            OR lower(p.bio) LIKE '%' || lower($4) || '%'
                            OR EXISTS (
                                  SELECT 1 FROM unnest(p.service_areas) AS q(name)
                                   WHERE lower(trim(q.name)) LIKE '%' || lower($4) || '%'
                                ))
  )`;

class DirectoryRepo {
  constructor(db) {
    this.db = db;
  }

  /** Filtered, ranked directory rows (default limit 60 — a page, not a dump). */
  async search({ tradeId = null, area = null, q = null, limit = 60 }) {
    return this.db.all(
      `${RANKED}
       SELECT * FROM ranked
        ORDER BY position, user_id
        LIMIT $3`,
      [tradeId, area, Math.min(Number(limit) || 60, 200), q]
    );
  }

  /** My own row + my position among the same filter set (the "you rank #N" card). */
  async rowFor({ userId, tradeId = null, area = null, q = null }) {
    return this.db.one(
      `${RANKED}
       SELECT * FROM ranked WHERE user_id = $3`,
      [tradeId, area, userId, q]
    );
  }

  /** Total providers in the directory (unfiltered) — shown in the page header. */
  async totals() {
    return this.db.one(
      `SELECT COUNT(*)::int AS providers,
              COUNT(*) FILTER (WHERE verification = 'verified')::int AS verified,
              COUNT(*) FILTER (WHERE available)::int AS available_now
         FROM maintenance.provider_profile
        WHERE verification <> 'suspended'`
    );
  }

  /** Distinct service areas typed by providers — powers the area filter dropdown. */
  async areas() {
    const rows = await this.db.all(
      `SELECT DISTINCT lower(trim(area.value)) AS area
         FROM maintenance.provider_profile p,
              unnest(p.service_areas) AS area(value)
        WHERE p.verification <> 'suspended' AND trim(area.value) <> ''
        ORDER BY 1`
    );
    return rows.map((r) => r.area);
  }
}

module.exports = { DirectoryRepo };
