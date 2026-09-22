'use strict';
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const multer = require('multer');
const { HttpError } = require('./HttpError');
const { Logger } = require('./Logger');

/**
 * Listing photo pipeline (CONTRACTS §7): jpg/png/webp only, <= 5 MB, `{uuid}.{ext}` keys.
 *
 * multer lands the bytes in a staging directory, because nothing may reach the real store
 * until the file has been re-read and proved to be the image its own name claims — the
 * mime type the browser declared is not evidence. From there the bytes go to whichever
 * backend `CF_MEDIA_BACKEND` selected (core/MediaStore) and the DB keeps only the storage
 * key, so a photo uploaded on a VPS and one uploaded on Azure are rows of one shape.
 */
class Photos {
  static KINDS = {
    jpg: { mime: 'image/jpeg', exts: ['jpg', 'jpeg'], header: [0xff, 0xd8, 0xff] },
    png: { mime: 'image/png', exts: ['png'], header: [0x89, 0x50, 0x4e, 0x47] },
    webp: { mime: 'image/webp', exts: ['webp'], header: null, riff: 'RIFF', chunk: 'WEBP' },
  };

  /** @param {MediaStore} store where accepted bytes are written */
  constructor(config, store) {
    this.config = config;
    this.store = store;
    this.dir = config.uploads.staging;
    this.ensureDir();
  }

  ensureDir() {
    fs.mkdirSync(this.dir, { recursive: true });
  }

  /** Storage key for a staged filename — `photos/<uuid>.jpg`, i.e. the DB column value. */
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
    const allowed = new Set([...this.mimeTypeByExt().values()]);
    const upload = multer({
      storage,
      limits: { fileSize: this.config.uploads.maxBytes, files: maxFiles, fields: 10 },
      fileFilter: (req, file, cb) => {
        const ext = Photos.extensionOf(file.originalname, file.mimetype);
        if (!allowed.has(file.mimetype) || !ext) {
          return cb(HttpError.unsupported(`"${file.originalname}" is not a jpg, png or webp image`));
        }
        cb(null, true);
      },
    });
    const handler = upload.array(this.config.uploads.field, maxFiles);
    return (req, res) => new Promise((resolve, reject) => {
      handler(req, res, (err) => {
        if (!err) return resolve(req.files || []);
        reject(Photos.translateError(err, this.config.uploads));
      });
    });
  }

  mimeTypeByExt() {
    const map = new Map();
    for (const spec of Object.values(Photos.KINDS)) {
      for (const ext of spec.exts) map.set(ext, spec.mime);
    }
    return map;
  }

  static translateError(err, uploads) {
    if (err instanceof HttpError) return err;
    if (err instanceof multer.MulterError) {
      if (err.code === 'LIMIT_FILE_SIZE') return HttpError.tooLarge(`Each photo must be ${Math.round(uploads.maxBytes / 1024 / 1024)} MB or smaller`);
      if (err.code === 'LIMIT_UNEXPECTED_FILE' || err.code === 'LIMIT_FILE_COUNT') {
        return HttpError.unprocessable(`A listing holds a maximum of ${uploads.maxPerListing} photos`);
      }
      return HttpError.badRequest(`Upload rejected (${err.code})`);
    }
    Logger.warn('upload error', err.message);
    return HttpError.badRequest('Upload failed');
  }

  /** @returns {Promise<boolean>} true when the stored bytes really are that image type */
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
   * Verify and publish freshly staged files. Takes ownership of everything it is handed:
   * the staging copies are always removed, and anything that reached the store before a
   * later file failed is removed with it, so a rejected upload leaves nothing behind.
   *
   * @returns {Promise<Array<{key, url, size, mime}>>}
   */
  async accept(files) {
    const written = [];
    try {
      const accepted = [];
      for (const file of files) {
        const okSignature = await this.sniff(file.path);
        if (!okSignature || file.size > this.config.uploads.maxBytes || file.size === 0) {
          throw HttpError.unsupported(`"${file.originalname}" is not a readable jpg/png/webp image`);
        }
        const key = this.keyFor(file.filename);
        const put = await this.store.put(file.path, key);
        written.push(key);
        accepted.push({
          key,
          filename: file.filename,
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
      Logger.warn('photo rollback failed', `${key}: ${err.message}`);
    }
  }

  /** Drop staged copies that never reached the store. */
  async discard(files) {
    for (const file of files || []) {
      const target = typeof file === 'string' ? file : file.path;
      if (target) await Photos.unlink(target);
    }
  }

  static mimeTypeOf(filename) {
    const ext = path.extname(String(filename)).slice(1).toLowerCase();
    for (const spec of Object.values(Photos.KINDS)) if (spec.exts.includes(ext)) return spec.mime;
    return 'application/octet-stream';
  }

  static async unlink(absPath) {
    if (!absPath) return false;
    try { await fsp.unlink(absPath); return true; }
    catch (err) {
      if (err.code === 'ENOENT') return false;
      Logger.warn('staged photo unlink failed', `${absPath}: ${err.message}`);
      return false;
    }
  }

  /** Delete a stored photo referenced by a DB row. */
  async remove(key) {
    return this.store.remove(key);
  }

  /** How many files the backend holds, or null when only a network call could tell. */
  async storedCount() {
    return this.store.count();
  }
}

module.exports = { Photos };
