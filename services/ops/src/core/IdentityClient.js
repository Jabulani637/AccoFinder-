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
 *   GET  /api/internal/applications[/:id][/document]  the role-application queue (brief §5, §6, §8)
 *   POST /api/internal/applications/:id/decide        {action, reviewer_id, reason?, requested_item?}
 *   GET  /api/internal/users/:user_id/applications    the other desk this account asked for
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
   * `IdentityClient.capabilities()` for the reasoning. ops needs the list rather than the role word because the
   * desk is two products now (brief §1): the administration tabs follow the `staff` grant, the property
   * operations follow `host` or a property-team membership, and `role` cannot tell those apart.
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

  /**
   * GET /api/internal/system-account — the platform account's own state (Stage 1 §5).
   *
   * One secret, not two, and that is the whole design: `X-Ops-Bootstrap-Token` is meant to be *removed* from the
   * environment once the account exists, so a console that needed it could not answer "does this estate have an
   * un-removable account, and how much of the printed sheet is left?" on a page load. The door answers with
   * `{exists:false}` before it looks at any second credential, and with the row plus kit *counts* after — never a
   * code, never a digest.
   *
   * Never throws, like `user()`: this is a card on a page, and an identity service that is down must not turn the
   * member register into an error screen. `null` means "the desk could not ask", and the view says so.
   *
   * @returns {Promise<{exists:boolean, user?:object, recovery?:object}|null>}
   */
  async systemAccount() {
    try {
      const { status, data } = await this.http.get('/api/internal/system-account', this.headers());
      if (status >= 400 || !data || typeof data !== 'object') return null;
      if (!data.exists) return { exists: false };
      return {
        exists: true,
        user: IdentityClient.staffRecord(data.user),
        recovery: data.recovery && typeof data.recovery === 'object' ? data.recovery : null,
      };
    } catch (err) {
      this.logger.warn(`platform account state unavailable: ${err.message}`);
      return null;
    }
  }

  /**
   * Whether a 401/403 from account was about *our credential* rather than about the request.
   *
   * `InternalController::guard()` answers a bad service secret with the code `bad_internal_token`
   * (services/account/src/Controllers/InternalController.php:484), and an unauthenticated read with
   * `unauthorised`. Anything else that reaches this client inside a 4xx is a decision about the account being
   * acted on — `protected_account`, `last_admin`, `bootstrap_token_missing` — which is the reviewer's fact, not
   * the deployment's, and has to travel to the screen and the audit row with its own words.
   *
   * `http_401`/`http_403` are the codes this file invents when a peer reply carries no code at all; those stay on
   * the credential side, because an unexplained refusal is not one to put in front of a reviewer.
   */
  static isCredentialRejection(code) {
    const value = String(code || '');
    // No code at all is treated as ours. `admin()` above invents `http_403` when a reply carries no
    // `error.code`, so this arm only answers for a caller that handed the helper nothing — and a refusal nobody
    // can name is not a sentence to show a reviewer as though they caused it.
    return value === '' || ['bad_internal_token', 'unauthorised', 'http_401', 'http_403'].includes(value);
  }

  // ------------------------------------------------------- §4 user directory

  /**
   * GET /api/internal/users?q=&role=&capability=&verified=&suspended=&page= — the read side of
   * staff's user management.
   *
   * `capability` is forwarded rather than applied to the rows this call returns: "who holds the host desk" is
   * the register's answer (#59), and a filter run on the page that happens to have arrived reports "nobody"
   * about a population it never read. `role` stays as the label filter it always was — see the §4 docblock on
   * services/account for the difference between the two.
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
   * Exactly the fields CONTRACTS §4 lists — the account service publishes no profile text
   * here, and this portal has no query of its own to fill a gap in.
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
      // Read straight through, because every console rule about the platform account starts here. The register
      // hides a suspend button and a relabel button on the strength of this one key (brief §2.2) — account
      // publishes it beside the desk tokens rather than inside them because it is not a grant anybody can give.
      is_system: IdentityClient.flag(raw.is_system),
      // The admin console lists members to change their access, so a row that shows only `role` is a row that
      // hides the grants stacked underneath it (brief §8's fourth bullet).
      capabilities: IdentityClient.capabilities(raw),
      avatar_seed: String(raw.avatar_seed || ''),
      created_at: raw.created_at || null,
      last_login_at: raw.last_login_at || null,
      source: 'account-api',
    };
  }

  /**
   * POST /api/internal/users — create the manager/housekeeper account at the moment
   * the invite is accepted (account service, §4). The email comes from the ops.member
   * row, never from the form, so a visitor holding a token cannot choose whose account
   * it becomes.
   * @returns {Promise<object>} the created session-shaped user
   * @throws {HttpError} 409 when the email is already registered
   */
  async createInvitedUser({ email, full_name, password, role }) {
    const { status, data } = await this.http.post('/api/internal/users', {
      email, full_name, password, role,
    }, this.headers());
    if (status === 200 || status === 201) {
      const user = IdentityClient.sessionUser(data && data.user);
      if (!user) throw HttpError.badGateway('The identity service returned an unreadable user record');
      return user;
    }
    const code = (data && data.error && data.error.code) || `http_${status}`;
    const message = (data && data.error && data.error.message) || `Identity service replied ${status}`;
    if (status === 409) throw HttpError.conflict('email_taken', message);
    if (status === 401 || status === 403) {
      throw new HttpError(500, 'internal_token_rejected', `The identity service rejected our internal token (${code})`);
    }
    if (status >= 500) throw HttpError.badGateway(message, { code, status });
    throw new HttpError(status === 400 || status === 422 ? 400 : 502, code, message, { status });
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
      // Two different refusals arrive on the same line, and merging them is a bug rather than a shortcut. One
      // says our own service credential was refused — a deployment fault, 500, nothing the reviewer did. The
      // other says account answered and said no to *this* write: the platform row cannot be suspended, this is
      // the last live administrator, the change needs the setup secret. Those carry a code and a sentence that
      // names the cause, and they are what the audit row and the screen must show. Rewriting the second kind as
      // "rejected our internal token" is how a designed refusal arrives as a mystery.
      if (!IdentityClient.isCredentialRejection(code)) {
        throw new HttpError(status, code, message, { status, action, target_user_id: String(user_id) });
      }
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

  // ------------------------------------------------- §4 role applications (brief §8)

  /**
   * GET /api/internal/applications?kind=&status=&limit=&offset= — the approval queue (brief §5/§6/§8).
   *
   * The rows are what account chose to publish for a reviewer: `toQueueRow()` carries the form answers with
   * `id_number_enc` already stripped, so this portal never sees a national ID number, only its kind, length and
   * last four digits. That is the whole reason the queue is served over HTTP rather than read from
   * `account.role_application` the way ops reads `listings.property`: a projection the peer owns cannot drift.
   *
   * @returns {Promise<{applications: Array<object>, counts: Record<string, number>}>}
   */
  async applications({ kind = '', status = '', limit = 50, offset = 0 } = {}) {
    const { status: code, data } = await this.http.get('/api/internal/applications', this.headers(), {
      query: { kind, status, limit, offset },
    });
    if (code === 404 || code === 405) {
      throw new HttpError(503, 'queue_unavailable',
        'The identity service has no role-application queue yet (GET /api/internal/applications) — the account service needs deploying.',
        { status: code });
    }
    if (code >= 400) {
      throw HttpError.badGateway(`Identity service replied ${code} for GET /api/internal/applications`, {
        status: code, peer: (data && data.error) || null,
      });
    }
    return {
      applications: (data && data.applications) || [],
      counts: (data && data.counts) || {},
    };
  }

  /**
   * GET /api/internal/applications/:id — one application as the reviewer sees it, applicant included.
   * @returns {Promise<object>}
   */
  async application(id) {
    const { status, data } = await this.http.get(
      `/api/internal/applications/${encodeURIComponent(String(id))}`, this.headers(),
    );
    if (status === 404) throw HttpError.notFound('Application');
    if (status >= 400) {
      throw HttpError.badGateway(`Identity service replied ${status} for GET /api/internal/applications/${id}`, {
        status, peer: (data && data.error) || null,
      });
    }
    // detail() answers with the row itself — `toQueueRow() + applicant` — rather than an envelope.
    const row = data && data.id !== undefined ? data : ((data && data.application) || null);
    if (!row) throw HttpError.badGateway('The identity service returned an unreadable application');
    return row;
  }

  /**
   * GET /api/internal/applications/:id/document — the attached proof, as bytes.
   *
   * A browser cannot ask for this itself: the endpoint is authenticated by `X-Internal-Token`, and putting that
   * secret in a page would hand every reviewer's console the whole identity API. So ops reads it and streams it
   * on, with the account service's own `no-store`/`nosniff` headers copied rather than dropped — a deed should not
   * sit in a shared browser's cache, and it should not be reinterpreted as a script.
   *
   * @returns {Promise<{buffer:Buffer, mime:string, name:string, bytes:number}>}
   */
  async applicationDocument(id, { maxBytes = 10 * 1024 * 1024 } = {}) {
    const { status, headers, buffer, oversize } = await this.http.raw(
      `/api/internal/applications/${encodeURIComponent(String(id))}/document`, this.headers(), { maxBytes },
    );
    if (oversize) {
      throw HttpError.tooLarge('That document is larger than this console will read. Download it from the account service instead.');
    }
    if (status === 404) throw HttpError.notFound('Document');
    if (status >= 400) {
      throw HttpError.badGateway(`Identity service replied ${status} for the application document`, { status });
    }
    if (!buffer || !buffer.length) throw HttpError.badGateway('The identity service returned an empty document');
    return {
      buffer,
      mime: String(headers.get('content-type') || 'application/octet-stream').split(';')[0],
      name: IdentityClient.dispositionName(headers.get('content-disposition')),
      bytes: buffer.length,
    };
  }

  /** `filename="second-deed.pdf"` → the name, or '' when the peer sent no header we can read. */
  static dispositionName(value) {
    const match = /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(String(value || ''));
    return match ? decodeURIComponent(match[1]) : '';
  }

  /**
   * POST /api/internal/applications/:id/decide {action, reviewer_id, reason?, requested_item?} — brief §8.
   *
   * One call, one transaction, both effects: account's `decide()` writes the row *and* grants or revokes the desk
   * (RoleApplicationService.php:321-390), so this console must not "help" by also calling
   * `/api/internal/admin/:user_id`. A decline that only closed the row would leave a suspended provider's desk
   * open, which is the failure brief §8 names; the peer already owns that pairing.
   *
   * `reviewer_id` is the signed-in staff member's own account id, never a form field: a decision that cannot be
   * traced to a person is not an audit trail, and ops has no audit table of its own.
   *
   * @returns {Promise<{application:object, user:object|null}>}
   */
  async decideApplication(id, { action, reviewerId, reason = '', requestedItem = '' } = {}) {
    const body = { action, reviewer_id: Number(reviewerId) || 0 };
    if (reason) body.reason = String(reason).slice(0, 1000);
    if (requestedItem) body.requested_item = String(requestedItem).slice(0, 500);

    const { status, data } = await this.http.post(
      `/api/internal/applications/${encodeURIComponent(String(id))}/decide`, body, this.headers(),
    );
    if (status === 200 || status === 201) {
      this.forget(null, data && data.user && data.user.id);
      return { application: (data && data.application) || null, user: (data && data.user) || null };
    }

    const err = (data && data.error) || {};
    const code = err.code || `http_${status}`;
    // account's generic 422 sentence is "Some fields need attention"; the reviewer needs the rule that failed,
    // which is why the field map is preferred over the message.
    const firstField = err.fields && typeof err.fields === 'object' ? Object.values(err.fields)[0] : null;
    const message = (firstField || err.message || `Identity service replied ${status}`).toString();

    if (status === 404) throw HttpError.notFound('Application');
    if (status === 401 || status === 403) {
      throw new HttpError(500, 'internal_token_rejected', `The identity service rejected our internal token (${code})`);
    }
    if (status === 409) throw HttpError.conflict(code, message);
    if (status >= 500) throw HttpError.badGateway(message, { code, status });
    throw new HttpError(400, code, message, { status });
  }

  /**
   * GET /api/internal/users/:user_id/applications — the other desk this account has applied for, so a reviewer
   * approving a host can see that the same person is already a suspended provider. Never throws: this is context
   * on the review page, and its absence must not cost the reviewer the decision they came to make.
   *
   * @returns {Promise<{host:object|null, provider:object|null}|null>}
   */
  async userApplications(userId) {
    if (userId === null || userId === undefined || userId === '') return null;
    try {
      const { status, data } = await this.http.get(
        `/api/internal/users/${encodeURIComponent(String(userId))}/applications`, this.headers(),
      );
      if (status >= 400 || !data || !data.applications) return null;
      return data.applications;
    } catch (err) {
      this.logger.warn(`other applications unavailable user=${userId}: ${err.message}`);
      return null;
    }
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
