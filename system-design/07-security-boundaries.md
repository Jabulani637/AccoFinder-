# 07 — Security boundaries

What is guarded, by what, and the four places the boundary is thinner than the diagram suggests.

## 7.1 The trust model in one page

| Principle | Implementation |
|---|---|
| One authority decides **who**; each service decides **what they may do** | `account` answers `session/validate`; every service's own `RoleGate`/`SessionAuth` enforces roles locally. No token carries privileges |
| A stolen database dump is not a stolen session | `account.sessions.token_hash` is the **PK** and the cookie's `sha256` (`db/schema.sql:31-33`) — the raw token exists only in the browser |
| Secrets are never stored, only their digests | session tokens and reset tokens are `sha256`; ID numbers and bank accounts are AES-256-GCM sealed |
| The most sensitive table is unreadable by everyone else | `REVOKE ALL ON account.tenant_profiles, account.profile_shares FROM acco_service` (`db-init.ps1:36-37`), placed *after* the blanket grant |
| Only one service writes identity | PHP only; no other service issues or reads a password hash (`docs/CONVENTIONS.md:23-25`) |
| Money moves only on a signed webhook | `POST /api/webhooks/paystack` verified by HMAC, deduped by `gateway_event UNIQUE(source,event_id)` |
| Nothing that renders is trusted with a key | Google Maps + Places keys live in `web`/`portal` `.env` and are used server-side only (`docs/CONTRACTS.md:276-278`) |
| Live `.env` never enters git | `.gitignore:2-4`; `git ls-files` returns **only** the eight `.env.sample` templates |

## 7.2 Credential inventory (names, never values)

| Credential | Lives in exactly one place | Blast radius if leaked |
|---|---|---|
| `cf_session` cookie value | the browser | that one member, until expiry or logout |
| `CF_INTERNAL_SECRET` | every service's `.env` (shared dev value is documented at `docs/CONTRACTS.md:27`) | **every internal API on the platform** — it is one shared symmetric secret, so a leak is not scoped. Rotate = redeploy all nine |
| `CF_IDENTITY_KEY` | `services/account/.env` only | decrypts every tenant ID number and bank account on the platform. Never printed, never logged, never committed |
| `CF_TWILIO_ACCOUNT_SID` / `_AUTH_TOKEN` / `_FROM_*` | `services/account/.env` only | OTP spoofing + SMS abuse. notify holds **its own separate** SMTP/SMS credentials by design (`docs/CONTRACTS.md:93-95`) |
| `CF_SMTP_*` | `services/notify/.env` | outbound mail as the brand |
| `CF_PAYSTACK_SECRET_KEY` | `services/payments/.env` | the money API. Its **public** key is not needed anywhere — no browser SDK is loaded |
| `CF_AZURE_BLOB_SAS` | `services/portal/.env` | writes/deletes listing photos (the SAS policy at `DEPLOYMENT.md:72-76` grants `rcwd` on one container, with an expiry — no account key anywhere) |
| `CF_GOOGLE_MAPS_API_KEY` | `web` + `portal` `.env` | quota/financial abuse of Google; no user data exposure, since it is server-side |
| DB passwords | per-service `.env` | `acco_service` is one credential for five services today (§7.4) |

## 7.3 What is genuinely well defended

**Tenant identity (the PII vault).** `account.tenant_profiles.id_number_enc` / `.bank_account_enc`
are stored as `v1:iv:tag:ciphertext` AES-256-GCM envelopes, and the **additional authenticated data
binds the row owner** — `accofinder.tenant_id_number:user:<id>` — so a ciphertext copied onto another
member's row fails its tag check rather than decrypting to someone else's ID number
(`docs/CONTRACTS.md:196-200`). Consequences that are easy to get wrong and are already right:

- The **owner** never gets the plaintext back either: `GET /api/tenant-profile` returns
  `id_number: ""` plus `id_number_masked` (`•••••••••9087`) and `_tail`. Re-typing is required to
  change it; a blank submission keeps the stored envelope.
- Only `*_tail` is printable, so a log line cannot leak the value.
- Disclosure is a **frozen snapshot** with a 32-hex token, minted by the act of applying. The
  application row holds the token and nothing else.
- `GET /api/tenant-profile/shared/:token` answers **404 — the same as an unknown token — when the
  caller is not the `landlord_user_id` named on the row**, so tokens cannot be enumerated
  (`docs/CONTRACTS.md:212-215`).
- Portal **never caches** that read and stores no copy, so a landlord's view is always live-consented
  and a portal database breach yields no PII.
- `REQUIRE`d fields live in **one** place, `TenantProfileService::REQUIRED`, which also feeds
  `readiness`, so the profile meter, the listing card and the apply 409 cannot drift apart.

**Enumeration resistance.** `POST /api/password/forgot` always answers `200 {ok:true}`;
`POST /api/verify/resend` over the throttle answers `429 too_many_codes`, an unknown email answers
`200 {ok}`. The only asymmetry left is `sms` with no phone on file → 422 `phone_missing`, which is a
state the caller already controls.

**Sessions and suspension.** Logout is a hard server-side delete, not a client-side forget. A
suspension **drops every live session** for that member, so their next login answers
`403 account_suspended`; `set_verified` is a badge and deliberately leaves sessions alone
(`docs/CONTRACTS.md:338-342`) — a staff member cannot accidentally log a landlord out of the middle
of posting.

**Uploads.** Magic bytes are re-checked **after** the write, so the declared mime is never trusted;
`≤5 MB`, max 8 per listing; the DB stores a key, never a path or a host; `..`-bearing keys are
**refused**, not re-homed (`services/web/src/core/UrlBuilder.js`). A local-dev photo directory is
gitignored with a `.gitkeep` (`​.gitignore:19-21`).

**Internal routes.** `hash_equals`/`timingSafeEqual` everywhere; an absent header is 401, a wrong one
403, and an **unset secret is 503** — every service blanks the dev default when `CF_ENV=production`,
so a misconfigured production box fails closed rather than accepting the well-known dev string
(`docs/CONTRACTS.md` §8, verified per-service in [04 §4.2](04-integration-contracts.md)).

**SQL and output.** Every query in all nine services is parameterised — no string-built SQL with
user input in the repository layer of any service (`docs/CONVENTIONS.md:26-27`); HTML output is
escaped by `Template.helpers` on the Node side, `htmlspecialchars` in PHP, JSON in FastAPI.
Landlord-authored letter text is never `eval`'d or HTML-parsed, and an unknown `{token}` is left as
typed (`docs/CONTRACTS.md:600-602`).

**CSRF.** `SameSite=Lax` cookie + `X-Requested-With: fetch` on every state-changing JSON API, checked
in seven services. Lax also protects the no-JS `<form>` posts, because a cross-site form submission is
not a top-level GET navigation and so arrives cookie-less.

## 7.4 Four thin places, ranked by what they cost

**1. `acco_service` has blanket DML on six schemas — one credential, five services, one blast radius.**
`db-init.ps1:32` grants `SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA listings,
applications, chat, maintenance, staff, platform`. There is no per-service role, so a single SQL
injection anywhere in web/portal/staff/provider/chat is a platform-wide write, and one leaked password
is five services' databases. `docs/CONTRACTS.md:11` promises the `account` SELECT grant "is revoked at
integration **to make it structural**" — that integration is task **#8**, still open. Today the only
structural boundary is the `tenant_profiles`/`profile_shares` pair. Everything else is convention.

**2. `notify` and `payments` connect as the `postgres` superuser.**
`services/notify/.env:9` and `services/payments/.env:10`. These are the two services with the most
independent right to be least-privileged — one holds every member's delivery address and contact
history, the other holds the ledger and the payer records — and both use the cluster owner account,
which can `READ` every database on the box including `account`. The fix is a scoped role per database
plus the same `GRANT`s those two init scripts already issue
(`notify/scripts/db-init.mjs:114-121`, which is careful enough to give `DELETE` only on
`notify.events`). Tracked as [09-gaps-and-drift.md §8](09-gaps-and-drift.md).

**3. A public browser route is a machine edge with no token on it.**
`provider` falls back to `GET http://127.0.0.1:3020/api/listings/:id` (`MarketClient.js:246`,
`CF_WEB_INTERNAL`, and its own `.env` comment calls it "the v1 stand-in read path"). Today that route
is read-only and live-listings-only, so nothing secret leaks. The risk is *drift*: someone adds a
`?include=landlord_phone` or relaxes the status filter for an internal caller and the same URL is now
public. Either register `/internal/listings/:id` as provider's only path (which is what §8.1 designs)
or make the fallback explicit at the route, e.g. an allow-listed `X-Acting-Service`.

**4. Chat's write guard is switched off, and it is the only service that forwards a raw cookie.**
`CF_REQUIRE_CSRF_HEADER=0` (`rest.py:54-58`) while seven services require the header. SameSite=Lax is
carrying it, so it is not currently exploitable — but it is one env-var change away from a
cookie-only write path, and chat is the service whose requests are *initiated from a WebSocket
handshake* rather than a page. `POST /api/conversations` is also the one peer call authenticated by
the **end user's own forwarded cookie** (no internal surface exists on chat) — safer against
impersonation, but it means chat's authorisation is only as good as web's and portal's session cache.

## 7.5 Response headers: one service of nine

`services/web/src/middleware/SecurityHeaders.js` sets
`default-src 'self'; script-src 'self'; style-src 'self'; frame-ancestors 'self'; base-uri 'self';
form-action 'self'; object-src 'none'` plus `x-content-type-options: nosniff`,
`x-frame-options: SAMEORIGIN`, `referrer-policy: strict-origin-when-cross-origin` and
`permissions-policy: geolocation=(self), camera=(), microphone=()`.

A repo-wide search finds that middleware in **`web` only**. `portal`, `staff`, `provider`, `notify`,
`payments`, `chat` and `account` ship no CSP and no frame protection, which matters most for `staff`:
it is the internal tool that renders landlord-authored strings (titles, rejection reasons, applicant
notes) to a privileged viewer. The practical exposure is bounded by Lax + the `X-Requested-With` guard
on every write path, so this is defence-in-depth rather than a hole — but the design doc that says
"the same CSP is why the navbar is configured through `data-*` attributes" is describing a rule that
eight services do not currently enforce, so an inline handler added to a staff template would pass
review today.

The one deliberate looseness inside `web`'s policy is worth keeping in mind when the CDN arrives:
`img-src 'self' data: blob: http: https:` — images are allowed from **any** origin because listing
photos come from portal's subdomain and the `/location` page talks to the chat WS origin
(`SecurityHeaders.js:6-9`). Tightening it to a named media/CDN host is a one-line change that should
go in with the Front Door work, not after it.

## 7.6 Dev flags to turn off before production

Every one of these is *true/lenient by default* so the flows stay testable without credentials. A
production deploy that misses one is a security finding, so they belong in the runbook rather than in
nine `.env` files:

| Flag | Dev | Prod | What it costs if left on |
|---|---|---|---|
| `CF_AUTO_VERIFY_ON_REGISTER` | `true` | `false` | **registration 2FA is skipped entirely** — every account `is_verified=true` with no code |
| `CF_DEV_REVEAL_OTP` | `true` | `false` | OTP codes and reset links returned in the HTTP response |
| `CF_REQUIRE_VERIFIED_LOGIN` | absent from `.env`; code default `false` (`AuthService.php:184`) | decide explicitly | **unverified accounts can log in and transact** — the flag exists so a deployment can turn 2FA enforcement on without breaking accounts created before it |
| `CF_COOKIE_SECURE` | `false` (only `portal/.env:18` sets it; the rest default to off over http) | `true` | session cookie travels in cleartext |
| `CF_ALLOW_DEV_VERIFY_PATH` (staff) | `true` | `false` | staff can self-verify an account through the OTP path — and it currently 403s anyway, [09 §6](09-gaps-and-drift.md) |
| `CF_REQUIRE_SUBSCRIPTION` (notify) | `0` | `1` | premium channels gated only by the local entitlement row |
| `CF_AUTO_GRANT_PREMIUM` (notify) | `0` — already correct | `0` | free accounts get email/SMS |
| `CF_FIXTURES` (web) | `0` — already correct | `0` | the listing feed falls back to sample data |
| `CF_MEDIA_BACKEND` (portal) | `disk` | `blob` | photos live on one instance's filesystem and vanish on redeploy |
| `CF_PAYSTACK_SECRET_KEY` (payments) | empty ⇒ `StubGateway` | real | **a stub checkout that "pays" itself**; the stub's webhook route is mounted only while the stub is active, so this fails safe |
| `CF_INTERNAL_SECRET` | `acco-dev-secret-2026` | strong random, identical across services | every service blanks the default under `CF_ENV=production`, so this one also fails safe |

`docs/DEPLOYMENT.md:49-59` is the operational version of this list;
[08-deployment-topology.md §4](08-deployment-topology.md) is where they get checked.
