'use strict';
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const multer = require('multer');
const { HttpError } = require('./HttpError');
const { Logger } = require('./Logger');

/**
 * Listing photo plumbing (CONTRACTS §7): multer disk storage into services/portal/storage/photos
 * as {uuid}.{ext}, jpg/png/webp only, <= 5 MB, magic-byte sniffed after write (the browser
 * declared mime is not trusted), and relative `photos/<file>` paths for the DB.
 */
class Photos {
  static KINDS = {
    jpg: { mime: 'image/jpeg', exts: ['jpg', 'jpeg'], header: [0xff, 0xd8, 0xff] },
    png: { mime: 'image/png', exts: ['png'], header: [0x89, 0x50, 0x4e, 0x47] },
    webp: { mime: 'image/webp', exts: ['webp'], header: null, riff: 'RIFF', chunk: 'WEBP' },
  };

  constructor(config) {
    this.config = config;
    this.dir = config.paths.photos;
    this.mimeTypeByExt = new Map();
    for (const [kind, spec] of Object.entries(Photos.KINDS)) {
      for (const ext of spec.exts) this.mimeTypeByExt.set(ext, spec.mime);
      void kind;
    }
    this.ensureDir();
  }

  ensureDir() {
    fs.mkdirSync(this.dir, { recursive: true });
  }

  absolute(relativePath) {
    const rel = String(relativePath || '').replace(/^photos[\\/]/, '');
    const abs = path.join(this.dir, path.basename(rel));
    return abs.startsWith(path.resolve(this.dir)) ? abs : null;
  }

  /** DB-relative path, e.g. photos/9f1c….jpg */
  relativePath(filename) {
    return `${this.config.uploads.dbPrefix}/${filename}`;
  }

  /** Public URL for <img src> */
  publicUrl(relativePath) {
    const filename = path.basename(String(relativePath || ''));
    return filename ? `${this.config.uploads.publicPrefix}/${filename}` : null;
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

  /** multer middleware: field `photos`, up to `maxFiles` per request. */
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
    const allowed = new Set([...this.mimeTypeByExt.values()]);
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

  /** Verify content-type + size of freshly written files; unlink everything on any failure. */
  async accept(files) {
    const checked = [];
    for (const file of files) {
      const okSignature = await this.sniff(file.path);
      if (!okSignature || file.size > this.config.uploads.maxBytes || file.size === 0) {
        await this.removeAbsolute(file.path);
        throw HttpError.unsupported(`"${file.originalname}" is not a readable jpg/png/webp image`);
      }
      checked.push({ filename: file.filename, relative: this.relativePath(file.filename), size: file.size, mime: Photos.mimeTypeOf(file.filename) });
    }
    return checked;
  }

  async discard(files) {
    for (const file of files) {
      const target = typeof file === 'string' ? file : file.path;
      if (target) await this.removeAbsolute(target);
    }
  }

  static mimeTypeOf(filename) {
    const ext = path.extname(String(filename)).slice(1).toLowerCase();
    for (const spec of Object.values(Photos.KINDS)) if (spec.exts.includes(ext)) return spec.mime;
    return 'application/octet-stream';
  }

  async removeAbsolute(absPath) {
    if (!absPath) return false;
    try { await fsp.unlink(absPath); return true; }
    catch (err) {
      if (err.code === 'ENOENT') return false;
      Logger.warn('photo unlink failed', `${absPath}: ${err.message}`);
      return false;
    }
  }

  /** Delete a file referenced by a DB row. */
  async remove(relativePath) {
    return this.removeAbsolute(this.absolute(relativePath));
  }

  listStored() {
    try { return fs.readdirSync(this.dir); } catch { return []; }
  }
}

module.exports = { Photos };
