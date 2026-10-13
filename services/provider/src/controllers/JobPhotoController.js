'use strict';
const { JobService } = require('../services/JobService');

/**
 * JobPhotoController — the evidence on a job (design V3's new card):
 *
 *   GET    /api/jobs/:id/photos              the strip, the cap, and whether the window is open
 *   POST   /api/jobs/:id/photos              multipart, field `photos` (R5's window, R7's caps)
 *   DELETE /api/jobs/:id/photos/:photoId     the uploader only, inside the same window (R6)
 *
 * Reads are plain apiGuard; the two writes are writeGuard, so a cross-site <form> post is refused
 * before multer opens a file. multer stages the bytes here and the service owns what happens to
 * them — anything still staged after a refusal is discarded on the way out, so a rejected upload
 * cannot litter the staging directory.
 */
class JobPhotoController {
  constructor({ jobPhotos, photos, config }) {
    this.jobPhotos = jobPhotos;
    this.photos = photos;
    this.config = config;
    /** Promise-returning multer handler: resolves with the files it staged for this request. */
    this.uploader = photos.uploader(config.uploads.maxPerJob);
    this.apiList = this.apiList.bind(this);
    this.apiAdd = this.apiAdd.bind(this);
    this.apiRemove = this.apiRemove.bind(this);
  }

  /** The same "who is asking" rule every other provider write uses (JobService.toId). */
  me(req) {
    return JobService.toId(req.user);
  }

  /** GET /api/jobs/:id/photos */
  async apiList(req, res, next) {
    try {
      res.json(await this.jobPhotos.gallery(this.me(req), req.params.id));
    } catch (err) {
      next(err);
    }
  }

  /** POST /api/jobs/:id/photos — multipart `photos`, one or several files. */
  async apiAdd(req, res, next) {
    const providerId = this.me(req);
    let files = [];
    try {
      files = await this.uploader(req, res);
      const out = await this.jobPhotos.add(providerId, req.params.id, files);
      res.status(201).json({
        ok: true,
        ...out,
        message: `${out.created} photo${out.created === 1 ? '' : 's'} added`,
      });
    } catch (err) {
      await this.photos.discard(files).catch(() => {});
      next(err);
    }
  }

  /** DELETE /api/jobs/:id/photos/:photoId */
  async apiRemove(req, res, next) {
    try {
      const out = await this.jobPhotos.remove(this.me(req), req.params.photoId);
      res.json({ ok: true, ...out, message: 'Photo removed from this job.' });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = { JobPhotoController };
