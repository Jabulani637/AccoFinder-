# services/portal — AccoFinder landlord portal

`http://portal.accofinder.localhost` (dev port **3100**) — the product a landlord actually
uses: sign in with the shared `cf_session` cookie, create and edit listings, upload photos,
submit for staff review, then accept or decline applications.

Node.js 20 + Express 4 + EJS, CommonJS, no framework. Layering is strict
(CONVENTIONS.md): `Controller → Service → Repository → PostgreSQL`, one class per file.

* Writes only to the tables this service owns: `listings.listing`, `listings.listing_amenity`,
  `listings.listing_photo`, `applications.application`, plus the two append-only shared tables
  a lifecycle change must touch atomically: `listings.status_history` and `platform.events`.
* Reads `listings.taxonomy_*` and `listings.amenity` read-only (seeded by `db/seeds`).
* **Reads no `account.*` table.** Identity comes over HTTP only — see “Identity” below
  (CONTRACTS §1; one DB per service is being enforced, task #8).

## Run it

From this directory (`services/portal`):

```bash
npm install
cp .env.sample .env        # then set CF_INTERNAL_SECRET to the dev value
npm start                  # or: npm run dev (node --watch), or node src/server.js
```

Start it alongside the other services and the gateway (:80), which routes
`portal.accofinder.localhost` here. Starting the process directly is fine — hit
`http://127.0.0.1:3100` for the API — but the browser only sends the shared
`.accofinder.localhost` cookie when you go through `http://portal.accofinder.localhost`,
which is where the HTML pages work.

Requires: PostgreSQL on `CF_DB_HOST:CF_DB_PORT` with `db/schema.sql` + `db/seeds/*` loaded,
and the account service (`services/account`, :8000) running — without it every request
degrades to a 503 “identity service is not responding” page instead of crashing.

Sign in as the dev landlord `landlord@accofinder.local` / `Landlord1234!` (user id 3).
The portal only serves role `landlord`; any other role gets the 403 page, and suspended
users are rejected too (CONTRACTS §2).

## Config (`CF_*`; real process env wins over `.env`)

| Key | Default | Notes |
|---|---|---|
| `CF_SERVICE` / `CF_ENV` / `CF_PORT` | `portal` · `development` · `3100` | |
| `CF_DB_HOST/PORT/NAME/USER/PASSWORD` | 127.0.0.1 · 5433 · accofinder · acco_service | no `search_path`; every repository fully qualifies its tables |
| `CF_DB_POOL_MAX` / `CF_DB_SSL` | `6` / `false` | |
| `CF_COOKIE_NAME` / `CF_COOKIE_DOMAIN` / `CF_COOKIE_SECURE` | `cf_session` · `.accofinder.localhost` · `false` | minted by services/account, read-only here |
| `CF_ACCOUNT_API` | `http://127.0.0.1:8000` | **identity origin** — `GET /api/session/validate`, `GET /api/users/:id`, `POST /api/logout` |
| `CF_INTERNAL_SECRET` | dev fallback in `Config.js` | sent as `X-Internal-Token` on every identity call; set it in every real env |
| `CF_IDENTITY_TIMEOUT_MS` | `2000` | per identity call (§9.1.2 request-path cap); slower/failed calls ⇒ 503 `identity_unavailable` |
| `CF_SESSION_CACHE_MS` / `CF_SESSION_CACHE_MAX` | `60000` / `500` | in-process identity cache (keyed by `sha256(token)`) |
| `CF_ACCOUNT_WEB_URL` / `CF_CHAT_URL` / `CF_CHAT_WEB_URL` / `CF_SELF_URL` | see `.env.sample` | login redirect, chat API origin, chat deep links |
| `CF_MAX_PHOTOS` / `CF_MAX_PHOTO_BYTES` | `8` / `5242880` | upload limits (CONTRACTS §7) |
| `CF_MEDIA_BACKEND` | `disk` | `disk` = `storage/photos/`, `blob` = Azure container over REST |
| `CF_AZURE_BLOB_ENDPOINT` / `CF_AZURE_CONTAINER` / `CF_AZURE_BLOB_SAS` | unset | blob backend only; the SAS is the whole authorisation |
| `CF_MEDIA_PUBLIC_BASE` | per backend | origin every `<img src>` uses: `CF_SELF_URL/media`, or the container/CDN URL |
| `CF_MEDIA_TIMEOUT_MS` | `15000` | one upload's budget — the outbound call §9.1.2 does not cap at 2 s |

Uploads are staged in `tmp/uploads/`, verified there, then written to the media backend under the
key the DB holds (`photos/<uuid>.<ext>`). On disk that key is a path under `storage/`, which this
service publishes at `/media`, so a photo reads back as `/media/photos/<uuid>.jpg` (CONTRACTS §7).
Every API response also carries the absolute `url` (§8.1).
`/static` is the repo-wide design system (`shared/ui`), `/assets` is `public/`.

## Identity (why there is no AccountRepository)

`src/core/IdentityClient.js` is the single door to `account.*`:

* `validate(token, cookieHeader)` → forwards `X-Internal-Token`, `X-Session-Token` and the raw
  `Cookie:` to `GET /api/session/validate`. A 401/403 is cached as “no session”; a 404/5xx or a
  transport failure raises `HttpError(503, 'identity_unavailable')` so pages render the friendly
  “try signing in again” state instead of a stack trace.
* `user(id)` / `users(ids)` → `GET /api/users/:id` public cards for display names, avatars and
  cities. These never throw: unknown/absent users fall back to `User #<id>`.
* Results are cached for `CF_SESSION_CACHE_MS` (`/api/health` and the log line
  `session_cache=` expose hit/miss counters).

`src/core/SessionAuth.js` consumes that client (no cache of its own) and enforces role
`landlord` + not-suspended for every page and every `/api/*` route. Applicant names on the
applications page and “who changed this status” names on the listing history are hydrated per
request from the same client, so no SQL here touches the identity schema.

## Routes

HTML pages (all landlord-gated, EJS):

| Method + path | What it is |
|---|---|
| `GET /` | dashboard: counts, newest applications, recent status changes |
| `GET /listings` | the landlord’s listings, filter `?status=` |
| `GET /listings/new` | create form |
| `GET /listings/:id/edit` | edit form |
| `GET /listings/:id/photos` | photo manager |
| `GET /applications` | applications inbox, filters `?status=`, `?listing=` |

HTML form actions (302 + flash; validation errors re-render the form):

| Method + path | Handler |
|---|---|
| `POST /listings` | create (saves a draft unless the submit button asked for full validation) |
| `POST /listings/:id/save` | update |
| `POST /listings/:id/submit` | a landlord's own listing: draft/rejected → live; staff acting on it: draft/rejected → submitted |
| `POST /listings/:id/deactivate`, `POST /listings/:id/reactivate` | live ⇄ deactivated |
| `POST /listings/:id/photos` | multipart upload, field `photos`, up to `CF_MAX_PHOTOS` files |
| `POST /photos/:id/delete` | remove a photo row and unlink the file |
| `POST /applications/:id/decision` | `accept` / `decline` (+ optional note) |
| `POST /applications/:id/chat` | asks chat for a landlord↔applicant conversation, redirects to it |

JSON API (CONTRACTS §4) — same handlers as the form routes in most cases; every `/api/*`
write requires `X-Requested-With: fetch` (SameSite=Lax + this header is the CSRF guard) and
answers `{"error":{"code","message"}}` with a proper status.

| Method + path | Notes |
|---|---|
| `GET /api/health` | no auth, no DB — liveness probe for the gateway |
| `GET /health` | DB reachability, identity-cache stats, stored-photo count |
| `GET /api/me` | current session user (id, name, email, role, `is_suspended`) + cache stats |
| `POST /api/logout`, `POST /logout` | clears the local cookie and asks account to revoke the session (`session_revoked: true/false`) |
| `GET /api/taxonomy` | categories/types/amenities for the form |
| `GET /api/listings/mine`, `GET /api/listings/:id` | own listings (`GET /api/listings/mine?status=draft`) |
| `POST /api/listings`, `PUT /api/listings/:id` | create / update (body `mode=full`, or form `action=continue`, runs the strict rule set; otherwise lenient draft) |
| `POST /api/listings/:id/submit` · `/deactivate` · `/reactivate` | lifecycle; each appends `listings.status_history` + a `listing.status.changed` event |
| `GET/POST /api/listings/:id/photos`, `DELETE /api/photos/:id` | photo management |
| `GET /api/applications`, `GET /api/listings/:id/applications` | inbox, grouped by listing |
| `PUT /api/applications/:id/decision` | pending → accepted/declined (+ `application.status.changed` event) |

Listing statuses and their legal moves (CONTRACTS §5): `draft → submitted → live | rejected`,
`rejected → submitted`, `live ⇄ deactivated`; applications `pending → accepted | declined |
withdrawn`. A landlord posting their own accommodation goes `draft/rejected → live` directly —
it is their property and their call — via `ListingService.submit()`, which uses the `publish`
transition for that role. The `submitted → live | rejected` queue is for listings staff add on
another member's behalf (portal `/internal/...` with `submit=true`), where staff (:3200) is the
only service that approves or rejects.

## Layout

```
src/server.js            entry point — new Portal().start()
src/Portal.js            composition root: core → repos → services → controllers → route table
src/core/                Config Db Cookies Flash Photos MediaStore Http HttpClient HttpError
                         IdentityClient SessionAuth App Logger Validators
src/repositories/        SQL only: Listing Photo Application Taxonomy Event
src/services/            rules: Listing Photo Application Chat ChatMessages Dashboard Taxonomy
src/controllers/         thin HTTP adapters (dual HTML/JSON flavours): Page Listing Photo Application Session
src/views/               dashboard · listings · listing-form · photos · applications (+ errors/*)
public/portal.js         progressive enhancement (fetch calls with the CSRF header)
storage/photos/          disk backend's files, published at /media/photos
tmp/uploads/             multer staging: verified here, then handed to the media store
```

## Notes for the integrator

* `platform.events` is still one shared outbox table for the whole platform (CONTRACTS §3.4);
  the per-service split is task #13. The portal only ever inserts `listing.*` /
  `application.*` events.
* Photo uploads are sniffed for real jpg/png/webp magic bytes, not file extensions, and rejected
  with 415 otherwise.
* CONTRACTS §8 (portal as the listing domain's owner) is implemented as the token-guarded
  `/internal/*` routes in `src/Portal.js` — taxonomy, listing search/create/show, photo upload,
  transitions, pricing, promotions and reply-time batches. `services/staff` and `services/web`
  call them with `X-Internal-Token`; no listings SQL lives outside this service.
