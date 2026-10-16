'use strict';

/**
 * DemandRepository — the landlord service's read of `listings.listing_demand_event`, which is the
 * whole of what brief §6 calls demand.
 *
 * The table is written by `services/web` (see `services/web/src/repositories/DemandRepository.js`):
 * a view and a save are a seeker's acts on a public page, and the seeker's own service is the one in
 * the request. Portal owns the schema, and portal is the service that has to answer "is this unit in
 * demand?" for the landlord who owns it — so the read belongs here, and this file is why the write
 * side's comment says the aggregate is read by the landlord service.
 *
 * Three deliberate absences:
 *
 * - **Nothing is written here.** A suggestion tool that could also feed its own input would be a
 *   number the platform grew rather than one it observed. Every row this reads was put there by a
 *   signed-in seeker doing something to a listing page.
 * - **Views are counted as seeker-days, not hits.** The write side's partial unique index
 *   (`listing_id, user_id, day` where `kind = 'view'`) already made that choice; a plain `count(*)`
 *   over the window is all that is left, and it is the reason the number can be read as "how many
 *   people looked at this unit, most days" rather than a session length.
 * - **Saves are not windowed.** `kind = 'save'` is unique per (listing, seeker) and an unsave deletes
 *   the row, so a save count is a *state*: how many people are holding this unit right now. Putting a
 *   28-day filter on it would answer a different question than the one the heart on a card means.
 *
 * The window's edge is `CURRENT_DATE`, Postgres's clock, because that is the clock the `day` column
 * was written from. Taking today from the app server would put a search page in one timezone and a
 * suggestion in another, and a landlord would be told the interest stopped a day early.
 */
class DemandRepository {
  constructor(db) {
    this.db = db;
  }

  /**
   * The three demand numbers §6 names, for one unit, over `days` days.
   *
   * Two statements rather than one because the applications live in another schema and another
   * table's shape: `views`/`saves` are one scan over the demand table, and an application count is a
   * separate read the seeker service's own rows answer. Both are read-only, so the pair costs a
   * suggestion nothing it would not have paid anyway.
   *
   * @param {number|string} listingId
   * @param {{days?: number}} [window]
   * @returns {Promise<{views: number, saves: number, applications: number}>}
   */
  async forListing(listingId, { days = 28 } = {}) {
    const id = Number(listingId);
    if (!Number.isInteger(id) || id <= 0) return { views: 0, saves: 0, applications: 0 };
    const span = Math.max(1, Math.min(Number(days) || 28, 365));
    const [attention, filed] = await Promise.all([
      this.db.one(
        `SELECT count(*) FILTER (WHERE kind = 'view' AND day > CURRENT_DATE - $2::int)::int AS views,
                count(*) FILTER (WHERE kind = 'save')::int AS saves
           FROM listings.listing_demand_event WHERE listing_id = $1`,
        [id, span],
      ),
      this.db.value(
        `SELECT count(*)::int FROM applications.application
          WHERE listing_id = $1 AND created_at > now() - ($2::int * interval '1 day')`,
        [id, span],
      ),
    ]);
    return {
      views: Number(attention && attention.views) || 0,
      saves: Number(attention && attention.saves) || 0,
      applications: Number(filed) || 0,
    };
  }

  /**
   * The same three numbers for a page of units, in two reads instead of two per unit.
   *
   * §6's suggestion is a per-unit answer, so this exists for the desk rather than the pricing screen:
   * a listings page that wanted to mark which units are in demand would otherwise fire one pair of
   * queries per row. Every id asked about is in the map — a unit nobody looked at is in it as three
   * zeros, not absent — because the caller asked about that unit, and making it reach for a default
   * is how a page ends up printing nothing at all for the quiet ones.
   *
   * @returns {Promise<Map<number, {views: number, saves: number, applications: number}>>}
   */
  async forListings(listingIds, { days = 28 } = {}) {
    const ids = [];
    for (const raw of (listingIds || [])) {
      const n = Number(raw && raw.id !== undefined ? raw.id : raw);
      if (Number.isInteger(n) && n > 0 && !ids.includes(n)) ids.push(n);
    }
    if (!ids.length) return new Map();
    const span = Math.max(1, Math.min(Number(days) || 28, 365));
    const [attention, filed] = await Promise.all([
      this.db.all(
        `SELECT lde.listing_id,
                count(*) FILTER (WHERE lde.kind = 'view' AND lde.day > CURRENT_DATE - $2::int)::int AS views,
                count(*) FILTER (WHERE lde.kind = 'save')::int AS saves
           FROM listings.listing_demand_event lde
          WHERE lde.listing_id = ANY($1::bigint[])
          GROUP BY lde.listing_id`,
        [ids, span],
      ),
      this.db.all(
        `SELECT a.listing_id, count(*)::int AS applications
           FROM applications.application a
          WHERE a.listing_id = ANY($1::bigint[])
            AND a.created_at > now() - ($2::int * interval '1 day')
          GROUP BY a.listing_id`,
        [ids, span],
      ),
    ]);
    const out = new Map();
    for (const id of ids) out.set(id, { views: 0, saves: 0, applications: 0 });
    const row = (id) => {
      const key = Number(id);
      if (!out.has(key)) out.set(key, { views: 0, saves: 0, applications: 0 });
      return out.get(key);
    };
    for (const r of attention) {
      const entry = row(r.listing_id);
      entry.views = Number(r.views) || 0;
      entry.saves = Number(r.saves) || 0;
    }
    for (const r of filed) row(r.listing_id).applications = Number(r.applications) || 0;
    return out;
  }
}

module.exports = { DemandRepository };
