'use strict';
const path = require('path');
const fs = require('fs');
const { IdentityClient } = require('./IdentityClient');

/**
 * Config — reads services/payments/.env (no dotenv dependency, same as every other
 * service) and overlays real process.env values (process wins over the file).
 * Every key is CF_* per docs/CONVENTIONS.md "Configuration".
 *
 * Two things make this service different from the other Node services and they both
 * live here, so the rest of the code can stay declarative:
 *
 *  1. It owns its own DATABASE (`acco_payments`, schema `payments`) — ARCHITECTURE §3.
 *     No other service connects to it and it connects to no one else's.
 *  2. It is the ONLY service that talks to a payment gateway. Which adapter that means
 *     (real Paystack vs the local StubGateway) is decided once, here, from the keys
 *     that are actually present — never from a code branch in a service/repository.
 */
class Config {
  constructor(opts = {}) {
    this.rootDir = opts.rootDir || path.resolve(__dirname, '..', '..');
    this.repoRoot = path.join(this.rootDir, '..', '..');
    this.fileValues = Config.parseEnvFile(path.join(this.rootDir, '.env'));
    this.env = { ...this.fileValues, ...process.env };

    this.serviceName = this.str('CF_SERVICE', 'payments');
    /* CF_PORT wins when an operator sets it. PORT is next because Azure App Service hands the
       container its only routable port there and it cannot be moved; the service number is the
       local stack default. Without the PORT step every service binds a port the platform does
       not route to, which shows up as a silent 502 rather than an error. */
    this.port = this.int('CF_PORT', Number.parseInt(process.env.PORT, 10) || 3500);
    this.viewsDir = path.join(this.rootDir, 'src', 'views');
    this.publicDir = path.join(this.rootDir, 'public');
    /* Repo checkout first (development), then a copy bundled inside the deployed artefact —
       a service deployed on its own has no repository above it, so CI puts shared/ui in the zip. */
    this.sharedUiDir = Config.existingDir([
      path.join(this.repoRoot, 'shared', 'ui'),
      path.join(this.rootDir, 'shared', 'ui'),
    ]);
    this.schemaFile = path.join(this.repoRoot, 'db', 'schema.sql');

    // Own database. The dev role is the local superuser because this is the first
    // service provisioned into its own database (scripts/init-db.js also grants the
    // least-privilege `acco_service` role so production can switch by env alone).
    this.db = {
      host: this.str('CF_DB_HOST', '127.0.0.1'),
      port: this.int('CF_DB_PORT', 5433),
      database: this.str('CF_DB_NAME', 'accofinder'),
      user: this.str('CF_DB_USER', 'postgres'),
      /* No compiled-in password. The pair that stood here was this machine's development superuser login,
         published in a public repository; on a deployed desk it is not the live value and never was —
         acco-pay-588 carries its own 32-character CF_DB_PASSWORD (measured through ARM by name and length,
         values not read). An unset setting now yields an empty password. CF_DB_USER keeps its default
         because a role name is not a credential, and because scripts/init-db.js provisions the
         least-privilege `acco_service` role for a deployment to select by setting alone. */
      password: this.str('CF_DB_PASSWORD', ''),
      max: this.int('CF_DB_POOL_MAX', 6),
      application_name: 'accofinder-payments',
      ssl: Config.dbSsl(this.str('CF_DB_SSL', ''), this.str('CF_DB_HOST', '127.0.0.1')),
    };
    this.dbSchema = 'payments';
    this.outboxTable = 'payments.events';

    // SSO cookie (set only by services/account; we read it, we never mint it)
    this.cookieDomain = this.str('CF_COOKIE_DOMAIN', '.accofinder.test');
    /**
     * One place to ask "is this a host that serves members?". Three decisions below depend on it —
     * the derived public scheme, the published internal secret and the gateway adapter — so they must
     * not disagree about what "production" means.
     *
     * A declared CF_ENV (or NODE_ENV, which the platform's own fixture rail already accepts) wins.
     * When neither is declared the cookie domain answers: a session scoped to anything that is not a
     * `.test` host is being carried by real browsers on the public internet. Without that second
     * signal, one forgotten App Setting would turn a deployed payment desk into the dev stub that
     * lets a payer mark a bill paid — the failure this whole block exists to prevent.
     */
    this.isProduction = (() => {
      const declared = this.str('CF_ENV', '').toLowerCase() || this.str('NODE_ENV', '').toLowerCase();
      if (declared) return declared === 'production';
      return !/\.test$/i.test(this.cookieDomain.replace(/^\.+/, ''));
    })();
    /**
     * The scheme a deployed browser link gets. TLS is terminated in front of every production app,
     * so a link built as `http://portal.<domain>` opens a redirect and carries no Secure session cookie.
     * An operator who names every sibling origin in the environment is unaffected — this only decides
     * what an unset key falls back to.
     */
    this.publicScheme = this.str('CF_PUBLIC_SCHEME', this.isProduction ? 'https' : 'http').toLowerCase();
    this.cookieName = this.str('CF_SESSION_COOKIE', 'cf_session');
    this.sessionCacheMs = this.int('CF_SESSION_CACHE_MS', 60000);

    // Identity over HTTP (CONTRACTS §1) — this service holds no identity SQL.
    this.accountUrl = this.str('CF_ACCOUNT', 'http://account.accofinder.test');
    this.accountInternalUrl = this.str('CF_ACCOUNT_INTERNAL', 'http://127.0.0.1:8000').replace(/\/+$/, '');
    // CONTRACTS §8: the internal door on the money rail. No committed default — a literal
    // printed in a public repository is not a secret, and this one guards charges. An unset
    // setting leaves the secret empty, which is the state InternalAuth refuses every caller on.
    this.internalSecret = this.str('CF_INTERNAL_SECRET', '');
    this.identityTimeoutMs = this.int('CF_IDENTITY_TIMEOUT_MS', 2000);
    this.identityBreakerThreshold = this.int('CF_IDENTITY_BREAKER_THRESHOLD', 3);
    this.identityBreakerMs = this.int('CF_IDENTITY_BREAKER_MS', 15000);

    // Notification engine: premium email/SMS usage rows → one `usage` charge (§8.5)
    this.notifyUrl = this.str('CF_NOTIFY', 'http://127.0.0.1:3400').replace(/\/+$/, '');
    this.httpTimeoutMs = this.int('CF_HTTP_TIMEOUT_MS', 2000);

    // ---- gateway selection -------------------------------------------------
    this.gatewayMode = this.str('CF_GATEWAY', 'auto').toLowerCase();
    this.paystackApi = this.str('CF_PAYSTACK_API', 'https://api.paystack.co').replace(/\/+$/, '');
    this.paystackSecretKey = this.str('CF_PAYSTACK_SECRET_KEY', '');
    this.paystackPublicKey = this.str('CF_PAYSTACK_PUBLIC_KEY', '');
    // Paystack signs webhooks with the *webhook* secret; fall back to the API key.
    this.paystackWebhookSecret = this.str('CF_PAYSTACK_WEBHOOK_SECRET', '') || this.paystackSecretKey;
    this.paystackBase = this.str('CF_PAYSTACK_BASE', 'http://pay.accofinder.test').replace(/\/+$/, '');
    this.currency = this.str('CF_CURRENCY', 'ZAR');
    this.gatewayTimeoutMs = this.int('CF_GATEWAY_TIMEOUT_MS', 6000);
    this.gatewayBreakerThreshold = this.int('CF_GATEWAY_BREAKER_THRESHOLD', 3);
    this.gatewayBreakerMs = this.int('CF_GATEWAY_BREAKER_MS', 20000);

    // ---- the debit-order rail (DebiCheck, via Stitch) ----------------------
    // A second provider, deliberately NOT a mode of CF_GATEWAY: checkout takes money a guest pushes
    // at the moment of paying; DebiCheck takes money a guest authorised their own bank to release on a
    // date. Different consent, different transport (a batch file over SFTP, not an API call), different
    // settlement rules — so it is switched on separately, and never by falling through a default.
    this.mandateMode = this.str('CF_DEBICHECK_PROVIDER', '').toLowerCase();
    this.stitchApi = this.str('CF_STITCH_API', 'https://api.stitch.co.za').replace(/\/+$/, '');
    this.stitchSecretKey = this.str('CF_STITCH_SECRET_KEY', '');
    this.stitchProductId = this.str('CF_STITCH_PRODUCT_ID', '');
    // Stitch signs its events with the webhook key (svix); fall back to the secret key, as Paystack does.
    this.stitchWebhookSecret = this.str('CF_STITCH_WEBHOOK_SECRET', '') || this.stitchSecretKey;
    // Collections are a file the bank reads, not a request we make: Stitch hands over SFTP credentials
    // at onboarding and the file must arrive at least three business days before the action date.
    this.stitchSftpHost = this.str('CF_STITCH_SFTP_HOST', '');
    this.stitchSftpUser = this.str('CF_STITCH_SFTP_USER', '');
    this.stitchSftpDir = this.str('CF_STITCH_SFTP_DIR', '/upload');

    // ---- money rules -------------------------------------------------------
    // CONTRACTS §8.4: platform commission on provider payouts, default 10 %.
    this.platformFeePct = (() => {
      const n = Number.parseFloat(this.str('CF_PLATFORM_FEE_PCT', '10'));
      return Number.isFinite(n) && n >= 0 && n <= 100 ? n : 10;
    })();

    // Sibling portals: links only (we never read or write their data).
    this.webUrl = this.str('CF_WEB', Config.publicOrigin('', this.cookieDomain, this.publicScheme));
    this.portalUrl = this.str('CF_PORTAL', Config.publicOrigin('portal', this.cookieDomain, this.publicScheme));
    this.providerUrl = this.str('CF_PROVIDER', Config.publicOrigin('provider', this.cookieDomain, this.publicScheme));
    this.staffUrl = this.str('CF_STAFF', Config.publicOrigin('staff', this.cookieDomain, this.publicScheme));
    this.publicUrl = this.str('CF_PUBLIC_URL', Config.publicOrigin('pay', this.cookieDomain, this.publicScheme)).replace(/\/+$/, '');
    this.registerUrl = `${this.accountUrl}/register`;

    // Every role sees its own money here (CONTRACTS §4 "each role sees only its own
    // money"), so the gate is "signed in + not suspended"; refunds/plan config are
    // additionally limited to staff/admin (Phase 7.1) — and that gate asks the `staff`
    // capability (see `isStaffRole` below), not this list.
    this.staffRoles = ['staff', 'admin'];
  }

  // ------------------------------------------------------------------ helpers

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

  /** http://<sub>.accofinder.test — derived from the shared cookie domain. */
  static publicOrigin(sub, domain, scheme = 'http') {
    const bare = String(domain || '.accofinder.test').replace(/^\.+/, '');
    return `${scheme}://${sub ? `${sub}.` : ''}${bare}`;
  }

  str(key, fallback = '') {
    const v = this.env[key];
    return v === undefined || v === '' ? fallback : String(v);
  }

  int(key, fallback = 0) {
    const v = parseInt(this.str(key, String(fallback)), 10);
    return Number.isFinite(v) ? v : fallback;
  }

  /**
   * 'paystack' | 'stub' | 'unconfigured' — which adapter owns the money, decided from the keys that
   * exist and the kind of host we are on.
   *
   * `stub` is a development stand-in whose checkout page turns a click into a `charge.success` event,
   * so it is only ever an answer for a host that is not serving members: on a production app a missing
   * key means the gateway is *absent*, not simulated. This is the same rule `resolveMandateProvider()`
   * states below — an unset environment must mean the money rail is switched off — and the same rule
   * `services/web` applies to `CF_FIXTURES`. A deliberate `CF_GATEWAY=stub` on a production host is
   * therefore refused rather than obeyed; nothing about a payment rail should work by falling through.
   */
  resolveGateway() {
    if (this.gatewayMode === 'paystack') return 'paystack';
    if (this.gatewayMode === 'stub' && !this.isProduction) return 'stub';
    if (this.paystackSecretKey) return 'paystack';
    return this.isProduction ? 'unconfigured' : 'stub';
  }

  /** True when the stub is active: only then may /pay/checkout/:id drive an event. */
  stubGatewayActive() {
    return this.resolveGateway() === 'stub';
  }

  /**
   * 'stitch' | 'stub' | 'none' — who runs the debit-order rail, decided from the keys that exist.
   *
   * There is no `auto` here and no dev default, because the thing this rail does is take money out of
   * somebody's bank account on a date: an unset environment must mean it is switched off. `stub` is an
   * explicit local stand-in that proves the consent → schedule → batch → result flow with no network;
   * `stitch` additionally needs the product it was onboarded for, or the rail stays off and
   * `collect='mandate'` cannot be set on a lease.
   */
  resolveMandateProvider() {
    if (this.mandateMode === 'stub') return 'stub';
    if (this.mandateMode === 'stitch') return this.stitchSecretKey && this.stitchProductId ? 'stitch' : 'none';
    return 'none';
  }

  /** The one question RentService asks: may a lease be moved onto direct debit at all? */
  mandateRailActive() {
    return this.resolveMandateProvider() !== 'none';
  }

  /**
   * The staff tier: refunds and plan configuration (CONTRACTS §4, ARCHITECTURE role table).
   *
   * Asked of the capability list, not of `account.users.role` (#59). The word still names the grant — there is no
   * `can_staff` column, which is exactly why `core/IdentityClient.capabilities()` folds `staff`/`admin` out of it —
   * so the fold is the same answer with one author, and it is the answer that also opens the door for the back-office
   * account whose row reads `manager` because §3 lets a person hold several desks at once. `staffRoles` below stays
   * the vocabulary this platform has used for its own people; it is no longer the test.
   */
  isStaffRole(user) {
    return IdentityClient.holds(user, 'staff', 'admin');
  }

  loginUrl(nextUrl) {
    return `${this.accountUrl}/login?next=${encodeURIComponent(nextUrl)}`;
  }

  summary() {
    return `:${this.port} db=${this.db.user}@${this.db.host}:${this.db.port}/${this.db.database}(${this.dbSchema}) `
      + `gateway=${this.resolveGateway()} debit=${this.resolveMandateProvider()} fee=${this.platformFeePct}% identity=${this.accountInternalUrl} `
      + `cookie=${this.cookieName}@${this.cookieDomain}`;
  }
}

module.exports = { Config };
