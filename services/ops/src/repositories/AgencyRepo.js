'use strict';

/**
 * AgencyRepo — agencies, their staff and the mandates that let them operate a property.
 *
 * Owns ops.agency, ops.agency_member and ops.mandate. The property itself stays owned by
 * the landlord in listings.property; a mandate is only the consent to operate it, joined
 * back to that table for the name and address the ops pages show.
 */
class AgencyRepo {
  constructor({ db }) {
    this.db = db;
  }

  // ---------------------------------------------------------------- agencies

  listAgencies() {
    return this.db.all(
      `SELECT a.*,
              (SELECT count(*) FROM ops.mandate m
                WHERE m.agency_id = a.id AND m.status = 'active') AS active_mandates,
              (SELECT count(*) FROM ops.agency_member am
                WHERE am.agency_id = a.id AND am.status = 'active') AS active_staff,
              (SELECT count(*) FROM ops.lead l
                WHERE l.agency_id = a.id) AS leads,
              (SELECT count(*) FROM ops.lead l
                WHERE l.agency_id = a.id AND l.stage = 'signed') AS signed_leads
         FROM ops.agency a
        ORDER BY a.is_platform DESC, a.status, a.name`,
    );
  }

  agencyById(id) {
    return this.db.one('SELECT * FROM ops.agency WHERE id = $1', [id]);
  }

  agenciesOwnedBy(userId) {
    return this.db.all(
      `SELECT * FROM ops.agency
        WHERE owner_user_id = $1
        ORDER BY (status = 'active') DESC, name`,
      [userId],
    );
  }

  agencyByToken(token) {
    return this.db.one(
      `SELECT * FROM ops.agency WHERE token = $1 AND owner_user_id IS NULL`,
      [token],
    );
  }

  createAgency({ name, regNo, email, feePct, token, createdBy }) {
    return this.db.one(
      `INSERT INTO ops.agency (name, reg_no, invited_email, fee_pct, token, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [name, regNo, email, feePct, token, createdBy],
    );
  }

  activateOwner(agencyId, userId) {
    return this.db.one(
      `UPDATE ops.agency
          SET owner_user_id = $2, token = NULL, owner_joined_at = now()
        WHERE id = $1 AND owner_user_id IS NULL
        RETURNING *`,
      [agencyId, userId],
    );
  }

  setStatus(agencyId, status) {
    return this.db.one(
      `UPDATE ops.agency
          SET status = $2,
              suspended_at = CASE WHEN $2 = 'suspended' THEN now() ELSE NULL END
        WHERE id = $1
        RETURNING *`,
      [agencyId, status],
    );
  }

  // ----------------------------------------------------------- agency staff

  membersOf(agencyId) {
    return this.db.all(
      `SELECT am.*, a.name AS agency_name
         FROM ops.agency_member am
         JOIN ops.agency a ON a.id = am.agency_id
        WHERE am.agency_id = $1
        ORDER BY am.status, am.full_name, am.email`,
      [agencyId],
    );
  }

  memberById(id) {
    return this.db.one(
      `SELECT am.*, a.name AS agency_name, a.owner_user_id, a.status AS agency_status
         FROM ops.agency_member am
         JOIN ops.agency a ON a.id = am.agency_id
        WHERE am.id = $1`,
      [id],
    );
  }

  memberByToken(token) {
    return this.db.one(
      `SELECT am.*, a.name AS agency_name, a.status AS agency_status
         FROM ops.agency_member am
         JOIN ops.agency a ON a.id = am.agency_id
        WHERE am.token = $1 AND am.status = 'invited'`,
      [token],
    );
  }

  upsertMemberInvite({ agencyId, email, fullName, role, token, invitedBy }) {
    return this.db.one(
      `INSERT INTO ops.agency_member (agency_id, email, full_name, role, status, token, invited_by, invited_at)
       VALUES ($1, $2, $3, $4, 'invited', $5, $6, now())
       ON CONFLICT (agency_id, email) DO UPDATE
         SET full_name = EXCLUDED.full_name,
             role = EXCLUDED.role,
             status = 'invited',
             token = EXCLUDED.token,
             user_id = NULL,
             invited_by = EXCLUDED.invited_by,
             invited_at = now(),
             accepted_at = NULL
       RETURNING *`,
      [agencyId, email, fullName, role, token, invitedBy],
    );
  }

  activateMember(id, userId) {
    return this.db.one(
      `UPDATE ops.agency_member
          SET user_id = $2, status = 'active', token = NULL, accepted_at = now()
        WHERE id = $1 AND status = 'invited'
        RETURNING *`,
      [id, userId],
    );
  }

  revokeMember(id) {
    return this.db.one(
      `UPDATE ops.agency_member
          SET status = 'revoked', token = NULL
        WHERE id = $1
        RETURNING *`,
      [id],
    );
  }

  // --------------------------------------------------------------- mandates

  mandatesForLandlord(landlordId) {
    return this.db.all(
      `SELECT m.*, p.name AS property_name, p.address, p.suburb, p.city,
              a.name AS agency_name, a.status AS agency_status, a.is_platform AS agency_platform
         FROM ops.mandate m
         JOIN listings.property p ON p.id = m.property_id
         JOIN ops.agency a ON a.id = m.agency_id
        WHERE p.landlord_id = $1
        ORDER BY p.name, (m.status = 'active') DESC, m.created_at DESC`,
      [landlordId],
    );
  }

  mandatesForAgency(agencyId) {
    return this.db.all(
      `SELECT m.*, p.name AS property_name, p.address, p.suburb, p.city, p.landlord_id
         FROM ops.mandate m
         JOIN listings.property p ON p.id = m.property_id
        WHERE m.agency_id = $1
        ORDER BY (m.status = 'proposed') DESC, (m.status = 'active') DESC, p.name`,
      [agencyId],
    );
  }

  /** Active properties an agency works — the rows MembershipService turns into scope. */
  mandatePropertiesForAgency(agencyId) {
    return this.db.all(
      `SELECT p.id, p.name, p.address, p.suburb, p.city, p.kind, p.landlord_id,
              m.id AS mandate_id, m.scope AS mandate_scope, m.fee_pct
         FROM ops.mandate m
         JOIN listings.property p ON p.id = m.property_id
         JOIN ops.agency a ON a.id = m.agency_id
        WHERE m.agency_id = $1 AND m.status = 'active' AND a.status = 'active'
        ORDER BY p.name`,
      [agencyId],
    );
  }

  /** Active properties a person reaches as agency staff (agency_member active). */
  mandatePropertiesForUser(userId) {
    return this.db.all(
      `SELECT p.id, p.name, p.address, p.suburb, p.city, p.kind, p.landlord_id,
              m.id AS mandate_id, m.scope AS mandate_scope, m.fee_pct,
              am.role AS agency_role
         FROM ops.agency_member am
         JOIN ops.agency a ON a.id = am.agency_id
         JOIN ops.mandate m ON m.agency_id = a.id AND m.status = 'active'
         JOIN listings.property p ON p.id = m.property_id
        WHERE am.user_id = $1 AND am.status = 'active' AND a.status = 'active'
        ORDER BY p.name`,
      [userId],
    );
  }

  /** The row plus the property's owner, so the service can prove the landlord proposal is his. */
  mandateById(id) {
    return this.db.one(
      `SELECT m.*, p.landlord_id, p.name AS property_name, a.owner_user_id, a.name AS agency_name,
                a.status AS agency_status
         FROM ops.mandate m
         JOIN listings.property p ON p.id = m.property_id
         JOIN ops.agency a ON a.id = m.agency_id
        WHERE m.id = $1`,
      [id],
    );
  }

  proposeMandate({ propertyId, agencyId, scope, feePct, note, proposedBy }) {
    return this.db.one(
      `INSERT INTO ops.mandate (property_id, agency_id, scope, fee_pct, note, proposed_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (property_id, agency_id) WHERE status = 'proposed' DO UPDATE
         SET scope = EXCLUDED.scope,
             fee_pct = EXCLUDED.fee_pct,
             note = EXCLUDED.note,
             proposed_by = EXCLUDED.proposed_by,
             created_at = now()
       RETURNING *`,
      [propertyId, agencyId, scope, feePct, note, proposedBy],
    );
  }

  /** A mandate to the built-in hosting agency is consented at birth: insert it ACTIVE. */
  autoAcceptMandate({ propertyId, agencyId, scope, feePct, note, proposedBy }) {
    return this.db.one(
      `INSERT INTO ops.mandate (property_id, agency_id, scope, fee_pct, note, status, proposed_by, decided_at)
       VALUES ($1, $2, $3, $4, $5, 'active', $6, now())
       RETURNING *`,
      [propertyId, agencyId, scope, feePct, note, proposedBy],
    );
  }

  decideMandate(id, agencyId, status, userId) {
    return this.db.one(
      `UPDATE ops.mandate
          SET status = $3, decided_by = $4, decided_at = now()
        WHERE id = $1 AND agency_id = $2 AND status = 'proposed'
        RETURNING *`,
      [id, agencyId, status, userId],
    );
  }

  revokeMandate(id, landlordId, userId) {
    return this.db.one(
      `UPDATE ops.mandate m
          SET status = 'revoked', revoked_by = $3, revoked_at = now()
         FROM listings.property p
        WHERE m.id = $1 AND m.property_id = p.id AND p.landlord_id = $2
          AND m.status IN ('proposed','active')
        RETURNING m.*`,
      [id, landlordId, userId],
    );
  }

  activeMandateOfProperty(propertyId) {
    return this.db.one(
      `SELECT m.*, a.name AS agency_name
         FROM ops.mandate m
         JOIN ops.agency a ON a.id = m.agency_id
        WHERE m.property_id = $1 AND m.status = 'active'`,
      [propertyId],
    );
  }
}

module.exports = { AgencyRepo };
