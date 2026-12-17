'use strict';
const crypto = require('crypto');
const { HttpError } = require('./HttpError');
const { CircuitBreaker } = require('./CircuitBreaker');

/**
 * IdentityClient — identity OVER HTTP, never over the database (docs/CONTRACTS.md §1,
 * user mandate: services talk to the account service, they do not read its schema).
 *
 * Primary call:
 *   GET <CF_ACCOUNT_INTERNAL>/api/session/validate
 *       X-Internal-Token: <CF_INTERNAL_SECRET>
 *       X-Session-Token:  <cf_session cookie value>
 *   200 → { user: { id, email, full_name, role, is_verified, [is_suspended] } }
 *   401 → { error: { code: 'unauthenticated' } }
 *
 * The account service is built in parallel and may not ship /api/session/validate yet,
 * so a 404/405 makes us fall back to the browser-facing
 *   GET <CF_ACCOUNT_INTERNAL>/api/me     Cookie: cf_session=<value>
 * (same shape, cookie-forwarded) and remember that the internal endpoint is missing so
 * later requests skip the extra hop. Every call is retried against the public account
 * origin if the internal host is unreachable.
 *
 * Results are cached in-process for 60 s keyed by sha256(token) / user id, so a page
 * with several jobs does not add an HTTP hop per row. Account being down surfaces as
 * HttpError 503 `identity_unavailable` (App renders the friendly page — never a crash),
 * EXCEPT for a session this process already resolved: ARCHITECTURE §9.3 keeps a signed-in
 * provider working for CF_IDENTITY_STALE_MS past the TTL (stale-while-error) instead of
 * logging people out because one service blinked. A definitive 401 is never stretched.
 *
 * ARCHITECTURE §9.1.2 adds the third guard: one circuit breaker for the account peer.
 * While it is open nothing is dialled at all and the caller gets the very same 503
 * `identity_unavailable`, whose message says the circuit is open — so no call site
 * branches on a new error. Only connection-level failures count; a host that answers
 * 401/403/500 has proven it is alive.
 */
class IdentityClient {
  constructor({ config, logger, fetchImpl = null } = {}) {
    this.config = config;
    this.logger = logger;
    this.fetch = fetchImpl || ((url, init) => fetch(url, init));
    this.ttlMs = config.sessionCacheMs || 60000;
    this.timeoutMs = config.identityTimeoutMs || 2000;
    this.staleGraceMs = Number(config.identityStaleGraceMs) || 0;
    this.breaker = new CircuitBreaker({
      name: 'account',
      threshold: Number(config.breakerThreshold) || 3,
      openMs: Number(config.breakerMs) || 15000,
      logger,
    });
    /** @type {Map<string,{value:any,expires:number,staleUntil:number}>} */
    this.cache = new Map();
    this.probeMissingForMs = 300000; // re-probe /api/session/validate every 5 min
    this.validateMissingUntil = 0;
    this.statsCount = {
      hits: 0, misses: 0, fallbacks: 0, down: 0, staleServed: 0, breakerSkips: 0,
    };
  }

  static hashToken(token) {
    return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
  }

  /** CONTRACTS §1: session values are 64 hex chars; anything else is not a token. */
  static looksLikeToken(token) {
    return typeof token === 'string' && /^[0-9a-f]{64}$/i.test(token);
  }

  // ------------------------------------------------------------------- cache

  #get(key) {
    const hit = this.cache.get(key);
    if (!hit) return undefined;
    if (hit.expires <= Date.now()) {
      // Kept on purpose: this is the row the §9.3 grace window may still serve.
      return undefined;
    }
    this.statsCount.hits += 1;
    return hit.value;
  }

  #put(key, value) {
    if (this.cache.size > 1000) this.#prune();
    const expires = Date.now() + this.ttlMs;
    this.cache.set(key, { value, expires, staleUntil: expires + this.staleGraceMs });
  }

  /**
   * ARCHITECTURE §9.3: during an account outage a session that was already resolved
   * keeps working. Only ever returns a real user — a cached "not signed in" is never
   * resurrected, and once the grace window is gone the caller gets the 503 page.
   */
  #stale(key) {
    const hit = this.cache.get(key);
    if (!hit || !hit.value || Date.now() > hit.staleUntil) return undefined;
    return hit.value;
  }

  #prune() {
    const now = Date.now();
    for (const [k, v] of this.cache) if (v.expires <= now) this.cache.delete(k);
  }

  /** Drop cached identity (logout, or after a session-changing action). */
  forget(tokenOrHash) {
    const value = String(tokenOrHash || '');
    if (!value) return;
    this.cache.delete(value);
    this.cache.delete(`u:${IdentityClient.hashToken(value)}`);
  }

  // ------------------------------------------------------------- http helper

  /** Ordered candidate origins: internal first, public account origin second. */
  #hosts() {
    const out = [{ base: this.config.accountInternalUrl, label: 'internal' }];
    const publicOrigin = String(this.config.accountUrl || '').replace(/\/+$/, '');
    if (publicOrigin && publicOrigin !== out[0].base) out.push({ base: publicOrigin, label: 'public' });
    return out.filter((h) => /^https?:\/\//.test(h.base));
  }

  /**
   * One dial of one host, never throwing. §9.1.2: the breaker is consulted before a
   * socket exists, and a refusal is reported as a transport error so `validate` answers
   * with the 503 every caller already handles and `user` degrades to null as designed.
   */
  async #request(host, path, headers) {
    if (!this.breaker.allow()) {
      this.statsCount.breakerSkips += 1;
      return { status: 0, data: null, host: host.label, transportError: `circuit open (${this.breaker.lastProblem || 'unreachable'})` };
    }
    const url = `${host.base}${path}`;
    try {
      const res = await this.fetch(url, {
        method: 'GET',
        headers: { Accept: 'application/json', ...headers },
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
        cache: 'no-store',
      });
      this.breaker.onSuccess();
      const text = await res.text().catch(() => '');
      let data = null;
      if (text) {
        try { data = JSON.parse(text); } catch (err) { data = { raw: text.slice(0, 200) }; }
      }
      return { status: res.status, data, host: host.label };
    } catch (err) {
      const deadline = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
      const reason = deadline ? 'timeout' : (err && err.message) || 'unreachable';
      this.breaker.onFailure(reason);
      return { status: 0, data: null, host: host.label, transportError: reason, deadline };
    }
  }

  async #postLogout(host, headers) {
    if (!this.breaker.allow()) {
      this.statsCount.breakerSkips += 1;
      return { status: 0, ok: false, transportError: `circuit open (${this.breaker.lastProblem || 'unreachable'})` };
    }
    try {
      const res = await this.fetch(`${host.base}/api/logout`, {
        method: 'POST',
        headers: { Accept: 'application/json', ...headers },
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      this.breaker.onSuccess();
      return { status: res.status, ok: res.ok };
    } catch (err) {
      const deadline = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
      const reason = deadline ? 'timeout' : (err && err.message) || 'unreachable';
      this.breaker.onFailure(reason);
      return { status: 0, ok: false, transportError: reason, deadline };
    }
  }

  static #isMissing(status) {
    return status === 404 || status === 405;
  }

  static #isNegative(status) {
    return status === 400 || status === 401 || status === 403;
  }

  /**
   * The desks this account may open, as the identity service computed them (brief §3).
   *
   * Same rule as services/portal's client, and for the same reason: the answer to "may you work this desk" is a
   * list now, not the one `role` word the service was built against. `can_host`/`can_provider` are folded in
   * because a public card carries the flags without the list, and the `role` arms are the shim for an account
   * service predating §3 — a desk that has not been updated still reads `role`, and `role` is still maintained.
   *
   * @param {object} raw the session-shaped user
   * @returns {string[]}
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
   * A desk grant read straight off its column — the only place the current answer lives.
   *
   * `capabilities()` is right for a session, where widening from the legacy `role` mirror is the point: an
   * account service predating brief §3 sends no columns at all, and a member whose role still says `provider`
   * should get the desk. A directory filter needs the opposite bias, because the mirror goes stale by design.
   * `UserRepository::setCapabilities()` never touches `role`, `AuthService::adminSetRole()` writes the word
   * without the column, and rows written before the columns exist carry whatever the sign-up radio said — the
   * desk decisions in `RoleApplicationService.php` repoint the word as they go, but nothing forces every writer
   * to follow. A provider revoked while they still hosted once kept reading `role = 'provider'`, and rows minted
   * by that era are still in the register: filtered through the mirror such a row lists as an available provider
   * forever — requirement 4 failing in exactly the multi-role case the redesign exists for. So a reported column
   * answers, and the mirror is used only when the column is absent.
   *
   * @param {object} raw the user row as account returned it
   * @param {string} column `can_provider` or `can_host`
   * @returns {boolean|null} null when the peer did not report the column at all
   */
  static grantColumn(raw, column) {
    const value = raw ? raw[column] : undefined;
    if (value === undefined || value === null || value === '') return null;
    return value === true || value === 1 || value === '1' || value === 't' || value === 'true';
  }

  static #normalize(raw) {
    if (!raw || raw.id === undefined || raw.id === null) return null;
    return {
      id: String(raw.id),
      email: raw.email === undefined ? '' : String(raw.email),
      full_name: raw.full_name === undefined ? '' : String(raw.full_name),
      role: raw.role === undefined ? '' : String(raw.role),
      is_verified: raw.is_verified === true || raw.is_verified === 1 || raw.is_verified === 't' || raw.is_verified === 'true',
      // /api/me does not expose is_suspended yet; absent means "not reported as suspended"
      is_suspended: raw.is_suspended === true || raw.is_suspended === 1 || raw.is_suspended === 't',
      suspended_reported: raw.is_suspended !== undefined && raw.is_suspended !== null,
      capabilities: IdentityClient.capabilities(raw),
    };
  }

  // ---------------------------------------------------------------- identity

  /**
   * Resolve a cf_session cookie value to the signed-in user.
   * @param {string} token raw cookie value
   * @param {string} [rawCookieHeader] caller's full Cookie header (used by /api/me fallback)
   * @returns {Promise<object|null>} null = definitively not signed in
   * @throws {HttpError} 503 identity_unavailable when the account service cannot answer
   */
  async validate(token, rawCookieHeader) {
    if (!IdentityClient.looksLikeToken(token)) return null;
    const key = `u:${IdentityClient.hashToken(token)}`;
    const cached = this.#get(key);
    if (cached !== undefined) return cached;
    this.statsCount.misses += 1;

    const cookieHeader = rawCookieHeader || `${this.config.cookieName}=${token}`;
    const hosts = this.#hosts();
    const problems = [];
    let sawOnlyMissing = false;

    if (Date.now() > this.validateMissingUntil) {
      for (const host of hosts) {
        const res = await this.#request(host, '/api/session/validate', {
          'X-Internal-Token': this.config.internalSecret,
          'X-Session-Token': String(token),
        });
        if (res.transportError) {
          problems.push(`${host.label}: ${res.transportError}`);
          // The budget is already spent; a second origin would cost it again.
          if (res.deadline) break;
          continue;
        }
        if (IdentityClient.#isMissing(res.status)) { sawOnlyMissing = true; continue; }
        if (IdentityClient.#isNegative(res.status)) {
          this.#put(key, null);
          return null;
        }
        if (res.status >= 500) { problems.push(`${host.label}: HTTP ${res.status}`); continue; }
        const user = IdentityClient.#normalize(res.data && res.data.user);
        if (!user) { problems.push(`${host.label}: malformed validate response`); continue; }
        this.#put(key, user);
        return user;
      }
    }

    // Fallback (CONTRACTS §1 shape is identical, but authenticated by the cookie itself).
    this.statsCount.fallbacks += 1;
    for (const host of hosts) {
      const res = await this.#request(host, '/api/me', { Cookie: cookieHeader });
      if (res.transportError) { problems.push(`${host.label}: ${res.transportError}`); continue; }
      if (IdentityClient.#isMissing(res.status)) { sawOnlyMissing = true; continue; }
      if (IdentityClient.#isNegative(res.status)) {
        // A 401 from /api/me is the account service saying "no valid session".
        if (res.status === 401) {
          this.#put(key, null);
          return null;
        }
        problems.push(`${host.label}: HTTP ${res.status}`);
        continue;
      }
      if (res.status >= 500) { problems.push(`${host.label}: HTTP ${res.status}`); continue; }
      const user = IdentityClient.#normalize(res.data && res.data.user);
      if (!user) { problems.push(`${host.label}: malformed /api/me response`); continue; }
      if (sawOnlyMissing) this.validateMissingUntil = Date.now() + this.probeMissingForMs;
      this.#put(key, user);
      return user;
    }

    this.statsCount.down += 1;
    // §9.3: the account service is not answering. A session this process already
    // resolved keeps working for the grace window; only genuinely new sign-ins fail.
    const stale = this.#stale(key);
    if (stale) {
      this.statsCount.staleServed += 1;
      if (!this.staleWarned) {
        this.staleWarned = true;
        if (this.logger) {
          this.logger.warn(`identity unreachable — serving cached session user=${stale.id} `
            + `for up to ${this.staleGraceMs}ms (§9.3); reset with a restart`);
        }
        setTimeout(() => { this.staleWarned = false; }, this.ttlMs).unref?.();
      }
      return stale;
    }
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
   * GET /api/users/:id — display card for a landlord/tenant named on a job.
   * Never throws: an unreachable account service degrades to `null` so the job
   * page still renders (the name shows as "User #123" instead).
   * @returns {Promise<{id:string,full_name:string,role:string,avatar_seed?:string}|null>}
   */
  async user(id) {
    const key = `c:${id}`;
    if (id === null || id === undefined || id === '') return null;
    const cached = this.#get(key);
    if (cached !== undefined) return cached;

    for (const host of this.#hosts()) {
      const res = await this.#request(host, `/api/users/${encodeURIComponent(String(id))}`, {
        'X-Internal-Token': this.config.internalSecret,
      });
      if (res.transportError) { if (res.deadline) break; continue; }
      if (res.status === 404) { this.#put(key, null); return null; }
      if (res.status >= 400) continue;
      const card = res.data && res.data.user;
      if (!card || card.id === undefined) continue;
      const value = {
        id: String(card.id),
        full_name: String(card.full_name || ''),
        role: String(card.role || ''),
        avatar_seed: card.avatar_seed ? String(card.avatar_seed) : '',
        city: card.city ? String(card.city) : '',
      };
      this.#put(key, value);
      return value;
    }
    if (this.logger) this.logger.warn(`user card unavailable for user=${id} (identity down?)`);
    return null;
  }

  /** Batched cards for a page of jobs (sequential, cache-friendly, bounded). */
  async users(ids) {
    const unique = Array.from(new Set((ids || []).filter((v) => v !== null && v !== undefined && v !== '')
      .map((v) => String(v)))).slice(0, 40);
    const out = new Map();
    for (const id of unique) {
      // eslint-disable-next-line no-await-in-loop
      out.set(id, await this.user(id));
    }
    return out;
  }

  /**
   * GET /api/internal/users?ids=… — the grants behind a page of directory rows (roles brief §6, requirement 4).
   *
   * This exists because two facts about a provider live in two services, and the directory only holds one of
   * them: `maintenance.provider_profile.verification` says what the last approval published, while
   * `account.users.can_provider` says whether the person still holds the desk. A row can therefore read
   * `verified` while its owner was revoked from another screen. Reading the grant is what turns that from an
   * invisible lie into a filtered row.
   *
   * One batched call per page, never one per row: a directory listing is this desk's busiest read, and a check
   * that costs sixty round trips is a check that gets switched off. `toPublicCard()` cannot answer it either —
   * a card carries no grants by design (brief §3), so only its `role` arm would ever fire, and an account
   * approved under a different role word would read as ungranted.
   *
   * The answer is column-first (see `grantColumn()`): a revoked-but-still-hosting member must drop out of the
   * directory even though account keeps their legacy `role` mirror pointing at this desk.
   *
   * @returns {Promise<{ok:boolean, records:Map<string,object>, asked:Set<string>, problem:string|null}>}
   *          `ok:false` means the identity service refused to answer, and the caller must keep its current
   *          behaviour rather than drop rows on a guess (§9.1: an unavailable peer is not a denial). `asked` is
   *          the id set the answer actually covers, so a caller that asked for more than the batch limit can tell
   *          "this row was checked and failed" from "this row was never looked at".
   */
  async grants(ids) {
    const unique = Array.from(new Set((ids || [])
      .filter((v) => v !== null && v !== undefined && v !== '')
      .map((v) => String(v))
      .filter((v) => /^[0-9]+$/.test(v)))).slice(0, 100);
    const asked = new Set(unique);
    if (!unique.length) return { ok: true, records: new Map(), asked, problem: null };

    const headers = { 'X-Internal-Token': this.config.internalSecret };
    for (const host of [{ base: this.config.accountInternalUrl, label: 'internal' }]) {
      const res = await this.#request(host, `/api/internal/users?ids=${encodeURIComponent(unique.join(','))}&per_page=100`, headers);
      if (res.transportError) {
        return { ok: false, records: new Map(), asked: new Set(), problem: res.transportError };
      }
      // 404/405 is an account service that predates the §4 `ids` filter. That is a peer to deploy, not a reason
      // to hide providers, so it degrades the same way an outage does — and says which one it was.
      if (IdentityClient.#isMissing(res.status)) {
        return { ok: false, records: new Map(), asked: new Set(), problem: 'account has no ids filter on GET /api/internal/users' };
      }
      if (res.status >= 400) return { ok: false, records: new Map(), asked: new Set(), problem: `HTTP ${res.status}` };
      const rows = (res.data && res.data.users) || [];
      const records = new Map();
      for (const raw of rows) {
        if (!raw || raw.id === undefined || raw.id === null) continue;
        const capabilities = IdentityClient.capabilities(raw);
        const provider = IdentityClient.grantColumn(raw, 'can_provider');
        const host = IdentityClient.grantColumn(raw, 'can_host');
        records.set(String(raw.id), {
          capabilities,
          provider: provider === null ? capabilities.includes('provider') : provider,
          host: host === null ? capabilities.includes('host') : host,
          suspended: raw.is_suspended === true || raw.is_suspended === 1 || raw.is_suspended === 't',
        });
      }
      return { ok: true, records, asked, problem: null };
    }
    return { ok: false, records: new Map(), asked: new Set(), problem: 'unreachable' };
  }

  /** Display name with a graceful fallback for anonymous/unknown users. */
  displayName(cardOrUser, fallbackId) {
    const name = (cardOrUser && cardOrUser.full_name || '').trim();
    if (name) return name;
    return fallbackId ? `User #${fallbackId}` : 'Unknown user';
  }

  // ---------------------------------------------------------------- logout

  /**
   * Proxy the caller's logout to the account service (CONTRACTS §4: no other service
   * writes account.* directly), then drop the local cache entry.
   * @returns {Promise<boolean>} true when account confirmed the revocation
   */
  async logout(token, rawCookieHeader) {
    const cookieHeader = rawCookieHeader || `${this.config.cookieName}=${token}`;
    let revoked = false;
    if (token) {
      for (const host of this.#hosts()) {
        // eslint-disable-next-line no-await-in-loop
        // account rejects state-changing calls without this header (403 csrf_check_failed),
        // so the forwarded logout must carry it — as portal and web already do.
        const res = await this.#postLogout(host, {
          Cookie: cookieHeader,
          'X-Requested-With': 'fetch',
        });
        if (res.ok) { revoked = true; break; }
        if (res.deadline) break;
        if (!res.transportError && IdentityClient.#isMissing(res.status)) continue;
      }
      this.forget(token);
    }
    if (this.logger) this.logger.info(`logout forwarded revoked=${revoked ? 'yes' : 'no'}`);
    return revoked;
  }

  get stats() {
    return {
      entries: this.cache.size,
      ...this.statsCount,
      // Same shape as MarketClient.stats.breakers — ready()/health() read one key per peer.
      breakers: { account: { failures: this.breaker.failures, open: this.breaker.isBroken() } },
      validateFallbackActive: Date.now() < this.validateMissingUntil,
    };
  }
}

module.exports = { IdentityClient };
