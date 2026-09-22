'use strict';
const path = require('path');
const { HttpError } = require('../core/HttpError');
const { Logger } = require('../core/Logger');

/**
 * Photo business rules (CONTRACTS §7): max 8 per listing, <= 5 MB, jpg/png/webp only.
 * A row holds a storage key (`photos/<uuid>.jpg`), which is a path under
 * services/portal/storage on disk and a blob name in Azure, and every consumer is handed
 * the absolute URL the media backend publishes it at (§8.1).
 */
class PhotoService {
  constructor({ config, photos, photosRepo, listings }) {
    this.config = config;
    this.photos = photos;
    this.photosRepo = photosRepo;
    this.listings = listings;
  }

  async countForListing(landlordId, listingId) {
    return this.photosRepo.countForListing(landlordId, listingId);
  }

  /** Rows decorated with the public URL for <img src>. */
  async listForListing(landlordId, listingId) {
    const rows = await this.photosRepo.listForListing(landlordId, listingId);
    return rows.map((row) => ({ ...row, url: this.photos.publicUrl(row.path), filename: path.basename(row.path) }));
  }

  /**
   * @param {object} req express request with multipart body (req.files written to disk)
   * @returns {Promise<{created: Array, photos: Array, remaining: number}>}
   */
  async upload(landlordId, listingId, req) {
    const listing = await this.listings.find(landlordId, listingId);
    if (!listing) {
      await this.photos.discard(req.files || []);
      throw HttpError.notFound('You have no listing with that id');
    }
    const files = req.files || [];
    if (!files.length) throw HttpError.badRequest('Select at least one image to upload');

    const limit = this.config.uploads.maxPerListing;
    const existing = await this.countForListing(landlordId, listingId);
    if (existing + files.length > limit) {
      await this.photos.discard(files);
      throw HttpError.unprocessable(
        `A listing holds ${limit} photos — it has ${existing}, you sent ${files.length}`,
        { limit, existing, sent: files.length },
      );
    }

    let accepted;
    try {
      accepted = await this.photos.accept(files);
    } catch (err) {
      await this.photos.discard(files);
      throw err;
    }

    const created = [];
    try {
      for (const file of accepted) {
        const row = await this.photosRepo.insert(landlordId, listingId, file.key);
        if (!row) throw HttpError.unprocessable('Could not store the photo');
        created.push(row);
      }
    } catch (err) {
      await this.photos.rollback(accepted);
      throw err;
    }
    Logger.info(`photos uploaded listing=${listingId} n=${created.length}`);
    return {
      created,
      photos: await this.listForListing(landlordId, listingId),
      remaining: Math.max(0, limit - (existing + created.length)),
    };
  }

  /** Deletes the DB row, then the object the backend holds for it. */
  async remove(landlordId, photoId) {
    const photo = await this.photosRepo.findOwned(landlordId, photoId);
    if (!photo) throw HttpError.notFound('That photo is not yours');
    const removed = await this.photosRepo.delete(landlordId, photoId);
    if (!removed) throw HttpError.notFound('That photo is not yours');
    const unlinked = await this.photos.remove(removed.path);
    Logger.info(`photo ${photoId} deleted (stored object ${unlinked ? 'removed' : 'already gone'})`);
    return { id: removed.id, listing_id: removed.listing_id, path: removed.path, file_removed: unlinked };
  }
}

module.exports = { PhotoService };
