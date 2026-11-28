# services/staff — AccoFinder staff review portal

`http://staff.accofinder.localhost` (dev port **3200**) — the internal Facebook-style
moderation tool. Landlords submit listings from `services/portal`; **this service is the only
place a submitted listing becomes `live` or `rejected`**.

- Owns writes to: `staff.review_log` (its own schema), plus the two shared tables a review must
  touch atomically: `listings.status_history` and `platform.events`.
- Writes `listings.listing.status` / `reject_reason` only (never listing content).
- Reads people only over HTTP: `GET /api/internal/users[/:id]` on services/account behind `X-Internal-Token` (CONTRACTS §4).
  There is no query against the `account` schema in this service — the identity service decides which fields a moderator may see.
- Connects as PostgreSQL role `acco_service` (no DDL, no writes to `account`).

---

## 1. Layout (strict OOP — controller → service → repository → SQL)

```
src/
  server.js                  StaffPortal: composition root (wires everything, no rules/SQL here)
  core/
    Config.js                .env reader (CF_* keys), login URL builder
    Db.js                    pg Pool + query/one/value/exec + withTransaction (BEGIN/COMMIT/ROLLBACK)
    Tx.js                    transaction-scoped query surface (pinned connection)
    SessionAuth.js           SSO cookie validation (CONTRACTS §1) + 60 s in-process cache + role gate
    App.js                   Express instance, /static + /assets, view locals, CSRF guard, error pipeline
    Router.js                URL → controller map + the access rule for each line
    HttpError.js             typed errors → {"error":{"code","message"}}
    Logger.js                "[staff] LEVEL msg" to stdout
    MediaUrl.js              portal photo URLs (see §5)
    ViewHelpers.js           fmt.* used by the templates (money, dates, status badges)
  models/ReviewDecision.js   validated input of POST /api/review/:id (decision + reason rules)
  repositories/
    ListingRepo.js           queue / browse / detail / photos / amenities / history + row lock
    ReviewRepo.js            guarded status UPDATE, status_history, review_log, events, audit feed
    StatsRepo.js             dashboard cards, per-status counts, newest landlords
  services/
    ReviewService.js         queue/detail + the transactional approve/reject + audit feed
    ListingService.js        read-only oversight browse (filters, search, paging)
    DashboardService.js      dashboard payload (+ queue preview)
  controllers/               Auth, Dashboard, Review, Listing, Audit (thin HTTP adapters)
  views/                     EJS pages (dashboard, review_queue, review_detail, listings, audit,
                             forbidden, not_found, error) + partials/header|footer
public/                      staff.css (design-system extras), staff.js (row nav + decision forms)
```

UI uses the shared design system: `<div id="cf-nav" data-app="staff"></div>` +
`/static/accofinder.css` + `/static/navbar.js`, served from `shared/ui` (mounted at `/static`
here as well, so the service also works when reached directly on `:3200` without the gateway).

## 2. Config

`.env` (copy of `.env.sample`):

| key | dev value | meaning |
|---|---|---|
| `CF_PORT` | `3200` | HTTP port |
| `CF_DB_HOST/PORT/NAME` | `127.0.0.1` / `5433` / `accofinder` | shared PostgreSQL |
| `CF_DB_USER/PASSWORD` | `acco_service` / `acco_service_dev` | least-privilege app role |
| `CF_COOKIE_DOMAIN` | `.accofinder.localhost` | SSO cookie scope |
| `CF_SESSION_COOKIE` | `cf_session` | cookie set only by services/account |
| `CF_SESSION_CACHE_MS` | `60000` | in-process session validation cache TTL |
| `CF_ACCOUNT` | `http://account.accofinder.localhost` | login redirect target |
| `CF_PORTAL` | `http://portal.accofinder.localhost` | portal origin: API base and photo fallback |
| `CF_MEDIA_BASE` | `CF_PORTAL` | only override it when photos are published from elsewhere (a CDN) |

## 3. Run

```bash
cd services/staff
npm install            # express, ejs, pg, cookie-parser
node src/server.js     # or npm start / npm run dev (--watch)
```

Start it alongside the other services (each has its own `node src/server.js`); the gateway routes
`staff.accofinder.localhost` → `:3200`. Without the gateway: `http://127.0.0.1:3200`
(sign-in redirects still point at the account subdomain, so the cookie must be on
`.accofinder.localhost` — i.e. browse through the gateway for a real login).

## 4. Routes

Access rules: **anonymous** → pages `302` to `CF_ACCOUNT/login?next=…`, APIs `401`;
**signed in but role not staff/admin** → `403` page (`forbidden.ejs`) or `403` JSON;
`POST`/`PUT`-style API calls must send `X-Requested-With: fetch` (CSRF rule in
`docs/CONVENTIONS.md`), otherwise `403 invalid_request`.

| Route | Access | What it does |
|---|---|---|
| `GET /` | staff/admin | Dashboard cards: submitted queue count, live count, rejected today, total listings + newest landlords, 5 rows from `GET /api/internal/users?role=landlord` + queue preview |
| `GET /review` | staff/admin | Submitted queue (`listings.status='submitted'`, oldest `updated_at` first) |
| `GET /review/:id` | staff/admin | Full snapshot: photos, description, address/city, pricing, availability, amenities, taxonomy, landlord panel, `status_history` timeline, past staff decisions/reject reasons, approve + reject forms |
| `GET /listings` | staff/admin | Read-only browse of **all** listings: `?status=all|draft|submitted|live|rejected|deactivated`, `?q=` (title/city/address/description/landlord), `?page=` |
| `GET /audit` | staff/admin | `staff.review_log` feed joined with listing title + reviewer name |
| `GET /api/review-queue` | staff/admin + xhr | JSON queue (CONTRACTS §4 staff surface) |
| `POST /api/review/:listing_id` | staff/admin + xhr | `{decision:'approve'|'reject', reason}` → transactional review, returns row ids written |
| `GET /api/me` | any session (401 anonymous) | `{user, staff}` from the SSO cookie — used by `shared/ui/navbar.js` |
| `POST /api/logout` | any session + xhr | `DELETE FROM account.sessions WHERE token_hash=…` + drops the cache entry |
| `GET /healthz` | public | liveness probe (no auth) |
| `GET /static/*`, `GET /assets/*` | public | design system / portal-local css+js |

Decision outcomes: `200` (decision recorded), `400 invalid_decision` /
`reason_required` / `reason_too_short` / `reason_too_long` / `invalid_listing_id`,
`404 not_found`, `409 invalid_status` (already reviewed / not in the queue).

## 5. Listing lifecycle and transition rules

```
draft ──(landlord submits, portal)──▶ submitted ──(staff approves)──▶ live ⇄ deactivated (landlord, portal)
                                        │
                                        └─(staff rejects, reason)──▶ rejected ──(landlord edits + resubmits)──▶ submitted
```

Rules enforced here:

1. **Only `submitted` listings can be decided.** Inside the transaction the row is locked
   (`SELECT … FOR UPDATE`) and re-checked; the `UPDATE` repeats `AND status='submitted'`.
   Anything else (or a race with a second reviewer) → `409`, and **nothing** is written.
2. **Approve** → `status='live'`, `reject_reason` cleared (set to `NULL`).
   **Reject** → `status='rejected'` + `reject_reason` = the reason text.
3. **Reject reason is mandatory, min 10 chars** (client + server:
   `models/ReviewDecision.js`). Approve may carry an optional note; the stored note defaults
   to `Approved by staff review`.
4. Every decision writes, in **one transaction** (`Db.withTransaction`):
   * `listings.listing` — status (+ reject_reason, `updated_at = now()`)
   * `listings.status_history (listing_id, from_status, to_status, reason, by_user_id, at)`
   * `staff.review_log (listing_id, reviewer_id, decision, reason, snapshot)` —
     `snapshot` is the **whole listing row as JSONB before the change**
   * `platform.events (type='listing.status.changed', actor=<staff user id>, payload)` with
     `payload = {"listing_id": <int>, "to": "<live|rejected>", "by": <staff user id>}` (CONTRACTS §3.4)
   A failure in any step rolls the whole decision back (verified with a failing trigger —
   status, history, log and event all stayed at zero rows).
5. Staff never creates, edits or deletes listing content — `/listings` and `/review/:id` are
   read-only except for the status transition. No `INSERT` into `listings.listing` happens here.

## 6. What the other services can expect from us

**portal (landlord)** — reads its own `listings.listing` rows back after a review:
* `status` is one of the five CHECK values (`draft|submitted|live|rejected|deactivated`);
  after a decision it is `live` or `rejected`.
* `rejected` rows always carry a non-empty `reject_reason` (≥10 chars) written by staff —
  that string is what the landlord sees in the portal, plus
  `listings.status_history` (ordered by `at`) for the timeline of past rejects.
* `updated_at` moves with the decision, so the portal's "last changed" display matches.
* `submitted → live` is the *only* way a listing appears on the marketplace;
  `live ⇄ deactivated` and `draft → submitted` stay with the portal, and
  `rejected → submitted` happens when the landlord edits and resubmits there.

**web / chat / notification consumers** — tail the outbox:
`SELECT * FROM platform.events WHERE id > :last ORDER BY id` and will see
`listing.status.changed` with `{listing_id, to, by}` (e.g. web drops a de-listed
listing from cache, the in-app bell renders a notification for the landlord).

**Photos** — portal owns where the bytes live (`CONTRACTS §7`: a local directory by default, an
Azure Blob container in prod) and hands every reader an **absolute** url, so staff renders what it
is given:

```
http://portal.accofinder.localhost/media/photos/<uuid>.jpg
```

`core/MediaUrl.js` is the fallback for a row that arrives with only its storage key: a stored
`photos/<uuid>.jpg` becomes `<CF_MEDIA_BASE>/media/photos/<uuid>.jpg` (no duplicated `photos/`
segment), a bare filename gets the `photos/` prefix, and an already-absolute URL is passed
through unchanged.

## 7. Verification performed

* `node --check` on all 24 JS files.
* Anonymous: `302` (pages) and `401`/`403` JSON (API) as specified above; `404` page + JSON.
* Role gate: seeker session → `403` "Staff access only" page and `403` JSON on the review API.
* SSO: real login on the account service (`staff@accofinder.local`) → `/api/me` `200`
  with `staff:true`; `/api/logout` deleted the `account.sessions` row and `/api/me`
  answered `401` immediately (cache invalidated).
* Review flow against a `submitted` fixture listing: approve → `live`, reject → `rejected` +
  reason; verified `listings.status_history`, `staff.review_log` (pre-change snapshot with the
  old status) and `platform.events` rows via `psql`.
* Guards: double review `409`, decision on a `draft` listing `409`, unknown listing `404`,
  short reject reason `400`, bad decision value `400`.
* Concurrency: two parallel decisions on the same listing → exactly one `200` + one `409`,
  one history/log/event row each.
* Atomicity: with a temporary trigger raising on `listings.status_history`, the decision
  returned `500` and left status/history/log/events untouched.
