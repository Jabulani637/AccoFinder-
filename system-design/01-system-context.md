# 01 — System context

## What the product does

AccoFinder matches **long-term rental** supply to demand. A landlord publishes a property, a seeker
finds and applies for it, and once the landlord accepts, the two are connected for the length of a
lease — with chat, a work-order pipeline when something breaks, and money moving for fees,
deposits, subscriptions and tradie invoices.

The design brief models the platform on Facebook's architecture: several **independent services**,
one per subdomain, sharing **one identity layer**, exchanging data through contracts rather than
tangled code (`docs/ARCHITECTURE.md:1-7`). That single sentence is the reason most of the rest of
this map looks the way it does.

## Context diagram (C4 level 1)

```mermaid
graph LR
  subgraph People
    SK["Seeker / tenant<br/>(applies, chats, raises repairs)"]
    LL["Landlord<br/>(lists, decides, approves work, pays)"]
    PR["Service provider<br/>(tradie: takes jobs, gets paid)"]
    ST["Staff / admin<br/>(moderates, manages members, ledger)"]
  end

  subgraph Platform["AccoFinder platform — one edge, nine services"]
    AF["www · account · portal · provider<br/>staff · notify · payments · chat · gateway"]
  end

  subgraph External["External systems (4 of them)"]
    TW["Twilio REST API<br/>SMS + email OTP, notification SMS"]
    SMTP["SMTP provider<br/>notification + reset email"]
    PS["Paystack<br/>cards, bank transfers, subscriptions"]
    GMP["Google Maps Platform<br/>map embed, geocode, Places"]
  end

  AZ["Azure Blob Storage<br/>listing photos in prod"]

  SK --> AF
  LL --> AF
  PR --> AF
  ST --> AF
  AF -->|"account: OTP · notify: SMS"| TW
  AF -->|"account: reset mail · notify: email"| SMTP
  AF -->|"payments only"| PS
  AF -->|"web + portal only, server-side key"| GMP
  AF -->|"portal media adapter, CF_MEDIA_BACKEND=blob"| AZ
```

Four external dependencies, each entered by exactly one or two named services. There is no fifth
integration point and no service that reaches an external system "as a side effect" of a page
render — the exceptions are documented in
[04-integration-contracts.md §5](04-integration-contracts.md).

## The five roles

One role string per user row (`account.users.role`, CHECK at `db/schema.sql:15`):
`seeker | landlord | provider | staff | admin`. It is chosen at registration and enforced by
**every** service on every protected route — there is no central session that carries privileges,
only identity; authorisation is local.

| Slug | Member-facing label | Front door | What they can do |
|---|---|---|---|
| `seeker` | "A tenant" | `www.accofinder.localhost` | browse live listings, apply (single or bulk), chat, raise maintenance, pay a deposit |
| `landlord` | "A property owner" | `portal.accofinder.localhost` | CRUD listings, post or submit, decide applications, approve/assign/confirm work, subscribe, pay invoices |
| `provider` | "A service provider" | `provider.accofinder.localhost` | keep a verified trade profile, accept/start/complete assigned jobs, see earnings |
| `staff` | "Staff" | `staff.accofinder.localhost` | review queue (approve/reject/takedown/restore), suspend/verify members, verify providers, add an accommodation on a member's behalf, ledger oversight |
| `admin` | *not selectable* | `staff.accofinder.localhost` | staff, plus `POST /api/users/:id/set-role` and plan configuration |

The label/slug split is deliberate and is a contract, not cosmetics: the picker shows the words,
every gate in every service checks the slug (`docs/CONTRACTS.md:38-45`,
`services/account/src/Controllers/PageController.php` `roleLanding`).

**Two independent booleans gate more than the role does:** `is_verified` (registration 2FA completed)
gates applying, messaging and raising maintenance; `is_suspended` blocks every service and drops the
live sessions. A "tenant" is not a role — it is a seeker with an **accepted application** on that
listing (`docs/CONTRACTS.md:428-429`), which is what entitles them to raise a work order on it.

## Constraints the design may not change

These are mandates, not preferences. Every later document in this set assumes them.

1. **Services talk over HTTP, never over each other's database.** `docs/CONTRACTS.md:5`,
   `docs/DEPLOYMENT.md:40-41` ("No cross-service database connections. Ever."). Identity in
   particular is validated by `GET /api/session/validate`, never by querying `account`.
   *Status: four SQL shortcuts are still live — see [09-gaps-and-drift.md §3](09-gaps-and-drift.md).*
2. **One login across every subdomain.** `cf_session`, `Domain=.accofinder.*`, `HttpOnly`,
   `SameSite=Lax`, set **only** by `services/account`. Server-side session rows, no JWT — the DB
   stores `sha256(token)`, so a stolen table dump cannot be replayed as a cookie
   (`docs/CONTRACTS.md:7-15`, `db/schema.sql:31-33`).
3. **Only PHP writes identity.** No other service issues, changes or reads a password hash.
4. **Only `payments` touches money**, and only its webhooks move a `charge` or `payout` state
   (`docs/CONTRACTS.md:447-448`). UI clicks never do.
5. **Only `notify` sends email/SMS to members**, and no service writes a notification row directly;
   they call `POST /api/notify` (`docs/CONTRACTS.md:451-456`). OTP mail/SMS is the separate,
   account-owned exception in `docs/CONTRACTS.md:93-95`.
6. **Each service ships with its own database, dependencies and environment**, so it can be
   deployed on a different cloud from its neighbours without a code change (`docs/ARCHITECTURE.md:22-26`,
   `docs/DEPLOYMENT.md:23-28`).
7. **One part down must never take the platform down**, at 20k concurrent with a path to ~1M
   (`docs/ARCHITECTURE.md:166-203`). This is what the outbox, the 60-second session cache, the
   per-peer circuit breakers and the degraded-render rules are for.
8. **Language split is mandated:** PHP for identity, Node/Express for the four web surfaces plus
   notify/payments, Python/FastAPI for chat (`docs/ARCHITECTURE.md:146-157`). No framework in PHP —
   a hand-rolled micro-framework, deliberately, so "the learning surface is the architecture itself"
   (`docs/CONVENTIONS.md:47-50`).
9. **Server-rendered pages, no build step.** EJS/PHP/HTML templates + one shared CSS design system
   (`shared/ui/accofinder.css`) + one shared role-aware navbar (`shared/ui/navbar.js`). CommonJS,
   async/await, no npm workspaces, one file per PascalCase class
   (`docs/CONVENTIONS.md:5-20,48-50`). CSP is `script-src 'self'`, which is why the navbar is
   configured through `data-*` attributes rather than an injected `window.CF_NAV`
   (`docs/CONTRACTS.md:50-56`).
10. **ZAR is the only currency** (`rent_zar`, `deposit_zar`, `monthly_income`, Paystack), and the
    client market is South Africa — `sa_id` Luhn validation on the tenant profile
    (`docs/CONTRACTS.md:191-192`).

## Scale and shape assumptions

- Read-heavy and asymmetric: many more seekers browsing than landlords posting or tradies working.
  Per-service autoscaling is therefore the whole scale story — grow `web`, not `chat`
  (`docs/ARCHITECTURE.md:206-208`).
- No instance holds state. Sessions are rows; uploads are behind the media adapter. Any instance
  can serve any request (`docs/ARCHITECTURE.md:197-199`).
- The local `services/gateway` is a dev-only stand-in for the edge. In production it is Front Door
  or Cloudflare, and it has **no pipeline and no deployment target** by design
  (`docs/DEPLOYMENT.md:98-99`).
- Event *delivery* is pull-based today (`GET /api/events?after_id=`) with a planned 1:1 swap to
  Kafka/Event Hubs at ~100k daily users (`docs/ARCHITECTURE.md:214-217`). The pull endpoints exist
  on four services; **no consumer calls any of them yet**
  ([09-gaps-and-drift.md §5](09-gaps-and-drift.md)).

## What this system is not

- Not a microservice swarm: nine services is a *service-oriented monolith family*, and each one owns
  a whole domain rather than a function.
- Not multi-tenant SaaS software: one operator, one brand, five roles.
- Not eventual-consistency by choice: the money and identity paths are synchronous request-path
  HTTP calls with a bounded budget. Only *notification* and *event fan-out* are allowed to lag, and
  they are the paths that can drop without lying to anyone
  (`services/web/src/core/NotifyClient.js` "cannot throw").
- Not a system with a message broker, a cache tier, or a search index. Redis and pgBouncer and read
  replicas appear in the scale plan (`docs/DEPLOYMENT.md:148-160`) and nowhere in the code. The only
  caches that exist are per-process, in-memory, and 60 seconds long.
