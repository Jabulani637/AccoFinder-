'use strict';
const { Controller } = require('./Controller');
const { Http } = require('../core/Http');

/**
 * The building's shared gallery endpoints (L2's `shared for this property` band).
 *
 * One photo is deleted by its own id on a namespaced path — `/api/property-photos/:id`, not the
 * `/api/photos/:id` a unit's photo uses — because `listing_photo` and `property_photo` are two tables
 * with two identity sequences, so the same number can name a unit's kitchen and somebody's gate. A
 * flat route would have to guess which table it meant.
 */
class PropertyPhotoController extends Controller {
  constructor(deps) {
    super(deps);
    /** Promise-returning multer handler: resolves with the files written to storage. */
    this.uploader = this.photos.uploader(this.config.uploads.maxPerListing);
  }

  /** POST /api/properties/:id/photos (JSON) and POST /properties/:id/photos (plain form fallback). */
  async upload(req, res) {
    const me = this.user(req);
    const propertyId = Controller.requireId(req.params.id);
    const page = `/properties/${propertyId}`;
    let files = [];
    try {
      files = await this.uploader(req, res);
      req.files = files;
      const result = await this.propertyPhotoService.upload(me.id, propertyId, req);
      return this.done(req, res, {
        status: 201,
        message: `${result.created.length} photo${result.created.length === 1 ? '' : 's'} added to this property`,
        redirect: page,
        json: {
          property_id: String(propertyId),
          created: result.created.map((p) => ({ id: String(p.id), path: p.path, position: p.position })),
          photos: result.photos.map((p) => this.#apiPhoto(p)),
          remaining: result.remaining,
        },
      });
    } catch (err) {
      await this.photos.discard(files).catch(() => {});
      if (this.wantsJson(req)) throw err;
      return this.fail(req, res, err, { redirect: page });
    }
  }

  /** DELETE /api/property-photos/:id and POST /property-photos/:id/delete (form fallback). */
  async destroy(req, res) {
    const me = this.user(req);
    const photoId = Controller.requireId(req.params.id);
    let removed = null;
    try {
      removed = await this.propertyPhotoService.remove(me.id, photoId);
      const page = `/properties/${removed.property_id}`;
      const photos = await this.propertyPhotoService.listForProperty(me.id, removed.property_id);
      return this.done(req, res, {
        message: 'Photo deleted from this property',
        redirect: page,
        json: {
          deleted: true,
          id: String(photoId),
          property_id: String(removed.property_id),
          photos: photos.map((p) => this.#apiPhoto(p)),
        },
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: removed ? `/properties/${removed.property_id}` : '/properties' });
    }
  }

  /** GET /api/properties/:id/photos */
  async list(req, res) {
    const me = this.user(req);
    const propertyId = Controller.requireId(req.params.id);
    const photos = await this.propertyPhotoService.gallery(me.id, propertyId);
    Http.ok(res, {
      property_id: String(propertyId),
      limit: this.config.uploads.maxPerListing,
      remaining: Math.max(0, this.config.uploads.maxPerListing - photos.length),
      photos: photos.map((p) => this.#apiPhoto(p)),
    });
  }

  #apiPhoto(photo) {
    return {
      id: String(photo.id),
      property_id: String(photo.property_id),
      path: photo.path,
      url: photo.url,
      position: photo.position,
      delete_url: `/api/property-photos/${photo.id}`,
    };
  }
}

module.exports = { PropertyPhotoController };
