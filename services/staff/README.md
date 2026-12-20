# services/staff — AccoFinder staff oversight desk

`http://staff.accofinder.test` (dev port **3200**) — the internal desk a platform reviewer signs
into. It used to be the moderation tool as well; **since `docs/roles-applications-contracts-brief.md`
§8 it is not**. The review queue, the member register, the service-professional board and the audit
feed moved to **Operations** (`services/ops`, `/admin/…`), and Operations is the authoritative
console for them: it is the desk that turns a `submitted` listing into `live` or `rejected`.

What is left here is three things that were never moderation:

1. **Intake on a member's behalf** — `/accommodations/new` + the photo and submit steps (§8.1, §8.3).
   Writes go to portal over HTTP; this desk never inserts a listing row itself.
2. **Read-only oversight** — `/listings` (all listings, any status), `/maintenance`, and the
   platform-health cards on `/`. Every number is read from its owner.
3. **The moderation outbox** — `GET /api/events` (§3.4) stays as the machine door to `staff.events`,
   because a consumer's URL is not ours to move even though Operations now writes the rows.

- Owns the `staff` schema, but since §8 writes **nothing** to it: `staff.review_log`,
  `staff.user_admin_log` and `staff.events` are written by `services/ops/src/repositories/{ReviewRepo,AdminLogRepo}.js`.
  This service reads them (dashboard counters, outbox tail).
- Writes `listings.listing` only through portal's internal transition endpoint, and only for the
  intake flow (`draft`/`submitted`); a review decision is not made here at all.
- Reads people only over HTTP: `GET /api/internal/users[/:id]` on services/account behind
  `X-Internal-Token` (CONTRACTS §4). There is no query against the `account` schema in this service —
  the identity service decides which fields a moderator may see. `CF_MARKET_SOURCE` is a knob;
  reading people is not (`Config.userSource` is fixed to `'api'`).
- Connects as PostgreSQL role `acco_service` (no DDL, no writes to `account`).

---

## 1. Layout (strict OOP — controller → service → repository → SQL)

```
src/
  server.js                  StaffPortal: composition root (wires everything, no rules/SQL here)
  core/
    Config.js                .env reader (CF_* keys), login URL builder, opsUrl (§8)
    Db.js                    pg Pool + query/one/value/exec + withTransaction (BEGIN/COMMIT/ROLLBACK)
    Tx.js                    transaction-scoped query surface (pinned connection)
    IdentityClient.js        SSO validation over HTTP + the §4 directory mapping + capability reads
    SessionAuth.js           staff/admin gate (§2) + two tiers kept for the grant's shape + 60 s cache
    App.js                   Express instance, /static + /assets, view locals, CSRF guard, error pipeline
    Router.js                URL → controller map + the access rule for each line
    HttpError.js             typed errors → {"error":{"code","message"}}
    Logger.js                "[staff] LEVEL msg" to stdout
    CircuitBreaker.js        peer failure budget (§9.1) — a dead peer degrades, it does not hang a page
    HttpClient.js            fetch wrapper: base url, internal token, timeouts, JSON errors
    MediaUrl.js              portal photo URLs (see §7)
    ViewHelpers.js           fmt.* used by the templates (money, dates, status badges)
  gateways/
    MarketGateway.js         portal's §8.1/§8.3 internal API — reads may fall back, writes may not
    ProviderGateway.js       provider desk: maintenance board + profile writes
    UserDirectory.js         account's §4 directory, mapped through IdentityClient
  legacy/LegacyMarketSource.js  TRANSITIONAL read-through of the listing rows (see §5)
  repositories/
    ReviewRepo.js            read-only: staff.review_log counters + the staff.events outbox tail
    UserAdminRepo.js         read-only: staff.user_admin_log today-count for the dashboard card
  services/
    DashboardService.js      platform-health panels, each read independently (§9.1)
    ListingService.js        read-only oversight browse (filters, search, paging)
    MaintenanceService.js    the maintenance board, read over the provider gateway
    AccommodationService.js  the intake form: create → photos → submit, through portal
  controllers/               Auth, Dashboard, Listing, Maintenance, Accommodation, Events, Moved
  views/                     EJS pages (dashboard, listings, maintenance, accommodation_new,
                             accommodation_photos, forbidden, not_found, error)
                             + partials/header|footer|tabs
public/                      staff.css (design-system extras), staff.js (clickable rows)
```

The moderation artefacts are gone rather than renamed: `models/ReviewDecision.js`,
`services/ReviewService.js`, `controllers/{Review,Audit}Controller.js`, `StatsRepo.js` and the
`review_queue` / `review_detail` / `audit` templates. `services/ops/src/models/ReviewDecision.js` is a
verbatim port of the decision rules, so the reason minimum and the decision vocabulary did not drift —
they moved. `public/staff.js` kept only the table-row handler, because the decision forms that used the
other four blocks now point at URLs that answer `410`.

UI uses the shared design system: `<div id="cf-nav" data-app="staff"></div>` +
`/static/accofinder.css` + `/static/navbar.js`, served from `shared/ui` (mounted at `/static`
here as well, so the service also works when reached directly on `:3200` without the gateway).

## 2. Config

`.env` (copy of `.env.sample`):

| key | dev value | meaning |
|---|---|---|
| `CF_PORT` | `3200` | HTTP port (`PORT` from the platform wins if `CF_PORT` is unset) |
| `CF_DB_HOST/PORT/NAME` | `127.0.0.1` / `5433` / `accofinder` | shared PostgreSQL (`staff` schema) |
| `CF_DB_USER/PASSWORD` | `acco_service` / typed into `.env` only | least-privilege app role; since 2026-12-20 no password is compiled in, so an unset one fails the first query with pg's `client password must be a string` (which names nothing — web's `core/Db.js` prefixes it, staff's does not yet) |
| `CF_DB_SSL` | unset → loopback `disable`, remote `verify-full` | decided by the host, not by taste |
| `CF_COOKIE_DOMAIN` | `.accofinder.test` | SSO cookie scope |
| `CF_SESSION_COOKIE` | `cf_session` | cookie set only by services/account |
| `CF_SESSION_CACHE_MS` | `60000` | in-process session validation cache TTL |
| `CF_INTERNAL_SECRET` | unset → internal routes refuse every caller | `X-Internal-Token` for `GET /api/events`; nothing is committed for it, so mint one (`openssl rand -hex 16`) |
| `CF_ENV` | `development` | `production` switches the URL derivations to https |
| `CF_ACCOUNT` | `http://account.accofinder.test` | login redirect target |
| `CF_PORTAL` | `http://portal.accofinder.test` | portal origin: HTML links and the photo fallback base |
| `CF_MARKET` | `http://127.0.0.1:3100` | portal's internal API base (§8.1) |
| `CF_PROVIDER` / `CF_MAINT` | `http://provider.accofinder.test` / `http://127.0.0.1:3300` | provider desk: board links + internal API |
| `CF_WEB` | `http://accofinder.test` | marketplace links only |
| **`CF_OPS`** | `http://ops.accofinder.test` | **Operations console (roles brief §8): the target of every moved-URL redirect and the host of the four external navbar tabs.** Public HTML URL only — this service makes no server-to-server call to ops |
| `CF_MEDIA_BASE` | `CF_PORTAL` | only override it when photos are published from elsewhere (a CDN) |
| `CF_MARKET_SOURCE` | `auto` | `api` \| `db` \| `auto` — see §5 |

Set `CF_OPS` per deployment. Locally it is the dev host above; on Azure it must be
`https://ops.accofinder.com`, otherwise a moved bookmark redirects to a host that does not exist.

## 3. Run

```bash
cd services/staff
npm install            # express, ejs, pg, cookie-parser
node src/server.js     # or npm start / npm run dev (--watch)
```

Start it alongside the other services (each has its own `node src/server.js`); the gateway routes
`staff.accofinder.test` → `:3200`. Without the gateway: `http://127.0.0.1:3200`
(sign-in redirects still point at the account subdomain, so the cookie must be on
`.accofinder.test` — i.e. browse through the gateway for a real login).

## 4. Routes that stayed

Access rules: **anonymous** → pages `302` to `CF_ACCOUNT/login?next=…`, APIs `401`;
**signed in without the staff grant** → `403` page (`forbidden.ejs`) or `403` JSON;
state-changing HTML form posts must carry the same-origin form token, JSON writes must send
`X-Requested-With: fetch` (CSRF rule in `docs/CONVENTIONS.md`), otherwise `403 invalid_request`.

| Route | Access | What it does |
|---|---|---|
| `GET /` | staff | Platform-health cards: listing counts + queue age (portal), provider approvals (provider desk), decisions and admin actions today (`staff.review_log` / `staff.user_admin_log`), sign-ups (account) + links into Operations |
| `GET /listings` | staff | Read-only browse of **all** listings: `?status=all|draft|submitted|live|rejected|deactivated`, `?q=`, `?page=` |
| `GET /accommodations/new` | staff | §8.1 intake form: create a listing on a member's behalf |
| `POST /accommodations` | staff + form token | Creates the row through portal, never directly |
| `GET /accommodations/:id/photos` | staff | Photo upload step of the same flow |
| `POST /accommodations/:id/photos` | staff + form token | Uploads through portal (§8.1) |
| `POST /accommodations/:id/submit` | staff + form token | `draft → submitted`, so it enters Operations' queue |
| `GET /maintenance` | staff | Maintenance board (read over the provider gateway) |
| `GET /api/dashboard` | staff + xhr | JSON twin of `/`, per-panel `{value, error, source}` |
| `GET /api/listings` | staff + xhr | JSON twin of `/listings` |
| `GET /api/maintenance` | staff + xhr | JSON maintenance board |
| `GET /api/events` | **internal token** | §3.4 outbox tail: `?after_id=&type=&limit=` (1–500). No session — the token is the whole gate and it is compared in constant time |
| `GET /api/me` | any session (401 anonymous) | `{user, staff}` from the SSO cookie — used by `shared/ui/navbar.js` |
| `POST /api/logout` | any session + xhr | Revokes the session on account + drops the local cache entry |
| `GET /healthz`, `GET /api/health`, `GET /api/ready` | public | liveness / readiness (no auth); `/healthz` reports each peer and `market=` source |
| `GET /static/*`, `GET /assets/*` | public | design system / staff-local css+js |

`SessionAuth` carries `requireStaffPage`/`requireStaffApi`, and both ask the `staff` capability rather than a
role word (`Config.staffRoles = ['staff','admin']` remains as the platform's vocabulary, not as a gate: account
publishes those words as the `staff` token through `User::capabilities()`, and `core/IdentityClient.capabilities()`
is where a pre-§3 payload falls back to the word). `requireAdminApi` was deleted with the admin writes it used to
guard — nothing on this desk mounts it any more, and ops's `requireAdminApi` is the single spelling of that door
(brief §3 forbids a stale mirror word re-admitting an account whose grant was withdrawn).

What it no longer guards is a platform write: the only state-changing JSON route left on this desk is
`POST /api/logout`, which ends the caller's own session, and the only rows this service changes are
listing rows it creates through portal on a member's behalf.

## 5. The moved URLs (`controllers/MovedController.js`)

The old URLs keep answering, and the *kind* of answer is the design. Six pages and seven reads are
`301`; seven writes are `410`. `test/moved-routes.test.js` reads `MovedController.PAGES/READS/WRITES`
against the router, so adding an Operations surface without a redirect is a failing test rather than a
broken bookmark.

| Old staff URL | → Operations | Answer |
|---|---|---|
| `GET /review`, `GET /review/:id` | `/admin/review`, `/admin/review/:id` | `301` |
| `GET /users`, `GET /users/:id` | `/admin/users`, `/admin/users/:id` | `301` |
| `GET /providers`, `GET /audit` | `/admin/providers`, `/admin/audit` | `301` |
| `GET /api/review-queue`, `/api/review/:id`, `/api/audit` | `/api/admin/review`, `/api/admin/review/:id`, `/api/admin/audit` | `301` |
| `GET /api/users`, `/api/users/:id` | `/api/admin/users`, `/api/admin/users/:id` | `301` |
| `GET /api/provider-queue`, `/api/providers/:user_id` | `/api/admin/providers`, `/api/admin/providers/:user_id` | `301` |
| `POST /api/review/:listing_id` | `POST /api/admin/review/:id` | `410 moved_to_operations` |
| `POST /api/users/:id/{suspend,unsuspend,verify,unverify,set-role}` | same path under `/api/admin/users/:id/…` | `410` |
| `POST /api/providers/:user_id/verify` | `/api/admin/providers/:user_id/verify` | `410` |

Three properties worth keeping in mind when editing this file:

* **The query string travels byte for byte.** `?status=submitted&q=clare` *is* the reviewer's work
  list, so `originalUrl` is spliced rather than `req.query` re-serialised — a re-encode would reorder
  keys and re-quote a search phrase.
* **`Cache-Control: no-store` on a permanent redirect** is not a contradiction: the mapping is
  permanent, the URL carries a staff member's search phrase, and a shared browser must not hold that
  in its redirect cache for the next person at the desk.
* **A write is refused, never redirected.** Most clients turn a `301` into a `GET`, so a reviewer's
  approve click would read as "nothing happened"; and silently re-pointing a decision would apply this
  desk's rules to a console that no longer takes it. `410` returns
  `{"error":{"code":"moved_to_operations","message":…,"details":{"moved_to":"<CF_OPS>/api/admin/…","surface":"operations"}}}`.

The redirect handlers carry **no session gate**: a redirect discloses no member data, so gating one
buys a bounce and protects nothing. Operations applies its own two-tier check on arrival
(`services/ops/src/core/SessionAuth.js`), and *that* is what guards the row:

| Operations tier | Grant | May do |
|---|---|---|
| `pageGuard` / `apiReadGuard` (ops door) | `host`, `ops`, `staff`, `admin` | the property work this desk always ran |
| `boardPage` / `boardApi` | `staff`, `admin` | read the register, the queue, the provider board, the audit trail; **and** suspend, reinstate, verify, unverify, decide a listing |
| `adminPage` / `adminApi` | `admin` only | change a role, approve a service professional |

So a reviewer's bookmark lands on a work list they can still action, while the two changes that alter
*who a person is* — `set-role`, provider verification — stay behind `admin`. That is one tightening
against the old desk: `providers.decide` used to sit behind this desk's flat `apiGuard`, so any staff
session could approve a service professional, and it now needs the administrator tier.

## 6. Transitional sources

`LegacyMarketSource.js` reads the listing rows from the shared database. It exists only because
portal has not shipped `GET /internal/listings` yet (task #13), and `MarketGateway` prefers the HTTP
path: a read falls back **only** on `404`/`405` (endpoint absent); a timeout or a `5xx` opens the
breaker and degrades honestly instead. **Writes have no fallback** — portal owns the listing lifecycle,
and a second implementation of it here would let two services move the same row. Every result carries
`source`, the UI says where a row came from, and `/healthz` reports it.

People have no such mode: `Config.userSource` is pinned to `'api'`, so a mis-set `.env` cannot put a
database query back on the identity path. The class holds **no write SQL at all** — it used to carry a
guarded `transition()` for the moderation queue, and that went with the routes, because a second
implementation of the lifecycle is how two consoles come to decide the same row twice
(`test/moved-routes.test.js` now fails if write SQL reappears on this desk). Delete
`legacy/LegacyMarketSource.js` and set `CF_MARKET_SOURCE=api` the moment portal answers the internal
listing endpoints.

## 7. Listing lifecycle — and who enforces it now

```
draft ──(landlord submits, portal)──▶ submitted ──(approve, Operations)──▶ live ⇄ deactivated (landlord, portal)
  │                                     │
  └─(staff intake, §8.1)────────────────┘
                                        └─(reject, reason → Operations)──▶ rejected ──(edits + resubmits)──▶ submitted
```

The rules below are unchanged, but they are **enforced on Operations** since §8 —
`services/ops/src/services/ListingReviewService.js` + `services/ops/src/models/ReviewDecision.js`,
proved by `services/ops/test/listing-review.test.js`:

1. **Only `submitted` listings can be decided.** Inside the transaction the row is locked
   (`SELECT … FOR UPDATE`) and re-checked; the `UPDATE` repeats `AND status='submitted'`. Anything
   else (or a race with a second reviewer) → `409`, and **nothing** is written.
2. **Approve** → `status='live'`, `reject_reason` cleared. **Reject** → `status='rejected'` +
   `reject_reason` = the reason text. `takedown` / `restore` are the same guarded transition for a
   listing already live.
3. **Reject reason is mandatory, min 10 chars** (client + server). Approve may carry an optional
   note; the stored note defaults to `Approved by staff review`.
4. Every decision writes, in **one transaction**: `listings.listing` (status + reason +
   `updated_at = now()`), `listings.status_history`, `staff.review_log` (with the whole pre-change
   listing row as the JSONB `snapshot`), and `staff.events` / `platform.events`
   (`listing.status.changed`, payload `{listing_id, to, by}`). A failure in any step rolls the whole
   decision back.
5. **Neither desk edits listing content as moderation.** Staff's `/listings` is read-only; its only
   write is the intake flow, which creates a `draft`/`submitted` row *through portal*.

`reviewer_id` and the event `actor` are the Operations user id — the same account, since SSO is shared,
so an audit row written after §8 is still attributable to the person who took the action.

## 8. What the other services can expect

**portal (landlord)** — reads its own `listings.listing` rows back after a review:
* `status` is one of the five CHECK values (`draft|submitted|live|rejected|deactivated`);
  after a decision it is `live` or `rejected`.
* `rejected` rows always carry a non-empty `reject_reason` (≥10 chars) written by the reviewing desk —
  that string is what the landlord sees in the portal, plus `listings.status_history` (ordered by `at`)
  for the timeline of past rejects.
* `updated_at` moves with the decision, so the portal's "last changed" display matches.
* `submitted → live` is the *only* way a listing appears on the marketplace; `live ⇄ deactivated` and
  `draft → submitted` stay with the portal, and `rejected → submitted` happens when the landlord edits
  and resubmits there.

**notify / any outbox consumer** — the tail contract is unchanged and still lives here:
`GET /api/events?after_id=&type=&limit=` with `X-Internal-Token`. Rows are written by Operations now,
so an exporter that had been pointed at staff keeps working without a redeploy.

**web / chat / notification consumers** reading the shared outbox directly will see
`listing.status.changed` with `{listing_id, to, by}` (e.g. web drops a de-listed listing from cache,
the in-app bell renders a notification for the landlord).

**Operations** — nothing calls back into this desk. The dependency runs one way: staff's pages and
redirects link to `CF_OPS`, and ops reads and writes `acco_staff` under its own service role.

**Photos** — portal owns where the bytes live (`CONTRACTS §8.1`: a local directory by default, an
Azure Blob container in prod) and hands every reader an **absolute** url, so staff renders what it is
given:

```
http://portal.accofinder.test/media/photos/<uuid>.jpg
```

`core/MediaUrl.js` is the fallback for a row that arrives with only its storage key: a stored
`photos/<uuid>.jpg` becomes `<CF_MEDIA_BASE>/media/photos/<uuid>.jpg` (no duplicated `photos/`
segment), a bare filename gets the `photos/` prefix, and an already-absolute URL is passed through
unchanged.

## 9. Navigation

`views/partials/tabs.ejs` lists four local tabs (Dashboard, All listings, Add accommodation,
Maintenance) and four that now live on Operations (Review queue, Members, Service Professionals,
Audit log). The external four are built from `config.opsUrl` and marked `data-ops="1"`, which draws
the outgoing-arrow glyph plus a `cf-sr` "Operations console" label — a tab that silently vanished would
be worse than a tab that crosses a host, but nobody should click one expecting the page they left.

`shared/ui/navbar.js` does the same for the top bar: the `staff` door adds the four `/admin/*` tabs and
resolves their host from the mount's `data-ops-url`, so the bar and the page tabs agree on one value.

## 10. Verification performed

* `node --check` on every file in `src/` and `test/` — clean.
* `node --test --test-concurrency=1 test/moved-routes.test.js test/peer-resilience.test.js
  test/photo-urls.test.js test/user-boundary.test.js test/staff-gate.test.js` → **39 pass, 0 fail**
  (staff suite; `staff-gate.test.js` is the #59 addition — ten cases that the desk opens from the `staff`/`admin`
  grant and not from the role word, including a revoked back-office account whose mirror still says `staff`).
* Live redirects against a shadow desk: all ten moved reads `301` with `Cache-Control: no-store` and
  the query string preserved verbatim; all seven writes `410 moved_to_operations` naming
  `details.moved_to`.
* Surviving surfaces still guarded: `/healthz 200`, `/api/me 401` anonymous, the four guarded pages
  `302` to the account login, `/api/dashboard 401`, `/api/events 403` without the token, unknown URL
  `404`.
* Rendering with a staff session (identity stubbed in-process): `/`, `/listings`, `/maintenance` and
  `/accommodations/new` all `200`, and each emits `http://ops.accofinder.test/admin/…` for the four
  moved tabs; the navbar mount carries `data-ops-url`.
* Field boundary: a directory row keeps the grant list it was given (`capabilities: ['host']`) and the
  legacy `role` mirror travels beside it without overwriting it — a payload whose word says `landlord`
  while its grant says `host` is read as `host` (roles brief §9).
* Resilience: a peer that answers `5xx`/times out opens the breaker and the dashboard renders with its
  panel in `issues`; a `404` on the internal listing API is the only case that falls back to
  `LegacyMarketSource`.

> **On the `CONTRACTS §n` / `ARCHITECTURE §n` citations** used throughout this README and the source
> comments: those two documents are not in `docs/` (never tracked in git — `git ls-files docs` shows ten
> files, neither of them). They are the platform contract this repository's code was written against, and
> the citations are section numbers from that conversation, not links. `docs/CONVENTIONS.md` and
> `docs/roles-applications-contracts-brief.md` are the two that do exist, and §8 of the latter is what
> moved the surfaces described above.
