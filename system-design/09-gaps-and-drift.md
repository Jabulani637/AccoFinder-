# 09 — Gaps and drift

The map's output. Every item here is a place where the code, the spec and the running system disagree,
ranked by blast radius rather than by effort. Task IDs are the project's own.

| # | Gap | Severity | Task |
|---|---|---|---|
| 1 | A fresh database cannot be built from this repo | **blocks any new environment** | new |
| 2 | The one-database-per-service split has not happened | architectural debt, gates scaling | #13 |
| 3 | Four live cross-schema SQL reads | breaks mandate #1 | #8 |
| 4 | `provider`'s tenancy check calls a route portal never registered | silent feature breakage | new |
| 5 | The event outbox has producers and no consumers | design claim not yet true | #14 |
| 6 | Staff's dev-verify fallback is doubly broken | dead code path | new |
| 7 | Payments is built and unwired | product gap | #17 |
| 8 | notify + payments connect as the `postgres` superuser | least-privilege violation | new |
| 9 | Response headers ship in one service of nine | defence-in-depth | new |
| 10 | Four tables are schema for unbuilt features | backlog in SQL | #15 |
| 11 | Listing reporting is a stub that says so | moderation gap | new |
| 12 | The nine pipelines have never run | unproven | #10 |
| 13 | Smaller drift: stale doc claims, dangling script, missing table, hard-coded timeout | hygiene | new |

---

## 1. `db/schema.sql` cannot complete — blocking, one-token fix

`db/schema.sql:288` declares `REFERENCES listing(id)` **unqualified** while
`SET search_path TO applications` (:244) is in effect, so Postgres looks for `applications.listing`.

Executed against a throwaway database:

```
psql -v ON_ERROR_STOP=1 -f db/schema.sql
  → schema.sql:291: ERROR:  relation "listing" does not exist
  → resulting databases' schemas: account, applications, listings   (and nothing else)
```

`scripts/db-init.ps1:8` also sets `ON_ERROR_STOP=1`, so `chat`, `maintenance`, `staff`, `platform`,
`payments` and `notify` are never created — and the `GRANT` block at `db-init.ps1:26-33` then fails on
schemas that do not exist. Two independent failures on a fresh box.

**Evidence this is live, not theoretical:** the running `accofinder` has `chat`/`maintenance`/`staff`/
`platform` but is **missing** `applications.seeker_preference` and `applications.listing_nearby_cache`
— the exact fingerprint of a script that died at line 291 on the day it was run.

**Fix:** `REFERENCES listings.listing(id)` at :288, matching :248. Then re-run
`scripts/db-init.ps1` against a scratch database and prove all seven schemas appear. Worth doing
before anything else in this file, because every other item is easier to verify once a box can be
built.

## 2. Three databases, not seven — task #13

`docs/CONTRACTS.md:550-553` names the target: `CF_DB_NAME ∈ {acco_account, acco_market,
acco_maintenance, acco_chat, acco_staff, acco_notify, acco_payments}`. Reality:

| Target | Actual today |
|---|---|
| `acco_account` | `accofinder.account.*` |
| `acco_market` | `accofinder.listings.*` + `accofinder.applications.*` |
| `acco_maintenance` | `accofinder.maintenance.*` |
| `acco_chat` | `accofinder.chat.*` |
| `acco_staff` | `accofinder.staff.*` — **and staff's own `Config.js:40` defaults to `acco_staff`**, which `services/staff/.env:6` overrides back to `accofinder`. The code is already ready; the env is not |
| `acco_notify` | ✅ separate, self-provisioning |
| `acco_payments` | ✅ separate, self-provisioning |

`platform.events` is the shared-table problem made concrete: it is written by portal, web and
provider, so it cannot move to any one service's database without deciding who owns the row.
**notify is the proof the pattern works** — a whole engine, its own database, its own init script, no
shared tables, no cross-schema SQL.

Sequencing note: #13 must be done **together with** a real feed cache in `web`, which today survives a
portal outage only because it can do its own SQL (`06-resilience.md §6.7` item 2). Splitting the
databases without it converts a coincidence into a regression.

## 3. Four live cross-schema reads — task #8

From [03 §3.6](03-data-ownership.md), with the migration each one needs:

| Reader | SQL | Migration |
|---|---|---|
| chat → `listings.*` | `conversation_repo.py:199-210`, on every conversation list | call portal `GET /internal/listings/:id` (exists), with the same 60 s cache provider already uses |
| web → `chat.*` | `ChatRepository.js:28-30`, called live at `ConversationService.js:86` | chat needs a `GET /internal/conversations?user_id=&listing_id=` — **chat has no internal surface at all today**, so this is a new endpoint, not a re-point |
| staff → `account.users`+`profiles` | `LegacyUserSource.js:76-77`, active because `CF_USER_SOURCE` is unset → `'auto'` (`Config.js:116`) | account's `GET /api/internal/users` already exists and is the primary path; delete the fallback, or set `CF_USER_SOURCE=api` now so `accofinder` can be read-only for staff |
| web + portal → `applications.*` | two writers on one table by design today | CONTRACTS §8.1 gives portal `POST /internal/applications`, `GET /internal/applications`, `POST /internal/applications/:id/status` — **none registered**. This is the biggest single piece of #8 |

The `acco_service` blanket grant (§3 of [07](07-security-boundaries.md)) is what makes all four
possible. The code changes and the `REVOKE` have to land in the same release, or the shortcuts keep
working quietly on a box where nobody expects them.

## 4. `provider` calls a portal route that does not exist

`docs/CONTRACTS.md:505` specifies portal `GET /internal/applications?listing_id=&applicant_id=&
landlord_id=`. `services/provider/src/core/MarketClient.js:266` calls exactly that.
`services/portal/src/Portal.js:323-328` registers six internal routes and it is not among them, so
the call is a permanent 404.

Consequence: provider's independent proof that the requester is the tenant on that listing has no
working path. The visible flow still works because web checks accepted-application tenancy *before*
calling `POST /internal/requests` — so this is defence-in-depth that is silently absent, not a broken
user story. Two honest resolutions: implement the route (it is one query on a table portal already
owns), or delete the call and record in CONTRACTS §8.1 that tenancy is the caller's responsibility.
Do not leave a call site pointing at a route nobody registered — the next reader will assume it works.

Related and same root: provider's `CF_WEB_INTERNAL` fallback to `GET web /api/listings/:id`
(`MarketClient.js:246`) is the v1 stand-in for the same missing-internal-API problem, and it turns a
public route into a machine edge ([07 §7.4](07-security-boundaries.md) item 3).

## 5. The outbox has no consumers

Four `events` tables, four correct pull APIs (`GET /api/events?after_id=&type=&limit=` on staff,
provider, notify, payments), **zero callers**. No service in the repo issues an HTTP request to another
service's `/api/events`; a repo-wide grep for `api/events`/`after_id` returns only server-side
handlers and prose in `docs/`.

`docs/CONTRACTS.md:137-139` still says "the web notification bell tails portal + provider event feeds"
— that was superseded by the one-bell design in §9 of the same file, and web's
`EventRepository.tail()` (`:50-55`) now has no callers at all.

This is not waste: writing the event in the same transaction as the row is right, and it makes the
tables durable audit logs **today**. But every cross-service *effect* in the platform is a synchronous
call inside a user's request, so the "a consumer can be down for hours and resume at its checkpoint"
property in `docs/ARCHITECTURE.md:189-192` is **aspirational**. Two consequences worth naming:
a notify outage loses a bell notice permanently, and `payments.events` is nobody's integration point —
consumers cannot be updating "their own local copies" from webhooks as
`docs/ARCHITECTURE.md:105-106` states, because no consumer exists.

## 6. Staff's dev-verify fallback is doubly broken

`services/staff/src/core/IdentityClient.js:305,317` posts to `POST /api/verify/request` and
`POST /api/verify/confirm`. Account registers `POST /api/verify` and `POST /api/verify/resend`
(`App.php:120-121`) — **those two paths do not exist**, so the calls 404. And `IdentityClient.headers()`
(`:109-111`) sends only `X-Internal-Token`, while account's CSRF guard exempts only `/api/internal/*`
and accepts only `x-requested-with: fetch`, so even at the right path they would 403
`csrf_check_failed`.

Scope of harm: this is a **fallback**, reached only when the primary
`admin {action:'set_verified'}` call returns `identity_action_unsupported`, and the whole path is
behind `CF_ALLOW_DEV_VERIFY_PATH` (default `true`, `Config.js:109`). Real verification works through
the admin action, so no user flow is broken. Fix by either correcting the paths + header and setting
the flag `false` in production, or deleting ~30 lines of dead code and the flag with them.

## 7. Payments is built and unwired — task #17

`services/payments` implements the whole §8.4 surface. Its consumers do not exist:

- No service calls `POST /internal/charges`, `POST /internal/payouts`, `POST /internal/usage/invoice`,
  `GET /internal/charges*` or `/internal/plans`. web, portal and provider have **no payments client at
  all**; staff declares `CF_PAY` (`Config.js:84`) and never reads it.
- The only inbound machine call the service receives is notify's
  `GET /internal/subscriptions/active` for the premium gate.
- So money is created solely when a person clicks through payments' own `/api/mine/checkout`. The
  documented "an application fee/deposit at apply time" (`docs/CONTRACTS.md:400-403`) and the
  landlord-pays-the-tradie invoice leg of the loop are therefore **not reachable from the flows that
  should trigger them**.
- `package.json:12` has `"verify": "node scripts/verify-e2e.js"` and **that file does not exist** —
  `services/payments/scripts/` contains `init-db.js` only. `npm run verify` fails on a clean checkout.
- CI's gate for it is 5 unit tests. `ARCHITECTURE.md:94-106` describes an entire payments economy the
  code can host but not drive.

This is the largest gap between the map and the territory, and it is a *build* gap rather than a
correctness one: nothing pretends to work that does not. `05-journeys.md §5.8` proves the charge path
that exists; the missing part is the three services that should be calling it.

## 8. Least privilege, two exceptions

`services/notify/.env:9` and `services/payments/.env:10` set `CF_DB_USER=postgres`. Both services
already have correctly-scoped init scripts that create their own `acco_service`-style grants
(`notify/scripts/db-init.mjs:114-121`, `payments/scripts/init-db.js:74-90`, which even adds
`ALTER DEFAULT PRIVILEGES`). Switching the runtime connection to those roles is config plus a test, and
it removes the ability of either engine's process — the two most likely to be running third-party
transport code — to read every database on the server, including `account`.

## 9. Response headers exist in one service

`services/web/src/middleware/SecurityHeaders.js` is the only CSP/frame/nosniff/referrer/
permissions-policy middleware in the repo (verified by search across `services/*/src`, `app`, and PHP).
`staff` in particular renders landlord-authored strings to a privileged audience with no
`frame-ancestors`. Exploitable? Not directly — Lax plus `X-Requested-With` covers the writes. Fix
anyway: it is one middleware copied along the same pattern the services already use for
`CircuitBreaker`, and `img-src 'self' data: blob: http: https:` should be narrowed to the media/CDN
origin in the same change that sets `CF_MEDIA_PUBLIC_BASE`.

## 10. Four tables that are the backlog written in SQL

`applications.seeker_preference` (`schema.sql:275`) and `applications.listing_nearby_cache` (:287) →
task **#15** (maps, nearby places, saved preferences, cheaper-first ranking — all specced in
`docs/CONTRACTS.md:276-293`, none built; note both tables are also *absent from the live database*,
which is §1's fingerprint). `maintenance.landlord_provider` (:358) → the "My providers" shortlist at
`docs/CONTRACTS.md:367-368`. `maintenance.request_photo` (:398) → honestly deferred at
`docs/CONTRACTS.md:361`.

Also unbuilt from the same briefs, with no table waiting: the Phase 1 **location relay**. CONTRACTS
§3.3 specifies `location.update` on chat's WebSocket with a geolocation-first/IP-fallback producer.
`services/web/public/js/location.js:1-4` states the truth plainly — "Nothing is transmitted from this
page today" — and chat has no `location` frame handler at all. But the page's own controller comment
says the opposite: `StaticPageController.js:7-10` claims "the browser piece
(navigator.geolocation → `POST /api/location`) **works**", and no `POST /api/location` route exists
anywhere in `services/web`. A comment asserting a route that is not registered is how the next person
"fixes" the relay's consumer and leaves the producer missing.

## 11. Listing reports go nowhere

`POST /api/listings/:id/report` returns `{ok:true, stored:false, message:'…a stub until the staff
review queue is live'}` and logs one line (`ApiListingController.js:67-73`). The honesty is good and
the probe asserts exactly that. But the staff queue exists now (`/api/review-queue`, `/audit`), so the
stub's own message is out of date and there is **no path from a member reporting a scam listing to a
staff member seeing it**. Small, cheap, and the kind of thing a marketplace is judged on.

## 12. The pipelines have never executed

`.github/workflows/` holds nine files ([08 §8.4](08-deployment-topology.md)). What is proven locally:
all nine parse under PyYAML, the reusable's `inputs`/`secrets` match every caller, the Windows
packaging branch runs, six lockfiles are in sync. What is **not** provable here: `zip` is not installed,
`actionlint` is not installed, and the Linux branches of both the packaging script and the reusable
have never run — nor has `vars[inputs.deploy_flag]` inside a reusable, which is the gating trick the
whole "deploy stays off" design rests on. `git status -sb` says `main...origin/main [ahead 18]`.
The next real proof is a push and a read of the first run's logs.

## 13. Smaller drift, collected

| Finding | Where | Note |
|---|---|---|
| `docs/ARCHITECTURE.md:63` says "5 separate databases" | 3 exist | §2 |
| `docs/CONTRACTS.md:137-139` says the bell tails portal + provider outbox feeds | superseded by §9 of the same doc | §5 |
| `docs/ARCHITECTURE.md:105-106` says consumers update local copies from payments events | no consumer | §5, §7 |
| `db/schema.sql:2` header says "see `scripts/db-init.mjs`" | the entry point is `scripts/db-init.ps1`; no such `.mjs` exists | rename the comment |
| `notify.recipient_preference` is read and written by code | exists only in `services/notify/scripts/db-init.mjs:105`, **not** in `db/schema.sql` | schema.sql is not the whole truth |
| 13 payments indexes | only in `init-db.js:52-66` | a migration tool must import them or they vanish |
| `notify`/`payments` schemas created inside `accofinder` | `schema.sql:490,593`, granted to nobody | orphan copies; delete those blocks from the shared file |
| `delivery.status` allows `delivered` and `chat.message.status` has `delivered`/`read` | `schema.sql:619-621` vs `:318` | two services model read state in two vocabularies; CONTRACTS §9 says only in-app has read state |
| account's Twilio timeout is 10 000 ms **hard-coded** | `TwilioMessages.php:40` | the only peer budget in the repo not read from env, contradicting `DEPLOYMENT.md:145-146` |
| `/healthz` missing on portal and chat | `Portal.js:213`, `rest.py:62-79` | harmless until an LB probes it |

---

## The order to do this in

1. **§1 the SQL qualifier** — one token, unblocks every other verification, and until it lands no new
   environment (staging, a second dev, an Azure restore) can be built.
2. **Push. §12.** Every pipeline claim in this folder is currently a reading of YAML.
3. **§8 the two superuser connections** — config plus a smoke run, no schema change, removes the
   scariest line in the security review.
4. **§3 + §2 together, per service** — start with `staff` (`CF_USER_SOURCE=api` and
   `CF_DB_NAME=acco_staff` are already supported by its own code), then chat→listings, then the
   `applications` ownership that lets `acco_service` be revoked. Do `web`'s feed cache in the same
   release it loses its SQL.
5. **§4 the missing `GET /internal/applications`** — one query, and it is the piece of #8 that provider
   is already waiting on.
6. **§7 payments wiring (#17)** — the largest unbuilt part of the product, and the one that needs a
   real Paystack account to finish.
7. **§9, §10, §11, §13** — independent, small, and each one provable in a single session.
