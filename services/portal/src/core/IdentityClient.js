'use strict';
const crypto = require('crypto');
const { HttpError } = require('./HttpError');
const { HttpClient } = require('./HttpClient');
const { CircuitBreaker } = require('./CircuitBreaker');
const { Logger } = require('./Logger');

/**
 * IdentityClient — who you are, over HTTP and never over the database
 * (CONTRACTS §1: "every other service validates identity by calling the account
 * service — never by querying the account schema").
 *
 *   GET <CF_ACCOUNT_API>/api/session/validate
 *       X-Internal-Token: <CF_INTERNAL_SECRET>
 *       X-Session-Token:  <cf_session cookie value>      (+ the caller's Cookie header)
 *     200 → { user: { id, email, full_name, role, can_host, can_provider, capabilities, is_verified, is_suspended } }
 *     401 → { error: { code: 'unauthenticated' } }  → null (definitively signed out)
 *
 *   GET <CF_ACCOUNT_API>/api/internal/session/step-up   #64, brief §4
 *       the same two headers → { required, verified_at, fresh }
 *     Read on every guarded request and deliberately NOT cached: it is the one identity answer here that changes
 *     the moment the member types a code, and a stale copy would either bounce them off a screen they just left
 *     or hold a guarded page open after a logout.
 *
 *   GET <CF_ACCOUNT_API>/api/users/:id      (display cards: applicant / reviewer names)
 *
 * Results are cached in-process for 60 s keyed by sha256(token) (and by user id for
 * cards), so a page with several API hops does not add one HTTP call per asset.
 * Account being unreachable raises HttpError 503 `identity_unavailable`, which App
 * renders as the friendly "identity service unavailable" page — never a crash (§1).
 * User cards never throw: an unreachable account service degrades to null so the
 * applications list still renders (the name falls back to "User #7").
 */
class IdentityClient {
  /** @param {{config: object, http?: object}} deps */
  constructor({ config, http = null }) {
    this.config = config;
    this.http = http || new HttpClient({
      baseUrl: config.urls.identityApi,
      name: 'identity',
      timeoutMs: config.auth.timeoutMs,
      breaker: new CircuitBreaker({
        name: 'identity', threshold: config.breakerThreshold, openMs: config.breakerOpenMs, logger: Logger,
      }),
    });
    this.secret = config.internalSecret;
    this.ttlMs = config.auth.cacheMs;
    /** @type {Map<string, {value: any, at: number}>} */
    this.cache = new Map();
    this.counts = { hits: 0, misses: 0, cardHits: 0, cardMisses: 0 };
  }

  static hash(token) {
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
    if (Date.now() - hit.at > this.ttlMs) {
      this.cache.delete(key);
      return undefined;
    }
    return hit.value;
  }

  #put(key, value) {
    if (this.cache.size >= this.config.auth.cacheMax) this.#prune();
    this.cache.set(key, { value, at: Date.now() });
  }

  #prune() {
    const now = Date.now();
    for (const [key, hit] of this.cache) if (now - hit.at > this.ttlMs) this.cache.delete(key);
    // Still full of live entries: drop the oldest half rather than clearing outright.
    if (this.cache.size >= this.config.auth.cacheMax) {
      for (const key of Array.from(this.cache.keys()).slice(0, Math.ceil(this.cache.size / 2))) {
        this.cache.delete(key);
      }
    }
  }

  /** Drop the cached identity for a token (logout) or a user id. */
  forget(tokenOrHash) {
    const value = String(tokenOrHash || '');
    if (!value) return;
    this.cache.delete(`s:${value}`);
    if (IdentityClient.looksLikeToken(value)) this.cache.delete(`s:${IdentityClient.hash(value)}`);
  }

  // --------------------------------------------------------------- identity

  /**
   * @param {string} token raw cf_session cookie value
   * @param {string} [cookieHeader] the caller's full Cookie header, forwarded verbatim
   * @returns {Promise<object|null>} null when the account service says "no such session"
   * @throws {HttpError} 503 identity_unavailable when account cannot answer
   */
  async validate(token, cookieHeader = null) {
    if (!IdentityClient.looksLikeToken(token)) return null;
    const key = `s:${IdentityClient.hash(token)}`;
    const cached = this.#get(key);
    if (cached !== undefined) { this.counts.hits += 1; return cached; }
    this.counts.misses += 1;

    const headers = {
      'X-Internal-Token': this.secret,
      'X-Session-Token': String(token),
    };
    if (cookieHeader) headers.Cookie = cookieHeader;

    let response;
    try {
      response = await this.http.get('/api/session/validate', headers);
    } catch (err) {
      Logger.error(`identity service unreachable: ${err.message}`);
      throw new HttpError(503, 'identity_unavailable', 'The identity service is not responding — try again in a moment');
    }
    const { status, data } = response;
    if (status === 401 || status === 403) {
      this.#put(key, null);
      return null;
    }
    if (status >= 500 || status === 404) {
      throw new HttpError(503, 'identity_unavailable', `Identity service replied ${status} for /api/session/validate`);
    }
    const user = IdentityClient.#normalize(data && data.user);
    if (!user) {
      Logger.warn(`unexpected /api/session/validate payload (status ${status})`);
      throw new HttpError(503, 'identity_unavailable', 'The identity service returned an unreadable session');
    }
    this.#put(key, user);
    return user;
  }

  /**
   * Has this session answered the host second factor? (docs/roles-applications-contracts-brief.md §4)
   *
   * Deliberately not cached, and that is the whole design of the call. `validate()` may answer from a 60 s
   * copy because "who is this member" changes rarely; "has this session proved a second factor" changes the
   * instant they type the code, and a cached no would bounce a member who has just verified between the
   * portal and the account host for up to a minute, which reads as a broken step-up rather than a finished
   * one. A cached yes is worse still: it would keep the guarded pages open after a logout, and after an
   * operator withdraws the desk. One HTTP call per guarded request is the price of the answer being true,
   * and the account side makes it a single indexed read (`SessionRepository::validate` already does it).
   *
   * @param {string} token raw cf_session cookie value
   * @param {string} [cookieHeader] the caller's Cookie header, forwarded verbatim
   * @returns {Promise<{required: boolean, verified_at: string|null, fresh: boolean}|null>}
   *   null when the account no longer holds this session — signed out, revoked or expired since `validate()`
   *   last refreshed, which the cache makes possible for up to 60 s. Callers treat null as "cannot open",
   *   never as "nothing required".
   * @throws {HttpError} 503 identity_unavailable when account cannot answer at all
   */
  async stepUpState(token, cookieHeader = null) {
    if (!IdentityClient.looksLikeToken(token)) return null;

    const headers = {
      'X-Internal-Token': this.secret,
      'X-Session-Token': String(token),
    };
    if (cookieHeader) headers.Cookie = cookieHeader;

    let response;
    try {
      response = await this.http.get('/api/internal/session/step-up', headers);
    } catch (err) {
      Logger.error(`identity service unreachable for a step-up check: ${err.message}`);
      throw new HttpError(503, 'identity_unavailable', 'The identity service is not responding — try again in a moment');
    }

    const { status, data } = response;
    if (status === 401 || status === 403) return null;
    if (status >= 400) {
      // Fail closed on an unreadable answer. A step-up whose failure mode is "let them in" is a step-up
      // nobody implemented; the member gets the code screen and the desk stays shut.
      throw new HttpError(503, 'identity_unavailable', `Identity service replied ${status} for /api/internal/session/step-up`);
    }
    if (!data || typeof data.required !== 'boolean') {
      throw new HttpError(503, 'identity_unavailable', 'The identity service returned an unreadable step-up state');
    }

    return {
      required: data.required === true,
      verified_at: data.verified_at === undefined ? null : data.verified_at,
      fresh: data.fresh === true,
    };
  }

  /**
   * The desks this account may open, as the identity service computed them.
   *
   * The portal used to answer "are you a host?" from `account.users.role`, one column for a question that has
   * several answers since grants stacked (docs/roles-applications-contracts-brief.md §1, §3). The list arrives in
   * the payload every desk already fetches, so reading it costs nothing. The two booleans are folded in for the
   * older shape of that same payload: `User::toSessionArray()` carries `can_host` and `can_provider` beside the
   * list, so a deployment predating the list still answers the grant, and a missing entry has to mean "not
   * granted" rather than "unknown, show the door". Nothing here arrives as a card: `#normalize` is called only on
   * `/api/session/validate`, and `GET /api/users/:id` answers `User::toPublicCard()` plus city and about, which
   * publishes neither the flags nor the list. The `role` arms are the shim for an account service predating §3 — the same
   * widening account applies in `User::capabilities()` — and they never fire once every deployment sends the list.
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

  /** "Does this account hold any of these desks?" — the grant question, never the label (#59). */
  static holds(user, ...tokens) {
    if (!user) return false;
    const caps = IdentityClient.capabilities(user);
    return tokens.some((token) => caps.includes(token));
  }

  /**
   * Is this actor the back office working on somebody else's row?
   *
   * Two questions, and the host desk needs both. The grant says who the account is; the id says whose property
   * this is. Three rules on this service turn on the pair (§5: a landlord's own post publishes while a listing
   * staff prepare waits in the queue; a rent the back office moved is recorded under another reason; Premium's
   * verification half is unreadable on a path that has no member session) and every one of them used to ask
   * `actor.role === 'staff'`, which answered wrongly in both directions the moment an account could hold two
   * desks — an administrator whose row reads `admin` published a colleague's listing unreviewed, and a member
   * who works the back office and rents out their own flat had their own post sent for review.
   *
   * An actor with no id at all is treated as back office: that is the internal §8.3 shape, where the calling
   * desk names an action but not a person.
   * @param {object|null} actor session-shaped user, or the internal API's stand-in
   * @param {string|number|null} ownerId the row's own member id
   */
  static actsAsStaff(actor, ownerId = null) {
    if (!IdentityClient.holds(actor, 'staff', 'admin')) return false;
    const asId = actor.id === undefined || actor.id === null ? '' : String(actor.id);
    const ownId = ownerId === undefined || ownerId === null ? '' : String(ownerId);
    return asId === '' || asId !== ownId;
  }

  /** The validate payload, normalised so the rest of the portal can trust the types. */
  static #normalize(raw) {
    if (!raw || raw.id === undefined || raw.id === null) return null;
    return {
      id: String(raw.id),
      email: String(raw.email || ''),
      full_name: String(raw.full_name || ''),
      role: String(raw.role || ''),
      is_verified: raw.is_verified === true || raw.is_verified === 1 || raw.is_verified === 't',
      is_suspended: raw.is_suspended === true || raw.is_suspended === 1 || raw.is_suspended === 't',
      capabilities: IdentityClient.capabilities(raw),
    };
  }

  // ------------------------------------------------------------- user cards

  /**
   * GET /api/users/:id — display name / avatar seed for an applicant or a reviewer.
   * @returns {Promise<{id: string, full_name: string, role: string, avatar_seed: string, city: string}|null>}
   */
  async user(id) {
    if (id === null || id === undefined || id === '') return null;
    const key = `u:${id}`;
    const cached = this.#get(key);
    if (cached !== undefined) { this.counts.cardHits += 1; return cached; }
    this.counts.cardMisses += 1;
    try {
      const { status, data } = await this.http.get(`/api/users/${encodeURIComponent(String(id))}`, {
        'X-Internal-Token': this.secret,
      });
      if (status >= 400) return null;
      const card = data && data.user;
      if (!card || card.id === undefined || card.id === null) return null;
      const value = {
        id: String(card.id),
        full_name: String(card.full_name || ''),
        role: String(card.role || ''),
        avatar_seed: String(card.avatar_seed || ''),
        city: String(card.city || ''),
      };
      this.#put(key, value);
      return value;
    } catch (err) {
      Logger.warn(`user card unavailable user=${id}: ${err.message}`);
      return null;
    }
  }

  /** Cards for a page of rows: sequential (cache-friendly) and bounded. @returns {Promise<Map<string,object|null>>} */
  async users(ids) {
    const unique = Array.from(new Set((ids || [])
      .filter((v) => v !== null && v !== undefined && v !== '')
      .map((v) => String(v)))).slice(0, 100);
    const out = new Map();
    for (const id of unique) {
      // eslint-disable-next-line no-await-in-loop
      out.set(id, await this.user(id));
    }
    return out;
  }

  /** Display name with a graceful fallback while the identity service is down. */
  static displayName(card, id) {
    const name = String((card && card.full_name) || '').trim();
    return name || `User #${id}`;
  }

  // ------------------------------------------------- an applicant's shared details

  /**
   * The landlord's one door onto a frozen copy of an applicant's rental details,
   * handed over by the applicant at apply time (CONTRACTS §4). The landlord's own
   * cf_session is the credential — no internal token, and no caching: the payload
   * carries an ID number, and a stale copy outliving the grant would be a leak.
   *
   * @param {string} token the disclosure handle stored on the application row
   * @param {string} cookieHeader the landlord's Cookie header, forwarded verbatim
   * @returns {Promise<object|null>} null when the token is unknown, expired or was
   *   never meant for this landlord (account answers all three identically)
   * @throws {HttpError} 503 identity_unavailable when account cannot answer
   */
  async sharedProfile(token, cookieHeader = null) {
    const grant = String(token || '');
    if (!/^[0-9a-f]{32,}$/i.test(grant)) return null;

    let response;
    try {
      response = await this.http.get(`/api/tenant-profile/shared/${encodeURIComponent(grant)}`, {
        Cookie: cookieHeader || '',
      });
    } catch (err) {
      Logger.error(`identity service unreachable for a shared profile: ${err.message}`);
      throw new HttpError(503, 'identity_unavailable', 'The identity service is not responding — try again in a moment');
    }

    const { status, data } = response;
    if (status === 401 || status === 404) return null;
    if (status >= 500) {
      throw new HttpError(503, 'identity_unavailable', `Identity service replied ${status} for a shared profile`);
    }
    return data && data.tenant ? data : null;
  }

  // ------------------------------------------- what the door was refused for

  /**
   * The host desk's own application record, read with the member's session.
   *
   * `denialFor()` answers "does this account hold the host grant", which is a true answer and a useless one to a
   * member who applied an hour ago: what they want to know is that a reviewer has it. The state lives in
   * `account.role_application` and account publishes it to the owner of the row at `GET /api/applications`,
   * cookie-authenticated and with no `user_id` in the path, so this call cannot be pointed at somebody else's
   * application (brief §5).
   *
   * Everything about the call is fail-soft, and that is deliberate: the 403 page already renders without this
   * answer, so an account service that is slow, down or already breaker-open must cost the door a sentence rather
   * than turn a 403 into a 503. Hence no throw, no cache, and no internal token — the member's own cookie is the
   * whole credential, the same one `sharedProfile()` forwards.
   *
   * @param {string} token raw cf_session cookie value
   * @param {string} [cookieHeader] the caller's full Cookie header, forwarded verbatim
   * @returns {Promise<{state: string, submittedAt: string|null, reason: string, requestedItem: string}|null>}
   *   null when there is nothing to say — signed out, account unreachable, or a payload without a host desk.
   */
  async hostApplication(token, cookieHeader = null) {
    if (!IdentityClient.looksLikeToken(token)) return null;
    try {
      const { status, data } = await this.http.get('/api/applications', {
        Cookie: cookieHeader || `${this.config.cookie.name}=${token}`,
      });
      if (status !== 200) return null;
      const desk = data && data.applications && data.applications.host;
      if (!desk || !desk.state) return null;
      const application = desk.application || null;
      return {
        state: String(desk.state),
        submittedAt: (application && application.submitted_at) || null,
        reason: (application && application.reason) || '',
        requestedItem: (application && application.requested_item) || '',
      };
    } catch (err) {
      // A refused door must not depend on a peer. Logged at warn because the difference between "no application"
      // and "cannot tell" is worth seeing in a log when a member reports an empty page.
      Logger.warn(`host application state unavailable: ${err.message}`);
      return null;
    }
  }

  // ----------------------------------------------------------------- logout

  /**
   * Proxy the caller's logout to the account service (CONTRACTS §4: "no service writes
   * account.* directly, ever"), then drop the locally cached identity.
   * @returns {Promise<boolean>} true when account confirmed the revocation
   */
  async logout(token, cookieHeader = null) {
    if (!IdentityClient.looksLikeToken(token)) return false;
    const headers = { 'X-Requested-With': 'fetch' };
    headers.Cookie = cookieHeader || `${this.config.cookie.name}=${token}`;
    let revoked = false;
    try {
      const { status } = await this.http.post('/api/logout', {}, headers);
      revoked = status >= 200 && status < 300;
    } catch (err) {
      // Signing out must not fail because account is down: the browser cookie is
      // cleared locally either way and the server-side row expires on its own.
      Logger.warn(`logout forward failed (cookie cleared locally): ${err.message}`);
    }
    this.forget(token);
    Logger.info(`session closed forwarded=${revoked ? 'yes' : 'no'}`);
    return revoked;
  }

  get stats() {
    return { cached: this.cache.size, hits: this.counts.hits, misses: this.counts.misses };
  }
}

module.exports = { IdentityClient };
