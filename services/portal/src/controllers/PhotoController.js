'use strict';
const { Controller } = require('./Controller');
const { Http } = require('../core/Http');
const { HttpError } = require('../core/HttpError');

/** Photo endpoints (CONTRACTS §7): multipart upload + delete, both scoped to own listings. */
class PhotoController extends Controller {
  constructor(deps) {
    super(deps);
    /** Promise-returning multer handler: resolves with the files written to storage. */
    this.uploader = this.photos.uploader(this.config.uploads.maxPerListing);
  }

  /** POST /api/listings/:id/photos (JSON) and POST /listings/:id/photos (plain form fallback). */
  async upload(req, res) {
    const me = this.user(req);
    const listingId = Controller.requireId(req.params.id);
    const page = `/listings/${listingId}/photos`;
    let files = [];
    try {
      files = await this.uploader(req, res);
      req.files = files;
      const result = await this.photoService.upload(me.id, listingId, req);
      return this.done(req, res, {
        status: 201,
        message: `${result.created.length} photo${result.created.length === 1 ? '' : 's'} added`,
        redirect: page,
        json: {
          listing_id: String(listingId),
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

  /** DELETE /api/photos/:id and POST /photos/:id/delete (form fallback). */
  async destroy(req, res) {
    const me = this.user(req);
    const photoId = Controller.requireId(req.params.id);
    let removed = null;
    try {
      removed = await this.photoService.remove(me.id, photoId);
      const page = `/listings/${removed.listing_id}/photos`;
      const photos = await this.photoService.listForListing(me.id, removed.listing_id);
      return this.done(req, res, {
        message: 'Photo deleted',
        redirect: page,
        json: { deleted: true, id: String(photoId), listing_id: String(removed.listing_id), photos: photos.map((p) => this.#apiPhoto(p)) },
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: removed ? `/listings/${removed.listing_id}/photos` : '/listings' });
    }
  }

  /** GET /api/listings/:id/photos */
  async list(req, res) {
    const me = this.user(req);
    const listingId = Controller.requireId(req.params.id);
    const photos = await this.photoService.listForListing(me.id, listingId);
    Http.ok(res, { listing_id: String(listingId), photos: photos.map((p) => this.#apiPhoto(p)) });
  }

  #apiPhoto(photo) {
    return {
      id: String(photo.id),
      listing_id: String(photo.listing_id),
      path: photo.path,
      url: photo.url,
      position: photo.position,
      delete_url: `/api/photos/${photo.id}`,
    };
  }
}

module.exports = { PhotoController };
