'use strict';

const HttpClient = require('./HttpClient');
const TokenHash = require('./TokenHash');
const User = require('../models/User');

/**
 * IdentityClient — identity OVER HTTP, never over the database (CONTRACTS §1).
 *
 * Primary call, exactly as the contract spells it:
 *   GET <CF_ACCOUNT_INTERNAL>/api/session/validate
 *       X-Internal-Token: <CF_INTERNAL_SECRET>
 *       X-Session-Token:  <cf_session cookie value>
 *   200 → { user: { id, email, full_name, role, is_verified, is_suspended } }
 *   401 → { error: { code: 'unauthenticated' } }
 *
 * Public profile cards come from `GET /api/users/:id` (same internal header), so
 * nothing in services/web reads an `account.*` table any more — which is what the
 * integration step needs when it revokes that read grant (CONTRACTS §8.4).
 *
 * Resilience (ARCHITECTURE §9): every answer is cached in-process for 60 s keyed
 * by sha256(token) so a page with ten fetch() calls costs one hop. If *both*
 * account origins fail to answer, the breaker opens for a few seconds and
 * `validate()` falls back to the last known-good identity within a 5-minute
 * grace window, then to "anonymous". An identity outage is therefore never a
 * 500: browsing keeps rendering, and `available === false` lets the pages show a
 * friendly "sign-in unavailable" state.
 */
class IdentityClient {
  static VALIDATE_PATH = '/api/session/validate';
  static ME_PATH = '/api/me';
  static EXCHANGE_PATH = '/api/internal/session/exchange';
  static BREAKER_THRESHOLD = 3;
  static BREAKER_OPEN_MS = 15000;
  /** Backoff after a *single* failure — short, so a one-second blip is not a five-minute logout. */
  static OUTAGE_RETRY_MS = 2000;

  /**
   * @param {{config, logger?, clients?: HttpClient[], cache?: Map, maxEntries?: number}} deps
   *   `clients` is the injection point for tests: each HttpClient's `name` is used as the host label.
   */
  constructor({ config, logger, clients, cache, maxEntries = 5000 } = {}) {
    if (!config) throw new Error('IdentityClient needs config');
    this.config = config;
    this.logger = logger ? logger.child('identity') : null;
    this.maxEntries = maxEntries;
    const list = clients && clients.length ? clients : IdentityClient.defaultClients(config, logger);
    /** @type {Array<{label:string, client:HttpClient}>} */
    this.hosts = list.map((client) => ({ label: client.name, client }));
    this.ttlMs = config.sessionCacheMs;
    this.graceMs = config.identityGraceMs;
    this.cookieName = config.cookie.name;
    this.internalHeaders = { 'x-internal-token': config.internalSecret };
    /** @type {Map<string, {user: User|null, expiresAt: number}>} */
    this.cache = cache || new Map();
    /**
     * Directory searches, keyed by term. Separate from the identity cache because the value
     * is a list of ids, not a User — and a search page rendered twice in a minute should not
     * cost two hops.
     * @type {Map<string, {ids: number[], expiresAt: number}>}
     */
    this.searchCache = new Map();
    this.consecutiveFailures = 0;
    this.breakerOpenUntil = 0;
    this.outageUntil = 0;
    this.unavailableSince = 0;
    this.lastProblem = '';
    this.counters = { hits: 0, misses: 0, stale: 0, down: 0, fallbacks: 0 };
  }

  /** Internal origin first, browser-facing account origin as a second attempt. */
  static defaultClients(config, logger) {
    const httpLogger = logger ? logger.child('http') : null;
    const out = [];
    const seen = new Set();
    for (const base of [config.accountInternalUrl, config.accountUrl]) {
      const url = String(base || '').replace(/\/+$/, '');
      if (!/^https?:\/\//.test(url) || seen.has(url)) continue;
      seen.add(url);
      out.push(new HttpClient({
        baseUrl: url,
        name: url === String(config.accountInternalUrl).replace(/\/+$/, '') ? 'account' : 'account-public',
        timeoutMs: config.httpTimeoutMs,
        logger: httpLogger,
      }));
    }
    if (!out.length) {
      throw new Error('IdentityClient: no usable CF_ACCOUNT_INTERNAL / CF_ACCOUNT origin configured');
    }
    return out;
  }

  // ------------------------------------------------------------- public API

  /** @returns {boolean} false while account is failing to answer (breaker or outage window). */
  get available() {
    const now = Date.now();
    return now >= this.breakerOpenUntil && now >= this.outageUntil;
  }

  /**
   * Resolve a raw `cf_session` value to a User.
   * @param {string} token
   * @param {string} [cookieHeader] caller's full Cookie header (used by the /api/me fallback)
   * @returns {Promise<User|null>} `null` = not signed in (or identity unreachable and no cache)
   */
  async validate(token, cookieHeader) {
    if (!TokenHash.looksValid(token)) return null;
    const hash = TokenHash.of(token);

    const fresh = this.cacheGet(hash);
    if (fresh !== undefined) {
      this.counters.hits += 1;
      return fresh;
    }
    this.counters.misses += 1;

    if (!this.available) {
      this.counters.down += 1;
      return this.graceOrAnonymous(hash, 'identity breaker open');
    }

    const cookie = cookieHeader || `${this.cookieName}=${token}`;
    const viaValidate = await this.#validateViaValidateEndpoint(token, hash);
    if (viaValidate === IdentityClient.UNAVAILABLE) return this.#unavailable(hash);
    if (viaValidate !== IdentityClient.SKIP) return viaValidate;

    // Only now: account answered but has no /api/session/validate yet, so fall
    // back to its cookie-authenticated twin (CONTRACTS §1 keeps the same shape).
    this.counters.fallbacks += 1;
    const viaMe = await this.#validateViaMeEndpoint(cookie, hash);
    if (viaMe === IdentityClient.UNAVAILABLE) return this.#unavailable(hash);
    if (viaMe !== IdentityClient.SKIP) return viaMe;

    return this.#unavailable(hash);
  }

  /**
   * Public profile card for a landlord name on a listing page (CONTRACTS §1).
   * Never throws: identity being down degrades to `null` and the view falls back.
   * @returns {Promise<User|null>}
   */
  async user(id) {
    const num = Number(id);
    if (!Number.isFinite(num) || num <= 0) return null;
    const key = `card:${num}`;
    const cached = this.cacheGet(key);
    if (cached !== undefined) return cached;

    for (const host of this.hosts) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const res = await host.client.get(`/api/users/${num}`, { headers: this.internalHeaders });
        if (!res.ok || !res.body || !res.body.user) continue;
        const user = User.fromRow(res.body.user);
        this.cacheSet(key, user);
        this.recordSuccess();
        return user;
      } catch (err) {
        this.lastProblem = `${host.label}: ${err.message}`;
      }
    }
    if (this.logger) this.logger.warn(`user card unavailable for id=${num} (identity down?)`);
    return null;
  }

  /** @param {Array<number|string>} ids @returns {Promise<Map<number, User|null>>} */
  async users(ids) {
    const unique = [...new Set((ids || []).map(Number).filter((n) => Number.isFinite(n) && n > 0))].slice(0, 60);
    const out = new Map();
    for (const id of unique) {
      // eslint-disable-next-line no-await-in-loop
      out.set(id, await this.user(id));
    }
    return out;
  }

  /**
   * Ids of the hosts whose name matches a search term (CONTRACTS §4 directory search).
   *
   * The listing row carries `landlord_id`; only account knows the name, so the search box's
   * "people" half is answered by asking who matches and then filtering listings on the ids.
   * Never throws: an identity outage costs the people half of the search, not the page.
   *
   * The filter is the grant (`capability=host`), not the label (`role=landlord`), because the two stopped being
   * the same question (#59, brief §3): the label still matches a member whose host desk a reviewer withdrew —
   * whose listings a guest should no longer reach through a person search — and it misses the member approved
   * after sign-up whose row still reads `seeker`. `GET /api/internal/users` answers both, and the register's
   * host rule is the one this desk's own gates use.
   * @returns {Promise<number[]>}
   */
  async searchUserIds(term, { capability = 'host', limit = 100 } = {}) {
    const q = String(term || '').trim().slice(0, 120);
    if (!q) return [];
    const key = `search:${capability}:${q.toLowerCase()}`;
    const cached = this.searchCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.ids;

    for (const host of this.hosts) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const res = await host.client.get(
          `/api/internal/users?q=${encodeURIComponent(q)}&capability=${encodeURIComponent(capability)}&per_page=${Number(limit) || 100}`,
          { headers: this.internalHeaders },
        );
        if (!res.ok || !res.body || !Array.isArray(res.body.users)) continue;
        const ids = res.body.users
          .map((u) => Number(u && u.id))
          .filter((n) => Number.isFinite(n) && n > 0);
        if (this.searchCache.size >= 500) this.searchCache.clear();
        this.searchCache.set(key, { ids, expiresAt: Date.now() + this.ttlMs });
        this.recordSuccess();
        return ids;
      } catch (err) {
        this.lastProblem = `${host.label}: ${err.message}`;
      }
    }
    if (this.logger) this.logger.warn(`directory search unavailable for "${q}" (identity down?)`);
    return [];
  }

  /**
   * Logout is forwarded to the account service (CONTRACTS §4: "no service writes
   * account.* directly, ever"); our cache is dropped either way.
   * @returns {Promise<boolean>} true when account confirmed the revocation
   */
  async logout(token, cookieHeader) {
    const cookie = cookieHeader || `${this.cookieName}=${token}`;
    let revoked = false;
    if (token) {
      for (const host of this.hosts) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const res = await host.client.post('/api/logout', {}, {
            cookie,
            headers: { 'x-requested-with': 'fetch' },
          });
          if (res.ok) { revoked = true; break; }
          if (res.status === 404 || res.status === 405) continue;
          this.lastProblem = `${host.label}: HTTP ${res.status}`;
        } catch (err) {
          this.lastProblem = `${host.label}: ${err.message}`;
        }
      }
      this.forget(token);
    }
    if (!revoked && this.logger) this.logger.warn(`logout not confirmed by account (${this.lastProblem || 'no host answered'})`);
    return revoked;
  }

  /**
   * Spends a one-time sign-in handoff ticket for this host and comes back with a
   * session credential of our own (CONTRACTS §1, docs/auth-account-recovery.md §6).
   *
   * The ticket exists because a cookie cannot do this job: `*.azurewebsites.net` is
   * a public suffix, so a browser discards any cookie whose `Domain=` is not the
   * responding host (RFC 6265 §5.2.3) and the session the account host minted can
   * never be stored here. The account service notices that and redirects with a
   * single-use, host-bound ticket instead; only this call, over the internal
   * channel and with `X-Internal-Token`, may turn it into a session.
   *
   * A refusal is final and says nothing about identity: the ticket is spent, expired,
   * or minted for another host. Nothing is cached on a failure, because the value we presented
   * is unusable a second time by design.
   *
   * @returns {Promise<{token: string, expiresIn: number, user: User}|null>}
   */
  async exchange(ticket, audience, userAgent) {
    const value = String(ticket || '');
    const host = String(audience || '').toLowerCase();
    if (!TokenHash.looksValid(value) || !host) return null;

    let sawRefusal = false;
    for (const target of this.hosts) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const res = await target.client.post(IdentityClient.EXCHANGE_PATH, {
          ticket: value,
          audience: host,
          user_agent: String(userAgent || '').slice(0, 300),
        }, { headers: this.internalHeaders });
        if (res.status === 404 || res.status === 405) continue;
        if (res.status === 401) {
          // A definite "no": the ticket was unknown, spent, expired or not ours.
          sawRefusal = true;
          this.lastProblem = `${target.label}: refused the handoff ticket`;
          continue;
        }
        if (res.status === 403) {
          this.lastProblem = `${target.label}: rejected the internal token (${IdentityClient.readCode(res)})`;
          if (this.logger) this.logger.error('handoff exchange rejected: check CF_INTERNAL_SECRET', { detail: this.lastProblem });
          continue;
        }
        const token = res.body && res.body.token;
        if (!res.ok || !TokenHash.looksValid(token)) {
          this.lastProblem = `${target.label}: HTTP ${res.status}`;
          continue;
        }
        this.recordSuccess();
        const user = res.body.user ? User.fromRow(res.body.user) : null;
        // Cache the identity under the new token: the very next request is the
        // redirect this call causes, and it should not cost a second hop.
        if (user && !user.suspended) this.cacheSet(TokenHash.of(token), user);
        return { token, expiresIn: Number(res.body.expires_in) || 0, user };
      } catch (err) {
        this.lastProblem = `${target.label}: ${err.message}`;
      }
    }

    if (!sawRefusal) this.recordFailure(this.lastProblem || 'no response');
    if (this.logger) this.logger.warn(`sign-in handoff refused for ${host} (${this.lastProblem})`);
    return null;
  }

  /** Drop one cached identity (logout / token rotated). */
  forget(tokenOrHash) {
    const value = String(tokenOrHash || '');
    if (!value) return;
    this.cache.delete(value.length === 64 ? value : TokenHash.of(value));
  }

  state() {
    return {
      available: this.available,
      last_problem: this.lastProblem || null,
      unavailable_since: this.unavailableSince ? new Date(this.unavailableSince).toISOString() : null,
      cache_entries: this.cache.size,
      ...this.counters,
    };
  }

  // -------------------------------------------------------------- endpoints

  /** @returns {Promise<User|null|IdentityClient.SKIP>} SKIP = try the next strategy */
  async #validateViaValidateEndpoint(token, hash) {
    let sawMissingEndpoint = false;
    for (const host of this.hosts) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const res = await host.client.get(IdentityClient.VALIDATE_PATH, {
          headers: { ...this.internalHeaders, 'x-session-token': String(token) },
        });
        if (res.status === 404 || res.status === 405) { sawMissingEndpoint = true; continue; }
        if (res.status === 401) {
          // Definitive "no such session": cache the negative so a bad cookie
          // cannot make the site re-probe account per asset.
          this.recordSuccess();
          this.cacheSet(hash, null);
          return null;
        }
        if (res.status === 403) {
          // account answers 403 `bad_internal_token` when the shared secret is
          // wrong. That is a misconfiguration, not a logged-out visitor, so do
          // NOT cache a negative — surface it in the log and degrade instead.
          this.lastProblem = `${host.label}: rejected the internal token (${IdentityClient.readCode(res)})`;
          if (this.logger) this.logger.error('identity call rejected: check CF_INTERNAL_SECRET', { detail: this.lastProblem });
          continue;
        }
        if (!res.ok || !res.body || !res.body.user) {
          this.lastProblem = `${host.label}: HTTP ${res.status}`;
          continue;
        }
        this.recordSuccess();
        return this.#finish(hash, User.fromRow(res.body.user));
      } catch (err) {
        this.lastProblem = `${host.label}: ${err.message}`;
      }
    }
    if (sawMissingEndpoint) return IdentityClient.SKIP;
    return IdentityClient.UNAVAILABLE;
  }

  /** @returns {Promise<User|null|IdentityClient.SKIP>} */
  async #validateViaMeEndpoint(cookieHeader, hash) {
    for (const host of this.hosts) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const res = await host.client.get(IdentityClient.ME_PATH, { cookie: cookieHeader });
        if (res.status === 404 || res.status === 405) continue;
        if (res.status === 401) {
          this.recordSuccess();
          this.cacheSet(hash, null);
          return null;
        }
        if (!res.ok || !res.body || !res.body.user) {
          this.lastProblem = `${host.label}: HTTP ${res.status}`;
          continue;
        }
        this.recordSuccess();
        return this.#finish(hash, User.fromRow(res.body.user));
      } catch (err) {
        this.lastProblem = `${host.label}: ${err.message}`;
      }
    }
    return IdentityClient.UNAVAILABLE;
  }

  /** Every host refused or failed to answer: trip the breaker, then degrade. */
  #unavailable(hash) {
    this.recordFailure(this.lastProblem || 'no response');
    return this.graceOrAnonymous(hash, this.lastProblem);
  }

  /** Suspension check + cache write for a positive answer. */
  #finish(hash, user) {
    if (!user) {
      this.lastProblem = 'malformed identity response';
      return IdentityClient.SKIP;
    }
    if (user.suspended) {
      if (this.logger) this.logger.warn(`rejecting suspended user ${user.id}`);
      this.cacheSet(hash, null);
      return null;
    }
    this.cacheSet(hash, user);
    return user;
  }

  static readCode(res) {
    return (res && res.body && res.body.error && res.body.error.code) || 'unknown';
  }

  // ------------------------------------------------------------------ cache

  cacheGet(key) {
    const hit = this.cache.get(key);
    if (!hit) return undefined;
    // Deliberately NOT deleted here: `graceGet` still needs the entry to serve
    // the last known-good identity while account is down. It is overwritten by
    // the next successful lookup and reaped by purgeExpired() at the size cap.
    if (hit.expiresAt < Date.now()) return undefined;
    return hit.user;
  }

  /** Last known-good value, still usable inside the grace window. */
  graceGet(key) {
    const hit = this.cache.get(key);
    if (!hit) return undefined;
    if (hit.graceUntil < Date.now()) return undefined;
    return hit.user;
  }

  /**
   * @param {string} key
   * @param {User|null} user
   * @param {number} [graceUntil] absolute deadline for the stale fallback;
   *   defaults to "fresh for the TTL, then usable for graceMs more".
   */
  cacheSet(key, user, graceUntil) {
    if (this.cache.size >= this.maxEntries) this.purgeExpired();
    if (this.cache.size >= this.maxEntries) this.cache.clear();
    const now = Date.now();
    const expiresAt = now + this.ttlMs;
    this.cache.set(key, { user, expiresAt, graceUntil: graceUntil || (expiresAt + this.graceMs) });
  }

  purgeExpired() {
    const now = Date.now();
    for (const [k, v] of this.cache) if (v.graceUntil < now) this.cache.delete(k);
  }

  clearCache() { this.cache.clear(); }

  get cacheSize() { return this.cache.size; }

  // ------------------------------------------------------------- resilience

  /** During an outage: serve the stale identity, else browse as a guest. */
  graceOrAnonymous(hash, problem) {
    const stale = this.graceGet(hash);
    if (stale !== undefined) {
      this.counters.stale += 1;
      // Re-arm the short window so a page of N assets costs one probe, not N —
      // but keep the original deadline, so this cannot extend an outage forever.
      const previous = this.cache.get(hash);
      this.cacheSet(hash, stale, previous && previous.graceUntil);
      return stale;
    }
    return null;
  }

  recordSuccess() {
    this.consecutiveFailures = 0;
    this.unavailableSince = 0;
    this.lastProblem = '';
    this.breakerOpenUntil = 0;
    this.outageUntil = 0;
  }

  recordFailure(problem) {
    this.consecutiveFailures += 1;
    this.lastProblem = problem || 'identity unreachable';
    // Not graceMs: how long a *cached* identity stays usable is a different
    // question from how long we refuse to ask account again.
    this.outageUntil = Date.now() + IdentityClient.OUTAGE_RETRY_MS;
    this.unavailableSince = this.unavailableSince || Date.now();
    if (this.consecutiveFailures >= IdentityClient.BREAKER_THRESHOLD) {
      this.breakerOpenUntil = Date.now() + IdentityClient.BREAKER_OPEN_MS;
      if (this.logger) this.logger.error(`identity unavailable for ${IdentityClient.BREAKER_OPEN_MS}ms (${this.lastProblem})`);
    }
  }
}

/** Sentinel: "this strategy told us nothing, try the next one". */
IdentityClient.SKIP = Symbol('identity-skip');
/** Sentinel: "no host answered" — trip the breaker and degrade. */
IdentityClient.UNAVAILABLE = Symbol('identity-unavailable');

module.exports = IdentityClient;
