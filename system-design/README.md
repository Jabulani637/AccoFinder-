# AccoFinder — System Design (as built)

This folder maps the system the way it **actually exists in the code today**. It is the sibling of
`docs/`, not a replacement for it:

| Document | Speaks for |
|---|---|
| `docs/CONTRACTS.md` | What services **must** exchange — the spec |
| `docs/ARCHITECTURE.md` | What the platform was **designed** to be |
| `docs/DEPLOYMENT.md` | Where it runs and how it ships |
| `system-design/` (here) | What the code **does right now**, with the file and line that proves it |

Those three are aspirational in places. Where they disagree with the code, this folder records the
code and links the gap in [09-gaps-and-drift.md](09-gaps-and-drift.md). That divergence is the
single most useful thing here: `docs/` says "one database per service, identity over HTTP only";
the database says three databases and four live SQL shortcuts.

## How to read it

| # | File | Answers |
|---|---|---|
| 1 | [01-system-context.md](01-system-context.md) | What the product is, who the five actors are, what constraints the design is not free to change |
| 2 | [02-service-map.md](02-service-map.md) | The nine services: host, port, tech, page routes, JSON API, internal API — one card each |
| 3 | [03-data-ownership.md](03-data-ownership.md) | Schemas, tables, who really writes them, FK graph, state vocabularies, idempotency constraints |
| 4 | [04-integration-contracts.md](04-integration-contracts.md) | Every call edge: caller → callee → path → env var → timeout, plus the header and degrade contract |
| 5 | [05-journeys.md](05-journeys.md) | Sequence views of the seven load-bearing flows, each tied to the smoke suite that proves it |
| 6 | [06-resilience.md](06-resilience.md) | Bulkheads, timeouts, retries, breakers, caches, and the documented failure modes |
| 7 | [07-security-boundaries.md](07-security-boundaries.md) | Secrets, PII, who may read what, cookie and CSRF rules, and the three places the boundary is thinner than it looks |
| 8 | [08-deployment-topology.md](08-deployment-topology.md) | Dev ↔ cloud map, the nine pipelines, artefact rules, provisioning sequence |
| 9 | [09-gaps-and-drift.md](09-gaps-and-drift.md) | Intent vs reality, ranked by blast radius — the work list this map produced |

## Verification method (why you can trust the file:line citations)

Nothing here was inferred from a README or a doc comment. Every claim was read out of the routing
table, repository, client class or `.env` it lives in, and the load-bearing ones were then executed:

- `node scripts/smoke-test.mjs` — 12 suites through the :80 gateway against Postgres :5433.
- Per-service unit gates: web 32, portal 25, staff 11, provider 11, payments 5, chat 25 (`pytest`),
  account 51 PHP files lint-clean. notify has none — its gate is a syntax walk.
- `psql` against the live cluster on :5433 for the table/grant/database facts.
- `db/schema.sql` re-executed against a throwaway database, which is how
  [09-gaps-and-drift.md §1](09-gaps-and-drift.md) was found.

Facts that could **not** be verified in this environment are labelled as such, in place, rather
than quietly asserted: anything about a real Azure/AWS resource, Twilio, SMTP, live Paystack, DNS,
and the Linux-only branches of the CI packaging.

## The system in one paragraph

Nine independently deployable services behind one edge, sharing exactly one identity layer. A PHP
service owns accounts, sessions and encrypted tenant identity, and is the only place a password or
an ID number exists; everyone else authenticates by calling it over HTTP with a shared internal
token and a 60-second cache. A landlord lists on `portal`, a seeker browses and applies on `www`,
staff moderate from `staff`, tradies close work orders on `provider`, and three services are pure
infrastructure behind those pages: `notify` (every in-app/email/SMS message on the platform),
`payments` (all money state, behind Paystack, moved only by webhooks), and `chat` (Python
WebSockets, deliberately on its own transport). Each owns its tables and publishes its changes to
an `events` outbox; no service reads another's rows — in principle.
