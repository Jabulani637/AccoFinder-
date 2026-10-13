'use strict';
const { HttpError } = require('../core/HttpError');
const { Validators } = require('../core/Validators');
const { ViewHelpers } = require('../core/ViewHelpers');

/**
 * JobPhotoService — photographic proof on a job, the thing that makes
 * `in_progress → completed` a decision a landlord can make from another room.
 *
 * Three rules own this file, and each is stated once here so no interface can drift from it:
 *
 *  - **R5, the window.** A photo may be added while the job is `in_progress`, or `completed` and
 *    not yet confirmed — and never before or after. `assigned` is too early (nothing has been
 *    fixed, and a staged photo is how a fake gets made); the landlord's confirmation is the end of
 *    the evidence trail, so a photo added afterwards is a different claim.
 *  - **R6, the owner.** Only `added_by` may delete, inside that same window. Nobody else — not
 *    staff, not the landlord: a landlord who is not convinced withholds confirmation, which is the
 *    move the state machine already gives them.
 *  - **R7, the caps.** `CF_MAX_JOB_PHOTOS` per job and `CF_MAX_PHOTO_BYTES` per file, read from
 *    config, never from a template, with the type proved by magic bytes in core/Photos.
 *
 * The window and ownership are also written into the SQL (`JobPhotoRepo`), because a landlord can
 * confirm a job between reading this page and pressing the button; a check that runs before the
 * statement would be a polite suggestion.
 */
class JobPhotoService {
  constructor({ config, photos, jobPhotos, identity = null, logger = null }) {
    this.config = config;
    this.photos = photos;
    this.jobPhotos = jobPhotos;
    this.identity = identity;
    this.logger = logger;
    this.fmt = new ViewHelpers(config);
  }

  static jobId(raw) {
    const id = Validators.positiveId(raw);
    if (!id) throw HttpError.notFound('No such job');
    return id;
  }

  /** R5 as one predicate, so the card and the refusal cannot disagree about what "open" means. */
  static windowOpen(job) {
    if (!job) return false;
    if (job.confirmed_at) return false;
    return job.status === 'in_progress' || job.status === 'completed';
  }

  /**
   * The one sentence this card needs, whichever way it is read. A server renders it so the desk,
   * the API and the app cannot drift into three versions of the same rule (design R7's "the UI can
   * say 6 already, delete one"), and because an empty window and a closed one look identical
   * without it — "we cannot" is not the same news as "you may not, any more".
   */
  evidenceNote(job, photoCount) {
    const limit = this.config.uploads.maxPerJob;
    if (!JobPhotoService.windowOpen(job)) {
      const status = String(job && job.status || '');
      if (status === 'confirmed' || (job && job.confirmed_at)) {
        return `The landlord confirmed this job on ${this.fmt.dateTime(job.confirmed_at)}. The record closed `
          + `${photoCount ? 'with the photos above' : 'with no photos'}.`;
      }
      if (status === 'assigned') {
        return 'You add photos after you accept the job — a picture of work not yet done is not evidence.';
      }
      return 'This job is not in the evidence window (in progress, or complete and waiting on the landlord), so nothing can be added.';
    }
    if (!photoCount) {
      return 'No photos yet. A picture of what you found and what you left is how a landlord confirms from another room.';
    }
    if (photoCount >= limit) {
      return `All ${limit} photo slots on this job are used — delete one to replace a photo.`;
    }
    return '';
  }

  /** Rows decorated the way an interface needs them: an absolute URL, a caption, a delete rule. */
  async #decorate(providerId, rows, windowOpen) {
    const ids = rows.map((r) => r.added_by);
    const cards = this.identity ? await this.identity.users(ids) : new Map();
    return rows.map((row) => ({
      id: String(row.id),
      request_id: String(row.request_id),
      path: row.path,
      position: row.position,
      url: this.photos.publicUrl(row.path),
      added_by: String(row.added_by),
      added_by_name: this.identity
        ? this.identity.displayName(cards.get(String(row.added_by)), row.added_by)
        : `User #${row.added_by}`,
      added_at: row.created_at,
      /** Formatted once, here, so no interface re-invents the timestamp's shape. */
      added_at_label: this.fmt.dateTime(row.created_at),
      /** R6: the button belongs to the uploader alone, and R5 says when even they lose it. */
      can_delete: Boolean(windowOpen) && String(row.added_by) === String(providerId),
      delete_url: `/api/jobs/${row.request_id}/photos/${row.id}`,
    }));
  }

  /**
   * One shape for every evidence response, so the desk page, the API and the app read the same
   * fields — and so a cap or a sentence is only ever named in one place (config, per R7).
   */
  async #payload(providerId, job, rows) {
    const limit = this.config.uploads.maxPerJob;
    const open = JobPhotoService.windowOpen(job);
    const remaining = Math.max(0, limit - rows.length);
    return {
      status: job ? job.status : '',
      limit,
      remaining,
      window_open: open,
      count_label: `${rows.length} of ${limit} · jpg, png or webp · ${this.fmt.megabytes(this.config.uploads.maxBytes)} each`,
      add_label: open && remaining > 0
        ? (remaining === 1 ? 'Add the last photo' : `Add up to ${remaining} photos`)
        : '',
      note: this.evidenceNote(job, rows.length),
      photos: await this.#decorate(providerId, rows, open),
    };
  }

  // -------------------------------------------------------------------- reads

  /** GET /api/jobs/:id/photos — the strip, the cap, and whether it is still open. */
  async gallery(providerId, rawJobId) {
    const jobId = JobPhotoService.jobId(rawJobId);
    const job = await this.jobPhotos.jobState({ providerId, jobId });
    if (!job) throw HttpError.notFound('That job is not on your list');
    const rows = await this.jobPhotos.listForJob({ providerId, jobId });
    return { job_id: String(jobId), ...(await this.#payload(providerId, job, rows)) };
  }

  /** The same payload the desk page renders, for JobService.detail to embed. */
  async forJobPage(providerId, job) {
    const rows = await this.jobPhotos.listForJob({ providerId, jobId: job.id });
    return this.#payload(providerId, job, rows);
  }

  // ----------------------------------------------------------------- writes

  /**
   * POST /api/jobs/:id/photos (multipart, field `photos`).
   * @param {Array} files what multer staged — the caller owns the staging, this method eats it.
   */
  async add(providerId, rawJobId, files) {
    const jobId = JobPhotoService.jobId(rawJobId);
    const list = Array.isArray(files) ? files : [files].filter(Boolean);
    if (!list.length) throw HttpError.badRequest('no_photo_selected', 'Select an image to upload');

    const job = await this.jobPhotos.jobState({ providerId, jobId });
    if (!job) {
      await this.photos.discard(list);
      throw HttpError.notFound('That job is not on your list');
    }
    if (!JobPhotoService.windowOpen(job)) {
      await this.photos.discard(list);
      throw HttpError.conflict(this.evidenceNote(job, await this.jobPhotos.countForJob({ providerId, jobId })));
    }

    const limit = this.config.uploads.maxPerJob;
    const existing = await this.jobPhotos.countForJob({ providerId, jobId });
    if (existing + list.length > limit) {
      await this.photos.discard(list);
      throw HttpError.unprocessable(
        `A job holds ${limit} photos — this one already has ${existing} and you sent ${list.length}.`,
        { limit, existing, sent: list.length }
      );
    }

    const accepted = await this.photos.accept(list);
    const created = [];
    try {
      for (const file of accepted) {
        // eslint-disable-next-line no-await-in-loop
        const row = await this.jobPhotos.insert({ providerId, jobId, path: file.key, addedBy: providerId });
        if (!row) throw HttpError.conflict('The landlord closed this job while your photos were uploading — nothing was added.');
        created.push(row);
      }
    } catch (err) {
      await this.photos.rollback(accepted);
      throw err;
    }

    if (this.logger) {
      this.logger.info(`job #${jobId} photos added=${created.length} provider=${providerId}`);
    }
    const rows = await this.jobPhotos.listForJob({ providerId, jobId });
    return {
      created: created.length,
      job_id: String(jobId),
      ...(await this.#payload(providerId, job, rows)),
    };
  }

  /**
   * DELETE /api/jobs/:id/photos/:photoId — R6 then R5. The refusal is named from a second read,
   * because one 0-row statement cannot tell "not yours" from "too late" and a provider who is
   * blocked deserves to know which rule stopped them. The row's own job decides the window, so the
   * job segment of the path is only where the press came from.
   */
  async remove(providerId, rawPhotoId) {
    const photoId = Validators.positiveId(rawPhotoId);
    if (!photoId) throw HttpError.notFound('No such photo');

    const removed = await this.jobPhotos.delete({ providerId, photoId });
    if (!removed) {
      const photo = await this.jobPhotos.findOnMyJob({ providerId, photoId });
      if (!photo) throw HttpError.notFound('That photo is not on one of your jobs');
      if (String(photo.added_by) !== String(providerId)) {
        throw new HttpError(403, 'not_your_photo', 'Only the provider who added a photo can delete it.');
      }
      const job = await this.jobPhotos.jobState({ providerId, jobId: photo.request_id });
      if (!job) throw HttpError.notFound('That job is not on your list');
      const count = await this.jobPhotos.countForJob({ providerId, jobId: photo.request_id });
      throw HttpError.conflict(this.evidenceNote(job, count));
    }

    // The row is gone: the bytes follow. A stored file whose row was deleted is not evidence of
    // anything, and an unlink that fails is logged rather than resurrected (`false` = already absent).
    const unlinked = await this.photos.remove(removed.path);
    if (this.logger) {
      this.logger.info(`job #${removed.request_id} photo ${removed.id} deleted provider=${providerId} `
        + `stored file ${unlinked ? 'removed' : 'already gone'}`);
    }
    const jobId = removed.request_id;
    const rows = await this.jobPhotos.listForJob({ providerId, jobId });
    const job = await this.jobPhotos.jobState({ providerId, jobId });
    return {
      deleted: String(removed.id),
      job_id: String(jobId),
      ...(await this.#payload(providerId, job, rows)),
    };
  }
}

module.exports = { JobPhotoService };
