'use strict';

const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');

/**
 * MediaStore — where a listing photo's bytes actually live (CONTRACTS §7, DEPLOYMENT §1).
 *
 * The DB has always held a storage key (`photos/<uuid>.jpg`), never a host or a directory,
 * so the only thing that changes between a dev box and Azure is which of these two classes
 * portal builds at boot. Two rules keep that switch honest:
 *
 *  - `key` is the same string everywhere: the DB column, the blob name, and the path below
 *    the store root on disk. Nothing re-derives it from a filename.
 *  - `publicUrl(key)` is absolute, because §8.1 says a listing's image URLs are read by
 *    other services' pages, which cannot know this host. Disk and blob differ only in the
 *    configured base.
 *
 * Uploads are the one outbound call §9.1.2 does not cap at two seconds: a 5 MB photo is not
 * a page render, and like the Paystack client this waits on a consumer-facing action rather
 * than serving one. `CF_MEDIA_TIMEOUT_MS` bounds it, and a PUT is never repeated — the
 * landlord's browser retries an upload, a silent second attempt would not.
 */
class MediaStore {
  constructor(config) {
    this.config = config;
    this.publicBase = config.media.publicBase;
    this.timeoutMs = Math.max(1000, Number(config.media.timeoutMs) || 15000);
  }

  /** Absolute URL for <img src>; CONTRACTS §8.1 asks for absolute so peers can render it. */
  publicUrl(key) {
    const clean = MediaStore.normalizeKey(key);
    return clean ? `${this.publicBase}/${clean}` : '';
  }

  /**
   * `photos/<uuid>.jpg` in every spelling the DB or a caller has used so far, or '' when the
   * key tries to walk up: re-homing it silently would store bytes under a name the row does
   * not hold, which is an unreachable photo rather than a refused request.
   */
  static normalizeKey(key) {
    const raw = String(key || '').trim().replace(/\\/g, '/');
    if (!raw) return '';
    const parts = raw.split('/').filter((part) => part && part !== '.');
    return parts.some((part) => part === '..') ? '' : parts.join('/');
  }

  /** What /api/ready reports: which backend is live, and where its files are published. */
  describe() {
    return { backend: this.backend, url_base: this.publicBase };
  }

  /** File count, or null when only a network round trip could answer it. */
  async count() { return null; }

  /* eslint-disable no-unused-vars */
  async put(sourceAbsPath, key) { throw new Error('MediaStore.put not implemented'); }
  async remove(key) { throw new Error('MediaStore.remove not implemented'); }
  /* eslint-enable no-unused-vars */
}

/**
 * DiskMediaStore — the development and single-VPS default: files under
 * services/portal/storage/photos, published by this service at /media/photos (§7).
 */
class DiskMediaStore extends MediaStore {
  constructor(config) {
    super(config);
    this.backend = 'disk';
    this.root = config.paths.storage;
    // express.static gets a directory to mount before the first upload exists.
    fs.mkdirSync(path.join(this.root, config.uploads.dbPrefix), { recursive: true });
  }

  target(key) {
    const clean = MediaStore.normalizeKey(key);
    if (!clean) return null;
    const abs = path.join(this.root, clean);
    // The second guard, in case a future key form gets past normalizeKey.
    return abs.startsWith(path.resolve(this.root)) ? abs : null;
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

  /** Only this backend can answer "how many files are on the shelf" without a network call. */
  async count() {
    const dir = path.join(this.root, this.config.uploads.dbPrefix);
    try { return (await fsp.readdir(dir)).length; } catch { return 0; }
  }
}

/**
 * BlobMediaStore — Azure Blob over plain REST (DEPLOYMENT §1): no SDK, because this is a
 * four-dependency service and `@azure/storage-blob` is not one of them.
 *
 * Auth is a container-scoped service SAS handed over by the operator. Portal deliberately
 * does not sign requests with the account key: a shared-key StringToSign is a dozen
 * positional lines whose canonicalised resource also changes shape with the API version, so
 * a mistake in it stays invisible until the first real upload answers 403 — on production
 * day, in front of a landlord. A SAS is appended to the URL instead and there is no crypto
 * to get wrong. Mint one covering create/write/read/delete on the container, tied to a
 * stored access policy, so revoking it does not mean pulling a key out of every service.
 */
class BlobMediaStore extends MediaStore {
  constructor(config) {
    super(config);
    this.backend = 'blob';
    const { container, endpoint, sas } = config.media;
    this.endpoint = String(endpoint).replace(/\/+$/, '');
    this.container = String(container).replace(/^\/+|\/+$/g, '');
    this.sas = String(sas).replace(/^\?+/, '').replace(/&+$/, '');
  }

  /** Blob REST URL for a key, with the SAS token as its whole authorisation. */
  urlFor(key) {
    const clean = MediaStore.normalizeKey(key);
    // Without this, an empty key would address the container itself and a delete would
    // be aimed at every photo in it rather than at one.
    if (!clean) throw new Error(`refused photo key: ${key}`);
    return `${this.endpoint}/${this.container}/${encodeURIPath(clean)}?${this.sas}`;
  }

  async #send(method, key, headers, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await fetch(this.urlFor(key), { method, headers, body, signal: controller.signal });
      if (!response.ok) {
        const detail = (await response.text().catch(() => '')).slice(0, 200);
        throw new Error(`blob ${method} answered ${response.status}${detail ? `: ${detail}` : ''}`);
      }
      return response;
    } finally {
      clearTimeout(timer);
    }
  }

  async put(sourceAbsPath, key) {
    const body = await fsp.readFile(sourceAbsPath);
    const contentType = contentTypeOf(key);
    await this.#send('PUT', key, {
      'content-type': contentType,
      // Required on Put Blob. No x-ms-version: the request version is the SAS token's sv.
      'x-ms-blob-type': 'BlockBlob',
      // The type a browser and a CDN read back on every later GET of this blob.
      'x-ms-blob-content-type': contentType,
    }, body);
    return { key: MediaStore.normalizeKey(key), url: this.publicUrl(key), size: body.length };
  }

  async remove(key) {
    try {
      await this.#send('DELETE', key, {});
      return true;
    } catch (err) {
      // A row whose blob is already gone should still count as deleted.
      if (/answered 404/.test(err.message)) return false;
      throw err;
    }
  }

  describe() {
    return { ...super.describe(), container: this.container, endpoint: this.endpoint };
  }
}

/** A key keeps its extension, and the extension is the only thing that says the type. */
function contentTypeOf(key) {
  const ext = path.extname(MediaStore.normalizeKey(key)).slice(1).toLowerCase();
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  return 'image/jpeg';
}

/** `encodeURI` on a path: keeps the slashes, escapes anything a blob name may not carry. */
function encodeURIPath(value) {
  return value.split('/').map((segment) => encodeURIComponent(segment)).join('/');
}

/**
 * Pick the backend from config. `CF_MEDIA_BACKEND=blob` without a container or a SAS is a
 * misconfiguration, not a fallback: portal must say so at boot rather than quietly write a
 * landlord's photos onto a disk that an Azure instance will not keep.
 */
function buildMediaStore(config) {
  const wanted = String(config.media.backend || 'disk').toLowerCase();
  if (wanted === 'disk') return new DiskMediaStore(config);
  if (wanted !== 'blob') throw new Error(`CF_MEDIA_BACKEND "${wanted}" is not disk or blob`);
  const { endpoint, container, sas } = config.media;
  if (!endpoint || !container || !sas) {
    throw new Error('CF_MEDIA_BACKEND=blob needs CF_AZURE_BLOB_ENDPOINT, CF_AZURE_CONTAINER '
      + 'and CF_AZURE_BLOB_SAS (a container SAS covering create/write/read/delete)');
  }
  return new BlobMediaStore(config);
}

module.exports = { MediaStore, DiskMediaStore, BlobMediaStore, buildMediaStore };
