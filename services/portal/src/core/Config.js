'use strict';
const fs = require('fs');
const path = require('path');

/**
 * Typed configuration for the portal service.
 * Reads services/portal/.env once (real process env wins), exposes absolute paths.
 */
class Config {
  static #instance = null;

  /** @param {string} serviceRoot absolute path of services/portal */
  static load(serviceRoot) {
    if (!Config.#instance) Config.#instance = new Config(serviceRoot);
    return Config.#instance;
  }

  static get current() {
    if (!Config.#instance) throw new Error('Config.load() must run before Config.current');
    return Config.#instance;
  }

  /** Minimal .env parser (no dotenv dependency): KEY=value, # comments, optional quotes. */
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
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8'); } catch { return out; }
    for (const lineRaw of raw.split(/\r?\n/)) {
      const line = lineRaw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      out[key] = value;
    }
    return out;
  }

  constructor(serviceRoot) {
    const envFile = Config.parseEnvFile(path.join(serviceRoot, '.env'));
    const pick = (key, fallback) => {
      const v = process.env[key] ?? envFile[key] ?? fallback;
      return v === '' || v === undefined ? fallback : String(v);
    };
    const bool = (key, fallback) => String(pick(key, fallback)).toLowerCase() === 'true';

    this.serviceRoot = path.resolve(serviceRoot);
    this.repoRoot = path.resolve(this.serviceRoot, '..', '..');

    this.service = pick('CF_SERVICE', 'portal');
    /*
     * Which side of the line this process is on. A declared CF_ENV (or NODE_ENV) wins;
     * with none declared the shared cookie domain is the honest reading, because the dev
     * stack is the only thing that runs on `*.accofinder.test`. The order matters:
     * `isProd` is what refuses the internal token this repository prints, so a fallback
     * that defaulted to `development` would leave that door open on any deployment that
     * forgot to set CF_ENV — and portal holds every host's property and application rows.
     */
    const declaredEnv = String(pick('CF_ENV', '') || process.env.NODE_ENV || '').toLowerCase();
    this.env = declaredEnv || 'development';
    this.isProd = declaredEnv
      ? declaredEnv === 'production'
      : !/\.test$/i.test(String(pick('CF_COOKIE_DOMAIN', '.accofinder.test')).replace(/^\.+/, ''));
    /* CF_PORT wins when an operator sets it. PORT is next because Azure App Service hands the
       container its only routable port there and it cannot be moved; the service number is the
       local stack default. Without the PORT step every service binds a port the platform does
       not route to, which shows up as a silent 502 rather than an error. */
    this.port = Number(pick('CF_PORT', Number.parseInt(process.env.PORT, 10) || 3100));

    this.db = {
      host: pick('CF_DB_HOST', '127.0.0.1'),
      port: Number(pick('CF_DB_PORT', 5433)),
      database: pick('CF_DB_NAME', 'accofinder'),
      user: pick('CF_DB_USER', 'acco_service'),
      /* No compiled-in password. The literal that stood here was this repository's development login —
         published in a public repo and shipped in six service trees until 2026-12-20, and never what the
         live desks used, because each carries its own 32-character CF_DB_PASSWORD (measured through ARM by
         name and length, values not read). Unset now yields an empty password. The old value is not quoted
         here: it is still the password in the local `.env` files, and the pre-push secret gate matches
         staged text against them by value. */
      password: pick('CF_DB_PASSWORD', ''),
      max: Number(pick('CF_DB_POOL_MAX', 6)),
      /* CF_DB_SSL takes disable / require / no-verify / verify-full, the same vocabulary
         tools/db-apply.js and the other services use. Unset means TLS on for any host that is not
         this machine: a deployed database is a network database. */
      ssl: Config.dbSsl(pick('CF_DB_SSL', ''), pick('CF_DB_HOST', '127.0.0.1')),
    };

    this.cookie = {
      name: pick('CF_COOKIE_NAME', 'cf_session'),
      domain: pick('CF_COOKIE_DOMAIN', '.accofinder.test'),
      flashName: 'cf_flash',
      secure: bool('CF_COOKIE_SECURE', false),
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
    };

    this.urls = {
      self: pick('CF_SELF_URL', `http://portal.${this.cookie.domain.replace(/^\./, '')}`),
      account: pick('CF_ACCOUNT_WEB_URL', 'http://account.accofinder.test'),
      /** Identity API base (CONTRACTS §1) — the only route to `account.*` for this service. */
      identityApi: pick('CF_ACCOUNT_API', 'http://127.0.0.1:8000').replace(/\/+$/, ''),
      chatApi: pick('CF_CHAT_URL', 'http://127.0.0.1:4000'),
      chatWeb: pick('CF_CHAT_WEB_URL', 'http://chat.accofinder.test'),
      /** Maintenance API (CONTRACTS §8.2) — the only route to `maintenance.*` for this service. */
      providerApi: pick('CF_PROVIDER_API', 'http://127.0.0.1:3300').replace(/\/+$/, ''),
      /** Provider site — the link in a "you have been assigned" notice. */
      providerWeb: pick('CF_PROVIDER_WEB_URL', 'http://provider.accofinder.test').replace(/\/+$/, ''),
      /** Accommodation operations desk — the owner's entry into the ops portal. */
      opsWeb: pick('CF_OPS_WEB_URL', 'http://ops.accofinder.test').replace(/\/+$/, ''),
      /**
       * The same desk on the loopback it answers on — the only route to `ops.*` for this service (CONTRACTS §8).
       *
       * `opsWeb` above is a browser link; a page cannot call it and this service must not either, because the lease
       * desk's writes go over the internal contract with `X-Internal-Token`, and a token sent to a public origin is
       * a token sent through whatever sits between. Ops listens on its own `CF_PORT` (3700 by default), so that is
       * the default here, and the two are set together in `.env` on every box that runs both.
       */
      opsApi: pick('CF_OPS_API', 'http://127.0.0.1:3700').replace(/\/+$/, ''),
      /** Notification engine (CONTRACTS §6) — the only route to a user's bell for this service. */
      notifyApi: pick('CF_NOTIFY', 'http://127.0.0.1:3400').replace(/\/+$/, ''),
      /** Same engine as a member sees it — where a bell row with no link of its own goes. */
      notifyWeb: pick('CF_NOTIFY_WEB_URL', 'http://notify.accofinder.test').replace(/\/+$/, ''),
      /** Seeker site: links in notifications sent to a tenant point here, not at the portal. */
      web: pick('CF_WEB', 'http://accofinder.test').replace(/\/+$/, ''),
      /**
       * The billing site as a browser sees it — the link on the host's rent page that takes them to
       * their own payouts and plan invoices, and the origin every payment link in the maintenance desk
       * is made against. `pricing.payApi` below is the loopback this service calls; a link in a page
       * cannot use it, so the pair is spelled the same way provider (`providerApi` / `providerWeb`) and
       * notify already spell it. Unset, it falls back to the dev origin payments itself uses.
       */
      payWeb: pick('CF_PAY_URL', 'http://pay.accofinder.test').replace(/\/+$/, ''),
    };

    /**
     * Where a member refused this portal is sent: the mart's host application page
     * (roles-applications-contracts-brief §2.5). It used to be `${urls.account}/register?role=landlord`, and that
     * link is what this task exists to kill — registration now makes a plain account and cannot grant a desk, so
     * the bounced visitor was being sent to a form that could not do the one thing they needed. No `next` is
     * carried: `/become-host` answers an unauthenticated visitor with a login link that already holds their own
     * URL, and an approved host is returned here by the desk page's own post-approval hop.
     */
    this.urls.hostApply = `${this.urls.web}/become-host`;

    /** Internal-token value for every account, web and chat call (CONTRACTS §1/§8). Nothing is
     *  committed as its default — a literal in a public repository is not a secret. An unset
     *  setting leaves it empty, which is the state InternalAuth's middleware and Portal's
     *  isOperator both refuse a caller on. */
    this.internalSecret = pick('CF_INTERNAL_SECRET', '');

    /** §9.1.2: an internal call may not take longer to fail than a page is worth waiting for. */
    this.httpTimeoutMs = Number(pick('CF_HTTP_TIMEOUT_MS', 2000));
    /** Consecutive transport failures that mark a peer down, and how long it then fails fast. */
    this.breakerThreshold = Number(pick('CF_BREAKER_THRESHOLD', 3));
    this.breakerOpenMs = Number(pick('CF_BREAKER_MS', 15000));

    /** §9: a navbar bell poll gets a longer budget than a trigger sent mid-request. */
    this.notifyBellTimeoutMs = Number(pick('CF_NOTIFY_BELL_TIMEOUT_MS', 4000));

    /**
     * How long a host application should take to decide, printed on the door this service refuses.
     *
     * The same `CF_ROLE_SLA_HOURS` is read by www (`web/src/core/Config.js`) and by the reviewers' queue
     * (`ops/src/core/Config.js`). One setting rather than three is the point: a page that promises "2-3 hours"
     * while the desk behind it computes "by tomorrow" is a member who stops believing the promise.
     */
    this.roleSlaHours = Math.max(1, Number(pick('CF_ROLE_SLA_HOURS', 3)) || 3);

    /**
     * The host's lease desk, which lives here as a proxy and in ops as the engine (docs/ops-lease-signing.md §6).
     *
     * Three settings, and each one is a different kind of no:
     *  - `enabled` unmounts the portal's `/leases` and `/api/leases` routes entirely. Ops has the same switch for
     *    its own half; a deployment that turns one off and not the other is a desk with links that 404, which is
     *    why the two are documented as a pair rather than as two coincidences.
     *  - `timeoutMs` is longer than `httpTimeoutMs`, because a desk read returns the document, its parties and its
     *    boxes in one answer and the page is waiting on it before it can paint. An upload does not use it: a
     *    forwarded PDF runs on the client's own 120-second streaming budget, same as a maintenance clip.
     *  - `pdfMaxBytes` is the ceiling on bytes this service will hold in memory to hand the host their own paper.
     *    Ops already refuses to store more than `CF_AGREEMENT_MAX_BYTES`; this is the same limit read from this
     *    side, set above it so a legitimate document never trips a second, unnamed restriction.
     */
    this.signing = {
      enabled: pick('CF_SIGNING_ENABLED', '1') !== '0',
      timeoutMs: Number(pick('CF_OPS_TIMEOUT_MS', 4000)),
      pdfMaxBytes: Number(pick('CF_OPS_PDF_MAX_BYTES', 25 * 1024 * 1024)),
    };

    this.paths = {
      views: path.join(this.serviceRoot, 'src', 'views'),
      public: path.join(this.serviceRoot, 'public'),
      /* CF_STORAGE_DIR moves the bytes, and on App Service that is the difference between
         keeping them and losing them: a zip deploy replaces everything under
         /home/site/wwwroot, so a store left inside the service directory is deleted by the next
         release. A relative value resolves below this service, an absolute one is used as given
         (`/home/data/portal-storage` is the persistent path in Azure). `path.resolve` is what
         makes one expression cover both. */
      storage: path.resolve(this.serviceRoot, pick('CF_STORAGE_DIR', 'storage')),
      /* Repo checkout first (development), then a copy bundled inside the deployed artefact —
         a service deployed on its own has no repository above it, so CI puts shared/ui in the zip. */
      sharedUi: [path.join(this.repoRoot, 'shared', 'ui'), path.join(this.serviceRoot, 'shared', 'ui')]
        .find((dir) => fs.existsSync(dir)) || path.join(this.repoRoot, 'shared', 'ui'),
    };

    /**
     * The second view root `core/App.js` installs, derived from `sharedUi` rather than searched for a second time,
     * so the repo checkout and the copy CI bundles in the artefact cannot be chosen twice and disagree.
     * `shared/ui/views` holds markup two services render — today the lease desk — and a service whose artefact has
     * no such directory is simply left with one root, which is the state this file described before signing.
     */
    this.paths.sharedViews = path.join(this.paths.sharedUi, 'views');

    this.uploads = {
      maxPerListing: Number(pick('CF_MAX_PHOTOS', 8)),
      maxBytes: Number(pick('CF_MAX_PHOTO_BYTES', 5 * 1024 * 1024)),
      field: 'photos',
      /** A key is a path below the store: photos/<uuid>.jpg on disk, the same name in a container. */
      dbPrefix: 'photos',
      /** The storage dir is served here, so a key reads back as /media/photos/<uuid>.jpg (§7). */
      publicPrefix: '/media',
      /** multer's landing zone, deliberately outside the published tree. */
      staging: path.resolve(this.serviceRoot, pick('CF_STAGING_DIR', 'tmp/uploads')),
    };

    /**
     * Where photo bytes live (CONTRACTS §7, DEPLOYMENT §1). `disk` is the dev and
     * single-VPS default; `blob` writes to Azure Blob over REST with a container SAS.
     * publicBase is the origin the rest of the platform puts in an img src, so it must be
     * reachable by a tenant's browser — not by this host.
     */
    const blobEndpoint = pick('CF_AZURE_BLOB_ENDPOINT', '').replace(/\/+$/, '');
    const blobContainer = pick('CF_AZURE_CONTAINER', '');
    const blobBase = blobEndpoint && blobContainer ? `${blobEndpoint}/${blobContainer}` : '';
    this.media = {
      backend: pick('CF_MEDIA_BACKEND', 'disk').toLowerCase(),
      endpoint: blobEndpoint,
      container: blobContainer,
      sas: pick('CF_AZURE_BLOB_SAS', ''),
      // Left unset, each backend already publishes at a well-known place.
      publicBase: pick('CF_MEDIA_PUBLIC_BASE', blobBase || `${this.urls.self}${this.uploads.publicPrefix}`),
      /** Not §9.1.2's 2 s: an upload waits on the landlord's browser, not a page render. */
      timeoutMs: Number(pick('CF_MEDIA_TIMEOUT_MS', 15000)),
    };
    this.media.publicBase = this.media.publicBase.replace(/\/+$/, '');

    this.auth = {
      cacheMs: Number(pick('CF_SESSION_CACHE_MS', 60000)),
      cacheMax: Number(pick('CF_SESSION_CACHE_MAX', 500)),
      /** §9.1.2: account is a request-path peer, so it inherits the peer cap unless tuned. */
      timeoutMs: Number(pick('CF_IDENTITY_TIMEOUT_MS', this.httpTimeoutMs)),
      role: 'landlord',
    };

    /**
     * L3's `Use this address` (2-screens/02 §L3): one forward lookup of the address a landlord just
     * typed, through whatever geocoder this deployment points at. No API key by design — what the
     * free lookup services ask for instead is an identifying User-Agent, and that is sent honestly.
     * An empty url means this build does not look addresses up: L3 says so in the pin field and the
     * Save still works, because the pin is optional (3-states/01 §Error — geocode).
     */
    this.geocode = {
      url: String(pick('CF_GEOCODE_URL', 'https://nominatim.openstreetmap.org/search')).trim().replace(/\/+$/, ''),
      userAgent: String(pick('CF_GEOCODE_USER_AGENT', 'AccoFinder-portal/1.0 (landlord address lookup)')).trim(),
      /** Not §9.1.2's 2 s: a landlord is waiting on a lookup of the address they are reading. */
      timeoutMs: Number(pick('CF_GEOCODE_TIMEOUT_MS', 4000)),
    };

    /**
     * The shared map service (CONTRACTS §7). When it is configured, L3's pin comes from there and
     * gets Mapbox-first failover, metering and caching for free; the direct `geocode` above stays
     * as the fallback for a build that runs without the service. Loopback, so it is allowed the
     * landlord's full waiting budget.
     */
    this.maps = {
      internalUrl: String(pick('CF_MAPS_INTERNAL_URL', 'http://127.0.0.1:3600')).trim().replace(/\/+$/, ''),
      timeoutMs: Number(pick('CF_MAPS_TIMEOUT_MS', 5000)),
    };

    /**
     * Only the *public* pin token is read here, and only so the landlord's own map can draw
     * itself. A `pk.` token is the scope Mapbox intends for a browser; anything else (an `sk.`
     * secret) is dropped, because a token in a page is a token anyone can copy and spend.
     */
    this.mapbox = {
      accessToken: String(pick('CF_MAPBOX_ACCESS_TOKEN', '')).trim(),
      style: String(pick('CF_MAPBOX_STYLE', 'mapbox://styles/mapbox/outdoors-v12')).trim(),
    };
    this.mapbox.forBrowser = this.mapbox.accessToken.startsWith('pk.');

    /**
     * 03-rules-and-permissions.md §edits: a rent rise larger than this on a `live` unit is no longer
     * the place a shortlisted seeker saw, so the edit goes back to `submitted`. The design names it
     * as a config value rather than a constant in a controller, because the platform's review
     * tolerance is a deployment decision — and a price **drop** never trips it, in either direction.
     */
    this.review = { priceRisePct: Number(pick('CF_PRICE_REVIEW_PCT', 20)) };

    /**
     * Hybrid pricing (docs/hybrid-pricing-brief.md) — §10's "rolled out behind a flag to a small
     * group of landlords first", so it is one boolean and one list of names rather than a
     * framework. Fail-closed on purpose: the flag on with an empty allowlist means **nobody**,
     * because a rollout switch that opens the whole platform the moment it is typed true is the
     * opposite of the sentence it came from. `web` reads the same two keys so a seeker cannot be
     * offered "Make an offer" on a landlord who has not opted in — the two services have to agree
     * or the button and the endpoint disagree.
     */
    this.pricing = {
      hybrid: bool('CF_HYBRID_PRICING', false),
      landlordIds: Config.landlordIds(pick('CF_HYBRID_LANDLORD_IDS', '')),
      /** What taking a place off the market costs, in rand, while the paperwork finishes (§2). */
      holdingFeeZar: Number(pick('CF_HOLDING_FEE_ZAR', 500)),
      /** §4's "a cap on offers a seeker can have open at once". */
      maxOpenOffers: Number(pick('CF_MAX_OPEN_OFFERS', 5)),
      /**
       * The money peer, which raises the holding fee. `CF_PAY_INTERNAL` is the same name notify and
       * the Azure settings plan already use for this host, so one service's address cannot be
       * spelled two ways across the platform. Loopback gets the landlord's whole budget.
       */
      payApi: pick('CF_PAY_INTERNAL', 'http://127.0.0.1:3500').replace(/\/+$/, ''),
      payTimeoutMs: Number(pick('CF_PAY_TIMEOUT_MS', 5000)),
    };
  }

  /**
   * An allowlist of landlord ids, parsed so that a typo cannot grant one: `12x` is what an operator
   * types when they meant `12` and a space, and reading it as 12 would open offers on a unit nobody
   * reviewed. A token counts only when it is all digits. `services/web/src/core/Config.js` applies
   * the identical rule to the identical key, because the rollout is one decision shared by two
   * services — the page that draws the button and the endpoint that takes the number.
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
   * Is hybrid pricing live for this landlord? One function so the answer cannot drift between the
   * page that renders a "Make an offer" button and the endpoint that accepts the offer.
   */
  hybridPricingFor(landlordId) {
    const id = Number.parseInt(landlordId, 10);
    return this.pricing.hybrid === true && this.pricing.landlordIds.has(id);
  }
}

module.exports = { Config };
