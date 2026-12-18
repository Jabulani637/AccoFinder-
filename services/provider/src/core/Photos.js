'use strict';
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const multer = require('multer');
const { HttpError } = require('./HttpError');
const { ViewHelpers } = require('./ViewHelpers');

/**
 * Completion-photo pipeline (design R7), the same shape the portal runs for listing photos:
 * multer stages the bytes outside the published tree, the file is re-read and proved to be the
 * image its own name claims, and only then does it reach the store. A browser's declared mime
 * type and its `accept` attribute are not evidence — a text file named `.jpg` must not become
 * a job's proof of work.
 *
 * The 2026-12-18 issue thread widened this class in two ways, and both are here rather than in a
 * second pipeline because the thing being proved is the same: bytes are what they are.
 *  - `VIDEO_KINDS` and `classify()`: a tenant photographs a flooded ceiling and films the water
 *    falling. A video is proved the same way an image is — from its own header — and the per-class
 *    size cap is applied at the store step, because multer has one `fileSize` limit for the whole
 *    request and the honest number is the bigger one.
 *  - `prefix`: the key's first segment is a parameter now, so a report's media lands in
 *    `issue-media/` and a provider's completion evidence stays in `job-photos/`. Two directories
 *    is what lets a retention rule be written about one kind without touching the other.
 *
 * `accept()` takes ownership of everything it is handed: staging copies are always removed, and
 * anything that reached the store before a later file failed is removed with it, so a refused
 * upload leaves nothing behind.
 */
class Photos {
  static KINDS = {
    jpg: { mime: 'image/jpeg', exts: ['jpg', 'jpeg'], header: [0xff, 0xd8, 0xff] },
    png: { mime: 'image/png', exts: ['png'], header: [0x89, 0x50, 0x4e, 0x47] },
    webp: { mime: 'image/webp', exts: ['webp'], header: null, riff: 'RIFF', chunk: 'WEBP' },
  };

  /**
   * The three containers a phone camera actually produces. `brand` means "the four bytes at offset 4
   * say ftyp" (ISO-BMFF, which is what .mp4 and .m4v are), `ebml` means the Matroska/WebM doc header.
   * `mime` is decided per file for the MP4 family: offset 8 holds the major brand, and `qt  ` is a
   * QuickTime movie — same container shape, different codec assumptions in Safari, so it is not
   * labelled `video/mp4` just because the extension said .mov.
   */
  static VIDEO_KINDS = {
    mp4: { mime: 'video/mp4', exts: ['mp4', 'm4v'], brand: 'ftyp' },
    mov: { mime: 'video/quicktime', exts: ['mov'], brand: 'ftyp' },
    webm: { mime: 'video/webm', exts: ['webm'], ebml: [0x1a, 0x45, 0xdf, 0xa3] },
  };

  /** @param {MediaStore} store where accepted bytes are written */
  constructor(config, store, logger = null) {
    this.config = config;
    this.store = store;
    this.logger = logger;
    this.dir = config.uploads.stagingDir;
    /** The cap is one number; a refusal that re-formats it by hand is where it drifts. */
    this.fmt = new ViewHelpers(config);
    this.ensureDir();
  }

  /** The cap for one file of one class, from the one place both are configured. */
  capFor(kind) {
    return kind === 'video' ? this.config.uploads.maxVideoBytes : this.config.uploads.maxBytes;
  }

  /** The largest single file any uploader built here will accept — multer's one `fileSize` limit. */
  get maxUploadBytes() {
    return Math.max(this.config.uploads.maxBytes, this.config.uploads.maxVideoBytes);
  }

  /** What a page says about the caps, so no template writes a number the config does not hold. */
  capLabel({ videos = false } = {}) {
    const photo = this.fmt.megabytes(this.config.uploads.maxBytes);
    if (!videos) return `jpg, png or webp · ${photo} each`;
    return `photos ${this.config.uploads.maxPerJob} × ${photo}, video ${this.config.uploads.maxPerPostVideos} × `
      + `${this.fmt.megabytes(this.config.uploads.maxVideoBytes)}`;
  }

  /** The provider's Logger is per-instance; a pipeline that cannot name its writer stays quiet. */
  #log(level, msg, extra) {
    if (this.logger && typeof this.logger[level] === 'function') this.logger[level](msg, extra);
  }

  ensureDir() {
    fs.mkdirSync(this.dir, { recursive: true });
  }

  /**
   * Storage key for a staged filename — `job-photos/<uuid>.jpg`, the `request_photo.path` value,
   * or `issue-media/<uuid>.mp4` for a thread post. The extension is the one this class proved from
   * the header, never the one the browser sent.
   */
  keyFor(filename, prefix = this.config.uploads.dbPrefix) {
    return `${prefix}/${path.basename(String(filename || ''))}`;
  }

  /** Absolute URL for <img src> (§8.1); anything already absolute is passed through. */
  publicUrl(key) {
    const raw = String(key || '').trim();
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw)) return raw;
    return this.store.publicUrl(raw);
  }

  static extensionOf(originalName, mime, { videos = false } = {}) {
    const ext = path.extname(String(originalName || '')).slice(1).toLowerCase();
    // `application/octet-stream` is what a browser says when it does not know, which is ordinary for a
    // clip picked from a phone gallery. Treating it as "undeclared" lets the extension through the gate;
    // `classify()` is still the only thing that decides, and a wrong claim still dies there.
    const declared = !mime || mime === 'application/octet-stream' ? '' : String(mime).toLowerCase();
    if (Photos.KINDS.jpg.exts.includes(ext)) return ext;
    for (const spec of Object.values(Photos.KINDS)) {
      if (spec.exts.includes(ext) && (!declared || declared === spec.mime)) return ext;
    }
    if (videos) {
      for (const spec of Object.values(Photos.VIDEO_KINDS)) {
        if (spec.exts.includes(ext) && (!declared || declared === spec.mime)) return ext;
      }
      const byVideoMime = Object.values(Photos.VIDEO_KINDS).find((s) => s.mime === declared);
      if (byVideoMime) return byVideoMime.exts[0];
    }
    const byMime = Object.values(Photos.KINDS).find((s) => s.mime === declared);
    return byMime ? byMime.exts[0] : null;
  }

  /**
   * multer middleware: field `photos` (or `field`), up to `maxFiles` per request, into staging.
   * `videos: true` is what lets a phone's clip through the declared-type gate; the header proof in
   * `classify()` is still the thing that decides, so a `.mp4` that is really a script is refused here
   * as reliably as a `.jpg` that is really a text file ever was.
   */
  uploader(maxFiles, { videos = false, field = this.config.uploads.field } = {}) {
    const storage = multer.diskStorage({
      destination: (req, file, cb) => {
        try { this.ensureDir(); cb(null, this.dir); } catch (err) { cb(err); }
      },
      filename: (req, file, cb) => {
        const ext = Photos.extensionOf(file.originalname, file.mimetype, { videos });
        if (!ext) return cb(HttpError.unsupported(Photos.unsupportedText(videos)));
        cb(null, `${crypto.randomUUID()}.${ext}`);
      },
    });
    const allowed = Photos.declaredTypes({ videos });
    const upload = multer({
      storage,
      // One limit for every file in the request, so it is the bigger of the two caps. The per-class
      // number is applied in accept(), after the header has said which class the file belongs to.
      limits: { fileSize: this.maxUploadBytes, files: maxFiles, fields: 10 },
      fileFilter: (req, file, cb) => {
        const ext = Photos.extensionOf(file.originalname, file.mimetype, { videos });
        const declared = String(file.mimetype || '').toLowerCase();
        const silent = !declared || declared === 'application/octet-stream';
        if (!ext || (!allowed.has(declared) && !silent)) {
          return cb(HttpError.unsupported(
            `“${file.originalname}” is not accepted — ${Photos.unsupportedText(videos)}`
          ));
        }
        cb(null, true);
      },
    });
    const handler = upload.array(field, maxFiles);
    return (req, res) => new Promise((resolve, reject) => {
      handler(req, res, (err) => {
        // multer returns early on a request that is not multipart, which is how one route can
        // answer a JSON caller and a form with files: no files, no opinion, next().
        if (!err) return resolve(req.files || []);
        reject(this.translateError(err, { videos }));
      });
    });
  }

  static unsupportedText(videos = false) {
    return videos
      ? 'only jpg, png and webp images and mp4, mov or webm video are accepted'
      : 'only jpg, png and webp images are accepted';
  }

  static mimeTypeByExt({ videos = false } = {}) {
    const map = new Map();
    const groups = videos ? [Photos.KINDS, Photos.VIDEO_KINDS] : [Photos.KINDS];
    for (const group of groups) {
      for (const spec of Object.values(group)) {
        for (const ext of spec.exts) map.set(ext, spec.mime);
      }
    }
    return map;
  }

  /** The declared types the browser may name. Not proof — the gate on what IS, is `classify()`. */
  static declaredTypes({ videos = false } = {}) {
    return new Set(Photos.mimeTypeByExt({ videos }).values());
  }

  /** multer's codes are English sentences about buffers; a provider needs the cap and the size. */
  translateError(err, { videos = false } = {}) {
    const uploads = this.config.uploads;
    if (err instanceof HttpError) return err;
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        if (!videos) {
          return HttpError.tooLarge(`Each photo must be ${this.fmt.megabytes(uploads.maxBytes)} or smaller`);
        }
        return HttpError.tooLarge(
          `Photos must be ${this.fmt.megabytes(uploads.maxBytes)} or smaller and video must be `
          + `${this.fmt.megabytes(uploads.maxVideoBytes)} or smaller`
        );
      }
      if (err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT') {
        if (videos) {
          return HttpError.unprocessable(
            `A post carries a maximum of ${uploads.maxPerJob} photos and ${uploads.maxPerPostVideos} videos`
          );
        }
        return HttpError.unprocessable(`A job holds a maximum of ${uploads.maxPerJob} photos`);
      }
      return HttpError.badRequest('upload_rejected', `Upload rejected (${err.code})`);
    }
    this.#log('warn', `upload error: ${err.message}`);
    return HttpError.badRequest('upload_failed', 'Upload failed');
  }

  /**
   * Read the header and say what the bytes are.
   * @returns {Promise<{type:'photo'|'video', kind:string, mime:string}|null>} null when the file is
   *   neither of the accepted families, which is the same refusal `sniff()` has always made.
   */
  async classify(absPath) {
    let handle;
    try {
      handle = await fsp.open(absPath, 'r');
      const buf = Buffer.alloc(16);
      const { bytesRead } = await handle.read(buf, 0, 16, 0);
      if (bytesRead < 12) return null;
      for (const [kind, spec] of Object.entries(Photos.KINDS)) {
        if (spec.header && spec.header.every((byte, i) => buf[i] === byte)) return { type: 'photo', kind, mime: spec.mime };
        if (spec.riff && buf.subarray(0, 4).toString('latin1') === spec.riff
          && buf.subarray(8, 12).toString('latin1') === spec.chunk) return { type: 'photo', kind, mime: spec.mime };
      }
      for (const [kind, spec] of Object.entries(Photos.VIDEO_KINDS)) {
        if (spec.brand && buf.subarray(4, 8).toString('latin1') === spec.brand) {
          // The same ftyp header carries both MP4 and QuickTime; the major brand says which.
          const brand = buf.subarray(8, 12).toString('latin1');
          const mov = brand.trim() === 'qt';
          return {
            type: 'video',
            kind: mov ? 'mov' : (kind === 'mov' ? 'mp4' : kind),
            mime: mov ? Photos.VIDEO_KINDS.mov.mime : Photos.VIDEO_KINDS.mp4.mime,
          };
        }
        if (spec.ebml && spec.ebml.every((byte, i) => buf[i] === byte)) return { type: 'video', kind, mime: spec.mime };
      }
      return null;
    } catch (err) {
      this.#log('warn', `header read failed for ${absPath}: ${err.message}`);
      return null;
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  /** @returns {Promise<boolean>} true when the staged bytes really are one of the accepted image types */
  async sniff(absPath) {
    const kind = await this.classify(absPath);
    return Boolean(kind && kind.type === 'photo');
  }

  /**
   * Verify and publish freshly staged files.
   * @param {Array} files what multer staged
   * @param {{prefix?: string, videos?: boolean}} [options] `prefix` is the key's first segment —
   *        `job-photos` for a provider's completion evidence, `issue-media` for a thread post.
   * @returns {Promise<Array<{key,url,size,mime,type,kind}>>}
   */
  async accept(files, { prefix = this.config.uploads.dbPrefix, videos = false } = {}) {
    const written = [];
    try {
      const accepted = [];
      for (const file of files) {
        const proved = await this.classify(file.path);
        if (!proved || file.size === 0) {
          throw HttpError.unsupported(`“${file.originalname}” is not a readable ${videos ? 'image or video' : 'jpg/png/webp image'}`);
        }
        if (proved.type === 'video' && !videos) {
          throw HttpError.unsupported(`“${file.originalname}” is a video, and only images can be added here`);
        }
        const cap = this.capFor(proved.type);
        if (file.size > cap) {
          throw HttpError.tooLarge(
            `${proved.type === 'video' ? 'Video' : 'Each photo'} must be ${this.fmt.megabytes(cap)} or smaller — `
            + `“${file.originalname}” is ${this.fmt.megabytes(file.size)}`
          );
        }
        // Images keep the name multer staged them under, exactly as this pipeline always did. Video does
        // not: one `ftyp` header covers .mp4, .m4v and .mov, and the camera roll renames a QuickTime movie
        // freely, so a video is stored under the extension the HEADER earned (`<uuid>.mov` for a file a
        // phone called clip.mp4). Nobody reads these paths by hand; the mime column is what a response
        // header is built from.
        const stem = path.basename(String(file.filename), path.extname(String(file.filename))) || crypto.randomUUID();
        const key = proved.type === 'video' ? `${prefix}/${stem}.${proved.kind}` : this.keyFor(file.filename, prefix);
        const put = await this.store.put(file.path, key);
        written.push(key);
        accepted.push({
          key,
          url: put.url || this.publicUrl(key),
          size: file.size,
          // The proven mime, not the browser's declaration and not the extension's guess: a .mov that
          // header-sniffed as QuickTime must not be served to a browser as MP4.
          mime: proved.mime,
          type: proved.type,
          kind: proved.kind,
        });
      }
      return accepted;
    } catch (err) {
      for (const key of written) await this.#unsafelyRemove(key);
      throw err;
    } finally {
      await this.discard(files);
    }
  }

  /** Undo an accept() whose caller lost the next step (a failed DB insert). */
  async rollback(accepted) {
    for (const item of accepted || []) await this.#unsafelyRemove(item.key);
  }

  async #unsafelyRemove(key) {
    try {
      await this.store.remove(key);
    } catch (err) {
      this.#log('warn', `photo rollback failed for ${key}: ${err.message}`);
    }
  }

  /** Drop staged copies that never reached the store (a refusal before accept()). */
  async discard(files) {
    for (const file of files || []) {
      const target = typeof file === 'string' ? file : file.path;
      if (!target) continue;
      try { await fsp.unlink(target); }
      catch (err) {
        if (err.code !== 'ENOENT') this.#log('warn', `staged photo unlink failed for ${target}: ${err.message}`);
      }
    }
  }

  static mimeTypeOf(filename) {
    const ext = path.extname(String(filename)).slice(1).toLowerCase();
    return Photos.mimeTypeByExt({ videos: true }).get(ext) || 'application/octet-stream';
  }

  /** Delete a stored photo referenced by a DB row. */
  remove(key) {
    return this.store.remove(key);
  }

  async storedCount() {
    return this.store.count();
  }
}

module.exports = { Photos };
