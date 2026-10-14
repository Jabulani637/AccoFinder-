'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Config — the single place services/web reads environment.
 *
 * Resolution order (lowest → highest): built-in defaults, `services/web/.env`,
 * real `process.env`. That keeps `scripts/dev-up.ps1` (which can export CF_*) in
 * charge while still letting a developer edit `.env` without touching a shell.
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
    CF_DB_PASSWORD: 'acco_service_dev',
    CF_DB_POOL_MAX: '8',
    // disable | require | no-verify | verify-full. Empty means "decide from the host": this
    // machine's cluster has no certificate, a server you reach over the internet must not be
    // reached without one. See Config.dbSsl.
    CF_DB_SSL: '',
    CF_COOKIE_NAME: 'cf_session',
    CF_COOKIE_DOMAIN: '.accofinder.localhost',
    CF_ACCOUNT: 'http://account.accofinder.localhost',
    // CONTRACTS §1: identity is validated over HTTP. CF_ACCOUNT is the *browser*
    // origin (gateway subdomain, used for login/register links); CF_ACCOUNT_INTERNAL
    // is the server-side origin we call for /api/session/validate.
    CF_ACCOUNT_INTERNAL: 'http://127.0.0.1:8000',
    CF_INTERNAL_SECRET: 'acco-dev-secret-2026',
    CF_CHAT: 'http://127.0.0.1:4000',
    CF_CHAT_PUBLIC: 'http://chat.accofinder.localhost',
    CF_PORTAL: 'http://portal.accofinder.localhost',
    CF_STAFF: 'http://staff.accofinder.localhost',
    // Maintenance issues are written by services/provider, never by us: CF_PROVIDER is
    // the browser origin, CF_PROVIDER_INTERNAL the server-side origin of its §8.2
    // /internal API.
    CF_PROVIDER: 'http://provider.accofinder.localhost',
    CF_PROVIDER_INTERNAL: 'http://127.0.0.1:3300',
    // Billing lives on its own host, and its receipts are the destination of a payment
    // notification — so the bell has to know that origin exists to follow one.
    CF_PAYMENTS: 'http://pay.accofinder.localhost',
    // Notification engine (CONTRACTS §6): the only way this service can tell a user
    // anything — it holds no notification table of its own. CF_NOTIFY is the loopback
    // origin we POST to; CF_NOTIFY_PUBLIC is the gateway host a member's browser opens.
    CF_NOTIFY: 'http://127.0.0.1:3400',
    CF_NOTIFY_PUBLIC: 'http://notify.accofinder.localhost',
    // The map service (CONTRACTS §7): loopback origin of geocoding, place search and
    // routing. A seeker's browser never sees a vendor token — it asks www, www asks this.
    CF_MAPS_INTERNAL: 'http://127.0.0.1:3600',
    CF_MAPS_TIMEOUT_MS: '4000',
    CF_PUBLIC_URL: 'http://accofinder.localhost',
    CF_MAPBOX_ACCESS_TOKEN: '',
    // The branded look the brief asks Mapbox for. A Studio style URL, so an operator can
    // change the map's appearance without a deploy; the default is Mapbox's own outdoor
    // style, which reads as a map of a place rather than a map of a road network.
    CF_MAPBOX_STYLE: 'mapbox://styles/mapbox/outdoors-v12',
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
    /** Set by Kernel.start() once it has counted live rows: a flag that cannot apply is off. */
    this.fixturesSuppressed = false;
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
  get isProduction() { return this.env === 'production'; }
  get port() { return this.getInt('CF_PORT', 3020); }
  get host() { return this.get('CF_HOST', '0.0.0.0'); }
  get publicUrl() { return this.url('CF_PUBLIC_URL'); }
  get accountUrl() { return this.url('CF_ACCOUNT'); }
  /** Server-side origin of the identity service (CONTRACTS §1). */
  get accountInternalUrl() { return this.url('CF_ACCOUNT_INTERNAL') || this.url('CF_ACCOUNT'); }
  /**
   * The built-in default is printed in this repository, so on a production host
   * it can only mean nobody set the App Setting. Handing out a public secret
   * fails the contract's intent; an empty one fails the call, which is the
   * outcome that reaches an engineer.
   */
  get internalSecret() {
    const secret = this.get('CF_INTERNAL_SECRET');
    return this.isProduction && secret === Config.DEFAULTS.CF_INTERNAL_SECRET ? '' : secret;
  }
  get portalUrl() { return this.url('CF_PORTAL'); }
  /**
   * Where a relative photo path is resolved (§8.1 makes the URL portal hands us absolute,
   * so this base is only the fallback). CF_MEDIA_BASE lets an operator front the files
   * with a CDN without a code change.
   */
  get mediaBaseUrl() { return this.url('CF_MEDIA_BASE') || this.portalUrl; }
  get staffUrl() { return this.url('CF_STAFF'); }
  get providerUrl() { return this.url('CF_PROVIDER'); }
  /** Server-side origin of services/provider's §8.2 internal API (CONTRACTS §8). */
  get providerInternalUrl() { return this.url('CF_PROVIDER_INTERNAL') || this.url('CF_PROVIDER'); }
  /** The billing site's own origin — where a payment notification's receipt lives. */
  get paymentsUrl() { return this.url('CF_PAYMENTS'); }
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
    const q = next ? `?next=${encodeURIComponent(next)}` : '';
    return `${this.accountUrl}/login${q}`;
  }

  registerUrl(next) {
    const q = next ? `?next=${encodeURIComponent(next)}` : '';
    return `${this.accountUrl}/register${q}`;
  }

  /** Never dump secrets — used by the boot log. */
  redacted() {
    const copy = { ...this.values };
    if (copy.CF_DB_PASSWORD) copy.CF_DB_PASSWORD = '****';
    return copy;
  }
}

module.exports = Config;
