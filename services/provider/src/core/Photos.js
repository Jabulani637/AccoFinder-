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

  /** The portal's Logger is per-instance; a pipeline that cannot name its writer stays quiet. */
  #log(level, msg, extra) {
    if (this.logger && typeof this.logger[level] === 'function') this.logger[level](msg, extra);
  }

  ensureDir() {
    fs.mkdirSync(this.dir, { recursive: true });
  }

  /** Storage key for a staged filename — `job-photos/<uuid>.jpg`, the `request_photo.path` value. */
  keyFor(filename) {
    return `${this.config.uploads.dbPrefix}/${path.basename(String(filename || ''))}`;
  }

  /** Absolute URL for <img src> (§8.1); anything already absolute is passed through. */
  publicUrl(key) {
    const raw = String(key || '').trim();
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw)) return raw;
    return this.store.publicUrl(raw);
  }

  static extensionOf(originalName, mime) {
    const ext = path.extname(String(originalName || '')).slice(1).toLowerCase();
    if (Photos.KINDS.jpg.exts.includes(ext)) return ext;
    for (const spec of Object.values(Photos.KINDS)) {
      if (spec.exts.includes(ext) && (!mime || mime === spec.mime)) return ext;
    }
    const byMime = Object.values(Photos.KINDS).find((s) => s.mime === mime);
    return byMime ? byMime.exts[0] : null;
  }

  /** multer middleware: field `photos`, up to `maxFiles` per request, into staging. */
  uploader(maxFiles) {
    const storage = multer.diskStorage({
      destination: (req, file, cb) => {
        try { this.ensureDir(); cb(null, this.dir); } catch (err) { cb(err); }
      },
      filename: (req, file, cb) => {
        const ext = Photos.extensionOf(file.originalname, file.mimetype);
        if (!ext) return cb(HttpError.unsupported('Only jpg, png and webp images are accepted'));
        cb(null, `${crypto.randomUUID()}.${ext}`);
      },
    });
    const allowed = new Set(Photos.mimeTypeByExt().values());
    const upload = multer({
      storage,
      limits: { fileSize: this.config.uploads.maxBytes, files: maxFiles, fields: 10 },
      fileFilter: (req, file, cb) => {
        const ext = Photos.extensionOf(file.originalname, file.mimetype);
        if (!allowed.has(file.mimetype) || !ext) {
          return cb(HttpError.unsupported(`“${file.originalname}” is not a jpg, png or webp image`));
        }
        cb(null, true);
      },
    });
    const handler = upload.array(this.config.uploads.field, maxFiles);
    return (req, res) => new Promise((resolve, reject) => {
      handler(req, res, (err) => {
        if (!err) return resolve(req.files || []);
        reject(this.translateError(err));
      });
    });
  }

  static mimeTypeByExt() {
    const map = new Map();
    for (const spec of Object.values(Photos.KINDS)) {
      for (const ext of spec.exts) map.set(ext, spec.mime);
    }
    return map;
  }

  /** multer's codes are English sentences about buffers; a provider needs the cap and the size. */
  translateError(err) {
    const uploads = this.config.uploads;
    if (err instanceof HttpError) return err;
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') {
        return HttpError.tooLarge(`Each photo must be ${this.fmt.megabytes(uploads.maxBytes)} or smaller`);
      }
      if (err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT') {
        return HttpError.unprocessable(`A job holds a maximum of ${uploads.maxPerJob} photos`);
      }
      return HttpError.badRequest('upload_rejected', `Upload rejected (${err.code})`);
    }
    this.#log('warn', `upload error: ${err.message}`);
    return HttpError.badRequest('upload_failed', 'Upload failed');
  }

  /** @returns {Promise<boolean>} true when the staged bytes really are one of the accepted image types */
  async sniff(absPath) {
    let handle;
    try {
      handle = await fsp.open(absPath, 'r');
      const buf = Buffer.alloc(16);
      const { bytesRead } = await handle.read(buf, 0, 16, 0);
      if (bytesRead < 12) return false;
      for (const spec of Object.values(Photos.KINDS)) {
        if (spec.header && spec.header.every((byte, i) => buf[i] === byte)) return true;
        if (spec.riff && buf.subarray(0, 4).toString('latin1') === spec.riff
          && buf.subarray(8, 12).toString('latin1') === spec.chunk) return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  /**
   * Verify and publish freshly staged files.
   * @returns {Promise<Array<{key, url, size, mime}>>}
   */
  async accept(files) {
    const written = [];
    try {
      const accepted = [];
      for (const file of files) {
        const okSignature = await this.sniff(file.path);
        if (!okSignature || file.size > this.config.uploads.maxBytes || file.size === 0) {
          throw HttpError.unsupported(`“${file.originalname}” is not a readable jpg/png/webp image`);
        }
        const key = this.keyFor(file.filename);
        const put = await this.store.put(file.path, key);
        written.push(key);
        accepted.push({
          key,
          url: put.url || this.publicUrl(key),
          size: file.size,
          mime: Photos.mimeTypeOf(file.filename),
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
    for (const spec of Object.values(Photos.KINDS)) if (spec.exts.includes(ext)) return spec.mime;
    return 'application/octet-stream';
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
