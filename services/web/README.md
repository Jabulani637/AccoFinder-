# services/web — the AccoFinder marketplace a seeker browses

`https://www.accofinder.com` (dev: `http://accofinder.test`, port **3020**) — search, a listing,
applying, offering, saving, reporting a fault, the community room, the bell, and a member's own
record. It is the read-heavy face of the platform: the landlord's numbers live in `services/portal`,
the account itself lives in `services/account`, the conversation lives in `services/chat`.

Node.js 20+ (Express 5, EJS, CommonJS, `pg`). Layering is strict (CONVENTIONS.md):
`Controller → Service → Repository → PostgreSQL`, one class per file.

## Run it

From this directory (`services/web`):

```bash
npm install
cp .env.sample .env        # dev defaults; on a server every value comes from the app's settings
npm start                  # or: npm run dev (node --watch)
npm test                   # node --test over test/*.test.js
npm run check              # node --check across src/
```

Through the gateway on `:80` is the shape a browser needs, because the shared `.accofinder.test`
`cf_session` cookie is only sent to a host under that domain — `http://127.0.0.1:3020` answers, but
every page sees a signed-out visitor.

## What this service may touch in the database

It connects as the restricted `acco_service` role. Its own writes are few and known:

| table | write | why |
| --- | --- | --- |
| `applications.application` | INSERT, and UPDATE of `status='withdrawn'` / `confirmed_at` | applying, withdrawing, and "yes, I am moving in" |
| `listings.listing_demand_event` | INSERT/DELETE | the seeker's own view/save stamps (§6) |
| `listings.listing_post` | INSERT | public questions and answers on a listing |
| `applications.listing_nearby_cache` | INSERT … ON CONFLICT UPDATE | the "what is nearby" cache |
| `platform.events` | INSERT | the append-only audit trail |

Everything else is a read. Identity is **never** a SQL read: `IdentityClient` calls
`GET /api/session/validate` on `CF_ACCOUNT_INTERNAL` with `CF_INTERNAL_SECRET` (CONTRACTS §1), and
`core/Db.js` records that the role's grants are wider than that discipline, so the boundary is held
by these files and checked by `scripts/check-demand-capture.js`, not by the database.

## The 2026-12-18 release surface

Three journeys were added here, each backed by the migration of the same name in `db/migrations/`:

- **Reporting a fault, with a thread.** `POST /issues` (multipart), `GET /issues`, `GET /issues/:id`,
  `POST /issues/:id/reply`, `POST /issues/:id/files/:attachment/delete` — all behind `loggedIn`.
  This service does not buffer the upload: the controller pipes the unread stream to provider, which
  owns the file rules, the caps and the storage, so an 80 MB clip cannot hold the core that renders
  the feed. Rows live in `maintenance.request_message` / `request_attachment`.
- **Confirming an acceptance.** `POST /applications/:id/confirm` writes
  `applications.application.confirmed_at` and deliberately leaves `status` alone — the landlord's
  decision is their record and this is the member's answer beside it, which is why a second press
  writes nothing (`ApplicationRepository.confirm` guards on `status='accepted' AND confirmed_at IS NULL`).
- **The building's community room.** `GET /community` is public. Opening the room is a side effect of
  the confirmation above; the conversation itself belongs to chat (`chat.conversation.kind`).

## How to tell that a deploy actually landed

A green Actions run is not proof that the box changed. Two observables, both measured:

- `GET /api/health` → `{"status":"ok","service":"web","uptime_s":N}`. `uptime_s` dropping to a few
  seconds means the process restarted with the new build.
- `GET /issues` → **302** on this release, **404** on the one before it. `POST` proves nothing here:
  an unknown `/api/*` POST answers 403 from a pre-routing guard, and an unknown page POST answers 404
  after the redirect chain — the GET on a `loggedIn` route is the only clean signal.

The other held markers for this estate are in `docs/deploy-azure.md` §11V.

## The deploy trap this desk hit

`azure/webapps-deploy@v3` reaches App Service's OneDeploy endpoint, and that endpoint lives in the Kudu
container — which on a B1 core shared by ten apps is usually asleep. Measured on 2026-12-18/19, a push
of this service passed its tests, built the artefact, and then failed at "Deploy acco-web-588" with
*Service Unavailable (CODE: 503)*, while `GET /api/health` kept answering 200 on the **old** build and
Kudu's `/api/deployments` had no record of the attempt at all. Nothing was half-deployed: the request
never reached the box. Warming the SCM host (any request that gets a fast 401 rather than a 503) and
re-pushing lands it. `_service-node.yml`'s `node_modules → deps` step already retries the same cold-start
for the same reason.
