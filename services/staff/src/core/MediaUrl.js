'use strict';

/**
 * MediaUrl — listing photos are uploaded to and served by services/portal
 * (docs/CONTRACTS.md §7): files live under services/portal/storage/photos as
 * {uuid}.{ext}, the DB stores the relative path, and the portal exposes them at
 * /media/photos/... . Staff pages therefore point <img src> at the portal origin.
 *
 * Photos in the shared DB are only ever *displayed* here — staff never uploads.
 */
class MediaUrl {
  constructor(portalBaseUrl) {
    this.base = String(portalBaseUrl || '').replace(/\/+$/, '');
  }

  /**
   * @param {string} dbPath listings.listing_photo.path — 'photos/<uuid>.jpg'
   *                        (tolerates a bare '<uuid>.jpg' or an absolute URL)
   * @returns {string} e.g. http://portal.accofinder.localhost/media/photos/<uuid>.jpg
   */
  photo(dbPath) {
    const raw = String(dbPath || '').trim();
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw)) return raw;
    const cleaned = raw.replace(/^\/+/, '');
    // DB paths are already 'photos/...' per schema comment; avoid doubling it.
    const relative = /^photos\//i.test(cleaned) ? cleaned : `photos/${cleaned}`;
    return `${this.base}/media/${relative}`;
  }
}

module.exports = { MediaUrl };
