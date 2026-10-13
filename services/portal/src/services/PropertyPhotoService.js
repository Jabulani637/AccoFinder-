'use strict';
const path = require('path');
const { HttpError } = require('../core/HttpError');
const { Logger } = require('../core/Logger');

/**
 * The building's shared gallery (L2's `shared for this property` band): the same rules as a unit's
 * photos — the cap is the one `Config.js:124-126` already sets for a listing, the media pipeline is
 * the one `core/Photos` already runs (sniff, stage, publish, roll back) — against a different parent
 * table. No second cap and no second env key: a landlord who is told "8 photos" on one page must not
 * meet a different number on the next (4-build-plan.md P3, "photo cap inherited from Config.js").
 */
class PropertyPhotoService {
  constructor({ config, photos, propertyPhotos, properties }) {
    this.config = config;
    this.photos = photos;
    this.propertyPhotos = propertyPhotos;
    this.properties = properties;
  }

  async countForProperty(landlordId, propertyId) {
    return this.propertyPhotos.countForProperty(landlordId, propertyId);
  }

  /** Rows decorated with the public URL an <img src> can load. */
  async listForProperty(landlordId, propertyId) {
    const rows = await this.propertyPhotos.listForProperty(landlordId, propertyId);
    return rows.map((row) => ({ ...row, url: this.photos.publicUrl(row.path), filename: path.basename(row.path) }));
  }

  /**
   * The gallery the way an interface asks for it: a building that is not this landlord's is the same
   * 404 POST and DELETE give. An empty 200 would let L2 or the app say "no shared photos yet" about
   * somebody else's address, which reads as a portfolio rather than as a refused read.
   */
  async gallery(landlordId, propertyId) {
    const building = await this.properties.bare(landlordId, propertyId);
    if (!building) throw HttpError.notFound('You have no property with that id');
    return this.listForProperty(landlordId, propertyId);
  }

  /**
   * @returns {Promise<{created: Array, photos: Array, remaining: number}>}
   * @throws {HttpError} 404 when the building is not this landlord's, 422 when the cap would break
   */
  async upload(landlordId, propertyId, req) {
    const building = await this.properties.bare(landlordId, propertyId);
    if (!building) {
      await this.photos.discard(req.files || []);
      throw HttpError.notFound('You have no property with that id');
    }
    const files = req.files || [];
    if (!files.length) throw HttpError.badRequest('Select at least one image to upload');

    const limit = this.config.uploads.maxPerListing;
    const existing = await this.countForProperty(landlordId, propertyId);
    if (existing + files.length > limit) {
      await this.photos.discard(files);
      throw HttpError.unprocessable(
        `A property holds ${limit} photos — “${building.name}” has ${existing}, you sent ${files.length}`,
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
        const row = await this.propertyPhotos.insert(landlordId, propertyId, file.key);
        if (!row) throw HttpError.unprocessable('Could not store the photo');
        created.push(row);
      }
    } catch (err) {
      await this.photos.rollback(accepted);
      throw err;
    }
    Logger.info(`property photos uploaded property=${propertyId} n=${created.length}`);
    return {
      created,
      photos: await this.listForProperty(landlordId, propertyId),
      remaining: Math.max(0, limit - (existing + created.length)),
    };
  }

  /** Deletes the row, then the object the backend holds for it. */
  async remove(landlordId, photoId) {
    const photo = await this.propertyPhotos.findOwned(landlordId, photoId);
    if (!photo) throw HttpError.notFound('That photo is not yours');
    const removed = await this.propertyPhotos.delete(landlordId, photoId);
    if (!removed) throw HttpError.notFound('That photo is not yours');
    const unlinked = await this.photos.remove(removed.path);
    Logger.info(`property photo ${photoId} deleted (stored object ${unlinked ? 'removed' : 'already gone'})`);
    return { id: removed.id, property_id: removed.property_id, path: removed.path, file_removed: unlinked };
  }
}

module.exports = { PropertyPhotoService };
