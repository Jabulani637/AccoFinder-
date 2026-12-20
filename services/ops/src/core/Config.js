'use strict';
const path = require('path');
const fs = require('fs');

/**
 * Config — reads services/ops/.env (no dotenv dependency) and overlays real
 * process.env values (process wins over file). Every key is CF_* per
 * docs/CONVENTIONS.md "Configuration".
 *
 * This portal owns the `ops` schema of the shared `accofinder` database and
 * reads listings.property / listings.listing read-only for the room list it
 * books. Identity is HTTP only (account service, §1 + §4).
 */
class Config {
  constructor(opts = {}) {
    this.rootDir = opts.rootDir || path.resolve(__dirname, '..', '..');
    this.fileValues = Config.parseEnvFile(path.join(this.rootDir, '.env'));
    this.env = { ...this.fileValues, ...process.env };

    this.serviceName = this.str('CF_SERVICE', 'ops');
    this.port = this.int('CF_PORT', Number.parseInt(process.env.PORT, 10) || 3700);
    this.publicDir = path.join(this.rootDir, 'public');
    this.sharedUiDir = Config.existingDir([
      path.join(this.rootDir, '..', '..', 'shared', 'ui'),
      path.join(this.rootDir, 'shared', 'ui'),
    ]);

    // ---- the `ops` schema of the shared `accofinder` database ---------------
    this.db = {
      host: this.str('CF_DB_HOST', '127.0.0.1'),
      port: this.int('CF_DB_PORT', 5433),
      database: this.str('CF_DB_NAME', 'accofinder'),
      user: this.str('CF_DB_USER', 'acco_service'),
      // No compiled-in password. The literal that stood here was this repository's development login: in a
      // public repo it is published documentation of what to try as `acco_service`, and it shipped in six
      // service deploy trees until 2026-12-20. It was never the live value — every DB-connected app service
      // carries its own 32-character CF_DB_PASSWORD, measured through ARM by name and length, values never
      // read — which is why nobody noticed. Its value is not quoted here because it is still the password
      // in the local `.env` files and tools/deploy/scan-staged-secrets.mjs matches staged text against it.
      password: this.str('CF_DB_PASSWORD', ''),
      max: this.int('CF_DB_POOL_MAX', 8),
      application_name: 'accofinder-ops',
      ssl: Config.dbSsl(this.str('CF_DB_SSL', ''), this.str('CF_DB_HOST', '127.0.0.1')),
    };

    // ---- SSO cookie (set only by services/account; we read + validate) ------
    this.cookieName = this.str('CF_SESSION_COOKIE', 'cf_session');
    this.cookieDomain = this.str('CF_COOKIE_DOMAIN', '.accofinder.test');
    /**
     * "Is this a host that serves members?" — asked once so the two rules that depend on it
     * cannot disagree: refusing the published development token, and how much the
     * unauthenticated probe reveals.
     *
     * A declared CF_ENV (or NODE_ENV) wins. When neither is declared the cookie domain answers,
     * because a session scoped to a host that is not a `.test` domain is being carried by real
     * browsers on the public internet. Left to an unset CF_ENV alone, one forgotten App Setting
     * would put this console back on its development behaviour.
     */
    this.isProduction = (() => {
      const declared = this.str('CF_ENV', '').toLowerCase() || this.str('NODE_ENV', '').toLowerCase();
      if (declared) return declared === 'production';
      return !/\.test$/i.test(this.cookieDomain.replace(/^\.+/, ''));
    })();
    this.sessionCacheMs = this.int('CF_SESSION_CACHE_MS', 60000);
    this.sessionCacheMax = this.int('CF_SESSION_CACHE_MAX', 512);

    // ---- shared internal token (CONTRACTS §8) --------------------------------
    // No committed default. A literal printed in a public repository is not a secret, and the
    // one that used to sit here was indistinguishable from a real credential to anything that
    // read the file. An unset setting therefore yields an empty secret, and AuthController's
    // `isOperator` answers false on empty: the internal surfaces refuse the call rather than
    // trusting a value an attacker copied out of git. This used to be a refusal to *boot*, and
    // that was the wrong shape — a process that cannot start cannot answer /api/health either,
    // so the platform sees a dead desk where it should see a healthy one reporting
    // `internal_token.configured: false` in the readiness payload.
    this.internalSecret = this.str('CF_INTERNAL_SECRET', '');

    // ---- peers -------------------------------------------------------------
    this.accountUrl = this.str('CF_ACCOUNT', 'http://account.accofinder.test');
    this.accountApi = this.str('CF_ACCOUNT_INTERNAL', 'http://127.0.0.1:8000');
    this.paymentsApi = this.str('CF_PAY_INTERNAL', this.str('CF_PAYMENTS', 'http://127.0.0.1:3500')).replace(/\/+$/, '');
    /* The billing site's own origin: payments returns a checkout URL as a path on that site. */
    this.paymentsUrl = this.str('CF_PAY_URL', 'http://pay.accofinder.test').replace(/\/+$/, '');
    /* Mirrors payments' CF_PLATFORM_FEE_PCT; the live value is fetched from payments and this is
       only the stand-in while that service cannot answer (see core/PaymentsClient.js). */
    this.platformFeePct = (() => {
      const n = Number.parseFloat(this.str('CF_PLATFORM_FEE_PCT', '10'));
      return Number.isFinite(n) && n >= 0 && n <= 50 ? n : 10;
    })();
    this.martUrl = this.str('CF_WEB', 'http://accofinder.test');
    this.portalUrl = this.str('CF_PORTAL', 'http://portal.accofinder.test');
    this.selfUrl = this.str('CF_SELF_URL', 'http://ops.accofinder.test');
    this.notifyApi = this.str('CF_NOTIFY', 'http://127.0.0.1:3400').replace(/\/+$/, '');
    /**
     * The provider desk's internal base (CONTRACTS §8.2). ops needs it for one thing: telling that service that
     * a reviewer approved the person behind a profile, so the directory can show them (brief §6). Loopback, like
     * `accountApi` and `paymentsApi` — the public host name would route this call out through the gateway and back.
     */
    this.providerApi = this.str('CF_PROVIDER_INTERNAL', 'http://127.0.0.1:3300').replace(/\/+$/, '');
    /**
     * The `ops.desk_sync` drain. 0 turns the timer off and leaves the queue to the manual retry button, which is
     * the shape a production incident wants: the rows keep accumulating their owed state, and a reviewer (or a
     * restart) clears them once the peer is back.
     *
     * `deskSyncMaxAttempts` is the give-up ceiling, not a delete switch: a row at the limit reads `failed` on the
     * application page forever, because "we stopped asking" and "the peer never answered" must not look the same
     * to the person who approved the desk.
     */
    this.deskSyncIntervalMs = Math.max(0, this.int('CF_DESK_SYNC_INTERVAL_MS', 60000));
    this.deskSyncBatch = Math.min(Math.max(this.int('CF_DESK_SYNC_BATCH', 10), 1), 50);
    this.deskSyncMaxAttempts = Math.max(1, this.int('CF_DESK_SYNC_MAX_ATTEMPTS', 12));
    /**
     * The approvals inbox reconciler (docs/ops-stage-2-approvals-inbox.md §5.1), on the same switch shape as
     * `deskSyncIntervalMs` above: 0 leaves the queue to the "recount now" button. That is not a convenience —
     * the inbox reads five neighbour schemas and the account service, so an operator under incident needs a way
     * to stop this host polling its own peers, and the rows must stay readable while it is stopped.
     *
     * `staleHours` is the age at which an unnoticed item is promoted to `high` and a double age to `urgent`; it is
     * the number a reviewer's expectation of "too long" turns into, and the page prints it rather than hiding it.
     * `retentionDays` is how long a `done`/`void` row survives the prune button, which is manual by design (§8.5).
     * `deskSyncMaxAttempts` doubles as the inbox's give-up ceiling, because a row the drain stopped pushing is
     * stuck at exactly the number that makes it stuck.
     */
    this.inboxIntervalMs = Math.max(0, this.int('CF_INBOX_INTERVAL_MS', 60000));
    this.inboxStaleHours = Math.max(1, this.int('CF_INBOX_STALE_HOURS', 48));
    this.inboxRetentionDays = Math.max(1, this.int('CF_INBOX_RETENTION_DAYS', 90));
    this.storageDir = this.str('CF_STORAGE_DIR', path.join(this.rootDir, 'storage'));
    this.documentMaxBytes = this.int('CF_DOCUMENT_MAX_BYTES', 10 * 1024 * 1024);

    this.identityTimeoutMs = this.int('CF_IDENTITY_TIMEOUT_MS', 2000);
    this.peerTimeoutMs = this.int('CF_PEER_TIMEOUT_MS', 2000);
    this.breakerThreshold = this.int('CF_CIRCUIT_THRESHOLD', 3);
    this.breakerOpenMs = this.int('CF_CIRCUIT_OPEN_MS', 15000);

    /** Roles allowed through this portal at all; property scope is decided per member row. */
    this.opsRoles = ['landlord', 'manager', 'housekeeper', 'admin', 'agency'];
    /**
     * The same door asked of grants instead of of a role word (brief §3): an approved host runs their own
     * properties here, a property-team membership reads as `ops`, and `staff` is the administration §8 is moving
     * onto this host. `opsRoles` above stays as the fallback for an identity payload that has no list to give.
     * WHICH property is still decided per request by MembershipService — this only opens the building.
     */
    this.opsCapabilities = ['host', 'ops', 'staff', 'admin'];
    /**
     * The two tiers of the administration register §8 moved from staff's desk onto this host.
     *
     * `backOffice` is the read tier — the listing queue, the member directory, the provider board, the audit log —
     * and `admin` is the write tier, the accounts whose actions change what another member may do. Before the
     * account service published `admin` as its own token, the only way to ask the second question was to compare
     * `account.users.role` to the word `'admin'`, which is a mirror that can be stale (brief §11.4) and which
     * collapses the two tiers into "anybody from the back office". Env-overridable in the house style, because a
     * deployment that has not yet split the vocabulary can put the old door back with one variable.
     */
    this.backOfficeCapabilities = this.list('CF_OPS_BOARD_CAPABILITIES', ['staff', 'admin']);
    this.backOfficeRoles = this.list('CF_OPS_BOARD_ROLES', ['staff', 'admin']);
    this.adminCapabilities = this.list('CF_OPS_ADMIN_CAPABILITIES', ['admin']);
    this.adminRoles = this.list('CF_OPS_ADMIN_ROLES', ['admin']);
  }

  /**
   * pg's `ssl` option for a CF_DB_SSL mode string (`disable`, `require`, `no-verify`,
   * `verify-full`). Loopback stays plaintext by default; a network host gets TLS.
   */
  static dbSsl(mode, host) {
    const asked = String(mode || '').trim().toLowerCase();
    const loopback = ['127.0.0.1', 'localhost', '::1'].includes(String(host || '').trim());
    const value = asked || (loopback ? 'disable' : 'verify-full');
    if (['disable', 'false', 'no', 'off'].includes(value)) return false;
    if (['no-verify', 'insecure'].includes(value)) return { require: true, rejectUnauthorized: false };
    if (['require', 'verify-ca', 'verify-full', 'true'].includes(value)) {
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

  /** A comma-separated list setting, trimmed and de-emptied — the shape every gate vocabulary in this file uses. */
  list(key, fallback = []) {
    const raw = this.env[key];
    if (raw === undefined || String(raw).trim() === '') return [...fallback];
    return Array.from(new Set(String(raw).split(',').map((v) => v.trim().toLowerCase()).filter(Boolean)));
  }

  loginUrl(nextUrl) {
    return `${this.accountUrl}/login?next=${encodeURIComponent(nextUrl)}`;
  }

  summary() {
    return `:${this.port} db=${this.db.user}@${this.db.host}:${this.db.port}/${this.db.database} `
      + `cookie=${this.cookieName}@${this.cookieDomain} account=${this.accountApi}`;
  }
}

module.exports = { Config };
