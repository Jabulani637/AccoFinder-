# AccoFinder — Deployment (SaaS on mixed clouds: Azure + AWS + per-service freedom)

Same codebase runs **locally for testing** (scripts/dev-up.ps1) and **in the cloud as a SaaS** —
Azure for some services, AWS for others, anywhere for the rest, because every service carries its
own dependencies, environment, **and database**; nothing in the code changes between modes.

## 1. Local ↔ Azure mapping

| Piece | Local (dev) | Azure (prod) |
|---|---|---|
| Edge / routing | `services/gateway` :80 + hosts entries | **Azure Front Door** (or App Service routes): `www/account/chat/portal/staff.accofinder.com` → each app |
| account (PHP 8.x) | `php -S :8000` | **App Service** (Linux, PHP 8.3 stack) — `acco-account` |
| web (Node) | `node :3020` | App Service (Node 20 stack) — `acco-web` |
| portal (Node) | `node :3100` | App Service — `acco-portal` |
| staff (Node) | `node :3200` | App Service — `acco-staff` |
| chat (Python ws) | `uvicorn :4000` | App Service (Python 3.12, **WebSockets enabled**) or **Container Apps** for sticky WS scaling — `acco-chat` |
| PostgreSQL 14+ | local install :5433 | **One dedicated database per service** (`acco_account`, `acco_market`, `acco_maintenance`, `acco_chat`, `acco_staff`) — each may be a separate instance on any cloud (see 1b) |
| Listing photos | `services/portal/storage/photos` (served at `/media/photos`) | **Azure Blob Storage** `accophotos` container — `CF_MEDIA_BACKEND=blob` + `CF_AZURE_BLOB_SAS`, plain REST, no SDK; `CF_MEDIA_PUBLIC_BASE` to the CDN (served through CDN) |
| SMS OTP | ConsoleSms (`CF_AUTO_VERIFY=1`) | **Twilio** (creds in account's App Settings) |
| Email OTP/reset | ConsoleMailer | SMTP provider (e.g. Twilio SendGrid) via Azure App Settings |
| TLS | none (http://*.localhost) | Azure-managed certs on custom domain `accofinder.com` (cookie `Secure` flag turns on) |

## 1b. Mixed-cloud deployment (user mandate: AWS for some, Azure for others, others elsewhere)

Because every service = own code + own dependencies + own environment + **own database**, each one
can land on a different provider without touching the others. Services only ever reach each other
by HTTPS URLs (CONTRACTS §1/§8), so cross-cloud hops are ordinary API calls. Suggested split
(final choice per service stays open):

| Service | Suggested target | Why |
|---|---|---|
| account (PHP) | **Azure** App Service Linux-PHP + Azure PostgreSQL `acco_account` | auth data stays where the org's identity compliance lives |
| web | **Azure** App Service Node + CDN | content site, easy autoscale |
| portal | **AWS** Elastic Beanstalk/ECS Node + RDS PostgreSQL `acco_market` | landlord workload; S3 for listing photos |
| staff | **AWS** (private subnet + WAF or IAM Auth) + RDS `acco_staff` | internal tool, lock it down |
| chat (Python WS) | **AWS** ECS on Fargate (long-lived WS, sticky LB target group) + RDS `acco_chat`; VPS later per Phase 2 brief | raw socket control + cost profile |
| provider | **Azure** or VPS (smallest surface) + Flexible Server `acco_maintenance` | independent tradie workload |

Rules this imposes (already encoded in the contracts):
1. **No cross-service database connections. Ever.** `CF_DB_NAME`/host in each `.env` points only
   at that service's own DB instance.
2. Internal API base URLs become full https origins per env (`CF_MARKET=https://portal.accofinder.com`, …).
3. `CF_INTERNAL_SECRET` shared across services (rotate via deploy); plus per-peer mTLS/IP-restriction
   recommended where a cloud allows.
4. DNS/edge: one front door per side is fine, or plain DNS records per subdomain to each platform.
   Latency-sensitive chat + account should be in regions closest to users (Western Europe / Cape
   Town edge; Twilio handles SA A2P registration for SMS).

## 2. Production environment differences (checklist per app)

- `CF_COOKIE_DOMAIN=.accofinder.com` + `Secure` flag (all services share one value).
- `CF_AUTO_VERIFY=0`, real `CF_TWILIO_*`, real SMTP creds (account service only).
- `CF_DB_HOST=acco-pg.postgres.database.azure.com`, port 5432, **TLS required**, per-service
  logins (`acco_owner`, `acco_service`) — identity still API-only; DB grants identical.
- `CF_INTERNAL_SECRET` = strong random value, identical across services.
- App Service settings: always-on + health check `/api/health` (each service exposes it).
- Staff portal: consider Azure AD/Entra conditional access or IP allow-list (internal tool).
- Resilience & scaling: see §6 — each service autoscales on its own, and no platform capability
  depends on more than one service being up at a time (ARCHITECTURE §9).

## 3. One-time provisioning sketch (az CLI)

```bash
az group create -n accofinder -l westeurope          # closest region with good ZA latency
az postgres flexible-server create -g accofinder -n acco-pg \
  --sku-name Standard_B2ms --version 16 --admin-user acco_root
az appservice plan create -g accofinder -n accofinder-plan --is-linux -sku B1
# ×5 (php:8.3, node:20 ×3, python:3.12 with websocket)
az webapp create -g accofinder -p accofinder-plan -n acco-account --runtime "PHP:8.3"
az storage account create -g accofinder -n accophotosstore --sku Standard_LRS
az storage container create -n accophotos --account-name accophotosstore           # listing photos
az storage container policy create -g accofinder --account-name accophotosstore \
  -c accophotos -n uploaders --start 2026-01-01T00:00:00Z --expiry 2027-01-01T00:00:00Z \
  --permissions rcwd
az storage container sas create -g accofinder --account-name accophotosstore \
  -c accophotos --policy uploaders --permissions rcwd --https-only
# → put the printed token in portal's app settings:
#   CF_MEDIA_BACKEND=blob  CF_AZURE_BLOB_ENDPOINT=https://accophotosstore.blob.core.windows.net
#   CF_AZURE_CONTAINER=accophotos  CF_AZURE_BLOB_SAS=<token>  CF_MEDIA_PUBLIC_BASE=https://photos.accofinder.com
az cdn endpoint create …                             # optional first pass
```
Then: `git deploy` each `services/<name>` folder (zip-deploy or GitHub Actions
`azure/webapps-deploy`), point DNS CNAMEs at Front Door, bind `accofinder.com` + the four
subdomains, and run `psql` with `db/schema.sql` + seeds against Flexible Server.

## 4. CI/CD (`.github/workflows`)

One workflow per service, because that is the whole point of §1b: a push that touches portal
must not be able to redeploy staff.

| File | Covers | Gate it runs |
|---|---|---|
| `_service-node.yml` | reusable: `npm ci` → the service's own tests → zip without `node_modules` → deploy | `npm test` (notify overrides: `npm run check`) |
| `web.yml` `portal.yml` `staff.yml` `provider.yml` `notify.yml` `payments.yml` | call the reusable with their directory + App Service name | Node 20 suite |
| `account.yml` | PHP 8.3: `php -l` over every file, then `scripts/package-account-deploy.mjs` | no PHP test suite exists yet |
| `chat.yml` | Python 3.12: `pip install -r requirements-dev.txt` → `python -m pytest -q` | 25 offline tests |

`services/gateway` has no workflow on purpose: it is the local dev router that port 80 listens
on, and Front Door replaces it in §1.

Each workflow triggers on its own `services/<name>/**`, plus `shared/**` where the service
renders the shared design system, plus `.github/workflows/**` so a pipeline change re-proves
itself.

**Nothing deploys until an operator says so, one service at a time:**

1. set the repository **variable** `<NAME>_DEPLOY` to `true` (`WEB_DEPLOY`, `PORTAL_DEPLOY`, …);
2. add the repository **secret** `<NAME>_PUBLISH_PROFILE` from that App Service's publish
   profile, and create the `production` environment if GitHub asks on the first run;
3. the deploy job then needs `main`, a push (never a PR), and a green check job.

Deploy stays switched off by default because §1b leaves each target open — portal and staff are
*suggested* AWS, chat ECS on Fargate — and a job that aims at an App Service nobody created
turns red on every push, which is how a pipeline gets ignored. Moving one service to another
cloud is a job edit in that service's file, not a shared pipeline edit.

The zip deliberately excludes `node_modules`: the Linux Node stack installs production
dependencies at deploy time, and a tree built on the runner is not portable to it. `.env` never
enters an artefact — it is gitignored, and its values arrive as App Settings (§2).

Database migrations stay a manual/explicit step (`psql -f`) until a migration tool is chosen.

**What CI cannot cover here:** the 12-suite `scripts/smoke-test.mjs` needs the whole stack up
behind the :80 gateway plus Postgres on :5433, so it stays the local source of truth (§5). Two
holes it currently papers over, stated plainly: `services/notify` has **no unit tests** (its CI
gate is a syntax walk), and `services/payments` has five.

## 5. Local testing remains the source of truth for development

`scripts\db-init.ps1`, `scripts\dev-up.ps1`, `scripts\smoke-test.mjs` all work offline (except
Twilio, which dev mode stubs). The only prod-parity gaps to keep in mind: `http` vs `https`
cookies and Blob-storage photos vs local disk.

## 6. Running it fault-isolated and big (ops view of ARCHITECTURE §9)

**Isolation (one part down, all others fine):**
- Deploy each service as its own scale set (App Service plan / ECS service / Beanstalk env) with
  its **own** Postgres instance + **its own pgBouncer** pooler. No shared compute, no shared DB,
  no shared pooler — three independent failure domains per service.
- Load balancer probes: `/api/health` (process alive, no dependencies) for instance removal;
  `/api/ready` may report *degraded* (a dependency's circuit breaker open) without removing the
  instance — degraded-but-serving is the desired state when a peer is down.
- Deploys are per-service and rolling; a bad deploy of `provider` can only ever affect provider
  pages. Rollback = redeploy the previous package for that one service.
- Timeouts/retries/circuit-breaker thresholds for internal calls come from env
  (`CF_HTTP_TIMEOUT_MS`, breaker window) so ops can tune degradation without code changes.

**Scale (target: 20k concurrent, path to ~1M):**
- Front Door/CDN in front of `www` static assets + listing images (images served from blob/CDN,
  never from a service's disk).
- Autoscale rules per service: HTTP services on CPU (~60%) or queue length; `chat` on concurrent
  WebSocket connections per instance (soak-tested max minus headroom).
- Web tier: 2–6 stateless instances per service is enough for 20k concurrent at these page
  costs — instance count is the only scaling knob because no state lives in a process.
- DB tier: read replicas for `acco_market` (feed/search) and `acco_chat` (history); writes stay
  on the primary owned by that service.
- Cache tier: Redis (Azure Cache for Redis / ElastiCache) for session-validate and the
  live-listing feed cache — removes most `account` read load.
- At ~100k+ daily users: swap `/api/events` pull for Event Hubs/Kafka topics (same envelope),
  and shard `acco_chat`/`acco_market` per ARCHITECTURE §9.2 before it hurts.

