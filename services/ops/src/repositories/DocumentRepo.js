'use strict';

/**
 * DocumentRepo — the compliance vault. A document belongs either to one property or to the
 * whole owner's account (`property_id IS NULL`, e.g. the business registration), so both are
 * visible from every property the owner works in.
 */
class DocumentRepo {
  constructor({ db }) {
    this.db = db;
  }

  static SELECT = `
    SELECT d.id, d.property_id, d.category, d.title, d.issuer, d.reference,
           d.issued_on, d.expires_on, d.storage_key, d.original_name, d.mime, d.size_bytes,
           d.notes, d.created_at,
           p.name AS property_name,
           (d.expires_on IS NOT NULL AND d.expires_on < CURRENT_DATE) AS expired,
           (d.expires_on IS NOT NULL AND d.expires_on >= CURRENT_DATE
              AND d.expires_on <= CURRENT_DATE + 30) AS expiring,
           (d.expires_on - CURRENT_DATE) AS days_left
      FROM ops.document d
      LEFT JOIN listings.property p ON p.id = d.property_id`;

  /**
   * @param {boolean} includeOwnerWide when false only this property's documents are
   *   visible; the owner-wide rows (property_id IS NULL) stay with the owner and a
   *   delegated agency, which never sees another person's company paperwork.
   */
  list(landlordId, propertyId, category, includeOwnerWide = true) {
    const params = [landlordId, propertyId];
    let where = includeOwnerWide
      ? 'WHERE d.landlord_id = $1 AND (d.property_id = $2 OR d.property_id IS NULL)'
      : 'WHERE d.landlord_id = $1 AND d.property_id = $2';
    if (category) {
      params.push(category);
      where += ' AND d.category = $3';
    }
    return this.db.all(
      `${DocumentRepo.SELECT} ${where}
        ORDER BY (d.expires_on IS NULL), d.expires_on, d.title`,
      params,
    );
  }

  find(landlordId, propertyId, id, includeOwnerWide = true) {
    const scope = includeOwnerWide ? '(d.property_id = $3 OR d.property_id IS NULL)' : 'd.property_id = $3';
    return this.db.one(
      `${DocumentRepo.SELECT}
        WHERE d.id = $1 AND d.landlord_id = $2 AND ${scope}`,
      [id, landlordId, propertyId],
    );
  }

  add(doc) {
    return this.db.one(
      `INSERT INTO ops.document
              (landlord_id, property_id, category, title, issuer, reference, issued_on,
               expires_on, storage_key, original_name, mime, size_bytes, notes, uploaded_by)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
        RETURNING id`,
      [
        doc.landlordId, doc.propertyId, doc.category, doc.title, doc.issuer, doc.reference,
        doc.issuedOn, doc.expiresOn, doc.key, doc.originalName, doc.mime, doc.size, doc.notes,
        doc.uploadedBy,
      ],
    );
  }

  remove(landlordId, propertyId, id, includeOwnerWide = true) {
    const scope = includeOwnerWide ? '(property_id = $3 OR property_id IS NULL)' : 'property_id = $3';
    return this.db.one(
      `DELETE FROM ops.document
        WHERE id = $1 AND landlord_id = $2 AND ${scope}
        RETURNING storage_key`,
      [id, landlordId, propertyId],
    );
  }
}

module.exports = { DocumentRepo };
