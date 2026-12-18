'use strict';
const path = require('path');
const fs = require('fs');

/**
 * Config — reads services/notify/.env (no dotenv dependency) and overlays real
 * process.env values (process wins over the file). Every key is CF_* per
 * docs/CONVENTIONS.md "Configuration".
 *
 * This engine owns its database (`acco_notify`, schema `notify`) per
 * docs/ARCHITECTURE.md §3, and it owns NOTHING else: identity comes over HTTP
 * (CONTRACTS §1), premium entitlement may be confirmed by the payments service
 * (CONTRACTS §8.6), and the notification transports have their own SMTP/SMS
 * credentials, deliberately separate from the account service's auth-flow Twilio
 * keys (CONTRACTS §2, Phase 5 brief §4/§11).
 */
class Config {
  constructor(opts = {}) {
    this.rootDir = opts.rootDir || path.resolve(__dirname, '..', '..');
    this.repoRoot = path.join(this.rootDir, '..', '..');
    this.fileValues = Config.parseEnvFile(path.join(this.rootDir, '.env'));
    this.env = { ...this.fileValues, ...process.env };

    this.serviceName = this.str('CF_SERVICE', 'notify');
    /* CF_PORT wins when an operator sets it. PORT is next because Azure App Service hands the
       container its only routable port there and it cannot be moved; the service number is the
       local stack default. Without the PORT step every service binds a port the platform does
       not route to, which shows up as a silent 502 rather than an error. */
    this.port = this.int('CF_PORT', Number.parseInt(process.env.PORT, 10) || 3400);
    this.viewsDir = path.join(this.rootDir, 'src', 'views');
    this.publicDir = path.join(this.rootDir, 'public');
    /* Two candidates, in this order: the repository checkout this runs in during
       development, and a copy bundled inside the deployed artefact. A service deployed on its
       own has no repository above it, so CI puts shared/ui in the zip and the second path is
       the one that resolves there. */
    this.sharedUiDir = Config.existingDir([
      path.join(this.repoRoot, 'shared', 'ui'),
      path.join(this.rootDir, 'shared', 'ui'),
    ]);

    // Console transports are the dev mail/SMS gateway, so the engine writes its
    // own log file (Phase 5 brief: "logs/notify.log"). Relative paths resolve
    // against THIS service, never the shell's cwd.
    /* The default is deliberately service-relative, not repo-relative: on App Service the
       artefact is unpacked at /home/site/wwwroot and the directory above it belongs to the
       platform's own log mount, so writing outside the service would land notify's delivery log
       in someone else's folder — and in a read-only container it fails at boot. Set CF_LOG_FILE
       to none/off to keep stdout only. */
    this.logFile = Config.resolveFile(this.str('CF_LOG_FILE', path.join('logs', 'notify.log')), this.rootDir);
    this.logLevel = this.str('CF_LOG_LEVEL', 'info');

    // PostgreSQL — OUR database only. Nothing in `account` is reachable from here.
    this.db = {
      host: this.str('CF_DB_HOST', '127.0.0.1'),
      port: this.int('CF_DB_PORT', 5433),
      /* The `notify` SCHEMA of the shared `accofinder` database — every query here spells the
         schema out, and the isolation between services is the grants, not a second database. The
         name `acco_notify` this default carried describes a database nothing ever created (see
         db/schema.sql and .env.sample), and on a deployed server an unset CF_DB_NAME falling back
         to it is a connection failure that reads like a wrong password. */
      database: this.str('CF_DB_NAME', 'accofinder'),
      user: this.str('CF_DB_USER', 'postgres'),
      password: this.str('CF_DB_PASSWORD', ''),
      max: this.int('CF_DB_POOL_MAX', 8),
      connectionTimeoutMillis: this.int('CF_DB_CONNECT_TIMEOUT_MS', 5000),
      application_name: 'accofinder-notify',
      ssl: Config.dbSsl(this.str('CF_DB_SSL', ''), this.str('CF_DB_HOST', '127.0.0.1')),
    };
    this.readinessTimeoutMs = this.int('CF_READY_TIMEOUT_MS', 1200);

    // SSO cookie (set only by services/account; we read it, we never mint it)
    this.cookieDomain = this.str('CF_COOKIE_DOMAIN', '.accofinder.test');
    /**
     * Whether this process may assume production rules. A declared CF_ENV (or NODE_ENV) wins;
     * with none declared, a cookie domain outside the dev stack's `*.test` suffix can only mean
     * a real deployment. notify is the desk that holds the mail and SMS credentials, so the
     * fallback decided more than a log line: defaulting to `development` meant a forgotten
     * CF_ENV left the internal token printed in this repository able to send messages.
     */
    this.isProduction = (() => {
      const declared = this.str('CF_ENV', '').toLowerCase() || this.str('NODE_ENV', '').toLowerCase();
      if (declared) return declared === 'production';
      return !/\.test$/i.test(this.cookieDomain.replace(/^\.+/, ''));
    })();
    /**
     * The scheme a derived browser link gets, and the reason it is not always http: a production
     * deployment terminates TLS (App Service redirects plain http to https), so a link built as
     * `http://portal.<domain>` opens a redirect and carries no Secure session cookie. An operator
     * who names every sibling origin in the environment is unaffected — this only decides what an
     * unset key falls back to.
     */
    this.publicScheme = this.str('CF_PUBLIC_SCHEME', this.isProduction ? 'https' : 'http').toLowerCase();
    this.cookieName = this.str('CF_SESSION_COOKIE', 'cf_session');
    this.sessionCacheMs = this.int('CF_SESSION_CACHE_MS', 60000);

    // Identity over HTTP (CONTRACTS §1). ARCHITECTURE §9.2: request-path calls
    // get a ≤2 s timeout plus a circuit breaker per downstream peer.
    this.accountUrl = this.str('CF_ACCOUNT', 'http://account.accofinder.test');
    this.accountInternalUrl = this.str('CF_ACCOUNT_INTERNAL', 'http://127.0.0.1:8000').replace(/\/+$/, '');
    this.internalSecret = this.str('CF_INTERNAL_SECRET', 'acco-dev-secret-2026');
    // A value published in this repository is not a secret. On a production host the
    // default means nobody set CF_INTERNAL_SECRET, so the internal API locks instead of
    // answering anyone who read the source (CONTRACTS §8).
    if (this.isProduction && this.internalSecret === 'acco-dev-secret-2026') {
      this.internalSecret = '';
    }
    this.identityTimeoutMs = this.int('CF_IDENTITY_TIMEOUT_MS', 2000);

    // Payments (CONTRACTS §8.6): the only service that can confirm a landlord_pro
    // subscription. Unbuilt in this dev checkout, so it is opt-in per flag.
    this.payUrl = this.str('CF_PAY_PUBLIC', Config.publicOrigin('pay', this.cookieDomain, this.publicScheme));
    this.payInternalUrl = this.str('CF_PAY_INTERNAL', 'http://127.0.0.1:3500').replace(/\/+$/, '');
    this.payTimeoutMs = this.int('CF_PAY_TIMEOUT_MS', 2000);
    this.subscriptionPath = this.str('CF_PAY_SUBSCRIPTION_PATH', '/internal/subscriptions/active');
    this.requireSubscription = this.bool('CF_REQUIRE_SUBSCRIPTION', false);

    // Phase 5 brief §4: email/SMS are premium. Dev may auto-grant the flags so the
    // loop stays testable before payments exists; production ships both at 0.
    this.autoGrantPremium = this.bool('CF_AUTO_GRANT_PREMIUM', false);

    // Entitlements are read on EVERY trigger, so they are cached in-process for a
    // short window and dropped immediately when the owner saves the toggle.
    this.entitlementCacheMs = this.int('CF_ENTITLEMENT_CACHE_MS', 30000);

    // A wedged SMTP/SMS gateway must never outlive the caller's request (§9.2).
    this.transportTimeoutMs = this.int('CF_TRANSPORT_TIMEOUT_MS', 6000);

    // Price snapshot written into usage_log.cost_minor (ZAR cents, Phase 5 §5/§6).
    this.costs = {
      email: this.int('CF_EMAIL_COST_MINOR', 10),
      sms: this.int('CF_SMS_COST_MINOR', 30),
    };

    // Monthly premium-send cap, checked BEFORE dispatch so an entitled owner is never
    // billed past their plan (Phase 5 §5 metering; models/Quota.js resolves the order:
    // these env values override the plan tier, 0 = fall through, nothing = unlimited).
    this.quota = {
      email: this.int('CF_EMAIL_MONTHLY_ALLOWANCE', 0),
      sms: this.int('CF_SMS_MONTHLY_ALLOWANCE', 0),
      period: ['month', 'day', 'year'].includes(this.str('CF_QUOTA_PERIOD', 'month').toLowerCase())
        ? this.str('CF_QUOTA_PERIOD', 'month').toLowerCase() : 'month',
    };

    // Notification transports — SEPARATE credentials from the account service's
    // auth-flow Twilio/SMTP (Phase 5 brief §4 "Email delivery … separate config").
    this.mail = {
      transport: this.str('CF_MAIL_TRANSPORT', 'console'), // console | smtp
      host: this.str('CF_SMTP_HOST', ''),
      port: this.int('CF_SMTP_PORT', 587),
      secure: this.bool('CF_SMTP_SECURE', false),          // true = implicit TLS (465)
      user: this.str('CF_SMTP_USER', ''),
      password: this.str('CF_SMTP_PASSWORD', ''),
      from: this.str('CF_SMTP_FROM', 'notifications@accofinder.test'),
      timeoutMs: this.int('CF_SMTP_TIMEOUT_MS', 5000),
    };
    this.sms = {
      transport: this.str('CF_SMS_TRANSPORT', 'console'),  // console | twilio
      accountSid: this.str('CF_TWILIO_ACCOUNT_SID', ''),
      authToken: this.str('CF_TWILIO_AUTH_TOKEN', ''),
      from: this.str('CF_TWILIO_FROM', ''),
      url: this.str('CF_TWILIO_URL', 'https://api.twilio.com'),
      timeoutMs: this.int('CF_SMS_TIMEOUT_MS', 5000),
    };

    // Resilience knobs (ARCHITECTURE §9.2)
    this.breaker = {
      threshold: this.int('CF_CIRCUIT_THRESHOLD', 3),
      openMs: this.int('CF_CIRCUIT_OPEN_MS', 15000),
    };

    // Sibling origins — links only, never SQL.
    this.publicUrl = this.str('CF_SELF_URL', Config.publicOrigin('notify', this.cookieDomain, this.publicScheme));
    this.webUrl = this.str('CF_WEB', Config.publicOrigin('', this.cookieDomain, this.publicScheme));
    this.portalUrl = this.str('CF_PORTAL', Config.publicOrigin('portal', this.cookieDomain, this.publicScheme));
    this.providerUrl = this.str('CF_PROVIDER', Config.publicOrigin('provider', this.cookieDomain, this.publicScheme));
    this.staffUrl = this.str('CF_STAFF', Config.publicOrigin('staff', this.cookieDomain, this.publicScheme));
    this.chatUrl = this.str('CF_CHAT_PUBLIC', Config.publicOrigin('chat', this.cookieDomain, this.publicScheme));

    // Access rule for the owner-facing entitlement toggle (CONTRACTS §4 services/notify)
    this.ownerRoles = ['landlord', 'admin'];
    /**
     * Where a member refused the owner-only toggle is sent: the mart's host application page
     * (roles-applications-contracts-brief §2.5). It used to be `${accountUrl}/register?role=landlord`, and
     * registration cannot grant a desk any more — being an accommodation provider is an application a reviewer
     * approves, which is what opens this toggle for an account.
     */
    this.deskApplyUrl = `${String(this.webUrl).replace(/\/+$/, '')}/become-host`;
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

  /** Absolute paths pass through; relative ones are anchored to the service dir. */
  static resolveFile(value, baseDir) {
    const raw = String(value || '').trim();
    if (!raw || ['none', 'off', 'false'].includes(raw.toLowerCase())) return null;
    return path.isAbsolute(raw) ? raw : path.resolve(baseDir, raw);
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

  bool(key, fallback = false) {
    const v = this.str(key, '').toLowerCase();
    if (v === '') return fallback;
    return ['1', 'true', 'yes', 'on'].includes(v);
  }

  /** Absolute login URL for a protected page with no session (CONTRACTS §1 SSO). */
  loginUrl(nextUrl) {
    return `${this.accountUrl}/login?next=${encodeURIComponent(nextUrl)}`;
  }

  summary() {
    return `:${this.port} db=${this.db.user}@${this.db.host}:${this.db.port}/${this.db.database} `
      + `schema=notify cookie=${this.cookieName}@${this.cookieDomain} `
      + `identity=${this.accountInternalUrl} mail=${this.mail.transport} sms=${this.sms.transport} `
      + `premium=${this.autoGrantPremium ? 'auto-grant' : (this.requireSubscription ? 'subscription' : 'entitlement-table')} `
      + `quota=${this.quota.email || 'uncapped'}/${this.quota.sms || 'uncapped'} per ${this.quota.period}`;
  }
}

module.exports = { Config };
