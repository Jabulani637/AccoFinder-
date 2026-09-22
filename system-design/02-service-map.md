# 02 — Service map

Nine services. One edge router, one identity authority, four member-facing surfaces, three
infrastructure engines. Every row below was read from the service's own routing table, not its
README.

## 2.0 The table

| Service | Host (dev) | Port | Tech | Owns | Route table |
|---|---|---|---|---|---|
| `gateway` | *apex + every subdomain* | **80** | Node, `http` only | nothing — no DB | `services/gateway/src/Gateway.js:77-87` |
| `account` | `account.` | **8000** | PHP 8.x, hand-rolled | `account` schema | `services/account/src/Core/App.php:104-144` |
| `web` | *(apex)* and `www.` | **3020** | Node + EJS | no schema — a reader + `applications` writer | `services/web/src/WebApp.js:120-185` |
| `portal` | `portal.` | **3100** | Node + EJS | `listings.*`, de-facto `applications` decider | `services/portal/src/Portal.js:201-331` |
| `staff` | `staff.` | **3200** | Node + EJS | `staff.*` | `services/staff/src/core/Router.js:56-116` |
| `provider` | `provider.` | **3300** | Node + EJS | `maintenance.*` | `services/provider/src/core/Router.js:55-108` |
| `notify` | `notify.` | **3400** | Node + EJS | `notify.*` in `acco_notify` | `services/notify/src/core/Router.js:70-121` |
| `payments` | `pay.` | **3500** | Node + EJS | `payments.*` in `acco_payments` | `services/payments/src/core/Router.js:68-140` |
| `chat` | `chat.` | **4000** | Python 3.12 + FastAPI + WS | `chat.*` | `services/chat/app/api/rest.py:62-195`, `pages.py:110-127`, `ws.py:53` |

Postgres sits on **5433** as a Windows service; `scripts/dev-up.ps1` starts everything else.
The full port set is asserted by the smoke test itself (`scripts/smoke-test.mjs:39-50`).

```mermaid
graph TD
  B["Browser"] --> GW["gateway :80<br/>host-based routing"]
  GW -->|apex, www| WEB["web :3020"]
  GW -->|account| ACC["account :8000<br/>PHP"]
  GW -->|portal| POR["portal :3100"]
  GW -->|staff| STAFF["staff :3200"]
  GW -->|provider| PRO["provider :3300"]
  GW -->|notify| NOT["notify :3400"]
  GW -->|pay| PAY["payments :3500"]
  GW -->|chat + /ws tunnel| CHAT["chat :4000<br/>Python WS"]
  ACC --> DB1[("accofinder<br/>account.*")]
  WEB --> DB1
  POR --> DB1
  STAFF --> DB1
  PRO --> DB1
  CHAT --> DB1
  NOT --> DB2[("acco_notify")]
  PAY --> DB3[("acco_payments")]
```

Three databases, not the five `docs/ARCHITECTURE.md:63` claims. See
[03-data-ownership.md §1](03-data-ownership.md).

## 2.1 `gateway` — the dev edge (:80)

A ~100-line `http.createServer` proxy. `ROUTES` maps subdomain → `{name, port}` (`Gateway.js:77-87`);
an unknown subdomain falls back to the apex, i.e. `web`. It rewrites nothing by default (a
`target.prefix` hook exists at `:43` and no route uses it), adds `x-forwarded-host` inbound and
`x-acco-service` outbound (`:42,:45`), and serves `/static/*` from `<repo>/shared/ui` (`:25-37,:93`) —
anything else under `/static/` is proxied upstream.

`server.on('upgrade')` is a raw byte tunnel for `chat.accofinder.localhost/ws` → `:4000`
(`:58-72`). No TLS termination, **no timeout, no retry, no breaker**: an unreachable upstream answers
a plain-text `502 ${name} is not running (port N). Start it with scripts\dev-up.ps1` (`:48`).

*Design note:* that 502 body is a dev affordance that must not survive into a public edge. In
production this whole service is Front Door/Cloudflare and is deleted from the topology, which is why
it has no CI pipeline (`docs/DEPLOYMENT.md:98-99`).

## 2.2 `account` — the identity authority (PHP, :8000)

Runs on `php -S 127.0.0.1:8000 -t public src/Core/dev-router.php` (`scripts/dev-up.ps1:12`). The
only service that connects as **`acco_owner`** (DDL-capable); every other service is `acco_service`
or `postgres`.

**Pages:** `/`, `/login`, `/register`, `/verify`, `/forgot-password`, `/reset` (`App.php:139-144`).
**Member API:** `POST /api/register|login|logout|verify|verify/resend|password/forgot|password/reset`,
`GET /api/me`, `GET|POST /api/profile`, `GET|POST /api/tenant-profile`,
`POST /api/tenant-profile/share`, `GET /api/tenant-profile/shared/:token`,
`POST /api/phone/otp-request|otp-verify`, `GET /api/users/:id`.
**Internal API** (`X-Internal-Token`, `hash_equals`, refuses outright when the secret is unset —
`InternalController.php:126-138`):

| Route | Purpose |
|---|---|
| `GET /api/session/validate` | the only identity check in the platform; token from `X-Session-Token` **or** the cookie |
| `GET /api/internal/users?q=&role=&verified=&suspended=&page=&per_page=` | staff directory, `per_page` capped 100 |
| `GET /api/internal/users/:user_id` | one record, staff view (carries email + phone the public card hides) |
| `POST /api/internal/admin/:user_id` | `suspend\|unsuspend\|set_role\|set_verified`, `422` on anything else |

The `/api/users/:id` public card is deliberately **unguarded** (`UserController.php:22-30`) — it is
the one identity read a page needs before it knows who is looking, and it withholds everything beyond
a name, a city, an `about` and an avatar seed.

**POSTs to `/api/*` require `X-Requested-With: fetch`**, with `/api/internal/*` exempt because a peer
service does not send browser headers (`App.php:204-220`). That exemption boundary is what breaks
staff's dev-verify path — see [09-gaps-and-drift.md §6](09-gaps-and-drift.md).

**Outbound:** nobody. `account` calls no AccoFinder service. Its only external call is the Twilio
Messages REST API over stdlib streams, 10 s hard-coded (`src/Services/TwilioMessages.php:40`), with a
console fallback when credentials are missing so sign-up cannot 500 on a credential gap
(`TransportFactory.php:35,43`).

## 2.3 `web` — the seeker marketplace (:3020)

Binds `0.0.0.0:3020` (`src/core/Config.js:17-18,120`). Serves both `accofinder.localhost` and
`www.accofinder.localhost` — the apex is the marketplace, not a redirect page.

**Pages:** `/` feed, `/search`, `/search/latest`, `/listing/:id`, `/listing/:id/report`,
`/listing/:id/message`, `/applications`, `/applications/:id`, `/applications/:id/conversation`,
`/profile`, `/location` (the geolocation relay page), `/messages` → 302 to the chat origin,
`/messages/:cid` → 302 to `chat/conversation/<id>` (digits-only, `WebApp.js:182`). No-JS form posts
mirror the API: `/listing/:id/apply`, `/bulk-apply`, `/issues`, `/applications/:id/withdraw`,
`/profile`, `/tenant-profile`, `/logout`.

**JSON API:** `GET /api/taxonomy`, `/api/listings`, `/api/listings/:id`, `/api/applications`,
`/api/notifications` + `POST /api/notifications/read`, `GET|POST /api/profile`,
`GET|POST /api/tenant-profile`, `GET /api/me`; writes `POST /api/listings/:id/apply`,
`/api/listings/bulk-apply`, `/api/listings/:id/report`, `/api/applications/:id/withdraw`,
`/api/issues`. Plus `GET /api/health` before the session stack (`WebApp.js:103`), `/healthz`,
`/api/ready`.

**No internal surface of its own** — and yet `provider` reads
`GET /api/listings/:id` as a machine fallback (`CF_WEB_INTERNAL`,
`services/provider/src/core/MarketClient.js:246`). That makes a *public* route a de-facto service
edge with no token on it. It works because that route is read-only and live-listings-only; it is
still the kind of seam that turns into a vulnerability if the route ever grows a parameter.

**Every read is an HTTP call except two.** `web` reads identity, profiles, tenant identity, the
listing feed, taxonomy and its own bell over HTTP — and reads `listings.*`,
`applications.*`, `platform.events` **and `chat.conversation`** by SQL
(`src/repositories/ChatRepository.js:28-30`, live-called from
`src/services/ConversationService.js:86`). `web` owns nothing; it is the platform's largest reader.

## 2.4 `portal` — the landlord portal (:3100)

The write side of the marketplace, and the **only** service allowed to move a listing's status
(`docs/CONTRACTS.md:521-525`). Binds all interfaces on 3100 with no host set
(`src/core/App.js:140-145`). Mounts `/static`, `/assets`, and — when `CF_MEDIA_BACKEND=disk` — the
media root at `/media` (`src/core/App.js:83-93`). That last mount is what makes the local photo URLs
resolve at all.

**Pages:** `/` dashboard, `/listings`, `/listings/new`, `/listings/:id/edit`,
`/listings/:id/photos`, `/applications`, `/maintenance`, `/providers`; no-JS posts for save, submit,
deactivate, reactivate, photo add/delete, application decision, maintenance decide/assign.
**API:** the listing CRUD + lifecycle set, `GET /api/applications/:id/identity` (the PII reveal),
`GET /api/notifications` bell pair, `GET /api/mine`... plus `GET /api/health` and `/health` —
`/healthz` is *not* registered here (`Portal.js:213`), the one uneven health surface in the set.

**Internal API** (`X-Internal-Token`, optional `X-Acting-User` → `req.actingUserId`,
`src/core/InternalAuth.js:42-48`, registered at `Portal.js:323-328`):
`GET /internal/taxonomy` · `GET /internal/listings?status=&q=&page=&limit=` (limit 200) ·
`POST /internal/listings` · `GET /internal/listings/:id` · `POST /internal/listings/:id/photos` ·
`POST /internal/listings/:id/transition`.

**Missing from that list:** `GET /internal/applications`, which `docs/CONTRACTS.md:505` specifies and
`provider` calls (`MarketClient.js:266`). It 404s. See
[09-gaps-and-drift.md §4](09-gaps-and-drift.md).

**Also the media owner.** The photo bytes live behind `src/core/MediaStore.js` (disk or Azure Blob),
keyed `photos/{uuid}.{ext}`, and every consumer is handed the **absolute URL** beside the key
(`docs/CONTRACTS.md:479-487`). Its PUT path is the one deliberate exception to the ≤2 s internal
budget: `CF_MEDIA_TIMEOUT_MS=15000`, never retried, because it is waiting on a browser upload
([06-resilience.md §3](06-resilience.md)).

## 2.5 `staff` — moderation and member management (:3200)

**Pages:** `/`, `/review`, `/review/:id`, `/listings`, `/users`, `/users/:id`, `/providers`,
`/maintenance`, `/audit`, `/accommodations/new`, `/accommodations/:id/photos` with matching form
posts (`Router.js:68-88`). **API:** `GET /api/review-queue`, `GET /api/review/:id` (which returns
*the actions this listing's status allows*, so the screen cannot offer an illegal decision),
`POST /api/review/:listing_id`, `GET /api/dashboard`, `/api/listings`, `/api/audit`,
`/api/maintenance`, `/api/users`, `POST /api/users/:id/suspend|unsuspend|verify|unverify`,
`POST /api/users/:id/set-role` (admin only), `GET /api/provider-queue`, `POST /api/providers/:user_id/verify`.

Guard layering is worth noting because it differs from its siblings: `apiReadGuard` = session only,
`apiGuard` = session + `X-Requested-With`, `adminGuard` = role (`Router.js:39-54`). A read does not
need the CSRF header; a write always does.

Its only machine endpoint is `GET /api/events` (`Router.js:111`), registered with **no middleware** —
the token check lives inline in the handler (`AuditController.js:49-60`, `timingSafeEqual`, 403 on
mismatch, 503 if `CF_INTERNAL_SECRET` is unset). Functionally equivalent, stylistically the odd one
out, and easy to miss when auditing which routes are guarded by middleware.

**The most important thing about staff:** it writes **zero** listing SQL. Every decision is a
`POST <portal>/internal/listings/:id/transition`. Portal owns the rules, which is what makes a
staff takedown undoable only by staff (`docs/CONTRACTS.md:521-525`).

## 2.6 `provider` — the tradie portal (:3300)

**Pages:** `/`, `/jobs`, `/jobs/:id`, `/profile`, `/directory`, `/ratings`.
**API:** `GET /api/jobs?state=open|active|done`, `GET /api/jobs/:id`,
`POST /api/jobs/:id/accept|complete|decline-assignment` (through `models/RequestTransition.js`, a
real state machine rather than a status assignment), `GET|PUT /api/mine/profile`,
`PUT /api/mine/availability`, `GET /api/directory`, bell pair.
**Internal API** (`Router.js:95-104`): `GET /internal/requests`, `POST /internal/requests`,
`GET /internal/request-categories`, `POST /internal/requests/:id/transition`,
`GET /internal/providers`, `GET /internal/provider-profiles/:user_id`,
`POST /internal/provider-profiles/:user_id/verification`, `GET /api/events`.

`POST /internal/requests/:id/transition` is the **single guarded machine** for work orders: web,
portal and staff all mutate requests only there (`docs/CONTRACTS.md:512-514`). That is the cleanest
domain boundary in the system.

Provider's own DB hygiene is also clean — `maintenance.*` plus `platform.events`, no cross-schema SQL
anywhere; the `LEFT JOIN listings.listing` it once had was removed in favour of `MarketClient`
(`src/services/JobService.js:61`). Ironically it is the service whose *HTTP* dependency is broken
(§2.4).

## 2.7 `notify` — the notification engine (:3400)

The only service every other service writes to, and the only one that talks to a member's mailbox or
phone (besides account's OTP flows).

**Pages:** `/` inbox, `/inbox` → 302 `/`, `/settings` (owner entitlement toggles), `/usage`.
**Member API:** `GET /api/mine/inbox` (+ aliases `/api/notifications`, `/api/notifications/:id`),
`POST /api/mine/read|read-all`, `GET|PUT /api/mine/preferences` (+ alias), `GET|PUT
/api/mine/entitlements` (+ alias, owner roles only).
**Internal API** (`X-Internal-Token`; absent → 401, wrong → 403, unset secret → 503, and
`X-Acting-User`/`X-Acting-Service` recorded — `core/InternalAuth.js:35-50`):
`POST /api/notify` (the platform trigger), `GET /api/notify/kinds`, `GET /api/events`,
`GET /internal/usage`, `POST /internal/billing/mark-billed`, `GET /internal/engine`,
`GET /internal/inbox?user_id=&limit=`, `POST /internal/read`.

The `internal/inbox` + `internal/read` pair is what every surface's bell actually calls, because a
browser on `www` holds no notify session and CORS-with-credentials across four hosts was judged not
worth it (`docs/CONTRACTS.md:557-562`). One bell component in `shared/ui/navbar.js`, four hosts, one
engine.

Delivery narrows in a fixed order — **kind policy → owner entitlement → recipient preference →
quota → addressable target** — and each hop is reported as `delivered`/`skipped` with a reason.
In-app is always delivered and always free; email/SMS are premium and metered into `usage_log`,
which `payments` later invoices. A free-plan landlord who ticks "email" gets the letter in the bell
plus a `skipped` row saying why; the landlord's choice can never widen entitlement
(`docs/CONTRACTS.md:616-620`).

## 2.8 `payments` — the money service (:3500)

**Pages:** `/` billing, `/invoices/:id` receipt, `/pay/checkout/:id` hosted checkout,
`/pay/return` gateway return leg.
**API:** `GET /api/status` (adapter/gateway state), `/api/mine/billing`, `/api/mine/charges`,
`/api/mine/payouts`, `/api/mine/invoices/:id`, `/api/plans`, `POST /api/mine/checkout`,
`PUT /api/mine/default-card`, `POST /api/mine/subscription`, `POST /pay/checkout/:id/simulate`
(**stub gateway only**), `POST /api/charges/:id/refund` (staff), `POST /api/plans/:code` (staff).
**Internal API:** `POST /internal/charges`, `GET /internal/charges[/:id]`,
`POST /internal/charges/:id/initiate`, `POST /internal/payouts` (+ queue, + initiate),
`GET /internal/subscriptions[/active]`, `GET /internal/entitlement/:user_id` (+ legacy alias),
`GET /internal/billing/:user_id`, `GET /internal/plans`, `POST /internal/usage/invoice`,
`GET /internal/usage/preview`, `GET /internal/gateway-events`, `GET /api/events[/latest]`.
**Public machine door:** `POST /api/webhooks/paystack`, authenticated by the Paystack HMAC signature
rather than a cookie or a token (`Router.js:83`, `core/InternalAuth.js:54`).

The gateway is chosen by one rule: `Config.resolveGateway()` (`Config.js:147-151`) picks
`PaystackAdapter` **iff** `CF_PAYSTACK_SECRET_KEY` is non-empty, else `StubGateway` — and the stub's
`POST /api/webhooks/stub` is mounted only while the stub is active (`Router.js:84-86`), so a
production process cannot be talked into faking a payment.

**Its internal API is almost entirely unused.** Only notify's premium gate calls it
(`/internal/subscriptions/active`). No service in the repo calls `/internal/charges*` or
`/internal/payouts*`; `web`, `portal` and `provider` have no payments client at all, and staff's
`CF_PAY` is declared (`Config.js:84`) and never read. Money for a listing or a job is therefore
created only by that person clicking through payments' own `/api/mine/checkout`
([09-gaps-and-drift.md §7](09-gaps-and-drift.md)).

## 2.9 `chat` — real time (Python, :4000)

Binds `127.0.0.1:4000` (`scripts/dev-up.ps1:13`, `app/core/config.py:187-193`). Deliberately the
odd one out on purpose: long-lived connections live off the HTTP services entirely, the way
Messenger was split from the web tier (`docs/ARCHITECTURE.md:152-155`).

**Pages:** `/` messenger shell, `/conversation/{id}` deep link. **REST** (cookie-authenticated except
health): `GET /api/health`, `/api/ready`, `/api/me`, `POST /api/logout` (proxied to account),
`POST|GET /api/conversations`, `GET /api/conversations/{id}`,
`GET /api/conversations/{id}/messages?after_seq=&before_seq=&limit≤200`, `GET /api/presence/{id}`,
`GET /api/presence?ids=1,2`. **WS:** `/ws` (`ws.py:53`), cookie handshake, `?conversations=1,2`
subscribes *and replays*; close codes 4401 unauth / 4403 unverified / 4503 identity down / 1008
protocol; client frames `chat.message.send`, `chat.status.mark`, `presence.ping`,
`conversations.subscribe|unsubscribe`, `chat.typing`; server frames `chat.message.new`,
`chat.message.status`, `chat.typing`, `chat.message.ack`, `chat.presence`, `presence.pong`,
`connection.ready`, `error`.

**There is no internal surface here at all.** No `X-Internal-Token` route exists. `web` and `portal`
call `POST /api/conversations` with the **end user's own `cf_session` forwarded** (portal adds
`X-Acco-Service: portal`). Consequence: chat is the one peer a service cannot impersonate a member
to, which is safer, and the one peer that cannot be called by a background job at all, which is why
the `message.new` bell notice is documented as "not wired" (`docs/CONTRACTS.md:475`).

Its `X-Requested-With` write guard is **off** by default (`CF_REQUIRE_CSRF_HEADER=0`,
`rest.py:54-58`) — the only service where the platform-wide CSRF convention is switched down.
SameSite=Lax is doing the work instead. Worth knowing before anyone adds a cross-site POST.

## 2.10 Health surfaces, as actually registered

| Service | `/api/health` | `/healthz` | `/api/ready` |
|---|---|---|---|
| account | ✓ | ✓ | ✓ |
| web | ✓ (pre-session) | ✓ | ✓ |
| portal | ✓ | ✗ (`/health` instead) | ✓ |
| staff | ✓ | ✓ | ✓ |
| provider | ✓ | ✓ | ✓ |
| notify | ✓ | ✓ | ✓ |
| payments | ✓ | ✓ | ✓ |
| chat | ✓ | ✗ | ✓ |
| gateway | ✗ — it has no health route; an unreachable upstream is a 502 | | |

`/api/health` must never touch auth or DB (it is the Azure probe, `docs/CONTRACTS.md:143-144`);
`/api/ready` may report **degraded** without removing the instance, which is the desired state when
a peer's breaker is open (`docs/DEPLOYMENT.md:140-142`).

Two wrinkles worth knowing before anything probes them: `web`'s `/healthz` is **not** a liveness
alias — it runs `pages.readiness` and reports dependency detail (`WebApp.js:140`,
`StaticPageController.js:46`), while every other service's `/healthz` aliases `/api/health`. And the
only peer `/healthz` any service probes is **account's** (`services/portal/src/Portal.js:242`,
`services/notify/src/core/IdentityClient.js:302`), which account does register
(`App.php:134`) — so chat's and portal's missing `/healthz` breaks nothing today. It becomes real the
moment a load balancer is configured per `docs/DEPLOYMENT.md:1`.
