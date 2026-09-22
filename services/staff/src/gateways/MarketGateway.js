'use strict';
const { HttpClient } = require('../core/HttpClient');
const { HttpError } = require('../core/HttpError');
const { LegacyMarketSource } = require('../legacy/LegacyMarketSource');

/**
 * MarketGateway — the listing domain, over HTTP (CONTRACTS §8.1 + §8.3):
 *
 *   GET  <CF_MARKET>/internal/taxonomy                            → {categories,amenities}
 *   GET  <CF_MARKET>/internal/listings?status=&q=&page=&limit=    → {listings,total}
 *   GET  <CF_MARKET>/internal/listings/:id                        → one listing + history
 *   POST <CF_MARKET>/internal/listings                            → 201 {listing, submission}
 *   POST <CF_MARKET>/internal/listings/:id/photos  (multipart)    → 201 {photos, remaining}
 *   POST <CF_MARKET>/internal/listings/:id/transition {to,reason,by}  (§8.3)
 *   X-Internal-Token: <CF_INTERNAL_SECRET>, X-Acting-User: <staff id> (§8)
 *
 * READS fall back to LegacyMarketSource when — and only when — portal answers 404/405
 * (endpoint absent); a timeout or 5xx opens the breaker and degrades honestly instead.
 * WRITES have no fallback at all: portal owns the listing lifecycle, and a second
 * implementation of it here would let two services move the same row.
 * Every result carries `source` so the UI can say where a row came from, and /healthz reports it.
 */
class MarketGateway {
  constructor({ config, logger, legacy = null, http = null }) {
    this.config = config;
    this.logger = logger;
    this.http = http || new HttpClient({
      baseUrl: config.marketApi,
      name: 'portal',
      timeoutMs: config.peerTimeoutMs,
      logger,
      threshold: config.breakerThreshold,
      openMs: config.breakerOpenMs,
    });
    this.legacy = legacy;
    /** Remembered so a portal without /internal/* is not re-probed on every page. */
    this.apiMissingUntil = 0;
    this.counts = { api: 0, legacy: 0 };
  }

  get mode() {
    return this.config.marketSource;
  }

  headers(actorId = null) {
    const out = { 'X-Internal-Token': this.config.internalSecret };
    if (actorId) out['X-Acting-User'] = String(actorId);
    return out;
  }

  /** 'api' | 'legacy' | 'both' — is the HTTP path worth trying right now? */
  wantApi() {
    if (this.mode === 'db') return false;
    return Date.now() >= this.apiMissingUntil;
  }

  wantLegacy() {
    return this.mode !== 'api' && !!this.legacy;
  }

  markMissing(status, path) {
    if (this.apiMissingUntil > Date.now()) return;
    this.apiMissingUntil = Date.now() + 300000;
    this.logger.warn(`portal has no ${path} (HTTP ${status}) — CONTRACTS §8.1 pending, using the transitional source for 5 min`);
  }

  /** Unpack a portal reply: 200 → rows, 404/405 → null (absent), anything else → throw. */
  #unwrap({ status, data }, path) {
    if (status === 404 || status === 405) {
      this.markMissing(status, path);
      return null;
    }
    if (status >= 400) {
      const message = (data && data.error && data.error.message) || `portal replied ${status}`;
      const code = (data && data.error && data.error.code) || `http_${status}`;
      if (status === 404 && code === 'not_found') return null;
      if (status === 409) throw HttpError.conflict(code, message);
      if (status >= 500) throw HttpError.badGateway(message, { code, peer: 'portal' });
      // A 422's details are the field messages the add form re-renders; dropping them here
      // would leave staff with one opaque bullet instead of the field to correct.
      const details = data && data.error && data.error.details;
      throw new HttpError(status, code, message,
        details && typeof details === 'object' && !Array.isArray(details) ? details : { peer: 'portal' });
    }
    return data;
  }

  // ------------------------------------------------------------------- reads

  /**
   * @returns {Promise<{listings:Array,total:number,page:number,offset:number,source:string}>}
   */
  async list({ status = 'submitted', q = '', page = 1, limit = 50 } = {}) {
    const pg = Math.max(1, Number(page) || 1);
    const per = Math.max(1, Number(limit) || 50);
    const offset = (pg - 1) * per;

    if (this.wantApi()) {
      try {
        const path = '/internal/listings';
        const reply = await this.http.get(path, this.headers(), { query: { status, q, page: pg, limit: per } });
        const data = this.#unwrap(reply, path);
        if (data) {
          this.counts.api += 1;
          const rows = (data.listings || data.results || []).map((row) => this.normalise(row));
          return {
            listings: rows,
            total: Number(data.total ?? rows.length + offset) || rows.length + offset,
            page: pg,
            offset,
            source: 'portal-api',
          };
        }
      } catch (err) {
        if (!this.wantLegacy()) throw err;
        this.logger.warn(`portal /internal/listings failed (${err.message}) — reading the transitional source`);
      }
    }
    if (!this.wantLegacy()) throw HttpError.unavailable('The listing service is not reachable and no local source is enabled');
    this.counts.legacy += 1;
    const out = await this.legacy.search({
      status, q, limit: per, offset, order: status === 'submitted' ? 'fifo' : 'recent',
    });
    return { listings: out.listings, total: out.total, page: pg, offset, source: 'legacy-db' };
  }

  async detail(id) {
    if (this.wantApi()) {
      try {
        const path = `/internal/listings/${encodeURIComponent(String(id))}`;
        const data = this.#unwrap(await this.http.get(path, this.headers()), path);
        if (data) {
          this.counts.api += 1;
          const row = data.listing || data;
          return this.normaliseDetail(row);
        }
      } catch (err) {
        if (!this.wantLegacy()) throw err;
        this.logger.warn(`portal /internal/listings/:id failed (${err.message}) — reading the transitional source`);
      }
    }
    if (!this.wantLegacy()) throw HttpError.unavailable('The listing service is not reachable and no local source is enabled');
    this.counts.legacy += 1;
    const row = await this.legacy.detail(id);
    if (!row) return null;
    return this.normaliseDetail(row);
  }

  /** Counts per status for the dashboard cards and the /listings tabs. */
  async statusCounts() {
    const statuses = ['draft', 'submitted', 'live', 'rejected', 'deactivated'];
    if (this.wantApi()) {
      try {
        const out = { all: 0, source: 'portal-api' };
        for (const status of statuses) {
          // eslint-disable-next-line no-await-in-loop
          const reply = await this.http.get('/internal/listings', this.headers(), { query: { status, limit: 1 } });
          const data = this.#unwrap(reply, '/internal/listings');
          if (!data) throw new Error('endpoint absent');
          out[status] = Number(data.total || 0);
          out.all += out[status];
        }
        this.counts.api += 1;
        return out;
      } catch (err) {
        if (!this.wantLegacy()) throw err;
        this.logger.warn(`portal status counts failed (${err.message}) — reading the transitional source`);
      }
    }
    if (!this.wantLegacy()) throw HttpError.unavailable('The listing service is not reachable and no local source is enabled');
    this.counts.legacy += 1;
    const counts = await this.legacy.statusCounts();
    return { ...counts, source: 'legacy-db' };
  }

  async oldestSubmittedAt() {
    if (this.wantApi() && this.legacy) {
      // §8.1 exposes no aggregate for this; derive from the queue order instead.
      try {
        const { listings, source } = await this.list({ status: 'submitted', limit: 1 });
        if (source === 'portal-api' && listings.length) return listings[0].submitted_at;
      } catch (err) {
        this.logger.debug(`oldest submitted unavailable: ${err.message}`);
      }
    }
    if (this.wantLegacy()) return this.legacy.oldestSubmittedAt();
    return null;
  }

  // ------------------------------------------------------------------ writes

  /** §8.1 — the category→type tree and amenity list the add/edit form renders. */
  async taxonomy() {
    const path = '/internal/taxonomy';
    const data = this.#unwrap(await this.http.get(path, this.headers()), path);
    if (!data) throw HttpError.unavailable('Portal serves no /internal/taxonomy (CONTRACTS §8.1)');
    return { categories: data.categories || [], amenities: data.amenities || [] };
  }

  /**
   * §8.3 write — add an accommodation on behalf of a member. Portal validates with the
   * landlord's own rules, so a 422 comes back as field errors and is shown on the form.
   * @returns {Promise<{listing: object, submission: object}>}
   */
  async create(fields, actorId = null) {
    const path = '/internal/listings';
    const data = this.#unwrap(await this.http.post(path, fields, this.headers(actorId)), path);
    if (!data) throw HttpError.unavailable('Portal serves no POST /internal/listings (CONTRACTS §8.3)');
    return data;
  }

  /**
   * Photos are portal's storage (§7), so the browser's multipart body is forwarded to it
   * verbatim: staff reads no file content, only the id in its own URL. `duplex:'half'` is
   * what lets fetch send a stream as a request body.
   */
  async uploadPhotos(id, req, actorId = null) {
    const url = `${this.config.marketApi}/internal/listings/${encodeURIComponent(String(id))}/photos`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { ...this.headers(actorId), 'content-type': req.headers['content-type'] },
      body: req,
      duplex: 'half',
    });
    const data = await res.json().catch(() => null);
    if (res.status >= 400) {
      const message = (data && data.error && data.error.message) || `portal replied ${res.status}`;
      throw new HttpError(res.status, (data && data.error && data.error.code) || `http_${res.status}`, message, data && data.error && data.error.details);
    }
    return data;
  }

  /**
   * §8.3 — staff's only listing state change. Portal owns the row and its lifecycle, so
   * there is no local equivalent any more: if portal is unreachable this fails, loudly.
   * @returns {Promise<{ok:boolean,status:string,from:string,history:object,event:object,source:string}>}
   */
  async transition(id, { to, reason, by }) {
    const path = `/internal/listings/${encodeURIComponent(String(id))}/transition`;
    const data = this.#unwrap(await this.http.post(path, { to, reason, by: Number(by) }, this.headers(by)), path);
    if (!data) throw HttpError.unavailable(`Portal serves no ${path} (CONTRACTS §8.3)`);
    this.counts.api += 1;
    const listing = data.listing || data;
    return {
      ok: true,
      from: data.from || data.from_status || listing.from_status || 'submitted',
      status: listing.status || data.to || to,
      history: data.status_history || data.history || listing.status_history || null,
      event: data.event || (data.event_id ? { id: data.event_id } : null),
      snapshot: listing,
      source: 'portal-api',
    };
  }

  // -------------------------------------------------------------- normalising

  /** One listing row, from either source, in the shape the views read. */
  normalise(row) {
    const bool = (v) => v === true || v === 1 || v === 't';
    const type = row.type || row.taxonomy_type || {};
    const category = row.category || row.taxonomy_category || type.category || {};
    const photos = Array.isArray(row.photos) ? row.photos : [];
    const cover = row.cover_photo || (photos.length ? photos[0] : null);
    const pathOf = (p) => (typeof p === 'string' ? p : (p && (p.path || p.url)) || '');
    return {
      id: String(row.id),
      title: String(row.title || ''),
      description: String(row.description || ''),
      address: String(row.address || ''),
      city: String(row.city || ''),
      lat: row.lat === null || row.lat === undefined ? null : Number(row.lat),
      lng: row.lng === null || row.lng === undefined ? null : Number(row.lng),
      capacity: Number(row.capacity) || 0,
      rooms: Number(row.rooms) || 0,
      bathrooms: Number(row.bathrooms) || 0,
      area_sqm: row.area_sqm === null || row.area_sqm === undefined ? null : Number(row.area_sqm),
      rent_zar: Number(row.rent_zar) || 0,
      deposit_zar: Number(row.deposit_zar) || 0,
      period: String(row.period || 'month'),
      min_lease_months: Number(row.min_lease_months) || 0,
      available_from: row.available_from || null,
      available_to: row.available_to || null,
      status: String(row.status || ''),
      reject_reason: row.reject_reason ? String(row.reject_reason) : '',
      created_at: row.created_at || null,
      updated_at: row.updated_at || null,
      submitted_at: row.submitted_at || row.updated_at || null,
      type_name: row.type_name || type.name || '',
      type_slug: row.type_slug || type.slug || '',
      type_description: row.type_description || type.description || '',
      category_name: row.category_name || category.name || '',
      category_slug: row.category_slug || category.slug || '',
      landlord_id: row.landlord_id === null || row.landlord_id === undefined || row.landlord_id === ''
        ? null : String(row.landlord_id),
      photo_count: Number(row.photo_count ?? (photos.length || 0)),
      cover_path: row.cover_path || pathOf(cover),
      // §8.1: portal's own absolute url is what loads; the path is only its fallback.
      cover_url: row.cover_url || ((cover && typeof cover === 'object' && cover.url) || ''),
      photos,
      amenities: Array.isArray(row.amenities) ? row.amenities : [],
      history: Array.isArray(row.status_history) ? row.status_history : (Array.isArray(row.history) ? row.history : []),
      has_landlord_email: bool(row.has_landlord_email),
      source: row.source || (row._source || ''),
    };
  }

  normaliseDetail(row) {
    const base = this.normalise({ ...row, photos: row.photos || [] });
    return {
      ...base,
      photos: (row.photos || []).map((photo) => (typeof photo === 'string'
        ? { id: null, path: photo, url: '', position: 0 }
        : {
          id: photo.id ?? null,
          path: photo.path || photo.url || '',
          // §8.1 keeps the absolute url next to the path: it is the value that loads.
          url: photo.url || '',
          position: Number(photo.position) || 0,
        })),
      amenities: (row.amenities || []).map((a) => (typeof a === 'string'
        ? { id: null, slug: a, name: a }
        : { id: a.id ?? null, slug: a.slug || '', name: a.name || a.slug || '' })),
      history: (row.history || []).map((h) => ({
        id: h.id ?? null,
        from_status: h.from_status || '',
        to_status: h.to_status || '',
        reason: h.reason || '',
        by_user_id: h.by_user_id === null || h.by_user_id === undefined ? null : String(h.by_user_id),
        at: h.at || h.created_at || null,
      })),
    };
  }

  snapshot() {
    return {
      mode: this.mode,
      api_available: this.apiMissingUntil < Date.now(),
      ...this.http.snapshot(),
      counts: { ...this.counts },
    };
  }
}

module.exports = { MarketGateway };
