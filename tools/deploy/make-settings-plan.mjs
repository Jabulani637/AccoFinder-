#!/usr/bin/env node
'use strict';

/**
 * The app-settings map for the Azure deployment, and the tool that turns it into something runnable.
 *
 * Three problems this solves, all of them the kind that waste a deploy:
 *
 * 1. **Key-name drift.** Every value here is checked against the service's own source before it is
 *    emitted (--check). A setting the code never reads is not harmless: it looks configured, it is
 *    silently ignored, and the symptom shows up three stages later as a feature that does nothing.
 *    `docs/deploy-azure.md` §6.2 has two examples of this trap in one line — the portal calls the map
 *    service `CF_MAPS_INTERNAL_URL` while web calls it `CF_MAPS_INTERNAL`.
 * 2. **Secrets in a command line.** Nothing here contains a credential. Each secret is written as
 *    `$VAR`, and the emitted bash script sources `~/Desktop/accofinder-azure/secrets.txt` at run
 *    time. The values therefore exist in exactly one file, and never in this repository, in a shell
 *    history, in a CI log, or in a chat transcript.
 * 3. **Order and idempotence.** `az webapp config appsettings set` replaces the keys it is given and
 *    leaves everything else alone, so running the emitted script twice is safe. That matters because
 *    the honest way to deploy is: create the apps, set what is known, add the third-party keys when
 *    they arrive, run it again.
 *
 * The no-domain state is encoded here on purpose (docs §5.0): the browser-facing URLs point at
 * `acco-<name>.azurewebsites.net`, and `CF_COOKIE_DOMAIN` is deliberately absent from every app,
 * because `.azurewebsites.net` is a public suffix and a cookie set for it is refused by browsers.
 * When the real domain arrives, `--domain accofinder.co.za` regenerates the whole map.
 *
 * `--check` is a two-way audit, not a spell-checker, and it is fatal: exit 1 means do not apply.
 * It reports three classes of disagreement between this map and the code:
 *
 * 1. DEAD — a key in the map that no non-comment line of that service's source mentions. Azure
 *    would hold a setting the code never reads; it looks configured and does nothing. The old
 *    scanner could not see this class at all: `String.includes` counted a key mentioned only in
 *    a docblock as "read", which is exactly how a retired key survives every review.
 * 2. REQUIRED — the code reads a key with no fallback and the map is silent about it. The
 *    service starts half-configured or refuses outright, depending on how the read is written.
 * 3. DEV-HOST — the code reads a key whose fallback is `127.0.0.1`, `localhost` or a `*.test`
 *    origin — inline argument or `Config.DEFAULTS` table alike. On Azure an unset key of this
 *    class does not crash; it points at a machine that does not exist. This is the class that
 *    hid `CF_OPS` (staff), `CF_OPS_WEB_URL` (portal) and `CF_PROVIDER_INTERNAL` (ops) from the
 *    old check, and it is why the check now reads both directions.
 *
 * A finding that is known and accepted is not silently dropped: it is listed in WAIVED below
 * with its reason spelled out, the same rule the secrets scanner follows — an allow-list entry a
 * reviewer cannot read is noise. `--write` refuses to emit a script while the audit finds
 * anything, unless `--force` says the operator has read the findings and wants the script
 * regardless.
 *
 * Two hosts for two kinds of peer, per docs §11I. origin() names the browser-facing origin a
 * member's address bar should show (the domain when --domain is given); internal() names the
 * Azure host of a machine peer — an HTTP client baseUrl, never a link. Since 2026-12-14 the
 * estate runs every *_INTERNAL/*_API key on https://acco-<name>-588.azurewebsites.net, so an
 * inter-service call does not depend on DNS delegation, a certificate renewal, or the apex
 * redirect being healthy. Regenerating with --domain therefore moves the browser-facing keys
 * and deliberately leaves the machine peers on their internal hosts.
 *
 *   node tools/deploy/make-settings-plan.mjs --check
 *   node tools/deploy/make-settings-plan.mjs --write --db-host acco-postgres.postgres.database.azure.com
 *   node tools/deploy/make-settings-plan.mjs --check --domain example.co.za
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const DESKTOP_FILE = path.join(
  process.env.USERPROFILE || process.env.HOME || '.',
  'Desktop',
  'accofinder-azure',
  'apply-settings.sh'
);

/** The App Service names, exactly as `.github/workflows/*.yml` targets them. */
const APP_SUFFIX = process.env.CF_APP_SUFFIX || '';
const APPS = {
  web: 'acco-web' + APP_SUFFIX,
  account: 'acco-account' + APP_SUFFIX,
  portal: 'acco-portal' + APP_SUFFIX,
  staff: 'acco-staff' + APP_SUFFIX,
  provider: 'acco-provider' + APP_SUFFIX,
  notify: 'acco-notify' + APP_SUFFIX,
  payments: 'acco-pay' + APP_SUFFIX,
  chat: 'acco-chat' + APP_SUFFIX,
  maps: 'acco-maps' + APP_SUFFIX,
  ops: 'acco-ops' + APP_SUFFIX,
};

/** Directory each app's code lives in, used by --check to look for the key names. */
const SRC = {
  web: 'services/web/src',
  account: 'services/account/src',
  portal: 'services/portal/src',
  staff: 'services/staff/src',
  provider: 'services/provider/src',
  notify: 'services/notify/src',
  payments: 'services/payments/src',
  chat: 'services/chat/app',
  maps: 'services/maps/src',
  ops: 'services/ops/src',
};

const BLOB_HOST = process.env.CF_BLOB_HOST || 'accofinderstore.blob.core.windows.net';
const MAPS_HOST_ONLY = 'acco-maps' + APP_SUFFIX + '.azurewebsites.net';

/**
 * F11 needs no App Setting, and writing one was measured to be the wrong lever (2026-12-20).
 *
 * The plan used to carry `CF_IP_STRATEGY=walk` and `CF_TRUSTED_PROXIES=<AppService.SouthAfricaNorth>`
 * for web and account. Both keys still exist and both still do what their names say — they are simply
 * not what closes this finding on Azure App Service Linux, and leaving them here proposed a write that
 * changed nothing while reading as though it had. Measured against the live account desk, eight fresh
 * connections:
 *
 *   REMOTE_ADDR        169.254.x.x   link-local, so believed *by class* — the trust list is never consulted
 *   X-Forwarded-For    20.87.80.141:49163   the ARR front end's socket **with its port**, and the port moves
 *   client-ip          the same address:port
 *   X-Client-IP        203.0.113.9   the caller, steady, appended right by the platform
 *
 * A port-bearing value is not an address, so no CIDR can ever match the hop the list was written to
 * believe; that is why F11 survived the walk shipping. What was missing was not *which hop* but *which
 * header*, and that is `CF_IP_HEADERS` — default `x-forwarded-for, x-client-ip`, correct for this
 * platform, so the code default is the policy and `--check` has nothing to prove on the panel. The
 * measurement, the forgery tests that fixed the rejection rule, and the region's service-tag list (for
 * a front end that one day presents a clean address) are in `docs/deploy-azure.md` §11X.
 */

/**
 * A deployed origin. With a domain these are the pretty host names the product was designed around;
 * without one they are Azure's free host names, which work for everything except a shared cookie.
 */
function origin(sub, domain) {
  if (domain) return `https://${sub ? `${sub}.` : ''}${domain}`;
  const app = { '': 'web', account: 'account', portal: 'portal', staff: 'staff', provider: 'provider', notify: 'notify', pay: 'payments', chat: 'chat', ops: 'ops' }[sub || ''];
  return `https://${APPS[app]}.azurewebsites.net`;
}

/**
 * A machine peer's Azure host, independent of any custom domain (docs §11I). Machine calls keep
 * working while DNS or a certificate is unhealthy — the whole point of the internal split. Not
 * for browser links: a member sent to this host arrives without their session cookie, because
 * .azurewebsites.net is a public suffix and the shared cookie is set for the domain.
 */
function internal(svc) {
  return `https://${APPS[svc]}.azurewebsites.net`;
}

/** Keys every service needs, differing only in which database role it logs in with. */
function common(key, env, domain) {
  const isOwner = key === 'account';
  const pwVar = isOwner ? '$CF_DB_OWNER_PASSWORD' : '$CF_DB_SERVICE_PASSWORD';
  const userVar = isOwner ? '$CF_DB_OWNER_USER' : '$CF_DB_SERVICE_USER';
  // PHP and Node spell the same two things differently, and both are right in their own service.
  const passKey = isOwner ? 'CF_DB_PASS' : 'CF_DB_PASSWORD';
  return {
    CF_DB_HOST: '$AZURE_PG_FQDN',
    CF_DB_PORT: '5432',
    CF_DB_NAME: 'accofinder',
    CF_DB_USER: userVar,
    [passKey]: pwVar,
    CF_INTERNAL_SECRET: '$CF_INTERNAL_SECRET',
    CF_ENV: 'production',
    CF_LOG_LEVEL: key === 'chat' ? 'INFO' : 'info',
    ...(env.CF_COOKIE_SECURE === undefined && key !== 'maps' ? { CF_COOKIE_SECURE: 'true' } : {}),
    // The shared cf_session cookie has no correct value until a real domain exists (docs §5.0): with
    // one, every service that reads the key must agree on `.domain`, or sign-in stops carrying from
    // `account.` to `portal.` and back. Only services that actually read the key receive it — notify
    // and maps never touch a cookie, so they are dropped below rather than given a setting they ignore.
    ...(domain ? { CF_COOKIE_DOMAIN: `.${domain}` } : {}),
  };
}

/**
 * The per-service tables from docs §6.2, as data. Values that are `$`-prefixed come from the secrets
 * file; `null` means "omit this key entirely" and is used where setting it would be worse than
 * leaving it at the code's default (CF_DB_SSL, CF_FIXTURES, CF_MEDIA_BACKEND on provider).
 */
const MAP = {
  web: (domain) => ({
    CF_HOST: '0.0.0.0',
    CF_PUBLIC_URL: origin('', domain),
    CF_ACCOUNT: origin('account', domain),
    CF_ACCOUNT_INTERNAL: internal('account'),
    CF_PORTAL: origin('portal', domain),
    // web's machine door into the desk (IdentityClient fallback + profile fetches). Its code
    // default is loopback and it has no second spelling to fall back on, so an unset key means
    // every desk-bound call from web silently targets a machine that does not exist.
    CF_PORTAL_INTERNAL: internal('portal'),
    // The billing site's browser origin, without which a guest's "Rent" pill and a receipt link
    // point at pay.accofinder.test from production -- the code default, not a host. This is the
    // one name all three services read for that origin (docs/rent-payments-brief.md §7); web used to
    // call the key CF_PAYMENTS and still honours it when this one is absent.
    CF_PAY_URL: origin('pay', domain),
    CF_STAFF: origin('staff', domain),
    // roles-applications-contracts-brief §1, §8: administration is ops.accofinder.com, and the member's tab bar
    // puts that door on it for a staff account. services/web deliberately has no built-in default for this one --
    // every other origin above is a host the bar has linked to for months, while an unset CF_OPS here means the
    // staff pill keeps pointing at the desk the estate already serves (shared/ui/navbar.js resolves the alternate),
    // which is a stale name rather than a dead hostname.
    CF_OPS: origin('ops', domain),
    CF_PROVIDER: origin('provider', domain),
    CF_PROVIDER_INTERNAL: internal('provider'),
    CF_NOTIFY: internal('notify'),
    CF_NOTIFY_PUBLIC: origin('notify', domain),
    CF_CHAT: internal('chat'),
    CF_CHAT_PUBLIC: origin('chat', domain),
    CF_MAPS_INTERNAL: `https://${MAPS_HOST_ONLY}`,
    CF_MEDIA_BASE: `https://${BLOB_HOST}/accophotos`,
    CF_DB_POOL_MAX: '4',
    CF_SESSION_CACHE_MS: '60000',
    CF_IDENTITY_GRACE_MS: '300000',
    // F11 writes nothing here. Web's three ceilings (maps 30/60s, report 5/60s, qa 10/60s) were keyed
    // on the ARR peer, and the code default is now the reading that fixes it: `CF_IP_STRATEGY=walk`
    // with `CF_IP_HEADERS=x-forwarded-for, x-client-ip`. See the note above `origin()`.
  }),

  account: (domain) => ({
    CF_SERVICE_NAME: 'account',
    CF_APP_ENV: 'production',
    CF_DB_SSLMODE: 'verify-full',
    // libpq finds its trust anchor in $HOME/.postgresql/root.crt, and inside this image $HOME is
    // /var/www, which holds no bundle -- so `verify-full` fails with "root certificate file ... does
    // not exist" and every PHP route 500s (docs §7.6). Name the Debian bundle the image ships. Only
    // `account` needs this: the Node services take their roots from the runtime's own store.
    // The value starts with a slash, which is also why the emitted script sets settings with
    // MSYS_NO_PATHCONV=1 -- Git Bash would rewrite it into C:/Program Files/Git/etc/... and Azure
    // would store a path the Linux container has never seen.
    CF_DB_SSLROOTCERT: '/etc/ssl/certs/ca-certificates.crt',
    CF_COOKIE_SAMESITE: 'Lax',
    CF_SESSION_COOKIE: 'cf_session',
    CF_SESSION_TTL_DAYS: '14',
    CF_PUBLIC_URL: origin('account', domain),
    CF_PLATFORM_URL: origin('', domain),
    CF_MFA_DEFAULT_CHANNEL: 'email',
    CF_MFA_SMS_ENABLED: 'false',
    CF_REQUIRE_VERIFIED_LOGIN: 'true',
    CF_AUTO_VERIFY_ON_REGISTER: 'false',
    CF_DEV_REVEAL_OTP: 'false',
    CF_IDENTITY_KEY: '$CF_IDENTITY_KEY',
    // Computed in the generated script: brevo only once the Brevo key exists, so a launch with no
    // mail credentials logs its codes to stdout instead of failing every registration at send time.
    CF_MAIL_TRANSPORT: '$ACCT_MAIL',
    CF_BREVO_API_KEY: '$CF_BREVO_API_KEY',
    CF_BREVO_FROM_EMAIL: '$CF_BREVO_FROM_EMAIL',
    CF_BREVO_FROM_NAME: 'AccoFinder',
    CF_SMS_TRANSPORT: 'console',
    // The desk's own half of F11 — register, login, OTP resend and reset each carry a per-address
    // counter — is closed by the same code default, so the same absence applies here. `/api/internal/ip-shape`
    // is how a deployment checks it after a platform change: `chosen_from` must read `x-client-ip`
    // and `chosen_class` must read `public`, from a desk that needs no setting to say so.
  }),

  portal: (domain) => ({
    CF_SERVICE: 'portal',
    CF_SELF_URL: origin('portal', domain),
    CF_ACCOUNT_WEB_URL: origin('account', domain),
    CF_ACCOUNT_API: internal('account'),
    CF_CHAT_URL: internal('chat'),
    CF_CHAT_WEB_URL: origin('chat', domain),
    CF_CHAT_PUBLIC: origin('chat', domain),
    CF_MAPS_INTERNAL_URL: `https://${MAPS_HOST_ONLY}`,
    CF_COOKIE_NAME: 'cf_session',
    CF_SESSION_COOKIE: 'cf_session',
    CF_MEDIA_BACKEND: 'blob',
    CF_AZURE_BLOB_ENDPOINT: `https://${BLOB_HOST}`,
    CF_AZURE_CONTAINER: 'accophotos',
    CF_AZURE_BLOB_SAS: '$CF_AZURE_BLOB_SAS',
    CF_MEDIA_PUBLIC_BASE: `https://${BLOB_HOST}/accophotos`,
    CF_STORAGE_DIR: '/home/data/portal-storage',
    CF_STAGING_DIR: '/home/data/portal-tmp',
    CF_DB_POOL_MAX: '3',
    // The offer state machine raises the holding fee here (hybrid-pricing-brief §2), and unlike
    // web's CF_PORTAL_INTERNAL this key has no second spelling to fall back on: its code default is
    // loopback, so an unset value on Azure means a seeker's accepted offer agrees the price and then
    // quietly charges nobody. Same name notify already uses for this host, so one peer is not
    // addressed two ways.
    CF_PAY_INTERNAL: internal('payments'),
    // ...and the same host as the host's browser sees it. /rent's "Money in your account" link is
    // built from this key, not from the loopback above, and its code default is a dev origin: unset
    // here, every one of those links on a production page points at a host that does not exist.
    CF_PAY_URL: origin('pay', domain),
    // The desk's remaining peers, one door each way. Machine (HTTP client baseUrls, §11I):
    CF_PROVIDER_API: internal('provider'),
    CF_NOTIFY: internal('notify'),
    // ...and browser (the links and redirects the desk's own pages embed):
    CF_PROVIDER_WEB_URL: origin('provider', domain),
    CF_NOTIFY_WEB_URL: origin('notify', domain),
    CF_OPS_WEB_URL: origin('ops', domain),
    CF_WEB: origin('', domain),
  }),

  // Every staff peer, both of its doors: the origin() names are what staff's own pages link to
  // (login redirects, the nav bar, the review-queue buttons, the §8 301s), the internal() names
  // are what its server-side clients call (IdentityClient, MarketGateway, ProviderGateway).
  // CF_PROVIDER and CF_WEB are read but unused today; they keep their browser-door values so the
  // day someone wires them up they point somewhere a member's cookie already works.
  staff: (domain) => ({
    CF_SERVICE: 'staff',
    CF_ACCOUNT: origin('account', domain),
    CF_ACCOUNT_INTERNAL: internal('account'),
    CF_PORTAL: origin('portal', domain),
    CF_MARKET: internal('portal'),
    CF_PROVIDER: origin('provider', domain),
    CF_MAINT: internal('provider'),
    CF_PAY: internal('payments'),
    CF_NOTIFY: internal('notify'),
    CF_WEB: origin('', domain),
    CF_SELF_URL: origin('staff', domain),
    CF_OPS: origin('ops', domain),
    CF_MEDIA_BASE: `https://${BLOB_HOST}/accophotos`,
    CF_DB_POOL_MAX: '4',
  }),

  // The operations portal (front desk, housekeeping, agency mandates, statements, recruitment).
  // It renders its own pages but mints nothing: identity is account's cookie, so it has no secure
  // flag to set. Uploaded compliance documents live on the mounted /home disk rather than in
  // wwwroot, because every zip deploy replaces that directory.
  ops: (domain) => ({
    CF_SERVICE: 'ops',
    CF_SELF_URL: origin('ops', domain),
    CF_ACCOUNT: origin('account', domain),
    CF_ACCOUNT_INTERNAL: internal('account'),
    CF_WEB: origin('', domain),
    CF_PORTAL: origin('portal', domain),
    CF_PAY_INTERNAL: internal('payments'),
    CF_PAY_URL: origin('pay', domain),
    // The desk-sync outbox posts here (docs §11N); the code default is loopback, so an unset
    // key means every approval decision queues forever as "pending".
    CF_PROVIDER_INTERNAL: internal('provider'),
    CF_NOTIFY: internal('notify'),
    CF_STORAGE_DIR: '/home/data/ops-storage',
    CF_DB_POOL_MAX: '3',
    CF_SESSION_CACHE_MS: '60000',
  }),

  provider: (domain) => ({
    CF_SERVICE: 'provider',
    CF_ACCOUNT: origin('account', domain),
    CF_ACCOUNT_INTERNAL: internal('account'),
    CF_MARKET: origin('portal', domain),
    CF_WEB: origin('', domain),
    CF_WEB_INTERNAL: origin('', domain),
    CF_PORTAL: origin('portal', domain),
    CF_CHAT: internal('chat'),
    CF_CHAT_PUBLIC: origin('chat', domain),
    // Both doors into notify and payments are machine calls (NotifyClient and PayClient
    // baseUrls), so both take the §11I internal hosts.
    CF_NOTIFY: internal('notify'),
    CF_PAY_INTERNAL: internal('payments'),
    CF_STORAGE_DIR: '/home/data/provider-media',
    CF_STAGING_DIR: '/home/data/provider-tmp',
    CF_DB_POOL_MAX: '4',
  }),

  notify: (domain) => ({
    CF_SERVICE: 'notify',
    CF_ACCOUNT: origin('account', domain),
    CF_ACCOUNT_INTERNAL: internal('account'),
    CF_PAY_INTERNAL: internal('payments'),
    CF_PAY_SUBSCRIPTION_PATH: '/internal/subscriptions/active',
    CF_REQUIRE_SUBSCRIPTION: '0',
    CF_SELF_URL: origin('notify', domain),
    CF_WEB: origin('', domain),
    CF_PORTAL: origin('portal', domain),
    CF_PROVIDER: origin('provider', domain),
    CF_STAFF: origin('staff', domain),
    CF_CHAT_PUBLIC: origin('chat', domain),
    CF_LOG_FILE: 'none',
    CF_DB_POOL_MAX: '4',
    // The notification engine's mail is its own transport, deliberately not the account service's:
    // these are marketing-and-alert messages, and the two credentials live in different products.
    // Brevo's SMTP relay is the transport, using the same API key as its password — that is how Brevo
    // works, not a shortcut.
    CF_MAIL_TRANSPORT: '$NOTIFY_MAIL',
    CF_SMTP_HOST: 'smtp-relay.brevo.com',
    CF_SMTP_PORT: '587',
    CF_SMTP_SECURE: '0',
    CF_SMTP_USER: '$CF_BREVO_FROM_EMAIL',
    CF_SMTP_PASSWORD: '$CF_BREVO_API_KEY',
    CF_SMTP_FROM: '$CF_BREVO_FROM_EMAIL',
    CF_SMS_TRANSPORT: 'console',
  }),

  payments: (domain) => ({
    CF_SERVICE: 'payments',
    CF_ACCOUNT: origin('account', domain),
    CF_ACCOUNT_INTERNAL: internal('account'),
    CF_NOTIFY: internal('notify'),
    CF_WEB: origin('', domain),
    CF_PORTAL: origin('portal', domain),
    CF_PROVIDER: origin('provider', domain),
    CF_STAFF: origin('staff', domain),
    CF_PUBLIC_URL: origin('pay', domain),
    CF_PAYSTACK_BASE: origin('pay', domain),
    CF_PAYSTACK_SECRET_KEY: '$CF_PAYSTACK_SECRET_KEY',
    CF_PAYSTACK_PUBLIC_KEY: '$CF_PAYSTACK_PUBLIC_KEY',
    CF_PAYSTACK_WEBHOOK_SECRET: '$CF_PAYSTACK_WEBHOOK_SECRET',
    CF_CURRENCY: 'ZAR',
    CF_DB_POOL_MAX: '3',
    // `auto` silently selects the stub gateway when no secret key is present, and the generated
    // script says so out loud. A payments host that quietly does nothing is worse than one that
    // refuses, which is why this is computed rather than pinned.
    CF_GATEWAY: '$GATEWAY',
  }),

  chat: (domain) => ({
    CF_HOST: '0.0.0.0',
    CF_SERVICE_NAME: 'chat',
    CF_ACCOUNT_URL: origin('account', domain),
    CF_ACCOUNT_INTERNAL: internal('account'),
    CF_SESSION_COOKIE: 'cf_session',
    CF_REQUIRE_VERIFIED: '1',
    CF_REQUIRE_CSRF_HEADER: '1',
    CF_DB_POOL_MAX: '4',
    CF_ALLOWED_ORIGIN_REGEX: domain
      ? `https://([a-z0-9-]+\\.)*${domain.replace('.', '\\.')}(:[0-9]+)?`
      : 'https://acco-[a-z0-9-]+\\.azurewebsites\\.net',
  }),

  maps: () => ({
    CF_HOST: '0.0.0.0',
    CF_MAPBOX_ACCESS_TOKEN: '$CF_MAPBOX_ACCESS_TOKEN',
    CF_MAPS_PROVIDER: 'auto',
    CF_MAPS_COUNTRY: 'za',
    CF_GEOCODE_USER_AGENT: `accofinder-maps/1.0 (https://${APPS.web}.azurewebsites.net)`,
  }),
};

/**
 * Keys whose value comes from a `$`-prefixed secrets variable and whose line in secrets.txt may
 * still be empty. Emitting `KEY=` for those would set the App Setting to an empty string, which
 * several services read as "configured but broken" — so the emitted script skips an empty value.
 */
const OPTIONAL_KEYS = new Set([
  'CF_AZURE_BLOB_SAS',
  'CF_MAPBOX_ACCESS_TOKEN',
  'CF_PAYSTACK_SECRET_KEY',
  'CF_PAYSTACK_PUBLIC_KEY',
  'CF_PAYSTACK_WEBHOOK_SECRET',
  'CF_BREVO_API_KEY',
  'CF_BREVO_FROM_EMAIL',
  'CF_SMTP_USER',
  'CF_SMTP_PASSWORD',
  'CF_SMTP_FROM',
  'CF_TWILIO_ACCOUNT_SID',
  'CF_TWILIO_AUTH_TOKEN',
  'CF_TWILIO_FROM',
]);

/**
 * Reads the audit finds but that have been looked at and accepted, per service. Every entry must
 * carry its reason — a waiver nobody can read is noise, and a waived key that later gains a real
 * default should have its waiver deleted (the audit prints nothing for these, so a stale waiver
 * is invisible).
 */
const WAIVED = {
  staff: {
    CF_MARKET_SOURCE:
      'staff/src/core/Config.js:122 hands the key to sourceMode(), which resolves it to ' +
      "'api' | 'db' | 'auto' with 'auto' as the fallback. 'auto' (api first, legacy database " +
      'only when the api is unreachable) is the correct production answer, so the map stays ' +
      'silent about a key whose only honest value is its default.',
  },
};

/* -----------------------------------------------------------------------------
 * The source scanner behind --check.
 *
 * What it must not do is count a key as read because its name appears in a comment — that is how
 * a retired key survives: the map set it, every docblock in the service mentioned it, and
 * `text.includes(key)` happily agreed. stripComments() removes line comments, block comments,
 * `#` comments (php and python) and HTML/EJS comments while leaving strings, template literals
 * and regex literals intact — a URL inside a string is full of double slashes, and a regex like
 * the scheme-stripper in a Config must not be mistaken for a comment start either, so the
 * scanner tracks quote and regex context instead of grepping lines.
 *
 * Manifest and documentation shapes are excluded for the same reason: package.json scripts
 * *assign* env vars for local runs rather than read them, and files under test/ or docs/ discuss
 * keys rather than consume them. A service "reads" a key in exactly one place — its own runtime
 * code — and only that place is evidence.
 * --------------------------------------------------------------------------- */

const CODE_EXT = /\.(js|mjs|cjs|py|php|phtml|ejs)$/;
const SKIP_DIR = new Set(['node_modules', 'test', 'tests', '__tests__', 'docs', 'dist', 'build', 'coverage', 'vendor']);

function codeFiles(dir) {
  const out = [];
  const walk = (here) => {
    let entries;
    try {
      entries = fs.readdirSync(here, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(here, entry.name);
      if (entry.isDirectory()) {
        if (!SKIP_DIR.has(entry.name)) walk(full);
        continue;
      }
      if (CODE_EXT.test(entry.name)) out.push(full);
    }
  };
  walk(dir);
  return out;
}

/** Comment-blanked text with the line count preserved, so reported line numbers stay true. */
function stripComments(text, file) {
  const isPhp = /\.php$|\.phtml$/.test(file);
  const isPy = /\.py$/.test(file);
  const out = [];
  let i = 0;
  let state = 'code'; // code | line | block | sq | dq | tpl
  let prevSig = '';
  const blank = (s) => s.replace(/[^\n]/g, ' ');
  while (i < text.length) {
    const c = text[i];
    const n = text[i + 1];
    if (state === 'line') {
      if (c === '\n') { state = 'code'; prevSig = ''; out.push(c); } else out.push(' ');
      i++; continue;
    }
    if (state === 'block') {
      if (c === '*' && n === '/') { out.push('  '); i += 2; state = 'code'; prevSig = '*'; continue; }
      out.push(c === '\n' ? '\n' : ' ');
      i++; continue;
    }
    if (state === 'sq' || state === 'dq' || state === 'tpl') {
      const q = state === 'sq' ? "'" : state === 'dq' ? '"' : '`';
      if (c === '\\') { out.push(c); out.push(n === undefined ? '' : n); i += 2; continue; }
      if (c === q) state = 'code';
      out.push(c);
      i++; continue;
    }
    if (c === '/' && n === '/') { state = 'line'; i += 2; continue; }
    if (c === '/' && n === '*') { state = 'block'; i += 2; continue; }
    if ((isPhp || isPy) && c === '#') { state = 'line'; i++; continue; }
    if (c === '<' && text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i);
      const take = end === -1 ? text.length - i : end + 3 - i;
      out.push(blank(text.slice(i, i + take)));
      i += take; continue;
    }
    if (c === '<' && text.startsWith('<%#', i)) {
      const end = text.indexOf('%>', i);
      const take = end === -1 ? text.length - i : end + 2 - i;
      out.push(blank(text.slice(i, i + take)));
      i += take; continue;
    }
    if (c === "'" || c === '"' || c === '`') { state = c === "'" ? 'sq' : c === '"' ? 'dq' : 'tpl'; out.push(c); i++; continue; }
    if (c === '/' && /[({[,=:!&|?;+\-*%<>~^]/.test(prevSig || '(')) {
      /* A regex literal, not a comment: copy it verbatim, honouring escapes and character classes. */
      let j = i + 1;
      let cls = false;
      while (j < text.length) {
        const d = text[j];
        if (d === '\\') { j += 2; continue; }
        if (d === '[') cls = true;
        else if (d === ']') cls = false;
        else if (d === '\n') break;
        else if (d === '/' && !cls) break;
        j++;
      }
      if (j < text.length && text[j] === '/') {
        const seg = text.slice(i, j + 1);
        out.push(seg);
        i = j + 1;
        prevSig = '/';
        continue;
      }
    }
    out.push(c);
    if (!/\s/.test(c)) prevSig = c;
    i++;
  }
  return out.join('');
}

/* Every shape the code reads a setting with, taken from the services themselves rather than
   guessed: this.str/url/int/bool/list/get/pick/override/publicLink/sourceMode and friends across
   the Node desks, getenv() and $_ENV in the PHP service, os.environ/os.getenv in the Python one,
   and the Config.DEFAULTS-style object tables each desk keeps. A read with a default argument
   carries the default's text so DEV_HOST can judge it; a nested read inside another read's
   default (ops falls back from CF_PAY_INTERNAL to CF_PAYMENTS) is consumed by the outer match,
   which is correct: the outer key is the one the service actually asks for. */
const READ_CALL = /\b(?:this\.)?(?:str|int|num|bool|list|url|get|getInt|getBool|getStr|get_int|get_bool|getenv|env|pick|override|publicLink|sourceMode|setting|read|opt|requireEnv)\(\s*(['"`])(CF_[A-Z0-9_]+)\1\s*(?:,\s*([^\n]*?))?\s*\)/g;
const READ_MEMBER = /(?:process\.env|\$env|os\.environ|os\.getenv|_ENV|_SERVER|\benv)\s*[.[(]\s*['"]?(CF_[A-Z0-9_]+)/g;
const TABLE_LINE = /^\s*(?:'|"|`)?(CF_[A-Z0-9_]+)(?:'|"|`)?\s*:\s*(.{0,120})$/;
const ANY_CF = /CF_[A-Z0-9_]+/g;
/* A fallback value a deployed app cannot reach: loopback, or a .test origin — inline default or
   DEFAULTS table entry alike. An email that happens to end in .test is deliberately not here; it
   seeds demo data, it is not an address anything dials. */
const DEV_HOST = /https?:\/\/[^\s'"`,)]*(?:127\.0\.0\.1|localhost|::1|\.test(?:[/'"`:]|\b))|['"`](?:127\.0\.0\.1|localhost|::1)(?::\d+)?['"`]/i;

/**
 * Scan one service's source directory. Returns the keys it reads (with default evidence), the
 * keys its non-comment code mentions at all, and the keys mentioned only where a comment used to
 * be — the distinction the old scanner could not make.
 */
function scanService(dir) {
  const reads = new Map();
  const mentioned = new Set();
  const commentOnly = new Set();
  const files = codeFiles(dir);
  for (const file of files) {
    const raw = fs.readFileSync(file, 'utf8');
    const code = stripComments(raw, file);
    for (const m of code.matchAll(ANY_CF)) mentioned.add(m[0]);
    for (const m of raw.matchAll(ANY_CF)) if (!mentioned.has(m[0])) commentOnly.add(m[0]);
    const lineOf = (off) => code.slice(0, off).split('\n').length;
    const at = (off) => `${path.relative(ROOT, file).replace(/\\/g, '/')}:${lineOf(off)}`;
    const note = (key, rec) => {
      const e = reads.get(key) || { defaulted: false, devHost: '', devWhere: '', where: [] };
      e.defaulted = e.defaulted || rec.defaulted;
      if (rec.devHost && !e.devHost) { e.devHost = rec.devHost; e.devWhere = rec.where || ''; }
      if (rec.where && e.where.length < 3) e.where.push(rec.where);
      reads.set(key, e);
    };
    for (const m of code.matchAll(READ_CALL)) {
      const hasDefault = m[3] !== undefined;
      note(m[2], {
        defaulted: hasDefault,
        devHost: hasDefault && DEV_HOST.test(m[3]) ? m[3].slice(0, 80) : '',
        where: at(m.index),
      });
    }
    for (const m of code.matchAll(READ_MEMBER)) note(m[1], { defaulted: true, where: at(m.index) });
    code.split('\n').forEach((line, ix) => {
      const m = TABLE_LINE.exec(line);
      if (!m) return;
      note(m[1], {
        defaulted: true,
        devHost: DEV_HOST.test(m[2]) ? m[2].slice(0, 80) : '',
        where: `${path.relative(ROOT, file).replace(/\\/g, '/')}:${ix + 1}`,
      });
    });
  }
  return { reads, mentioned, commentOnly, files: files.length };
}

const KIND_ORDER = { dead: 0, devhost: 1, required: 2, 'no-source': 3 };

/**
 * The two-way audit. Every finding is a disagreement between this map and the code that has to
 * be fixed, waived, or forced past — never ignored.
 */
function audit(map, srcOverride = null) {
  const findings = [];
  for (const [service, settings] of Object.entries(map)) {
    const dir = srcOverride ? srcOverride[service] : path.join(ROOT, SRC[service] || 'does-not-exist');
    if (!srcOverride && !fs.existsSync(dir)) {
      findings.push({ service, kind: 'no-source', key: '*', note: `${SRC[service]} is missing — cannot verify any key` });
      continue;
    }
    const { reads, mentioned, commentOnly } = scanService(dir);
    const mapped = new Set(Object.keys(settings));
    for (const key of mapped) {
      if (!mentioned.has(key)) {
        findings.push({
          service, kind: 'dead', key,
          note: commentOnly.has(key) ? 'mentioned only in comments, never in code' : 'never mentioned anywhere in the source',
        });
      }
    }
    const waived = WAIVED[service] || {};
    for (const [key, rec] of reads) {
      if (mapped.has(key) || waived[key]) continue;
      if (!rec.defaulted) {
        findings.push({ service, kind: 'required', key, where: rec.where.join(', ') });
      } else if (rec.devHost) {
        findings.push({
          service, kind: 'devhost', key,
          where: rec.devWhere || rec.where[0],
          value: rec.devHost,
        });
      }
    }
  }
  return findings.sort((a, b) =>
    (a.service === b.service)
      ? (KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.key.localeCompare(b.key))
      : Object.keys(APPS).indexOf(a.service) - Object.keys(APPS).indexOf(b.service));
}

/**
 * Keys to drop from a service's settings, found by --check rather than guessed: the name does not
 * appear anywhere in that service's source, so Azure would hold a setting the code never reads.
 *
 * The two recurring cases are worth naming, because they are how a deploy goes quietly wrong:
 * - `CF_LOG_LEVEL` is read by notify, payments, chat and maps but not by the four page-rendering
 *   services, which log at a fixed level.
 * - `CF_COOKIE_SECURE` is read by the PHP service (which mints `cf_session`) and by the portal.
 *   The other six services only *validate* a session, so they never set a cookie and have no
 *   secure flag to configure; their TLS story is App Service's HTTPS Only, not an app setting.
 */
const REMOVE = {
  web: ['CF_LOG_LEVEL'],
  // CF_MFA_REQUIRED_ROLES retired (docs §11O): step-up moved to the first protected host page,
  // so the role list is no longer read; REMOVE keeps scrubbing it from old app settings.
  account: ['CF_ENV', 'CF_MFA_EMAIL_ENABLED', 'CF_AUTO_MIGRATE', 'CF_MFA_REQUIRED_ROLES'],
  portal: ['CF_LOG_LEVEL', 'CF_CHAT_PUBLIC', 'CF_SESSION_COOKIE'],
  staff: ['CF_LOG_LEVEL', 'CF_COOKIE_SECURE'],
  provider: ['CF_LOG_LEVEL', 'CF_COOKIE_SECURE'],
  notify: ['CF_COOKIE_SECURE', 'CF_COOKIE_DOMAIN'],
  payments: ['CF_COOKIE_SECURE'],
  chat: ['CF_COOKIE_SECURE'],
  maps: ['CF_COOKIE_DOMAIN'],
  ops: ['CF_LOG_LEVEL', 'CF_COOKIE_SECURE'],
};

function build(domain) {
  const out = {};
  for (const key of Object.keys(APPS)) {
    const specific = MAP[key](domain);
    out[key] = { ...common(key, specific, domain), ...specific };
    for (const drop of [...(REMOVE[key] || []), ...(specific.__drop || [])]) delete out[key][drop];
    delete out[key].__drop;
  }
  // maps holds no database connection at all: giving it DB credentials would be a lie the code ignores.
  for (const k of ['CF_DB_HOST', 'CF_DB_PORT', 'CF_DB_NAME', 'CF_DB_USER', 'CF_DB_PASS', 'CF_DB_PASSWORD']) {
    delete out.maps[k];
  }
  delete out.maps.CF_COOKIE_SECURE;
  // The account service is a container and reads no PORT; every other app binds the platform's.
  return out;
}

/* --------------------------------------------------------------------------- */
/* main. Three answers out: an audit report (--check), a generated              */
/* apply-settings.sh (--write), or a one-line usage hint. Importing this module */
/* runs none of them — see the entry-point guard at the bottom.                 */
/* --------------------------------------------------------------------------- */

function main(argv = process.argv.slice(2)) {
  const domain = argv.includes('--domain') ? argv[argv.indexOf('--domain') + 1] : '';
  const dbHost = argv.includes('--db-host') ? argv[argv.indexOf('--db-host') + 1] : '$AZURE_PG_FQDN';
  // A single app can be pushed without rewriting the others — useful when one service is new (or is
  // the only one whose settings changed) and the rest are already deployed and healthy.
  const only = argv.includes('--only') ? argv[argv.indexOf('--only') + 1] : '';
  const outFile = argv.includes('--out') ? argv[argv.indexOf('--out') + 1] : DESKTOP_FILE;
  if (only && !APPS[only]) {
    console.error(`--only "${only}" is not one of: ${Object.keys(APPS).join(', ')}`);
    process.exit(1);
  }
  const map = build(domain);

  if (argv.includes('--check')) {
    if (reportAudit(map)) process.exit(1);
    return;
  }

  if (!argv.includes('--write')) {
    console.log('use --check to audit the key names, or --write to emit ' + DESKTOP_FILE);
    process.exit(0);
  }

  // The gate: a script must not be emitted from a map the code disagrees with. --force exists for
  // the rare "I have read every finding and want the script anyway"; it is never needed for a
  // healthy map, and everything it allows is printed first.
  const findings = audit(map);
  if (findings.length) {
    reportAudit(map, findings);
    if (!argv.includes('--force')) {
      console.error(`\n--write refused: ${findings.length} audit finding(s) — run --check, fix the map or the code, or pass --force if you have read every finding.`);
      process.exit(1);
    }
    console.warn(`\n--force: emitting the script with ${findings.length} audit finding(s) on record.`);
  }

  const lines = [
    '#!/usr/bin/env bash',
    '# Generated by tools/deploy/make-settings-plan.mjs — edit the map there, not this file.',
    '# Domain in this run: ' + (domain || '(none — Azure host names, no shared cookie, see docs §5.0)'),
    '#',
    '# Values arrive here as $VARIABLES, never as literals: bash expands them from the secrets file',
    '# sourced below, so no credential is stored in this script, in a shell history entry, or in a log.',
    '# A key marked with ? is allowed to be empty (the feature stays off); any other empty value is a',
    '# mistake, and the script stops rather than pushing a half-configured app.',
    'set -euo pipefail',
    'export PATH="$PATH:/c/Program Files/Microsoft SDKs/Azure/CLI2/wbin"',
    'RG=AccoFinder',
    'SECRETS="$HOME/Desktop/accofinder-azure/secrets.txt"',
    'if [ ! -f "$SECRETS" ]; then echo "missing $SECRETS" >&2; exit 1; fi',
    'set -a; . "$SECRETS"; set +a',
    'AZURE_PG_FQDN="' + (dbHost === '$AZURE_PG_FQDN' ? '' : dbHost) + '"',
    '',
    '# Transports and the gateway follow whichever credentials exist, so this script can be run again',
    '# after the operator fills a line in secrets.txt — that is the whole reason they are computed here.',
    'if [ -n "${CF_BREVO_API_KEY:-}" ] && [ -n "${CF_BREVO_FROM_EMAIL:-}" ]; then ACCT_MAIL=brevo; NOTIFY_MAIL=smtp;',
    'else ACCT_MAIL=console; NOTIFY_MAIL=console; fi',
    'if [ -n "${CF_PAYSTACK_SECRET_KEY:-}" ]; then GATEWAY=paystack; GATEWAY_NOTE="Paystack live/test key present";',
    'else GATEWAY=auto; GATEWAY_NOTE="NO Paystack key — the STUB gateway will accept fake payments"; fi',
    'echo "resolving: mail account=$ACCT_MAIL notify=$NOTIFY_MAIL gateway=$GATEWAY ($GATEWAY_NOTE)"',
    'if [ -z "$AZURE_PG_FQDN" ]; then echo "AZURE_PG_FQDN is empty: regenerate with --db-host <server FQDN>" >&2; exit 1; fi',
    '',
    'apply() {',
    '  local app="$1"; shift',
    '  local pairs=() spec k v optional',
    '  for spec in "$@"; do',
    '    k="${spec%%=*}"; v="${spec#*=}"; optional=0',
    '    case "$k" in *\\?) optional=1; k="${k%\\?}" ;; esac',
    '    if [ -z "$v" ]; then',
    '      if [ "$optional" -eq 1 ]; then echo "  $app: skipped $k (not filled in yet)"; continue; fi',
    '      echo "  $app: REFUSING to set $k — the value is empty, so secrets.txt or AZURE_PG_FQDN is incomplete" >&2',
    '      exit 1',
    '    fi',
    '    pairs+=("$k=$v")',
    '  done',
    '  if [ ${#pairs[@]} -eq 0 ]; then echo "$app: nothing to set"; return 0; fi',
    '  echo "$app: setting ${#pairs[@]} key(s)"',
    '  # MSYS_NO_PATHCONV is not decoration. Git Bash hands its arguments to az.exe (a native Windows',
    '  # binary) and rewrites anything that looks like an absolute path first, so',
    '  # CF_STORAGE_DIR=/home/data/portal-storage arrived at Azure as C:/Program Files/Git/home/data/...',
    '  # — a path the Linux container has never heard of. The conversion has to be off for every value',
    '  # that starts with a slash, which is exactly the upload and staging directories stage 4.4 sets.',
    '  MSYS_NO_PATHCONV=1 az webapp config appsettings set -g "$RG" -n "$app" --settings "${pairs[@]}" --output none',
    '}',
    '',
  ];

  for (const [service, settings] of Object.entries(map)) {
    if (only && only !== service) continue;
    const specs = Object.entries(settings).map(([k, v]) => {
      const mark = OPTIONAL_KEYS.has(k) || v === '$CF_AZURE_BLOB_SAS' ? '?' : '';
      return `"${k}${mark}=${v}"`;
    });
    lines.push(`apply ${APPS[service]} \\`);
    lines.push('  ' + specs.join(' \\\n  ') + '\n');
  }

  lines.push(`echo "done — verify with: az webapp config appsettings list -g $RG -n ${APPS[only || 'web']} --query [].name"`);

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, lines.join('\n'), { mode: 0o700 });
  console.log('wrote ' + outFile);
  console.log('keys per app: ' + Object.entries(map).map(([s, v]) => `${APPS[s]}=${Object.keys(v).length}`).join(', '));
}

/** The --check report, shared by --check and by a --write the gate refused. Returns the count. */
function reportAudit(map, precomputed) {
  const findings = precomputed || audit(map);
  if (!findings.length) {
    for (const [service, settings] of Object.entries(map)) {
      console.log(`✔ ${APPS[service]} (${service}): ${Object.keys(settings).length} keys mapped; every read in ${SRC[service]} is mapped or waived`);
    }
    console.log('\nThe map and the code agree in both directions.');
    return 0;
  }
  const LABEL = { dead: 'DEAD    ', devhost: 'DEV-HOST', required: 'REQUIRED', 'no-source': 'NO-SRC  ' };
  let cur = '';
  for (const f of findings) {
    if (f.service !== cur) {
      cur = f.service;
      console.log(`\n${APPS[f.service]} (${f.service})`);
    }
    console.log(`  ✖ ${LABEL[f.kind]} ${f.key}${f.note ? ' — ' + f.note : ''}${f.where ? '  @ ' + f.where : ''}${f.value ? '  default ' + f.value : ''}`);
  }
  const byKind = {};
  for (const f of findings) byKind[f.kind] = (byKind[f.kind] || 0) + 1;
  const tally = Object.entries(byKind).map(([k, n]) => `${k}=${n}`).join(', ');
  console.log(`\n${findings.length} finding(s) — ${tally}. Fix the map or the code; a DEV-HOST or DEAD key must not be forced past.`);
  return findings.length;
}

// Importing this module (the test file does) must not run the CLI: argv is parsed only when this
// file is the entry point, not when it is a dependency.
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();

export { APPS, MAP, REMOVE, SRC, WAIVED, OPTIONAL_KEYS, build, audit, scanService, stripComments, codeFiles };
