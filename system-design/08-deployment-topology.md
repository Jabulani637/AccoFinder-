# 08 — Deployment topology

Two shapes of the same code: a Windows dev box where everything is a process on a loopback port, and
a SaaS spread across clouds where every service is its own app, its own database and its own
pipeline. Nothing in the application code differs between them — only env.

## 8.1 Dev: how the box comes up

```
scripts/install-hosts.ps1     # *.accofinder.localhost → 127.0.0.1 in the hosts file (one time)
scripts/db-init.ps1           # CREATE DATABASE accofinder, roles, db/schema.sql, seeds, GRANTs
scripts/dev-up.ps1            # one Start-Process per service
    php  -S 127.0.0.1:8000 -t public src/Core/dev-router.php   :12   account
    uvicorn --host 127.0.0.1 --port 4000                       :13   chat
    node services/gateway  :80                                          the edge
    node services/web|portal|staff|provider|notify|payments    :3020…3500
scripts/smoke-test.mjs        # waits for all 10 ports, then runs the 12 suites through :80
scripts/dev-down.ps1          # clean shutdown
```

`acco_notify` and `acco_payments` are **not** created by `db-init.ps1` — each engine provisions itself
(`node services/notify/scripts/db-init.mjs`, `node services/payments/scripts/init-db.js`), which is
the one respect in which they are genuinely independent services.

`scripts/smoke-test.mjs:39-50` holds the authoritative port table and refuses to run a suite against a
half-up stack. Port **3000 is not in this system** and must never be bound or killed by a script here.

## 8.2 Dev ↔ prod mapping

| Piece | Local | Cloud |
|---|---|---|
| Edge / routing | `services/gateway` :80 + hosts entries | **Azure Front Door** or Cloudflare: `www/account/chat/portal/staff/pay.accofinder.com` → each app; TLS + `Secure` cookie |
| account | `php -S :8000` | App Service Linux, **PHP 8.3** stack — `acco-account` |
| web / portal / staff / provider / notify / payments | `node :3020…3500` | App Service **Node 20** — `acco-web`, `acco-portal`, `acco-staff`, `acco-provider`, `acco-notify`, `acco-pay` |
| chat | `uvicorn :4000` | App Service Python 3.12 **with WebSockets on**, or Container Apps / Fargate for sticky WS scaling — `acco-chat` |
| PostgreSQL | one instance :5433, three databases | one managed database **per service** (`DEPLOYMENT.md:17`), TLS required, per-service logins |
| Listing photos | `services/portal/storage/photos`, served at `/media/photos` | **Azure Blob** `accophotos` (or S3), `CF_MEDIA_BACKEND=blob` + SAS, `CF_MEDIA_PUBLIC_BASE` → CDN |
| SMS OTP | `ConsoleSms` | Twilio, creds in account's App Settings only |
| Email | `ConsoleMailer` / notify `console` | SMTP provider (SendGrid class) via App Settings |
| Money | `StubGateway` (the secret key is empty) | Paystack live keys in payments only |
| Session/state | in-process caches, 60 s | unchanged at first; Redis when instance count makes the cache cold-starts matter |

The two prod-parity gaps worth stating out loud (`DEPLOYMENT.md:131-132`): `http` vs `https` cookies,
and disk vs blob photos. Both are config, not code — and both are places a green local smoke run does
**not** prove the production behaviour.

## 8.3 Mixed cloud: which service is suggested where

Because a service = own code + own deps + own env + own database, each one can land on a different
provider; cross-cloud hops are ordinary HTTPS calls (`DEPLOYMENT.md:23-47`).

| Service | Suggested target | Reason |
|---|---|---|
| account | **Azure** App Service + Azure PostgreSQL | identity compliance lives in one place |
| web | **Azure** App Service + CDN | content site, easy autoscale |
| portal | **AWS** Beanstalk/ECS + RDS + **S3** for photos | landlord workload, object storage next to it |
| staff | **AWS**, private subnet + WAF or Entra/IP allow-list | internal tool — lock it down |
| chat | **AWS** ECS Fargate (sticky target group) | raw socket control and the right cost profile |
| provider | **Azure** or a VPS + Flexible Server | smallest surface |
| notify / payments | *not assigned in the docs* | they post-date §1b; both are already DB-independent |

These are **suggestions with no target created**, which is precisely why every deploy job in §8.4
ships switched off: a pipeline pointed at a resource nobody made goes red on every push, and a
permanently red job is a pipeline people stop reading.

## 8.4 CI: nine files, one per service, no deploy by default

```
.github/workflows/
  _service-node.yml   ← reusable: npm ci → the service's own tests → zip (no node_modules) → artefact → [deploy]
  web.yml  portal.yml  staff.yml  provider.yml  notify.yml  payments.yml   ← call the reusable
  account.yml   PHP 8.3 lint → scripts/package-account-deploy.mjs → artefact → [deploy]
  chat.yml      Python 3.12 → pip install -r requirements-dev.txt → pytest -q → zip → [deploy]
```

`services/gateway` has **no workflow on purpose**: it is the dev router on port 80 and Front Door
replaces it (`DEPLOYMENT.md:98-99`).

**Triggers.** Each caller fires on `push`/`pull_request` to `main` filtered to
`services/<name>/**`, `shared/**` (the services that render the shared design system) and
`.github/workflows/**` so a pipeline change re-proves itself. A push that touches portal cannot
redeploy staff — the entire point of §1b expressed in YAML.

**Gates.** `concurrency: <service>-<ref>` so two pushes never deploy the same service at once;
`permissions: contents: read` at workflow level; the deploy job is
`environment: production` (so a repo protection rule can require approval) and is additionally
conditioned on all three of: push (never a PR), `refs/heads/main`, and `vars[inputs.deploy_flag] ==
'true'` with a non-empty `app_name`.

**Per-service test gate** — the honest numbers:

| Service | CI gate | Tests today |
|---|---|---|
| web | `npm test` | 32 |
| portal | `npm test` | 25 |
| staff | `npm test` | 11 |
| provider | `npm test` | 11 |
| payments | `npm test` | **5** — thin for a money service; its workflow header says so |
| notify | `npm run check` | **none** — a syntax walk, stated plainly in the header |
| account | `php -l` over every `.php`/`.phtml` | no PHP test suite exists |
| chat | `python -m pytest -q` | 25, offline |

**Artefact rules.** The zip excludes `node_modules` (the Linux Node stack installs production deps at
deploy time; a tree built on the runner is not portable to it) and never contains `.env`, which is
gitignored anyway — its values arrive as App Settings (`DEPLOYMENT.md:117-119`). Packaging for the PHP
service lives in `scripts/package-account-deploy.mjs`, not in YAML, because it must copy the
autoloader, `public/`, `src/`, `templates/` and nothing else; it now branches on
`process.platform` — `Compress-Archive` on Windows, `zip -qr` on a Linux runner — so the artefact can
actually be built by CI rather than only by the author's machine.

**Operator checklist to switch one service on** (`DEPLOYMENT.md:105-110`):

1. set repo **variable** `<NAME>_DEPLOY` = `true` (`WEB_DEPLOY`, `PORTAL_DEPLOY`, …)
2. add repo **secret** `<NAME>_PUBLISH_PROFILE` from that App Service's publish profile; create the
   `production` environment if GitHub asks on the first run
3. the deploy job then needs `main` + a push + a green check job.

**Status, stated exactly:** these nine files have **never executed on a runner**. 18 commits sit
unpushed on `main` ahead of `origin/main`, `zip` and `actionlint` are not installed locally, so what
was verified here is YAML parseability (all nine under PyYAML, reusable `inputs`/`secrets` keys
matched against their callers) and the *Windows* branch of the packaging script. The Linux branches
and Actions expression semantics — especially `vars[inputs.deploy_flag]` inside a reusable — are
proven by the first push and nothing else.

## 8.5 Provisioning sequence (first production deploy)

```
1  az group create / appservice plan / one PostgreSQL Flexible Server per service
2  CREATE DATABASE + roles per service, then apply schema:
     psql -f db/schema.sql            ← ⚠️ cannot complete today, 03 §3.8
     node services/notify/scripts/db-init.mjs
     node services/payments/scripts/init-db.js
3  storage account + container + access policy + SAS → portal App Settings (CF_MEDIA_BACKEND=blob)
4  create the nine App Services / Container Apps, one per service, with §8.6's settings
5  DNS CNAMEs → Front Door; bind accofinder.com + subdomains; TLS (Azure-managed) → cookie Secure
6  per-service publish profiles → repo secrets; <NAME>_DEPLOY=true one service at a time
7  re-point each e2e probe's HOSTS at the live origins and run them against staging
```

Step 2 is currently blocked by a one-token SQL bug
([09-gaps-and-drift.md §1](09-gaps-and-drift.md)) and steps 3-6 are blocked on cloud credentials, not
on code. Migrations remain a manual `psql -f` step until a migration tool is chosen
(`DEPLOYMENT.md:121`) — with no `migrations/` directory and two services applying their own schema
inline, that is the weakest link in an otherwise deliberate deploy story.

## 8.6 Environment variables a production service needs, by category

| Category | Keys | Notes |
|---|---|---|
| Identity | `CF_COOKIE_DOMAIN=.accofinder.com`, `CF_COOKIE_SECURE=true`, `CF_SESSION_COOKIE` | one value shared by all nine |
| Peer origins | `CF_ACCOUNT_INTERNAL`, `CF_MARKET`, `CF_MAINT`, `CF_CHAT`, `CF_NOTIFY`, `CF_PAY`, `CF_WEB_INTERNAL`, `CF_PROVIDER_INTERNAL`, `CF_PORTAL`, `CF_STAFF`, `CF_*_PUBLIC` | all become full **https** origins; the loopback defaults that make dev work must all be overridden |
| Machine auth | `CF_INTERNAL_SECRET` | strong random, identical across services; every service fails closed if unset |
| Database | `CF_DB_HOST/PORT/NAME/USER/PASSWORD/POOL_MAX/SSL` | `CF_DB_NAME` must be that service's **own** database; `CF_DB_SSL=true` + TLS required |
| Media | `CF_MEDIA_BACKEND=blob`, `CF_AZURE_BLOB_ENDPOINT`, `CF_AZURE_CONTAINER`, `CF_AZURE_BLOB_SAS`, `CF_MEDIA_PUBLIC_BASE`, `CF_MEDIA_TIMEOUT_MS=15000` | portal only; `CF_MEDIA_BASE` on the readers if a CDN fronts the files |
| Budgets | `CF_HTTP_TIMEOUT_MS`, `CF_IDENTITY_TIMEOUT_MS`, `CF_PEER_TIMEOUT_MS`, `CF_NOTIFY_BELL_TIMEOUT_MS`, `CF_MARKET_TIMEOUT_MS`, `CF_GATEWAY_TIMEOUT_MS`, `CF_READY_TIMEOUT_MS`, `CF_CIRCUIT_*` | ops can tune degradation without a redeploy — the reason they are env at all |
| Provider creds | Twilio/SMTP (account + notify, separately), `CF_PAYSTACK_SECRET_KEY` (payments), `CF_GOOGLE_MAPS_API_KEY` (web + portal) | each in exactly one service; §7.2 |
| Feature flags | the eleven rows of [07 §7.6](07-security-boundaries.md) | the highest-risk list in this document |
| Ops | always-on, health probe on `/api/health`, `/api/ready` allowed to say `degraded` | `DEPLOYMENT.md:56,140-142` |

## 8.7 Scaling and fault domains (the ops view)

- **Three independent failure domains per service**: compute (its own scale set), database (its own
  instance), pooler (its own pgBouncer). No shared anything.
- LB removal on `/api/health` only; `degraded` on `/api/ready` is *serving* and must not eject an
  instance.
- Rolling per-service deploys; a bad `provider` deploy can only ever affect provider pages, and
  rollback is a re-deploy of that one package.
- 2-6 stateless instances per HTTP service is the plan's answer to 20k concurrent; chat scales on
  concurrent WS connections per instance, which has to be soak-tested rather than guessed.
- CDN in front of `www` static + listing images; images served from blob/CDN, **never** from a
  service's disk — which is exactly what the `CF_MEDIA_BACKEND=blob` switch exists to make true.
- At ~100k daily users: `/api/events` pull becomes Event Hubs/Kafka topics with the same envelope and
  the same consumers; `acco_chat`/`acco_market` shard by `user_id`/`listing_id`; presence and the
  session→instance map move to Redis.
- Nothing in that list is implemented yet, and none of it requires a code rewrite — which is the claim
  the whole design was built to make. The one item that *does* require a code change first is the
  database split, because five services currently share `accofinder`
  ([09 §2](09-gaps-and-drift.md)).
