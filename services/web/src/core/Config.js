'use strict';

const fs = require('fs');
const path = require('path');
const ClientAddress = require('./ClientAddress');

/**
 * Config — the single place services/web reads environment.
 *
 * Resolution order (lowest → highest): built-in defaults, `services/web/.env`,
 * real `process.env`. That keeps the shell that starts the process (which can
 * export CF_*) in charge while still letting a developer edit `.env` without
 * touching a shell.
 * Implemented by hand instead of pulling in `dotenv` so the dependency list
 * stays exactly: express, ejs, pg, cookie-parser.
 */
class Config {
  static DEFAULTS = {
    CF_PORT: '3020',
    CF_HOST: '0.0.0.0',
    CF_DB_HOST: '127.0.0.1',
    CF_DB_PORT: '5433',
    CF_DB_NAME: 'accofinder',
    CF_DB_USER: 'acco_service',
    /**
     * No compiled-in password. The repository is public, so a literal here is published documentation of
     * what to try against a deployed server. The one that sat on this line until 2026-12-20 was this
     * machine's development login, shipped in the deploy tree of six services — and it was never the live
     * value, because measured through ARM the same day every DB-connected app service carries its own
     * 32-character `CF_DB_PASSWORD` (names and lengths only; no value read here or anywhere). That is
     * exactly why nobody noticed it being shipped. Unset now means an empty password.
     *
     * The old value is deliberately not quoted, in this comment or in any commit message: it is still the
     * password in every local `.env`, and `tools/deploy/scan-staged-secrets.mjs` matches staged content
     * against those values by length and key name, so writing it would make a cleanup trip the gate.
     */
    CF_DB_PASSWORD: '',
    CF_DB_POOL_MAX: '8',
    // disable | require | no-verify | verify-full. Empty means "decide from the host": this
    // machine's cluster has no certificate, a server you reach over the internet must not be
    // reached without one. See Config.dbSsl.
    CF_DB_SSL: '',
    CF_COOKIE_NAME: 'cf_session',
    CF_COOKIE_DOMAIN: '.accofinder.test',
    CF_ACCOUNT: 'http://account.accofinder.test',
    // CONTRACTS §1: identity is validated over HTTP. CF_ACCOUNT is the *browser*
    // origin (gateway subdomain, used for login/register links); CF_ACCOUNT_INTERNAL
    // is the server-side origin we call for /api/session/validate.
    CF_ACCOUNT_INTERNAL: 'http://127.0.0.1:8000',
    // CONTRACTS §8. Deliberately empty: the platform's internal credential is minted per
    // environment and is never written into this file, because anything committed here is
    // published to anyone who can clone the repository.
    CF_INTERNAL_SECRET: '',
    // Which address the per-caller budgets are charged to. Two keys, one finding behind them: on
    // Azure App Service the socket peer is the platform's own rotating front end, so an address limit
    // that keys on it limits nothing (release report 2026-12-19, F11). `CF_TRUSTED_PROXIES` names the
    // machines whose `x-forwarded-for` may be believed — addresses or CIDRs, comma or space separated
    // — and empty means "believe nobody, charge the peer". `CF_IP_STRATEGY` is `walk` (right to left,
    // stop at the first address that is not ours: the correct reading), `last` (what shipped until
    // 2026-12-19, kept as a comparator) or `first` (left-most, a canary only, because the caller
    // controls that hop). Same two keys, same meanings, as services/account.
    CF_IP_STRATEGY: 'walk',
    CF_TRUSTED_PROXIES: '',
    CF_CHAT: 'http://127.0.0.1:4000',
    CF_CHAT_PUBLIC: 'http://chat.accofinder.test',
    CF_PORTAL: 'http://portal.accofinder.test',
    // Hybrid pricing (docs/hybrid-pricing-brief.md §8 phase 1). The offer state machine is portal's,
    // so a seeker's number is *asked of that service* over the same loopback-plus-token face maps and
    // provider are called on; CF_PORTAL above stays the browser origin for links.
    CF_PORTAL_INTERNAL: 'http://127.0.0.1:3100',
    CF_PORTAL_TIMEOUT_MS: '1500',
    // §10's rollout, the same two keys portal reads. They have to match, or a card draws a
    // "Make an offer" button for a landlord who has not opted in and the endpoint refuses the form it
    // just invited. Spell the flag `true`: portal's boolean parser accepts only that word, and one
    // operator setting one flag twice should not get two answers.
    CF_HYBRID_PRICING: 'false',
    CF_HYBRID_LANDLORD_IDS: '',
    CF_STAFF: 'http://staff.accofinder.test',
    // Maintenance issues are written by services/provider, never by us: CF_PROVIDER is
    // the browser origin, CF_PROVIDER_INTERNAL the server-side origin of its §8.2
    // /internal API.
    CF_PROVIDER: 'http://provider.accofinder.test',
    CF_PROVIDER_INTERNAL: 'http://127.0.0.1:3300',
    // Billing lives on its own host, and its receipts are the destination of a payment
    // notification — so the bell has to know that origin exists to follow one.
    //
    // One name for it across the platform: `CF_PAY_URL`, the sibling of the `CF_PAY_INTERNAL` that
    // portal and notify already use for the same host (docs/rent-payments-brief.md §7). This service
    // called the key `CF_PAYMENTS` first, and that spelling is still honoured below — an App Setting
    // somebody already typed is not silently ignored in favour of a rename.
    CF_PAY_URL: 'http://pay.accofinder.test',
    // Notification engine (CONTRACTS §6): the only way this service can tell a user
    // anything — it holds no notification table of its own. CF_NOTIFY is the loopback
    // origin we POST to; CF_NOTIFY_PUBLIC is the gateway host a member's browser opens.
    CF_NOTIFY: 'http://127.0.0.1:3400',
    CF_NOTIFY_PUBLIC: 'http://notify.accofinder.test',
    // The map service (CONTRACTS §7): loopback origin of geocoding, place search and
    // routing. A seeker's browser never sees a vendor token — it asks www, www asks this.
    CF_MAPS_INTERNAL: 'http://127.0.0.1:3600',
    CF_MAPS_TIMEOUT_MS: '4000',
    CF_PUBLIC_URL: 'http://accofinder.test',
    CF_MAPBOX_ACCESS_TOKEN: '',
    // The branded look the brief asks Mapbox for. A Studio style URL, so an operator can
    // change the map's appearance without a deploy. The default is Mapbox's light style:
    // land at the same cool near-white as the card the map sits in, so the only saturated
    // things a seeker's eye meets on it are the price pills and the lettered place pins.
    CF_MAPBOX_STYLE: 'mapbox://styles/mapbox/light-v11',
    CF_SESSION_CACHE_MS: '60000',
    CF_IDENTITY_GRACE_MS: '300000',
    CF_HTTP_TIMEOUT_MS: '2000',
    CF_FIXTURES: '0',
    CF_SHARED_UI: '',
    CF_ENV: 'development',
  };

  /** @param {Record<string,string>} [env] @param {string} [rootDir] */
  constructor(env = process.env, rootDir = path.join(__dirname, '..', '..')) {
    this.rootDir = rootDir;
    const fromFile = Config.parseFile(path.join(rootDir, '.env'));
    const fromEnv = Config.prune(env);
    this.values = { ...Config.DEFAULTS, ...fromFile, ...fromEnv };
    /* The built-in CF_PORT default is this service's slot in the local stack, but Azure App
       Service hands a container its port through PORT and will not route anywhere else — a service
       that binds 3020 there answers nothing at all. So: an explicit CF_PORT (env or .env) always
       wins, the platform's PORT is next, and 3020 is the last resort. */
    if (!fromEnv.CF_PORT && !fromFile.CF_PORT && /^\d+$/.test(String(env.PORT || ''))) {
      this.values.CF_PORT = String(env.PORT);
    }
    /**
     * The billing origin's older spelling, kept working on purpose. This service read `CF_PAYMENTS`
     * before the payments feature gave that host one name the whole platform reads (`CF_PAY_URL`,
     * the sibling of the `CF_PAY_INTERNAL` portal and notify already use). An App Setting already
     * saved under the old key must not silently fall back to the dev origin, because a link nobody
     * thinks to click in a test is exactly the link that breaks in production. When both are set,
     * `CF_PAY_URL` wins — it is the spelling docs/deploy-azure.md tells an operator to use.
     */
    if (!fromEnv.CF_PAY_URL && !fromFile.CF_PAY_URL) {
      const legacy = fromEnv.CF_PAYMENTS || fromFile.CF_PAYMENTS;
      if (legacy) this.values.CF_PAY_URL = legacy;
    }
    /** Set by Kernel.start() once it has counted live rows: a flag that cannot apply is off. */
    this.fixturesSuppressed = false;

    /**
     * Hybrid pricing, read the way the portal reads it (§10's "behind a flag to a small group of
     * landlords"). Fail-closed on purpose: the flag on with an empty allowlist means *nobody*, and
     * web only ever needs this half of the answer — the numbers themselves (floor, auto-accept, the
     * round cap) are the portal's to keep, because a seeker-facing page that knew the private floor
     * would teach a seeker how low to bid.
     */
    this.pricing = {
      hybrid: this.getBool('CF_HYBRID_PRICING', false),
      landlordIds: Config.landlordIds(this.get('CF_HYBRID_LANDLORD_IDS', '')),
    };
  }

  /**
   * An allowlist of landlord ids, parsed so that a typo cannot grant one. `12x` is what an operator
   * types when they meant `12` and a space, and reading it as 12 would open offers on a unit nobody
   * reviewed — the exact opposite of the fail-closed switch it came from. So a token counts only if
   * it is all digits, and the same rule is in `services/portal/src/core/Config.js`: the two services
   * decide the rollout together or the button and the endpoint disagree.
   */
  static landlordIds(raw) {
    return new Set(String(raw === undefined || raw === null ? '' : raw)
      .split(',')
      .map((token) => token.trim())
      .filter((token) => /^\d+$/.test(token))
      .map((token) => Number.parseInt(token, 10))
      .filter((id) => Number.isSafeInteger(id) && id > 0));
  }

  /**
   * Is an offer allowed on this landlord's unit? One function, so the button on a card and the
   * endpoint that takes the number cannot disagree — the portal's own `hybridPricingFor` is the
   * same sentence for the same two keys.
   */
  hybridPricingFor(landlordId) {
    const id = Number.parseInt(landlordId, 10);
    return this.pricing.hybrid === true && this.pricing.landlordIds.has(id);
  }

  /** Parses a `KEY=value` file; silently tolerates a missing file. */
  /**
   * pg's `ssl` option for a CF_DB_SSL mode string, in the same vocabulary tools/db-apply.js
   * accepts so one operator learns one spelling: `disable`, `require`, `no-verify`,
   * `verify-full` (`false`/`no`/`off` read as disable, `true` as verify-full).
   *
   * Unset is decided by where the server is rather than by taste: this machine's development
   * cluster has no certificate, so a loopback host stays plaintext; anything beyond loopback is
   * reached over a network and gets TLS. A deployment that only happens to work without it is the
   * failure nobody notices until tenant rows are on the wire.
   */
  static dbSsl(mode, host) {
    const asked = String(mode || '').trim().toLowerCase();
    const loopback = ['127.0.0.1', 'localhost', '::1'].includes(String(host || '').trim());
    const value = asked || (loopback ? 'disable' : 'verify-full');
    if(['disable', 'false', 'no', 'off'].includes(value)) return false;
    if(['no-verify', 'insecure'].includes(value)) return { require: true, rejectUnauthorized: false };
    if(['require', 'verify-ca', 'verify-full', 'true'].includes(value)) {
      return { require: true, rejectUnauthorized: value !== 'require' };
    }
    throw new Error(`CF_DB_SSL "${mode}" is not disable, require, no-verify or verify-full`);
  }
  static parseFile(file) {
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      return {};
    }
    const out = {};
    for (const chunk of raw.split(/\r?\n/)) {
      const line = chunk.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq < 0) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (key) out[key] = value;
    }
    return out;
  }

  /** Drops undefined/empty env vars so they do not shadow the .defaults. */
  static prune(env) {
    const out = {};
    for (const [k, v] of Object.entries(env || {})) if (v !== undefined && v !== '') out[k] = String(v);
    return out;
  }

  get(key, fallback = '') {
    const v = this.values[key];
    return v === undefined || v === '' ? fallback : v;
  }

  getInt(key, fallback) {
    const n = Number.parseInt(this.get(key, ''), 10);
    return Number.isFinite(n) ? n : fallback;
  }

  getBool(key, fallback = false) {
    const v = this.get(key, '').toLowerCase();
    if (v === '') return fallback;
    return v === '1' || v === 'true' || v === 'yes' || v === 'on';
  }

  /** Trailing-slash-free URL, always safe to concatenate a path onto. */
  url(key) {
    return this.get(key).replace(/\/+$/, '');
  }

  get env() { return this.get('CF_ENV'); }
  /**
   * Either spelling of "this is a live host" counts. The fixture guard below is only
   * as strong as the signal it reads, and an operator who sets NODE_ENV and forgets
   * CF_ENV would otherwise be handed demo listings in front of a member.
   */
  get isProduction() {
    return this.env === 'production' || this.get('NODE_ENV').toLowerCase() === 'production';
  }
  get port() { return this.getInt('CF_PORT', 3020); }
  get host() { return this.get('CF_HOST', '0.0.0.0'); }
  get publicUrl() { return this.url('CF_PUBLIC_URL'); }
  get accountUrl() { return this.url('CF_ACCOUNT'); }
  /** Server-side origin of the identity service (CONTRACTS §1). */
  get accountInternalUrl() { return this.url('CF_ACCOUNT_INTERNAL') || this.url('CF_ACCOUNT'); }
  /**
   * The internal credential, with no committed fallback (CONTRACTS §8). An environment that
   * does not set CF_INTERNAL_SECRET gets an empty string, and an empty secret fails the call at
   * the peer and at StaticPageController's operator gate rather than authenticating the platform
   * with a value that is printed in a public repository.
   */
  get internalSecret() { return this.get('CF_INTERNAL_SECRET'); }
  /**
   * The two address-reading settings, resolved once by `Kernel` into `ClientAddress`.
   *
   * Normalised here rather than at the reader so a typo is invisible to the limiter: `CF_IP_STRATEGY`
   * spelled `waql` must not turn the map budget off, it must fall back to the correct walk.
   */
  get ipStrategy() { return ClientAddress.normaliseStrategy(this.get('CF_IP_STRATEGY', 'walk')); }
  /** @returns {string[]} the trusted front ends; empty means the socket peer is the whole answer */
  get trustedProxies() { return ClientAddress.parseTrustList(this.get('CF_TRUSTED_PROXIES')); }
  /**
   * Which headers are read for the caller, most believed first (`CF_IP_HEADERS`).
   *
   * The default is `x-forwarded-for, x-client-ip`, and that second name is not decoration: measured on
   * production on 2026-12-20 App Service writes a rotating front-end `address:port` into the first and the
   * caller's real address into the second, so a reader limited to the first charges nobody in particular.
   *
   * @returns {string[]}
   */
  get ipHeaders() { return ClientAddress.parseHeaderList(this.get('CF_IP_HEADERS', ClientAddress.DEFAULT_HEADERS)); }
  get portalUrl() { return this.url('CF_PORTAL'); }
  /** Server-side origin of portal's internal API — the face an offer is asked of (brief §2). */
  get portalInternalUrl() { return this.url('CF_PORTAL_INTERNAL') || this.url('CF_PORTAL'); }
  get portalTimeoutMs() { return this.getInt('CF_PORTAL_TIMEOUT_MS', 1500); }
  /**
   * Where a relative photo path is resolved (§8.1 makes the URL portal hands us absolute,
   * so this base is only the fallback). CF_MEDIA_BASE lets an operator front the files
   * with a CDN without a code change.
   */
  get mediaBaseUrl() { return this.url('CF_MEDIA_BASE') || this.portalUrl; }
  get staffUrl() { return this.url('CF_STAFF'); }
  /**
   * The administration desk (roles-applications-contracts-brief §1: `ops.accofinder.com`).
   *
   * Deliberately has no built-in default. Every other origin above is a service that already has an App
   * Setting on the estate; ops is the one a member's tab bar is about to start pointing at, and a
   * development hostname printed into a live page is the failure that ships quietly — the bar would hand
   * an admin a link to `ops.accofinder.test` that resolves nowhere. Unset therefore means "no door", and
   * `shared/ui/navbar.js` falls back to `CF_STAFF`, which is the same console under the name the estate
   * already serves. `tools/dev-hosts.ps1` does list ops locally, so development gets the host by name.
   */
  get opsUrl() {
    if (this.isProduction) return this.url('CF_OPS');
    return this.url('CF_OPS') || 'http://ops.accofinder.test';
  }
  get providerUrl() { return this.url('CF_PROVIDER'); }
  /** Server-side origin of services/provider's §8.2 internal API (CONTRACTS §8). */
  get providerInternalUrl() { return this.url('CF_PROVIDER_INTERNAL') || this.url('CF_PROVIDER'); }
  /** The billing site's own origin — where a payment notification's receipt and a guest's rent page live. */
  get paymentsUrl() { return this.url('CF_PAY_URL'); }
  get chatApiUrl() { return this.url('CF_CHAT'); }
  /** Server-side origin of the notification engine (CONTRACTS §6, §8). */
  get notifyUrl() { return this.url('CF_NOTIFY'); }
  /** The host a member's browser opens the notification centre on. */
  get notifyPublicUrl() { return this.url('CF_NOTIFY_PUBLIC'); }
  /** §9: a bell poll gets a longer budget than a trigger sent inside a user's request. */
  get notifyBellTimeoutMs() { return this.getInt('CF_NOTIFY_BELL_TIMEOUT_MS', 4000); }
  /** Server-side origin of the map service (CONTRACTS §7). Loopback only; the browser never calls it. */
  get mapsInternalUrl() { return this.url('CF_MAPS_INTERNAL'); }
  /**
   * A map lookup crosses the internet to a vendor before it answers, so it gets more than
   * the 2 s a page may wait for its own data. A slow pin is worth waiting for; a dead map
   * service is not, and its breaker opens after `CF_BREAKER_THRESHOLD` of these.
   */
  get mapsTimeoutMs() { return this.getInt('CF_MAPS_TIMEOUT_MS', 4000); }
  /**
   * The amenity sweep is fetched after the map has painted, so it may take longer than a
   * page's own budget — but not for ever, because the panel says "no answer" rather than
   * spinning. §9.1.2: a slow feature is capped, never the page.
   */
  get mapsSweepTimeoutMs() { return this.getInt('CF_MAPS_SWEEP_TIMEOUT_MS', 12000); }
  get chatPublicUrl() { return this.url('CF_CHAT_PUBLIC'); }
  get mapboxAccessToken() { return this.get('CF_MAPBOX_ACCESS_TOKEN', ''); }
  /**
   * The style a seeker's browser draws. A `pk.` token is the public-scope kind: Mapbox
   * intends a page to hold it, and it is the only map credential this service ever puts in
   * HTML. The geocoding and routing keys stay in services/maps, behind the internal token.
   */
  get mapboxStyle() { return this.get('CF_MAPBOX_STYLE'); }
  /** False means the map mount renders its server-built panel instead of fetching a library. */
  get hasBrowserMap() { return this.mapboxAccessToken.startsWith('pk.'); }
  /**
   * Fixtures stand in for a listings table that has no rows yet, so a developer
   * can see the marketplace. A fixture is a property no landlord owns, and
   * ApplicationService answers an application to one from memory — so on a
   * production host the flag must not be able to put those pages in front of a
   * member, whatever the copied .env says. Kernel.start() sets `fixturesSuppressed` for
   * the other half of the same rule: real rows already in the database.
   */
  get fixturesEnabled() {
    return !this.isProduction && !this.fixturesSuppressed && this.getBool('CF_FIXTURES', false);
  }

  /**
   * The stand-in identity for a fixtures-only demo.
   *
   * While every page is rendered from `fixtures/listings.json` the account service is not running
   * either, so a visitor who follows a signed-in link such as /applications would otherwise be sent
   * to a login host that cannot answer. On that one kind of host we resolve them as this sample
   * seeker instead, so the member pages render with sample rows and no redirect. `fixturesEnabled`
   * is dev-only by construction, so this identity exists on exactly the hosts where every page is
   * already a demo — and is `null` on every other, including any production host, whatever .env says.
   *
   * @returns {{id:number,email:string,fullName:string,role:string,isVerified:boolean,city:string}|null}
   */
  get demoSeeker() {
    if (!this.fixturesEnabled) return null;
    return {
      id: this.getInt('CF_DEMO_SEEKER_ID', 990001),
      email: this.get('CF_DEMO_SEEKER_EMAIL', 'demo.seeker@accofinder.test'),
      fullName: this.get('CF_DEMO_SEEKER_NAME', 'Demo Seeker'),
      role: 'seeker',
      isVerified: true,
      city: this.get('CF_DEMO_SEEKER_CITY', 'Cape Town'),
    };
  }

  /** pg Pool constructor options. */
  get db() {
    return {
      host: this.get('CF_DB_HOST'),
      port: this.getInt('CF_DB_PORT', 5433),
      database: this.get('CF_DB_NAME'),
      user: this.get('CF_DB_USER'),
      password: this.get('CF_DB_PASSWORD'),
      max: this.getInt('CF_DB_POOL_MAX', 8),
      idleTimeoutMillis: 10000,
      application_name: 'accofinder-web',
      ssl: Config.dbSsl(this.get('CF_DB_SSL'), this.get('CF_DB_HOST')),
    };
  }

  /** cookie-parser options for the shared SSO cookie (CONTRACTS §1). */
  get cookie() {
    return {
      name: this.get('CF_COOKIE_NAME', 'cf_session'),
      domain: this.get('CF_COOKIE_DOMAIN') || undefined,
      httpOnly: true,
      sameSite: 'lax',
      /* The rule services/account already follows (Core/Config.php): a production deployment is
         HTTPS, so the session cookie carries Secure, and CF_COOKIE_SECURE overrides it either way.
         Leaving this hardcoded false here would mean web's own logout writes a cookie attribute set
         that differs from the one the account service minted — and on a deployed site the session
         cookie would be sendable over plain http. */
      secure: this.getBool('CF_COOKIE_SECURE', this.isProduction),
      path: '/',
    };
  }

  get sessionCacheMs() { return this.getInt('CF_SESSION_CACHE_MS', 60000); }
  /** How long a *stale* identity may still be served when account is unreachable. */
  get identityGraceMs() { return this.getInt('CF_IDENTITY_GRACE_MS', 300000); }
  get httpTimeoutMs() { return this.getInt('CF_HTTP_TIMEOUT_MS', 2000); }
  /** Consecutive transport failures that mark a peer down (§9.2). */
  get breakerThreshold() { return this.getInt('CF_BREAKER_THRESHOLD', 3); }
  /** How long a tripped peer fails fast before a single probe is allowed through. */
  get breakerOpenMs() { return this.getInt('CF_BREAKER_MS', 15000); }

  /**
   * The ceiling on a role-application upload as it passes through this service.
   *
   * It is set one step above account's own `CF_APPLICATION_MAX_BYTES` on purpose. Cut the pipe at exactly
   * 10 MB and a member who attached an 11 MB scan gets a bare 413 from Express with no sentence attached to
   * it; let it through and account — which owns the rule and the field name — answers "the document is over
   * 10 MB" and the form prints it against the file box. www is not the thing that decides how big a title
   * deed may be, so it should not be the thing that answers first.
   */
  get applicationMaxBytes() {
    const bytes = this.getInt('CF_APPLICATION_MAX_BYTES', 10485760);
    return bytes + Math.max(bytes >> 2, 65536);
  }
  /** A 10 MB upload on a phone over LTE is not finished inside the 2 s a page may wait for an answer. */
  get applicationTimeoutMs() { return this.getInt('CF_APPLICATION_TIMEOUT_MS', 60000); }

  /**
   * How long a desk application may sit with a reviewer before it is overdue.
   *
   * One clock, two audiences: the member's own `/desk-applications` card prints "decision expected by 14:30"
   * from it, and ops' approvals queue sorts the same rows by the same deadline (`CF_ROLE_SLA_HOURS` is set on
   * both apps). The softer sentence in the member-facing copy — "usually within 2-3 hours" — describes the
   * usual case; this number is the point at which an application counts as late, which is why it is the top of
   * that range rather than a second promise.
   */
  get roleSlaHours() { return this.getInt('CF_ROLE_SLA_HOURS', 3); }

  /**
   * The ceiling on an issue report's photos and clips as they pass through this service to provider.
   *
   * Same rule as `applicationMaxBytes`: this service is a pipe, not the owner of the limit. The number is
   * provider's own per-post math — `CF_MAX_JOB_PHOTOS` × `CF_MAX_PHOTO_BYTES` + `CF_MAX_POST_VIDEOS` ×
   * `CF_MAX_VIDEO_BYTES`, plus room for the typed text and the multipart framing — so a member who sends one
   * clip over the line hears provider's sentence ("A clip is at most 25 MB"), which names the file, instead of
   * a bare 413 from Express that says nothing about which of the six photos was the problem.
   */
  get issueMediaMaxBytes() {
    const photos = this.getInt('CF_MAX_JOB_PHOTOS', 6) * this.getInt('CF_MAX_PHOTO_BYTES', 5 * 1024 * 1024);
    const clips = this.getInt('CF_MAX_POST_VIDEOS', 2) * this.getInt('CF_MAX_VIDEO_BYTES', 25 * 1024 * 1024);
    return photos + clips + 262144;
  }
  /** Two 25 MB clips from a phone are minutes of socket, not a page render. */
  get issueMediaTimeoutMs() { return this.getInt('CF_ISSUE_TIMEOUT_MS', 120000); }

  /** Absolute path of the shared design-system folder served at /static. */
  get sharedUiDir() {
    const explicit = this.get('CF_SHARED_UI');
    if (explicit) return path.resolve(this.rootDir, explicit);
    const repo = path.resolve(this.rootDir, '..', '..', 'shared', 'ui');
    if (fs.existsSync(repo)) return repo;
    /* A deployed artefact has no repository above it, so CI bundles shared/ui inside the
       service directory and this is the path that resolves there. */
    return path.join(this.rootDir, 'shared', 'ui');
  }

  get viewsDir() { return path.join(this.rootDir, 'views'); }
  get publicDir() { return path.join(this.rootDir, 'public'); }
  get fixturesDir() { return path.join(this.rootDir, 'fixtures'); }

  /** account-service login page with the `next` hop-back target. */
  loginUrl(next) {
    const q = next ? `?next=${encodeURIComponent(this.hopBack(next))}` : '';
    return `${this.accountUrl}/login${q}`;
  }

  registerUrl(next) {
    const q = next ? `?next=${encodeURIComponent(this.hopBack(next))}` : '';
    return `${this.accountUrl}/register${q}`;
  }

  /**
   * The address this site is at, as a URL the account service can redirect to.
   *
   * `req.originalUrl` is a path, and account answers a path with a relative `Location:` — so the browser
   * resolves it against `account.accofinder.com`, where no such route exists. Measured on the live host:
   * an anonymous visit to `www.accofinder.com/applications` hands account `?next=%2Fapplications`, and
   * signing in from there lands on `account.accofinder.com/applications`, which answers 404. Sending the
   * whole address fixes every protected page at once, and it is what makes the desk application reachable
   * from a bounced link (roles-applications-contracts-brief §2.5): `/become-host` asked cold, it signs in,
   * and it is on the form rather than on a 404.
   *
   * Absolute values and protocol-relative ones travel unchanged — the first is already a full address and
   * the second is account's `NextUrl` whitelist's business, not this method's. Without `CF_PUBLIC_URL` there
   * is no origin to name, so the path is left as it was rather than shipping "undefined/applications".
   */
  hopBack(next) {
    const value = String(next || '');
    if (!value.startsWith('/') || value.startsWith('//')) return value;
    const base = this.publicUrl;
    return base ? `${base}${value}` : value;
  }

  /** Never dump secrets — used by the boot log. */
  redacted() {
    const copy = { ...this.values };
    if (copy.CF_DB_PASSWORD) copy.CF_DB_PASSWORD = '****';
    return copy;
  }
}

module.exports = Config;
