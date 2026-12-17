'use strict';
const crypto = require('crypto');
const { HttpClient } = require('./HttpClient');
const { HttpError } = require('./HttpError');

/**
 * IdentityClient — every contact with the account service (docs/CONTRACTS.md §1 + §4).
 *
 * Identity is HTTP or nothing: this portal holds no query against the `account` schema.
 * Identity reads go through the two §4 internal endpoints below, so the account service
 * decides which fields a back office may see and the token decides who may ask — a staff
 * deployment cannot read a column it was never given. Calls made here:
 *
 *   GET  /api/session/validate     X-Internal-Token + X-Session-Token  → {user} | 401
 *   GET  /api/internal/users?q=&role=&capability=&verified=&suspended=&page=  → {users,total} (§4)
 *   GET  /api/internal/users/:id                                          → {user} record
 *   POST /api/internal/admin/:user_id {action, role?, admin_id, reason}   (§4)
 *   POST /api/verify/request + /api/verify/confirm                       (§2, dev OTP path)
 *   POST /api/logout                                                     (§4 proxy)
 *
 * Sessions are cached in-process for 60 s keyed by sha256(token) so a page with
 * several assets does not add one hop each (§1). A peer that cannot be reached
 * raises 503 `identity_unavailable`, which App renders as the friendly unavailable
 * page — never a crash.
 */
class IdentityClient {
  constructor({ config, logger, http = null }) {
    this.config = config;
    this.logger = logger;
    this.http = http || new HttpClient({
      baseUrl: config.accountApi,
      name: 'identity',
      timeoutMs: config.identityTimeoutMs,
      logger,
      threshold: config.breakerThreshold,
      openMs: config.breakerOpenMs,
    });
    this.ttlMs = config.sessionCacheMs;
    this.cacheMax = config.sessionCacheMax;
    /** @type {Map<string,{value:any,expires:number}>} */
    this.cache = new Map();
    this.statsCount = { hits: 0, misses: 0, cardHits: 0, cardMisses: 0 };
    /** Set once account answers 404 for the directory endpoint (§4 gap). */
    this.directoryMissingUntil = 0;
  }

  static hashToken(token) {
    return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
  }

  /** CONTRACTS §1: session values are 64 hex chars; anything else is not a token. */
  static looksLikeToken(token) {
    return typeof token === 'string' && /^[0-9a-f]{64}$/i.test(token);
  }

  static flag(value) {
    return value === true || value === 1 || value === 't' || value === '1';
  }

  /**
   * The grants this account holds, computed the way every desk computes them — see services/portal's
   * `IdentityClient.capabilities()` for the reasoning. staff's desk is the platform review console, so the word it
   * has to get right is `staff`; the rest travel with it because this is the same payload §4's admin console
   * reads back for every member it lists.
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

  /** The /api/session/validate projection, normalised so the portal can trust types. */
  static sessionUser(raw) {
    if (!raw || raw.id === undefined || raw.id === null) return null;
    return {
      id: String(raw.id),
      email: String(raw.email || ''),
      full_name: String(raw.full_name || ''),
      role: String(raw.role || ''),
      is_verified: IdentityClient.flag(raw.is_verified),
      is_suspended: IdentityClient.flag(raw.is_suspended),
      capabilities: IdentityClient.capabilities(raw),
    };
  }

  // ------------------------------------------------------------------- cache

  #get(key) {
    const hit = this.cache.get(key);
    if (!hit) return undefined;
    if (hit.expires <= Date.now()) {
      this.cache.delete(key);
      return undefined;
    }
    this.statsCount.hits += 1;
    return hit.value;
  }

  #put(key, value) {
    if (this.cache.size >= this.cacheMax) this.#prune();
    this.cache.set(key, { value, expires: Date.now() + this.ttlMs });
  }

  #prune() {
    const now = Date.now();
    for (const [key, hit] of this.cache) if (hit.expires <= now) this.cache.delete(key);
    if (this.cache.size >= this.cacheMax) {
      for (const key of Array.from(this.cache.keys()).slice(0, Math.ceil(this.cache.size / 2))) {
        this.cache.delete(key);
      }
    }
  }

  /** Drop one cached identity (logout) or one cached user card. Accepts token or hash. */
  forget(tokenOrHash, userId = null) {
    const value = String(tokenOrHash || '');
    if (userId !== null && userId !== undefined && userId !== '') this.cache.delete(`u:${userId}`);
    if (!value) return;
    this.cache.delete(`s:${value}`);
    if (IdentityClient.looksLikeToken(value)) this.cache.delete(`s:${IdentityClient.hashToken(value)}`);
  }

  headers() {
    return { 'X-Internal-Token': this.config.internalSecret };
  }

  // --------------------------------------------------------------- identity

  /**
   * @param {string} token raw cf_session cookie value
   * @param {string|null} cookieHeader caller's Cookie header, forwarded verbatim
   * @returns {Promise<object|null>} null = definitively signed out
   * @throws {HttpError} 503 when account cannot answer (§1 friendly degradation)
   */
  async validate(token, cookieHeader = null) {
    if (!IdentityClient.looksLikeToken(token)) return null;
    const key = `s:${IdentityClient.hashToken(token)}`;
    const cached = this.#get(key);
    if (cached !== undefined) return cached;
    this.statsCount.misses += 1;

    const headers = { ...this.headers(), 'X-Session-Token': String(token) };
    if (cookieHeader) headers.Cookie = cookieHeader;

    const { status, data } = await this.http.get('/api/session/validate', headers)
      .catch((err) => {
        if (err instanceof HttpError && err.status === 503) err.code = 'identity_unavailable';
        throw err;
      });

    if (status === 401 || status === 403) {
      this.#put(key, null);
      return null;
    }
    if (status >= 500 || status === 404 || status === 405) {
      throw new HttpError(503, 'identity_unavailable', `Identity service replied ${status} for /api/session/validate`);
    }
    const user = IdentityClient.sessionUser(data && data.user);
    if (!user) {
      this.logger.warn(`/api/session/validate sent an unreadable payload (status ${status})`);
      throw new HttpError(503, 'identity_unavailable', 'The identity service returned an unreadable session');
    }
    this.#put(key, user);
    return user;
  }

  /** §4 staff record for one user id — never throws (degrades to null). */
  async user(id) {
    if (id === null || id === undefined || id === '') return null;
    const key = `u:${id}`;
    const cached = this.#get(key);
    if (cached !== undefined) { this.statsCount.cardHits += 1; return cached; }
    this.statsCount.cardMisses += 1;
    try {
      const { status, data } = await this.http.get(`/api/internal/users/${encodeURIComponent(String(id))}`, this.headers());
      if (status >= 400) return null;
      const value = IdentityClient.staffRecord(data && data.user);
      if (!value) return null;
      this.#put(key, value);
      return value;
    } catch (err) {
      this.logger.warn(`user card unavailable user=${id}: ${err.message}`);
      return null;
    }
  }

  /** Cards for a page of rows: bounded, cache-friendly, missing entries stay absent. */
  async users(ids) {
    const unique = Array.from(new Set((ids || [])
      .filter((v) => v !== null && v !== undefined && v !== '')
      .map((v) => String(v)))).slice(0, 100);
    const out = new Map();
    for (const id of unique) {
      // eslint-disable-next-line no-await-in-loop
      const card = await this.user(id);
      if (card) out.set(id, card);
    }
    return out;
  }

  static displayName(card, id) {
    const name = String((card && card.full_name) || '').trim();
    return name || `User #${id}`;
  }

  // ------------------------------------------------------- §4 user directory

  /**
   * GET /api/internal/users?q=&role=&capability=&verified=&suspended=&page= — the read side of
   * staff's user management.
   *
   * `capability=` is the desk question ("who may host"), `role=` is the label question ("whose row still says
   * landlord"). They are not interchangeable since §3: a member approved after sign-up holds the host desk on a
   * row that reads `seeker`, and a withdrawn one is the other way round. A caller that wants the desk asks with
   * `capability` (#59).
   * @returns {Promise<{users:Array, total:number, source:'api'}|null>}
   *          null when the endpoint does not exist yet (404/405), so the caller can
   *          report where the row came from instead of silently showing nothing.
   */
  async search({ q = '', role = '', capability = '', verified = '', suspended = '', page = 1, perPage = 25 } = {}) {
    if (Date.now() < this.directoryMissingUntil) return null;
    const flag = (value) => (value === '' || value === null || value === undefined
      ? '' : (value === true || value === 'true' || value === '1' || value === 1 ? 'true' : 'false'));
    const { status, data } = await this.http.get('/api/internal/users', this.headers(), {
      query: {
        q, role, capability,
        verified: flag(verified),
        suspended: flag(suspended),
        page,
        per_page: perPage,
      },
    });
    if (status === 404 || status === 405) {
      this.directoryMissingUntil = Date.now() + 300000;
      this.logger.warn('account has no GET /api/internal/users directory (CONTRACTS §4 staff management) — remembering for 5 min');
      return null;
    }
    if (status >= 400) {
      throw HttpError.badGateway(`Identity service replied ${status} for GET /api/internal/users`, { status });
    }
    const rows = (data && (data.users || data.results)) || [];
    return {
      users: rows.map((row) => IdentityClient.staffRecord(row)).filter(Boolean),
      total: Number((data && data.total) || rows.length) || rows.length,
      source: 'api',
    };
  }

  /**
   * The §4 staff record, mapped once so a directory row and a single lookup always agree.
   * The fields CONTRACTS §4 lists, plus `capabilities`: account's `toStaffRecord()` merges `toSessionArray()`,
   * and the session array has carried the grant list since roles brief §3. Dropping it here would leave every
   * list on this desk reading the one-word mirror, which is exactly what roles brief §9 forbids.
   */
  static staffRecord(raw) {
    if (!raw || raw.id === undefined || raw.id === null) return null;
    return {
      id: String(raw.id),
      email: String(raw.email || ''),
      phone: String(raw.phone || ''),
      full_name: String(raw.full_name || ''),
      role: String(raw.role || ''),
      is_verified: IdentityClient.flag(raw.is_verified),
      is_suspended: IdentityClient.flag(raw.is_suspended),
      // A directory row that prints only `role` hides the grants stacked underneath it, which is the one thing
      // an admin console exists to show (brief §8).
      capabilities: IdentityClient.capabilities(raw),
      avatar_seed: String(raw.avatar_seed || ''),
      created_at: raw.created_at || null,
      last_login_at: raw.last_login_at || null,
      source: 'account-api',
    };
  }

  // --------------------------------------------------- §4 admin write actions

  /**
   * POST /api/internal/admin/:user_id — the ONLY way staff may change an identity:
   * suspend, unsuspend, set_role (and set_verified once account ships it; §4).
   * Suspension also drops the user's sessions server-side (AuthService).
   * @returns {Promise<{ok:true,user:object,action:string}>}
   */
  async admin(user_id, { action, role = null, admin_id, reason = '', verified = null } = {}) {
    const body = { action, admin_id: Number(admin_id) || 0, reason: String(reason || '').slice(0, 500) };
    if (role) body.role = role;
    if (verified !== null) body.verified = !!verified;

    const { status, data } = await this.http.post(`/api/internal/admin/${encodeURIComponent(String(user_id))}`, body, {
      ...this.headers(),
      'X-Acting-User': String(admin_id || ''),
    });

    if (status === 200 || status === 201) {
      const user = IdentityClient.sessionUser(data && data.user);
      this.forget(null, user ? user.id : user_id);
      return { ok: true, user, action, status };
    }
    const code = (data && data.error && data.error.code) || `http_${status}`;
    const message = (data && data.error && data.error.message) || `Identity service replied ${status}`;
    if (status === 404) throw HttpError.notFound('user');
    if (status === 401 || status === 403) {
      throw new HttpError(500, 'internal_token_rejected', `The identity service rejected our internal token (${code})`);
    }
    if (status === 422 && code === 'bad_action') {
      throw HttpError.identityActionUnsupported(
        `The identity service does not implement "${action}" on POST /api/internal/admin/:user_id yet — see README §Cross-service follow-ups`,
        { attempted_action: action, peer_message: message, code }
      );
    }
    if (status >= 500) throw HttpError.badGateway(message, { code, status });
    throw new HttpError(status === 400 ? 400 : 409, code, message, { status });
  }

  /**
   * Flip account.users.is_verified. Production path is the §4 admin action
   * `set_verified`; while account does not have it, dev may drive the §2 OTP
   * confirm instead (CF_ALLOW_DEV_VERIFY_PATH) — the only identity-API route that
   * can raise the flag today. Both go over HTTP; neither writes the account schema.
   */
  async setVerified({ userId, email, verified, adminId }) {
    if (verified) {
      try {
        const out = await this.admin(userId, { action: 'set_verified', verified: true, admin_id: adminId, reason: 'staff verification' });
        return { ...out, path: 'admin:set_verified' };
      } catch (err) {
        if (!(err instanceof HttpError) || err.code !== 'identity_action_unsupported' || !this.config.allowDevVerify) throw err;
      }
      if (!email) throw HttpError.badRequest('email_required', 'The dev verification path needs the account email');
      const target = String(email).trim().toLowerCase();
      const requested = await this.http.post('/api/verify/request', { email: target, channel: 'email' }, this.headers());
      if (requested.status >= 400) {
        throw HttpError.badGateway(`Identity service replied ${requested.status} to POST /api/verify/request`, {
          peer: (requested.data && requested.data.error) || null,
        });
      }
      const code = IdentityClient.devCode(requested.data, 'email');
      if (!code) {
        throw HttpError.identityActionUnsupported(
          'Neither set_verified nor a dev-revealed OTP code is available from the identity service',
          { peer_payload_keys: Object.keys(requested.data || {}) }
        );
      }
      const confirmed = await this.http.post('/api/verify/confirm', { email: target, code, channel: 'email' }, this.headers());
      if (confirmed.status >= 400) {
        throw HttpError.badGateway(`Identity service replied ${confirmed.status} to POST /api/verify/confirm`, {
          peer: (confirmed.data && confirmed.data.error) || null,
        });
      }
      this.forget(null, userId);
      return {
        ok: true,
        action: 'verify',
        path: 'otp:verify/confirm (dev code reveal)',
        user: IdentityClient.sessionUser(confirmed.data && confirmed.data.user),
      };
    }
    return this.admin(userId, { action: 'set_verified', verified: false, admin_id: adminId, reason: 'staff verification revoked' });
  }

  static devCode(payload, channel) {
    const codes = (payload && payload.dev_codes) || null;
    if (!codes) return null;
    if (typeof codes === 'object' && codes[channel]) return String(codes[channel]);
    const first = Object.values(codes)[0];
    return first === undefined || first === null ? null : String(first);
  }

  // ------------------------------------------------------------------ logout

  /**
   * Proxy the staff member's own logout to the account service (§4: "no service
   * writes account.* directly, ever"), then drop the cached identity.
   */
  async logout(token, cookieHeader = null) {
    if (!IdentityClient.looksLikeToken(token)) return false;
    const headers = { 'X-Requested-With': 'fetch', Cookie: cookieHeader || `${this.config.cookieName}=${token}` };
    let revoked = false;
    try {
      const { status } = await this.http.post('/api/logout', {}, headers);
      revoked = status >= 200 && status < 300;
    } catch (err) {
      // Signing out must not fail because account is down: the browser cookie is
      // cleared locally either way and the server-side row expires on its own.
      this.logger.warn(`logout forward failed (cookie cleared locally): ${err.message}`);
    }
    this.forget(token);
    return revoked;
  }

  get stats() {
    return {
      cached: this.cache.size,
      hits: this.statsCount.hits,
      misses: this.statsCount.misses,
      cards: { hits: this.statsCount.cardHits, misses: this.statsCount.cardMisses },
      transport: this.http.snapshot(),
    };
  }
}

module.exports = { IdentityClient };
