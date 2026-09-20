# AccoFinder — Platform Architecture

AccoFinder connects **landlords** (who list long-term rentals) with **seekers** (who find and apply
for them). The platform is modeled on Facebook's architecture: a set of **independent services**,
one per subdomain, that share **one identity layer** and exchange data through well-defined
contracts instead of tangled code.

## 1. Facebook-style service map

| Facebook | AccoFinder | URL (dev) | Service | Tech |
|---|---|---|---|---|
| facebook.com | Marketplace / discovery | `http://accofinder.localhost` | `services/web` | Node.js + Express (JS) |
| accounts.facebook.com | One account for everyone | `http://account.accofinder.localhost` | `services/account` | PHP 8.5 |
| facebook.com/messages | Real-time chat | `http://chat.accofinder.localhost` | `services/chat` | Python + FastAPI |
| Business / Ads Manager | Landlord portal | `http://portal.accofinder.localhost` | `services/portal` | Node.js + Express |
| Marketplace partners/vendors | Service provider portal (tradies fixing tenants' properties) | `http://provider.accofinder.localhost` | `services/provider` | Node.js + Express |
| Content review teams | Staff portal | `http://staff.accofinder.localhost` | `services/staff` | Node.js + Express |
| Messenger push pipeline | Notification engine (in-app/email/SMS, Phase 5 brief) | `http://notify.accofinder.localhost` | `services/notify` | Node.js + Express |
| Ads/payment systems | Payments engine (Paystack gateway, ledger, payouts) | `http://pay.accofinder.localhost` | `services/payments` | Node.js + Express |
| Edge routing layer | Local gateway | port `:80` | `services/gateway` | Node.js |

Each service:
- owns its **own dedicated database** (independent storage, independent lifecycle — deployable on
  a different cloud per service),
- **never touches another service's database** — identity, listings, users, everything cross-domain
  is fetched over HTTP APIs (CONTRACTS §1 + §8),
- publishes changes other services care about through its own `events` outbox table, which
  consumers *pull* via its `GET /api/events?after_id=` — the data-push pattern (the simple cousin
  of Facebook's Wandel event pipelines, same event-contract idea as the Phase 1 brief).

## 2. One login across all subdomains (SSO)

```
Browser ── cookie cf_session (Domain=.accofinder.localhost) ──►
   account.accofinder.localhost  (PHP)  ── writes ──► account.sessions + account.users
   www / portal / staff / chat  ── GET /api/session/validate (HTTP, internal token) ──►
```

- Login/registration happens **only** on `account.accofinder.com`. It sets an `HttpOnly`
  cookie scoped to `.accofinder.com` — exactly how Facebook keeps you logged in across its
  subdomains.
- The cookie value is a random 256-bit token; the DB stores only its **SHA-256 hash**
  (a stolen DB row cannot be replayed as a cookie).
- Sessions are server-side rows (per the Auth brief: **no JWT**), with expiry and hard
  invalidation on logout.

## 3. Data ownership — **one database per service**

| Database | Owned by (only writer) | Cross-domain access others get | Contents |
|---|---|---|---|
| `acco_account` | services/account (PHP) | `/api/session/validate`, `/api/users/:id`, `/api/internal/admin/*` | users, roles, sessions, profiles, OTPs |
| `acco_market` | services/portal | `/internal/listings*`, `/internal/applications*` (web & staff consume) | taxonomy, listings, photos, amenities, applications, status history |
| `acco_maintenance` | services/provider | `/internal/requests*` (web, portal, staff consume) | service catalog, provider profiles, requests + history, landlord shortlists |
| `acco_chat` | services/chat (Python) | REST per §4 (conversation creation/list) | conversations, messages, delivery status, presence |
| `acco_staff` | services/staff | none (its logs are its own) | review log, user-admin audit log |
| `acco_notify` | services/notify | trigger API `/api/notify` (any service may call); entitlement flags per owner | notifications, per-channel delivery, entitlements, billable usage |
| `acco_payments` | services/payments | internal API `/internal/charges`, `/internal/payouts`, `/internal/subscriptions` | Paystack ledger: charges, payouts, subscriptions, plans, webhook log |

- Each database has its own `events` outbox table + `GET /api/events?after_id=` pull endpoint
  (CONTRACTS §8.4).
- `user_id`/`listing_id` etc. are stored as **plain IDs with no cross-database foreign keys**;
  the owning API validates them.
- Locally these are 5 separate databases on the one installed Postgres server; in production each
  may be a different managed product on a different cloud — nothing in the code changes (DEPLOYMENT.md).

## 4. Core domain flows

### Listing lifecycle (Phase 4 brief)
```
Draft → Submitted → Live          (staff approves)
                 ↘ Rejected(reason) → owner edits → Submitted again
Live ⇄ Deactivated (by owner)
```

### Marketplace flow (airbnb/booking-style, long-term)
```
Seeker registers (account) → browses LIVE listings (web) → views them on Google Maps,
checks nearby work/school/malls, sorts cheaper-first, gets recommendations from saved
preferences → one-click applies (applications)
  → Landlord sees applicant in portal → accepts/declines → both can chat (chat service)
```
Maps/Places features live in `services/web` (server-side Google API calls, cached; key never
reaches the browser) and `services/portal` (landlord pins the location on the listing form).
CONTRACTS §4 "services/web" is the spec.

### Maintenance loop (Phase 6 — service providers)
```
Tenant (accepted applicant) raises request on their listing (web /maintenance)
  → Landlord approves/declines + picks provider (own shortlist or directory) & assigns (portal)
  → Provider accepts, starts, completes with notes (provider portal)
  → Landlord confirms + rates → provider reputation grows (staff verify providers, manage users)
```

### Payments loop (Phase 7 — one money service, every portal touches it its own way)
```
Seeker (web): pays application fee / deposit at apply time → services/payments invoice via Paystack
Landlord (portal): subscribes to plan (basic/pro/agency), premium email+SMS usage is billed
   (services/notify metered usage → payments "usage" charge); pays provider job invoices
Provider (provider portal): job invoice raised on completion → payout (transfer) minus platform fee
Staff (staff portal): refunds, fee config, ledger oversight
Everything else (chat/notify/account): never moves money — only reads status via internal API
```
Money state lives in exactly one place (`acco_payments`); gateway = **Paystack** (ZAR, saved
cards, subscriptions, bank transfers) behind a `GatewayAdapter` class so it can be swapped.
Webhooks are the source of truth: `charge.paid` / `payout.completed` events flow out of the
payments outbox and consumers (portal, provider, web) update their own local copies.

### Role-based front doors (same Facebook look, different product per role)
After registration/login on `account`, everyone lands on **their own** portal — never the same
page for two roles — while every portal is built from the one shared design system
(`shared/ui/accofinder.css`, same nav/card/chip language):

| Role | Profile & home | What they see |
|---|---|---|
| seeker/tenant | `www.accofinder.com` | feed, maps, applications, saved preferences, chat |
| landlord | `portal.accofinder.com` | listings, applications, maintenance approvals, billing/plans |
| provider | `provider.accofinder.com` | job board, my jobs, earnings/payouts, verification badge |
| staff | `staff.accofinder.com` | review queues, users, providers, ledger oversight |
| admin | `staff.accofinder.com` | staff + payment/plan configuration |

### Roles (one account service for all, per user's spec)
`seeker`, `landlord`, `provider`, `staff`, `admin` — chosen at registration, stored on the user
row, enforced by every service on every protected route.

## 5. Real-time transport (Phase 1 + 2 briefs)

Chat is a WebSocket service using the **versioned event envelope** (see CONTRACTS.md). The same
envelope carries `location.update` events, so the Phase 1 relay contract and Phase 2 chat ride one
standard. Status semantics follow WhatsApp/Facebook Messenger: `sent → delivered → read`.

## 6. Ports (dev)

| Service | Port | Started by |
|---|---|---|
| gateway | 80 | `scripts/dev-up.ps1` |
| account (PHP built-in server) | 8000 | scripts/dev-up.ps1 |
| web | 3020 | scripts/dev-up.ps1 |
| portal | 3100 | scripts/dev-up.ps1 |
| staff | 3200 | scripts/dev-up.ps1 |
| provider | 3300 | scripts/dev-up.ps1 |
| notify | 3400 | scripts/dev-up.ps1 |
| payments | 3500 | scripts/dev-up.ps1 |
| chat (uvicorn) | 4000 | scripts/dev-up.ps1 |
| PostgreSQL (already installed) | 5433 | Windows service |

## 7. Why these stack choices

- **PHP for identity** — one stateful auth service, the part that never needs to be redeployed
  when the marketplace UI changes; PHP's mature session/password-stack ecosystem fits, and it
  matches the user-mandated language split.
- **Node/Express for the three web surfaces** — server-rendered, FB-style pages with the same
  CSS design system (`shared/ui`), fast iteration, shared language with the browser.
- **Python/FastAPI for chat** — async WebSockets are what Python's asyncio ecosystem is best at;
  it keeps long-lived connections off the HTTP services entirely (this is how Facebook split
  Messenger off from the main web tier).
- **Gateway instead of nginx** — a 100-line Node proxy gives host-based subdomain routing on a
  plain Windows machine with zero installs.

## 8. Where it runs

SaaS across **mixed clouds** — Azure, AWS, or a VPS, chosen independently per service, because
each service ships with its own database, dependencies and environment. Locally everything runs
as separate databases on your installed PostgreSQL for testing — identical code, only env
config differs. See [DEPLOYMENT.md](DEPLOYMENT.md).

## 9. Fault isolation & scale (user mandate: one part down ≠ platform down; 20k+ concurrent, up to ~1M)

### 9.1 Failure containment — the bulkhead rule

The ship is divided into watertight compartments: a breach in one must never flood the others.
Concretely, every service obeys these rules:

1. **Own process, own database, own deployment.** Already true by design (§1, §3): restarting or
   crashing `portal` cannot take `chat` or `web` with it, and each has a separate database so a
   DB failure never cascades across services.
2. **Every internal API call is defensive.** Each service's `InternalApiClient` must have:
   - a short **timeout** (≤ 2s for request-path calls),
   - **one retry with jitter**, only on connection errors (never on 4xx),
   - a **circuit breaker** per downstream peer: after N consecutive failures the peer is marked
     *open* for a cool-off window and calls fail fast instead of piling up threads/connections.
3. **Degrade, never cascade.** When a dependency's breaker is open the calling page still renders:
   - `account` down → **already-logged-in users keep using every service** (session results are
     served from the 60s cache, extended stale-while-error during an outage); only *new*
     logins/registrations are blocked, with a clear "sign-in temporarily unavailable" page;
   - `portal` (listings API) down → `web` serves its local cache of listings with a freshness
     note; `provider` down → portal/web hide the maintenance widgets, everything else works;
   - `chat` down → the rest of the platform is untouched (chat already lives on its own transport);
     messages are persisted, and clients replay on reconnect (§5).
4. **Async where possible, sync only when necessary.** State changes that other services need flow
   through the `events` outbox (§3): a *producer never blocks on a consumer*. If the consumer
   service is down for hours, it resumes pulling at its own `after_id` checkpoint and nothing was
   lost — this is the same decoupling Facebook runs on its change-feed/log pipelines.
5. **Page-level isolation on the frontend.** The browser loads each subdomain's page from its own
   service independently; a dead service means *that tab* shows an error, not the whole app.
   Embedded cross-service bits (chat widget, notification bell) render a skeleton/disabled state
   when their API is unreachable instead of breaking the host page's JS.
6. **Stateless instances.** No session or file state inside a process — session rows live in
   `acco_account`, uploads in blob storage. Any instance can serve any request, so a load balancer
   health-checks `/api/health` and simply removes sick instances; a crash costs zero user data.
7. **No shared fate in infrastructure:** one connection pooler per database (never one shared
   pool), separate secrets per service, and per-service rate limits so a flood on `www` can't
   exhaust `account`'s capacity.

### 9.2 Scale-out path

Scaling is per-service (another bulkhead benefit): 1M visitors browsing but few chatting means you
grow `web`, not `chat`.

- **~20k concurrent users is comfortably reachable** with the current design deployed as:
  CDN + Front Door for static/marketing traffic → 2–6 autoscaled instances per web service
  (stateless) → Postgres per service behind **pgBouncer** (transaction pooling) + **read
  replicas** for listing/chat-history reads → Redis-style cache for hot reads (session validate,
  taxonomy, live-listing feed).
- **Toward 1M**, the design evolves rather than rewrites:
  - event outbox pull (`/api/events`) is replaced 1:1 by a **Kafka/Event Hubs topic per domain** —
    same envelope, same consumers (this is exactly where the Phase 2 brief pointed);
  - `acco_chat` and `acco_market` shard/partition by `user_id` / `listing_id`; presence and the
    session→instance map move to Redis; chat WS tier scales on Container Apps/Fargate with a
    sticky WebSocket gateway;
  - hot entities (users, live listings) get materialized read caches pushed via events, so read
    traffic stops hitting owners' primary DBs at all.
- The local `services/gateway` is dev-only; in production it is replaced by Azure Front Door /
  Cloudflare, which absorbs DDoS and edge-caches globally for free.
