'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

/**
 * MediaStore — where a job photo's bytes live, for the provider desk.
 *
 * Same contract as the portal's store (core/Photos.js writes here, `request_photo.path` holds
 * the key), two deliberate differences:
 *
 *  - the root is `storage/media`, not the whole `storage` directory, because App mounts exactly
 *    this root. A document store built later goes somewhere else, so "we never mount the
 *    paperwork" (design R8) is a property of the layout rather than a rule someone must remember.
 *  - disk only. The desk publishes its own photos at `${selfUrl}/media`, so there is no storage
 *    origin to name; Config refuses a non-disk CF_MEDIA_BACKEND at boot.
 *
 * `key` is one string everywhere — the DB column, the path below this root — and `publicUrl` is
 * absolute, because §8.1 says a job's image URLs may be read by another service's page.
 */
class MediaStore {
  constructor(config) {
    this.config = config;
    this.backend = 'disk';
    this.root = path.resolve(config.uploads.storeRoot);
    this.publicBase = config.uploads.publicBase;
    // express.static gets a directory to mount before the first upload exists.
    fs.mkdirSync(path.join(this.root, config.uploads.dbPrefix), { recursive: true });
    fs.mkdirSync(config.uploads.stagingDir, { recursive: true });
  }

  /**
   * `job-photos/<uuid>.jpg` in every spelling a caller has used so far, or '' when the key tries
   * to walk up: re-homing it silently would store bytes under a name the row does not hold, which
   * is an unreachable photo rather than a refused request.
   */
  static normalizeKey(key) {
    const raw = String(key || '').trim().replace(/\\/g, '/');
    if (!raw) return '';
    const parts = raw.split('/').filter((part) => part && part !== '.');
    return parts.some((part) => part === '..') ? '' : parts.join('/');
  }

  /** Absolute URL for <img src>; CONTRACTS §8.1 asks for absolute so peers can render it. */
  publicUrl(key) {
    const clean = MediaStore.normalizeKey(key);
    return clean ? `${this.publicBase}/${clean}` : '';
  }

  /** Absolute path below the store root, or null when the key would escape it. */
  target(key) {
    const clean = MediaStore.normalizeKey(key);
    if (!clean) return null;
    const abs = path.join(this.root, clean);
    return abs.startsWith(this.root + path.sep) ? abs : null;
  }

  async put(sourceAbsPath, key) {
    const abs = this.target(key);
    if (!abs) throw new Error(`refused photo key: ${key}`);
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.copyFile(sourceAbsPath, abs);
    return { key: MediaStore.normalizeKey(key), url: this.publicUrl(key) };
  }

  async remove(key) {
    const abs = this.target(key);
    if (!abs) return false;
    try {
      await fsp.unlink(abs);
      return true;
    } catch (err) {
      return err.code !== 'ENOENT';
    }
  }

  describe() {
    return { backend: this.backend, url_base: this.publicBase, root: this.root };
  }

  async count() {
    const dir = path.join(this.root, this.config.uploads.dbPrefix);
    try { return (await fsp.readdir(dir)).length; } catch { return 0; }
  }
}

module.exports = { MediaStore };
