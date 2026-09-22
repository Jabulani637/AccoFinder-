# 06 — Resilience

The mandate is `docs/ARCHITECTURE.md:166`: **one part down must not take the platform down**, at
20k concurrent with a path to ~1M. The mechanism is bulkheads — the ship is divided into watertight
compartments and a breach in one must never flood the others.

Task **#56** delivered the per-call machinery, **#55** the readiness/shutdown surface, **#14**
remains open only because the *deployment* half (poolers, replicas, autoscale) needs an environment.

## 6.1 The three rules, verbatim from the client that enforces them

Every service's peer client is the same shape, deliberately **copied rather than shared as a
package** so the services stay independently deployable
(`services/web/src/core/CircuitBreaker.js:8-11`):

| Rule | Implementation | Floor |
|---|---|---|
| Short timeout | `CF_HTTP_TIMEOUT_MS` / `CF_IDENTITY_TIMEOUT_MS` / `CF_PEER_TIMEOUT_MS`, default **2000 ms** | `Math.max(200, …)` (`HttpClient.js:44`) — a typo cannot make a call hang forever |
| Exactly one retry, jittered, **only for a method that is safe to send twice** | `REPEATABLE = {GET, HEAD, OPTIONS, PUT, DELETE}` (`HttpClient.js:32`) | POST is never retried: "a connection error can mean *it never arrived* **or** *it arrived and we lost the answer*, so repeating an application mutation is not on the table" |
| Circuit breaker **per downstream peer** | `CircuitBreaker` default threshold 3, open window 15 000 ms (`CF_CIRCUIT_THRESHOLD`/`CF_CIRCUIT_OPEN_MS`) | `Math.max(1, …)` / `Math.max(1000, …)` |

Two properties of the breaker are load-bearing and easy to get wrong on a rewrite:

- **An HTTP status is never a failure.** 404 and 500 both prove the peer answered. A breaker that
  opened on 5xx would trip on a *working* service that was rejecting input, and "a caller that cannot
  learn 'that endpoint does not exist yet' is worse off than one that retries it"
  (`CircuitBreaker.js:12-15`). Only transport errors count.
- **`half_open` is checked before the window.** `get state` asks `halfOpen` first because a recovery
  probe in flight would otherwise report as healthy (`:31-36`). That comment is a fixed bug, not
  decoration.

Stats are exposed on both (`{sent, retried, refused}` / `{successes, failures, rejected, trips}`) and
surface through `/api/ready`, which is how an operator sees *which* peer is failing without reading
logs.

## 6.2 Error translation: the contract that makes degradation possible

| Event | Client behaviour | Page behaviour |
|---|---|---|
| transport failure / timeout / breaker open | `ServiceUnavailableError` (`web/src/core/ServiceUnavailableError.js`) | a 502 with friendly copy, **never** an unhandled crash |
| 4xx / 5xx from the peer | returned as a **normal response** — the caller decides | the feature interprets it (404 → "not available", 403 → hidden button) |
| peer cookie | forwarded **verbatim** so the peer runs its own identity check | each service authorises for itself; no trust delegation |

Returning 4xx/5xx as data instead of throwing is the reason a portal can show "try again in a moment"
on one application row and still let the landlord decide the other nine.

## 6.3 The caches, and what each one buys

There is no Redis. Everything that looks like a cache is per-process, in-memory and short.

| Cache | TTL | What it survives |
|---|---|---|
| session/identity, keyed by token hash (`CF_SESSION_CACHE_MS`) | **60 s** | a full account outage, for anyone who is already signed in |
| stale-session grace (`CF_IDENTITY_STALE_MS`, provider) | 60 s beyond TTL | serving a known session while account is unreachable |
| market listing read (`CF_MARKET_CACHE_MS`) | 60 s | portal restarts; provider job pages still render |
| notify entitlement (`CF_ENTITLEMENT_CACHE_MS`) | 30 s | payments downtime not slowing every send |
| web taxonomy loader | refresh-on-`?refresh=1` | reference data that changes about never |

**The 60-second session cache is the single most important resilience component in the platform.**
`docs/ARCHITECTURE.md:182-185` states the payoff exactly: account down → already-logged-in users keep
using every service, only *new* logins are blocked, with a clear "sign-in temporarily unavailable"
page. It works because every surface already tolerates a missing identity — but it is in-process, so
on a multi-instance deployment each instance holds its own copy and an instance restart costs one
hop per page until it refills. That is the gap the planned Redis tier closes
(`docs/DEPLOYMENT.md:157-158`), and it is a *scaling* limit rather than a correctness one.

## 6.4 Degradation matrix — what breaks, and what does not

| Dependency down | Still works | Degrades to |
|---|---|---|
| **account** (PHP) | every already-signed-in session on all five surfaces (60 s cache, extended stale-while-error); every page render; all reads from every service's own DB | new login/registration → a "sign-in temporarily unavailable" 503 page; profile editing → "editing is paused" notice; **applying is refused 502 and nothing is filed** |
| **portal** (listings API) | portal's own pages 500 only for its users; staff/provider keep their caches warm | `web` serves its last-known listing feed with a freshness note; staff's reads fall back to the transitional SQL source; provider's job context hides |
| **provider** | everything that is not a work order | maintenance widgets hidden on portal + web |
| **chat** | the entire rest of the platform (own transport, own DB) | `/messages` links dead; the "message about this listing" button fails; messages are **persisted** and clients replay on reconnect |
| **notify** | every business transaction | the bell **empties** to `{items:[],unread:0}`; and — critically — **the NotifyClient cannot throw**, so a committed decision stays committed and the notice is dropped and counted |
| **payments** | everything except checkout; the free-plan entitlement gate fails **open** locally (`CF_REQUIRE_SUBSCRIPTION=0`, so `notify.entitlement` decides alone) | billing pages, plan checks and premium sends |
| **Postgres `accofinder`** | `acco_notify`, `acco_payments` (separate databases) | every `accofinder`-backed service fails its `/api/ready` while `/api/health` keeps answering 200 — degraded-but-serving, so the LB does not remove an instance that could recover |
| **Postgres `acco_notify`/`acco_payments`** | the rest of the platform | that engine's `/api/ready` → 503; its own pages fail; its callers degrade as above |
| **Twilio / SMTP** | the whole product | transports log a warning and fall back to **console** — sign-up and sends never 500 on a credential gap (`TransportFactory.php:35,43`) |
| **Paystack** | browsing, applying, listing, maintenance | `/api/status` reports the adapter state; charges stay `pending` and `POST /internal/charges/:id/initiate` exists to retry after an outage |
| **Azure Blob** | local dev (disk backend) | in prod, uploads fail while browsing continues from cached/CDN URLs |
| **gateway (:80)** | *dev only* | in prod it is Front Door/Cloudflare — and its absence is why no service depends on it |

The `notify` row is the one that shows the design working: a platform-wide fan-in that a caller
**cannot** be broken by is a real bulkhead, not a diagram one.

## 6.5 Health, readiness, and the deliberate difference

| Endpoint | Contract | May report degraded? | Removed from LB on failure? |
|---|---|---|---|
| `GET /api/health` | this **process** is up — no auth, no DB, no peer | never (200 or nothing) | **yes** |
| `GET /healthz` | alias of health (except `web`, where it is readiness detail) | mostly never | yes |
| `GET /api/ready` | can this service do its job: own DB round trip + each peer's breaker state | **yes, 200 with `degraded`** | **no** |

`/api/ready` reporting a peer's open breaker *without* failing is the intended steady state when a
dependency is down (`docs/DEPLOYMENT.md:140-142`). If an ops tool ever treats `degraded` as "remove
this instance", the bulkheads invert: one peer outage drains every healthy service. The per-service
`/api/ready` implementations guard against exactly that by separating "my database is unreachable"
(503) from "a peer is failing" (`services/chat/app/api/rest.py:77-79`, notify, payments, provider).

Notify's `CF_READY_TIMEOUT_MS=1200` is a deliberate sub-budget: the readiness probe itself must not
become the slow thing.

## 6.6 Graceful shutdown

All six Node services that hold a pool install the same handler (`web/src/server.js:41-42`,
`staff/src/server.js:162`, `provider/src/server.js:135`, `notify/src/server.js:191`,
`payments/src/server.js:230`, `portal/src/Portal.js:342-353`) and the shape is the same:
signal → `kernel.stop()` → `server.close()` → `db.close()` → `process.exit(0)`
(`web/src/Kernel.js:205-209`). Node's `server.close()` stops accepting and waits for open requests to
finish, so a rolling deploy drops no in-flight request and no half-written event, and each service's
pool is closed rather than orphaned — the reason `CF_DB_POOL_MAX` differs per service (web 8, portal
6, staff 8, provider 8, notify 8, payments 6) is that each sizes its own compartment. Chat is
`uvicorn`'s own lifecycle; the gateway holds nothing to drain.

One honest edge: `web/src/WebApp.js:198-202` awaits `server.close(resolve)` with **no drain deadline**,
so a keep-alive connection that never sends another request can hold shutdown open. Locally that looks
like Ctrl-C doing nothing; on App Service the platform's own shutdown timeout is what actually reaps
the process. A `setTimeout(() => process.exit(0), N)` alongside the close would close it, and it is
the kind of detail worth fixing once a real orchestrator is in the loop.

## 6.7 Where the design is still aspirational

Named so nobody reads §6.4 as a status report:

1. **No pooler, no replicas, no cache tier.** pgBouncer, read replicas and Redis are in
   `docs/DEPLOYMENT.md:154-158` and in no config file. One Postgres instance today, so the
   "each service has its own failure domain at the DB tier" claim is code-true (three databases) and
   infrastructure-false (one instance).
2. **`web`'s "serves its local cache of listings" is not implemented as a cache** — `web` reads
   `listings.*` by SQL from the shared database, so it survives a *portal* outage by accident of still
   being able to do its own query. The same outcome, for the wrong reason, and it will stop being true
   the moment #13 splits the databases. Whoever does #13 must give `web` a real feed cache at the same
   time — this is the one place where the two tasks are load-bearing on each other.
3. **The gateway has no timeout, no retry and no breaker.** Acceptable for a dev router that is
   replaced in production; a 502 in 200 ms is the best it can do, and an unbounded proxy would be a
   slow-death amplifier. Not acceptable if it were ever put in front of real traffic.
4. **Breakers are per-process, so they are per-instance.** Two instances each see two failures before
   opening where the cluster saw four. Fine at 2-6 instances; a reason the event-bus/Kafka step in
   `docs/ARCHITECTURE.md:214-217` is planned rather than improvised later.
5. **No chaos test.** §6.4 is proven per-client by unit tests against a fake peer, and end to end only
   by what the 12 smoke suites happen to touch. Nothing in CI kills a service mid-journey and asserts
   the other eight keep answering — the test that would actually earn this document.
