'use strict';

/**
 * OrgRepo — who works here and which building they work in.
 *
 * Owns ops.member; reads listings.property / listings.listing for the room
 * inventory the owner already created in the landlord portal (a room IS a listing).
 * The account schema is never queried — names come from the identity API.
 */
class OrgRepo {
  constructor({ db }) {
    this.db = db;
  }

  propertiesOwnedBy(landlordId) {
    return this.db.all(
      `SELECT id, name, address, suburb, city, kind
         FROM listings.property
        WHERE landlord_id = $1
        ORDER BY name`,
      [landlordId],
    );
  }

  propertyById(id) {
    return this.db.one(
      'SELECT id, landlord_id, name, address, suburb, city, kind FROM listings.property WHERE id = $1',
      [id],
    );
  }

  activeMemberships(userId) {
    return this.db.all(
      `SELECT m.id, m.landlord_id, m.property_id, m.role, m.email, m.full_name,
              p.name AS property_name, p.address, p.suburb, p.city
         FROM ops.member m
         JOIN listings.property p ON p.id = m.property_id
        WHERE m.user_id = $1 AND m.status = 'active'
        ORDER BY p.name`,
      [userId],
    );
  }

  membersForLandlord(landlordId) {
    return this.db.all(
      `SELECT m.id, m.property_id, m.user_id, m.email, m.full_name, m.role, m.status, m.token,
              m.invited_at, m.accepted_at, m.invited_by,
              p.name AS property_name
         FROM ops.member m
         JOIN listings.property p ON p.id = m.property_id
        WHERE m.landlord_id = $1
        ORDER BY p.name, m.status, m.full_name, m.email`,
      [landlordId],
    );
  }

  memberById(id) {
    return this.db.one(
      `SELECT m.*, p.name AS property_name, p.landlord_id AS owner_id
         FROM ops.member m
         JOIN listings.property p ON p.id = m.property_id
        WHERE m.id = $1`,
      [id],
    );
  }

  memberByToken(token) {
    return this.db.one(
      `SELECT m.*, p.name AS property_name, p.landlord_id AS owner_id
         FROM ops.member m
         JOIN listings.property p ON p.id = m.property_id
        WHERE m.token = $1 AND m.status = 'invited'`,
      [token],
    );
  }

  /** Returns the (possibly re-invited) member row with its fresh token. */
  upsertInvite({ landlordId, propertyId, email, fullName, role, token, invitedBy }) {
    return this.db.one(
      `INSERT INTO ops.member (landlord_id, property_id, email, full_name, role, status, token, invited_by, invited_at)
       VALUES ($1, $2, $3, $4, $5, 'invited', $6, $7, now())
       ON CONFLICT (property_id, email) DO UPDATE
         SET full_name = EXCLUDED.full_name,
             role = EXCLUDED.role,
             status = 'invited',
             token = EXCLUDED.token,
             user_id = NULL,
             invited_by = EXCLUDED.invited_by,
             invited_at = now(),
             accepted_at = NULL
       RETURNING *`,
      [landlordId, propertyId, email, fullName, role, token, invitedBy],
    );
  }

  activate(memberId, userId) {
    return this.db.one(
      `UPDATE ops.member
          SET user_id = $2, status = 'active', token = NULL, accepted_at = now()
        WHERE id = $1 AND status = 'invited'
        RETURNING *`,
      [memberId, userId],
    );
  }

  revoke(memberId) {
    return this.db.one(
      `UPDATE ops.member
          SET status = 'revoked', token = NULL
        WHERE id = $1
        RETURNING *`,
      [memberId],
    );
  }

  roomsOf(propertyId) {
    return this.db.all(
      `SELECT id, title, rooms, bathrooms, capacity, rent_zar, status
         FROM listings.listing
        WHERE property_id = $1
        ORDER BY title`,
      [propertyId],
    );
  }
}

module.exports = { OrgRepo };
