# AccoFinder — authentication and account recovery

Owned by `services/account` (PHP). It is the identity source of record: the other eight services read
`is_verified` / `is_suspended` through `GET /api/session/validate` and never write an identity row.

This is the contract for registration, verification, sign-in, forgotten passwords and password resets,
written against the code as it stands on 2026-10-26 — not as an aspiration. Where the code and this
page disagree, the code is right and this page is the bug.

Related: `docs/deploy-azure.md` §3.4–3.5 (schema and migrations), `db/migrations/2026-10-26-auth-hardening.sql`
and its `.rollback.sql`.

---

## 1. The three account states

`account.users.status` is a generated column, so it cannot disagree with the two booleans it is derived
from. There is no third `state` column to keep in step.

| `status` | means | what the service allows |
|---|---|---|
| `PENDING_VERIFICATION` | `is_verified = false` | register, resume verification, forgot/reset password; **no password sign-in** while `CF_REQUIRE_VERIFIED_LOGIN` is true |
| `ACTIVE` | verified, not suspended | everything |
| `SUSPENDED` | `is_suspended = true` | nothing; a suspension also deletes every live session at the moment it is set |

`email_verified_at` answers "when was this mailbox proved". `NULL` means *proved before the column
existed* — it is not "never", and nothing in the migration invents a date for those rows.

## 2. Endpoints

| Method and path | What it does | Failure shapes that matter |
|---|---|---|
| `POST /api/register` | Creates the member, issues a `verify_email` code (and `verify_phone` when a number was given) | `422` field errors; `409 email_taken` / `409 phone_taken` |
| `POST /api/verify` | Spends a code. On success it **mints a session** as well as verifying | `400 invalid_code`, `429 too_many_attempts` |
| `POST /api/verify/resend` | Retires the open code and sends a new one | `429 too_many_codes` with the wait in the message |
| `POST /api/login` | Password sign-in | `401 invalid_credentials`, `403 account_unverified` (+ `details.next_step`), `403 account_suspended`, `429 too_many_login_attempts` with `Retry-After` |
| `POST /api/logout` | Revokes the whole sign-in family — every session row a single sign-in minted, including a handoff ticket's session on another host | — |
| `POST /api/password/forgot` | Always the same answer; mails a link only for an eligible account | never 429 — a rate-limited caller gets the same `{ok: true}` and the throttle is logged |
| `POST /api/password/reset` | Changes the password, burns the link, revokes **every** session | `400 invalid_reset_link` (one message for all four reasons), `422` field errors |
| `POST /api/phone/otp-request` / `otp-verify` | The SMS recovery door for a member whose mailbox is unreachable | as `/api/verify` |
| `POST /api/mfa/request` / `verify` | The `login_2fa` challenge for roles in `CF_MFA_REQUIRED_ROLES` | `400 invalid_mfa_code`, `429 too_many_attempts` |
| `GET /api/session/validate` | What the other services call; carries `is_verified`, `is_suspended` | — |
| `POST /api/internal/session/exchange` | Spends a sign-in handoff ticket for the calling service, which mints its own session (`X-Internal-Token`) | `401 invalid_handoff_ticket`, `422` when the caller does not name its host, `403 bad_internal_token` |
| Pages `/login`, `/register`, `/verify`, `/forgot-password`, `/reset`, `/session-check` | The browser flows, served by this service (`templates/*.phtml`). Every successful sign-in hands off through `GET /session-check?next=…` | `/session-check` answers `302` when the session cookie arrives and an honest screen when it does not |

The paths are the ones this repository already shipped and its callers already use — the service's own
`templates/forgot.phtml` and `templates/reset.phtml`, and `apps/mobile/src/api/client.js`. The
specification names the last two `/api/auth/forgot-password` and `/api/auth/reset-password`; renaming
them would break both for no security gain, so the behaviour was implemented and the names were left
alone. That is a deviation, not an omission.

Three orderings are deliberate and easy to mistake for a bug:

- **The password is checked before the verification gate.** A wrong password on a pending account is
  `401 invalid_credentials`, not `403 account_unverified`. Otherwise the 403 would confirm the password
  was right, which is the leak the generic 401 exists to prevent.
- **A reset does not sign anybody in.** It revokes every session and returns
  `{ ok, sessions_revoked }`; the member types the new password themselves.
- **A sign-in hands off through `/session-check`, not straight to the destination.** The service can
  accept a password and the browser can still refuse the cookie that carries the session — a
  `Domain=` the address in the bar is not inside of is discarded on every site, which is what a
  deployment without one shared domain does to `cf_session`. Jumping off this host made that refusal
  invisible: the next site had no session, bounced to `/login`, and the member read the loop as a
  wrong password. `/session-check` runs on the host that minted the cookie, redirects silently when
  the session is there, and names the measured host and the measured cookie domain when it is not.
  Its `?next=` goes through the same whitelist as every other page.
- **When the destination cannot see the cookie, the redirect carries a handoff ticket.** A session
  cookie is visible to the target only if the target is this host, or the cookie carries a shared
  `Domain=` the target sits inside of. Two apps under a public suffix (`acco-account` and `acco-web`
  on `.azurewebsites.net`) fail both tests, and no cookie setting fixes that — it is the browser's
  rule, not ours. So `/session-check` appends `?signin=<64 hex>`: a one-time, host-bound,
  sixty-second ticket, stored only as its sha256 and spent by an atomic `UPDATE … RETURNING`. The
  target service redeems it over `POST /api/internal/session/exchange` and gets **its own** session
  row and token for its own host-only cookie. Both rows carry the `family_token_hash` of the
  sign-in that created them, so `POST /api/logout` on either host ends every session that sign-in
  made — otherwise logging out would leave a live credential on the other site. A member who never
  reaches the destination has left an unredeemed ticket behind, which expires on its own and is
  removed by `php src/Console.php purge-sessions`.

## 3. Codes (OTP)

- Digits never reach the database. `code_hash` is `HMAC-SHA256(CF_CODE_SECRET, user_id | purpose | digits)`
  (`src/Core/CodeHash.php`), so a table dump is not a code list and a code cannot be carried from one
  purpose to another.
- A code is spent by one atomic `UPDATE … WHERE consumed_at IS NULL`; two concurrent submissions cannot
  both succeed (test case 22 proves it at the database level, with a second connection holding the row).
- `max_attempts` is recorded per row, not read from config at verify time, so a code issued while the
  cap was 5 keeps behaving like a 5-attempt code if a later deployment lowers `CF_OTP_MAX_ATTEMPTS`.
- Reaching the cap cancels every open code for that purpose; the caller then gets `429 too_many_attempts`
  and has to ask for a new code.
- The resend cap is **per purpose**, so a member who asked for both an email and an SMS code at
  registration has not spent their email budget.
- `CF_DEV_REVEAL_OTP` is not a single switch. The digits are echoed into the response only when it is
  `true` **and** `CF_APP_ENV` is exactly `dev`. That matters because `Config::isDev()` calls anything
  other than the literal string `prod` a development box: a deployment named `production` or `staging`
  would otherwise have been one forgotten setting away from handing out live codes. There is no other
  path by which a code leaves the service except the mail or SMS transport.

A wrong code answers `That code is wrong or has expired.` — deliberately not one or the other — and adds
`N attempts left…` only while a live code still has budget to speak of. An expired or already-spent row
gets the bare sentence, because there is no remaining count to report for a code that no longer exists.

## 4. Sign-in, throttling and enumeration

- Wrong passwords are counted against `kind | subject | hashed caller address` in `account.auth_throttle`.
  The account counter stops a dictionary attack on one member; the IP counter, which is set much higher,
  stops one machine walking a list of addresses. Subject-keying first is what keeps a shared
  carrier-grade NAT address from locking a neighbourhood out.
- The throttle check runs **before** the password is verified, so a blocked caller costs the service
  nothing and the answer is `429` with `Retry-After`.
- An unknown mailbox and a wrong password return the identical `401 invalid_credentials`, and the unknown
  mailbox still runs a `password_verify()` against a fixed dummy digest so the response time does not
  answer "does this address exist?".
- A forgotten password never recreates an account: `/api/password/forgot` for an unknown address mails
  nothing and says the same thing as for a known one.

## 5. Password hashing

`CF_PASSWORD_ALGORITHM=argon2id` (the default) with `m=19456 KiB, t=2, p=1` — OWASP's floor for an
interactive login, about 50 ms per hash on the 8.4 build used here. A runtime compiled without Argon2
falls back to bcrypt at `CF_PASSWORD_COST`, and `CF_PASSWORD_ALGORITHM=bcrypt` chooses it on purpose.

- `password_verify()` reads either scheme, so switching is safe at any time.
- A digest weaker than the current scheme is rewritten **silently on the next correct login**
  (`AuthService::rehashOnLogin`). It does not touch `password_changed_at` — nobody changed anything, and
  an audit column that moves by itself teaches whoever reads it that someone's password was reset.
- The anti-downgrade guard: a build that has fallen back to bcrypt will *not* rewrite an existing
  `$argon2…` digest, because `password_needs_rehash()` calls that an upgrade when it is the opposite.
- `password_changed_at` is stamped only by a real change (a reset, or a deliberate password update).

## 6. Forgot and reset

- The token is 32 random bytes, hex; only `sha256(token)` is stored. Raw tokens appear in no log line.
- TTL is `CF_RESET_TTL_MINUTES` (twenty minutes by default), and issuing a newer link retires the open
  ones, so an inbox does not accumulate working credentials.
- The link is built from `CF_PUBLIC_URL` and nothing else — never the `Host` header, never a
  user-supplied redirect: `CF_PUBLIC_URL/reset?token=…`. Because it is a query string, the token is
  visible to browser history and any proxy in front of the app; that is the accepted cost of a
  one-purpose link, and it is why the link is single-use, short-lived and revoked-with-everything.
- Password change, link burn and session revocation happen in one transaction, so a concurrent second
  submission of the same link cannot also succeed.
- `CF_RESET_MAX_ATTEMPTS` counts submissions of a *real* link with an unusable new password; guessing a
  256-bit token is not what it guards.
- A pending (unverified) account may reset its password — and is then still pending. The reset response
  carries `verification_required: true` and a `next_step` naming the doors that finish verification, so
  recovery cannot become a way around the email gate.
- The member is mailed that their password changed. The mail transport is `CF_MAIL_TRANSPORT`; if that
  send fails the reset still stands (the password is already changed and the sessions already gone) and
  the failure is logged, never silenced.

## 7. Clients

- **Browser:** `/login` and `/register` are the account service's own pages; a `403 account_unverified`
  or a `409 *_taken` is answered with the door that exists (`/verify`, prefilled, or sign-in), not a dead
  end. `/verify` resends with the cooldown and the attempt count shown.
- **Mobile (Expo, `apps/mobile`):** `auth/login.js`, `auth/register.js` and `auth/verify.js` cover
  sign-in, the `email_taken` / `phone_taken` recovery and the code entry. **There is no in-app password
  reset screen yet**, so a member on the phone opens the emailed link in the system browser, which lands
  on the web `/reset` page. A universal/app link for the phone is not configured and not claimed.

## 8. Environment keys

Values below are placeholders; the real ones live in `services/account/.env` (dev) and in the app
settings (deployed). `Config::get()` prefers a process environment variable over the `.env` file.

| Key | Default | Notes |
|---|---|---|
| `CF_CODE_SECRET` | — (required) | `openssl rand -hex 32`. Without it every code endpoint answers `500 code_secret_not_configured`. Rotating it invalidates open codes; it touches no password and no session. |
| `CF_PASSWORD_ALGORITHM` | `argon2id` | `bcrypt` selects the fallback explicitly. |
| `CF_ARGON2_MEMORY_KIB` / `_TIME_COST` / `_THREADS` | `19456` / `2` / `1` | Floored in code at 1024 / 1 / 1. Raise as hardware allows. |
| `CF_PASSWORD_COST` | `10` | bcrypt only; clamped to 4–15. |
| `CF_OTP_TTL_MINUTES` / `CF_OTP_MAX_ATTEMPTS` | `10` / `5` | Per code row, recorded at issue time. |
| `CF_OTP_RESEND_WINDOW_SECONDS` / `CF_OTP_MAX_PER_WINDOW` | `60` / `3` | Counted per purpose. |
| `CF_RESET_TTL_MINUTES` / `CF_RESET_MAX_ATTEMPTS` | `20` / `5` | |
| `CF_REQUIRE_VERIFIED_LOGIN` | `true` | The answer to a missing setting is "verify first". |
| `CF_AUTO_VERIFY_ON_REGISTER` | `false` | The separate, deliberate escape hatch. Never set it in a deployed environment. |
| `CF_DEV_REVEAL_OTP` | `false` | Needs `CF_APP_ENV=dev` as well; ignored on every other environment. |
| `CF_LOGIN_MAX_ATTEMPTS` / `CF_LOGIN_IP_MAX_ATTEMPTS` | `10` / `30` | |
| `CF_LOGIN_WINDOW_MINUTES` / `CF_LOGIN_BLOCK_MINUTES` | `15` / `15` | |
| `CF_SIGNUP_IP_MAX` / `CF_SIGNUP_WINDOW_MINUTES` / `CF_SIGNUP_BLOCK_MINUTES` | `12` / `60` / `30` | The registration door. Twelve accounts per address per hour, then a thirty-minute wait answered as `429 too_many_signups` with `retry_after`. Sign-up is anonymous, costs a deliberately expensive password hash (Argon2id at 19 MiB and two passes where the build has it, bcrypt where it does not), and spends a mail — and a phone's SMS when one was given — per success, so it needed the same counter sign-in has. The bucket is `signup\|address\|<sha256[0:32]>`: an address is personal information and this table is read by support. A request that names no address writes no bucket, which is why a development proxy that never sets `X-Forwarded-For` cannot lock the platform out of its own form. |
| `CF_PUBLIC_URL` | `http://account.accofinder.test` | The only base used for verification and reset links. |
| `CF_MFA_REQUIRED_ROLES` | `landlord` | Empty means no role is challenged. |
| `CF_SIGNIN_TICKET_TTL_SECONDS` | `60` | How long a handoff ticket stays redeemable. Floored at 10 s. A redirect, not a login link — raise it only if a member's browser is slower than that. |
| `CF_COOKIE_DOMAIN` | `.accofinder.test` | Attached to `cf_session` only when the responding host is inside it (RFC 6265 §5.2.3). On `*.azurewebsites.net` the browser would discard such a cookie, so the service writes it host-only and uses the handoff ticket instead. |

## 9. Database

`db/schema.sql`, `db/migrations/2026-10-26-auth-hardening.sql` and
`db/migrations/2026-10-27-signin-handoff.sql` describe **the same shape**, and that is a promise, not a
coincidence: a fresh install and a migrated one must not drift. Both migrations are
`IF [NOT] EXISTS`-tolerant throughout, so running them on a database the current schema built is a
no-op rather than an error. `services/account/tests/run.php` replays all three files on every run, so a
green suite is also proof they still agree.

Both migrations are applied to the dev database. **Neither** the handoff migration nor the code that
needs it is applied to Azure. There the order matters: apply `2026-10-27-signin-handoff.sql` **before**
deploying the image that mints tickets, because a cross-host sign-in INSERTs into `account.signin_tickets`
and, without the table, that sign-in fails rather than degrades.

`account.auth_throttle` and `account.signin_tickets` need their own grants because each migration
creates its table after `tools/db-apply.js` has run its grant pass, and `GRANT … ON ALL TABLES` only
covers what exists at that moment. Getting this wrong is not a 500 in a corner of the app: the login
route dies with `permission denied` on its first wrong password, and the first cross-host sign-in dies
on its first ticket INSERT. `services/account` connects as `acco_owner`, locally and on Azure, so both
files grant it the write privileges and give `acco_service` the read. `run.php` checks those grants on
every run, and refuses a run over a database with no `account.signin_tickets` at all rather than
reporting a privilege that was never grantable.

Rolling back: revert the deployment **first**, then run the matching rollback file, and re-run the
duplicate-mailbox probe immediately before the auth-hardening one. The reasons are in the headers of
`db/migrations/2026-10-26-auth-hardening.rollback.sql` and
`db/migrations/2026-10-27-signin-handoff.rollback.sql`.

## 10. Tests

There is no PHP test framework in this repository and no composer to fetch one, so the suite is three
files under `services/account/tests/` (`run.php`, `harness.php`, `cases.php`) with no dependencies. It
runs only against a throwaway database:

```
php -d extension_dir=<php ext dir> -d extension=pdo_pgsql -d extension=pgsql \
    -d extension=openssl -d extension=curl -d memory_limit=512M services/account/tests/run.php
```

- It refuses if any `CF_DB_*` is set in the shell (those would override `.env` and steer the run at real
  data), requires a loopback `CF_DB_HOST`, and after connecting asks the server for
  `current_database()` and `host(inet_server_addr())` and requires `accofinder_authtest` on `127.0.0.1`.
- It rebuilds the DDL from `db/schema.sql` + **both migrations** on every run (`--keep` to reuse), so a
  green result is a statement about a fresh install, not about a fixture left over from an earlier edit —
  and it is the check that the three files still describe one shape.
- 30 cases: the 22 numbered items of §13 of the specification, plus the Argon2id condition, the SMS
  recovery path, the two-setting guard on `CF_DEV_REVEAL_OTP`, the forged or stale MFA challenge handle,
  the `/session-check` refusal screen, the landlord `CF_MFA_REQUIRED_ROLES` door, and the sign-in handoff
  ticket — the mint, the redeem, the second redeem, the wrong audience, and the family logout. The screen
  cases go through a real `Request` over the shipped `templates/` directory, so they measure what a member
  sees rather than a stand-in, and the handoff case drives `PageController` and `InternalController` the
  way the two deployment hosts do: with `CF_PLATFORM_URL` pointed at a host no cookie can ever reach.
- The rehearsal of the migration and rollback over a seeded, old-shape database is
  `.scratch/acco-rollback-rehearsal.php --from=<old schema.sql>` (outside the repository).


## 11. Sign-out, and the page a member lands on

Sign-out is the one flow where a failure must never be shown as a wall. A member who asks to leave their
session is asking for the sign-in page, and an outage on the identity service used to answer them with
"Something went wrong / HTTP 500 / server_error" on `/login` — because `POST /api/logout` threw when it
could not delete the row, and the page it then redirected to threw while resolving the same cookie.

Three rules hold it open now, and each is in the file that enforces it:

- `AuthService::logout()` expires the cookie even when the session store cannot be reached. It returns
  `revoked: false` and logs the failure, because the row that survives is unreachable to that cookie
  anyway, while a member left on an error page keeps a live session in the browser.
- `PageController::baseVars()` reads identity through `AuthService::authenticateForPage()`, which turns
  a store failure into "nobody is signed in" for **HTML pages only**. `/api/*` still fails truthfully: a
  peer service that read "no user" out of an outage would sign the whole estate out on a network blip.
- `POST /logout` and `GET /logout` exist and answer `302 /login` with the expired cookie. Before them a
  "Log out" link aimed at this host fell through to the 404 screen, which is the same dead end wearing a
  different number. GET is accepted because the route revokes only the caller's own session, so there is
  no cross-site state for a CSRF guard to protect (the guard in `Core/App.php` covers `/api/*`).

The browser side of that button lives in `shared/ui/navbar.js` and had two defects of its own; they are
recorded under **UI** in `docs/CONVENTIONS.md`.

### The dev-box symptom worth recognising

`GET /healthz` answering `"database": "unreachable"` on a machine where Postgres is running normally
usually means PHP has no driver, not that the server is down. `Core/Database.php` now checks
`PDO::getAvailableDrivers()` first so the log line says which:

```
[account] ERROR health probe: database unreachable — PHP has no pdo_pgsql driver, so no Postgres host is
reachable from this process. Start the dev server with -d extension_dir=<php ext dir>
-d extension=php_pdo_pgsql.dll (loaded drivers: none).
```

The cause is the command line, never the database: `php -S` started without `-d extension_dir=…` looks
for the extension DLLs in the wrong directory and loads none, so every page that reads identity 500s. §10
above has the flag set that works, and `tools/phone-preview.ps1` builds the same arguments.
