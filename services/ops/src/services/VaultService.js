'use strict';
const { HttpError } = require('../core/HttpError');

const CATEGORIES = ['licence', 'certificate', 'insurance', 'staff', 'supplier', 'policy', 'tax', 'other'];

/**
 * VaultService — upload, list and retire the paperwork a guesthouse must be able to show:
 * licences, fire/electrical certificates, insurance, POPIA policy, supplier agreements.
 * Files are proved by their bytes before they are stored (Documents), and a failed row
 * insert removes the stored file so nothing orphans on disk.
 */
class VaultService {
  constructor({ documents, files, logger }) {
    this.documents = documents;
    this.files = files;
    this.logger = logger;
  }

  static text(value, max, field, { required = false } = {}) {
    const s = String(value || '').replace(/\s+/g, ' ').trim();
    if (required && !s) throw HttpError.badRequest('invalid_input', `${field} is required`);
    if (s.length > max) throw HttpError.badRequest('invalid_input', `${field} must be ${max} characters or fewer`);
    return s;
  }

  static date(value, field) {
    if (!value) return null;
    const s = String(value).slice(0, 10);
    const d = new Date(`${s}T00:00:00Z`);
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) {
      throw HttpError.badRequest('invalid_input', `${field} is not a real date`);
    }
    return s;
  }

  async list(scope, categoryInput) {
    const category = CATEGORIES.includes(categoryInput) ? categoryInput : '';
    const rows = await this.documents.list(scope.landlordId, scope.property.id, category, scope.seesOwnerWideDocs !== false);
    return {
      category,
      categories: CATEGORIES,
      rows: rows.map((r) => ({ ...r, days_left: r.days_left === null ? null : Number(r.days_left) })),
      counts: {
        total: rows.length,
        expired: rows.filter((r) => r.expired).length,
        expiring: rows.filter((r) => r.expiring).length,
      },
    };
  }

  async upload(scope, input, file, actorId) {
    const title = VaultService.text(input.title, 140, 'Title', { required: true });
    const category = CATEGORIES.includes(input.category) ? input.category : 'other';
    const issuer = VaultService.text(input.issuer, 120, 'Issuer');
    const reference = VaultService.text(input.reference, 120, 'Reference');
    const notes = VaultService.text(input.notes, 500, 'Notes');
    const issuedOn = VaultService.date(input.issued_on, 'Issued date');
    const expiresOn = VaultService.date(input.expires_on, 'Expiry date');
    if (issuedOn && expiresOn && expiresOn < issuedOn) {
      throw HttpError.badRequest('invalid_input', 'The expiry date cannot be before the issue date');
    }
    const ownerWide = scope.kind === 'owner' && String(input.owner_wide || '') === 'on';
    const propertyId = ownerWide ? null : scope.property.id;

    const stored = await this.files.accept(file, scope.property.id);
    try {
      const row = await this.documents.add({
        landlordId: scope.landlordId,
        propertyId,
        category,
        title,
        issuer,
        reference,
        issuedOn,
        expiresOn,
        key: stored.key,
        originalName: stored.originalName,
        mime: stored.mime,
        size: stored.size,
        notes,
        uploadedBy: actorId,
      });
      this.logger.info(`document added id=${row.id} ${category} property=${propertyId || 'owner'} by=${actorId}`);
      return row;
    } catch (err) {
      await this.files.remove(stored.key);
      throw err;
    }
  }

  async remove(scope, id) {
    const row = await this.documents.remove(scope.landlordId, scope.property.id, id, scope.seesOwnerWideDocs !== false);
    if (!row) throw HttpError.notFound('document');
    await this.files.remove(row.storage_key);
  }

  async open(scope, id) {
    const row = await this.documents.find(scope.landlordId, scope.property.id, id, scope.seesOwnerWideDocs !== false);
    if (!row) throw HttpError.notFound('document');
    return { row, path: this.files.absolute(row.storage_key) };
  }
}

module.exports = { VaultService, CATEGORIES };
