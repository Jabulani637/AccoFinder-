'use strict';
const path = require('path');
const fs = require('fs');

/**
 * Config — reads services/provider/.env (no dotenv dependency) and overlays real
 * process.env values (process wins over the file). Every key is CF_* per
 * docs/CONVENTIONS.md "Configuration".
 *
 * Unlike the other Node services this portal owns NO identity SQL: the identity
 * layer is HTTP-only (docs/CONTRACTS.md §1), so Config exposes both the public
 * account origin (used for login/register links) and the internal origin the
 * IdentityClient calls (127.0.0.1:8000 by default). The same doctrine applies to
 * listings: `acco_market` belongs to portal, so CF_MARKET (not a second DB
 * connection) is how a job learns its property — see MarketClient.
 */
class Config {
  constructor(opts = {}) {
    this.rootDir = opts.rootDir || path.resolve(__dirname, '..', '..');
    this.repoRoot = path.join(this.rootDir, '..', '..');
    this.fileValues = Config.parseEnvFile(path.join(this.rootDir, '.env'));
    this.env = { ...this.fileValues, ...process.env };

    this.serviceName = this.str('CF_SERVICE', 'provider');
    /* CF_PORT wins when an operator sets it. PORT is next because Azure App Service hands the
       container its only routable port there and it cannot be moved; the service number is the
       local stack default. Without the PORT step every service binds a port the platform does
       not route to, which shows up as a silent 502 rather than an error. */
    this.port = this.int('CF_PORT', Number.parseInt(process.env.PORT, 10) || 3300);
    this.viewsDir = path.join(this.rootDir, 'src', 'views');
    this.publicDir = path.join(this.rootDir, 'public');
    /* Job-photo bytes (design R7/R8). `media` is the ONLY directory this portal serves
     * statically, so a later document store must not live inside it — the portal's habit of
     * mounting its whole storage dir is right for listing photos and wrong for an ID book.
     *
     * CF_STORAGE_DIR / CF_STAGING_DIR point them somewhere else, which on App Service is not a
     * tidiness question: a zip deploy replaces everything under /home/site/wwwroot, so job photos
     * left inside the service directory are deleted by the next release. The value may be
     * relative (below this service, the development default) or absolute
     * (`/home/data/provider-media`, the persistent path). Nothing else has to change: the static
     * mount and multer both read these two fields.
     */
    this.storageDir = path.resolve(this.rootDir, this.str('CF_STORAGE_DIR', path.join('storage', 'media')));
    this.stagingDir = path.resolve(this.rootDir, this.str('CF_STAGING_DIR', path.join('tmp', 'uploads')));
    /* Repo checkout first (development), then a copy bundled inside the deployed artefact —
       a service deployed on its own has no repository above it, so CI puts shared/ui in the zip. */
    this.sharedUiDir = Config.existingDir([
      path.join(this.repoRoot, 'shared', 'ui'),
      path.join(this.rootDir, 'shared', 'ui'),
    ]);

    // PostgreSQL — connects as acco_service: full DML on `maintenance` (our schema:
    // provider_profile, service_request, request_status_history, service_category) and
    // INSERT/tail on the `platform.events` outbox. `account`, `listings` and
    // `applications` are NOT reachable from here by design — identity comes from
    // IdentityClient and listing context from MarketClient, both over HTTP (§1, §8.1).
    this.db = {
      host: this.str('CF_DB_HOST', '127.0.0.1'),
      port: this.int('CF_DB_PORT', 5433),
      database: this.str('CF_DB_NAME', 'accofinder'),
      user: this.str('CF_DB_USER', 'acco_service'),
      // No compiled-in password. The literal that stood here was this repository's development login: in a
      // public repo it documents what to try against the `acco_service` role, it shipped in six service
      // deploy trees, and it was never the live value — every DB-connected desk carries its own
      // 32-character CF_DB_PASSWORD (measured through ARM by name and length, values not read). Unset now
      // yields an empty password. The old value stays out of this comment on purpose: it is still the
      // password in the local `.env` files, which the pre-push secret gate matches staged text against.
      password: this.str('CF_DB_PASSWORD', ''),
      max: this.int('CF_DB_POOL_MAX', 8),
      application_name: 'accofinder-provider',
      ssl: Config.dbSsl(this.str('CF_DB_SSL', ''), this.str('CF_DB_HOST', '127.0.0.1')),
    };

    // SSO cookie (set only by services/account; we read it, we never mint it)
    this.cookieDomain = this.str('CF_COOKIE_DOMAIN', '.accofinder.test');
    /**
     * Whether this process may assume production rules. A declared CF_ENV (or NODE_ENV) wins;
     * with none declared, a cookie domain outside the dev stack's `*.test` suffix can only mean
     * a real deployment. This is what the two gates below read, so the fallback was the whole
     * problem: defaulting to `development` meant a forgotten CF_ENV left the internal token
     * printed in this repository answering calls against every provider's jobs and contracts.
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

    // Identity over HTTP (CONTRACTS §1) — the only way this service learns who you are
    this.accountUrl = this.str('CF_ACCOUNT', 'http://account.accofinder.test');
    this.accountInternalUrl = this.str('CF_ACCOUNT_INTERNAL', 'http://127.0.0.1:8000').replace(/\/+$/, '');
    // CONTRACTS §8. No committed default: the literal that used to stand here is published in a
    // public repository, so it cannot authenticate anything. An unset setting yields an empty
    // secret, and SessionController.isOperator and InternalAuth both refuse a caller on empty.
    this.internalSecret = this.str('CF_INTERNAL_SECRET', '');
    /** §9.1.2: an internal call may not take longer to fail than a page is worth waiting for. */
    this.identityTimeoutMs = this.int('CF_IDENTITY_TIMEOUT_MS', 2000);
    // ARCHITECTURE §9.3: while the account service is down, an already-resolved session
    // keeps working for this long past its cache TTL (stale-while-error). New sign-ins
    // still get the friendly 503 page.
    this.identityStaleGraceMs = this.int('CF_IDENTITY_STALE_MS', 60000);
    /**
     * §9.1.2 breaker defaults for the peers with no breaker key of their own (account,
     * notify); listings already carries the tuned CF_MARKET_BREAKER_* pair below.
     */
    this.breakerThreshold = this.int('CF_BREAKER_THRESHOLD', 3);
    this.breakerMs = this.int('CF_BREAKER_MS', 15000);

    // Listings (CONTRACTS §8.1): portal owns `acco_market`, so a job's property and the
    // §5 tenancy proof are read over HTTP by MarketClient — this service runs no SQL
    // against listings.* or applications.*.
    this.marketInternalUrl = this.str('CF_MARKET', 'http://127.0.0.1:3100').replace(/\/+$/, '');
    // v1 fallback while portal has no §8.1 listing API: web's public read path (§4).
    this.webInternalUrl = this.str('CF_WEB_INTERNAL', 'http://127.0.0.1:3020').replace(/\/+$/, '');
    this.marketTimeoutMs = this.int('CF_MARKET_TIMEOUT_MS', 1500);
    this.marketCacheMs = this.int('CF_MARKET_CACHE_MS', 60000);
    this.marketBreakerThreshold = this.int('CF_MARKET_BREAKER_COUNT', 3);
    this.marketBreakerMs = this.int('CF_MARKET_BREAKER_MS', 20000);

    // Chat + sibling portals (links only — no server-side writes happen here)
    this.chatApiUrl = this.str('CF_CHAT', 'http://127.0.0.1:4000').replace(/\/+$/, '');
    this.chatUrl = this.publicLink('CF_CHAT_PUBLIC', 'chat');
    this.webUrl = this.str('CF_WEB', Config.publicOrigin('', this.cookieDomain, this.publicScheme));
    this.portalUrl = this.str('CF_PORTAL', Config.publicOrigin('portal', this.cookieDomain, this.publicScheme));
    /** This portal as a member sees it — where a bell row with a relative link lands. */
    this.selfUrl = this.str('CF_PROVIDER_PUBLIC', Config.publicOrigin('provider', this.cookieDomain, this.publicScheme));

    /**
     * Completion evidence on a job (design R7): caps read from here, never from a template,
     * so the desk and the app refuse at the same number. `dbPrefix` is the first path segment
     * of a storage key — the same string in `request_photo.path`, on disk, and in a blob name.
     */
    this.uploads = {
      maxPerJob: this.int('CF_MAX_JOB_PHOTOS', 6),
      maxBytes: this.int('CF_MAX_PHOTO_BYTES', 5 * 1024 * 1024),
      field: 'photos',
      dbPrefix: 'job-photos',
      /**
       * The issue thread (db/migrations/2026-12-18-issue-thread.sql): a tenant reports a fault with a photo of
       * it, and a phone also produces clips. Three separate numbers rather than one bigger one, because a
       * 25 MB allowance for a clip must not silently become a 25 MB allowance for a still — and the sentence a
       * page prints about the cap is read from here, so the cap that is quoted is the cap that is applied.
       */
      maxVideoBytes: this.int('CF_MAX_VIDEO_BYTES', 25 * 1024 * 1024),
      maxPerPostVideos: this.int('CF_MAX_POST_VIDEOS', 2),
      mediaField: this.str('CF_MEDIA_FIELD', 'media'),
      /** Where a thread's bytes live, so one kind's retention can be written without touching the other. */
      issuePrefix: this.str('CF_ISSUE_MEDIA_PREFIX', 'issue-media'),
      /** The mount point the bytes read back from: /media/job-photos/&lt;uuid&gt;.jpg. */
      publicPrefix: '/media',
      stagingDir: this.stagingDir,
      storeRoot: this.storageDir,
    };
    /** Every file one thread post may carry, whichever class each turns out to be. */
    this.uploads.maxPerPost = this.uploads.maxPerJob + this.uploads.maxPerPostVideos;
    /**
     * …and the ceiling for the whole job. A per-post allowance is what a person can select on their phone;
     * without a per-job number as well, a six-week dispute would fill the disk one legitimate post at a time.
     */
    this.uploads.maxPerRequest = this.int('CF_MAX_REQUEST_MEDIA', 24);
    /** Absolute origin for an <img src> — selfUrl plus the mount, per §8.1's "absolute so peers can render it". */
    this.uploads.publicBase = `${this.selfUrl.replace(/\/+$/, '')}${this.uploads.publicPrefix}`;

    /**
     * Where photo bytes live. Unlike portal, this portal is disk-only for now: it publishes its
     * own photos at `${selfUrl}/media/job-photos`, so no storage origin is needed. A deployment that
     * asks for blob gets a boot error naming the key, rather than bytes landing on a disk that
     * an Azure instance will not keep.
     */
    this.mediaBackend = this.str('CF_MEDIA_BACKEND', 'disk').toLowerCase();
    if (this.mediaBackend !== 'disk') {
      throw new Error(`CF_MEDIA_BACKEND "${this.mediaBackend}" is not supported by services/provider — this portal stores job photos on disk and serves them itself`);
    }

    // Notification engine (CONTRACTS §6): the only way this service can tell a user
    // anything — it holds no notification table of its own.
    this.notifyUrl = this.str('CF_NOTIFY', 'http://127.0.0.1:3400').replace(/\/+$/, '');
    /** The same engine as a member sees it — where a bell row with no link of its own goes. */
    this.notifyWebUrl = this.str('CF_NOTIFY_PUBLIC', Config.publicOrigin('notify', this.cookieDomain, this.publicScheme));
    this.notifyTimeoutMs = this.int('CF_NOTIFY_TIMEOUT_MS', 2000);
    /** §9: a navbar bell poll gets a longer budget than a trigger sent mid-request. */
    this.notifyBellTimeoutMs = this.int('CF_NOTIFY_BELL_TIMEOUT_MS', 4000);

    /**
     * The money service (CONTRACTS §8.4). This portal reads it and never writes to it: a job's invoice
     * is raised by the landlord's portal and the payout is created by payments' own webhook, so what
     * provider needs is the two answers a provider asks for — what the job was billed at, and where my
     * transfer has got to. `CF_PAY_INTERNAL` / `CF_PAY_URL` are the same two names portal and the
     * Azure settings plan already use for that host and its browser origin, so one peer's address is
     * not spelled two ways across the platform.
     */
    this.payApiUrl = this.str('CF_PAY_INTERNAL', 'http://127.0.0.1:3500').replace(/\/+$/, '');
    this.payWebUrl = this.str('CF_PAY_URL', Config.publicOrigin('pay', this.cookieDomain, this.publicScheme));
    this.payTimeoutMs = this.int('CF_PAY_TIMEOUT_MS', 2000);

    // Access rule for this portal (docs/CONTRACTS.md §2)
    this.role = 'provider';
    /**
     * Where a member bounced from this portal is sent: the mart's service-provider application page
     * (roles-applications-contracts-brief §2.5). It was `${accountUrl}/register?role=provider` — a link to a form
     * that no longer offers a role at all, so it dropped the visitor into a plain account and left the door shut.
     * No `next` is carried: the desk page sends an anonymous visitor to sign-in with their own URL already in
     * `next`, and §10's profile sync returns an approved provider here.
     */
    this.deskApplyUrl = `${String(this.webUrl).replace(/\/+$/, '')}/become-provider`;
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

  /** http://<sub>.accofinder.test — derived from the shared cookie domain. */
  static publicOrigin(sub, domain, scheme = 'http') {
    const bare = String(domain || '.accofinder.test').replace(/^\.+/, '');
    return `${scheme}://${sub ? `${sub}.` : ''}${bare}`;
  }

  /**
   * A browser-facing sibling origin, or null when this launch cannot name one.
   *
   * The test is functional, not cosmetic: a link is only useful if the shared session cookie
   * travels on it, and that cookie belongs to `cookieDomain`. Under the LAN preview the domain is an
   * IP address, so an env file's `http://chat.accofinder.test` would open a host carrying no
   * session at all — the desk prints no control rather than a dead one (design R12, R13).
   */
  publicLink(key, sub) {
    const value = String(this.str(key, '') || Config.publicOrigin(sub, this.cookieDomain, this.publicScheme)).replace(/\/+$/, '');
    const host = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split('/')[0].split(':')[0].toLowerCase();
    const bare = String(this.cookieDomain || '').replace(/^\.+/, '').toLowerCase();
    if (!bare || !host) return value;
    return host === bare || host.endsWith('.' + bare) ? value : null;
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
      + `cookie=${this.cookieName}@${this.cookieDomain} identity=${this.accountInternalUrl} `
      + `listings=${this.marketInternalUrl}`;
  }
}

module.exports = { Config };
