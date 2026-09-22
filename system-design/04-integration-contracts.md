# 04 — Integration contracts

Every edge in the system, with the env var that carries its target and the timeout it runs under.
This is the document to read before adding a call, because the rules below are what keep
`one part down ≠ platform down` true.

## 4.1 The topology

```mermaid
graph LR
  subgraph edge[" "]
    WEB["web :3020"]
    POR["portal :3100"]
    STAFF["staff :3200"]
    PRO["provider :3300"]
  end
  ACC["account :8000<br/>PHP · identity"]
  NOT["notify :3400<br/>engine"]
  PAY["payments :3500<br/>money"]
  CHAT["chat :4000<br/>WS"]
  EXT["Twilio · SMTP · Paystack · Google · Blob"]

  WEB -->|validate, users, profile, tenant-profile| ACC
  POR -->|validate, users, shared/:token| ACC
  STAFF -->|validate, internal/users, internal/admin| ACC
  PRO -->|validate, users| ACC
  NOT -->|validate, users| ACC
  PAY -->|validate, users| ACC
  CHAT -->|validate, users, logout proxy| ACC

  WEB -->|notify, inbox, read| NOT
  POR -->|notify, inbox, read| NOT
  STAFF -->|notify| NOT
  PRO -->|notify, inbox, read| NOT
  PAY -->|notify, usage, mark-billed| NOT
  NOT -->|subscriptions/active| PAY

  WEB -->|request-categories, requests| PRO
  POR -->|requests, providers, transition| PRO
  STAFF -->|providers, provider-profiles/verification| PRO

  STAFF -->|taxonomy, listings, photos, transition| POR
  PRO -->|listings/:id · fallback web /api/listings/:id| POR
  POR -->|POST /api/conversations, cookie forwarded| CHAT
  WEB -->|POST /api/conversations, cookie forwarded| CHAT
  ACC -.-> EXT
  NOT -.-> EXT
  PAY -.-> EXT
  POR -.-> EXT
```

The shape is deliberate: **account is a hub every service depends on and nothing depends on**;
notify is depended on by everyone and depends only on payments; payments depends on notify and
account and is otherwise a leaf. That is what makes its failure modes asymmetric —
[06-resilience.md §4](06-resilience.md).

## 4.2 The header and URL conventions

| Convention | Value | Enforced where |
|---|---|---|
| Session cookie | `cf_session`, `Domain=.accofinder.localhost`, `HttpOnly`, `SameSite=Lax`, no `Secure` over http | set only by account |
| Machine auth | `X-Internal-Token: <CF_INTERNAL_SECRET>` | every `*Auth.js`/`InternalController.php`; `hash_equals` / `timingSafeEqual` |
| Actor attribution | `X-Acting-User: <id>` (also `X-Acting-Service`) | portal `InternalAuth.js:42-48`, provider, notify `:47-50` — recorded, never trusted for authorisation |
| Browser→service identity | `X-Session-Token: <cookie value>` on `session/validate`, or the cookie itself | account `InternalController.php:34` |
| CSRF on JSON writes | `X-Requested-With: fetch` | web `ApiGuard.js:26-42`, portal, staff `Router.js:39-54`, provider `writeGuard`, notify, payments, account `App.php:204-220`; **chat has it off** (`CF_REQUIRE_CSRF_HEADER=0`) |
| Error shape | `{"error":{"code","message"}}` | CONTRACTS §4, every service |
| Peer base URL | loopback `http://127.0.0.1:<port>` in dev, full `https://<sub>.accofinder.com` in prod | CONTRACTS §8, `DEPLOYMENT.md:42` |

**Fail-closed on the shared secret.** Every service blanks the dev default when its env is
`production`, so an unset `CF_INTERNAL_SECRET` means *no internal calls are accepted*, not "accepts
the well-known dev string": `web Config.js:132-135`, `portal Config.js:103-105`,
`staff Config.js:67-69`, `provider Config.js:59-61`, `notify Config.js:62-64`,
`payments Config.js:60-62`, `chat config.py:137-140`, `account App.php` /
`InternalController.php:130-137`. Dev uses `acco-dev-secret-2026` everywhere
(`docs/CONTRACTS.md:27`).

Three status codes carry meaning on an internal route and are not interchangeable: **401** header
absent, **403** header wrong, **503** the service has no secret configured at all
(`services/notify/src/core/InternalAuth.js:35-47`). A monitor can tell "nobody is calling" from
"we misconfigured the box".

## 4.3 The complete edge list

Timeout column: `T` = per-request ms, `R` = retries, `CB` = circuit breaker (failures/open ms).
Paths marked ▸ are the ones CONTRACTS §8 designates as the replacement for a cross-schema SQL read.

### Identity edges — every service → account

| Caller | Env var (dev value or code default) | Paths | T | R | CB |
|---|---|---|---|---|---|
| web | `CF_ACCOUNT_INTERNAL` = `http://127.0.0.1:8000` | ▸`/api/session/validate`, `/api/me`, `/api/users/:id`, `GET\|POST /api/profile`, `GET\|POST /api/tenant-profile`, `POST /api/tenant-profile/share`, `POST /api/logout` | 2000 | 1 | ✓ |
| portal | `CF_ACCOUNT_API` = `http://127.0.0.1:8000` | ▸validate, `/api/users/:id`, ▸`/api/tenant-profile/shared/:token`, logout, `/healthz` | `CF_IDENTITY_TIMEOUT_MS` 2000 | 1 | ✓ |
| staff | `CF_ACCOUNT_INTERNAL` default `:8000` | ▸validate, ▸`/api/internal/users[/:id]`, ▸`POST /api/internal/admin/:user_id`, logout, `POST /api/verify/*` (dev-only) | 2000 | 1 | 3 / 15000 |
| provider | `CF_ACCOUNT_INTERNAL` = `:8000` | ▸validate, `/api/me`, `/api/users/:id` | 2000 | 1 | ✓ + 60 s stale grace (`CF_IDENTITY_STALE_MS`) |
| notify | `CF_ACCOUNT_INTERNAL` = `:8000` | ▸validate, `/api/me`, `/api/users/:id`, logout, `/healthz` | 2000 | 1 | ✓, deadline-capped (`IdentityClient.js:160`) |
| payments | `CF_ACCOUNT_INTERNAL` = `:8000` | ▸validate, `/api/me`, `/api/users/:id`, logout | 2000 | 1 | 3 / 15000 |
| chat | `CF_ACCOUNT_INTERNAL` = `:8000` | ▸validate, `/api/users/{id}`, logout proxy | 2000, floored 500 | 1 (transport only) | ✓ (`identity_client.py:26-27,143-145,249-255`) |

All seven hold a **60-second in-process cache keyed by token hash** (`CF_SESSION_CACHE_MS=60000`,
present in every `.env`) so a page with eight assets does not add eight identity hops
(`docs/CONTRACTS.md:23-24`). This cache is the single most important resilience component in the
platform: it is what lets every already-signed-in user keep working through a full account outage.

### Domain edges

| Caller | Callee | Env var | Paths | T | Notes |
|---|---|---|---|---|---|
| staff | portal | `CF_MARKET` → `:3100` | ▸`GET /internal/taxonomy`, ▸`GET\|POST /internal/listings`, ▸`GET /internal/listings/:id`, ▸`POST …/photos` (streamed), ▸`POST …/transition` | `CF_PEER_TIMEOUT_MS` 2000 | `MarketGateway`; transition has **no** DB fallback (`:234-238`) |
| provider | portal | `CF_MARKET` = `:3100` | ▸`GET /internal/listings/:id`; then `GET /internal/applications?…` | `CF_MARKET_TIMEOUT_MS` **1500** | 60 s cache, breaker 3/20 s. **The applications call 404s — route never registered** |
| provider | web | `CF_WEB_INTERNAL` = `:3020` | `GET /api/listings/:id` | 1500 | documented v1 stand-in; makes a public route a machine edge |
| web | provider | `CF_PROVIDER_INTERNAL` = `:3300` | ▸`GET /internal/request-categories`, ▸`POST /internal/requests` | 2000 | `IssueService.js:82,153` |
| portal | provider | `CF_PROVIDER_API` default `:3300` | ▸`GET /internal/requests`, ▸`GET /internal/providers`, ▸`POST /internal/requests/:id/transition` | 2000 | `MaintenanceService.js:64,85,117` |
| staff | provider | `CF_MAINT` default `:3300` | ▸`GET /internal/providers`, ▸`/internal/provider-profiles/:id`, ▸`POST …/verification`, ▸`GET /internal/requests` | 2000 | `ProviderGateway.js:64-125` |
| web | chat | `CF_CHAT` = `:4000` | `POST /api/conversations` | 2000 | forwards the **user's** cookie; no internal surface exists |
| portal | chat | `CF_CHAT_URL` = `:4000` | `POST /api/conversations` | 2000 | + `X-Acco-Service: portal` |

### Notification edges (the fan-in)

| Caller | Env var | Paths | T |
|---|---|---|---|
| web | `CF_NOTIFY` default `http://127.0.0.1:3400` | `POST /api/notify` · `GET /internal/inbox` · `POST /internal/read` | send **2000**, `retries: 0` (`NotifyClient.js:24-28`); bell **4000** |
| portal | same default | same three | 2000 / 4000 |
| staff | same default | `POST /api/notify` | 2000 |
| provider | same default | `POST /api/notify`, `GET /internal/inbox`, `POST /internal/read` | 2000 / 4000 |
| payments | `CF_NOTIFY` = `:3400` | `POST /api/notify`, `GET /internal/usage`, `POST /internal/billing/mark-billed` | 2000 |
| notify → payments | `CF_PAY_INTERNAL` = `:3500`, path `CF_PAY_SUBSCRIPTION_PATH` | `GET /internal/subscriptions/active?owner_user_id=&plans=landlord_pro,…` | 2000 |

The **asymmetric timeout is the point**: "a slow badge is cheap, a slow apply is not"
(`docs/CONTRACTS.md:578-581`). The trigger send runs *inside* a user's request, so it keeps 2000 ms
and zero retries; the bell poll runs off the critical path and can afford 4000.

### Money and media edges (out of the ≤2 s rule)

| Caller | Target | Env var | Budget | Why it is different |
|---|---|---|---|---|
| portal | Azure Blob (when `CF_MEDIA_BACKEND=blob`) | `CF_AZURE_BLOB_ENDPOINT`, `CF_AZURE_CONTAINER`, `CF_AZURE_BLOB_SAS` | **15 000 ms, never retried** | A PUT of a landlord's photo waits on *their* upstream, like a Paystack client. A retry would double-write an object a client already saw succeed |
| payments | `https://api.paystack.co` | `CF_PAYSTACK_API`, secret key | 6000 ms, breaker 3 / 20 000 | External gateway: slower, and an idempotent-safe retry is not available on `transfer` |
| notify | SMTP / Twilio | `CF_SMTP_*`, `CF_TWILIO_URL` | 5000 ms each, 6000 ms transport wrapper | Delivery is already off the request path (queue + row), so it may be slow but must not hang the worker |
| account | Twilio Messages REST | `CF_TWILIO_*` (account's `.env` only) | 10 000 ms hard-coded (`TwilioMessages.php:40`) | **the only internal-ish timeout in the repo not read from env** — flagged in [09 §9](09-gaps-and-drift.md) |
| web / portal | Google Maps Platform | `CF_GOOGLE_MAPS_API_KEY` | — | server-side only, cached per listing 24 h; the key never reaches a browser (`docs/CONTRACTS.md:276-278`) |

## 4.4 Who must call whom (CONTRACTS §8.6, with as-built status)

| Service | account | portal | provider | chat | payments | notify |
|---|---|---|---|---|---|---|
| web | ✅ 7 paths | ❌ **reads listings by SQL** | ✅ internal | ✅ cookie | ❌ **no client exists** | ✅ |
| portal | ✅ | *(owner)* | ✅ | ✅ cookie | ❌ **no client exists** | ✅ |
| staff | ✅ | ✅ | ✅ | — | ⚠️ `CF_PAY` declared, never called | ✅ |
| provider | ✅ | ⚠️ listings ✅ / applications **404** | *(owner)* | — | ❌ | ✅ |
| chat | ✅ | ❌ **reads listings by SQL** | — | *(owner)* | — | ❌ not wired |
| notify | ✅ | — | — | — | ✅ 1 path | *(owner)* |
| payments | ✅ | — | — | — | *(owner)* | ✅ |

Two columns are the honest answer to "is this system's contract layer finished": **web/portal →
payments does not exist**, and **listings are still read by SQL in two places**.

## 4.5 Endpoints that exist but nobody calls

Dead doors are a security surface and a maintenance tax, so they belong in the map:

| Endpoint | Owner | Status |
|---|---|---|
| `POST /internal/charges`, `GET /internal/charges*`, `POST /internal/charges/:id/initiate`, `POST /internal/payouts*`, `POST /internal/usage/invoice`, `GET /internal/plans`, `GET /internal/gateway-events` | payments | built to CONTRACTS §8.4, **zero callers** — see [09 §7](09-gaps-and-drift.md) |
| `GET /api/events` | staff, provider, notify, payments | correct pull API, **zero consumers** |
| `GET /api/notify/kinds`, `GET /internal/engine` | notify | ops/debug surfaces, uncalled |
| `GET /internal/applications` | portal | **does not exist** — the reverse case: a caller without a route |
| `web GET /api/listings/:id` | web | public route, one machine caller (`provider`), no token |
| `services/web/src/repositories/EventRepository.js:50` `tail()` | web | superseded by the one-bell design, zero callers |

## 4.6 The rules for adding an edge

1. **Never open a second connection to another service's database.** If the data is not on the
   owner's internal API, the change goes in the owner's API first (CONTRACTS §8 preamble). The four
   shortcuts in [03 §3.6](03-data-ownership.md) are debt, not precedent.
2. **Request-path calls get ≤2000 ms, one jittered retry on connection errors only, and a per-peer
   breaker** (`docs/ARCHITECTURE.md:177-181`). Non-GET requests are **never** retried — a retried
   `POST /internal/requests` files a second work order.
3. **A media PUT or a gateway call is the only reason to exceed the budget**, and it must be stated
   in a comment beside the constant, as `CF_MEDIA_TIMEOUT_MS` does.
4. **A peer failure degrades the page, it does not fail the request.** The pattern already used
   everywhere: return `{ok:false}` from the client, render a skeleton or a "temporarily unavailable"
   note, keep the rest of the response. `NotifyClient` is explicitly written so it **cannot throw**
   (`docs/CONTRACTS.md:461-463`).
5. **Never call a peer call whose deadline already expired** — the retry budget belongs to the
   original request, not to each hop.
6. **New internal routes go through the service's shared `InternalAuth` middleware**, not an inline
   token check in the handler. Staff's `/api/events` (`Router.js:111` + `AuditController.js:49-60`)
   is the counter-example.
7. **Attribute, don't authorise, with `X-Acting-User`.** It is logged; the decision is made from the
   caller's own role plus the row's owner columns.
