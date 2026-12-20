'use strict';
const path = require('path');
const fs = require('fs');

/**
 * Config — reads services/staff/.env (no dotenv dependency) and overlays real
 * process.env values (process wins over file). Every key is CF_* per
 * docs/CONVENTIONS.md "Configuration".
 *
 * v2 (CONTRACTS §8): this service owns ONE database — `acco_staff` — and reaches
 * every other domain over HTTP only:
 *   account  :8000  identity + user administration writes   (§1, §4)
 *   portal   :3100  listing queue + status transitions      (§8.1, §8.3)
 *   provider :3300  provider verification + request view    (§8.2)
 *
 * One source mode remains, because the listing domain is still landing in the
 * neighbouring service (task #13). `auto` calls the owner's internal HTTP API first and
 * only falls back to the transitional read-through when that endpoint does not exist
 * yet (404/405); a timeout or a 5xx degrades honestly instead. People have no such mode:
 * userSource is fixed to 'api', so a mis-set .env cannot put a database query back on the
 * identity path. See README §"Transitional sources".
 */
class Config {
  /** rootDir defaults to services/staff */
  constructor(opts = {}) {
    this.rootDir = opts.rootDir || path.resolve(__dirname, '..', '..');
    this.fileValues = Config.parseEnvFile(path.join(this.rootDir, '.env'));
    this.env = { ...this.fileValues, ...process.env };

    this.serviceName = this.str('CF_SERVICE', 'staff');
    /* CF_PORT wins when an operator sets it. PORT is next because Azure App Service hands the
       container its only routable port there and it cannot be moved; the service number is the
       local stack default. Without the PORT step every service binds a port the platform does
       not route to, which shows up as a silent 502 rather than an error. */
    this.port = this.int('CF_PORT', Number.parseInt(process.env.PORT, 10) || 3200);
    this.publicDir = path.join(this.rootDir, 'public');
    /* Repo checkout first (development), then a copy bundled inside the deployed artefact —
       a service deployed on its own has no repository above it, so CI puts shared/ui in the zip. */
    this.sharedUiDir = Config.existingDir([
      path.join(this.rootDir, '..', '..', 'shared', 'ui'),
      path.join(this.rootDir, 'shared', 'ui'),
    ]);

    // ---- the `staff` schema of the shared `accofinder` database -------------
    this.db = {
      host: this.str('CF_DB_HOST', '127.0.0.1'),
      port: this.int('CF_DB_PORT', 5433),
      /* The schema is `staff`; the database is the shared `accofinder`, which is what
         db/schema.sql describes and what the cluster actually holds. `acco_staff` was this
         service's own database in an earlier design and is a connection failure on a deployed
         server where nobody has created it — an unset CF_DB_NAME must not be what breaks login. */
      database: this.str('CF_DB_NAME', 'accofinder'),
      user: this.str('CF_DB_USER', 'acco_service'),
      // No compiled-in password. The literal that stood here was this repository's development login —
      // published in a public repo, shipped inside six service deploy trees until 2026-12-20, and never
      // what a deployed desk used, because every DB-connected app service carries its own 32-character
      // CF_DB_PASSWORD (measured through ARM by name and length; values not read). Unset here yields an
      // empty password. CF_LEGACY_DB_PASSWORD below inherits this answer, so it lost its fallback in the
      // same breath. The old value is not quoted, because the pre-push gate matches staged text against
      // the local `.env` files by value and this cleanup would otherwise trip it.
      password: this.str('CF_DB_PASSWORD', ''),
      max: this.int('CF_DB_POOL_MAX', 8),
      application_name: 'accofinder-staff',
      ssl: Config.dbSsl(this.str('CF_DB_SSL', ''), this.str('CF_DB_HOST', '127.0.0.1')),
    };
    /** Admin connection used only by scripts/db-init.mjs (CREATE DATABASE). */
    this.dbAdmin = {
      host: this.db.host,
      port: this.db.port,
      database: this.str('CF_ADMIN_DB', 'postgres'),
      user: this.str('CF_DB_ADMIN_USER', 'postgres'),
      password: this.str('CF_DB_ADMIN_PASSWORD', ''),
      application_name: 'accofinder-staff-init',
      // The same server as the pool above, so the same answer about TLS.
      ssl: this.db.ssl,
    };

    // ---- SSO cookie (set only by services/account; we read + validate) ------
    this.cookieName = this.str('CF_SESSION_COOKIE', 'cf_session');
    this.cookieDomain = this.str('CF_COOKIE_DOMAIN', '.accofinder.test');
    /**
     * "Is this a host that serves members?" — asked once, because three rules below depend on it
     * and they must not disagree about the answer: refusing the published development token,
     * offering the dev verification path, and how much the unauthenticated probe reveals.
     *
     * A declared CF_ENV (or NODE_ENV) wins. When neither is declared the cookie domain answers:
     * a session scoped to anything that is not a `.test` host is being carried by real browsers on
     * the public internet, so one forgotten App Setting must not quietly select the dev behaviour.
     */
    this.isProduction = (() => {
      const declared = this.str('CF_ENV', '').toLowerCase() || this.str('NODE_ENV', '').toLowerCase();
      if (declared) return declared === 'production';
      return !/\.test$/i.test(this.cookieDomain.replace(/^\.+/, ''));
    })();
    this.sessionCacheMs = this.int('CF_SESSION_CACHE_MS', 60000);
    this.sessionCacheMax = this.int('CF_SESSION_CACHE_MAX', 512);

    // ---- shared internal token (CONTRACTS §8) --------------------------------
    // No committed default. A value printed in a public repository is not a secret; the literal
    // that used to be here is why EventsController and AuthController now read an empty string
    // on a host that sets nothing, and both refuse the caller on empty. The refusal is per
    // request rather than a failure to boot: a process that dies in the constructor answers no
    // health probe at all, and `/api/ready` already reports `internal_token.configured`, which
    // is the same fact in a form the platform and an operator can both read.
    this.internalSecret = this.str('CF_INTERNAL_SECRET', '');

    // ---- peers -------------------------------------------------------------
    this.accountUrl = this.str('CF_ACCOUNT', 'http://account.accofinder.test');
    this.accountApi = this.str('CF_ACCOUNT_INTERNAL', 'http://127.0.0.1:8000');
    this.marketUrl = this.str('CF_PORTAL', 'http://portal.accofinder.test');
    /**
     * Base for a photo row that carries only its stored relative path — CONTRACTS §8.1 hands
     * an absolute url with every row, so this is the fallback. CF_MEDIA_BASE lets an operator
     * point every <img src> at a CDN without a code change.
     */
    this.mediaBaseUrl = this.str('CF_MEDIA_BASE', this.marketUrl);
    this.marketApi = this.str('CF_MARKET', 'http://127.0.0.1:3100');
    this.maintUrl = this.str('CF_PROVIDER', 'http://provider.accofinder.test');
    this.maintApi = this.str('CF_MAINT', 'http://127.0.0.1:3300');
    this.payApi = this.str('CF_PAY', 'http://127.0.0.1:3500');
    /** Notification engine (§6) — the only way a staff decision reaches a user's bell. */
    this.notifyApi = this.str('CF_NOTIFY', 'http://127.0.0.1:3400').replace(/\/+$/, '');
    this.webUrl = this.str('CF_WEB', 'http://accofinder.test');
    this.selfUrl = this.str('CF_SELF_URL', 'http://staff.accofinder.test');
    /**
     * Operations — the console the moderation, member, provider and audit surfaces moved to (roles brief §8).
     *
     * This is a *public* URL, not an API peer: staff never calls ops. It exists so the pages that stay here can
     * point at the pages that left, and so MovedController can answer the old URLs with a permanent redirect to
     * a host an operator controls (CF_OPS) instead of a hostname written into a template.
     */
    this.opsUrl = this.str('CF_OPS', 'http://ops.accofinder.test').replace(/\/+$/, '');

    this.identityTimeoutMs = this.int('CF_IDENTITY_TIMEOUT_MS', 2000);
    this.peerTimeoutMs = this.int('CF_PEER_TIMEOUT_MS', 2000);
    this.breakerThreshold = this.int('CF_CIRCUIT_THRESHOLD', 3);
    this.breakerOpenMs = this.int('CF_CIRCUIT_OPEN_MS', 15000);

    // ---- data sources (see the class doc; 'api' | 'db' | 'auto') -------------
    this.marketSource = this.sourceMode('CF_MARKET_SOURCE');
    /**
     * Not a knob: staff reads people only through the account service's §4 internal API.
     * Reported by the diagnostics page and by /healthz to an operator, so whoever asks can see
     * that the rule held rather than having to trust this file.
     */
    this.userSource = 'api';
    /** Legacy shared database the transitional sources read. */
    this.legacyDb = {
      host: this.db.host,
      port: this.db.port,
      database: this.str('CF_LEGACY_DB_NAME', 'accofinder'),
      user: this.str('CF_LEGACY_DB_USER', this.db.user),
      password: this.str('CF_LEGACY_DB_PASSWORD', this.db.password),
      max: this.int('CF_LEGACY_DB_POOL_MAX', 3),
      application_name: 'accofinder-staff-bridge',
    };
    /**
     * Dev-only: use the identity service's OTP path to verify an account, for the local stack where
     * no mailbox is wired. The production path is the §4 admin action `set_verified`, which the account
     * service implements today.
     *
     * An unset environment must mean it is switched off. It used to default to `true`, which left a
     * second way to raise `is_verified` enabled on the live desk wherever the admin action ever returns
     * `bad_action` again — the same "a forgotten setting falls through to the dev behaviour" shape that
     * the gateway rail on `payments` was closed for.
     */
    this.allowDevVerify = this.bool('CF_ALLOW_DEV_VERIFY_PATH', !this.isProduction);

    /**
     * The two role words this platform has ever used for its own people — the vocabulary the seed rows and
     * account's `set-role` write use. Nothing gates on it (#59): `SessionAuth.isStaff` asks the `staff` capability,
     * and the word→grant derivation lives in `core/IdentityClient.capabilities()` for a payload older than
     * 2026-12-15-role-grants.sql. A desk that compares its own list of words would be a second answer to that one
     * question, and the two drift (docs/roles-applications-contracts-brief.md §3).
     */
    this.staffRoles = ['staff', 'admin'];
  }

  sourceMode(key) {
    const value = this.str(key, 'auto').toLowerCase();
    return ['api', 'db', 'auto'].includes(value) ? value : 'auto';
  }

  /** Minimal KEY=VALUE parser: ignores blanks, # comments, optional quotes. */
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
  static parseEnvFile(file) {
    const out = {};
    if (!fs.existsSync(file)) return out;
    for (const rawLine of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      if (value.length >= 2 && ((value[0] === '"' && value.endsWith('"')) || (value[0] === "'" && value.endsWith("'")))) {
        value = value.slice(1, -1);
      }
      out[key] = value;
    }
    return out;
  }

  static existingDir(candidates) {
    return candidates.find((c) => fs.existsSync(c)) || candidates[0];
  }

  str(key, fallback = '') {
    const v = this.env[key];
    return v === undefined || v === '' ? fallback : String(v);
  }

  int(key, fallback = 0) {
    const v = parseInt(this.str(key, String(fallback)), 10);
    return Number.isFinite(v) ? v : fallback;
  }

  bool(key, fallback = false) {
    const v = this.str(key, fallback ? '1' : '0').toLowerCase();
    return ['1', 'true', 'yes', 'on'].includes(v);
  }

  /** Absolute login URL for a protected page that has no session. */
  loginUrl(nextUrl) {
    return `${this.accountUrl}/login?next=${encodeURIComponent(nextUrl)}`;
  }

  summary() {
    return `:${this.port} db=${this.db.user}@${this.db.host}:${this.db.port}/${this.db.database} `
      + `cookie=${this.cookieName}@${this.cookieDomain} market=${this.marketSource} users=${this.userSource}`;
  }
}

module.exports = { Config };
