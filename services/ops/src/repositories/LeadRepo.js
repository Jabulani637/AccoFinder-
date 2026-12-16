'use strict';

/**
 * LeadRepo — the agency's recruitment book (ops.lead).
 *
 * A lead is pre-mandate supply: a landlord the agency is talking to. When the landlord
 * proposes a mandate and it becomes ACTIVE, the lead is linked to that property and
 * signed; what it has earned is read from ops.commission_statement for the linked
 * mandate at page time, never copied onto the row.
 */
class LeadRepo {
  constructor({ db }) {
    this.db = db;
  }

  // ------------------------------------------------------- who may recruit

  /** Agencies a staff person works for, excluding housekeepers (recruiting is a desk job). */
  activeAgenciesForStaff(userId) {
    return this.db.all(
      `SELECT a.*
         FROM ops.agency_member am
         JOIN ops.agency a ON a.id = am.agency_id
        WHERE am.user_id = $1 AND am.status = 'active' AND a.status = 'active'
          AND am.role IN ('manager','agent')
        ORDER BY a.name`,
      [userId],
    );
  }

  // ---------------------------------------------------------------- leads

  /** Sign linked leads whose mandate has since become active; called before listing. */
  autoSignLinked(agencyId) {
    return this.db.exec(
      `UPDATE ops.lead l
          SET stage = 'signed',
              signed_at = COALESCE(l.signed_at, now()),
              updated_at = now()
         FROM ops.mandate m
        WHERE l.agency_id = $1 AND l.mandate_id = m.id
          AND m.status = 'active'
          AND l.stage IN ('new','contacted','viewing')`,
      [agencyId],
    );
  }

  leadsForAgency(agencyId) {
    return this.db.all(
      `SELECT l.*,
              p.name AS linked_property_name,
              p.address AS linked_address,
              m.status AS mandate_status,
              m.fee_pct AS mandate_fee_pct,
              COALESCE(cs.commission_zar, 0) AS commission_zar,
              COALESCE(cs.agency_net_zar, 0) AS agency_net_zar,
              COALESCE(cs.months, 0) AS statement_months
         FROM ops.lead l
         LEFT JOIN listings.property p ON p.id = l.property_id
         LEFT JOIN ops.mandate m ON m.id = l.mandate_id
         LEFT JOIN LATERAL (
           SELECT SUM(c.commission_zar) AS commission_zar,
                  SUM(c.agency_net_zar) AS agency_net_zar,
                  COUNT(*) AS months
             FROM ops.commission_statement c
            WHERE c.mandate_id = l.mandate_id
         ) cs ON true
        WHERE l.agency_id = $1
        ORDER BY (l.stage = 'signed') DESC,
                 CASE l.stage WHEN 'viewing' THEN 0 WHEN 'contacted' THEN 1
                              WHEN 'new' THEN 2 WHEN 'lost' THEN 3 ELSE 4 END,
                 l.updated_at DESC`,
      [agencyId],
    );
  }

  leadById(id) {
    return this.db.one('SELECT * FROM ops.lead WHERE id = $1', [id]);
  }

  createLead({
    agencyId, createdBy, contactName, email, phone,
    propertyName, address, suburb, city, source, note,
  }) {
    return this.db.one(
      `INSERT INTO ops.lead
         (agency_id, created_by, contact_name, email, phone,
          property_name, address, suburb, city, source, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING *`,
      [agencyId, createdBy, contactName, email, phone,
        propertyName, address, suburb, city, source, note],
    );
  }

  /** Stage/note update, scoped to the agency that owns the lead. */
  updateLead(id, agencyId, { stage, note, lostReason }) {    return this.db.one(
      `UPDATE ops.lead
          SET stage = $3,
              note = $4,
              lost_reason = $5,
              last_contact_at = CASE WHEN $3 IN ('contacted','viewing') THEN now()
                                     ELSE last_contact_at END,
              signed_at = CASE WHEN $3 = 'signed' THEN COALESCE(signed_at, now())
                               WHEN $3 IN ('new','contacted','viewing') THEN NULL
                               ELSE signed_at END,
              updated_at = now()
        WHERE id = $1 AND agency_id = $2
        RETURNING *`,
      [id, agencyId, stage, note, lostReason],
    );
  }

  /** Attach the lead to a property this agency holds (or is proposed) a mandate for. */
  linkLead(id, agencyId, { propertyId, mandateId, sign }) {
    return this.db.one(
      `UPDATE ops.lead
          SET property_id = $3,
              mandate_id = $4,
              stage = CASE WHEN $5 THEN 'signed' ELSE stage END,
              signed_at = CASE WHEN $5 THEN COALESCE(signed_at, now()) ELSE signed_at END,
              updated_at = now()
        WHERE id = $1 AND agency_id = $2
        RETURNING *`,
      [id, agencyId, propertyId, mandateId, sign],
    );
  }

  /** The mandate a lead was linked through, for the signed-stage check. */
  mandateStatus(mandateId) {
    return this.db.one(
      'SELECT id, agency_id, status FROM ops.mandate WHERE id = $1',
      [mandateId],
    );
  }

  /** Property/mandate pairs this agency can link a lead to — proposed or active only. */
  linkableMandates(agencyId) {
    return this.db.all(
      `SELECT m.id AS mandate_id, m.status, m.fee_pct,
              p.id AS property_id, p.name AS property_name,
              p.address, p.suburb, p.city, p.landlord_id
         FROM ops.mandate m
         JOIN listings.property p ON p.id = m.property_id
        WHERE m.agency_id = $1 AND m.status IN ('proposed','active')
        ORDER BY (m.status = 'active') DESC, p.name`,
      [agencyId],
    );
  }

  /** The mandate that would justify this link, or null when the agency has none there. */
  mandateForLink(agencyId, propertyId) {
    return this.db.one(
      `SELECT m.id, m.status, m.fee_pct, p.name AS property_name
         FROM ops.mandate m
         JOIN listings.property p ON p.id = m.property_id
        WHERE m.agency_id = $1 AND m.property_id = $2
          AND m.status IN ('proposed','active')
        ORDER BY (m.status = 'active') DESC
        LIMIT 1`,
      [agencyId, propertyId],
    );
  }

  /** Pipeline totals per agency for the platform overview. */
  statsForAgency(agencyId) {
    return this.db.one(
      `SELECT count(*) AS leads,
              count(*) FILTER (WHERE stage = 'signed') AS signed,
              count(*) FILTER (WHERE stage = 'lost') AS lost
         FROM ops.lead WHERE agency_id = $1`,
      [agencyId],
    );
  }
}

module.exports = { LeadRepo };
