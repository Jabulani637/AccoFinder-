# 10 — UML diagram set

The other nine documents are prose with citations. This one is the same facts in UML notation, so the
shape of the system can be read at a glance: what actors want (**use case**), how the code is
packaged (**package**, **class**), what a row is allowed to do to itself (**state machine**), how a
request crosses lanes (**sequence**, **activity**), and where the pieces run (**deployment**).

Every diagram is **as-built**: a node appears only if a file that exists backs it, and the file is
named on or beside the diagram. Where a diagram is only as good as the schema's `CHECK` constraint
rather than a proven transition table, that is said in words on the diagram.

| View | UML type | Diagram | Read it for |
|---|---|---|---|
| Scope | Use case | §1 | the five actors and what the platform owes each |
| Structure | Package | §2 | the nine deployables and which way each dependency points |
| Structure | Class | §3 | the framework skeleton every Node service re-implements |
| Behaviour | State machine | §4 (×8) | each state vocabulary and who may move it |
| Interaction | Sequence | §5 | the one call every service makes on every request |
| Interaction | Activity | §6 | the maintenance loop, including where it waits on a human |
| Data | Class (persistence) | §7 | the tables that carry the state machines |
| Physical | Deployment | §8 | host + port per node, dev and prod |

Sequence views of the eight product journeys are already in
[05-journeys.md](05-journeys.md); they are not repeated here.

---

## 1. Use case diagram

Actors are the five roles `account` knows about (`docs/CONTRACTS.md` §1, `users.role`), plus the one
non-human actor that everything eventually calls. `<<include>>` marks a step the base use case
cannot finish without; `<<extend>>` marks an optional insertion.

```mermaid
flowchart LR
  SEEKER(["Seeker"])
  LANDLORD(["Landlord"])
  PROVIDER(["Provider / tradie"])
  STAFF(["Staff"])
  PEER["Peer service<br/>«system actor»"]
  PAYSTACK(["Paystack"])

  UC_REG(["register + verify<br/>by OTP"])
  UC_PREF(["set preferences"])
  UC_BROWSE(["browse + search<br/>the feed"])
  UC_APPLY(["apply — one,<br/>or many at once"])
  UC_CONSENT(["consent to share<br/>encrypted ID"])
  UC_LIST(["create + edit<br/>a listing"])
  UC_POST(["Save &amp; Post<br/>straight to live"])
  UC_PHOTO(["upload up to 8<br/>photos"])
  UC_APPS(["review applications,<br/>accept + send letter"])
  UC_REQ(["raise a maintenance<br/>request"])
  UC_APPROVE(["approve / decline<br/>a request"])
  UC_ASSIGN(["assign a<br/>provider"])
  UC_JOB(["close a work<br/>order"])
  UC_RATE(["rate the fix"])
  UC_QUEUE(["moderate the review<br/>queue: approve, reject"])
  UC_TAKE(["take down / restore<br/>a listing"])
  UC_TRADIE(["administer:<br/>users, subscriptions"])
  UC_VALIDATE(["validate a session"])
  UC_PAY(["charge / refund<br/>a payment"])
  UC_HOOK(["push a gateway<br/>event"])

  SEEKER --> UC_REG
  SEEKER --> UC_PREF
  SEEKER --> UC_BROWSE
  SEEKER --> UC_APPLY
  SEEKER --> UC_REQ
  SEEKER --> UC_RATE
  LANDLORD --> UC_LIST
  LANDLORD --> UC_POST
  LANDLORD --> UC_PHOTO
  LANDLORD --> UC_APPS
  LANDLORD --> UC_APPROVE
  LANDLORD --> UC_ASSIGN
  PROVIDER --> UC_JOB
  STAFF --> UC_QUEUE
  STAFF --> UC_TAKE
  STAFF --> UC_TRADIE
  PAYSTACK --> UC_HOOK

  UC_APPLY -.->|"«include»"| UC_CONSENT
  UC_REG -.->|"«include»"| UC_VALIDATE
  UC_BROWSE -.->|"«extend»<br/>when work/school given"| UC_PREF
  UC_TRADIE -.->|"«include»"| UC_PAY
  UC_APPROVE -->|"approve then assign"| UC_ASSIGN
  UC_ASSIGN --> UC_JOB
  UC_JOB --> UC_RATE

  classDef actor fill:#1877F2,color:#fff,stroke:#0b4ea0
  class SEEKER,LANDLORD,PROVIDER,STAFF,PAYSTACK actor
```

`is_verified` and `is_suspended` are two independent booleans on the same actor, not extra roles — a
suspended landlord still *is* a landlord, so no use case is drawn for suspension. The `www` seeker
surface and the `portal` landlord surface are both reachable by one account, because one
`cf_session` cookie is the whole SSO story (constraint #2 of
[01-system-context.md](01-system-context.md)).

## 2. Package diagram

One package per deployable. A solid arrow is a call the caller actually makes today; a dashed arrow
is a *data* dependency (SQL against another package's schema) — which is precisely what
[09-gaps-and-drift.md §3](09-gaps-and-drift.md) exists to delete.

```mermaid
flowchart TB
  subgraph EDGE["edge"]
    GW["services/gateway<br/>:80 — host-based router"]
  end
  subgraph IDENTITY["identity"]
    ACC["services/account (PHP)<br/>:8000 — only writer of users/sessions/otp"]
  end
  subgraph SURFACES["surfaces"]
    WEB["services/web<br/>:3020 www + apex"]
    PORTAL["services/portal<br/>:3100 landlord"]
    STAFFP["services/staff<br/>:3200 moderation"]
    PROVP["services/provider<br/>:3300 tradie"]
  end
  subgraph INFRA["infrastructure"]
    NOTIFY["services/notify<br/>:3400 every message"]
    PAY["services/payments<br/>:3500 all money state"]
    CHAT["services/chat (Python)<br/>:4000 WebSocket"]
  end
  DB[("PostgreSQL :5433<br/>accofinder + 2 others")]

  GW --> WEB & PORTAL & STAFFP & PROVP & NOTIFY & PAY & CHAT
  SURFACES --> ACC
  INFRA --> ACC
  PORTAL --> PROVP & CHAT & NOTIFY
  WEB --> PROVP & CHAT & NOTIFY
  STAFFP --> PROVP & NOTIFY
  PROVP --> NOTIFY
  ACC -.->|"«database»"| DB
  SURFACES -.->|"own + borrowed tables"| DB
  INFRA -.-> DB
  PAY -.->|"«not a call — webhook»"| WEB

  classDef infra fill:#f0f2f5,stroke:#8a8f98
  class NOTIFY,PAY,CHAT,ACC infra
```

Two packages are missing from every arrow above, and that is the finding, not an omission:
**nothing calls `services/payments`** (task #17 — built to contract, zero callers, §7 of the gaps
file) and the `events` outbox tables inside `DB` have **four producers and no consumer**. The
`gateway → web` fan-out also carries an unusual edge for a diagram like this: `web` renders pages for
`portal`'s photos by reading `/media` off `portal`, which is why `staff` carries a `MediaUrl` class
instead of a second media stack.

## 3. Class diagram — the framework skeleton

`docs/CONVENTIONS.md` mandates `Route/Controller → Service → Repository → PostgreSQL` with no
framework. What that produces, per Node service, is the same set of `src/core/` classes. Instantiated
here from `services/web` (every arrow below is a literal `require` in the named file), with the
`services/portal` and `services/payments` additions noted — the other services differ only in
which of the optional classes they own.

```mermaid
classDiagram
  class WebApp {
    +start()
    +stop()
  }
  class SessionAuth {
    +require(req, res)
    +optional(req, res)
  }
  class IdentityClient {
    +validate(token)
    -cache : Map~string,CachedUser~
  }
  class HttpClient {
    +request(method, url, opts)
    -retry()
  }
  class CircuitBreaker {
    +allow()
    +record(success)
  }
  class NotifyClient
  class TokenHash {
    +hash(token)
  }
  class HttpError
  class ServiceUnavailableError
  class SecurityHeaders {
    +middleware()
  }
  class ApiGuard
  class RoleGate
  class Db {
    +query(sql, params)
    +close()
  }
  class Config {
    +port
    +identityUrl
    +sessionCacheMs
  }
  class ListingRepository {
    +livePage(page)
  }
  class ListingService
  class Listing {
    +status
  }

  WebApp --> SessionAuth
  WebApp --> SecurityHeaders : the only service that mounts it
  WebApp --> ApiGuard
  WebApp --> RoleGate
  SessionAuth --> IdentityClient
  SessionAuth --> TokenHash
  IdentityClient --> HttpClient
  IdentityClient --> TokenHash : cache key
  NotifyClient --> HttpClient
  NotifyClient --> CircuitBreaker
  HttpClient --> HttpError
  HttpClient --> ServiceUnavailableError
  ServiceUnavailableError --|> HttpError
  WebApp --> Db
  WebApp --> Config
  ListingRepository --> Db
  ListingRepository --> Listing
  ListingService --> ListingRepository
  IdentityClient ..> User : returns

  class User {
    +id
    +role
    +isVerified
    +isSuspended
  }
```

The `--|>` between `ServiceUnavailableError` and `HttpError` is the whole degrade contract in one
glyph: a transport failure is a *different kind of thing* from a 404, and callers catch the parent
only when they mean "the peer answered". `portal` adds `MediaStore` + `Photos` (the storage adapter
behind `CF_MEDIA_BACKEND`) and `payments` adds `Money`, `BillingAuth`, `PeerUnavailableError` and a
`ResolveGateway` rule that picks a live or stub gateway from configuration alone. `account` mirrors
the same shape in PHP (`App`, `Router`, `Request`, `Response`, `Database`, `Crypto`, `SessionToken`)
and `chat` in Python (`config`, `db`, `identity_client`) — three languages, one layering, which is
constraint #8 rather than an accident.

## 4. State machine diagrams

Eight vocabularies. The **state set** of each is enforced by a `CHECK` constraint, cited below, so it
cannot drift from this diagram; the **transitions** are what the code was read to do. `⟐` marks an
entry into a terminal state.

### 4.1 `listings.listing.status` — `db/schema.sql:195-196`

```mermaid
stateDiagram-v2
  [*] --> draft : portal saves
  draft --> submitted : staff files it (or portal "submit for review")
  draft --> live : landlord "Save &amp; Post" — skips the queue
  submitted --> live : staff approves
  submitted --> rejected : staff rejects + review_log
  rejected --> submitted : landlord edits and resubmits
  live --> deactivated : staff takedown (only writer of taken_down_by)
  live --> deactivated : landlord deactivates own listing
  deactivated --> live : staff restore, or landlord re-lists
  deactivated --> [*]
```

Two facts the arrows encode: a landlord can jump `draft → live` without ever meeting staff, which is
a deliberate product decision rather than a hole; and `taken_down_by` distinguishes *whose*
deactivation it is, which is why `staff` is the only surface with a Restore button
([05-journeys.md §3](05-journeys.md)).

### 4.2 `applications.application.status` — `:250-251`

```mermaid
stateDiagram-v2
  [*] --> pending : apply (the consent act)
  pending --> accepted : landlord accepts + letter
  pending --> declined : landlord declines
  pending --> withdrawn : seeker withdraws
  accepted --> [*]
  declined --> [*]
  withdrawn --> [*]
```

`UNIQUE(listing_id, applicant_id)` is why "apply once, apply to many" cannot double-file. The
`profile_shares` token minted on entry to `pending` has its own one-state lifecycle: minted here,
redeemed by the landlord, and **not yet revocable** — the open half of task #29.

### 4.3 `maintenance.service_request.status` — `:377-379`

```mermaid
stateDiagram-v2
  [*] --> pending : tenant raises it
  pending --> approved : landlord approves
  pending --> declined : landlord declines ⟐
  approved --> assigned : landlord picks a provider
  assigned --> in_progress : provider starts
  in_progress --> completed : provider closes
  completed --> confirmed : landlord confirms ⟐
  pending --> cancelled : tenant cancels
  approved --> cancelled : tenant cancels
```

The transition table is data, not code scattered in handlers:
`services/portal/src/services/MaintenanceService.js:22-30` maps each verb to its target state, the
note it requires, and the `job.status` notification to send — which is why `confirmed` is the only
state that closes the loop for both sides.

### 4.4 `payments.charge.status` — `:532-533`

```mermaid
stateDiagram-v2
  [*] --> pending : charge row created
  pending --> auth : gateway authorised
  pending --> paid : stub/auto settlement
  pending --> failed : gateway or timeout ⟐
  auth --> paid : webhook capture
  auth --> failed : never captured
  paid --> refunded : refund ⟐
```

Only the **webhook** moves a charge, and `gateway_event`'s uniqueness constraint is the idempotency
gate that makes a redelivered webhook harmless. `pending → paid` without an `auth` in between is the
stub gateway's path, which is what runs while `CF_PAY_GATEWAY=stub`.

### 4.5 `payments.payout.status` — `:546-547`

```mermaid
stateDiagram-v2
  [*] --> pending : provider/landlord due a payout
  pending --> in_transit : transfer initiated
  in_transit --> paid : bank confirms ⟐
  in_transit --> reversed : transfer bounced
  reversed --> pending : re-initiate
```

### 4.6 `payments.subscription.status` — `:516-517`

```mermaid
stateDiagram-v2
  [*] --> active : first successful charge
  active --> past_due : renewal failed
  past_due --> active : payment recovers
  active --> canceled : cancel ⟐
  past_due --> canceled : gave up ⟐
```

### 4.7 `notify.delivery.status` — `:620-621`

```mermaid
stateDiagram-v2
  [*] --> queued : fan-out per recipient × channel
  queued --> sent : transport accepted
  queued --> skipped : entitlement or toggle says no ⟐
  queued --> failed : transport error after retry ⟐
  sent --> delivered : provider receipt
  sent --> failed : never arrived ⟐
  delivered --> read : bell opened / email opened
```

`skipped` is the state that makes quiet hours and per-channel toggles auditable instead of invisible,
and `read` is the only one the in-app bell writes.

### 4.8 `maintenance.provider_profile.verification_status`

```mermaid
stateDiagram-v2
  [*] --> unverified : row created
  unverified --> pending : tradie submits documents
  pending --> verified : staff approves ⟐ open loop
  pending --> suspended : staff rejects
  verified --> suspended : complaint
  suspended --> verified : reinstated
```

The four rows above (4.1–4.4 and this one) are the ones with a UI that can drive every arrow;
4.5–4.7 are moved by staff, webhooks and the dispatcher respectively.

## 5. Sequence diagram — the call every request makes

`GET /api/session/validate` is the platform's single most-used edge, and its failure is the one
outage the design assumes will happen. Cached 60 s per process (`CF_SESSION_CACHE_MS`), so a
request usually makes zero network calls; on a miss it makes exactly one, and a dead `account`
degrades rather than 500s.

```mermaid
sequenceDiagram
  autonumber
  participant B as Browser
  participant G as gateway :80
  participant W as web :3020
  participant A as account :8000
  participant D as PostgreSQL :5433

  B->>G: GET /listing/42 (cf_session cookie)
  G->>W: proxy, Host preserved
  W->>W: SessionAuth → TokenHash.hash(cookie)
  alt cache hit (< 60 s)
    W-->>B: render with cached User — no peer call
  else cache miss
    W->>A: GET /api/session/validate<br/>X-Internal-Token + X-Session-Token
    A->>D: SELECT users ⋈ sessions WHERE token_hash = $1
    D-->>A: row or none
    A-->>W: 200 {id, role, is_verified, is_suspended} / 401
    W->>W: store in 60 s cache
  end
  Note over W: suspended ⇒ 403 · account unreachable ⇒<br/>ServiceUnavailableError ⇒ /api/ready degraded
  W->>D: ListingRepository.livePage() — parameterised
  D-->>W: rows
  W-->>B: server-rendered HTML, CSP script-src 'self'
```

Two rules make this diagram safe to keep: `account` is the **only** process that ever holds a
password or an unmasked ID number, and no service other than `account` may read `account.*` — the
`acco_service` role is granted `SELECT` on `account` for session lookup only because of a blanket
grant nobody narrowed ([07-security-boundaries.md §7.4](07-security-boundaries.md) item 1).

## 6. Activity diagram — the maintenance loop

The only journey with three actors and two humans-in-the-loop waits, so it is the clearest test of
where responsibility actually sits. Swimlanes are the services that act, not the roles.

```mermaid
flowchart TB
  A0(["tenant on provider or www"]) -->|"POST request"| A1
  subgraph LANE_W["web / portal (writes maintenance.*)"]
    A1["service_request row: pending"] --> A2["notify: raise to landlord"]
    A3["landlord approves"] -->|"note required"| A4["approved"]
    A4 --> A5["landlord assigns provider"] --> A6["assigned"]
    A7["landlord declines + note"] --> A8["declined ⟐"]
    A9["landlord confirms"] --> A10["confirmed ⟐"]
  end
  subgraph LANE_P["provider (only writer of its own jobs)"]
    B1["sees assigned job"] --> B2["starts work"] --> B3["in_progress"]
    B3 --> B4["closes, uploads photos"] --> B5["completed"]
  end
  subgraph LANE_N["notify (only sender of messages)"]
    C1["entitlement + toggle check"] --> C2["delivery per channel:<br/>in-app, email, SMS"]
    C3["skipped — quiet hours"]
  end
  subgraph LANE_S["staff (arbitration)"]
    D1["sees the loop, can suspend a provider"]
  end

  A2 -.-> C1
  A6 -.-> C1
  B5 -.-> C1
  A10 -.-> C1
  A4 --> B1
  B5 --> A9
  A8 -.-> C1
  A2 --> A3
  C2 --> C3
```

Read the gaps as the point: the tenant never talks to the provider, and the provider never talks to
staff. Every one of those pairs is mediated by a row and a notification, which is why the loop
survives any single surface being down — and why a `skipped` delivery must be a real state rather
than silence.

## 7. Persistence class diagram — the tables that carry the machines

Only the entities the state machines above touch, plus the two join/append tables that make the
platform auditable. `«schema»` stereotypes show ownership; a dashed line is a soft FK (a column with
no constraint, because the target lives in another database by design).

```mermaid
erDiagram
  account_users ||--o| account_tenant_profiles : "one identity per tenant"
  account_users ||--o{ account_sessions : "logs in"
  account_users ||--o{ account_otp_codes : "verifies"
  account_tenant_profiles ||--o{ account_profile_shares : "consent mints a token"
  listings_listing ||--o{ listings_listing_photo : "up to 8"
  listings_listing ||--o{ listings_status_history : "every transition"
  listings_listing ||--o{ applications_application : "applied to"
  account_users ||--o{ applications_application : "applicant"
  applications_application ||--o| account_profile_shares : "stores only the token"
  listings_listing ||--o{ maintenance_service_request : "raised against"
  maintenance_service_request ||--o{ maintenance_request_photo : "evidence"
  maintenance_service_request ||--o{ maintenance_request_status_history : "audit"
  maintenance_provider_profile ||--o{ maintenance_service_request : "assigned to"
  payments_charge ||--o{ payments_gateway_event : "idempotency"
  payments_charge ||--o{ payments_money_history : "ledger"
  notify_notification ||--o{ notify_delivery : "per recipient × channel"
  chat_conversation ||--o{ chat_message : "seq-unique"
```

`listings_status_history` and `maintenance_request_status_history` are the same idea twice on
purpose: §4's arrows are only trustworthy because each one leaves an append-only row behind. The full
table inventory, the 28 real FKs and the 4 orphan tables are in
[03-data-ownership.md](03-data-ownership.md) — this diagram deliberately omits the taxonomy and
lookup tables so the machine-carrying subset stays legible.

## 8. Deployment diagram

Nine nodes behind one router. Dev ports are fixed and must not move, and port `3000` belongs to a
different application on this machine entirely; the prod column is the
mixed-cloud suggestion of `docs/DEPLOYMENT.md` §1b, which is still open per service and therefore
**unverified**, and the only column here that is not code-proven.

```mermaid
flowchart TB
  subgraph DEVBOX["developer machine — accofinder.localhost"]
    direction TB
    NginxOrGW["«execution node» gateway :80<br/>Host-based routing, plain-text 502"]
    subgraph PHPNODE["«node» php -S :8000"]
      ACCN["account"]
    end
    subgraph NODE18["«node» Node 20/22 — one process per service"]
      WEBN["web :3020"]
      PORTALN["portal :3100<br/>+ /media/photos from disk"]
      STAFFN["staff :3200"]
      PROVN["provider :3300"]
      NOTIFY["notify :3400"]
      PAYN["payments :3500"]
    end
    subgraph PYNODE["«node» uvicorn :4000"]
      CHATN["chat + WebSocket"]
    end
    PGN["«device» PostgreSQL :5433<br/>accofinder, acco_notify, acco_payments"]
  end
  subgraph PROD["«node» cloud — target per service still open"]
    AZ["Azure App Service Linux<br/>node 20 — candidates: account, web, portal, staff, provider, notify, payments"]
    AW["AWS — candidates per DEPLOYMENT §1b"]
    BLOB["Azure Blob<br/>CF_MEDIA_BACKEND=blob (never E2E-proven)"]
    PG["managed Postgres + per-service DB"]
    EXT["Twilio · SMTP · Paystack · Google Maps"]
  end

  Browser(("browser")) --> NginxOrGW
  NginxOrGW --> ACCN & WEBN & PORTALN & STAFFN & PROVN & NOTIFY & PAYN & CHATN
  WEBN & PORTALN & STAFFN & PROVN & NOTIFY & PAYN --> PGN
  ACCN --> PGN
  CHATN --> PGN
  ACCN --> EXT
  NOTIFY --> EXT
  PAYN --> EXT
  WEBN --> EXT
  PORTALN --> BLOB
  NginxOrGW -.->|"deploy artefact:<br/>zip minus node_modules"| AZ
```

The artefact arrow is the only CI edge in the picture, and its status is honest: the nine workflows
exist, their gates are off, and **no job has ever run on a GitHub runner**
([08-deployment-topology.md §8.4](08-deployment-topology.md)). `logs/*` and `node_modules` are
excluded from every artefact; each service carries its own dependencies because there are no npm
workspaces.

---

### What a diagram here will not tell you

No diagram pretends a Twilio, SMTP, Paystack or Google call has been observed — the §1 actors and §5
peer edges are the code's shape, not a live trace. Nothing on disk proves the blob backend, a real
App Service, DNS or Front Door. Chat's WebSocket frames are deliberately absent from §5 and §8: they
are the one transport in the system that this notation set does not describe well, and their contract
lives in [02-service-map.md §2.9](02-service-map.md).
