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
 *   node tools/deploy/make-settings-plan.mjs --check
 *   node tools/deploy/make-settings-plan.mjs --write --db-host acco-postgres.postgres.database.azure.com
 *   node tools/deploy/make-settings-plan.mjs --check --domain example.co.za
 */

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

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
 * A deployed origin. With a domain these are the pretty host names the product was designed around;
 * without one they are Azure's free host names, which work for everything except a shared cookie.
 */
function origin(sub, domain) {
  if (domain) return `https://${sub ? `${sub}.` : ''}${domain}`;
  const app = { '': 'web', account: 'account', portal: 'portal', staff: 'staff', provider: 'provider', notify: 'notify', pay: 'payments', chat: 'chat', ops: 'ops' }[sub || ''];
  return `https://${APPS[app]}.azurewebsites.net`;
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
    CF_ACCOUNT_INTERNAL: origin('account', domain),
    CF_PORTAL: origin('portal', domain),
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
    CF_PROVIDER_INTERNAL: origin('provider', domain),
    CF_NOTIFY: origin('notify', domain),
    CF_NOTIFY_PUBLIC: origin('notify', domain),
    CF_CHAT: origin('chat', domain),
    CF_CHAT_PUBLIC: origin('chat', domain),
    CF_MAPS_INTERNAL: `https://${MAPS_HOST_ONLY}`,
    CF_MEDIA_BASE: `https://${BLOB_HOST}/accophotos`,
    CF_DB_POOL_MAX: '4',
    CF_SESSION_CACHE_MS: '60000',
    CF_IDENTITY_GRACE_MS: '300000',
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
    CF_MFA_REQUIRED_ROLES: 'landlord',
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
  }),

  portal: (domain) => ({
    CF_SERVICE: 'portal',
    CF_SELF_URL: origin('portal', domain),
    CF_ACCOUNT_WEB_URL: origin('account', domain),
    CF_ACCOUNT_API: origin('account', domain),
    CF_CHAT_URL: origin('chat', domain),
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
    CF_PAY_INTERNAL: origin('pay', domain),
    // ...and the same host as the host's browser sees it. /rent's "Money in your account" link is
    // built from this key, not from the loopback above, and its code default is a dev origin: unset
    // here, every one of those links on a production page points at a host that does not exist.
    CF_PAY_URL: origin('pay', domain),
  }),

  staff: (domain) => ({
    CF_SERVICE: 'staff',
    CF_ACCOUNT: origin('account', domain),
    CF_PORTAL: origin('portal', domain),
    CF_WEB: origin('', domain),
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
    CF_ACCOUNT_INTERNAL: origin('account', domain),
    CF_WEB: origin('', domain),
    CF_PORTAL: origin('portal', domain),
    CF_PAY_INTERNAL: origin('pay', domain),
    CF_PAY_URL: origin('pay', domain),
    CF_NOTIFY: origin('notify', domain),
    CF_STORAGE_DIR: '/home/data/ops-storage',
    CF_DB_POOL_MAX: '3',
    CF_SESSION_CACHE_MS: '60000',
  }),

  provider: (domain) => ({
    CF_SERVICE: 'provider',
    CF_ACCOUNT: origin('account', domain),
    CF_ACCOUNT_INTERNAL: origin('account', domain),
    CF_MARKET: origin('portal', domain),
    CF_WEB: origin('', domain),
    CF_WEB_INTERNAL: origin('', domain),
    CF_PORTAL: origin('portal', domain),
    CF_CHAT: origin('chat', domain),
    CF_CHAT_PUBLIC: origin('chat', domain),
    CF_STORAGE_DIR: '/home/data/provider-media',
    CF_STAGING_DIR: '/home/data/provider-tmp',
    CF_DB_POOL_MAX: '4',
  }),

  notify: (domain) => ({
    CF_SERVICE: 'notify',
    CF_ACCOUNT: origin('account', domain),
    CF_ACCOUNT_INTERNAL: origin('account', domain),
    CF_PAY_INTERNAL: origin('pay', domain),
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
    CF_ACCOUNT_INTERNAL: origin('account', domain),
    CF_NOTIFY: origin('notify', domain),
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
    CF_ACCOUNT_INTERNAL: origin('account', domain),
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

function keyExists(service, key) {
  const dir = path.join(ROOT, SRC[service]);
  if (!fs.existsSync(dir)) return 'no-source';
  const needle = key;
  const stack = [dir];
  while (stack.length) {
    const here = stack.pop();
    for (const entry of fs.readdirSync(here, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = path.join(here, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!/\.(js|mjs|cjs|py|php|phtml|ejs|json)$/.test(entry.name)) continue;
      const text = fs.readFileSync(full, 'utf8');
      if (text.includes(needle)) return true;
    }
  }
  return false;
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
  account: ['CF_ENV', 'CF_MFA_EMAIL_ENABLED', 'CF_AUTO_MIGRATE'],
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

const args = process.argv.slice(2);
const domain = args.includes('--domain') ? args[args.indexOf('--domain') + 1] : '';
const dbHost = args.includes('--db-host') ? args[args.indexOf('--db-host') + 1] : '$AZURE_PG_FQDN';
// A single app can be pushed without rewriting the others — useful when one service is new (or is
// the only one whose settings changed) and the rest are already deployed and healthy.
const only = args.includes('--only') ? args[args.indexOf('--only') + 1] : '';
const outFile = args.includes('--out') ? args[args.indexOf('--out') + 1] : DESKTOP_FILE;
if (only && !APPS[only]) {
  console.error(`--only "${only}" is not one of: ${Object.keys(APPS).join(', ')}`);
  process.exit(1);
}
const map = build(domain);

if (args.includes('--check')) {
  let problems = 0;
  for (const [service, settings] of Object.entries(map)) {
    const unknown = Object.keys(settings).filter((k) => keyExists(service, k) !== true);
    const label = `${APPS[service]} (${service})`;
    if (unknown.length) {
      problems += unknown.length;
      console.log(`✖ ${label}: ${unknown.length} key(s) not found in ${SRC[service]}: ${unknown.join(', ')}`);
    } else {
      console.log(`✔ ${label}: all ${Object.keys(settings).length} keys are read by the code`);
    }
  }
  console.log(problems ? `\n${problems} key name(s) to look at before applying anything.` : '\nEvery key in the map is read by the service that receives it.');
  process.exit(problems ? 1 : 0);
}

if (!args.includes('--write')) {
  console.log('use --check to audit the key names, or --write to emit ' + DESKTOP_FILE);
  process.exit(0);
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
