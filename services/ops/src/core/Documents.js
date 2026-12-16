'use strict';
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const multer = require('multer');
const { HttpError } = require('./HttpError');

/** What a compliance vault holds: certificates as PDFs or photos of the original. */
const KINDS = {
  pdf: { mime: 'application/pdf', header: [0x25, 0x50, 0x44, 0x46] },
  jpg: { mime: 'image/jpeg', header: [0xff, 0xd8, 0xff] },
  png: { mime: 'image/png', header: [0x89, 0x50, 0x4e, 0x47] },
  webp: { mime: 'image/webp', riff: 'RIFF', chunk: 'WEBP' },
};
const ACCEPTED_EXT = {
  pdf: 'pdf', jpg: 'jpg', jpeg: 'jpg', png: 'png', webp: 'webp',
};

/**
 * Documents — the compliance vault's byte pipeline. multer stages a file in `storage/staging`,
 * the magic bytes are checked (the extension and the browser's mime type are claims, not
 * evidence), and only then does the file move under this property's folder.
 */
class Documents {
  constructor({ config, logger }) {
    this.config = config;
    this.logger = logger;
    this.dir = path.join(config.storageDir, 'documents');
    this.staging = path.join(config.storageDir, 'staging');
    fs.mkdirSync(this.dir, { recursive: true });
    fs.mkdirSync(this.staging, { recursive: true });
  }

  static extensionOf(originalName) {
    return ACCEPTED_EXT[path.extname(String(originalName || '')).slice(1).toLowerCase()] || null;
  }

  /** Promise-returning multer handler for one file field (default `document`). */
  uploader(field = 'document') {
    const upload = multer({
      storage: multer.diskStorage({
        destination: (req, file, cb) => cb(null, this.staging),
        filename: (req, file, cb) => {
          const ext = Documents.extensionOf(file.originalname);
          if (!ext) return cb(HttpError.unsupported('Only PDF, JPG, PNG or WEBP files are accepted'));
          cb(null, `${crypto.randomUUID()}.${ext}`);
        },
      }),
      limits: { fileSize: this.config.documentMaxBytes, files: 1, fields: 12 },
    });
    const handler = upload.single(field);
    return (req, res) => new Promise((resolve, reject) => {
      handler(req, res, (err) => {
        if (!err) return resolve(req.file || null);
        if (err instanceof HttpError) return reject(err);
        if (err instanceof multer.MulterError) {
          if (err.code === 'LIMIT_FILE_SIZE') {
            const mb = Math.round(this.config.documentMaxBytes / (1024 * 1024));
            return reject(HttpError.tooLarge(`The file must be ${mb} MB or smaller`));
          }
          return reject(HttpError.badRequest('upload_rejected', 'That upload was rejected'));
        }
        this.logger.warn(`document upload error: ${err.message}`);
        return reject(HttpError.badRequest('upload_failed', 'Upload failed'));
      });
    });
  }

  static async sniff(absPath) {
    let handle;
    try {
      handle = await fsp.open(absPath, 'r');
      const buf = Buffer.alloc(16);
      const { bytesRead } = await handle.read(buf, 0, 16, 0);
      if (bytesRead < 4) return null;
      for (const [ext, spec] of Object.entries(KINDS)) {
        if (spec.header && spec.header.every((b, i) => buf[i] === b)) return ext;
        if (spec.riff && buf.subarray(0, 4).toString('latin1') === spec.riff
          && buf.subarray(8, 12).toString('latin1') === spec.chunk) return ext;
      }
      return null;
    } catch {
      return null;
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  static mimeOf(key) {
    const ext = path.extname(String(key)).slice(1).toLowerCase();
    const kind = Object.values(KINDS).find((k) => k.mime.endsWith(ext) || (ext === 'jpg' && k.mime === 'image/jpeg'));
    return kind ? kind.mime : 'application/octet-stream';
  }

  /** @returns {Promise<{key, originalName, mime, size}>} */
  async accept(file, propertyId) {
    if (!file) throw HttpError.badRequest('invalid_input', 'Choose the file to upload');
    try {
      const kind = await Documents.sniff(file.path);
      if (!kind || !file.size) {
        throw HttpError.unsupported(`“${file.originalname}” is not a readable PDF, JPG, PNG or WEBP file`);
      }
      const folder = path.join(this.dir, String(Number(propertyId) || 0));
      await fsp.mkdir(folder, { recursive: true });
      const filename = path.basename(file.path);
      const target = path.join(folder, filename);
      await fsp.rename(file.path, target);
      return {
        key: path.posix.join('documents', String(Number(propertyId) || 0), filename),
        originalName: String(file.originalname || filename).slice(0, 200),
        mime: KINDS[kind].mime,
        size: file.size,
      };
    } finally {
      await fsp.unlink(file.path).catch(() => {});
    }
  }

  /** Absolute path for a stored key, refusing anything that escapes the documents folder. */
  absolute(key) {
    const abs = path.resolve(this.config.storageDir, String(key || ''));
    const root = path.resolve(this.dir);
    if (!abs.startsWith(root + path.sep)) throw HttpError.notFound('document');
    return abs;
  }

  async remove(key) {
    try {
      await fsp.unlink(this.absolute(key));
    } catch (err) {
      if (err.code !== 'ENOENT') this.logger.warn(`document unlink failed for ${key}: ${err.message}`);
    }
  }
}

module.exports = { Documents };
