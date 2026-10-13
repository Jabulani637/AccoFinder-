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
    this.port = this.int('CF_PORT', 3200);
    this.publicDir = path.join(this.rootDir, 'public');
    this.sharedUiDir = Config.existingDir([
      path.join(this.rootDir, '..', '..', 'shared', 'ui'),
    ]);

    // ---- own database (ARCHITECTURE §3: one database per service) -----------
    this.db = {
      host: this.str('CF_DB_HOST', '127.0.0.1'),
      port: this.int('CF_DB_PORT', 5433),
      database: this.str('CF_DB_NAME', 'acco_staff'),
      user: this.str('CF_DB_USER', 'acco_service'),
      password: this.str('CF_DB_PASSWORD', 'acco_service_dev'),
      max: this.int('CF_DB_POOL_MAX', 8),
      application_name: 'accofinder-staff',
    };
    /** Admin connection used only by scripts/db-init.mjs (CREATE DATABASE). */
    this.dbAdmin = {
      host: this.db.host,
      port: this.db.port,
      database: this.str('CF_ADMIN_DB', 'postgres'),
      user: this.str('CF_DB_ADMIN_USER', 'postgres'),
      password: this.str('CF_DB_ADMIN_PASSWORD', ''),
      application_name: 'accofinder-staff-init',
    };

    // ---- SSO cookie (set only by services/account; we read + validate) ------
    this.cookieName = this.str('CF_SESSION_COOKIE', 'cf_session');
    this.cookieDomain = this.str('CF_COOKIE_DOMAIN', '.accofinder.localhost');
    this.sessionCacheMs = this.int('CF_SESSION_CACHE_MS', 60000);
    this.sessionCacheMax = this.int('CF_SESSION_CACHE_MAX', 512);

    // ---- shared internal token (CONTRACTS §8) --------------------------------
    this.internalSecret = this.str('CF_INTERNAL_SECRET', 'acco-dev-secret-2026');
    // A value published in this repository is not a secret. On a production host the
    // default means nobody set CF_INTERNAL_SECRET, so the internal API locks instead of
    // answering anyone who read the source (CONTRACTS §8).
    if (this.str('CF_ENV', 'development') === 'production' && this.internalSecret === 'acco-dev-secret-2026') {
      this.internalSecret = '';
    }

    // ---- peers -------------------------------------------------------------
    this.accountUrl = this.str('CF_ACCOUNT', 'http://account.accofinder.localhost');
    this.accountApi = this.str('CF_ACCOUNT_INTERNAL', 'http://127.0.0.1:8000');
    this.marketUrl = this.str('CF_PORTAL', 'http://portal.accofinder.localhost');
    /**
     * Base for a photo row that carries only its stored relative path — CONTRACTS §8.1 hands
     * an absolute url with every row, so this is the fallback. CF_MEDIA_BASE lets an operator
     * point every <img src> at a CDN without a code change.
     */
    this.mediaBaseUrl = this.str('CF_MEDIA_BASE', this.marketUrl);
    this.marketApi = this.str('CF_MARKET', 'http://127.0.0.1:3100');
    this.maintUrl = this.str('CF_PROVIDER', 'http://provider.accofinder.localhost');
    this.maintApi = this.str('CF_MAINT', 'http://127.0.0.1:3300');
    this.payApi = this.str('CF_PAY', 'http://127.0.0.1:3500');
    /** Notification engine (§6) — the only way a staff decision reaches a user's bell. */
    this.notifyApi = this.str('CF_NOTIFY', 'http://127.0.0.1:3400').replace(/\/+$/, '');
    this.webUrl = this.str('CF_WEB', 'http://accofinder.localhost');
    this.selfUrl = this.str('CF_SELF_URL', 'http://staff.accofinder.localhost');

    this.identityTimeoutMs = this.int('CF_IDENTITY_TIMEOUT_MS', 2000);
    this.peerTimeoutMs = this.int('CF_PEER_TIMEOUT_MS', 2000);
    this.breakerThreshold = this.int('CF_CIRCUIT_THRESHOLD', 3);
    this.breakerOpenMs = this.int('CF_CIRCUIT_OPEN_MS', 15000);

    // ---- data sources (see the class doc; 'api' | 'db' | 'auto') -------------
    this.marketSource = this.sourceMode('CF_MARKET_SOURCE');
    /**
     * Not a knob: staff reads people only through the account service's §4 internal API.
     * Reported by /healthz and the diagnostics page so an operator can see the rule held.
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
    /** Dev-only: use the identity service's OTP path to verify an account. */
    this.allowDevVerify = this.bool('CF_ALLOW_DEV_VERIFY_PATH', true);

    // Role gate for this portal (docs/CONTRACTS.md §2)
    this.staffRoles = ['staff', 'admin'];
  }

  sourceMode(key) {
    const value = this.str(key, 'auto').toLowerCase();
    return ['api', 'db', 'auto'].includes(value) ? value : 'auto';
  }

  /** Minimal KEY=VALUE parser: ignores blanks, # comments, optional quotes. */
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
