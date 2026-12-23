'use strict';
const crypto = require('crypto');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const multer = require('multer');
const { HttpError } = require('./HttpError');

/**
 * SigningFiles — the bytes behind an agreement, kept apart from the compliance vault on purpose.
 *
 * `core/Documents.js` files belong to a property: they are certificates and invoices that a host may
 * delete when the building leaves them. A signed lease is the opposite kind of object. It is evidence,
 * it outlives the listing, and it has to be readable by a party who is no longer a member of anything,
 * so it lives under its own root (`storage/agreements`) with its own folder per agreement and no shared
 * delete path. `Documents.remove()` cannot reach it, and a future "purge this property" button that walks
 * `storage/documents` will not touch it either.
 *
 * ## Why the file name is a digest
 *
 * `source-<12 hex of the sha256>.pdf` and `signed-<12 hex>.pdf`. Two reasons. Re-uploading the same
 * PDF twice costs nothing on disk, which matters when a host uploads, places thirty fields, and then
 * replaces the document — the old file is still referenced by an event row somebody may need to read.
 * And the name is a claim that can be checked: the desk prints the digest on the certificate page, so a
 * file whose name disagrees with its own bytes is a file that was altered outside this application.
 *
 * ## What it refuses
 *
 * Anything that is not a PDF, before it is stored (magic bytes, not the extension — see
 * `Documents.sniff` for the same rule). A key that escapes the agreements root. A file larger than
 * `CF_AGREEMENT_MAX_BYTES`. A signed lease is a legal artefact, so none of those are warnings.
 */
class SigningFiles {
  constructor({ config, logger = console }) {
    this.config = config;
    this.logger = logger;
    this.root = config.signingDir;
    this.staging = path.join(config.storageDir, 'staging');
    fs.mkdirSync(this.root, { recursive: true });
    fs.mkdirSync(this.staging, { recursive: true });
  }

  static isPdfBuffer(buffer) {
    return !!buffer && buffer.length > 1024
      && buffer[0] === 0x25 && buffer[1] === 0x50 && buffer[2] === 0x44 && buffer[3] === 0x46;
  }

  /** Promise-returning multer handler for a single PDF field. Staged, never trusted, until `accept`. */
  uploader(field = 'document') {
    const upload = multer({
      storage: multer.diskStorage({
        destination: (req, file, cb) => cb(null, this.staging),
        filename: (req, file, cb) => cb(null, `${crypto.randomUUID()}.upload`),
      }),
      limits: { fileSize: this.config.signingMaxBytes, files: 1, fields: 40 },
    });
    const handler = upload.single(field);
    return (req, res) => new Promise((resolve, reject) => {
      handler(req, res, (err) => {
        if (!err) return resolve(req.file || null);
        if (err instanceof HttpError) return reject(err);
        if (err instanceof multer.MulterError) {
          if (err.code === 'LIMIT_FILE_SIZE') {
            const mb = Math.round(this.config.signingMaxBytes / (1024 * 1024));
            return reject(HttpError.tooLarge(`The PDF must be ${mb} MB or smaller`));
          }
          return reject(HttpError.badRequest('upload_rejected', 'That upload was rejected'));
        }
        this.logger.warn(`agreement upload error: ${err.message}`);
        return reject(HttpError.badRequest('upload_failed', 'Upload failed'));
      });
    });
  }

  /** Folder an agreement's files live in, relative to the agreements root. */
  static folderOf(ownerId, agreementId) {
    const owner = String(Number(ownerId) || 0);
    const id = String(Number(agreementId) || 0);
    return path.posix.join(owner.slice(0, 3), id);
  }

  /**
   * Move a staged upload into an agreement's folder, named after its own digest.
   * @param {{path:string, originalname?:string, size?:number}|null} file
   * @param {{ownerId:number, agreementId:number, label?:string}} where
   * @returns {Promise<{key:string, sha256:string, size:number, originalName:string}>}
   */
  async acceptUpload(file, { ownerId, agreementId, label = 'source' }) {
    if (!file) throw HttpError.badRequest('invalid_input', 'Choose the PDF to attach');
    try {
      const buffer = await fsp.readFile(file.path);
      if (!SigningFiles.isPdfBuffer(buffer)) {
        throw HttpError.unsupported(`"${file.originalname || 'that file'}" is not a readable PDF document`);
      }
      return await this.put({ buffer, ownerId, agreementId, label, originalName: file.originalname });
    } finally {
      await fsp.unlink(file.path).catch(() => {});
    }
  }

  /**
   * Store bytes we generated ourselves (the template lease, the signed document, a drawn signature).
   * @returns {Promise<{key:string, sha256:string, size:number, originalName?:string}>}
   */
  async put({ buffer, ownerId, agreementId, label, originalName = '' }) {
    if (!buffer || !buffer.length) throw HttpError.badRequest('empty_file', 'There was nothing to store');
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const safeLabel = String(label || 'file').replace(/[^a-z0-9_-]/gi, '').slice(0, 24) || 'file';
    const folder = SigningFiles.folderOf(ownerId, agreementId);
    const abs = path.join(this.root, folder);
    await fsp.mkdir(abs, { recursive: true });
    const filename = `${safeLabel}-${sha256.slice(0, 12)}.pdf`;
    const key = path.posix.join(folder, filename);
    const target = path.join(this.root, key);
    // Same digest, same file: skip the write rather than leave two copies of one legal document.
    if (!fs.existsSync(target)) await fsp.writeFile(target, buffer);
    return { key, sha256, size: buffer.length, originalName: String(originalName || '').slice(0, 200) };
  }

  /** A drawn signature is a PNG, kept under its own label so a re-sign replaces it cleanly. */
  async putPng({ buffer, ownerId, agreementId, label }) {
    const isPng = buffer && buffer.length > 8
      && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
    if (!isPng) throw HttpError.unsupported('The signature image is not a readable PNG');
    const sha256 = crypto.createHash('sha256').update(buffer).digest('hex');
    const folder = SigningFiles.folderOf(ownerId, agreementId);
    const abs = path.join(this.root, folder);
    await fsp.mkdir(abs, { recursive: true });
    const key = path.posix.join(folder, `${String(label || 'signature').replace(/[^a-z0-9_-]/gi, '')}-${sha256.slice(0, 12)}.png`);
    await fsp.writeFile(path.join(this.root, key), buffer);
    return { key, sha256, size: buffer.length };
  }

  /** Absolute path for a stored key, refusing anything that escapes the agreements root. */
  absolute(key) {
    const abs = path.resolve(this.root, String(key || ''));
    const root = path.resolve(this.root);
    if (!abs.startsWith(root + path.sep)) throw HttpError.notFound('agreement file');
    return abs;
  }

  async read(key) {
    try {
      return await fsp.readFile(this.absolute(key));
    } catch (err) {
      if (err.code === 'ENOENT') throw HttpError.notFound('agreement file');
      throw err;
    }
  }

  exists(key) {
    try {
      return fs.existsSync(this.absolute(key));
    } catch {
      return false;
    }
  }

  async remove(key) {
    if (!key) return;
    try {
      await fsp.unlink(this.absolute(key));
    } catch (err) {
      if (err.code !== 'ENOENT') this.logger.warn(`agreement file unlink failed for ${key}: ${err.message}`);
    }
  }

  /**
   * Delete an agreement's whole folder. Only a void draft should ever reach this, and the caller decides
   * that — this class has no opinion about status, which is why it takes ids rather than a row.
   */
  async removeTree({ ownerId, agreementId }) {
    const abs = path.resolve(this.root, SigningFiles.folderOf(ownerId, agreementId));
    if (!abs.startsWith(path.resolve(this.root) + path.sep)) throw HttpError.forbidden('Refusing to delete outside the agreements folder');
    await fsp.rm(abs, { recursive: true, force: true });
  }
}

module.exports = { SigningFiles };
