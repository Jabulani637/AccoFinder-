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
    /**
     * The staff register's per-desk gate (docs/ops-stage-3-staff-register.md §6), three-valued for one reason:
     * twenty-seven routes on this host answer a tier question today, and a two-valued switch would make landing
     * the code the same act as changing all twenty-seven answers.
     *
     * `off` is the shipped default, so applying the migration and deploying the build change nothing — the gate is
     * not consulted. `shadow` computes the seat answer on every gated request and *lets the request through*,
     * logging `staff_gate shadow refuse` with the method, path, user, desk and the token it lacked (the literal
     * lives in `core/SessionAuth.js`); that log is the artefact
     * to read before switching it on, because "who would I have locked out, and on which tab" is not a question
     * anybody can answer from a route table. `enforce` refuses.
     *
     * An unrecognised value falls back to `off` rather than to `enforce`, deliberately: a typo in an App Setting
     * must not be the reason the platform cannot reach its own back office.
     */
    this.staffGate = (() => {
      const asked = this.str('CF_STAFF_GATE', 'off').trim().toLowerCase();
      return ['off', 'shadow', 'enforce'].includes(asked) ? asked : 'off';
    })();
    /**
     * How long a platform invitation stays followable. Every other invite in this estate is permanent until it is
     * consumed — `ops.member.token` is nulled on accept and carries no deadline — and this one departs from that
     * on purpose: a stale landlord-manager invite opens a building team, a stale staff invite opens the back
     * office. Bounded at 365 because a desk decision measured in weeks should not be settable to "next year" from
     * a form.
     */
    this.staffInviteDays = Math.min(Math.max(this.int('CF_STAFF_INVITE_DAYS', 30), 1), 365);
    /**
     * How long a seat read may be held, and 0 means never. The brief's promise for this axis is that "withdrawing
     * a tab takes effect on the next click" (§3.1), which is exactly what the 60-second identity card above does
     * not offer, so caching the seat would trade away the one property the register exists to add. The ceiling is
     * a minute: past that the register is slower than the door it sits behind, which defeats the point.
     */
    this.staffSeatTtlMs = Math.min(Math.max(this.int('CF_STAFF_SEAT_TTL_MS', 0), 0), 60000);
    this.storageDir = this.str('CF_STORAGE_DIR', path.join(this.rootDir, 'storage'));
    this.documentMaxBytes = this.int('CF_DOCUMENT_MAX_BYTES', 10 * 1024 * 1024);

    /**
     * Lease signing (docs/ops-lease-signing.md).
     *
     * The bytes live beside the compliance vault but under their own folder, because a signed lease must
     * outlive the property it was written about and a sweep of a property's documents must not be able to
     * destroy evidence.
     *
     * `signingLinkDays` is how long an unsigned invitation stays followable, and it is deliberately the same
     * number the page prints: a link that quietly outlives its stated expiry is a link nobody can defend.
     * The code TTL and the attempt ceiling are the two halves of one question — how long may a person who
     * already has the link keep trying to use it — so they sit next to each other rather than in the service.
     */
    /**
     * The window a desk application is expected to be decided inside. The same `CF_ROLE_SLA_HOURS` web prints on
     * the member's own card and account puts in the acknowledgement mail: the queue badge below is the reviewer's
     * end of one promise, not a second target somebody invented here.
     */
    this.roleSlaHours = this.int('CF_ROLE_SLA_HOURS', 3);
    this.signingEnabled = this.bool('CF_SIGNING_ENABLED', true);
    this.signingDir = path.join(this.storageDir, 'agreements');
    this.signingMaxBytes = this.int('CF_AGREEMENT_MAX_BYTES', 15 * 1024 * 1024);
    this.signingMaxPages = Math.min(Math.max(this.int('CF_SIGNING_MAX_PAGES', 200), 1), 500);
    this.signingFontPath = this.str('CF_SIGNING_FONT', path.join(this.rootDir, 'assets', 'fonts', 'GreatVibes-Regular.ttf'));
    this.signingCodeTtlMs = Math.max(60000, this.int('CF_SIGNING_CODE_TTL_MS', 10 * 60 * 1000));
    this.signingCodeResendMs = Math.max(10000, this.int('CF_SIGNING_CODE_RESEND_MS', 45 * 1000));
    this.signingCodeMaxAttempts = Math.min(Math.max(this.int('CF_SIGNING_CODE_MAX_ATTEMPTS', 5), 3), 10);
    this.signingLinkDays = Math.min(Math.max(this.int('CF_SIGNING_LINK_DAYS', 21), 1), 180);
    this.signingRetentionYears = Math.min(Math.max(this.int('CF_SIGNING_RETENTION_YEARS', 5), 1), 40);
    this.signingSupportEmail = this.str('CF_SIGNING_SUPPORT_EMAIL', 'support@accofinder.com');
    /**
     * How often the desk looks for invitations that ran out. The sweep is what makes `signingLinkDays` true: an
     * expired link that nobody expired is still a URL that a signer can open, and the answer they get must be
     * "this closed on the 14th" rather than whatever the row happens to say.
     *
     * An hour is the longest gap that costs nothing to explain. Every read on the desk and the ceremony re-checks
     * `expires_at` against the clock anyway, so the timer is only ever making the stored row agree with what the
     * page already refused to honour — it is tidy-up, not the security boundary. `CF_SIGNING_SWEEP_MS=0` switches
     * it off and the invariant still holds; the rows just stay `sent` in the database while behaving as expired.
     */
    this.signingSweepMs = Math.max(this.int('CF_SIGNING_SWEEP_MS', 60 * 60 * 1000), 0);

    /**
     * The JSON body ceiling, and it is set by the signing desk rather than by anything else on this host.
     *
     * A drawn signature arrives as a PNG inside a data URL inside a JSON body. On the shapes that matter — a phone
     * held sideways, `devicePixelRatio` 2–3, a canvas around 700×260 — the PNG is 10–60 KB and its base64 form
     * 13–80 KB, so the platform's old 64 KB default threw away a real signature from a modern phone about as often
     * as it accepted one. 320 KB is the smallest round number that is not that bug, and it is still a twentieth of
     * what an upload route is asked to carry for a PDF.
     *
     * It is a ceiling, not an allowance: `AgreementService.#png` re-checks the decoded bytes and answers with a
     * sentence a signer can act on, and `App.errorHandler` turns a breach of this limit into a 413 rather than the
     * 500 body-parser's plain Error would otherwise produce.
     */
    this.jsonLimitBytes = Math.min(Math.max(this.int('CF_JSON_BODY_BYTES', 320 * 1024), 8 * 1024), 2 * 1024 * 1024);

    /**
     * Who a signer arrived from, resolved the same way `services/web` resolves it
     * (docs/CONVENTIONS.md "Network and client address", release report 2026-12-19 finding F11). The three
     * keys default to the correct production answer in `core/ClientAddress.js`, so none of them is an App
     * Setting today; they exist so a deployment that gains a real proxy can name it instead of coding it.
     * Ops only ever writes the class and the digest, never the address.
     */
    this.ipStrategy = this.str('CF_IP_STRATEGY', 'walk');
    this.trustedProxies = this.str('CF_TRUSTED_PROXIES', '');
    this.ipHeaders = this.str('CF_IP_HEADERS', 'x-forwarded-for, x-client-ip');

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

    /** Parsed where they are read so `core/ClientAddress.js` stays free of a Config dependency. */
    this.ipTrusted = this.str('CF_TRUSTED_PROXIES', '').split(/[,\s]+/).filter(Boolean);
    this.ipHeaderList = (() => {
      const names = this.str('CF_IP_HEADERS', 'x-forwarded-for, x-client-ip')
        .split(/[,\s]+/).map((v) => v.trim().toLowerCase()).filter(Boolean);
      return names.length ? names : ['x-forwarded-for', 'x-client-ip'];
    })();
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
