'use strict';

/**
 * MarketClient — the ONLY way this service learns anything about a listing
 * (docs/CONTRACTS.md §8.1 + the API-only mandate: `acco_market` belongs to portal, so
 * provider runs NO SQL against `listings.*` or `applications.*` — see docs/CONVENTIONS.md
 * "own-schema DML only" and ARCHITECTURE §9).
 *
 * Listing context, in priority order:
 *   1. GET <CF_MARKET>/internal/listings/:id        portal's §8.1 internal API
 *   2. GET <CF_WEB_INTERNAL>/api/listings/:id       the public read path (§4 web), the
 *      documented v1 stand-in while portal has not shipped §8.1 — CONTRACTS §8.6 lists
 *      provider → "listings (job context)" as a portal API, and this chain means the
 *      moment portal answers, provider prefers it and the web hop disappears.
 * Tenancy (the §5 "tenant = the accepted applicant" proof) is portal-only:
 *   GET <CF_MARKET>/internal/applications?listing_id=&applicant_id=&status=accepted
 *
 * Tri-state result, because "peer down" and "peer says no" are different answers:
 *   ok      — an owner answered with the row (cached 60 s)
 *   missing — it answered JSON and the row does not exist (a real 404 → refuse)
 *   down    — timeout / 5xx / non-JSON / breaker open / endpoint not shipped (degrade)
 *
 * ARCHITECTURE §9.2 literally: short timeout (1.5 s default), ONE retry with jitter and
 * only on connection errors (never on 4xx), and a circuit breaker PER downstream peer so
 * a dead listings service cannot pile requests up on every job card. Nothing here ever
 * throws — a caller that must know branches on `state`.
 */
const STATE = {
  OK: 'ok',
  MISSING: 'missing',
  DOWN: 'down',
};

class MarketClient {
  constructor({ config, logger, fetchImpl = null } = {}) {
    this.config = config;
    this.logger = logger;
    this.fetch = fetchImpl || ((url, init) => fetch(url, init));
    this.baseUrl = config.marketInternalUrl;
    this.webBaseUrl = config.webInternalUrl;
    this.timeoutMs = config.marketTimeoutMs;
    this.ttlMs = config.marketCacheMs;
    this.negativeTtlMs = Math.min(15000, this.ttlMs);
    this.breakerThreshold = config.marketBreakerThreshold;
    this.breakerCoolOffMs = config.marketBreakerMs;
    /** @type {Map<string,{value:any,expires:number}>} */
    this.cache = new Map();
    /** @type {Map<string,{failures:number,openUntil:number}>} one breaker per peer */
    this.breakers = new Map();
    this.statsCount = {
      hits: 0, misses: 0, ok: 0, missing: 0, down: 0, breakerSkips: 0, retries: 0, viaWeb: 0,
    };
  }

  // ------------------------------------------------------------------ breaker

  #breakerOpen(origin) {
    const hit = this.breakers.get(origin);
    return Boolean(hit && hit.openUntil > Date.now());
  }

  #record(origin, success) {
    const hit = this.breakers.get(origin) || { failures: 0, openUntil: 0 };
    if (success) {
      hit.failures = 0;
      hit.openUntil = 0;
    } else {
      hit.failures += 1;
      if (hit.failures >= this.breakerThreshold) {
        hit.openUntil = Date.now() + this.breakerCoolOffMs;
        hit.failures = 0;
        if (this.logger) {
          this.logger.warn(`${origin} (${origin === 'market' ? this.baseUrl : this.webBaseUrl}) breaker OPEN for `
            + `${this.breakerCoolOffMs}ms — failing fast, pages degrade instead of queueing (§9.2)`);
        }
      }
    }
    this.breakers.set(origin, hit);
  }

  // -------------------------------------------------------------------- cache

  #get(key) {
    const hit = this.cache.get(key);
    if (!hit) return undefined;
    if (hit.expires <= Date.now()) return undefined;
    this.statsCount.hits += 1;
    return hit.value;
  }

  #put(key, value) {
    if (this.cache.size > 500) {
      const now = Date.now();
      for (const [k, v] of this.cache) if (v.expires <= now) this.cache.delete(k);
    }
    const ttl = value && value.state === STATE.OK ? this.ttlMs : this.negativeTtlMs;
    this.cache.set(key, { value, expires: Date.now() + ttl });
  }

  // --------------------------------------------------------------------- http

  /** An API answer, as opposed to a service's HTML 404 page. */
  static #looksLikeJson(text) {
    const s = String(text || '').trim();
    return s.startsWith('{') || s.startsWith('[');
  }

  /**
   * "I have no such ENDPOINT" vs "that record does not exist" — both arrive as HTTP 404,
   * and portal content-negotiates, so its framework 404 is JSON too
   * (`No portal route for GET /internal/listings/18`). Framework routing misses always
   * echo the request path or name the route; a resource 404 talks about the record
   * ("This listing is no longer published."). Misreading the first as the second would
   * turn a not-yet-shipped §8.1 into a hard 404 for every provider request.
   */
  static #routerMiss(text, pathname) {
    const s = String(text || '');
    if (pathname && s.includes(pathname)) return true;
    return /no [\w'-]* ?route|route \S{0,60}not found|cannot (get|post|put|patch|delete) \//i.test(s);
  }

  /**
   * One GET against one origin, JSON-only, never throws.
   * @returns {Promise<{state:string,data:any,status?:number,error?:string}>}
   */
  async #getJson(origin, url, headers) {
    let pathname = '';
    try { pathname = new URL(url).pathname; } catch (err) { pathname = ''; }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) {
        this.statsCount.retries += 1;
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => setTimeout(resolve, 60 + Math.floor(Math.random() * 140)));
      }
      try {
        const res = await this.fetch(url, {
          method: 'GET',
          headers: { Accept: 'application/json', ...headers },
          redirect: 'manual',
          cache: 'no-store',
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        const text = await res.text().catch(() => '');
        if (res.status === 404) {
          // A JSON 404 about the RECORD is the peer answering authoritatively ("no such
          // listing"). Anything else — HTML, or a framework routing miss — means the
          // §8.1 endpoint is not shipped there: a degraded peer, not a "no" (§9.3).
          const authoritative = MarketClient.#looksLikeJson(text)
            && !MarketClient.#routerMiss(text, pathname);
          this.#record(origin, authoritative);
          return {
            state: authoritative ? STATE.MISSING : STATE.DOWN,
            data: null,
            status: 404,
            reason: authoritative ? 'not_found' : 'endpoint_not_shipped',
          };
        }
        if (res.status >= 500 || res.status === 401 || res.status === 403) {
          this.#record(origin, false);
          return { state: STATE.DOWN, data: null, status: res.status };
        }
        let data = null;
        if (MarketClient.#looksLikeJson(text)) {
          try { data = JSON.parse(text); } catch (err) { data = null; }
        }
        if (!data) {
          // 200 with a non-JSON body: not the API we expected — degrade, never crash.
          this.#record(origin, false);
          return { state: STATE.DOWN, data: null, status: res.status };
        }
        this.#record(origin, true);
        return { state: STATE.OK, data };
      } catch (err) {
        const deadline = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
        const reason = deadline ? 'timeout' : (err && err.message) || 'unreachable';
        // A deadline has already spent the call's whole budget, so dialling again would
        // double the wait §9.1.2 caps. Only a socket that never opened is cheap to repeat.
        const retryable = !deadline
          && /fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|socket hang/i.test(String(reason));
        if (attempt === 0 && retryable) continue;
        this.#record(origin, false);
        return { state: STATE.DOWN, data: null, error: reason };
      }
    }
    this.#record(origin, false);
    return { state: STATE.DOWN, data: null, error: 'retry exhausted' };
  }

  /** Cache + breaker wrapper around #getJson. Never throws. */
  async #call(key, origin, url, headers) {
    const cached = this.#get(key);
    if (cached !== undefined) return cached;
    if (this.#breakerOpen(origin)) {
      this.statsCount.breakerSkips += 1;
      return { state: STATE.DOWN, data: null, reason: 'breaker_open' };
    }
    this.statsCount.misses += 1;
    const out = await this.#getJson(origin, url, headers);
    this.statsCount[out.state === STATE.OK ? 'ok' : (out.state === STATE.MISSING ? 'missing' : 'down')] += 1;
    this.#put(key, out);
    return out;
  }

  // --------------------------------------------------------------- normalising

  /** portal §8.1 `{listing:{…landlord_id}}` | web §4 `{listing:{…landlord:{id}}}` | bare row. */
  static #listingFrom(raw, fallbackId) {
    const src = (raw && (raw.listing || raw.data || raw)) || null;
    if (!src || typeof src !== 'object') return null;
    const landlord = src.landlord && typeof src.landlord === 'object' ? src.landlord.id : src.landlord_id;
    const title = String(src.title || src.listing_title || '');
    if (src.id === undefined && !title) return null;
    return {
      id: String(src.id !== undefined ? src.id : fallbackId),
      landlord_id: landlord === undefined || landlord === null || landlord === '' ? null : String(landlord),
      title,
      address: String(src.address || ''),
      city: String(src.city || ''),
      status: src.status ? String(src.status) : '',
    };
  }

  // ------------------------------------------------------------------- public

  /**
   * Listing context for a job: `{id, landlord_id, title, address, city, status, source}`
   * or a tri-state explaining why there is none.
   */
  async listing(listingId) {
    const id = Number(listingId);
    if (!Number.isFinite(id) || id <= 0) return { state: STATE.MISSING, data: null };
    const token = this.config.internalSecret;

    const internal = await this.#call(
      `l:${id}`, 'market', `${this.baseUrl}/internal/listings/${encodeURIComponent(String(id))}`,
      { 'X-Internal-Token': token }
    );
    if (internal.state === STATE.OK) {
      const data = MarketClient.#listingFrom(internal.data, id);
      if (data) return { state: STATE.OK, data: { ...data, source: 'portal' } };
    } else if (internal.state === STATE.MISSING) {
      return { state: STATE.MISSING, data: null, via: 'portal' };
    }

    const publicApi = await this.#call(
      `lw:${id}`, 'web', `${this.webBaseUrl}/api/listings/${encodeURIComponent(String(id))}`, {}
    );
    if (publicApi.state === STATE.OK) {
      const data = MarketClient.#listingFrom(publicApi.data, id);
      if (data) {
        this.statsCount.viaWeb += 1;
        return { state: STATE.OK, data: { ...data, source: 'web' } };
      }
    }
    if (publicApi.state === STATE.MISSING) {
      // A PUBLIC read API hides drafts, unpublished and soft-deleted listings behind a
      // 404, so its "no" cannot prove non-existence — only portal's internal §8.1
      // endpoint may report MISSING. Degrade instead of refusing the tenant's request.
      return { state: STATE.DOWN, data: null, reason: 'not_publicly_visible', tried: 'portal+web' };
    }
    return { state: STATE.DOWN, data: null, tried: 'portal+web' };
  }

  /**
   * A building, and who owns it (portal §8.1 `GET /internal/properties/:id`).
   *
   * Why this exists next to `listing()`: a host-raised job and a per-property contract are both about a
   * BUILDING, not about a unit (§7). `listings.property` is portal's table, so "does this host own this
   * place" is a question only portal can answer authoritatively, and the name the provider's desk prints
   * for an agreement is portal's too. Same tri-state as every other read: `missing` is portal saying no,
   * `down` is portal not being able to say, and only the first one stops a write.
   */
  async property(propertyId) {
    const id = Number(propertyId);
    if (!Number.isFinite(id) || id <= 0) return { state: STATE.MISSING, data: null };
    const res = await this.#call(
      `p:${id}`, 'market', `${this.baseUrl}/internal/properties/${encodeURIComponent(String(id))}`,
      { 'X-Internal-Token': this.config.internalSecret }
    );
    if (res.state !== STATE.OK) return { state: res.state, data: null, status: res.status, error: res.error };
    const src = (res.data && (res.data.property || res.data.data || res.data)) || null;
    if (!src || src.id === undefined) return { state: STATE.DOWN, data: null, reason: 'unparsed_answer' };
    const landlord = src.landlord_id === undefined || src.landlord_id === null || src.landlord_id === ''
      ? null : String(src.landlord_id);
    return {
      state: STATE.OK,
      data: {
        id: String(src.id),
        landlord_id: landlord,
        name: String(src.name || src.title || ''),
        city: String(src.city || ''),
        address: String(src.address || ''),
      },
    };
  }

  /**
   * Property names for contract/agreement rows, over HTTP and never throwing: a card shows
   * "Whole portfolio" or "Property #12" when portal is not answering, and the row stays actionable.
   */
  async decorateProperties(rows, { limit = 40 } = {}) {
    const list = Array.isArray(rows) ? rows : [rows];
    const ids = Array.from(new Set(list.map((r) => r && r.property_id).filter(Boolean).map(String)))
      .slice(0, limit);
    const byId = new Map();
    for (const id of ids) {
      // eslint-disable-next-line no-await-in-loop
      byId.set(id, await this.property(id));
    }
    for (const row of list) {
      if (!row) continue;
      if (!row.property_id) {
        // No building named is a portfolio-wide agreement, not a read that failed. Saying so here is what
        // stops a host's roster printing "property unavailable" above terms that deliberately cover everything.
        row.property_context = 'none';
        continue;
      }
      const hit = byId.get(String(row.property_id));
      const data = hit && hit.state === STATE.OK ? hit.data : null;
      row.property_context = data ? 'live' : (hit && hit.state === STATE.MISSING ? 'unknown_property' : 'unavailable');
      if (data) {
        if (data.name) row.property_name = data.name;
        if (data.city) row.property_city = data.city;
      }
    }
    return Array.isArray(rows) ? rows : list[0];
  }

  /** §5 tenancy proof: does this user hold an ACCEPTED application on this listing? */
  async tenancy({ listingId, tenantId }) {
    const url = `${this.baseUrl}/internal/applications?listing_id=${encodeURIComponent(String(listingId))}`
      + `&applicant_id=${encodeURIComponent(String(tenantId))}&status=accepted`;
    const res = await this.#call(`t:${listingId}:${tenantId}`, 'market', url, {
      'X-Internal-Token': this.config.internalSecret,
    });
    if (res.state !== STATE.OK) return { state: res.state, data: null, status: res.status, error: res.error };
    const list = Array.isArray(res.data) ? res.data
      : ((res.data && (res.data.applications || res.data.data)) || []);
    const match = list.find((a) => String(a.applicant_id) === String(tenantId)
      && String(a.listing_id) === String(listingId)
      && String(a.status || 'accepted') === 'accepted');
    return match ? { state: STATE.OK, data: match } : { state: STATE.MISSING, data: null };
  }

  /**
   * Decorate job/request rows with listing context over HTTP (sequential, cached,
   * bounded). Sets listing_title / listing_address / listing_city plus `listing_context`
   * ('live' | 'unknown_listing' | 'unavailable') so a page can tell "the property is
   * called X" from "the listings service is not answering, so here is its id".
   */
  async decorate(rows, { limit = 40 } = {}) {
    const list = Array.isArray(rows) ? rows : [rows];
    const ids = Array.from(new Set(list.map((r) => r && r.listing_id).filter(Boolean).map(String)))
      .slice(0, limit);
    const byId = new Map();
    for (const id of ids) {
      // eslint-disable-next-line no-await-in-loop
      byId.set(id, await this.listing(id));
    }
    for (const row of list) {
      if (!row) continue;
      const hit = byId.get(String(row.listing_id));
      const data = hit && hit.state === STATE.OK ? hit.data : null;
      row.listing_context = data ? 'live' : (hit && hit.state === STATE.MISSING ? 'unknown_listing' : 'unavailable');
      row.listing_source = data ? data.source : null;
      if (data) {
        if (data.title) row.listing_title = data.title;
        if (data.address) row.listing_address = data.address;
        if (data.city) row.listing_city = data.city;
      }
    }
    return Array.isArray(rows) ? rows : list[0];
  }

  get stats() {
    const now = Date.now();
    const breakers = {};
    for (const [origin, hit] of this.breakers) {
      breakers[origin] = { failures: hit.failures, open: hit.openUntil > now };
    }
    return {
      market: this.baseUrl,
      web: this.webBaseUrl,
      entries: this.cache.size,
      breakers,
      ...this.statsCount,
    };
  }
}

MarketClient.STATE = STATE;

module.exports = { MarketClient };
