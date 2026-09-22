# AccoFinder — Inter-Service Contracts (v1)

Every service MUST implement/consume exactly these shapes. Changes require bumping `v`.

## 1. Session cookie (SSO) + identity **via API** (user mandate: services talk over HTTP, not DB)

- Name: `cf_session` — Domain `.accofinder.localhost` (prod: `.accofinder.com`), `HttpOnly`,
  `SameSite=Lax`, `Path=/`, no `Secure` flag in dev (http), set **only** by services/account.
- Value: 64 hex chars (256-bit random). DB stores `sha256(value)` in `account.sessions.token_hash`.
- **Every other service validates identity by calling the account service** — never by querying
  the `account` schema (that read grant is revoked at integration to make it structural):

```
GET http://127.0.0.1:8000/api/session/validate
Headers:  X-Internal-Token: <CF_INTERNAL_SECRET>
          X-Session-Token:  <cf_session cookie value>
200 → { "user": { "id", "email", "full_name", "role", "is_verified" } }
401 → { "error": { "code": "unauthenticated" } }
```

- Likewise, user display info (landlord card, applicant name, chat counterpart) comes from
  `GET http://127.0.0.1:8000/api/users/:id` — same internal header.
- Each service implements this with one class (`IdentityClient` / `SessionAuth`) holding a 60 s
  in-process cache keyed by token hash, per CONTRACTS §1, so pages don't add a hop per asset.
- If the account service is unreachable, services show a friendly
  "identity service unavailable" state (503) — never an unhandled crash.
- `CF_INTERNAL_SECRET` lives in every service's `.env` (shared dev value `acco-dev-secret-2026`).

## 2. Roles & registration verification (2FA)

`seeker` | `landlord` | `provider` | `staff` | `admin` (single role per user row:
`account.users.role`). Portal requires `landlord`; provider portal requires `provider`;
staff portal requires `staff` or `admin`; applying/chat/requesting-maintenance requires
`is_verified = true`. `is_suspended = true` blocks login and all services (validate response
carries it; SessionAuth in each service must reject suspended users). Staff/admin accounts are
created via the account service seeder or promoted by existing staff (management).

**Member-facing words vs the slugs.** The registration picker asks "Choose what you are here for"
and offers **A tenant** (`seeker`), **A property owner** (`landlord`), **A service provider**
(`provider`), **Staff** (`staff`) — `PageController::baseVars()`. The slugs are what every role
gate in every service checks, so only the labels change. `admin` is deliberately not selectable.

**Each role lands on its own portal.** `roleLanding` (same function) maps `seeker` → www,
`landlord` → portal, `provider` → provider portal, `staff`/`admin` → staff portal, and the
register and verify pages use it whenever nothing asked for a specific `next`.

**The bar they land on is the same role.** `shared/ui/navbar.js` keys its link table by
`(app, role)`, so www shows a tenant Home/Search/Messages/Applications/Profile, a property
owner Home/Search/Notifications/Portal, a provider Home/Search/Jobs/Market/Notifications/Portal
and staff Home/Search/Portal; signed-out browsing keeps the marketplace set. The mount carries
what the bar cannot guess: `data-role` (printed server-side so the first paint is already the
right shell — `/api/me` only re-paints if it disagrees) and `data-portal-url`,
`data-provider-url`, `data-notify-url`, `data-staff-url` for links that leave the host.
Attributes rather than a `window.CF_NAV` script because the Node services serve
`script-src 'self'`. A link whose origin was never supplied is dropped, never guessed.
Labels stay words, never icons.

**Registration ends in a verification challenge, never straight in:**
1. `POST /api/register {full_name, email, password, phone, role}` → 201
   `{user_id, verification:{required:true, channels:["email","sms"], sent_to:[email, phone]}}`.
   The user is created with `is_verified=false` and a code is queued on every channel the
   account can reach: `email` always, `sms` when a phone is on file (`channels` lists them).
   In dev, `CF_DEV_REVEAL_OTP=true` adds `verification.dev_codes:{email,sms}` so the pages are
   testable without credentials; `CF_AUTO_VERIFY_ON_REGISTER=true` (dev default) skips the
   challenge entirely and no `verification` block is returned — production ships `false`.
2. A 6-digit code (account.otp_codes, `CF_OTP_TTL_MINUTES` expiry, `CF_OTP_MAX_PER_WINDOW` per
   `CF_OTP_RESEND_WINDOW_SECONDS`) is delivered via **Twilio Programmable Messaging** (`sms`)
   or email (`email`) — the user picks; `sms` with no phone on file → 422 `phone_missing`.
3. `POST /api/verify {email, code}` → correct code flips `is_verified=true`, cancels the other
   pending codes and logs the user in: 200 `{ok, user, verified_via, token}` + `cf_session`
   cookie. Wrong/expired → 400 `invalid_code`; not 6 digits → 422.
4. `POST /api/verify/resend {email, channel}` → 200 `{ok, channel}`. Over the throttle → 429
   `too_many_codes`. Unknown email → 200 `{ok}` (no enumeration).
5. Login while unverified → 403 `{"error":{"code":"account_unverified"}}`, but only when
   `CF_REQUIRE_VERIFIED_LOGIN=true`; the flag exists so a deployment can open 2FA enforcement
   without breaking accounts created before it.

**Password reset (link pathway, distinct from OTP):** `POST /api/password/forgot {email}` always
answers 200 `{"ok":true}` (no account enumeration; `dev_link` under `CF_DEV_REVEAL_OTP` only); if
the email exists it emails a link `account…/reset?token=…` whose sha256 hash lands in
`account.password_resets` (`CF_RESET_TTL_MINUTES`, single use).
`POST /api/password/reset {token, password, password_confirm}` validates the token and password,
sets the new hash, marks the token used, cancels outstanding OTPs and **deletes every session for
that user** → 200 `{ok, sessions_revoked}`; used/expired/unknown token → 400 `invalid_reset_link`.
`/reset` renders the HTML form (and a "link is not valid" card when `?token` is missing).
Dev with no SMTP configured: `ConsoleMail` logs the link to logs/account.log.

Twilio config lives ONLY in services/account/.env: `CF_MAIL_TRANSPORT` / `CF_SMS_TRANSPORT`
(`console` | `twilio`), `CF_TWILIO_ACCOUNT_SID`, `CF_TWILIO_AUTH_TOKEN`, `CF_TWILIO_FROM_sms`,
`CF_TWILIO_FROM_email`. No Composer: `TwilioSms` / `TwilioMailer` call the Twilio Messages REST
API over HTTPS (Basic auth) with stdlib streams. When the transport asks for Twilio but
credentials are missing, `TransportFactory` logs a warning and degrades to the console transport
— sign-up never 500s because of a credential gap. Other services never send SMS/email from
verification flows — those are account-service-owned (the notification engine uses its own
separate SMTP/SMS credentials per Phase 5 brief).

**Every role lands on its own portal, never the same page** (explicit `?next=` always wins):
`seeker → http://accofinder.localhost` (own profile + feed lives here), `landlord →
http://portal.accofinder.localhost`, `provider → http://provider.accofinder.localhost`,
`staff`/`admin → http://staff.accofinder.localhost`. The account service's register/login pages
resolve this from the user's role after verification; all portals share the same Facebook-style
design system but render different products per role (ARCHITECTURE "Role-based front doors").

## 3. Event envelope (WebSocket + platform.events outbox)

```json
{
  "v": 1,
  "id": "uuid-of-event",
  "type": "chat.message.new | chat.message.status | chat.typing | location.update | listing.status.changed | application.status.changed | service_request.status.changed | provider.job.assigned | notification.request",
  "ts": "ISO-8601",
  "actor": "user-id or service-name",
  "payload": { }
}
```

### 3.1 `chat.message.new` payload
```json
{ "conversation_id": 42, "message_id": "uuid", "sender_id": 7,
  "body": "…", "seq": 123 }
```
### 3.2 `chat.message.status` payload
`{ "message_id": "uuid", "status": "sent|delivered|read", "at": "ISO-8601" }`
Client→server frames: `chat.message.send {conversation_id, body, client_ref}`,
`chat.status.mark {message_id, status:"delivered"|"read"}`, `presence.ping`.
### 3.3 `location.update` payload (Phase 1 contract)
`{ "lat": 0.0, "lng": 0.0, "accuracy": 0, "source": "gps"|"ip" }`
Phase 1 brief roles mapped onto this platform: **producer** = web `/location` page,
**relay** = the chat service WebSocket (the standalone relay was deliberately merged into it —
one generic versioned-envelope pipeline instead of two socket servers), **consumer** = the
Google Maps embed on listing/search pages (§4 web). Producer rules the brief mandates and the
web client must honour: `navigator.geolocation` first; on denial/unavailability/timeout fall
back to an IP-geolocation lookup and mark `source:"ip"`; handle drop/reconnect with backoff;
coordinates are never stored server-side beyond the live frame.
### 3.4 Outbox (data push — one `events` table PER service database)
Every service writes events to its **own** database: `INSERT INTO events (type, actor, payload)`.
Consumers pull over HTTP, never SQL: `GET <owner>/api/events?after_id=N&type=x` (internal-token
header per §8). The web notification bell tails portal + provider event feeds; nothing queries
another service's database.

## 4. REST surfaces (inter-service, JSON, errors as `{"error": {"code", "message"}}`)

> Every service exposes `GET /api/health` → `{"status":"ok","service":"<name>"}` (used by the
> Azure App Service health probe and by scripts/smoke-test.mjs). Must not require auth or DB.

### services/account (PHP) :8000
- `POST /api/register` `{full_name, email, password, phone, role}` → 201 `{user_id, verification?}`;
  role ∈ `User::ROLES` (seeker|landlord|provider|staff|admin). Creates `is_verified=false` and
  queues OTP(s) per §2; the `verification` block is present only when 2FA is enforced.
  Dev: `CF_AUTO_VERIFY_ON_REGISTER=true` (default) auto-verifies and prints codes to
  logs/account.log so flows stay testable without Twilio credentials — production ships `false`.
- `POST /api/verify {email, code}` → 200 `{ok, user, verified_via, token}` + cookie · `POST
  /api/verify/resend {email, channel}` → 200 `{ok, channel}` (both per §2; `channel` defaults to
  `email`). HTML `/verify` page: `?email=…&next=…`, 6-box code entry (Facebook-style), then
  redirect to `?next` — its resend button takes the email default; an SMS code is a `channel:"sms"` post.
- `POST /api/login` `{email, password}` → sets cookie; 200 `{user}`; when 2FA is enforced and the
  account is unverified → 403 `account_unverified` (client then routes to `/verify`).
- `POST /api/password/forgot {email}` → 200 `{ok}` · `POST /api/password/reset {token, password,
  password_confirm}` → 200 `{ok, sessions_revoked}` (§2). HTML `/forgot-password` and `/reset?token=`.
- `POST /api/logout` → invalidates session. **Other services proxy their own `/api/logout` here**
  (forwarding the caller's cookie) — no service writes `account.*` directly, ever.
- `GET  /api/session/validate` (internal, §1 headers) → `{user}` / 401 — the ONLY identity check.
- `GET  /api/me` → `{user}` or 401 (validates own cookie; used by browser pages).
- `GET  /api/profile` (cf_session cookie, like `/api/me`) → `{user, profile}` — the OWNER view, so it
  carries the PII the public card withholds: `user{ id, email, phone, full_name, role, is_verified,
  is_suspended, avatar_seed, created_at, last_login_at }` and `profile{ about, city, preferences,
  updated_at }`. Creates the `account.profiles` row on first read if an old account lacks one.
- `POST /api/profile` `{full_name, city, about}` → 200 same shape as GET · 422
  `validation_failed` with `details.fields`. Writes `full_name` to `account.users` and the rest to
  `account.profiles`; `preferences` is never overwritten. Email and phone are not editable here by
  design: changing either needs a code sent to the NEW value, which §2 does not offer yet.
  Other portals render a profile by calling these two with the visitor's cookie forwarded —
  reading `account.profiles` by SQL stays forbidden (§8.4).
- `GET  /api/users/:id` → `{user}` card: `id, full_name, role, created_at, avatar_seed, city,
  about` — no PII beyond the name (§1 internal header optional).
- **Rental identity (the details a landlord needs before a lease).** These live in
  `account.tenant_profiles` and `account.profile_shares`, both of which `acco_service` was
  explicitly REVOKED on — no other service may read them by SQL, and there is no API that hands
  the whole table to a caller.
  - `GET  /api/tenant-profile` (cf_session cookie) → `{tenant, readiness}` for the owner. `tenant`
    carries the form fields, `id_number_masked` (`•••••••••9087`) / `id_number_tail` and
    `bank_account_masked` (`••••••8891`) / `bank_account_tail`,
    `sharing_allowed_at`, `updated_at`; `readiness` is `{percent, missing[]}`. **`id_number` and
    `bank_account` are always `""`** — a sealed value is never returned to its owner either, only masked.
  - `POST /api/tenant-profile` `{first_name, last_name, id_type, id_number, date_of_birth,
    nationality, gender, country, province, city, suburb, street, postal_code, employment_status,
    occupation, employer_name, employer_phone, monthly_income, bank_name, bank_account,
    bank_branch_code, occupants, has_vehicle, vehicle_desc, has_pets, pet_desc, smokes, likes,
    kin_name, kin_relation, kin_phone, kin_email, kin_address, referees[{name,relation,phone,years}]}`
    → 200 same shape as GET · 422 `validation_failed` + `details.fields`. An omitted or blank
    `id_number`/`bank_account` keeps the stored envelope; a supplied one is re-sealed. A South
    African ID must pass its Luhn check digit, and a blank `date_of_birth` is derived from it.
    `first_name`/`last_name` also sync `account.users.full_name` and `city` syncs
    `account.profiles.city`, so a member has one name and one town across the platform.
    Storage: both secrets are AES-256-GCM sealed as `v1:iv:tag:ciphertext` in
    `account.tenant_profiles.id_number_enc` / `.bank_account_enc` (`bank_account_tail` holds the
    last four, which is safe to print), with the key `CF_IDENTITY_KEY` present **only** in
    `services/account/.env`. The additional authenticated data binds the row owner
    (`accofinder.tenant_id_number:user:<id>`), so a ciphertext copied onto another member's row
    fails its tag check instead of decrypting to someone else's number.
  - **The apply gate is this list, and nowhere else** (`TenantProfileService::REQUIRED`, which also
    feeds `readiness`): `first_name, last_name, id_number, nationality, date_of_birth, country,
    city, street, postal_code, employment_status, monthly_income, bank_name, bank_account,
    kin_name, kin_relation, kin_phone, about` — `about` is the `account.profiles` biography, so
    the meter counts one answer from two tables. Everything else on the form, `likes` and
    `bank_branch_code` included, is optional and never blocks an application.
  - `POST /api/tenant-profile/share` `{listing_id, landlord_user_id}` (seeker's cookie) → 201
    `{token, shared_at}`. **Applying is the consent act**: this freezes a snapshot in
    `account.profile_shares` and returns an opaque 32-hex token. Re-sharing the same listing
    reuses the token. The token is what the caller stores — `applications.application` keeps it in
    `disclosure_token` and holds no personal data.
  - `GET  /api/tenant-profile/shared/:token` (the LANDLORD's cookie) → the frozen snapshot with the
    `id_number` decrypted for this one disclosure · 404 when the caller is not the
    `landlord_user_id` named on the row (the same answer as an unknown token, so tokens cannot be
    probed). Never called by anything but account's own HTTP surface, and never by SQL.
- HTML pages: `/register`, `/login` (served by PHP itself; `?next=` URL to return to after success).
- `GET /healthz` and `GET /api/health` → `{status:"ok", service, env, database:"ok"}`, or 503
  `{status:"degraded", database:"unreachable"}` when `SELECT 1` fails. No auth, no session.

### services/chat (Python) :4000
- `POST /api/conversations` `{listing_id, applicant_user_id, landlord_user_id, first_message}` → `{conversation}` (called by web when a seeker messages about a listing / after apply).
- `GET  /api/conversations` → caller's conversations (by cookie).
- `GET  /api/conversations/:id/messages?after_seq=0` → history.
- `WS   /ws` → cookie-authenticated; join=conversation ids; envelopes per §3.

### services/web :3020 (public API consumed by browser + portal UI)
- `GET /api/listings?cat=&type=&min=&max=&q=&city=&page=&sort=newest|price_asc|price_desc|recommended`
  → live listings only (price_asc = "check cheaper ones"; recommended = ranked for the signed-in
  seeker from their saved preferences).
- `GET /api/listings/:id`, `POST /api/listings/:id/apply {message, move_in_date, occupants,
  monthly_income, employment}` — one-click apply: the detail page prefills everything from the
  seeker's saved profile/preferences. → 201 `{application}` with `disclosure_shared: true|false`,
  409 `already_applied` (the `UNIQUE (listing_id, applicant_id)` constraint decides), 400
  `validation_failed`.
  - **An incomplete profile cannot apply** — 409 `profile_incomplete` whose `details` carry
    `missing[]` (the account slugs), `missing_labels[]` (the same in the member's words) and
    `profile_url`. www does not keep its own copy of the rule: it calls account and passes the
    `readiness.missing` straight through, so the meter, the listing card and this 409 cannot drift.
    The listing page reads the same list — with a gap the apply card offers no button at all, only
    the list and a link to `/profile`. `POST /listing/:id/apply` (no-JS) flashes "Still needed: …"
    and redirects to `/profile`.
  **Applying is the consent act** (`POST /api/tenant-profile/share`, account, above), so www freezes
  the disclosure *before* the row exists and stores only the 32-hex token in
  `applications.application.disclosure_token` — never a name, address or ID number. If account
  cannot answer, the apply is refused and **nothing is filed**, rather than an application no
  landlord can assess. A share is per (tenant, listing): re-applying refreshes the frozen copy.
- **Apply once, apply to many:** `POST /api/listings/bulk-apply {listing_ids[], message,
  move_in_date, occupants, monthly_income, employment}` → `{results[], applied,
  already_applied, redirect_url, profile_url}`, **201** when anything was filed and **200** when
  nothing was. `results[]` holds one row per listing asked for, each with `listing_id` and an
  `outcome` of `applied` (plus `application_id`, `status`, `status_url`), `already_applied` or
  `not_available` — a place the member already applied to, or one that has gone, is that row's
  news and does not stop the run. A run is capped at 20 listings. The gate is asked **once** for
  the whole run, so five places cost one call to account, and an identity outage stops the run
  (502) rather than filing applications no landlord can assess. `POST /bulk-apply` is the same
  answer for a browser without JavaScript: a real `<form>` of `listing_ids` checkboxes that
  redirects to `/applications` with a flash saying how many went out.
  `/search` offers the panel only on the verdict the listing page already uses
  (`applyGate.ready`), prefilled from `ProfileService.gate().defaults` — the member's own saved
  first name, occupation, income and household size, put into landlord words. Nothing about the
  profile is posted to a listing beyond the four non-secret answers.
- **Share with friends:** the result card and the listing page both carry a share control
  (`navigator.share` where the browser has one, copy-the-link where it does not). It shares the
  public listing URL only; no member data travels with it.
- `GET /api/taxonomy` → category→type tree.
- **Own profile:** `GET /profile` (page) and `GET/POST /api/profile` (fetch) + `POST /profile` (no-JS
  form fallback) → both forward the visitor's `cf_session` to account's `GET/POST /api/profile`
  (above). www holds no identity SQL; when account cannot answer the card still renders from the
  session and the editor is replaced by an "editing is paused" notice (§9.3).
- **Landlord details on the same page:** `GET/POST /api/tenant-profile` and `POST /tenant-profile`
  forward to account's tenant-profile endpoints with the visitor's cookie — no SQL, no local copy.
  The page also lists `applications.application` rows for the member (their own, via
  `ApplicationService.listForUser`). An identity outage costs the 29-field form, not the page, and a
  rejected no-JS submit re-renders with the typed answers plus per-field messages rather than
  flashing and losing them.
- **Maps & place-aware search** (Google Maps Platform; key in web's `.env` only,
  `CF_GOOGLE_MAPS_API_KEY`, consumed server-side — never exposed to browsers):
  - listing detail embeds a Google Map (`lat`/`lng` are on the listing; embed iframe for the map,
    static map or JS API for "how it looks");
  - `GET /api/listings/:id/nearby` → places around the property, grouped by kind
    (`school`, `work`/office, `mall`, `shop`, `hospital`, `transport`) via Places Nearby Search —
    web caches per listing (24 h) so Google quota isn't spent on every page view;
  - `GET /api/places/geocode?q=` → used by search's "near me / near X" box;
  - `GET /api/search/near {lat,lng,radius_m,min,max,cat…}` → live listings inside a radius,
    cheaper-first ordering available.
- **Seeker preferences + recommendations:**
  - `GET/PUT /api/me/preferences {max_rent_zar, cities[], category_ids[], must_have_amenity_ids[],
    commute:{label, address, lat, lng}?, school?:{...}}` (stored `listings.seeker_preference`,
    written by web through portal's internal API per §8.1 once DBs are split);
  - `GET /api/recommended` → live listings ranked against those prefs (price under budget, city,
    type, amenities; if a commute place is saved, Google Distance Matrix adds a travel-time
    score, cached); the feed shows a "Because you want…" chip on ranked results;
  - the nearby-places panel answers "how far is my work/school/mall from this place".

### services/portal :3100 (landlord; all routes need `landlord`)
- Owns listing CRUD: `POST/PUT /api/listings`, `POST /api/listings/:id/submit|deactivate|reactivate`,
  `GET /api/listings/mine`, `GET /api/listings/:id/applications`,
  `PUT /api/applications/:id/decision {accept|decline}`.
- **Rental details behind an application.** `GET /api/applications/:id/identity` (landlord's cookie,
  only for an application on one of their own listings) → 200 `{application_id, available: true,
  shared_at, tenant}` · `{application_id, available: false, reason:
  'not_shared'|'unavailable'|'expired'}`, 404 when the application is not on their listings. It
  reads `applications.application.disclosure_token` and calls account's
  `GET /api/tenant-profile/shared/:token` with the landlord's own cookie — the token alone grants
  nothing, and portal stores no copy of any of it (no PII column, and the read is deliberately
  never cached). `/applications` uses
  the same path through a plain link, `?identity=<application_id>`, so the reveal works with
  JavaScript switched off and costs exactly one account call per expansion. An identity outage
  shows a "try again in a moment" note on that row instead of a 500: the landlord can still decide.
- Listing form includes a **Google map pin picker** to set `lat`/`lng` (address geocoding;
  `CF_GOOGLE_MAPS_API_KEY` also lives in portal's `.env`) — seekers' maps depend on landlords pinning.

### services/staff :3200 (staff/admin)
- `GET /api/review-queue` (submitted listings), `POST /api/review/:listing_id
  {decision: approve|reject|takedown|restore, reason}`. All four go through portal (§8.3) — staff
  write no listing row. `approve` (submitted/deactivated → live) and `restore` (deactivated → live)
  accept an optional note; `reject` (submitted → rejected) and `takedown` (live → deactivated)
  require a reason of 10+ characters and answer 400 `reason_required`/`reason_too_short` before
  anything is filed. A decision that no longer fits the row's current status answers 409.
  Each accepted decision writes `listings.status_history` + `staff.review_log` + an outbox event.
- `GET /api/review/:listing_id` → `{…, actions: [{decision,label,target,style,reason: required|optional,
  min_reason}], moderable, taken_down_by, past_rejections}`: the review screen renders exactly the
  actions this listing's status allows (`submitted` → approve/reject, `live` → takedown,
  `deactivated` → restore) instead of a fixed pair.
- Management (Phase 6): `GET /api/users` (+search/filter role/verified/suspended),
  `POST /api/users/:id/suspend|unsuspend|set-role|verify|unverify` → every one of them is a call to
  account's internal API (below), audit into `staff.user_admin_log`; `GET /api/provider-queue`
  (verification='pending' profiles),
  `POST /api/providers/:id/verify|suspend-provider` → sets `maintenance.provider_profile.verification`.

### services/account — additional INTERNAL endpoints (staff management reads + writes)
- `GET /api/internal/users?q=&role=&verified=&suspended=&page=&per_page=` → `{users,total,page,per_page}`,
  newest member first. `verified`/`suspended` are tri-state: empty or `all` does not filter.
- `GET /api/internal/users/:user_id` → `{user}` · 404. Both carry
  `id, email, phone, full_name, role, is_verified, is_suspended, avatar_seed, created_at, last_login_at`
  — the email, phone and account state that `GET /api/users/:id` (§1 public card) deliberately hides, so
  these two answers only ever leave through `X-Internal-Token` and never to a browser.
- `POST /api/internal/admin/:user_id {action: suspend|unsuspend|set_role|set_verified, role?, verified?, admin_id, reason}`
  (X-Internal-Token required) → `{ok, user}` with the same internal shape; updates account.users (only PHP
  writes identity), staff service logs to `staff.user_admin_log`. Suspension also drops every live session of
  that member, so their next `POST /api/login` answers 403 `account_suspended`; `set_verified` is a badge and
  deliberately leaves sessions alone.

### services/provider :3300 (provider.accofinder.localhost — requires role `provider`)
- `GET /api/mine/profile` / `PUT /api/mine/profile` (business_name, trades[], service_areas[],
  bio, phone_public, availability toggle) → `maintenance.provider_profile`.
- `GET  /api/jobs?state=open|active|done` → service_requests assigned to me
  (join listing + tenant name via account API).
- `POST /api/jobs/:id/accept {quote_zar?, scheduled_for?}` (assigned→in_progress when accepted,
  we set started_at), `POST /api/jobs/:id/complete {completion_notes}` (in_progress→completed).
  Every transition: status_history + outbox `service_request.status.changed`.
- `GET /api/directory?trade=&area=` → providers visible to landlords (verified + own shortlist;
  profile + rating avg from confirmed requests). Landlord shortlist management lives in PORTAL
  (`/api/providers`), not here.

### services/web :3020 — maintenance additions (tenant side)
- `GET /maintenance` (my requests; only listings where I have an ACCEPTED application = I'm the
  tenant), `GET /maintenance/new?listing_id=`, `POST /api/maintenance {listing_id, category_id,
  title, description, urgency}` → validates accepted-application tenancy, INSERT service_request
  (status pending, landlord_id from listing) + outbox event; `POST /api/maintenance/:id/cancel`.
  Photos: upload later phase (request_photo table ready).

### services/portal :3100 — maintenance additions (landlord side)
- `GET /maintenance` (requests on my listings), `POST /api/maintenance/:id/approve|decline {note}`,
  `POST /api/maintenance/:id/assign {provider_id, quote_zar?, scheduled_for?}` (approved→assigned,
  outbox `provider.job.assigned`), `POST /api/maintenance/:id/confirm {rating}` (completed→confirmed),
  provider directory picker (saved first via `POST /api/my-providers {provider_id}` →
  landlord_provider, "My providers" list). Ownership checks everywhere (landlord_id = me).

### services/notify :3400 (notification engine — Phase 5 brief; internal trigger API)
- `POST /api/notify {recipient_user_id, kind, title, body, link?, channels:["inapp","email","sms"], owner_user_id?}`
  (X-Internal-Token; called by ANY service or the system itself). In-app is always attempted and free;
  email/SMS are attempted only when the owner's entitlement says so — otherwise `{skipped:"no_entitlement"}`.
  Returns `{notification_id, delivery:[{channel,status}]}`.
- `GET /api/mine/inbox?after_id=` (browser, by cookie) → the user's in-app notifications + unread count
  (this is what the nav bell reads; replaces outbox-tailing in §6).
- `POST /api/mine/read {ids}` → marks in-app notifications read (the ONLY channel with read state).
- `GET/PUT /api/mine/entitlements` (landlord only — the owner-facing toggle; premium per Phase 5:
  enabling email/SMS requires an active `landlord_pro`+ subscription, checked against payments §8.6).
- `POST /internal/billing/mark-billed {ids}` (payments calls after adding usage to an invoice).
- `GET /internal/usage?owner_user_id=&from=&to=` → unbilled email/SMS usage rows.
- `GET /api/events?after_id=`; `GET /healthz`.

### services/payments :3500 (pay.accofinder.localhost — the ONLY service that touches money)
- Browser (by cookie, each role sees only its own money):
  `GET /api/mine/billing` (subscriptions, charges, payouts summary),
  `POST /api/mine/checkout {kind, listing_id?|request_id?|plan_code?}` → `{checkout_url, reference}`
  (Paystack hosted checkout / inline identify-init for saved cards),
  `PUT /api/mine/default-card`, `POST /api/mine/subscription {plan_code|cancel:true}`,
  `GET /api/mine/invoices/:id` (receipt view).
- Internal (§8, X-Internal-Token): create money for other domains, never move it yourself:
  `POST /internal/charges {user_id, kind, amount_zar, listing_id?|request_id?}` → `{charge, checkout_url}`,
  `POST /internal/payouts {user_id, amount_zar, note}` (landlord→provider job payment minus platform fee),
  `GET /internal/charges?request_id=|listing_id=|user_id=` → statuses for portal/provider/web UI.
- `POST /api/webhooks/paystack` — signature-verified (`X-Paystack-Signature`), deduped by
  `gateway_event(source,event_id)`, drives ALL state: charge.paid → `paid` + outbox event;
  failed/bounced → `failed`; transfer success/mismatch → payout states. Gateway is source of truth.
- `GET /api/events?after_id=`; `GET /healthz`. Admin/staff-only: refunds + plan config later (Phase 7.1).

Per-portal integration (the "payments in each" mandate): web embeds an optional application-fee /
deposit step at apply time; portal shows Plans & Billing + pays job invoices; provider shows
Earnings & Payouts; staff gets a read-only Ledger page. All four RENDER via the shared design
system — same look, different product per role (ARCHITECTURE "Role-based front doors").

## 5. Listing / application / maintenance state machines

```
listings.status:  draft → submitted → live | rejected;  live ⇄ deactivated; rejected → submitted
                  draft ──landlord──→ live            (Save & Post skips the queue)
applications.status: pending → accepted | declined | withdrawn   (accepted → declined still allowed = cancel)
service_request.status:
  pending ─landlord→ approved ─landlord(assign)→ assigned ─provider(accept)→ in_progress
          ─provider(complete)→ completed ─landlord(confirm+rating)→ confirmed   [DONE]
    ├─landlord→ declined (terminal, note required)
    └─tenant  → cancelled (allowed while pending or approved, not after assignment)
```

**listing (as built):** the same completeness gate (§5's `Validators.completeness`) guards every
path to `live`, and the destination of a submit is decided by the **actor's role**, not by two
code paths: a landlord's `Save & Post` (or `POST /api/listings/:id/submit`) goes `draft|rejected
→ live` directly, while the identical call made by staff on a member's behalf goes
`draft → submitted` and waits in the review queue. From `live` the landlord may `deactivate`
their own listing and undo it; staff may `takedown`, which additionally writes
`listings.listing.taken_down_by` and puts their reason in `reject_reason` — after that the
landlord's `reactivate` answers 403 and only a staff `restore` (or `approve`) clears the stamp.
A rejection or take-down is the only moment a `deactivated`/`rejected` row carries a reason a
member has to read; a self-pause does not.
"Tenant" = seeker with an **accepted application** on that listing (that is what makes them the
occupant entitled to raise maintenance).

Every transition appends to the matching history table (`listings.status_history` or
`maintenance.request_status_history`, with from/to/reason/by_user) and emits the corresponding
outbox event (`listing.status.changed` / `application.status.changed` /
`service_request.status.changed`).

**application (as built):** `pending → accepted | declined | withdrawn`, where accepted → declined is
how a landlord cancels. An accept also opens the chat conversation and emits `application.accepted`;
the applicant moves their own row with `POST /api/applications/:id/withdraw`. The row stores a
`disclosure_token` and no personal data — the applicant's details live in the frozen
`account.profile_shares` snapshot (§2), which only `landlord_user_id` may read.

```
charge.status:   pending → auth → paid | failed;  paid → refunded (staff)
payout.status:   pending → in_transit → paid | reversed
subscription:    active → past_due (invoice failed) → canceled; renews via webhook
```
Only webhooks move charge/payout states (never a UI click); every move writes `money_history`
+ an outbox event (`charge.paid`, `payout.completed`, `subscription.renewed|canceled`).

## 6. Cross-service notification rule (updated: Phase 5 engine now exists as a build target)

Services do NOT send email/SMS themselves and do not write notification rows. Anything that
wants a user notified calls the notification engine's trigger API (`POST /api/notify`, §4) —
in-app lands in the bell instantly; email/SMS go out only per the owner's entitlement, and every
premium send is metered for billing. Fallback while the engine is being deployed: keep emitting
`notification.request` outbox events (harmless; the engine will consume them).

### 6.1 Who pushes which kind (as built)

Every caller holds a `core/NotifyClient` that posts `POST <CF_NOTIFY>/api/notify` with
`X-Internal-Token` + `X-Acting-Service`, asks for `channels: ["inapp"]` only (premium channels
are the recipient owner's entitlement, which the engine decides), and **cannot throw** — a dead
engine drops and counts the notice rather than turning a committed decision into a 500.

| Trigger | Pushing service | Kind | Recipient (always read off the moved row) |
| --- | --- | --- | --- |
| Seeker applies | web | `application.new` | listing owner |
| Landlord accepts/declines | portal | `application.decision` | applicant |
| Staff approves/rejects a listing | staff | `listing.status` | landlord |
| Landlord approves a work order | portal | `request.approved` | tenant |
| Landlord assigns a provider | portal | `job.assigned` | provider |
| Provider accepts/completes; landlord declines/confirms | provider, portal | `job.status` | the other party on the row |
| Staff verifies a provider | staff | `provider.verified` | provider |
| Charge paid | payments | `payment.received` | payer |
| New chat message | *not wired* | `message.new` | counterpart — chat is Python and already delivers live with its own unread state; a bell notice needs an "and they are offline" rule first |

Proven end to end by `node scripts/smoke-test.mjs` (`scripts/e2e/notify.js`).

## 7. File uploads

Listing photos: multipart upload to portal `/api/listings/:id/photos`; max 8 photos/listing, ≤5 MB each,
jpg/png/webp only (magic bytes re-checked after write, so the declared mime is not trusted). The DB keeps a
**storage key** — `photos/{uuid}.{ext}` — never a host or an absolute path; portal writes the bytes behind
that key through its media adapter, which is the local `services/portal/storage/photos/` directory by default
(`CF_MEDIA_BACKEND=disk`, served by portal at `/media/photos/…`) or an Azure Blob container when
`CF_MEDIA_BACKEND=blob` (DEPLOYMENT §1/§3). Every consumer receives the **absolute URL** beside the key
(§8.1), because no other service can know where portal keeps the bytes.

## 8. Internal domain APIs (replace every cross-database SQL read — v2, per "each service has its own database")

All internal endpoints: JSON, header `X-Internal-Token: <CF_INTERNAL_SECRET>` required
(401 otherwise), plus `X-Acting-User: <id>` for audit. Base URLs are in each consumer's `.env`
(`CF_MARKET=http://127.0.0.1:3100`, `CF_MAINT=http://127.0.0.1:3300`, `CF_CHAT=http://127.0.0.1:4000`,
`CF_ACCOUNT=http://127.0.0.1:8000`). Consumers render graceful degraded states when a peer is down.

### 8.1 portal (`acco_market` owner) serves
- `GET /internal/listings?status=&cat=&type=&city=&q=&min=&max=&page=` → `{listings, total}`
  (web's browse/search & staff's queue read THROUGH this — no listings SQL outside portal).
  Photo rows and amenity rows are included in each listing object; image URLs absolute
  (`http://portal.accofinder.localhost/media/photos/…`).
- `GET /internal/listings/:id` → full listing + taxonomy names + landlord_id.
- `GET /internal/taxonomy` → category→type tree.
- `POST /internal/applications` (web calls when a seeker applies) → validates live status +
  dedupes (409), returns `{application}`.
- `GET /internal/applications?listing_id=&applicant_id=&landlord_id=` → list.
- `POST /internal/applications/:id/status {status, note?, by}` (portal UI and web-withdraw both
  route here; ownership/transition rules enforced server-side per §5).
- `GET /api/events?after_id=` → outbox feed (§3.4).

### 8.2 provider (`acco_maintenance` owner) serves
- `GET /internal/requests?landlord_id=|tenant_id=|provider_id=|status=`
- `POST /internal/requests` (web calls on tenant's behalf), `POST /internal/requests/:id/transition`
  `{to, by_user, note?, quote_zar?, scheduled_for?, provider_id?, rating?}` — single guarded state
  machine (§5); web/portal/staff all mutate requests ONLY through it.
- `GET /internal/providers?trade=&area=&q=` → directory incl. ratings (portal's picker calls this).
- `GET /internal/provider-profiles/:user_id` ; `POST /internal/provider-profiles/:user_id/verification`
  `{state, by_staff}` (staff's verify queue calls this).
- `GET /api/events?after_id=`.

### 8.3 staff
Writes only `acco_staff` (its logs). Its listing decisions call portal §8.1
`POST /internal/listings/:id/transition {to:'live'|'rejected'|'deactivated', reason, by}` (new in v2 —
staff no longer updates listings SQL directly). Portal owns every rule: it refuses a transition whose
`from` does not match, and only a `to:'deactivated'` from staff sets `taken_down_by` and keeps the
reason, which is what makes a take-down something only staff can undo (§5).

### 8.4 payments (`acco_payments` owner) serves
Endpoints per §4 services/payments. Rules: only this service talks to the gateway; everyone else
creates charges/payouts through `/internal/*` and reflects webhook-driven events. Platform
commission on provider payouts: 10 % (config `CF_PLATFORM_FEE_PCT`).

### 8.5 notify (`acco_notify` owner) serves
Endpoints per §4 services/notify, plus the bell pair a peer surface calls for one of its own
members: `GET /internal/inbox?user_id=&limit=` and `POST /internal/read {user_id, ids}` (§9).
Rules: one row per notification + one per attempted channel;
premium sends metered into `usage_log`; payments pulls unbilled usage and marks it billed (8.4 ↔
notify internal APIs — the two money-adjacent services never share tables).

### 8.6 Consumers by service (who must call whom instead of SQL)
| Service | account API | portal API | provider API | chat API | payments API | notify trigger |
|---|---|---|---|---|---|---|
| web | validate, users | listings, taxonomy, applications | requests create/list/cancel | conversations | checkout for application fee/deposit | fires on apply/accept events |
| portal | validate, users | (owns) | providers directory, requests transitions | conversations | plans/subscription, pay job invoice | fires on approve/assign |
| staff | validate, users, admin | review queue, transitions | provider verification, requests oversight | — | ledger oversight (read) | fires on reviews |
| provider | validate, users | listings (job context) | (owns) | — | earnings/payouts (read) | fires on accept/complete |
| chat | validate, users | listing titles (conversation context) | — | (owns) | — | fires on message.new (offline) |
| notify | validate, users | — | — | — | entitlement check (subscription active) | (owns) |
| payments | validate, users | — | — | — | (owns) | fires on payment state changes |

DB connectivity per service `.env` now points ONLY at its own database:
`CF_DB_NAME ∈ {acco_account, acco_market, acco_maintenance, acco_chat, acco_staff, acco_notify,
acco_payments}`. Internal base URLs also gain `CF_PAY=http://127.0.0.1:3500` and
`CF_NOTIFY=http://127.0.0.1:3400`.

## 9. One bell (as built: every surface reads the engine through the same door)
- `notify.notification` and its `delivery` rows are the only place "what is unread" lives.
  `GET /api/mine/inbox` / `POST /api/mine/read` (§4) are what a member sees on
  notify.accofinder.localhost; the other surfaces use the machine pair beside them, because a
  browser on www holds no notify session and CORS-with-credentials across four hosts is not a
  trade worth making:
  - `GET /internal/inbox?user_id=&limit=` → the engine's own `{items, unread, total, latest_id, count}`
  - `POST /internal/read {user_id, ids}` → `{updated, ids, unread}`
  Both take `X-Internal-Token` + `X-Acting-Service` and nothing else (§8): a surface resolves the
  visitor from **its own** cookie, then asks for that member's feed. The engine still scopes every
  read and every mark to `user_id`, so one landlord cannot mark a tenant's row read.
- Each surface re-publishes the answer as same-origin JSON at `GET /api/notifications` and takes
  the mark-read back at `POST /api/notifications/read {ids}` (with `X-Requested-With`, as every
  write in §8). `shared/ui/navbar.js` holds the one bell component: a mount opts in with
  `data-bell="1"` and the two paths default to the routes above, so there is no second bell script
  to keep in sync — www's `public/js/bell.js` is gone and its `NotificationService` runs no SQL.
- Only the destination differs per surface, deliberately: a `link` stored as a path is relative to
  the surface showing it (a landlord's `/applications` opens the portal, the same row on www opens
  the seeker site), an absolute link is left exactly as the sender wrote it, and a row with no link
  sends the member to the engine's own inbox.
- A dead engine empties the bell — `{items: [], unread: 0}` — it never 500s the page it hangs off
  (ARCHITECTURE §9.3). Nothing outside notify runs SQL on notification rows, and no surface reads
  `platform.events` for a bell; `scripts/e2e/bell-probe.js` asserts all of it, every run.
- Budgets, since the bell is now polled by four hosts: each surface reads the engine through its
  own client with `CF_NOTIFY_BELL_TIMEOUT_MS` (default **4000**), while the trigger `send` that runs
  inside a user's request keeps **2000** — a slow badge is cheap, a slow apply is not. notify holds
  a 16-client pool (`CF_DB_POOL_MAX`) because one inbox read is four parallel queries.

## 10. Acceptance letter (as built: landlord-settable per listing)

**Where it lives**

| Column | Meaning |
| --- | --- |
| `listings.listing.approval_letter` (`TEXT NOT NULL DEFAULT ''`) | The landlord's own wording for **this** listing. `''` means "use AccoFinder's standard letter", not "send nothing". |
| `listings.listing.approval_channels` (`TEXT[] NOT NULL DEFAULT '{inapp}'`) | Subset of `inapp|email|sms` the landlord wants. Written as `['inapp', …]` — in-app is always included, because it is free and it is the only copy the applicant can re-read later. |
| `applications.application.decision_letter` (`TEXT NOT NULL DEFAULT ''`) | The letter **as it was sent**, frozen at decision time. |

**Who writes it** — `services/portal/src/services/AcceptanceLetter.js`, the single source of both
the default wording and the token set. The landlord edits it on the listing form
(`/listings/new`, `/listings/:id/edit`); `applications.ejs` names the current setting per listing
and links there.

**Tokens** — filled from the application at decision time, so one stored template reads correctly
for every applicant: `{applicant_name}` `{listing_title}` `{city}` `{rent}` `{move_in_date}`
`{occupants}` `{occupants_plural}` `{landlord_name}` `{decided_on}` `{next_steps}`. Landlord text is
never `eval`'d or HTML-parsed; an unknown `{token}` is left exactly as typed.

**Caps** — the form takes 1600 characters (`Validators.LIMITS.letter`); the assembled letter
(template + the accept-time note, when the note is not already placed by `{next_steps}`) is clipped
to 1900 (`AcceptanceLetter.HARD_MAX`); the engine rejects a body over **2000** and a title over
**140**. Rent renders as `R12 500`, and a stored `DATE` renders through `Validators.dateOnly()` —
never `toISOString()`, which shifts a day behind UTC.

**The send** — on accept the portal calls `POST /api/notify` (§4) with:
- `kind: 'application.decision'`, `title`: "Application accepted — {listing_title}",
  `body`: the rendered letter (a caller's non-empty title/body win over the engine's catalog copy);
- `channels`: the listing's `approval_channels`;
- `owner_user_id`: the **landlord**, so the delivery is metered against their plan entitlement and
  usage, not the applicant's.

The engine still narrows that set (kind policy → owner entitlement → recipient preference → quota →
addressable target) and reports each hop as `delivered`/`skipped` with a reason. In-app is always
delivered. Email and SMS are premium: a free-plan landlord ticking "email" gets the letter in the
bell and a `skipped` row explaining why — the landlord's choice can never widen entitlement, and
there is **no WhatsApp transport** in the engine, so no WhatsApp option exists anywhere.

**What the applicant sees** — the bell shows the first line and nothing else
(`.cf-bell-snip` is `nowrap` + ellipsis), so the default letter opens with the news and greets
afterwards, and the form tells landlords to do the same. Email and SMS carry the whole letter.
`www/applications` and the apply-success page render `decision_letter` in a `.cf-letter` card —
the frozen copy, not the listing's later edits. The landlord's own applications page shows the same
text under "Letter sent to …".

