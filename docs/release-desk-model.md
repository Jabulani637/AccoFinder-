# The desk-model release — database, permissions, routes, settings, order, rollback

**What this file is.** `docs/roles-applications-contracts-brief.md` explains *why* the platform works this way now:
one plain account, independent grants for the host and provider desks, Operations as the single back office, the
second factor at the Host Portal's door. `docs/deploy-azure.md` §11N and §11O are the running log of building it and
what was measured on the day. This file is the third thing: the document someone deploys from. It lists what changed,
in the order the changes have to happen, what to set, how to prove each step landed, and how to take one application
back down without taking the others with it.

**Scope.** Everything here is *local only*. Eight commits now sit on top of the six that were already
ahead of `origin/main`, carrying 146 paths — 92 modified, 39 new, 15 deleted. Nothing has been pushed, no production
migration has run, no app setting has been touched, no Azure service has been restarted. §11 of this file is that
commit set as it was proposed and as it ran; pushing it and running §8's deploy order each need their own word in
chat.

---

## 1. Database changes

### 1.1 The three migrations, in execution order

| # | file | what it makes | safe to re-run |
| --- | --- | --- | --- |
| 1 | `db/migrations/2026-12-15-role-grants.sql` | `account.users.can_host`, `.can_provider`, `.last_desk`; `account.role_application`; `maintenance.contract`; `property_id`/`contract_id`/`source`/`raised_by` on `maintenance.service_request` + `service_request_has_a_place`; the grandfathering of every existing landlord and provider into approved applications | yes — every statement is `IF [NOT] EXISTS`-tolerant, the two backfills are `ON CONFLICT DO NOTHING` |
| 2 | `db/migrations/2026-12-16-desk-sync.sql` | `ops.desk_sync` and its partial due-index | yes — `CREATE TABLE IF NOT EXISTS`, and the index the same |
| 3 | `db/migrations/2026-12-16-host-step-up.sql` | `account.sessions.mfa_verified_at` | yes — a single `ADD COLUMN IF NOT EXISTS`, nothing backfilled |

The order is a dependency, not a preference. (2) and (3) both assume (1) exists: the outbox keys on
`role_application.id`, and the step-up column sits on a sessions table whose schema (1) already widened. Within
(1), the grandfathering block runs last, after the grant columns exist, because it is the block that writes them.

File 3 deliberately contains **no GRANT**. `acco_service` — the role every Node desk connects as — must not be able to
write `mfa_verified_at`, because that column is a credential: a desk that can set it is a desk that can declare
somebody passed a second factor. `services/account` connects as `acco_owner` and needs nothing more.
`2026-12-15-role-grants.sql`, by contrast, grants `acco_service` UPDATE on exactly three columns of `account.users`
(`can_host`, `can_provider`, `last_desk`), which are facts a desk may read and never facts it may assert.

### 1.2 Reconciling a database against them — measured on the dev box, 2026-12-16

`accofinder` on `127.0.0.1:5433`, read as `postgres` (the login `tools/db-apply.js` uses):

- `account.users.can_host` / `.can_provider` — present, `NOT NULL DEFAULT false`
- `account.users.last_desk` — present, `NOT NULL DEFAULT 'web'`, CHECK `('web','portal','provider','ops','staff')`
- `account.sessions.mfa_verified_at` — present, nullable, no default, no index (nothing searches on it)
- `account.role_application` — present, unique `(user_id, kind)`, both queue indexes
- `maintenance.contract` — present, `decision_note` included, `contract_one_active` partial unique index plus the two
  read indexes
- `maintenance.service_request` — all four new columns, `source NOT NULL DEFAULT 'tenant_report'`,
  constraint `service_request_has_a_place` = `CHECK (tenant_id IS NOT NULL OR property_id IS NOT NULL)`
- `ops.desk_sync` — present, owner `postgres`, three CHECK constraints, `desk_sync_due_idx`, and 4 rows left from
  the §6 demonstrations
- `account.role_application_id_seq`, `maintenance.contract_id_seq` — exist (identity columns take the
  `<table>_<column>_seq` name, which is what the migration's `GRANT USAGE, SELECT` says) and `acco_service` holds
  USAGE on both, so an application row is insertable by the app role and not only by the owner
- privileges as expected: `acco_service` INSERT/SELECT on `ops.desk_sync` = true, on `account.role_application` =
  true; `acco_service` UPDATE on `account.sessions` = **false**; `acco_owner` UPDATE on `account.sessions` = true

All nine new indexes were found by name. `node tools/db-apply.js --check` reports every schema at 0 missing.

### 1.3 The false negative that cost an hour, so use this recipe instead

Reading `information_schema.tables` **as an application role** hides a table it was never granted. Run as
`acco_owner`, the same query that found `account.role_application` answered that `ops.desk_sync` did not exist — a
missing migration that was really a privilege effect, since `2026-12-16-desk-sync.sql` grants the table to
`acco_service` and to nobody else. Reconcile as the role that applied the migration (`postgres` locally,
`acco_admin` on Azure), or go through `pg_class` and `has_*_privilege()`, which answer about every object regardless of
who can see it. `tools/db-apply.js --check` already does the right thing, because it connects as the migrating role;
when it disagrees with a hand-written `information_schema` query, it is the hand-written query that is wrong.

### 1.4 Rollback

```sql
ALTER TABLE account.sessions DROP COLUMN IF EXISTS mfa_verified_at;   -- 3
DROP TABLE IF EXISTS ops.desk_sync;                                    -- 2
DROP TABLE IF EXISTS maintenance.contract;                             -- 1, in this order
ALTER TABLE maintenance.service_request DROP CONSTRAINT IF EXISTS service_request_has_a_place;
ALTER TABLE maintenance.service_request DROP COLUMN IF EXISTS raised_by,
  DROP COLUMN IF EXISTS source, DROP COLUMN IF EXISTS contract_id, DROP COLUMN IF EXISTS property_id;
DROP TABLE IF EXISTS account.role_application;
ALTER TABLE account.users DROP COLUMN IF EXISTS last_desk, DROP COLUMN IF EXISTS can_provider,
  DROP COLUMN IF EXISTS can_host;
```

Code first, schema second, and never both ways at once: an app that writes `mfa_verified_at` against a database that
dropped the column fails at every step-up confirmation, while the reverse (column present, code absent) is inert.
The grant columns have no rollback that matters — `account.users.role` was never removed, so the pre-release reading
of every desk still answers correctly after they go. Nothing in this release deletes member data, so no rollback needs
to restore any.

---

## 2. Permission changes

Three rules cover the whole release, and each desk implements one of them rather than all three:

1. **A desk is a grant, not a word.** `account.users.role` remains as a compatibility mirror and may not override
   `can_host` / `can_provider` anywhere. `User::capabilities()` (PHP) and `capabilities()` (Node, seven copies) fold
   the grant list into the identity payload; the role mirror only adds a capability when the payload carries no
   `capabilities` key at all, which is the arm that keeps an older account service from reading as "lost their desk".
2. **Operations is the only back office.** The moderation queue, the member register, the provider board and the
   audit log live there, behind two tiers: `board` (read) for anything a reviewer needs in order to answer a ticket,
   `admin` (write) for the decisions that change who somebody is. Staff keeps the intake half of its job and answers
   nothing administrative any more — not even by proxy: `requireAdminApi()` was deleted with the last raw
   `user.role !== 'admin'` comparison it held.
3. **The host factor is asked at the desk's door.** Sign-in asks for a second factor only where the member turned one
   on for their own account (`account.user_mfa.is_enabled`, a preference). The `host` grant is asked at the Host
   Portal boundary, once per session, and again within `CF_STEP_UP_FRESH_MINUTES` for the routes that destroy
   something.

### 2.1 What answering the grant rather than the mirror changes for a real account

| account | before | now |
| --- | --- | --- |
| approved to host after signing up (mirror says `seeker`) | met an OTP at sign-in only if the word happened to be `landlord`; never met one for the desk | signs in on the password, meets the code at `/mfa/step-up` the first time a protected Host Portal page is asked for |
| landlord whose `host` grant was withdrawn | kept being asked for a code at sign-in (the word survived), and kept the desk wherever a gate read the word | closes on the next grant read; the other desks are untouched |
| seeker + host + provider at once | one desk won, because `role` holds one word | three desks, independently; saved properties and fault tracking follow `canTrack()`, which is deliberately wider than `countsAsDemand()` so back-office reads cannot inflate demand statistics |
| a reviewer's `set-role` click | the platform's way of moving a desk | the admin-tier way of changing the *label*; the desk itself only moves with a grant decision on `/admin/applications` |

---

## 3. API changes

### 3.1 account (PHP) — additive

| route | direction | notes |
| --- | --- | --- |
| `GET /mfa/step-up` | new page | the code screen. Takes `?next=` (the page being guarded) and `?again=1` (sensitive arm). Refuses a `next` that names the step-up page itself, so the chain cannot restart |
| `POST /api/mfa/step-up/request` | new | sends the code on the channel the member chooses (`email`, or `sms` only where the account holds a phone). Drawing the screen sends nothing |
| `POST /api/mfa/step-up` | new | redeems a `login_2fa` code, stamps the marker on the session **and its family**, returns `{verified_at}` |
| `GET /api/internal/session/step-up` | new, `X-Internal-Token` | `{required, verified_at, fresh}` — `required` is the `host` grant re-read at that instant. A desk never caches this one |
| `POST /api/login` | changed | no longer consults the legacy role→factor table. A member with the desk and no personal factor signs in on the password and gets a cookie |
| `GET /api/internal/session` | widened | the identity payload now carries `capabilities`; the `role` key stays |
| `POST /api/applications/:kind`, `GET /api/applications[/:kind]`, `POST /api/applications/:kind/withdraw`, `GET /api/applications/:kind/document` | earlier in this release | the member's side of a grant: submit, read, pull back, re-read one's own document |
| `GET /api/internal/applications[/:id][/document]`, `POST /api/internal/applications/:id/decide`, `GET /api/internal/users/:user_id/applications` | earlier in this release | the queue Operations drives; `decide` is where the grant and the outbox intent are written |
| `GET /api/internal/users` with `capability=` beside `role=` | earlier in this release | the directory answers the desk question and the label question separately, and neither answer is a guess |

### 3.2 ops (Node) — four surfaces arrived

Pages `/admin/users`, `/admin/users/:id`, `/admin/review`, `/admin/review/:id`, `/admin/providers`,
`/admin/providers/:user_id`, `/admin/audit`, and the same eight as `/api/admin/...`. Reads take `boardPage`/`boardApi`;
identity-changing writes take `adminPage`/`adminApi` plus `formCsrf()` (an Origin/Referer proof). `/admin/applications/:id/decide`
now also records the outbox intent, and `/admin/applications/:id/sync` is the manual retry for a decision that did not
reach the peer desk.

### 3.3 provider (Node)

`POST /internal/provider-profiles/:user_id/publication` (§6 — publish or hide a directory profile from a reviewer's
decision, seeding the verified state), `POST /internal/provider-profiles/:user_id/verification` (the board's own
toggle), `GET /internal/provider-profiles/:user_id` (the read-back the retry panel uses), and the contract set
`GET|POST /internal/contracts`, `GET /internal/contracts/:id`, `GET /internal/contracts/:id/jobs`. A revoked
provider leaves the directory.

### 3.4 portal (Node)

`GET /internal/listings…` gained nothing new; what changed is what the desk *sends*: an internal transition actor now
carries `capabilities: ['staff']` beside `role: 'staff'`, because the rules downstream ask the capability question.
Every guarded host page and API route now runs the host gate **and** the step-up gate.

### 3.5 staff, notify, payments, web

Staff removed thirteen API lines and six pages (they are redirects now, §4), and moved `/api/events` to
`EventsController`, which compares `X-Internal-Token` itself — a machine consumer has no cookie to send. notify,
payments and web now decide from the payload's capabilities: notify's owner gate, payments' billing and checkout
reads, web's host search. No route was added or removed on those three.

---

## 4. Route changes and redirects

### 4.1 301 — the page still exists, somewhere else

| old staff URL | Operations target |
| --- | --- |
| `GET /review` | `/admin/review` |
| `GET /review/:id` | `/admin/review/:id` |
| `GET /users` | `/admin/users` |
| `GET /users/:id` | `/admin/users/:id` |
| `GET /providers` | `/admin/providers` |
| `GET /audit` | `/admin/audit` |
| `GET /api/review-queue` | `/api/admin/review` |
| `GET /api/review/:id` | `/api/admin/review/:id` |
| `GET /api/users` | `/api/admin/users` |
| `GET /api/users/:id` | `/api/admin/users/:id` |
| `GET /api/provider-queue` | `/api/admin/providers` |
| `GET /api/providers/:user_id` | `/api/admin/providers/:user_id` |
| `GET /api/audit` | `/api/admin/audit` |

Six pages, seven reads, each with the **query string copied byte for byte** from the caller's own `originalUrl` — not
re-serialised from `req.query`, because `?status=submitted&q=clare` *is* the reviewer's work list and a re-encode
would reorder keys and re-quote the phrase. `Cache-Control: no-store` rides along: the mapping is permanent, the URL
being redirected carries a staff member's search phrase, and a shared browser must not hold that for the next person
who opens the desk. The redirect handlers carry no session gate on purpose — a 301 discloses no member data, and
Operations applies its own two-tier check on arrival, which is what actually guards the row.

### 4.2 410 — the action moved, and a redirect would lie

`POST /api/review/:listing_id`, `/api/users/:id/suspend`, `/unsuspend`, `/verify`, `/unverify`, `/set-role`,
`/api/providers/:user_id/verify`. A 301 on a write is a trap: most clients turn it into a GET, so a reviewer's
approve click would read as "nothing happened" while the decision it thought it made was never sent. Each one answers
`gone` with the Operations endpoint in the body and `moved_to` in the payload.

### 4.3 What did not move

`/`, `/listings`, `/maintenance`, `/accommodations` and `/api/events` stay on staff. The outbox URL in particular is a
machine consumer's address and is not ours to move.

### 4.4 Navigation

`shared/ui/navbar.js` now builds a bar from two sources: the desk's own role row, **plus** the doors that a platform
grant opens (`doors.staff`, `doors.admin` → the four `/admin/*` tabs). The staff bar points at Operations for the moved
pages using `{ops}`, resolved from the `data-ops-url` the staff header prints, so a tab names the console that answers
the URL. On ops, the property team's page is now labelled **Team** — "Staff" is the name of the grant, and it was about
to collide with the old desk's name a second time. A member carrying none of the desk words used to get an empty bar;
they get Dashboard, which is a page they can reach.

---

## 5. Environment variables

### 5.1 Added

| name | desk | shape | default | what it changes |
| --- | --- | --- | --- | --- |
| `CF_STEP_UP_FRESH_MINUTES` | account | integer minutes, floor 60 s however written | `15` | how recent the session's answer has to be for a destructive host action. Ordinary pages accept any answer the session holds |
| `CF_OPS` | staff | origin, no trailing slash | `http://ops.accofinder.test` | the only place a moved URL is written: the 301 targets and the four admin tabs. Nothing on staff *calls* ops, so a wrong value shows up as a redirect to the wrong host, not a failure |
| `CF_OPS_BOARD_CAPABILITIES` | ops | comma list | `staff,admin` | the read tier |
| `CF_OPS_ADMIN_CAPABILITIES` | ops | comma list | `admin` | the write tier; clearing it closes the tier, and the code does **not** fall back to the role word when it is empty |
| `CF_OPS_BOARD_ROLES`, `CF_OPS_ADMIN_ROLES` | ops | comma list | same as above | the compatibility arm, used only when an identity payload carries no `capabilities` key |
| `CF_DESK_SYNC_INTERVAL_MS` | ops | integer ms, `0` = off | `60000` | the outbox drain timer. `0` leaves the queue to the retry button |
| `CF_DESK_SYNC_BATCH` | ops | 1..50 | `10` | rows per sweep |
| `CF_DESK_SYNC_MAX_ATTEMPTS` | ops | integer ≥ 1 | `12` | the give-up ceiling. At the limit a row reads `failed` on the queue rather than being deleted |

### 5.2 Retired

`CF_MFA_REQUIRED_ROLES` (account) — the setting that keyed a code to the word `landlord`. Nothing reads it; it was
dropped from `services/account/.env.sample` with a comment saying so, because leaving a dead knob in a sample file is
how it survives the migration and gets tuned by someone who believes it does something.

### 5.3 Unchanged, but load-bearing for this release

`CF_INTERNAL_SECRET` (portal↔account step-up read, ops↔provider publication), `CF_COOKIE_DOMAIN`, `CF_ACCOUNT_API`
(portal → account), `CF_PROVIDER_INTERNAL` (ops → provider), `CF_SESSION_CACHE_MS` (the 60 s identity cache that
bounds how fast a revocation lands on a *page read*), and the database settings, which need nothing new: the release
adds columns to schemas every desk already reaches.

---

## 6. Required production configuration

Names and shapes only; values live in the App Service configuration or the secret store, never in a file here.

1. **Migrating role.** The three files must be applied by a role that owns the tables — on this estate that is
   `acco_admin` (`docs/deploy-azure.md` stage 3.4), the same one `tools/db-apply.js` uses with
   `CF_MIGRATE_DB_USER` / `CF_MIGRATE_DB_PASSWORD`, `--allow-remote`, and `--file` one migration at a time. Running
   them as `acco_service` fails on the first `GRANT` and, worse, would leave a table the app role owns.
2. **Existing app settings that must already be right**, because this release now *depends* on them where it did not
   before: `CF_PROVIDER_INTERNAL` and `CF_ACCOUNT_INTERNAL` on ops (loopback or the internal hostname, never the
   public origin, or a peer call goes out through the firewall and back), `CF_ACCOUNT_API` on portal, and
   `CF_INTERNAL_SECRET` identical on account, portal, ops and provider. A mismatch on the last one is the quiet
   failure mode: the step-up read answers 401, the gate fails closed, and every host page 302s to a code screen that
   a member can never pass.
3. **`CF_OPS` on the staff app** must be the public https origin (`https://ops.accofinder.com`) in production. On the
   dev box it is a `.test` host; §11M is the precedent for what a development hostname in a production setting costs.
4. **Pipelines.** `.github/workflows/` carries the per-service deploy files from the earlier stages of this release
   (`ops.yml` is new); the OIDC trusts and the ACR pull were verified in stage 7. A push to `main` deploys, so the
   push itself is the production gate — see §11.
5. **No new secrets** are required by this release. It adds columns, endpoints and settings, not credentials.

---

## 7. How it was verified locally

### 7.1 Suites, run 2026-12-16 against this working tree

| suite | result |
| --- | --- |
| `services/account` PHP | **36 passed, 0 failed** in 59.2 s, 1 651 queries (database `accofinder_authtest`) |
| `services/portal` | **491 passed, 0 failed** in 12.7 s |
| `services/ops` | **186 passed, 0 failed** |
| `services/payments` | **189 passed, 0 failed** |
| `services/provider` | **114 passed, 0 failed** |
| `services/notify` | **42 passed, 0 failed** |
| `services/staff` | **39 passed, 0 failed** |
| `services/web` | 417 tests, **394 passed, 23 failed** |

Every Node suite was run with `--test-concurrency=1`; a parallel run on this machine exhausts commit charge and
reports whole files as failing, which is a Windows measurement artefact and not a code result. The 23 web failures are
the set already tracked as #63 — same count, same names, pre-existing at `HEAD` before this work began. Nothing here
introduced them and nothing here hides them.

### 7.2 The path walked on running desks, not in a harness

A shadow Host Portal on `127.0.0.1:3199` and a shadow account server on `127.0.0.1:8009` (console mail/SMS transports,
`CF_DEV_REVEAL_OTP=true`, `CF_SESSION_CACHE_MS=0` on a second portal at `:3198` to separate caching from policy),
driven with a real session and no test framing. Measured, in order:

- ordinary sign-in for a member with no desk and no personal factor: cookie minted, no code asked.
- the same account approved to host **between** sign-ins: meets nothing at the sign-in, and `GET /properties` answers
  `302 /mfa/step-up?next=…` — the first protected page is met by the step, not by the desk.
- the screen leaks nothing: the mailbox is masked to `ca…@accofinder.test`, no full address, no local part, no token in
  the body; drawing the page sends no mail at all (mailer count does not move); the SMS branch is absent for an account
  with no phone and present once one is on the row — and the text is genuinely sent when pressed.
- after the code: `302` to the page first asked for, no second challenge; a re-draw stays open; the sensitive arm
  (`?again=1`) opens again on the same session and names itself as the second ask.
- a destructive form without the fresh answer returns `303 …/mfa/step-up?next=…&again=1` **and deletes nothing**
  (`listings.bed` 2 → 2 across the attempt).
- revocation: withdraw the `host` grant and `/properties` closes — with the 60 s identity cache it closes at t+70 s
  (200 at t+0 and t+20); with `CF_SESSION_CACHE_MS=0` it closes at t+0. Reading a member's own dashboard is unaffected
  either way, and the other desks keep working.

### 7.3 The bug the walk found, which the suite did not

`AuthService::confirmStepUp()` stamped the answer by calling `UserMfaRepository::markVerified()`, which sets
`is_enabled = true` on both its insert and its update arm. `requiresMfa()` is `is_enabled || required_for_roles != '{}'`.
So answering the desk's challenge *turned on an account-level factor*, and the member's very next `POST /api/login`
answered `challenge_required: true` with no cookie — the sign-in was now blocked by exactly the mechanism this task
exists to unblock. The PHP case passed because it asserted the marker's life on the session, never a second sign-in
after it. Fixed by `UserMfaRepository::markStepUpVerified()` (insert with `is_enabled = false`, and the UPDATE arm
omits `is_enabled` entirely, so answering at the desk cannot edit the preference); case 35 now signs the member in
again and asserts `challenge_required === false`, a minted cookie, a fresh family with no answer on it,
`is_enabled === false`, `required_for_roles === []`, and `last_verified_at` still recorded — the desk ask is not
supposed to be invisible to the member's own security page, only to their sign-in.

**Lesson for anyone extending this:** the two "verified" timestamps mean different things. `account.user_mfa` is the
member's preference and their history; `account.sessions.mfa_verified_at` is this sign-in's answer. Nothing that
answers a desk challenge may write the first.

### 7.4 The dead button the release found next to it

The screen offered `Text it to my phone instead` whenever `account.users.phone` was set. It never asked whether the
deployment can send a text. `requestMfaChallenge()` does not *refuse* an SMS request when the channel is closed — it
answers `channel: 'email'` and posts to the mailbox. Production runs `CF_MFA_SMS_ENABLED=false` with
`CF_SMS_TRANSPORT=console` (`docs/test-urls.md` §6), so from the day this release ships, every host with a phone number
on their account would have pressed a button that promised a text, quietly received an email, and been told the code was
on its way to their handset. Fixed in this pass: `AuthService::smsChannelOpen()` asks the phone column *and* the same
OR the sender uses (`user_mfa.backup_sms_enabled || CF_MFA_SMS_ENABLED`), `PageController::stepUpForm()` renders the arm
from that, and the case asserts both states — offered with the switch on, absent with it off, mailbox copy unchanged
either way, and the service still re-routes rather than throwing (which is exactly why the page has to be the one that
tells the truth).

Nobody was locked out by the old behaviour — email was always the other arm — so this is a correctness fix, not a
blocking one, and it holds no position in the deploy order.

### 7.5 The same path walked in a browser, and the revocation clock measured

§7.2 walked the path with scripts. This is the identical path driven through a real browser against three throwaway
desks on this machine (`127.0.0.1:8014` account with `CF_MFA_SMS_ENABLED=false`, `:8015` the same with it true, `:3211`
portal — ports rather than `.test` hostnames so the shared `:80` router and the running desks are never touched). The
long record is `docs/deploy-azure.md` §11Q; the two numbers worth having in a release document are these:

- **Revocation is bounded by one identity-cache TTL, not by one request.** `can_host=false` written at 20:50:40;
  `/properties` answered 200 at +14/+19/+24 s and 403 at +100/+104/+109 s. Same session throughout: portal `/api/me`
  stayed 200 with `capabilities: []`, and the account desk's `/api/me` on the other port reported the member verified and
  unsuspended. A host whose grant is withdrawn loses the host desk within `CF_SESSION_CACHE_MS` (60 000), not the moment
  the row changes — which is why §8's order puts ops (the desk that withdraws grants) last: an operator who revokes and
  immediately tests sees the old answer for up to a minute, and that is expected, not a failed deploy.
- **Multi-grant personal data is present and unchanged.** Per member: #3 keeps 1 property, 2 host-raised jobs, 1
  contract and 4 allocations; #54 (`role='provider'`, host grant only) keeps 3 saved listings, 2 views and 1
  application; #19 (both grants) keeps its provider profile and its desk application. Totals across the development
  database: 21 saved rows, 21 view rows, 3 applications, 6 provider profiles, 3 jobs raised, 2 contracts, 4 allocations,
  27 role applications. `role IN ('landlord','provider')` with no matching grant counts **zero**; the one live
  disagreement runs the other way, and the grant won on the wire while the rows stayed put.

The walk's member row and every harness under `.scratch/` were removed afterwards; the personal-data counts above were
re-read after that deletion and moved only in `users`, `can_host` and the single `seeker_with_host` row the walk created.

---

## 8. Deployment order, one application at a time

Each step is a publish plus a health check. Serialise them: §11J measured ten zip deploys competing for one shared
B1 core, which is how a deploy that succeeds in isolation ends in a timeout.

| # | what | why here | health check that must pass before the next step |
| --- | --- | --- | --- |
| 0 | snapshot the database | the only irreversible part of a release is data | backup exists and its size is plausible |
| 1 | `2026-12-15-role-grants.sql` | everything else reads these columns | `SELECT can_host, can_provider, last_desk FROM account.users LIMIT 1` answers; the grandfathered counts match the live landlord/provider counts |
| 2 | `2026-12-16-desk-sync.sql` | ops' outbox | `SELECT count(*) FROM ops.desk_sync` answers 0 |
| 3 | `2026-12-16-host-step-up.sql` | the session marker | `SELECT mfa_verified_at FROM account.sessions LIMIT 1` answers; no live session changes behaviour |
| 4 | **account** | the payload gains `capabilities`, the step-up endpoints appear | `/api/health` green; sign in as a plain member and as a landlord; `GET /api/internal/session/step-up` with a bad token answers 401, not 500 |
| 5 | **provider** | ops is about to call its publication endpoint | `/healthz` green; `GET /internal/providers` answers with the token header |
| 6 | **portal** | it is the desk that *asks*; it needs account (4) already serving `/api/internal/session/step-up` | `/healthz` green; a host session reaches `/properties` and is met by `/mfa/step-up`, then passes |
| 7 | **ops** | the back office, dependent on account, provider and portal | `/healthz` green; `/admin/users` and `/admin/audit` render for an admin, and a board-tier account sees the queue but is refused the write |
| 8 | **staff** | its tabs and 301s now name a console that exists | `curl -i https://staff.accofinder.com/review?status=submitted` answers 301 to `…/admin/review?status=submitted` on the **https** origin |
| 9 | **payments, notify, web** | capability folds, no new routes, independent of each other | each `/healthz`; one billing page, one offer notice, one marketplace host search |

**The one ordering rule that bites.** Account before portal. A portal older than this change never calls the new
endpoint, so an account-first sequence costs nothing; a portal-first sequence takes the Host Portal down, because
`IdentityClient.stepUpState()` turns a 404 into `503 identity_unavailable` rather than assuming "no step needed" —
which is the right way to fail and the wrong way to deploy.

---

## 9. Rollback, per application

Roll back the **app**, not the schema. Every migration in §1.1 is additive and inert to code that does not know about
it, so an application can go back to its previous image while the columns stay.

| app | take it back to | what the older code does against the new schema | what to check after |
| --- | --- | --- | --- |
| portal | previous slot | never calls `/api/internal/session/step-up`; host pages open on the old gate | a host lands on `/properties` without a code screen |
| ops | previous slot | old single-tier guard; no outbox drain, so owed rows sit untouched | `SELECT status, count(*) FROM ops.desk_sync GROUP BY 1` — rows still `owed` are not lost, they wait |
| provider | previous slot | no `/publication` route: ops' drain fails that row, marks it `failed`, and the retry button is the recovery | `/admin/applications` shows the debt rather than hiding it |
| account | previous slot | the old sign-in asks a landlord-shaped account for a code again (§4's complaint) — brief, not broken; nothing reads a column the old code never wrote | sign in as a landlord, then as a granted-but-unworded member |
| staff | previous slot | the moved pages come back on staff **while also living on ops**: two consoles for one queue. Do not linger here | pick one console and state which in the incident notes |

Schema rollback is §1.4, and only if the application code that uses those objects is already gone.

---

## 10. What this release does not do

- It does not delete the legacy `role` column, or any account's data. Both are deliberate (§3, §9 of the brief).
- It does not make a revocation instant. A page read still carries the 60 s identity cache; an *action* is checked
  against the grant at the moment it is taken. Measured in §7.2 and re-measured in a browser in §7.5.
- It does not add TOTP, passkeys or WebAuthn to the host step-up; the channels are the platform's existing email and
  SMS OTPs.
- It does not give Operations a UI for the outbox beyond the retry button and the queue line, and it does not move
  `/support`, `/agencies` or the finance surfaces — those were already ops'.
- It does not resolve the 23 web failures (#63), and it does not change their count.

---

## 11. The commit set — as proposed, and as it ran

The instruction that opened this piece of work was "i want you to commit on github the project **then later** do
#46/#59", while §8 of the same brief said: do not commit, do not push, do not deploy, everything stays local until
explicitly approved. §8 was followed until the owner answered. **The eight commits are now in `main` on this machine;
nothing is pushed and nothing is deployed.** The six commits that were already ahead of `origin/main` are the ones the
owner asked for earlier. This release adds eight more over **146 paths — 92 modified, 39 new, 15 deleted**, and pushing
them waits on its own word in chat.

The commit set as it was proposed, and as it ran, in dependency order:

| # | commit | files |
| --- | --- | --- |
| 1 | `Make the host second factor a session fact` | `db/migrations/2026-12-16-host-step-up.sql`, `db/schema.sql` (the sessions column), `services/account/src/Repositories/{SessionRepository,UserMfaRepository}.php`, `services/account/src/Services/AuthService.php`, `services/account/src/Controllers/{AuthController,PageController}.php`, `services/account/src/Core/App.php`, `services/account/templates/mfa-step-up.phtml`, `services/account/.env.sample` |
| 2 | `Ask the grant, not the word, in the PHP identity layer` | `services/account/src/Models/User.php`, `src/Repositories/UserRepository.php`, `src/Services/RoleApplicationService.php`, `src/Controllers/InternalController.php`, **and** `services/account/tests/{cases,harness}.php` |
| 3 | `Meet the host step-up at the Host Portal's door` | `services/portal/src/{Portal.js,core/SessionAuth.js,core/IdentityClient.js,controllers/InternalController.js}`, `services/portal/test/host-step-up-gate.test.js`, `services/portal/test/host-desk-gate.test.js`, `services/portal/test/staff-actor.test.js`, the six portal test files whose fixtures the widened payload moved |
| 4 | `Give Operations the two back-office tiers and a door vocabulary` | `services/ops/src/core/{Grants.js,SessionAuth.js,Config.js,IdentityClient.js,ProviderClient.js}`, the nine existing files the tiers touch (`controllers/{Agency,Staff,Statement,Support}Controller.js`, `services/{Agency,ApplicationQueue,DeskSync,Lead,Membership,Support}Service.js`), `src/views/{forbidden,dashboard,no_property,staff}.ejs`, `public/ops.css`, `test/membership-scope.test.js` — 21 files |
| 5 | `Move moderation, members, providers and the audit log onto Operations` | `services/ops/src/controllers/{UserAdminController,ReviewController,ProviderController,AuditController}.js`, `src/repositories/{ReviewRepo,AdminLogRepo}.js`, `src/models/ReviewDecision.js`, `src/services/{UserAdminService,ListingReviewService,ProviderBoardService,AuditFeedService}.js`, `src/core/{NotifyClient,PortalClient}.js`, `src/views/{admin-user,admin-users,review_detail,review_queue,providers}.ejs`, the five matching `services/ops/test/*.test.js`, `src/server.js`, **plus** `src/core/Router.js` and `test/grants.test.js` moved up from commit 4 — 26 files |
| 6 | `Answer the moved staff URLs permanently` | `services/staff/src/controllers/{MovedController,EventsController}.js`, `src/core/{Router,SessionAuth,Config,IdentityClient}.js`, `src/gateways/UserDirectory.js`, `src/legacy/LegacyMarketSource.js`, `src/repositories/{ReviewRepo,UserAdminRepo}.js`, `src/services/{AccommodationService,DashboardService}.js`, `src/views/**`, `public/staff.{css,js}`, `README.md`, `.env.sample`, `test/{moved-routes,staff-gate,user-boundary}.test.js`, **and the fifteen deleted `services/staff/**` files** commit 5's surfaces replace — 44 paths, 43 entries in `git show`, because `AuditController.js → EventsController.js` prints as a 51% rename |
| 7 | `Let every peer desk read the grant instead of the label` | `services/notify/src/core/{IdentityClient,NotifyAuth}.js` + `test/owner-gate.test.js`, `services/payments/src/**` + `test/grant-access.test.js`, `services/provider/src/core/{IdentityClient,ProviderAuth}.js` + `test/provider-desk-gate.test.js`, `services/web/src/**`, `services/portal/src/services/{ListingService,NegotiationService}.js`, `shared/ui/navbar.js` |
| 8 | `Record the desk work` | `docs/deploy-azure.md` §11N–§11Q, `docs/roles-applications-contracts-brief.md` §4.1, `docs/test-urls.md`, and this file |

Test files travel with the code they cover rather than in a suite commit at the end. Three of them could not stay where
this table first put them, and the reason is the same each time: a test is only green next to the code it reads.

- `services/account/tests/{cases,harness}.php` is one `return […]` array. The step-up cases commit 1 needs and the grant
  cases commit 2 needs live in the same literal, so the file lands in commit 2. Commit 1 alone therefore registers
  `GET /api/internal/session/step-up` while `InternalController::stepUpState` arrives in commit 2: the pair is one unit on
  revert, which commit 2's message says in terms.
- `services/ops/src/core/Router.js` mounts `this.c.{users,providers,review,audit}`, and those four controllers are commit 5.
  Left in commit 4, a checkout of it fails at boot. `test/grants.test.js` reads five of commit 5's files with
  `readFileSync` and no `existsSync`, so it throws for the same reason.
- The fifteen `services/staff/**` deletions move from commit 5 to commit 6, so no revision in the middle holds the moved
  console and its old copy behind two different doors.

Every suite line quoted below and in each commit message was measured on the complete working tree before the commit that
carries it. The partition is for review and for revert; it is not a claim that each intermediate revision was checked out
and tested on its own.

Excluded, deliberately: `services/*\/.env` (credentials, untracked), `.scratch/**` (harnesses, walk logs, the four
`stepup-cred-*.txt` files), `services/*/node_modules`, `build/**` deploy staging, `services/*/tmp`, `services/*/storage`,
and the `accofinder_authtest` database, which exists only for the PHP suite. Nothing named by a commit above is a
development document or a test artefact.

**As it ran:** `f7ec86a`, `68598e8`, `fce1fda`, `8b1f845`, `875de33`, `d097027`, `401e666`, then this commit. Each message
carries its own suite line, so `git log` is the test report, and `docs/deploy-azure.md` §11R carries the totals.

**What is being asked for now:** approval to push these eight to `origin/main`, and separately, approval to run §8's
nine-step deploy. Neither is inferred from the other, and neither is inferred from the brief's opening sentence.
