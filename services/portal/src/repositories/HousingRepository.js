'use strict';

/**
 * HousingRepository — the landlord's side of the inventory and allocation layer that already
 * exists in the database (db/migrations/2026-11-25-inventory-housing.sql).
 *
 * The rule that shapes every query here: a room is a listing, a building and a floor sit between
 * the property and the room, and whether a bed is occupied is answered by housing.bed_state — never
 * by a column this service writes. So nothing in this file updates an "occupied" flag; it inserts,
 * closes and transfers allocations and lets the views say what the bed is doing.
 *
 * Every statement is scoped by landlord_id. A guessed building, bed, room or allocation id is a
 * 404 from the service, exactly like somebody else's property.
 */
class HousingRepository {
  static STATES = ['active', 'maintenance', 'retired'];
  static ALLOCATION_STATUSES = ['pending', 'confirmed', 'active', 'completed', 'cancelled', 'transferred'];
  static LIVE_STATUSES = ['pending', 'confirmed', 'active'];
  static DOC_KINDS = ['placement_confirmation', 'allocation_letter', 'check_in_form', 'check_out_form'];

  constructor(db) {
    this.db = db;
  }

  // ------------------------------------------------------------------ buildings

  /** Buildings of the landlord's properties, with the two counts a floor list and a room list need. */
  async buildings(landlordId, { propertyId = null } = {}) {
    const params = [landlordId];
    let extra = '';
    if (propertyId) {
      params.push(propertyId);
      extra = ` AND b.property_id = $${params.length}`;
    }
    return this.db.all(`
      SELECT b.id, b.property_id, b.name, b.description, b.created_at,
             p.name AS property_name,
             (SELECT count(*) FROM listings.floor f WHERE f.building_id = b.id)::int AS floors,
             (SELECT count(*) FROM listings.listing l WHERE l.building_id = b.id)::int AS rooms
        FROM listings.building b
        JOIN listings.property p ON p.id = b.property_id
       WHERE p.landlord_id = $1${extra}
       ORDER BY p.name, lower(b.name), b.id`, params);
  }

  async building(landlordId, buildingId, client = null) {
    return this.db.one(`
      SELECT b.id, b.property_id, b.name, b.description, p.name AS property_name
        FROM listings.building b
        JOIN listings.property p ON p.id = b.property_id
       WHERE p.landlord_id = $1 AND b.id = $2`, [landlordId, buildingId], client);
  }

  async createBuilding(landlordId, { propertyId, name, description = '' }, client = null) {
    return this.db.one(`
      INSERT INTO listings.building (property_id, name, description)
      SELECT p.id, $2, $3
        FROM listings.property p
       WHERE p.id = $1 AND p.landlord_id = $4
      RETURNING id, property_id, name, description`,
    [propertyId, name, description, landlordId], client);
  }

  async updateBuilding(landlordId, buildingId, { name, description = '' }, client = null) {
    return this.db.one(`
      UPDATE listings.building b
         SET name = $3, description = $4, updated_at = now()
        FROM listings.property p
       WHERE b.id = $2 AND b.property_id = p.id AND p.landlord_id = $1
      RETURNING b.id, b.name, b.description`,
    [landlordId, buildingId, name, description], client);
  }

  /** Rooms that would lose their building; the service refuses the delete while any do. */
  async buildingRoomCount(buildingId, client = null) {
    return Number(await this.db.value(
      'SELECT count(*)::int FROM listings.listing WHERE building_id = $1', [buildingId], client) || 0);
  }

  async deleteBuilding(landlordId, buildingId, client = null) {
    return this.db.one(`
      DELETE FROM listings.building b
       USING listings.property p
       WHERE b.id = $2 AND b.property_id = p.id AND p.landlord_id = $1
      RETURNING b.id, b.name`, [landlordId, buildingId], client);
  }

  // ---------------------------------------------------------------------- floors

  async floors(landlordId, { buildingId = null } = {}) {
    const params = [landlordId];
    let extra = '';
    if (buildingId) {
      params.push(buildingId);
      extra = ` AND f.building_id = $${params.length}`;
    }
    return this.db.all(`
      SELECT f.id, f.building_id, f.level, f.name, b.name AS building_name, b.property_id,
             (SELECT count(*) FROM listings.listing l WHERE l.floor_id = f.id)::int AS rooms
        FROM listings.floor f
        JOIN listings.building b ON b.id = f.building_id
        JOIN listings.property p ON p.id = b.property_id
       WHERE p.landlord_id = $1${extra}
       ORDER BY b.name, f.level`, params);
  }

  async createFloor(landlordId, { buildingId, level, name = '' }, client = null) {
    return this.db.one(`
      INSERT INTO listings.floor (building_id, level, name)
      SELECT b.id, $2, $3
        FROM listings.building b
        JOIN listings.property p ON p.id = b.property_id
       WHERE b.id = $1 AND p.landlord_id = $4
      RETURNING id, building_id, level, name`,
    [buildingId, level, name, landlordId], client);
  }

  async floor(landlordId, floorId, client = null) {
    return this.db.one(`
      SELECT f.id, f.building_id, f.level, f.name
        FROM listings.floor f
        JOIN listings.building b ON b.id = f.building_id
        JOIN listings.property p ON p.id = b.property_id
       WHERE p.landlord_id = $1 AND f.id = $2`, [landlordId, floorId], client);
  }

  async floorRoomCount(floorId, client = null) {
    return Number(await this.db.value(
      'SELECT count(*)::int FROM listings.listing WHERE floor_id = $1', [floorId], client) || 0);
  }

  async deleteFloor(landlordId, floorId, client = null) {
    return this.db.one(`
      DELETE FROM listings.floor f
       USING listings.building b, listings.property p
       WHERE f.id = $2 AND f.building_id = b.id AND b.property_id = p.id AND p.landlord_id = $1
      RETURNING f.id, f.level, f.name`, [landlordId, floorId], client);
  }

  // ----------------------------------------------------------------------- rooms

  /** Every room the landlord can see, from the view that already answers "how full is it". */
  async rooms(landlordId, { propertyId = null } = {}) {
    const params = [landlordId];
    let extra = '';
    if (propertyId) {
      params.push(propertyId);
      extra = ` AND r.property_id = $${params.length}`;
    }
    return this.db.all(`
      SELECT r.*, pr.name AS property_name,
             b.name AS building_name, f.level AS floor_level, f.name AS floor_name
        FROM listings.room_inventory r
        JOIN listings.property pr ON pr.id = r.property_id
        LEFT JOIN listings.building b ON b.id = r.building_id
        LEFT JOIN listings.floor f ON f.id = r.floor_id
       WHERE r.landlord_id = $1${extra}
       ORDER BY pr.name, b.name NULLS FIRST, f.level NULLS FIRST, r.room_number, r.listing_id`, params);
  }

  async room(landlordId, listingId) {
    return this.db.one(`
      SELECT r.*, pr.name AS property_name, pr.city AS property_city,
             b.name AS building_name, f.level AS floor_level, f.name AS floor_name
        FROM listings.room_inventory r
        JOIN listings.property pr ON pr.id = r.property_id
        LEFT JOIN listings.building b ON b.id = r.building_id
        LEFT JOIN listings.floor f ON f.id = r.floor_id
       WHERE r.landlord_id = $1 AND r.listing_id = $2`, [landlordId, listingId]);
  }

  /** The listing row a placement write needs, proving the landlord owns it. */
  async listing(landlordId, listingId, client = null) {
    return this.db.one(
      `SELECT id, landlord_id, property_id, building_id, floor_id, room_number, title, rent_zar
         FROM listings.listing WHERE landlord_id = $1 AND id = $2`,
      [landlordId, listingId], client);
  }

  async setPlacement(landlordId, listingId, { buildingId, floorId, roomNumber }, client = null) {
    return this.db.one(`
      UPDATE listings.listing l
         SET building_id = $3, floor_id = $4, room_number = $5, updated_at = now()
       WHERE l.id = $2 AND l.landlord_id = $1
      RETURNING l.id, l.building_id, l.floor_id, l.room_number`, [landlordId, listingId, buildingId, floorId, roomNumber], client);
  }

  // ------------------------------------------------------------------------ beds

  /** Beds of one room, with who is in them — read from the view, never from a remembered flag. */
  async beds(landlordId, listingId) {
    return this.db.all(`
      SELECT bs.*, u.full_name AS tenant_name, u.email AS tenant_email
        FROM housing.bed_state bs
        LEFT JOIN account.users u ON u.id = bs.student_user_id
       WHERE bs.landlord_id = $1 AND bs.listing_id = $2
       ORDER BY bs.number`, [landlordId, listingId]);
  }

  async bed(landlordId, bedId, client = null) {
    return this.db.one(`
      SELECT bs.*, l.title AS room_title, l.room_number, l.rent_zar,
             p.name AS property_name, b.name AS building_name, u.full_name AS tenant_name
        FROM housing.bed_state bs
        JOIN listings.listing l ON l.id = bs.listing_id
        JOIN listings.property p ON p.id = l.property_id
        LEFT JOIN listings.building b ON b.id = l.building_id
        LEFT JOIN account.users u ON u.id = bs.student_user_id
       WHERE bs.landlord_id = $1 AND bs.bed_id = $2`, [landlordId, bedId], client);
  }

  async nextBedNumber(listingId, client = null) {
    return Number(await this.db.value(
      'SELECT COALESCE(max(number), 0) + 1 FROM listings.bed WHERE listing_id = $1',
      [listingId], client) || 1);
  }

  async addBed(landlordId, listingId, { number, label = '' }, client = null) {
    return this.db.one(`
      INSERT INTO listings.bed (listing_id, number, label)
      SELECT l.id, $3, $4
        FROM listings.listing l
       WHERE l.id = $2 AND l.landlord_id = $1
      RETURNING id, listing_id, number, label, state, state_note`,
    [landlordId, listingId, number, label], client);
  }

  async setBedState(landlordId, bedId, { state, note = '' }, client = null) {
    return this.db.one(`
      UPDATE listings.bed b
         SET state = $3, state_note = $4, updated_at = now()
        FROM listings.listing l
       WHERE b.id = $2 AND b.listing_id = l.id AND l.landlord_id = $1
      RETURNING b.id, b.state, b.state_note`, [landlordId, bedId, state, note], client);
  }

  async bedAllocationCount(bedId, client = null) {
    return Number(await this.db.value(
      'SELECT count(*)::int FROM housing.allocation WHERE bed_id = $1', [bedId], client) || 0);
  }

  async deleteBed(landlordId, bedId, client = null) {
    return this.db.one(`
      DELETE FROM listings.bed b
       USING listings.listing l
       WHERE b.id = $2 AND b.listing_id = l.id AND l.landlord_id = $1
      RETURNING b.id, b.number`, [landlordId, bedId], client);
  }

  /** Free beds the landlord can place into, across every room, for a select box. */
  async availableBeds(landlordId, { listingId = null } = {}) {
    const params = [landlordId];
    let extra = '';
    if (listingId) {
      params.push(listingId);
      extra = ` AND bs.listing_id = $${params.length}`;
    }
    return this.db.all(`
      SELECT bs.bed_id, bs.listing_id, bs.number, bs.label,
             l.title AS room_title, l.room_number, l.rent_zar,
             p.name AS property_name
        FROM housing.bed_state bs
        JOIN listings.listing l ON l.id = bs.listing_id
        JOIN listings.property p ON p.id = l.property_id
       WHERE bs.landlord_id = $1 AND bs.state = 'available'${extra}
       ORDER BY p.name, l.title, bs.number`, params);
  }

  // ----------------------------------------------------------------- allocations

  /** Accepted applications the landlord may place now — applicants who hold no live bed. */
  async placeableApplications(landlordId, { listingId = null } = {}) {
    const params = [landlordId];
    let extra = '';
    if (listingId) {
      params.push(listingId);
      extra = ` AND a.listing_id = $${params.length}`;
    }
    return this.db.all(`
      SELECT a.id, a.listing_id, a.applicant_id, a.move_in_date, a.decided_at,
             a.agreed_rent_zar, a.quoted_rent_zar,
             l.title AS room_title, l.room_number, l.rent_zar,
             p.name AS property_name,
             u.full_name AS applicant_name, u.email AS applicant_email
        FROM applications.application a
        JOIN listings.listing l ON l.id = a.listing_id
        JOIN listings.property p ON p.id = l.property_id
        JOIN account.users u ON u.id = a.applicant_id
       WHERE l.landlord_id = $1 AND a.status = 'accepted'${extra}
         AND NOT EXISTS (
           SELECT 1 FROM housing.allocation al
            WHERE al.student_user_id = a.applicant_id
              AND al.status IN ('pending','confirmed','active'))
       ORDER BY a.decided_at DESC NULLS LAST, a.id DESC`, params);
  }

  async allocation(landlordId, allocationId, client = null) {
    return this.db.one(`
      SELECT al.*, l.title AS room_title, l.room_number, l.rent_zar AS listing_rent_zar,
             p.name AS property_name, p.city AS property_city,
             b.name AS building_name, bd.number AS bed_number, bd.label AS bed_label,
             u.full_name AS tenant_name, u.email AS tenant_email, u.phone AS tenant_phone,
             ap.move_in_date AS applied_move_in, ap.status AS application_status,
             ci.checked_in_on, ci.identity_method, ci.condition_note AS check_in_note,
             ci.condition_rating AS check_in_rating, ci.keys_issued, ci.meter_readings,
             co.checked_out_on, co.condition_note AS check_out_note,
             co.condition_rating AS check_out_rating, co.outstanding_issues,
             co.keys_returned, co.keys_missing, co.outstanding_charges_zar
        FROM housing.allocation al
        JOIN listings.listing l ON l.id = al.listing_id
        JOIN listings.property p ON p.id = l.property_id
        LEFT JOIN listings.building b ON b.id = l.building_id
        JOIN listings.bed bd ON bd.id = al.bed_id
        JOIN account.users u ON u.id = al.student_user_id
        JOIN applications.application ap ON ap.id = al.application_id
        LEFT JOIN housing.check_in ci ON ci.allocation_id = al.id
        LEFT JOIN housing.check_out co ON co.allocation_id = al.id
       WHERE al.landlord_id = $1 AND al.id = $2`, [landlordId, allocationId], client);
  }

  async allocations(landlordId, { status = null, live = false } = {}) {
    const params = [landlordId];
    let extra = '';
    if (live) {
      extra = ` AND al.status IN ('pending','confirmed','active')`;
    } else if (status) {
      params.push(status);
      extra = ` AND al.status = $${params.length}`;
    }
    return this.db.all(`
      SELECT al.*, l.title AS room_title, l.room_number,
             p.name AS property_name, b.name AS building_name, bd.number AS bed_number,
             u.full_name AS tenant_name, u.email AS tenant_email,
             (ci.id IS NOT NULL) AS checked_in,
             (co.id IS NOT NULL) AS checked_out,
             EXISTS (
               SELECT 1 FROM housing.allocation x
                WHERE x.student_user_id = al.student_user_id
                  AND x.id <> al.id AND x.status IN ('pending','confirmed','active')
             ) AS student_elsewhere
        FROM housing.allocation al
        JOIN listings.listing l ON l.id = al.listing_id
        JOIN listings.property p ON p.id = l.property_id
        LEFT JOIN listings.building b ON b.id = l.building_id
        JOIN listings.bed bd ON bd.id = al.bed_id
        JOIN account.users u ON u.id = al.student_user_id
        LEFT JOIN housing.check_in ci ON ci.allocation_id = al.id
        LEFT JOIN housing.check_out co ON co.allocation_id = al.id
       WHERE al.landlord_id = $1${extra}
       ORDER BY (al.status IN ('pending','confirmed','active')) DESC, al.created_at DESC, al.id DESC`, params);
  }

  /** One accepted application, with the listing, proven to belong to this landlord. */
  async acceptedApplication(landlordId, applicationId, client = null) {
    return this.db.one(`
      SELECT a.id, a.listing_id, a.applicant_id, a.status, a.move_in_date,
             a.agreed_rent_zar, a.quoted_rent_zar,
             l.landlord_id, l.title AS room_title, l.rent_zar
        FROM applications.application a
        JOIN listings.listing l ON l.id = a.listing_id
       WHERE l.landlord_id = $1 AND a.id = $2`, [landlordId, applicationId], client);
  }

  async liveAllocationForStudent(studentUserId, client = null) {
    return this.db.one(
      `SELECT id, ref, status FROM housing.allocation
        WHERE student_user_id = $1 AND status IN ('pending','confirmed','active')`,
      [studentUserId], client);
  }

  async insertAllocation(client, row) {
    return this.db.one(`
      INSERT INTO housing.allocation
        (application_id, student_user_id, landlord_id, listing_id, bed_id,
         move_in_on, move_out_on, rent_zar, deposit_zar, status, lease_id, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
      RETURNING *`,
    [row.applicationId, row.studentUserId, row.landlordId, row.listingId, row.bedId,
      row.moveInOn, row.moveOutOn || null, row.rentZar, row.depositZar || 0, row.status || 'pending',
      row.leaseId || null, row.createdBy], client);
  }

  async setAllocationStatus(client, allocationId, status, { moveOutOn = undefined } = {}) {
    return this.db.one(`
      UPDATE housing.allocation
         SET status = $2,
             move_out_on = CASE WHEN $3::date IS NULL THEN move_out_on ELSE $3::date END,
             updated_at = now()
       WHERE id = $1
      RETURNING *`,
    [allocationId, status, moveOutOn === undefined ? null : moveOutOn], client);
  }

  async addHistory(client, allocationId, { fromStatus, toStatus, reason = '', byUserId, snapshot = {} }) {
    return this.db.one(`
      INSERT INTO housing.allocation_history (allocation_id, from_status, to_status, reason, by_user_id, snapshot)
      VALUES ($1, $2, $3, $4, $5, $6::jsonb)
      RETURNING id`,
    [allocationId, fromStatus, toStatus, reason, byUserId, JSON.stringify(snapshot || {})], client);
  }

  async history(landlordId, allocationId) {
    return this.db.all(`
      SELECT h.*, u.full_name AS by_name
        FROM housing.allocation_history h
        JOIN housing.allocation al ON al.id = h.allocation_id
        LEFT JOIN account.users u ON u.id = h.by_user_id
       WHERE al.landlord_id = $1 AND h.allocation_id = $2
       ORDER BY h.at, h.id`, [landlordId, allocationId]);
  }

  async insertTransfer(client, row) {
    return this.db.one(`
      INSERT INTO housing.room_transfer
        (from_allocation_id, to_allocation_id, from_bed_id, to_bed_id, effective_on, reason, status, requested_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      RETURNING *`,
    [row.fromAllocationId, row.toAllocationId || null, row.fromBedId, row.toBedId,
      row.effectiveOn, row.reason, row.status || 'completed', row.requestedBy], client);
  }

  async linkTransferTo(client, transferId, toAllocationId) {
    return this.db.one(
      'UPDATE housing.room_transfer SET to_allocation_id = $2 WHERE id = $1 RETURNING id', [transferId, toAllocationId], client);
  }

  async transfers(landlordId, allocationId) {
    return this.db.all(`
      SELECT t.*, fb.number AS from_bed_number, tb.number AS to_bed_number,
             fl.title AS from_room, tl.title AS to_room
        FROM housing.room_transfer t
        JOIN housing.allocation al ON al.id = t.from_allocation_id
        JOIN listings.bed fb ON fb.id = t.from_bed_id
        JOIN listings.bed tb ON tb.id = t.to_bed_id
        JOIN listings.listing fl ON fl.id = fb.listing_id
        JOIN listings.listing tl ON tl.id = tb.listing_id
       WHERE al.landlord_id = $1 AND (t.from_allocation_id = $2 OR t.to_allocation_id = $2)
       ORDER BY t.created_at DESC`, [landlordId, allocationId]);
  }

  async insertCheckIn(client, row) {
    return this.db.one(`
      INSERT INTO housing.check_in
        (allocation_id, checked_in_on, verified_by, identity_method, condition_note, condition_rating,
         keys_issued, other_items, meter_readings)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
      RETURNING *`,
    [row.allocationId, row.checkedInOn, row.verifiedBy, row.identityMethod || 'sa_id',
      row.conditionNote || '', row.conditionRating || '', row.keysIssued || [],
      row.otherItems || [], JSON.stringify(row.meterReadings || {})], client);
  }

  async insertCheckOut(client, row) {
    return this.db.one(`
      INSERT INTO housing.check_out
        (allocation_id, checked_out_on, verified_by, condition_note, condition_rating,
         outstanding_issues, keys_returned, keys_missing, outstanding_charges_zar)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      RETURNING *`,
    [row.allocationId, row.checkedOutOn, row.verifiedBy, row.conditionNote || '',
      row.conditionRating || '', row.outstandingIssues || '', row.keysReturned || [],
      row.keysMissing || [], row.outstandingChargesZar || 0], client);
  }

  // ------------------------------------------------------------------ documents

  async documents(landlordId, allocationId) {
    return this.db.all(`
      SELECT d.*, u.full_name AS issued_by_name
        FROM housing.placement_document d
        JOIN housing.allocation al ON al.id = d.allocation_id
        LEFT JOIN account.users u ON u.id = d.issued_by
       WHERE al.landlord_id = $1 AND d.allocation_id = $2
       ORDER BY d.issued_at, d.id`, [landlordId, allocationId]);
  }

  async document(landlordId, documentId) {
    return this.db.one(`
      SELECT d.*
        FROM housing.placement_document d
        JOIN housing.allocation al ON al.id = d.allocation_id
       WHERE al.landlord_id = $1 AND d.id = $2`, [landlordId, documentId]);
  }

  async issueDocument(landlordId, allocationId, { kind, number, path, issuedBy }, client = null) {
    return this.db.one(`
      INSERT INTO housing.placement_document (allocation_id, kind, number, path, issued_by)
      SELECT al.id, $3, $4, $5, $6
        FROM housing.allocation al
       WHERE al.id = $2 AND al.landlord_id = $1
      ON CONFLICT (allocation_id, kind) DO NOTHING
      RETURNING id, kind, number, path, issued_at`, [landlordId, allocationId, kind, number, path, issuedBy], client);
  }

  // ------------------------------------------------------------- tenant reputation

  /**
   * A person's stays, wherever they were — the background a host reads before accepting them. Not
   * scoped to the signed-in landlord on purpose: the point of the feature is to see how a resident
   * behaved at *other* properties, so the row carries the property and room it happened in and
   * whether that stay has already been reviewed.
   */
  async staysForStudent(studentUserId) {
    return this.db.all(`
      SELECT al.id, al.ref, al.status, al.move_in_on, al.move_out_on, al.rent_zar,
             l.title AS room_title, l.room_number,
             p.name AS property_name, p.city AS property_city,
             co.condition_rating AS check_out_rating,
             (r.id IS NOT NULL) AS reviewed
        FROM housing.allocation al
        JOIN listings.listing l ON l.id = al.listing_id
        JOIN listings.property p ON p.id = l.property_id
        LEFT JOIN housing.check_out co ON co.allocation_id = al.id
        LEFT JOIN housing.tenant_review r ON r.allocation_id = al.id
       WHERE al.student_user_id = $1
       ORDER BY al.move_in_on DESC NULLS LAST, al.id DESC`, [studentUserId]);
  }

  /** Everything other hosts have said about a person, newest first, with the stay each verdict is about. */
  async reviewsForStudent(studentUserId) {
    return this.db.all(`
      SELECT r.id, r.rating, r.comment, r.created_at, r.allocation_id,
             u.full_name AS reviewer_name,
             al.ref, al.move_in_on, al.move_out_on,
             l.title AS room_title, l.room_number,
             p.name AS property_name, p.city AS property_city
        FROM housing.tenant_review r
        JOIN housing.allocation al ON al.id = r.allocation_id
        JOIN listings.listing l ON l.id = al.listing_id
        JOIN listings.property p ON p.id = l.property_id
        LEFT JOIN account.users u ON u.id = r.reviewer_id
       WHERE r.tenant_user_id = $1
       ORDER BY r.created_at DESC, r.id DESC`, [studentUserId]);
  }

  /** One review, one stay: the unique key is what makes a second submit a conflict, not a duplicate. */
  async insertReview({ allocationId, reviewerId, tenantUserId, rating, comment }, client = null) {
    return this.db.one(`
      INSERT INTO housing.tenant_review (allocation_id, reviewer_id, tenant_user_id, rating, comment)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING id, allocation_id, rating, comment, created_at`,
    [allocationId, reviewerId, tenantUserId, rating, comment], client);
  }

  // -------------------------------------------------------------------- summary

  /** The counts a housing overview reads — one query, so the cards cannot disagree. */
  async summary(landlordId) {
    return this.db.one(`
      SELECT
        (SELECT count(*)::int FROM listings.property WHERE landlord_id = $1) AS properties,
        (SELECT count(*)::int FROM listings.building b
           JOIN listings.property p ON p.id = b.property_id WHERE p.landlord_id = $1) AS buildings,
        (SELECT count(*)::int FROM listings.room_inventory r WHERE r.landlord_id = $1) AS rooms,
        (SELECT count(*)::int FROM housing.bed_state bs WHERE bs.landlord_id = $1) AS beds,
        (SELECT count(*)::int FROM housing.bed_state bs
           WHERE bs.landlord_id = $1 AND bs.state = 'available') AS available_beds,
        (SELECT count(*)::int FROM housing.bed_state bs
           WHERE bs.landlord_id = $1 AND bs.state = 'occupied') AS occupied_beds,
        (SELECT count(*)::int FROM housing.allocation al
           WHERE al.landlord_id = $1 AND al.status = 'pending') AS pending_allocations,
        (SELECT count(*)::int FROM housing.allocation al
           WHERE al.landlord_id = $1 AND al.status = 'confirmed') AS confirmed_allocations,
        (SELECT count(*)::int FROM housing.allocation al
           WHERE al.landlord_id = $1 AND al.status = 'active') AS tenants,
        (SELECT count(*)::int FROM applications.application a
           JOIN listings.listing l ON l.id = a.listing_id
          WHERE l.landlord_id = $1 AND a.status = 'accepted'
            AND NOT EXISTS (SELECT 1 FROM housing.allocation x
                             WHERE x.student_user_id = a.applicant_id
                               AND x.status IN ('pending','confirmed','active'))) AS awaiting_placement`,
      [landlordId]);
  }

  /** Pending allocations older than the hold window — what an overview calls "release these". */
  async staleHolds(landlordId, hours = 72) {
    return this.db.all(`
      SELECT al.id, al.ref, al.created_at, al.move_in_on,
             u.full_name AS tenant_name, l.title AS room_title, p.name AS property_name
        FROM housing.allocation al
        JOIN listings.listing l ON l.id = al.listing_id
        JOIN listings.property p ON p.id = l.property_id
        JOIN account.users u ON u.id = al.student_user_id
       WHERE al.landlord_id = $1 AND al.status = 'pending'
         AND al.created_at < now() - make_interval(hours => $2)
       ORDER BY al.created_at`, [landlordId, hours]);
  }
}

module.exports = { HousingRepository };
