'use strict';
const crypto = require('crypto');
const { HttpClient } = require('./HttpClient');
const { CircuitBreaker } = require('./CircuitBreaker');
const { PeerUnavailableError } = require('./PeerUnavailableError');

/**
 * IdentityClient — who you are, answered OVER HTTP and never from the database
 * (docs/CONTRACTS.md §1; ARCHITECTURE §3 makes it structural: `acco_payments` does not
 * even contain an `account` schema).
 *
 * The contract call, literally:
 *   GET <CF_ACCOUNT_INTERNAL>/api/session/validate
 *       X-Internal-Token: <CF_INTERNAL_SECRET>
 *       X-Session-Token:  <cf_session cookie value>
 *   200 → { user: { id, email, full_name, role, is_verified, is_suspended } }
 *   401 → { error: { code: 'unauthenticated' } }
 *
 * Resilience (ARCHITECTURE §9): 60 s in-process cache keyed by sha256(token) so a
 * billing page with twelve rows costs one hop; a 2 s timeout (request-path budget);
 * one jittered retry on connection errors; a circuit breaker per peer so an account
 * outage fails fast instead of stacking requests. During an outage the last
 * known-good identity is still served inside a grace window, which is exactly the
 * "already-logged-in users keep using every service" rule — and money APIs refuse
 * writes while identity is unproven, they never guess who you are.
 */
class IdentityClient {
  static VALIDATE_PATH = '/api/session/validate';
  static ME_PATH = '/api/me';
  static BREAKER_THRESHOLD = 3;
  static BREAKER_OPEN_MS = 15000;
  static GRACE_MS = 300000;

  /**
   * @param {{config:Config, logger?:Logger, http?:HttpClient, cache?:Map}} deps
   */
  constructor({ config, logger, http, cache } = {}) {
    if (!config) throw new Error('IdentityClient needs config');
    this.config = config;
    this.logger = logger;
    this.breaker = new CircuitBreaker({
      name: 'account',
      threshold: config.identityBreakerThreshold || IdentityClient.BREAKER_THRESHOLD,
      openMs: config.identityBreakerMs || IdentityClient.BREAKER_OPEN_MS,
      logger,
    });
    this.http = http || new HttpClient({
      baseUrl: config.accountInternalUrl,
      name: 'account',
      timeoutMs: config.identityTimeoutMs || 2000,
      logger,
      breaker: this.breaker,
    });
    this.ttlMs = config.sessionCacheMs || 60000;
    this.graceMs = IdentityClient.GRACE_MS;
    this.cookieName = config.cookieName;
    /** @type {Map<string,{value:any,expires:number}>} */
    this.cache = cache || new Map();
    this.counters = { hits: 0, misses: 0, stale: 0, down: 0, fallbacks: 0 };
    this.lastProblem = '';
  }

  // ------------------------------------------------------------- token helpers

  static hashToken(token) {
    return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
  }

  /** CONTRACTS §1: session values are 64 hex chars; anything else is not a token. */
  static looksLikeToken(token) {
    return typeof token === 'string' && /^[0-9a-f]{64}$/i.test(token);
  }

  /** Read the cf_session cookie off an Express request (header fallback included). */
  static readToken(req, cookieName) {
    const fromJar = req && req.cookies ? req.cookies[cookieName] : undefined;
    if (fromJar) return String(fromJar);
    const header = req && req.headers ? req.headers.cookie : null;
    if (!header) return null;
    for (const part of String(header).split(';')) {
      const eq = part.indexOf('=');
      if (eq < 0) continue;
      if (part.slice(0, eq).trim() === cookieName) return decodeURIComponent(part.slice(eq + 1).trim());
    }
    return null;
  }

  get available() {
    return this.breaker.available;
  }

  // ----------------------------------------------------------------- identity

  /**
   * @param {string} token raw cf_session value
   * @param {string} [rawCookieHeader] caller's Cookie header (used by the /api/me fallback)
   * @returns {Promise<object|null>} null = definitively signed out
   * @throws {IdentityClient.TRY_LATER} nothing answered: caller decides 503 vs stale
   */
  async validate(token, rawCookieHeader) {
    if (!IdentityClient.looksLikeToken(token)) return null;
    const hash = IdentityClient.hashToken(token);
    const key = `u:${hash}`;

    const fresh = this.#get(key);
    if (fresh !== undefined) {
      this.counters.hits += 1;
      return fresh;
    }
    this.counters.misses += 1;

    if (!this.available) {
      this.counters.down += 1;
      return this.#graceOrThrow(key, 'account breaker open');
    }

    let viaValidate;
    try {
      viaValidate = await this.#callValidate(token);
    } catch (err) {
      this.lastProblem = err.cause || err.message;
      this.counters.fallbacks += 1;
      viaValidate = await this.#callMe(rawCookieHeader || `${this.cookieName}=${token}`);
      if (viaValidate === IdentityClient.NOTHING) {
        return this.#graceOrThrow(key, `account unreachable (${this.lastProblem})`);
      }
    }

    if (viaValidate === IdentityClient.NOTHING) {
      // /api/session/validate missing → cookie-authenticated twin, same shape (§1).
      this.counters.fallbacks += 1;
      viaValidate = await this.#callMe(rawCookieHeader || `${this.cookieName}=${token}`);
      if (viaValidate === IdentityClient.NOTHING) {
        return this.#graceOrThrow(key, this.lastProblem || 'no identity answer');
      }
    }

    if (!viaValidate) {
      this.#put(key, null);
      return null;
    }
    const user = IdentityClient.normalize(viaValidate);
    if (!user) {
      this.lastProblem = 'malformed identity response';
      return this.#graceOrThrow(key, this.lastProblem);
    }
    if (user.is_suspended) {
      // CONTRACTS §2: is_suspended blocks every service, and the cache makes that
      // stick for the TTL so a suspended account cannot squeeze one more write in.
      if (this.logger) this.logger.warn(`rejecting suspended user ${user.id}`);
      this.#put(key, null);
      return null;
    }
    this.#put(key, user);
    return user;
  }

  /** Nothing usable: throw so the caller renders the outage state instead of guessing. */
  #graceOrThrow(key, problem) {
    const stale = this.#graceGet(key);
    if (stale !== undefined) {
      this.counters.stale += 1;
      this.#put(key, stale); // re-arm: one probe per page, not one per asset
      return stale;
    }
    throw new PeerUnavailableError('account', problem);
  }

  async #callValidate(token) {
    const res = await this.http.get(IdentityClient.VALIDATE_PATH, {
      headers: { 'x-internal-token': this.config.internalSecret, 'x-session-token': String(token) },
    });
    if (res.status === 404 || res.status === 405) return IdentityClient.NOTHING;
    if (res.status === 401) return null;
    if (res.status === 403) {
      // Wrong shared secret is a misconfiguration, not a signed-out visitor.
      this.lastProblem = 'account rejected our X-Internal-Token (check CF_INTERNAL_SECRET)';
      if (this.logger) this.logger.error(this.lastProblem);
      return IdentityClient.NOTHING;
    }
    if (!res.ok || !res.body || !res.body.user) {
      this.lastProblem = `account answered HTTP ${res.status}`;
      return IdentityClient.NOTHING;
    }
    this.breaker.onSuccess();
    return res.body.user;
  }

  async #callMe(cookieHeader) {
    try {
      const res = await this.http.get(IdentityClient.ME_PATH, { headers: { cookie: cookieHeader } });
      if (res.status === 401) return null;
      if (!res.ok || !res.body || !res.body.user) {
        this.lastProblem = `account /api/me answered HTTP ${res.status}`;
        return IdentityClient.NOTHING;
      }
      this.breaker.onSuccess();
      return res.body.user;
    } catch (err) {
      this.lastProblem = err.cause || err.message;
      return IdentityClient.NOTHING;
    }
  }

  /**
   * GET /api/users/:id — a display name for the payer/recipient on a receipt.
   * Never throws: identity being down shows "User #7" instead of breaking the ledger
   * (ARCHITECTURE §9.1 rule 3).
   */
  async user(id) {
    const key = `c:${id}`;
    if (id === null || id === undefined || id === '') return null;
    const cached = this.#get(key);
    if (cached !== undefined) return cached;
    try {
      const res = await this.http.get(`/api/users/${encodeURIComponent(String(id))}`, {
        headers: { 'x-internal-token': this.config.internalSecret },
      });
      if (res.status === 404) {
        this.#put(key, null);
        return null;
      }
      const card = res.body && res.body.user;
      if (!res.ok || !card || card.id === undefined) return null;
      const value = {
        id: String(card.id),
        full_name: String(card.full_name || ''),
        role: String(card.role || ''),
        email: String(card.email || ''),
        avatar_seed: String(card.avatar_seed || ''),
      };
      this.#put(key, value);
      return value;
    } catch (err) {
      if (this.logger) this.logger.warn(`user card unavailable for user=${id}: ${err.cause || err.message}`);
      return null;
    }
  }

  /** Sequential, bounded, cache-friendly: one page of money rows at a time. */
  async users(ids) {
    const unique = Array.from(new Set((ids || [])
      .filter((v) => v !== null && v !== undefined && v !== '')
      .map((v) => String(v)))).slice(0, 40);
    const out = new Map();
    for (const id of unique) {
      // eslint-disable-next-line no-await-in-loop
      out.set(id, await this.user(id));
    }
    return out;
  }

  displayName(cardOrUser, fallbackId) {
    const name = String((cardOrUser && cardOrUser.full_name) || '').trim();
    if (name) return name;
    return fallbackId ? `User #${fallbackId}` : 'Unknown account';
  }

  emailFor(userOrCard, fallbackId) {
    const email = String((userOrCard && userOrCard.email) || '').trim();
    return email || `user${fallbackId}@accofinder.invalid`;
  }

  /**
   * Logout is forwarded to the account service (CONTRACTS §4: "no service writes
   * account.* directly, ever"); the local cache is dropped either way.
   */
  async logout(token, rawCookieHeader) {
    if (!token) return false;
    let revoked = false;
    try {
      const res = await this.http.post('/api/logout', {}, {
        headers: {
          cookie: rawCookieHeader || `${this.cookieName}=${token}`,
          'x-requested-with': 'fetch',
        },
      });
      revoked = res.ok;
    } catch (err) {
      if (this.logger) this.logger.warn(`logout forward failed: ${err.cause || err.message}`);
    }
    this.forget(token);
    return revoked;
  }

  forget(tokenOrHash) {
    const value = String(tokenOrHash || '');
    if (!value) return;
    this.cache.delete(value.length === 64 ? value : IdentityClient.hashToken(value));
    this.cache.delete(`u:${value.length === 64 ? value : IdentityClient.hashToken(value)}`);
  }

  /**
   * The grants this account holds, computed the way every desk computes them — see services/portal's
   * `IdentityClient.capabilities()`. Billing is the one surface that cannot afford to get this wrong twice: whose
   * money is whose is decided here, and a host whose role still reads `landlord` must keep the landlord's view of
   * the same ledger an approved host grant now describes.
   * @param {object} raw @returns {string[]}
   */
  static capabilities(raw) {
    const list = Array.isArray(raw.capabilities)
      ? raw.capabilities.map((c) => String(c).toLowerCase()).filter(Boolean)
      : [];
    if (raw.can_host) list.push('host');
    if (raw.can_provider) list.push('provider');
    const role = String(raw.role || '').toLowerCase();
    /* An administrator is back office *and* holds the write tier, which is how services/account publishes it
       (User::capabilities() emits 'staff' and 'admin'). Deriving the pair from the word here too is not a second
       source of truth: staff and admin have no grant column, so the word IS the grant, and an account service
       predating the 'admin' token would otherwise lock every administrator out of the admin tier until both
       services were redeployed in one order (docs/roles-applications-contracts-brief.md §3, §8). */
    if (role === 'admin') list.push('staff', 'admin');
    if (role === 'staff') list.push('staff');
    if (role === 'manager' || role === 'housekeeper' || role === 'agency') list.push('ops');
    /* host and provider are the two desks with a column of their own, so where the payload states one the column
       decides and the word cannot: brief §3 lets `role` remain for compatibility and forbids it from overriding a
       grant the register has withdrawn — a member whose provider desk was revoked must not keep reading as a
       provider because the label survived the decision (§11.4). The word stands in only for a payload that says
       nothing about either desk, which is an identity service older than 2026-12-15-role-grants.sql; without that
       arm every landlord on the platform loses the Host Portal for the length of a deploy order. */
    const says = (key) => Array.isArray(raw.capabilities) || (raw[key] !== undefined && raw[key] !== null);
    if (!says('can_host') && role === 'landlord') list.push('host');
    if (!says('can_provider') && role === 'provider') list.push('provider');
    return [...new Set(list)];
  }

  /**
   * Does this account hold any of these grants? (#59, roles brief §3 + §11.4)
   *
   * The one spelling of the question on this desk, so that a gate never compares `user.role` beside asking the
   * list. `capabilities` is idempotent — a payload this client already normalised folds to itself — so the answer
   * is the same whether the caller holds the raw identity card or the normalised user.
   * @param {object|null} user @param {...string} tokens @returns {boolean}
   */
  static holds(user, ...tokens) {
    if (!user) return false;
    const caps = IdentityClient.capabilities(user);
    return tokens.some((token) => caps.includes(token));
  }

  static normalize(raw) {
    if (!raw || raw.id === undefined || raw.id === null) return null;
    return {
      id: String(raw.id),
      email: String(raw.email === undefined ? '' : raw.email),
      full_name: String(raw.full_name === undefined ? '' : raw.full_name),
      role: String(raw.role === undefined ? '' : raw.role),
      is_verified: raw.is_verified === true || raw.is_verified === 1 || raw.is_verified === 't' || raw.is_verified === 'true',
      is_suspended: raw.is_suspended === true || raw.is_suspended === 1 || raw.is_suspended === 't',
      capabilities: IdentityClient.capabilities(raw),
    };
  }

  // -------------------------------------------------------------------- cache

  #get(key) {
    const hit = this.cache.get(key);
    if (!hit) return undefined;
    if (hit.expires <= Date.now()) {
      this.cache.delete(key);
      return undefined;
    }
    return hit.value;
  }

  #graceGet(key) {
    const hit = this.cache.get(key);
    if (!hit) return undefined;
    if (hit.expires + this.graceMs < Date.now()) return undefined;
    return hit.value;
  }

  #put(key, value) {
    if (this.cache.size > 5000) {
      const now = Date.now();
      for (const [k, v] of this.cache) if (v.expires <= now) this.cache.delete(k);
      if (this.cache.size > 5000) this.cache.clear();
    }
    this.cache.set(key, { value, expires: Date.now() + this.ttlMs });
  }

  state() {
    return {
      available: this.available,
      breaker: this.breaker.stateJson(),
      last_problem: this.lastProblem || null,
      cache_entries: this.cache.size,
      ...this.counters,
    };
  }
}

/** Sentinel: "this strategy told us nothing, try the next one / go stale". */
IdentityClient.NOTHING = Symbol('identity-nothing');

module.exports = { IdentityClient };
