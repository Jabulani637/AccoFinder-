# services/account — AccoFinder identity service (PHP 8.5)

The "accounts.facebook.com" of AccoFinder: the one place a password exists, the one
place `cf_session` is minted, and the owner of PostgreSQL schema `account`
(`users`, `profiles`, `sessions`, `otp_codes`, `password_resets`). Everything else on
the platform (web :3020, portal :3100, staff :3200, provider :3300, notify :3400,
payments :3500, chat :4000) reads the identity this service writes — through the shared
cookie plus the §1 identity API, or `GET /api/me` in the browser.

* Framework: none. `src/Core/` is a hand-rolled micro-framework (autoload, config,
  PDO wrapper, router, request/response, view, logger) — see `docs/CONVENTIONS.md`.
* Layering: `Controller → Service → Repository → PostgreSQL`, one class per file,
  `declare(strict_types=1)`, namespaces `AccoFinder\…`.
* Sessions are server-side rows, never JWTs. Token = 64 hex chars (256-bit), DB
  stores only `sha256(token)`.

## Run it

From this directory (`services/account`):

```bash
# 1. one-time: create the shared dev logins (idempotent, safe to re-run)
"C:\php-8.5\php.exe" src/Console.php seed-admins

# 2. serve (the repo's scripts/dev-up.ps1 runs exactly this)
"C:\php-8.5\php.exe" -S 127.0.0.1:8000 -t public src/Core/dev-router.php
```

`src/Core/dev-router.php` serves real files under `public/`, serves `/static/*` from
`../../shared/ui` (so `accofinder.css` / `navbar.js` load when you open the service
directly), and routes everything else to `public/index.php`.

Through the local gateway (port 80) the same process is reachable at
`http://account.accofinder.localhost`, which is where the shared cookie actually
applies. Direct `:8000` hits work too — see “Cookie domain in dev” below.

### Console

| Command | What it does |
|---|---|
| `php src/Console.php seed-admins` | Idempotently creates the four shared fixtures below |
| `php src/Console.php routes` | Prints the route table |
| `php src/Console.php purge-sessions` | Deletes expired `account.sessions` rows |
| `php src/Console.php help` | Usage |

### Shared dev fixtures (other teams sign in with these)

| Email | Password | Role | Phone |
|---|---|---|---|
| `admin@accofinder.local` | `Admin1234!` | admin | +27820000004 |
| `staff@accofinder.local` | `Staff1234!` | staff | +27820000003 |
| `landlord@accofinder.local` | `Landlord1234!` | landlord | +27820000002 |
| `seeker@accofinder.local` | `Seeker1234!` | seeker | +27820000001 |

All four are `is_verified = true`, get a `profiles` row (city `Mthatha`), and
re-running the seeder never overwrites a password you changed.

## Routes

### JSON API (CONTRACTS.md §4)

| Method | Path | Body | Success | Errors |
|---|---|---|---|---|
| `POST` | `/api/register` | `{full_name, email, password, phone, role}` | `201 {user_id[, verification]}` | `409 email_taken`/`phone_taken`, `422 validation_failed`, `403 csrf_check_failed` |
| `POST` | `/api/login` | `{email, password}` | `200 {user}` + `Set-Cookie: cf_session` | `401 invalid_credentials`, `403 account_unverified` (2FA enforced), `422`, `403` |
| `POST` | `/api/verify` | `{email, code}` | `200 {ok, user, verified_via, token}` + cookie | `400 invalid_code`, `422` |
| `POST` | `/api/verify/resend` | `{email, channel?}` | `200 {ok, channel[, dev_codes]}` | `429 too_many_codes`, `422 phone_missing`, `403` |
| `POST` | `/api/password/forgot` | `{email}` | `200 {ok[, dev_link]}` — identical for unknown addresses | – (never reveals or rejects; a throttled address just gets no new link) |
| `POST` | `/api/password/reset` | `{token, password, password_confirm}` | `200 {ok, sessions_revoked}` | `400 invalid_reset_link`, `422 validation_failed` |
| `POST` | `/api/logout` | – (cookie) | `200 {ok, revoked}` + expired cookie | `403` |
| `GET` | `/api/me` | – (cookie) | `200 {user}` | `401 unauthenticated` |
| `POST` | `/api/phone/otp-request` | `{user_id?}` | `200 {ok, channel, expires_in[, dev_code]}` | `401`, `403 not_your_account`, `422 phone_missing`, `429 too_many_codes` |
| `POST` | `/api/phone/otp-verify` | `{code, user_id?}` | `200 {ok, user}` | `400 invalid_code`, `422`, `401` |
| `GET` | `/api/users/:id` | – | `200 {user}` public card (id, full_name, role, created_at, avatar_seed, city, about) | `404 not_found` |
| `GET` | `/healthz` · `/api/health` | – | `200 {status:"ok", service, env, database:"ok"}` | `503 {status:"degraded", database:"unreachable"}` |

`{user}` is `{id, full_name, email, role, is_verified, is_suspended}`.
Errors are always `{"error": {"code", "message", …}}` (plus `fields` for `422`).
The internal §1 endpoints (`/api/session/validate`, `/api/internal/*`) are documented in
`docs/CONTRACTS.md` and require `X-Internal-Token` — they are not for browsers.

### HTML pages

| Method | Path | Notes |
|---|---|---|
| `GET` | `/` | “Who am I” card when the cookie validates, otherwise a login prompt |
| `GET` | `/login?next=…` | Login card; honours `?next=` (whitelist below); “Forgot password?” → `/forgot-password` |
| `GET` | `/register?next=…` | Sign-up card with the role picker (A tenant / A property owner / A service provider / Staff), each landing on its own portal; when the API answers `verification.required` it redirects to `/verify` |
| `GET` | `/verify?email=…&next=…` | 6-box code card; resend button (email default), dev code shown inline when revealed |
| `GET` | `/forgot-password` | Email field → a “Check your email” card worded the same for unknown addresses; the dev link appears only under `CF_DEV_REVEAL_OTP` |
| `GET` | `/reset?token=…` | New-password card; with no/invalid token it renders a “That link is not valid” card instead of a form |

Pages use `shared/ui/accofinder.css` via `/static/accofinder.css` (`.cf-nav`,
`.cf-card`, `.cf-auth-card`, `.cf-input`, `.cf-chip`, `.cf-role-pick`), no inline
styles, and post JSON with `fetch()` — so the HTML surface exercises exactly the
same API as the other services. `admin` is not offered in the picker (it is
seed-only), while `POST /api/register` accepts all four roles per contract.

## Security notes

* **CSRF / state change guard** — every `POST /api/*` must send
  `X-Requested-With: fetch` or the answer is `403 {"error":{"code":"csrf_check_failed"}}`.
  Combined with `SameSite=Lax` this is the CONVENTIONS.md rule.
  ⚠️ `shared/ui/navbar.js` logs out with a bare `fetch('/api/logout', {method:'POST'})`
  and no such header: services that *proxy* `/api/logout` to this service must add
  the header (or use the `cfApi()` helper in that file, which does send it).
* **Open redirects** — `?next=` is resolved server-side by `Core\NextUrl`: only
  relative paths and absolute URLs whose host is `accofinder.localhost` or a
  subdomain of it survive, and only on a port the deployment actually uses
  (80, 443, `CF_PORT`, `CF_PLATFORM_URL`'s port). `//evil.com`, `http://evil.com`,
  `http://accofinder.localhost.evil.com`, `http://accofinder.localhost@evil.com`,
  `javascript:` and CRLF all fall back to `CF_PLATFORM_URL`.
* **Passwords** — `password_hash(..., PASSWORD_BCRYPT)` only, cost from
  `CF_PASSWORD_COST`. Unknown-email logins still run a bcrypt compare against a
  throwaway digest so response timing does not reveal whether an account exists.
* **SQL** — 100 % parameterised; HTML output always escaped (`e()`).
* **Errors** — unexpected failures log a stack-free line to stdout and return a
  generic body; `CF_DEBUG=true` adds `error.debug` for JSON responses.

## Cookie domain in dev

`CONTRACTS §1` requires `Domain=.accofinder.localhost`. Through the gateway
(`Host: account.accofinder.localhost`) that is exactly what is emitted. When you hit
`http://127.0.0.1:8000` directly, browsers would *reject* such a cookie, so
`AuthService::cookie()` drops the `Domain` attribute (host-only cookie) whenever the
request host is not a `accofinder.localhost` name. `HttpOnly`, `Path=/`,
`SameSite=Lax`, `Max-Age` (14 days) are identical in both cases.

## Session validation for other services

This service writes `account.sessions`; anyone may validate. Two supported ways:

```sql
-- §1 read-only query (acco_service role). :token = the raw 64-hex cookie value.
SELECT u.id, u.email, u.full_name, u.role, u.is_verified
FROM account.sessions s
JOIN account.users u ON u.id = s.user_id
WHERE s.token_hash = encode(sha256($1::bytea), 'hex')   -- $1 = cookie text
  AND s.expires_at > now();
```

`sha256` runs over the ASCII bytes of the cookie value — i.e.
`hash('sha256', $token)` in PHP, `createHash('sha256').update(token).digest('hex')`
in Node, `hashlib.sha256(token.encode()).hexdigest()` in Python.
This service spells the same cast as `encode(sha256(convert_to(:token,'UTF8')),'hex')`
because the parameter is bound as text. If databases are not shared (deployments on
different clouds), call `GET /api/me` with the forwarded cookie instead — it returns
the identical projection.

Validating also slides `last_seen_at` (throttled to one write per 30 s per session).

## Registration verification (2FA) and password reset

Two transports sit behind two ports, so nothing in `AuthService` knows which one it is talking to:

* **Ports** — `Services\MailerInterface` / `Services\SmsInterface`.
* **Adapters** — `ConsoleMailer` / `ConsoleSms` (log to stdout, i.e. `logs/account.log`)
  and `TwilioMailer` / `TwilioSms` (Twilio Messages REST API over HTTPS with Basic auth,
  stdlib streams — no Composer). `Services\TransportFactory` picks per channel from
  `CF_MAIL_TRANSPORT` / `CF_SMS_TRANSPORT` (`console` | `twilio`).
* **Credentials live ONLY in this service's `.env`** (`CF_TWILIO_ACCOUNT_SID`,
  `CF_TWILIO_AUTH_TOKEN`, `CF_TWILIO_FROM_sms`, `CF_TWILIO_FROM_email`). If a channel asks
  for Twilio but a credential is missing, the factory logs a warning and falls back to the
  console transport — a credential gap can never 500 a sign-up.
* Codes live `CF_OTP_TTL_MINUTES` (10) and are single use: verifying sets `consumed_at`
  (never deletes), cancels outstanding siblings, stamps
  `profiles.preferences.email_verified_at` / `phone_verified_at` and flips `users.is_verified`.
  A resend throttle (`CF_OTP_MAX_PER_WINDOW` per `CF_OTP_RESEND_WINDOW_SECONDS`) returns `429`.
* `CF_DEV_REVEAL_OTP=true` echoes the codes (`dev_codes`, `dev_link`) into the JSON so the
  pages and curl can drive the whole flow without a mailbox. Set it `false` for anything
  resembling production — it is the only place the plaintext code leaves the service.
* `/api/verify` + `/api/verify/resend` are what `/verify` and `/register` use (§2). The older
  `/api/phone/otp-request` / `otp-verify` pair stays for a signed-in user re-checking their
  phone (and other services' dev flows).
* **Password reset** issues a 64-hex single-use link stored only as `sha256` in
  `account.password_resets` (`CF_RESET_TTL_MINUTES`). Consuming it rewrites the password hash,
  burns outstanding links and OTPs and **deletes every session row for that user**, so a reset
  is also the escape hatch when someone else is signed in.

To turn real 2FA on in dev: `CF_AUTO_VERIFY_ON_REGISTER=false` (a code is then required before
the account is marked verified, and `/register` redirects to `/verify`); add
`CF_REQUIRE_VERIFIED_LOGIN=true` to also block password login until the code is entered. Both
default to permissive so existing dev fixtures keep working.

## Configuration

`src/Core/Config.php` reads `services/account/.env` (`.env.sample` documents every
key); real environment variables always win, which is how Azure/App Service app
settings or an AWS ECS task definition override the file without a code change.
Keys: DB (`CF_DB_*`, this service connects as `acco_owner`), cookie/session
(`CF_COOKIE_DOMAIN`, `CF_SESSION_COOKIE`, `CF_COOKIE_SAMESITE`, `CF_SESSION_TTL_DAYS`),
URLs (`CF_PUBLIC_URL`, `CF_PLATFORM_URL`), password/OTP knobs above.

## Layout

```
public/index.php          bootstrap only: autoload + Config + App::bootstrap()->run()
src/Core/                 Autoload Config Database Router Request Response View
                          SessionToken Logger HttpException ValidationException NextUrl App
                          dev-router.php (php -S router script, not a class)
src/Models/User.php       data class + field rules (roles, email, password >= 8, new-password rules)
src/Repositories/         User / Session / Otp / Profile / PasswordReset (+ DuplicateUserException -> 409)
src/Services/             AuthService, TransportFactory
                          MailerInterface + ConsoleMailer + TwilioMailer
                          SmsInterface   + ConsoleSms   + TwilioSms (+ TwilioMessages HTTP client)
src/Controllers/          AuthController (JSON), PageController (HTML), UserController,
                          InternalController (§1 identity API), HealthController (/healthz)
src/Console.php           CLI (seed-admins, routes, purge-sessions)
templates/*.phtml         layout, home, login, register, verify, forgot, reset, error
                          (raw PHP, escaped with e() / JSON with ej())
```

## Verified

`php -l` clean on every file (`src/**.php` + `templates/**.phtml`), and exercised with curl:
register (seeker/landlord/staff) → 201, duplicate → 409, bad role/short password/bad email → 422,
missing `X-Requested-With` → 403, login → cookie + `/api/me` 200, wrong password → 401,
OTP request → verify → replay rejected, `/api/users/:id` card, logout → `/api/me`
401, HTML pages 200, `?next=` whitelist, `/static/*` serving, path traversal
rejected, `405` on `POST /login`.

2FA + reset, live against `:8000`: `/healthz` 200 with `database:"ok"`; register → 201;
`/api/verify/resend` → 200 + `dev_codes`; `/api/verify` wrong code → 400 `invalid_code`, then
real code → 200 with a session; `/api/password/forgot` → 200 `{ok, dev_link}` for a known
address and the identical `{ok}` for an unknown one; reset with a short password → 422, with the
real token → 200 `sessions_revoked:1`, replay → 400 `invalid_reset_link`; the pre-reset session
then answers `/api/me` → 401, the old password → 401 and the new one → 200; `/forgot-password`,
`/reset` and `/verify` all render 200 with the design-system CSS and a form.

Enforced-2FA path, against a throwaway instance with `CF_AUTO_VERIFY_ON_REGISTER=false
CF_REQUIRE_VERIFIED_LOGIN=true`: register → 201 carrying
`verification{required, channels, sent_to, dev_codes}`; password login before the code →
403 `account_unverified`; `/api/verify/resend {channel:"sms"}` → 200 + `dev_codes.sms`;
`/api/verify` with that code → 200 `verified_via:"verify_phone"` + session that `/api/me`
accepts; login afterwards → 200.

Transport seam (offline harness, no live server): with credentials present the factory builds
`TwilioMailer` / `TwilioSms`; with them removed it warns and returns the console adapters, so
sign-up cannot fail on a missing key. `CF_TWILIO_FROM_email` and `_sms` are read per channel
(a single `_mail` key was a real bug here and is fixed).
