'use strict';

/**
 * listings.property SQL, plus the two joins a landlord's portfolio needs: the roll-up view and
 * the units that have no property yet.
 *
 * Every statement is scoped by landlord_id, the same rule ListingRepository runs on: a guessed
 * id can never read another landlord's building. The roll-up numbers come from
 * listings.property_rollup and are NOT recomputed here — one definition of "how many" is the
 * whole reason the view exists (02-data-model.md §4), and the portal's L1, L2 and the app's M1
 * all read it.
 */
class PropertyRepository {
  static SELECT_COLUMNS = `
    p.id, p.landlord_id, p.name, p.address, p.suburb, p.city, p.postal_code,
    p.lat, p.lng, p.kind, p.notes, p.created_at, p.updated_at,
    COALESCE(r.units, 0)::int   AS units,
    COALESCE(r.live, 0)::int    AS live,
    COALESCE(r.drafts, 0)::int  AS drafts,
    COALESCE(r.deactivated, 0)::int AS deactivated,
    COALESCE(r.applicants_waiting, 0)::int AS applicants_waiting,
    r.earliest_available`;

  static FROM_SQL = `
    FROM listings.property p
    LEFT JOIN listings.property_rollup r ON r.property_id = p.id`;

  static FIND_SQL = `SELECT ${PropertyRepository.SELECT_COLUMNS} ${PropertyRepository.FROM_SQL}
    WHERE p.landlord_id = $1`;

  /** A unit row as L2's table and the grouping picker need it: identity, money, status, parent. */
  static UNIT_SQL = `
    SELECT l.id, l.title, l.status, l.city, l.address, l.rent_zar, l.period,
           l.available_from, l.property_id,
           (SELECT ph.path FROM listings.listing_photo ph
             WHERE ph.listing_id = l.id ORDER BY ph.position, ph.id LIMIT 1) AS cover_path,
           t.name AS type_name,
           (SELECT count(*) FROM applications.application a
             WHERE a.listing_id = l.id AND a.status = 'pending')::int AS applicants_waiting,
           (SELECT p2.name FROM listings.property p2 WHERE p2.id = l.property_id) AS property_name
      FROM listings.listing l
      LEFT JOIN listings.taxonomy_type t ON t.id = l.type_id
     WHERE l.landlord_id = $1`;

  constructor(db) {
    this.db = db;
  }

  async list(landlordId) {
    return this.db.all(`${PropertyRepository.FIND_SQL} ORDER BY p.city, lower(p.name), p.id`, [landlordId]);
  }

  async find(landlordId, propertyId, client = null) {
    return this.db.one(`${PropertyRepository.FIND_SQL} AND p.id = $2`, [landlordId, propertyId], client);
  }

  /** Units of one property. Ownership is proven twice: by the landlord on the unit, and below by the property row. */
  async units(landlordId, propertyId) {
    return this.db.all(`${PropertyRepository.UNIT_SQL}
      AND l.property_id = $2 ORDER BY l.status, lower(l.title), l.id`, [landlordId, propertyId]);
  }

  /** Every unit the landlord owns, parented or not. L1 groups this in memory rather than querying per property. */
  async allUnits(landlordId) {
    return this.db.all(`${PropertyRepository.UNIT_SQL} ORDER BY l.property_id, lower(l.title), l.id`, [landlordId]);
  }

  /**
   * Parent or un-parent one unit. The target property has to belong to this landlord, and that
   * check sits inside the UPDATE's own WHERE so a wrong id changes zero rows rather than pointing
   * a listing at somebody else's building.
   */
  async setParent(landlordId, listingId, propertyId, client = null) {
    const guard = propertyId === null ? '' : `
       AND EXISTS (SELECT 1 FROM listings.property p2 WHERE p2.id = $2 AND p2.landlord_id = $1)`;
    return this.db.one(`
      UPDATE listings.listing l
         SET property_id = $2::bigint, updated_at = now()
       WHERE l.id = $3 AND l.landlord_id = $1${guard}
       RETURNING l.id, l.title, l.status, l.property_id`,
    [landlordId, propertyId, listingId], client);
  }

  /**
   * Every own property, for a select box: the name the landlord chooses by, plus the three things
   * a unit inherits from it (address, city, pin) so L4 can show them beside the choice without a
   * second query per option.
   */
  async options(landlordId) {
    return this.db.all(
      'SELECT id, name, address, city, lat, lng FROM listings.property WHERE landlord_id = $1 ORDER BY city, lower(name)',
      [landlordId]);
  }

  /** Existence check before a write: does this landlord have that building at all? */
  async bare(landlordId, propertyId, client = null) {
    return this.db.one(
      'SELECT id, name, city FROM listings.property WHERE landlord_id = $1 AND id = $2',
      [landlordId, propertyId], client);
  }

  /**
   * One building, by id alone, for another service (CONTRACTS §8.1 `GET /internal/properties/:id`).
   *
   * The only read in this file that is NOT scoped by landlord_id, and that is the point of it:
   * `services/provider` needs to ask "who owns this place, what is it called" about a building a HOST
   * named, and it cannot answer that with its own SQL because `listings` is this service's schema.
   * The answer is the row's own landlord_id, so the asking service gets an authority rather than an
   * assertion — which is what stops a guessed property_id pointing a job at somebody else's block.
   */
  async platform(propertyId, client = null) {
    return this.db.one(
      `SELECT ${PropertyRepository.SELECT_COLUMNS} ${PropertyRepository.FROM_SQL}
        WHERE p.id = $1`,
      [propertyId], client);
  }

  /**
   * L3's Save. `landlord_id` comes from the session, never the body, so a crafted form cannot
   * hand a building to somebody else. Returns the new row's id.
   */
  async create(landlordId, v, client = null) {
    const row = await this.db.one(`
      INSERT INTO listings.property
        (landlord_id, name, address, suburb, city, postal_code, lat, lng, kind, notes)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      RETURNING id`,
    [landlordId, v.name, v.address, v.suburb, v.city, v.postal_code,
      v.lat ?? null, v.lng ?? null, v.kind, v.notes], client);
    return row;
  }

  /**
   * L3's Save on an existing row. Every column is written from the validated `values`, so a field
   * the form left blank is stored blank rather than keeping a value the landlord just cleared.
   * Scoped by landlord_id, so a guessed id changes zero rows.
   */
  async update(landlordId, propertyId, v, client = null) {
    return this.db.one(`
      UPDATE listings.property
         SET name = $3, address = $4, suburb = $5, city = $6, postal_code = $7,
             lat = $8, lng = $9, kind = $10, notes = $11, updated_at = now()
       WHERE landlord_id = $1 AND id = $2
       RETURNING id`,
    [landlordId, propertyId, v.name, v.address, v.suburb, v.city, v.postal_code,
      v.lat ?? null, v.lng ?? null, v.kind, v.notes], client);
  }

  async remove(landlordId, propertyId, client = null) {
    return this.db.one(
      'DELETE FROM listings.property WHERE landlord_id = $1 AND id = $2 RETURNING id, name',
      [landlordId, propertyId], client);
  }

  /**
   * The live units whose public identity is the address about to change (03-rules §edits). Read
   * from the unit, not the roll-up, because the roll-up counts at a moment and this needs the ids.
   */
  async liveUnitIds(landlordId, propertyId, client = null) {
    const rows = await this.db.all(`
      SELECT l.id FROM listings.listing l
       WHERE l.landlord_id = $1 AND l.property_id = $2 AND l.status = 'live'
       ORDER BY l.id`,
    [landlordId, propertyId], client);
    return rows.map((r) => r.id);
  }

  /** How many units point here — the only number a delete has to check (02-data-model §2). */
  async unitCount(landlordId, propertyId, client = null) {
    const row = await this.db.one(
      'SELECT count(*)::int AS units FROM listings.listing WHERE landlord_id = $1 AND property_id = $2',
      [landlordId, propertyId], client);
    return row.units;
  }
}

module.exports = { PropertyRepository };
