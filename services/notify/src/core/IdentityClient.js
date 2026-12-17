'use strict';
const crypto = require('crypto');
const { HttpError } = require('./HttpError');
const { Http } = require('./Http');
const { CircuitBreaker } = require('./CircuitBreaker');

/**
 * IdentityClient — identity OVER HTTP, never over the database (docs/CONTRACTS.md §1,
 * user mandate: services talk to the account service, they do not read its schema).
 *
 *   GET <CF_ACCOUNT_INTERNAL>/api/session/validate
 *       X-Internal-Token: <CF_INTERNAL_SECRET>
 *       X-Session-Token:  <cf_session cookie value>
 *   200 → { user: { id, email, full_name, role, is_verified, is_suspended } }
 *   401 → { error: { code: 'unauthenticated' } }
 *
 * `GET /api/me` (cookie-forwarded, identical shape) is used as a fallback only when
 * the account service has no /api/session/validate yet, and each service also gets
 * display cards from `GET /api/users/:id` (that card carries NO email/phone — the
 * account service deliberately hides PII, which is why this engine keeps its own
 * `notify.recipient_contact` snapshot, see ContactRepo).
 *
 * Fault isolation (docs/ARCHITECTURE.md §9.2): every call is bounded by
 * CF_IDENTITY_TIMEOUT_MS (default **2 s**), retried once on connection errors only,
 * cached in-process for 60 s keyed by sha256(token), and guarded by a circuit
 * breaker — while the breaker is open we do not pile requests onto a dead account
 * service, we answer 503 `identity_unavailable` (App renders the friendly page).
 * Suspended users are rejected here (§2).
 */
class IdentityClient {
  static VALIDATE_PATH = '/api/session/validate';
  static ME_PATH = '/api/me';

  constructor({ config, logger, http = null } = {}) {
    this.config = config;
    this.logger = logger ? logger.child('identity') : null;
    this.http = http || new Http({ timeoutMs: config.identityTimeoutMs, logger: this.logger });
    this.ttlMs = config.sessionCacheMs || 60000;
    /** @type {Map<string,{value:any,expires:number}>} */
    this.cache = new Map();
    this.breaker = new CircuitBreaker({
      name: 'account',
      threshold: config.breaker.threshold,
      openMs: config.breaker.openMs,
      logger: this.logger,
    });
    this.counters = { hits: 0, misses: 0, fallbacks: 0, down: 0 };
    this.probeMissingForMs = 300000;
    this.validateMissingUntil = 0;
  }

  static hashToken(token) {
    return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
  }

  /** CONTRACTS §1: session values are 64 hex chars; anything else is not a token. */
  static looksLikeToken(token) {
    return typeof token === 'string' && /^[0-9a-f]{64}$/i.test(token);
  }

  /** false while the account breaker is open → callers degrade, never queue up. */
  get available() { return this.breaker.allow; }

  // ------------------------------------------------------------------- cache

  #get(key) {
    const hit = this.cache.get(key);
    if (!hit) return undefined;
    if (hit.expires <= Date.now()) {
      this.cache.delete(key);
      return undefined;
    }
    this.counters.hits += 1;
    return hit.value;
  }

  #put(key, value) {
    if (this.cache.size > 2000) this.#prune();
    this.cache.set(key, { value, expires: Date.now() + this.ttlMs });
  }

  #prune() {
    const now = Date.now();
    for (const [k, v] of this.cache) if (v.expires <= now) this.cache.delete(k);
  }

  /** Drop cached identity (logout, or after a session-changing action). */
  forget(tokenOrHash) {
    const value = String(tokenOrHash || '');
    if (!value) return;
    const hash = IdentityClient.looksLikeToken(value) ? IdentityClient.hashToken(value) : value;
    this.cache.delete(`u:${hash}`);
    this.cache.delete(hash);
    this.cache.delete(value);
  }

  // -------------------------------------------------------------- host list

  /** Internal origin first, browser-facing account origin as a second attempt. */
  #hosts() {
    const out = [{ base: this.config.accountInternalUrl, label: 'internal' }];
    const publicOrigin = String(this.config.accountUrl || '').replace(/\/+$/, '');
    if (publicOrigin && publicOrigin !== out[0].base) out.push({ base: publicOrigin, label: 'public' });
    return out.filter((h) => /^https?:\/\//.test(h.base));
  }

  /**
   * The grants this account holds, computed the way every desk computes them — see services/portal's
   * `IdentityClient.capabilities()` for the full reasoning. The list is what makes §2.5's owner gate mean
   * "approved to host" rather than "the column says landlord"; the `role` arms keep an unmigrated identity
   * service from reading a vetted host as somebody who lost their desk.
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

  static normalize(raw) {
    if (!raw || raw.id === undefined || raw.id === null) return null;
    const truthy = (v) => v === true || v === 1 || v === 't' || v === 'true';
    return {
      id: String(raw.id),
      email: raw.email === undefined ? '' : String(raw.email),
      full_name: raw.full_name === undefined ? '' : String(raw.full_name),
      role: raw.role === undefined ? '' : String(raw.role),
      is_verified: truthy(raw.is_verified),
      is_suspended: truthy(raw.is_suspended),
      suspended_reported: raw.is_suspended !== undefined && raw.is_suspended !== null,
      capabilities: IdentityClient.capabilities(raw),
    };
  }

  // ---------------------------------------------------------------- identity

  /**
   * Resolve a cf_session cookie value to the signed-in user.
   * @param {string} token raw cookie value
   * @param {string} [rawCookieHeader] caller's full Cookie header (for the /api/me fallback)
   * @returns {Promise<object|null>} null = definitively not signed in
   * @throws {HttpError} 503 identity_unavailable when the account service cannot answer
   */
  async validate(token, rawCookieHeader) {
    if (!IdentityClient.looksLikeToken(token)) return null;
    const hash = IdentityClient.hashToken(token);
    const key = `u:${hash}`;
    const cached = this.#get(key);
    if (cached !== undefined) return cached;
    this.counters.misses += 1;

    if (!this.available) {
      this.counters.down += 1;
      throw HttpError.identityUnavailable(`The account service is not answering (${this.breaker.lastProblem || 'circuit open'})`);
    }

    const problems = [];
    let sawOnlyMissing = false;
    const strategies = [];
    if (Date.now() > this.validateMissingUntil) {
      strategies.push({ path: IdentityClient.VALIDATE_PATH, headers: { 'X-Session-Token': String(token) } });
    }
    strategies.push({
      path: IdentityClient.ME_PATH,
      headers: { Cookie: rawCookieHeader || `${this.config.cookieName}=${token}` },
    });

    // The fan-out below is serial, so without a shared budget a slow account service
    // stalls every authenticated request for strategies × hosts × retries. One deadline
    // for the whole resolve, split evenly across the attempts left, no per-call retry
    // (the fan-out already gives redundant tries): degrade in ~3 s whatever account does.
    const hosts = this.#hosts();
    const attempts = Math.max(1, strategies.length * hosts.length);
    const deadline = Date.now() + Math.min(3000, Math.max(800, this.http.timeoutMs * attempts));
    let left = attempts;

    for (const strategy of strategies) {
      if (deadline - Date.now() <= 0) break;
      for (const host of hosts) {
        const slice = Math.max(250, Math.floor((deadline - Date.now()) / left));
        left -= 1;
        if (deadline - Date.now() <= 0) {
          problems.push('identity budget spent');
          break;
        }
        // eslint-disable-next-line no-await-in-loop
        const res = await this.http.get(`${host.base}${strategy.path}`, {
          headers: { 'X-Internal-Token': this.config.internalSecret, ...strategy.headers },
          timeoutMs: slice,
          retries: 0,
        });
        if (res.problem) { problems.push(`${host.label}: ${res.problem}`); continue; }
        if (res.status === 404 || res.status === 405) { sawOnlyMissing = true; continue; }
        if (res.status === 401 || res.status === 403) {
          // 403 from account means the shared secret was rejected — that is a
          // misconfiguration, not a logged-out user, so do NOT cache a negative.
          if (res.status === 403) { problems.push(`${host.label}: rejected the internal token`); continue; }
          this.breaker.recordSuccess();
          this.#put(key, null);
          return null;
        }
        if (res.status >= 500) { problems.push(`${host.label}: HTTP ${res.status}`); continue; }
        const user = IdentityClient.normalize(res.body && res.body.user);
        if (!user) { problems.push(`${host.label}: malformed identity response`); continue; }
        if (strategy.path === IdentityClient.ME_PATH && sawOnlyMissing) {
          this.validateMissingUntil = Date.now() + this.probeMissingForMs;
        }
        if (strategy.path !== IdentityClient.VALIDATE_PATH) this.counters.fallbacks += 1;
        this.breaker.recordSuccess();
        if (user.is_suspended) {
          if (this.logger) this.logger.warn(`rejecting suspended user ${user.id}`);
          this.#put(key, null);
          return null;
        }
        this.#put(key, user);
        return user;
      }
    }

    this.counters.down += 1;
    this.breaker.recordFailure(problems[0] || 'no response');
    if (sawOnlyMissing && problems.length === 0) {
      this.validateMissingUntil = Date.now() + this.probeMissingForMs;
      throw HttpError.identityUnavailable('The identity service exposes no session endpoint yet (/api/session/validate and /api/me are missing)');
    }
    throw HttpError.identityUnavailable(`Identity service unavailable (${problems.slice(0, 2).join('; ') || 'no response'})`);
  }

  /** Convenience: the raw cookie header + token from an Express request. */
  async userFromRequest(req) {
    const token = req && req.sessionToken ? req.sessionToken : null;
    if (!token) return null;
    return this.validate(token, req.headers && req.headers.cookie);
  }

  // ------------------------------------------------------------ user cards

  /**
   * `GET /api/users/:id` — public display card (id, full_name, role, avatar_seed).
   * Never throws: an unreachable account service degrades to `null` so the inbox
   * still renders; the engine only uses it for names, never for delivery.
   */
  async user(id) {
    const key = `c:${id}`;
    if (id === null || id === undefined || id === '') return null;
    const cached = this.#get(key);
    if (cached !== undefined) return cached;

    for (const host of this.#hosts()) {
      // eslint-disable-next-line no-await-in-loop
      const res = await this.http.get(`${host.base}/api/users/${encodeURIComponent(String(id))}`, {
        headers: { 'X-Internal-Token': this.config.internalSecret },
      });
      if (res.problem) continue;
      if (res.status === 404) { this.#put(key, null); return null; }
      if (res.status >= 400) continue;
      const card = res.body && res.body.user;
      if (!card || card.id === undefined) continue;
      const value = {
        id: String(card.id),
        full_name: String(card.full_name || ''),
        role: String(card.role || ''),
        avatar_seed: card.avatar_seed ? String(card.avatar_seed) : '',
        // No contact fields: this card belongs to whoever a notification is *about*, and the
        // engine addresses people only from their own session or a caller's `to.email`.
      };
      this.breaker.recordSuccess();
      this.#put(key, value);
      return value;
    }
    if (this.logger) this.logger.warn(`user card unavailable for user=${id} (identity down?)`);
    return null;
  }

  /** Display name with a graceful fallback for anonymous/unknown users. */
  displayName(cardOrUser, fallbackId) {
    const name = (cardOrUser && cardOrUser.full_name || '').trim();
    if (name) return name;
    return fallbackId ? `User #${fallbackId}` : 'Unknown user';
  }

  // ---------------------------------------------------------------- logout

  /** Proxy the caller's logout to account (CONTRACTS §4: only PHP writes sessions). */
  async logout(token, rawCookieHeader) {
    const cookieHeader = rawCookieHeader || `${this.config.cookieName}=${token}`;
    let revoked = false;
    if (token) {
      for (const host of this.#hosts()) {
        // eslint-disable-next-line no-await-in-loop
        const res = await this.http.post(`${host.base}/api/logout`, {}, {
          headers: { Cookie: cookieHeader, 'X-Requested-With': 'fetch' },
        });
        if (res.status >= 200 && res.status < 300) { revoked = true; break; }
        this.breaker.recordFailure(res.problem || `HTTP ${res.status}`);
      }
      this.forget(IdentityClient.hashToken(token));
    }
    if (this.logger) this.logger.info(`logout forwarded revoked=${revoked ? 'yes' : 'no'}`);
    return revoked;
  }

  /**
   * Active reachability check for GET /api/ready. `available` cannot answer this
   * question: a breaker nobody has tripped is closed, so a service that has never
   * called account reports fine while account is down. Probe its /healthz and feed
   * the outcome back through the breaker so readiness and real traffic agree.
   *
   * @returns {Promise<{ok:boolean, detail:string}>}
   */
  async probe() {
    const host = this.#hosts()[0];
    if (!host) return { ok: false, detail: 'no account url configured' };
    const res = await this.http.get(`${host.base}/healthz`, {
      timeoutMs: Math.min(this.http.timeoutMs || 1500, 1500),
    });
    if (res.status === 0) {
      this.breaker.recordFailure(res.problem || 'unreachable');

      return { ok: false, detail: `${host.label} ${host.base} unreachable (${res.problem || 'no response'})` };
    }
    if (res.status >= 500) {
      this.breaker.recordFailure(`health ${res.status}`);

      return { ok: false, detail: `${host.label} answered ${res.status}` };
    }
    this.breaker.recordSuccess();
    if (res.status >= 300) {
      // something is listening but has no /healthz: reachable, so not a fail-fast state
      return { ok: true, detail: `reachable (${host.label} answered ${res.status})` };
    }

    return { ok: true, detail: 'ok' };
  }

  get stats() {
    return {
      entries: this.cache.size,
      available: this.available,
      ...this.counters,
      breaker: this.breaker.state(),
    };
  }
}

module.exports = { IdentityClient };
