# Deploying AccoFinder on Microsoft Azure

**Status as of 2026-10-14: the first real deploy has happened.** Stages 1–4, 6.1–6.2, 6.5 and 6.7 were executed against the subscription with Azure CLI 2.91 from this PC, with you authorising each step; the four GitHub Variables went in at 10:41Z, and `acco-account` now runs the image CI built from it. `GET /api/health` answers

```json
{ "status": "ok", "service": "account", "env": "production", "database": "ok" }
```

which is the whole design in one line: GitHub's OIDC federation, an image pushed by the runner to `accoacr`, App Service pulling it, PHP with `pdo_pgsql` reaching Azure Postgres over a verified TLS handshake. §7.6 is what that took — two failures, each with the exact line it printed, and one finding about this repository's own code. Both halves of that finding are closed: `acco-account` is running commit `7a14672`, whose lazy database connection and error boundary mean an unreachable Postgres answers a health-style **503** instead of an empty 500 that printed the DB password into the platform log, and the password it printed was rotated at 11:45Z without its value ever leaving this PC. The rotation accidentally proved the fix in production, which is the row at 11:46 in §7.6.

The other seven apps are configured and idle: their settings are in place, their code is not, because each `*_DEPLOY` switch stays off until it is that service's turn (§6.6). A push that touches a service's own paths still runs its workflow, and its deploy job sits skipped, which is the switch design doing what it was built to do (§7.5). A push that only touches `docs/**` runs nothing at all — each workflow's `on.push.paths` names service directories, `shared/**`, the Dockerfiles and `.github/workflows/**`, so runbook edits cost no runner minutes and no restarts. Two of the eight are now on: `ACCOUNT_DEPLOY` and `MAPS_DEPLOY` (§7.6 and §7.7).

**Still not done:** the custom domain and TLS certificate (Stage 5, blocked on buying a domain — the real name has still never been chosen), and the seven remaining `*_DEPLOY` switches (next: `NOTIFY_DEPLOY`, then payments, staff, provider, chat, portal, web last). Still blank in `Desktop/accofinder-azure/secrets.txt`: the nine provider keys — Brevo ×2, `CF_SMTP` ×3, Paystack ×3, Mapbox ×1 — so verification mail is on the console transport, payments run against the stub gateway, and `acco-maps` geocodes through Nominatim. Both credential actions §7.6 asked for are **done**: `acco_owner`'s password was rotated at 11:45Z with the new value never leaving this PC, and the two dead federated credentials were deleted at 11:31Z.

The resource group is `AccoFinder`, in `southafricanorth`, on subscription "Azure subscription 1" — a FreeTrial account with its spending limit **On**, which is the fact that decides how long this environment stays up; see §2.4.

Where a stage still reads as an instruction, its **Done when** line is still the gate: run one stage, look at the result, then move on.

**If you want the commands rather than the reasoning**, they are transcribed, flag by flag, with the output each one gave and the errors each one gave first, in `docs/azure-cli-and-git-walkthrough.md`. That file is the *what you type* companion to this *what to decide and why*: it covers the CLI shapes (§1.1's `MSYS_NO_PATHCONV`, §14's gotcha table), the identity work in Stage 7.1, the read-back habits that made every "it works" claim here trustworthy, and the git side of today's eight commits.

---

## 0. What you decided, and what those decisions change

Recorded 2026-10-14, replacing the three options this document was drafted against.

| Decision | What it means in Azure | Where it bites |
|---|---|---|
| **No domain yet** — you have not bought one | Azure cannot give you host names your nine services share. Everything in Stages 5 and 6 that says `accofinder.co.za` is still a placeholder; it becomes real the day you buy one. | **This is the plan's hard blocker for the last third of the work.** Stages 1–4 and 6–7 can be done now; Stage 5 and anything that depends on cross-service sign-in cannot. Read §5.0 before you create the first app, because it decides the name you buy. |
| **B1**, one shared Basic plan, 1 vCore / 1.75 GiB | Nine apps on one small Linux instance. Accepted, with the watch-list and the two-minute way out in §2.3. | What you give up on Basic specifically: no staging slots, no per-app autoscale rules worth the name, and no IP restrictions. Not "no HTTPS" — Basic has that. |
| **Smaller pools first, grow later** | `CF_DB_POOL_MAX` is set per app in the portal: 4 on web, staff, provider, notify, chat; 3 on portal, payments. Ceiling becomes 26 + the PHP service instead of 52 against a server that reports about 50. | Stage 3.3. Growing it later is an App Setting change per app, not a code change — and it is exactly the kind of setting that must be re-checked when the database tier changes. |
| **`services/account` becomes a container** | The identity service ships as a Docker image built by CI (`services/account/Dockerfile`, PHP 8.4 + Apache + `pdo_pgsql`). Azure's built-in PHP runtime is out, and so is its nginx-vs-`.htaccess` problem, its extension uncertainty, and the `PHP_INI_SCAN_DIR` setting that solved it. | Stage 6.3. Costs one extra Azure resource — a container registry at about R90/month — and one extra role on the deploy identity, because pushing an image is a different permission from redeploying an app (Stage 7.1). It also means this PC can never build the account artefact, because there is no Docker here, and Azure cannot build it either on this subscription (Stage 6.7), so the first pipeline run is the first build that has ever existed. |
| **Region: South Africa** | Everything goes in `southafricanorth`, the only Azure region in the country. | Already assumed by every command in this document. The one thing still missing is the resource group's **name** (Stage 1's blank line), which only you can tell me. |

Region, restated: **South Africa North** for everything. Latency to your users in the Western Cape is single-digit milliseconds, and cross-region traffic is billable per gigabyte, so a second region is a cost rather than an optimisation.

---

## 1. What you are building

Today the platform runs on this PC as ten processes plus a small LAN gateway that turns `portal.accofinder.localhost` into "port 3100". On Azure the gateway disappears — the platform's own front end (App Service) routes by host name, which is what the gateway was imitating.

| Service | Directory | Local port | Deployed host | Runtime | Azure resource |
|---|---|---|---|---|---|
| Identity (accounts, sessions, 2FA) | `services/account` | 8000 | `account.<domain>` | PHP 8.4, in a container this repository builds | App Service `acco-account`, image in `accoacr` |
| Public marketplace | `services/web` | 3020 | `<domain>` and `www.<domain>` | Node 24 LTS | App Service `acco-web` |
| Landlord portal | `services/portal` | 3100 | `portal.<domain>` | Node 24 LTS | App Service `acco-portal` |
| Staff review desk | `services/staff` | 3200 | `staff.<domain>` | Node 24 LTS | App Service `acco-staff` |
| Provider/maintenance desk | `services/provider` | 3300 | `provider.<domain>` | Node 24 LTS | App Service `acco-provider` |
| Notification engine | `services/notify` | 3400 | `notify.<domain>` | Node 24 LTS | App Service `acco-notify` |
| Payments engine | `services/payments` | 3500 | `pay.<domain>` | Node 24 LTS | App Service `acco-pay` |
| Chat (WebSockets) | `services/chat` | 4000 | `chat.<domain>` | Python 3.12 | App Service `acco-chat` |
| Map service (internal only) | `services/maps` | 3600 | `acco-maps.azurewebsites.net` (no custom domain) | Node 24 LTS | App Service `acco-maps` |
| LAN gateway | `services/gateway` | 8080 | **gone** | — | nothing |
| Database | one Postgres, nine schemas | 5433 | — | — | `acco-postgres` Flexible Server |
| Listing photos | `services/portal` disk store | — | `accophotos.blob.core.windows.net` | — | Storage account |

App Service names are not cosmetic: the CI pipelines in `.github/workflows/` already target exactly these names (`acco-account`, `acco-web`, `acco-portal`, `acco-staff`, `acco-provider`, `acco-notify`, `acco-pay`, `acco-chat`, `acco-maps`). Use them, or the deploy jobs will look for an app that is not there.

Two rules that make the whole thing behave as one platform:

1. **One cookie domain.** `services/account` mints `cf_session`; every other service validates it over HTTP against `account.<domain>`. For the browser to carry that cookie from `portal.` to `account.` and back, `CF_COOKIE_DOMAIN` must be `.accofinder.co.za` (leading dot, no scheme) on every service that reads it, and `CF_COOKIE_SECURE=true`.
2. **No ports in a deployed URL.** A deployed service is reached at `https://<host>` — the platform's front end answers 443 and hands the container one internal port through the `PORT` environment variable. That is why `services/*/src/core/Config.js` now reads `PORT` after `CF_PORT`; without it every service binds a port the platform cannot route to, which shows up as a silent 502.
   One asymmetry to know about, because it looks like a bug in the plan: `acco-account` is a Docker container, and App Service's contract for a container is a fixed internal port **8080**, not a `PORT` value. The image listens on 8080 and reads no port setting at all (`services/account/deploy/apache-acco.conf` says so). Both shapes are correct; only the eight zip-deployed services use the `PORT` one.
3. **`services/account` is the only image.** The other eight are directories that App Service unpacks and runs. That is one more Azure resource (a container registry, Stage 6.7), one more role on the deploy identity (Stage 7.1), and the reason this PC cannot build the identity service's artefact — there is no Docker here, and the pipeline builds it instead.

---

## 2. The shape, and what it costs

### 2.1 Prices I actually pulled, not remembered

Queried today (2026-10-13) from the Azure Retail Prices API for `southafricanorth`, USD, Consumption metering. Prices change and the API returns list price with no discount, so re-check both in the [Azure pricing calculator](https://azure.microsoft.com/pricing/calculator/) before you click Create. Rand figures below assume roughly R18 per US$ — confirm against your invoice.

| Resource | SKU | Hourly (USD) | Monthly (USD) | Monthly (ZAR, est.) |
|---|---|---|---|---|
| App Service plan, Linux | B1 (1 vCore, 1.75 GiB) | 0.0243 | 17.74 | ≈ R320 |
| App Service plan, Linux | B2 (2 vCore, 3.5 GiB) | 0.0487 | 35.55 | ≈ R640 |
| App Service plan, Linux | B3 (4 vCore, 7 GiB) | 0.0973 | 71.03 | ≈ R1,280 |
| PostgreSQL Flexible Server | Burstable B1MS (1 vCore, 2 GiB) | 0.0215 | 15.70 | ≈ R280 |
| PostgreSQL Flexible Server | Burstable B2S (2 vCore, 4 GiB) | 0.086 | 62.78 | ≈ R1,130 |
| PostgreSQL storage | minimum you can buy is **32 GiB** ( Premium SSD `P4`, 120 IOPS) | — | 4.83 (0.151/GB) | ≈ R87 |
| Blob storage (photos) | Hot, first 10 GB | — | ≈ 0.20 | ≈ R4 |
| Container registry (the account image) | Basic | 0.1666 | 5.00 | ≈ R90 |
| DNS zone | hosted zone | — | 0.50 | ≈ R9 |
| Backup storage | Flexible Server, beyond free retention | — | small | — |

Two numbers in that table are easy to miss and both are real: **PostgreSQL Flexible Server cannot be created with less than 32 GiB of disk** — the CLI's own `--storage-size` help says the minimum is 32 GiB, and the server this plan created reports `storageSizeGb: 32`, tier `P4`, 120 IOPS, autosize **off** — so the database is about R370/month (compute R280 + disk R87) before it holds a single row; and the App Service plan is billed **per instance of the plan**, not per app, which is why nine apps cost the same as one.

An earlier draft of this document said 128 GiB and R350 for the disk. That was wrong in both directions and is corrected here from what the created server actually reports. It matters for more than the invoice: **32 GiB with `autoGrow: Disabled` is a real ceiling**, so the runbook's Stage 3 note about watching database growth is now a thing to watch, not a formality — growth is a manual resize (`az postgres flexible-server update --storage-size`), and it can only ever go up.

Ballpark total with the choices as you made them — one B1 instance, B1MS database on its 32 GiB floor, one Basic registry, nothing else running: **≈ R780/month** (about US$43 at R18/$), of which the database is roughly R370 and the registry R90. On B2 instead of B1 it is ≈ R1,100. Those are list prices in USD converted at about R18 to the dollar, so treat the rand figures as ±10% and your invoice as the truth.

### 2.2 What is deliberately not in the table

- Outbound data transfer (first 100 GB/month is free on most subscriptions; video-heavy pages would change this, listing photos served from Blob are billed separately at about $0.05–$0.08/GB out of the region).
- A container registry — it is no longer "only if", it is the account service's deployment (Stage 6.7). Priced in §2.1 at ≈ R90/month, Basic tier. The image itself is about 100 MB compressed, so its storage meter is rounding error.
- Staging slots: **B1 does not have them.** Slots are a Standard-and-above feature, so "pre-production" on this tier means a second plan and a second set of nine apps — which on one shared instance you do not have the RAM for either way. The practical equivalent here is the one the pipelines already give you: pull requests run every service's tests, and nothing deploys until `main` merges with the service's `<NAME>_DEPLOY` variable turned on.
- Monitoring/alerting: free at the basic level, more if you keep metrics for long.

### 2.3 B1: what you accepted, what to watch, and the two-minute way out

You kept B1, so here is the arithmetic instead of an argument. One instance, **1 vCore and 1.75 GiB, shared by all nine apps** — eight of them Node or Python processes, the ninth an Apache with PHP inside. My recommendation was B2 because that is tight. Your call stands, and the honest version of it is: it will run, and it will be the first thing that hurts once there is traffic.

Two changes I made in the code *because* of B1, rather than arguing with it:

- `services/account/deploy/apache-acco.conf` caps Apache at **10 concurrent PHP processes**. The image's own ceiling is 256, and mod_php holds a full interpreter per concurrent request, so the default is not a theoretical problem — it is a container the platform kills during a busy minute.
- `services/account/deploy/acco.ini` sets `memory_limit = 128M`. With those 10 workers the identity service's worst case is about 1.25 GiB: a claim on a fifth of the box rather than on all of it.

Three things to do on B1 that cost nothing:

1. **Always On only where a cold start is a bad experience.** It keeps a container warm, and it also keeps that container's RAM reserved. Turn it On for `acco-web`, `acco-account`, `acco-portal` and `acco-provider` — a person is waiting on those — and leave it Off for `acco-notify`, `acco-pay`, `acco-chat`, `acco-staff` and `acco-maps`. The first request to an Off app waits several seconds; if a page ever times out once and then loads instantly, that is what happened, and the fix is one switch.
2. **Watch the plan's Memory and CPU graphs for the first two weeks** (plan blade → Monitoring → Metrics). The apps' own graphs are not the point: on one shared plan the instance is the resource that runs out.
3. **Follow Stage 6.6's deploy order.** It puts the four rarely-used services on the box first, so the busiest part of testing happens while there is the most free memory.

**The way out is a dropdown, not a migration.** Plan blade → **Size, configuration, and scale** → Change size → B2 or B3. It takes a minute or two, restarts every app once, changes no URL, needs no redeploy, and costs the R320/month (B2) the §2.1 table already shows. Do not treat **Scale out** as the same lever: more instances of a plan is a different question from more memory per app, and I would not design around it here without testing what it does to a plan carrying nine applications.

What Basic also means, twice later in this document: **no staging slots** (§2.2) and **no per-app IP restrictions** (Stage 6.2's note about the staff desk). Splitting into two or three plans is the alternative I still do not recommend — it costs more than B2 and doubles the number of things to configure. Do that when one service genuinely needs its own CPU, which chat and maps are the likely candidates for, not now.

### 2.4 The clock on this subscription, and the other one you own

Everything Stage 1–6 created lives in **"Azure subscription 1"** (`3d513ca9-eeab-4954-b1fc-dfe9bdbf8a9d`), which is a credit/trial account rather than a pay-as-you-go one. Two consequences you should know before you leave the apps running over a weekend:

- **The running cost is about R26/day** — the §2.1 total of ≈ R780/month divided by 30, and it accrues whether or not anyone visits the site, because the plan and the database bill per hour, not per request.
- **The CLI cannot read the balance or its expiry.** `az account list` returns `creditOfferId: null` and `spendingLimit: null` for this subscription, and `az account show --query expirationDate` prints an empty line. That is not a bug in the command — the credit is on the *billing account*, not the subscription. The only place to see it is the portal: **Cost Management + Billing → your billing account → Credits + commitments**. Check it once and you know how many days of this environment you have bought.
- A spending-limited trial **disables** resources when the credit runs out; it does not bill you and it does not delete anything. The nine apps stop answering, the database and the storage keep their bytes, and converting to pay-as-you-go brings it all back. That is a survivable failure mode, but it is not one the smoke test in Stage 8 will warn you about in advance.

**The same signed-in user also has an "Azure for Students" subscription** (`f1070fe4-1e5a-41e4-9a63-1808aa982af6`, tenant `mycput.ac.za` — Cape Peninsula University of Technology). Student subscriptions carry their own credit that does not require a card, and the App Service B1 tier is inside their included quota. I have not moved anything, and I would not do it casually: a cross-subscription move takes the whole resource group at once (`az resource invoke-action --action move`), has per-resource restrictions, and a move that half-succeeds with real listing photos in the storage account is a worse afternoon than paying R26/day. If the student subscription still has credit on it, the cleanest use of it is for the *next* environment, not for migrating this one.

---

## 3. Before you create anything

### 3.1 Where the commands ran

The plan said Cloud Shell. The execution used **Azure CLI 2.91 installed on this PC**, in Git Bash, from `C:\Users\hp\Desktop\ACCOFINDER` — because a third of the steps are this repository's own Node tools (`tools/db-apply.js`, `tools/deploy/make-settings-plan.mjs`), and a tool that has to read `db/schema.sql` cannot run from a browser shell that does not have the repository.

The one machine-specific detail, because it bites on every new terminal window: the CLI's folder is not on `PATH` here, so each command session starts with

```bash
export PATH="$PATH:/c/Program Files/Microsoft SDKs/Azure/CLI2/wbin"
```

Cloud Shell is still the right place for anything you want to do without this PC — it needs no `PATH` line, and `curl ifconfig.me` there gives Cloud Shell's IP rather than yours (Stage 3.2's note about the firewall rule).

Three quoting traps on this machine that cost a redeploy each, all now handled in the scripts rather than in prose: a typed command containing `//` is rejected by Git Bash as a UNC path; an argument like `/home/data/portal-storage` gets silently rewritten to `C:/Program Files/Git/home/data/portal-storage` unless the command is prefixed `MSYS_NO_PATHCONV=1` (Stage 6.2); and a secrets file line whose value contains `&` must be quoted or bash backgrounds the assignment (Stage 4.2).

### 3.2 The secrets to make before you start

Generate each one now, store them in a password manager, and **type them into the portal yourself — do not paste them into this chat, into a `.env` file you send me, or into a screenshot.** I need to know which key a value belongs to; I never need the value.

| Key | What it is for | How to make it |
|---|---|---|
| `CF_INTERNAL_SECRET` | The `X-Internal-Token` every service uses when it calls another service. One value, all nine apps. | 40+ random characters. In Cloud Shell: `openssl rand -hex 32` |
| `acco_owner` password | The role that owns the schema DDL and that `services/account` logs in as. | Its own long random value |
| `acco_service` password | The role every other service logs in as (DML only, never CREATE). | Its own long random value, different from the one above |
| Flexible Server admin password | The bootstrap login that creates the roles and the schemas. | Its own long random value |
| Registry admin password | Push from CI and pull by the app, for the one container image (`acco-account`). | Only after Stage 6.7 creates the registry: its **Access keys** blade, with the admin user switched on. This one the portal generates for you — copy it, do not invent it |
| Brevo SMTP/API keys | Verification emails and 2FA codes (`CF_BREVO_*`). | Already in your Brevo account |
| Twilio SID + token | Only if SMS is switched on (`CF_TWILIO_*`). | Optional for the first deploy |
| Mapbox public token (`pk.…`) | Map display, geocoding, routes — `services/web` and `services/maps` use the same one. | Mapbox dashboard |
| Google Maps API key | Optional: better South African address search. | Google Cloud console |
| Paystack secret/public/webhook keys | Real payments. | Paystack dashboard → Settings → API keys & Webhooks |
| Domain registrar login | To point the domain at Azure in Stage 5 — **and you do not have a domain yet**, so this row is a to-do, not a pre-existing account. See §5.0 | Buying one is Stage 5's first step |

### 3.3 Known code state to be aware of before you depend on it

- 2FA codes are still stored in plaintext and there is no attempt cap on verification (email gate via Brevo is shipped and working). If real members sign up, that is the first thing to fix, not the last.
- `services/payments/scripts/init-db.js` still offers `CREATE DATABASE acco_payments` and `services/staff/scripts/db-init.mjs` still creates a database. Neither is right for this deployment — there is **one** database, `accofinder`, with nine schemas inside it. Use `tools/db-apply.js` (Stage 3.4) and leave those two scripts alone.
- Comment-level drift: several files still say "one database per service (ARCHITECTURE §3)". That is a stale description of a design the code no longer uses. The grants and the schema-qualified SQL are the truth.
- **`services/account` is now a container image** (`services/account/Dockerfile`, `deploy/apache-acco.conf`, `deploy/acco.ini`, root `.dockerignore`). It has never been built, because this PC has no Docker — the pipeline builds it and asserts three things about it before anything deploys (Stage 6.3). What I *could* prove here: all 55 of its PHP files (47 `.php` plus 8 `.phtml` templates) parse cleanly under the same PHP the image uses, 8.4.25.
- …and one thing that proof does not cover, found while writing that line: this PC's PHP has **no `openssl` extension either**, which means `src/Core/Crypto.php` — the AES-256-GCM envelope around a tenant's national ID number — has never actually executed on this machine. `php -l` says it parses; only the container runs it. The pipeline's extension check is what stands between that and a surprise at the worst possible moment, which is a registration that appears to succeed and then cannot be read back.

---

## 4. Stage 1 — the resource group you already made

**Why:** everything else goes inside it, and the region cannot be changed after resources exist.

Do this:

1. Portal → **Resource groups** → open yours. Note its exact name; you will type it into every command below. Write it here so this document is usable: resource group `____________`, region `____________` (it should read **South Africa North** — if it says anything else, stop at step 2).
2. Confirm the region is **South Africa North**. If the group is in another region, stop and tell me before creating anything — App Service apps should live in the plan's region, the database and the apps want the same region, and cross-region traffic is what you pay for per gigabyte.
3. Add tags (**Resource group → Tags**): `project=accofinder`, `env=prod`, `owner=<your name>`. Tags cost nothing and are how a bill becomes explainable in month three.

**Done when:** you can tell me the resource group name and the region, and both are on the same screen as the empty group.

Optional CLI equivalent, for checking rather than creating:

```bash
az group show --name <resource-group> --query "{name:name, location:location}" -o table
```

---

## 5. Stage 2 — the App Service plan

**Why:** one plan is one VM, and all nine apps share it. This is where the tier decision from §2.3 gets made.

1. Portal → **Create a resource** → search **App Service plan** → Create.
   - Subscription: yours. Resource group: the one from Stage 1.
   - Plan name: `acco-basic`.
   - Region: **South Africa North** (it must match the group).
   - Operating system: **Linux**. This is not a preference — the Node, Python and PHP runtimes you need are the Linux ones, and Windows would cost more and buy nothing. If the portal offers "Windows" by default, change it before the SKU list changes under you.
   - Size: **B1** — your decision, recorded with its watch-list in §2.3. Everything in that section applies from the day you create this.
   - Scaling: 1 instance. Do not turn on autoscale — with one shared instance, scaling out means more instances of the *plan*, which multiplies the whole app count.
2. Or in Cloud Shell:

```bash
az appservice plan create \
  --name acco-basic \
  --resource-group <resource-group> \
  --location southafricanorth \
  --is-linux \
  --sku B1
```

**Gotchas that are worth knowing before they happen:**
- `--is-linux` is not optional. A plan created for Windows will refuse a Linux app and the portal sometimes leaves the OS unset until you pick a runtime.
- There is no "PostgreSQL" checkbox here. The database is a separate resource (Stage 3) — the two connect over the network with a firewall rule you place by hand.

**Done when:** the plan exists, shows Linux, shows B1, shows 1 instance, and Cost Management will later be able to filter on it.

---

## 6. Stage 3 — the database

This is the stage where a mistake is expensive, because it is the only part with data in it.

### 3.1 Create the server

1. Portal → **Create a resource** → **Azure Database for PostgreSQL flexible server**.
   - Server name: `acco-postgres` (globally unique — if it is taken, use `acco-postgres-<2 letters>`; the full host becomes `<name>.postgres.database.azure.com`, and you need it in Stage 6).
   - Region: South Africa North.
   - Availability zone: **None** (Basic tier; a zone costs more and a personal platform does not need it).
   - Version: **16** (or the newest offered — the SQL here is plain and this project has no version-specific features).
   - Compute tier: **Burstable**, size **B1MS**. Storage: leave the 32 GiB minimum (it is the floor, not a choice — see §2.1; the CLI's own help says "Minimum is 32 GiB").
   - Administrator login: `acco_admin`. Password: the value from §3.2.
   - Authentication: **PostgreSQL authentication only**. Do not tick Entra ID for a single-operator deploy; it is another thing to log into.
2. Or in Cloud Shell. This is the shape that actually runs on `az` 2.91 — the first attempt at it failed three times on flags that do not exist in this version, and each of those failures cost a minute of guessing that a `--help` read would have saved:

```bash
az postgres flexible-server create \
  --resource-group AccoFinder \
  --name acco-postgres \
  --location southafricanorth \
  --tier Burstable \
  --sku-name Standard_B1ms \
  --storage-size 32 \
  --admin-user acco_admin \
  --admin-password '<the admin password>' \
  --public-access <YOUR-PUBLIC-IP>

az postgres flexible-server db create \
  --resource-group AccoFinder --server-name acco-postgres --name accofinder
```

Three corrections against the flags an older guide (and an earlier draft of this file) would have you type:
- **`--database-name` does not belong on `create`.** This CLI answers *"The --database-name argument can only be used when --node-count is present, as it only applies to elastic clusters"* and creates nothing. The database is a separate call, and its flag there is `--name`, not `-d`.
- **`--high-availability` is not accepted either** ("unrecognised arguments"), and it does not need to be: the created server reports `highAvailability.mode: Disabled`, which is what Stage 2 wanted anyway.
- **`--sku` is not the flag**; it is `--sku-name`, with the case the service uses (`Standard_B1ms`), and `--tier Burstable` alongside it.

The server this produced: `acco-postgres.postgres.database.azure.com`, PostgreSQL **18** (the newest the CLI offered — the doc previously said 16; nothing in this project's SQL cares), `Standard_B1ms`, 32 GiB `P4`, zone-redundant HA off, port **5432**.

`--public-access 0.0.0.0.0` is the tempting form and it is the wrong one: it says "the whole internet may try to authenticate". Use your own IP for this command (find it with `az webapp`-free method: in Cloud Shell `curl ifconfig.me` gives Cloud Shell's IP, not yours — look up "what is my ip" in a browser on this PC) and add the app rules afterwards.

**The one thing about Flexible Server that trips people coming from old Azure guides:** the admin login is `acco_admin`, **not** `acco_admin@acco-postgres`. That `user@server` form belongs to the retired Single Server product; using it here fails authentication in a way that looks like a wrong password.

### 3.2 TLS and the firewall

1. Server blade → **Parameters** → find `ssl_enforcement_enabled` → **Enabled** (it is on by default; confirm rather than assume). Leave `require_secure_transport` alone if it is not offered — enforcement is the parameter that matters.
2. Server blade → **Networking** → **Public network** → choose **Public access (allowed IP addresses)** and add:
   - a rule named `laptop` with your PC's public IP (needed for the schema apply below, and you can delete it afterwards);
   - a rule named `apps` with the App Service **outbound IP** — you do not have it yet, so leave this rule until Stage 6.5, when the apps exist and the portal will show it.
   - The toggle "Allow my Azure services within the same region to connect" is the lazy version of that second rule. It works and it is not a real control: it lets *every* service in *every* subscription reach this server. Prefer the specific IP rule and come back to a private endpoint when the tier supports it.
3. Note the FQDN on the server's **Overview** page and write it down: `____________.postgres.database.azure.com`. Port is **5432** (not 5433 — 5433 is only this PC's local cluster, and confusing the two is how a deploy ends up pointing at localhost).

### 3.3 Verify the connection ceiling before you configure nine services

This project runs one pool per service, and the pools have ceilings that add up:

`web 8 + portal 6 + staff 8 + provider 8 + notify 8 + payments 6 + chat 8 = 52` connections at full stretch, plus `services/account`, which opens one per request through PHP's PDO. A Burstable B1MS reports a `max_connections` around 50. That is a genuine collision, and it will surface as the busiest service refusing new work — not as a crash.

Check the real number (server blade → **Query editor** → login as `acco_admin` → run):

```sql
SHOW max_connections;
```

Then apply the choice you already made — **smaller pools now, grow later**. These are the values Stage 6.2's tables repeat, so there is one list rather than two:

| App | `CF_DB_POOL_MAX` | Dev default it replaces |
|---|---|---|
| `acco-web` | 4 | 8 |
| `acco-portal` | 3 | 6 |
| `acco-staff` | 4 | 8 |
| `acco-provider` | 4 | 8 |
| `acco-notify` | 4 | 8 |
| `acco-pay` | 3 | 6 |
| `acco-chat` | 4 | 8 |

Ceiling becomes **26**, plus one PDO connection per in-flight request from `acco-account` (which has no pool — PHP opens, uses and closes one per request). That fits a server reporting ~50 with room for the laptop running `tools/db-apply.js`, a future cron job, and a page that opens two pools at once during a redeploy. `acco-maps` is absent on purpose: it holds no database connection at all.

Growing it later is an App Setting change per app — the portal restarts that one app when you save it, no redeploy and no code change. Two rules for that moment, because the setting is easy to raise carelessly: the sum across the seven apps must stay under `SHOW max_connections` minus about ten, and `acco-chat`'s pool is the one that hurts first, because a WebSocket holds its connection while the socket is open rather than for the length of a query. Raising the *server* instead (B1MS → B2S) also raises its connection ceiling, but `max_connections` is a parameter that asks for a server restart, so decide it once rather than nudging it weekly.

### 3.4 Apply the schema and the roles, from this PC

`tools/db-apply.js` is the only sanctioned way to put `db/schema.sql` onto a server. It refuses any target that is not this machine's local cluster until you pass `--allow-remote`, it forces TLS there, it refuses to send this PC's `postgres`/`postgres` login anywhere, and after applying it re-runs the grants so a new table is not left invisible to the service that owns it.

In a terminal on this PC, `C:\Users\hp\Desktop\ACCOFINDER`, set the five values for one command only (PowerShell shown; Git Bash uses `VAR=value node …`):

```powershell
$env:CF_DB_HOST="<the server FQDN>"
$env:CF_DB_PORT="5432"
$env:CF_DB_NAME="accofinder"
$env:CF_MIGRATE_DB_USER="acco_admin"
$env:CF_MIGRATE_DB_PASSWORD="<the admin password>"
$env:CF_OWNER_DB_PASSWORD="<the acco_owner password>"
$env:CF_SERVICE_DB_PASSWORD="<the acco_service password>"
node tools/db-apply.js --allow-remote --bootstrap
```

Read the banner it prints — server, database, login, `TLS: on` — and confirm it names your Azure server, not `127.0.0.1`. With no `--schema` it writes nothing and prints the inventory of all nine schemas. Then apply, in this order, one command per line:

```powershell
node tools/db-apply.js --allow-remote --create-schemas --schema account,listings,applications,chat,maintenance,staff,platform,payments,notify
node tools/db-apply.js --allow-remote --check --schema account,listings,applications,chat,maintenance,staff,platform,payments,notify
```

`--bootstrap` creates the two roles (`acco_owner`, `acco_service`) and never prints their passwords; an existing role is left untouched, so it is safe to re-run. It does **not** create databases, and it must not: there is one database, `accofinder`.

**`--create-schemas` is new, and the first apply onto Azure is the reason it exists.** On a brand-new server the nine schemas are not there yet, and the tool used to die before it wrote anything with `db-apply failed: schema "account" does not exist`. That was not the database speaking — it was the tool's own preflight, a single query that asked `has_schema_privilege()` about every schema in `--schema`. That function does not answer *false* for a schema that is missing; it raises. So the check "may this role write here" blew up on the case where nothing exists yet, which is precisely the case a deployment starts in. Existence is now asked first and separately, and creating a schema is an explicit opt-in rather than something a migration does quietly — holding `CREATE` on a schema is a privilege decision, and on this server it belongs to `acco_admin`.

**The one-command form is also new.** An earlier draft of this stage told you to apply in three batches, `account`, then `platform,listings,applications`, then the rest. On a fresh server that order fails: `listings.property_rollup` counts pending applications, and in the file the view came *before* the `applications` section, so the middle batch died with `relation "applications.application" does not exist`. The view has moved to a labelled block at the end of `db/schema.sql`, where every statement that reaches into a later section lives, and the file now applies **top to bottom in one pass** — proved by creating a scratch database on the live server (`cfclean`), applying all 118 statements into it in a single run, and dropping it again. That is the same property `psql -f db/schema.sql` has always assumed, which is why the fix went into the file and not into the tool.

`tools/deploy/apply-schema.sh` is the version of those two commands that does not put a password on a command line: it sources the Desktop secrets file, exports the seven `CF_*` variables, and runs the apply. Its second argument is the database name, which is how the empty-database proof above was run without touching `accofinder`.

**Done when:** the last command prints `payments now holds: …` style listings with tables under each schema, and re-running with `--check` exits clean — on this server that was 51 tables and two views across nine schemas, `0 statement(s) not yet applied`, and a separate probe confirming `acco_service` can `SELECT`/`INSERT` in `listings` but is refused (`42501`) on `account.tenant_profiles` and on `CREATE TABLE`, while `acco_owner` can do both.

**If it goes wrong:**
- `password authentication failed` — almost always the `user@server` login form, or the `laptop` firewall rule missing your current IP (it changes when your ISP reconnects).
- `Refused: the target is …` — you omitted `--allow-remote`, or `CF_DB_HOST` is still `127.0.0.1`.
- `Refused: asked for database "accofinder" and the server answered "postgres"` — the database does not exist yet (Stage 3.1) or you aimed at a pooler pinned to one database.
- `Refused: 9 schema(s) asked for do not exist … re-run with --create-schemas` — a new server, exactly as expected; add the flag and re-run, as `acco_admin`.
- `CREATE SCHEMA … failed as …` — the login is not the server admin. `acco_owner` and `acco_service` are deliberately not allowed to create schemas; use `acco_admin`.

### 3.5 Applying a migration file, and rolling it back

`db/schema.sql` is the shape of a *new* database. A database that already has members in it is changed by a file under `db/migrations/`, played with the same tool on the `--file` path — one named `.sql` inside `db/`, statement by statement on a single connection, inside one transaction that rolls back whole if any statement fails:

```powershell
node tools/db-apply.js --allow-remote --file db/migrations/2026-10-26-auth-hardening.sql
```

That is the auth-hardening migration this build of `services/account` needs (the columns, the keyed OTP hash, the throttle table and its grants). Three things about it are worth knowing before you run it on a live server:

- **It refuses rather than truncates.** `otp_codes.code` (the plaintext digits) only leaves after a `DO` block proves **zero** codes are still open; if any are, it raises with the count and the `SELECT` that lists them, and the codes expire inside `CF_OTP_TTL_MINUTES`. Re-run it after they do.
- **It writes no history it cannot justify.** `email_verified_at` is backfilled only from `preferences->>'verify_email_verified_at'` where that value is a string shaped like a timestamp; every other row keeps `NULL`, which means "proved before the column existed", not "never proved". On the dev database that was 3 rows of 11; on Azure, 1 of 2.
- **The migration and `db/schema.sql` are the same shape on purpose**, so a fresh install and a migrated one cannot drift, and the file is safe to re-run on a new database — every statement is `IF [NOT] EXISTS` tolerant.

`account.auth_throttle` is created *after* `--schema` grants have already run, which is why the migration grants for itself. Both roles matter: `services/account` connects as `acco_owner` here and on Azure, so a grant naming only `acco_service` leaves the login route `permission denied` on its first wrong password. The check is a one-liner, and `services/account/tests/run.php` runs it every time:

```sql
SELECT has_table_privilege('acco_owner','account.auth_throttle','INSERT') AS owner_insert,
       has_table_privilege('acco_service','account.auth_throttle','SELECT') AS service_read;
```

**Rolling it back** — `db/migrations/2026-10-26-auth-hardening.rollback.sql`, and the order is not negotiable: **revert the deployment first, then run the rollback.** The hardened code reads `otp_codes.code_hash` and writes nothing to `code`; the previous code does the opposite. Either version pointed at a database in the other shape fails on every verification. And re-run the duplicate-mailbox probe (`.scratch/acco-email-dupes.cjs`) immediately before it: restoring case-sensitive `UNIQUE (email)` fails inside the transaction if two rows differing only by case arrived meanwhile, which is the answer you want — the rollback is left to fail loudly rather than silently mail a password link to the wrong person.

```powershell
node tools/db-apply.js --allow-remote --file db/migrations/2026-10-26-auth-hardening.rollback.sql
```

Both directions were rehearsed on the throwaway local database `accofinder_authtest`, never on `accofinder`: built from the *previous* revision of `db/schema.sql` (so it starts in the shape a live server is in), seeded with two members, a live session, a spent code and a used reset link, then migrated forward, rolled back, migrated again and replayed a fourth time. Every step came back clean, the row counts were identical before and after each one, the one honest verification date carried into `email_verified_at` and the unverified member stayed `NULL`. The rollback's own bug — dropping `password_resets_user_idx`, a `db/schema.sql` index the migration never created — was found by an earlier rehearsal of the same kind. The script that runs it is `.scratch/acco-rollback-rehearsal.php` (outside the repository, alongside the probes it names). The full flow, the endpoints and the environment keys are documented in `docs/auth-account-recovery.md`.

**State as of 2026-10-26:** applied to the **dev** database; **not** applied to Azure, where the code that needs it is likewise not deployed. Nothing in this section has been run against Azure.

---

## 7. Stage 4 — listing photos (Blob) and the two disk stores

### 4.1 The storage account

Portal → **Create a resource** → **Storage account**:
- Name: `accofinderstore` (lowercase, globally unique; the blob host becomes `accofinderstore.blob.core.windows.net`).
- Region: South Africa North. Performance: **Hot**, redundancy **LRS**.
- Data protection: leave "Enable versioning for blobs" and immutable blob storage **off** for photos; they are user uploads, and versioning would quietly multiply storage cost.
- Advanced → **Allow blob public access: enabled** — this is the one checkbox that is easy to get backwards. Listing photos are public on the website; a private container means every `<img>` needs a signed URL, which `services/portal` does not do. If you prefer not to make the account public, the alternative is a CDN in front, which is more money and more configuration than this stage deserves.

Then **Storage explorer → Blob containers → + Container**: name `accophotos`, public access level **Blob (anonymous read access for blobs only)**.

### 4.2 The SAS, built the revocable way

`services/portal` is deliberately a plain REST client: it does not sign requests with an account key, so a container SAS is the whole authorisation. Build it against a **stored access policy** so you can revoke it later without rotating anything else:

```bash
az storage container policy create \
  --name accofinder-rw \
  --account-name accofinderstore \
  --container-name accophotos \
  --start "$(date -u -d '-1 hour' +%Y-%m-%dT%H:%MZ)" \
  --expiry "$(date -u -d '+2 years' +%Y-%m-%dT%H:%MZ)" \
  --permissions rcwd \
  --auth-mode key

az storage container generate-sas \
  --account-name accofinderstore \
  --name accophotos \
  --permissions rcwd \
  --policy-name accofinder-rw \
  --https-only \
  --auth-mode key \
  --output tsv
```

Four differences from the command this file used to show, all of them measured on `az` 2.91: there is no `az storage container sas create` ("'sas' is misspelled or not recognized"), the container is `--name` rather than `--container-name`, the policy is `--policy-name`, and `--services`/`--resource-types` do not exist on it at all — those belong to *blob* service SAS, and a container SAS is always `sr=c`. `--start`/`--expiry` are deliberately left out too: the stored policy carries the window, and the CLI warns when you specify both ("Please do not specify --expiry and --permissions if they are already specified in your policy"). `--https-only` pins `spr=https`, which costs nothing because `CF_MEDIA_PUBLIC_BASE` is https anyway.

The output string (starting `sv=`) is the secret: it is a credential, and anyone holding it can write to that container. `sp=rcwd` (read/create/write/delete) and `sr=c` are exactly what the service reads from `CF_AZURE_BLOB_SAS`; do not add `list` or `l` unless you decide the app should browse the container.

**Write it into the secrets file quoted.** Every other line in that file is a bare `KEY=value`, and a SAS is the one value that breaks the pattern: it is a query string, so it is full of `&`, and bash reads an unquoted `CF_AZURE_BLOB_SAS=sv=…&sp=rcwd&…` as "assign the first segment, then *background* it, then run `sp=rcwd`". The assignment happens in a subshell, the parent never sees the variable, and the apply script fails with `CF_AZURE_BLOB_SAS: unbound variable` — a message that describes nothing about the real cause. One pair of single quotes around the value fixes it (base64 has no apostrophe), and `tools/deploy/create-photo-container.sh` now writes them.

### 4.3 What `services/portal` needs

Three app settings, and one of them is the whole decision:

| Key | Value | Note |
|---|---|---|
| `CF_MEDIA_BACKEND` | `blob` | `disk` is the dev default and is wrong here |
| `CF_AZURE_BLOB_ENDPOINT` | `https://accofinderstore.blob.core.windows.net` | https, no trailing slash |
| `CF_AZURE_CONTAINER` | `accophotos` | |
| `CF_AZURE_BLOB_SAS` | the `sv=…` string | type it into the portal |
| `CF_MEDIA_PUBLIC_BASE` | `https://accofinderstore.blob.core.windows.net/accophotos` | what lands in every `img src` |

Decide this **before** real photos exist. A row that was stored under `disk` has a path that resolves against the portal's own `/media/photos`; switching backends afterwards does not move those bytes, and the old listings lose their pictures. If you have already uploaded dev photos worth keeping, say so and I will write the mover before Stage 6.

### 4.4 The two services that must stay on disk

`services/provider` (job evidence photos) is disk-only by design — asking it for blob is a boot error, not a fallback. `services/portal` also has a small disk store for staging. On App Service a zip deploy **replaces everything under `/home/site/wwwroot`**, so anything uploaded into the service directory is deleted by the next release. The platform keeps `/home/data` persistent, and the code now honours it:

| App | Setting | Value |
|---|---|---|
| `acco-provider` | `CF_STORAGE_DIR` | `/home/data/provider-media` |
| `acco-provider` | `CF_STAGING_DIR` | `/home/data/provider-tmp` |
| `acco-portal` | `CF_STORAGE_DIR` | `/home/data/portal-storage` |
| `acco-portal` | `CF_STAGING_DIR` | `/home/data/portal-tmp` |

Paths are absolute because the config resolves relative ones against the service directory, which is exactly the directory the next deploy replaces.

**Done when:** you can paste the SAS into a text file, confirm it contains `sp=rcwd` and `sr=c`, and the container shows up in the portal with public read for blobs.

---

## 8. Stage 5 — the domain, DNS, and the certificates

### 5.0 You do not have a domain yet, so read this first

As of 2026-10-14 there is no domain. That is not a small omission on this platform: **the one-cookie-domain rule in §1 cannot be satisfied on Azure's free host names**, because `azurewebsites.net` is on the Public Suffix List — I checked it today at the list's own URL, and it is there at line 14737, next to the other host names the big platforms share. Browsers will not accept a cookie scoped to `.azurewebsites.net`, and neither will the nine services' validation calls. So:

| Can be done before you buy a domain | Cannot |
|---|---|
| Stages 1, 2, 3, 4 and 6.7 — the plan, the database, the storage account, the registry | Anything in this stage: DNS records, custom host names, managed certificates |
| Stage 6 — create and configure all nine apps; they answer on `acco-<name>.azurewebsites.net` | Sign-in that carries between two apps. Each app works alone: you can register on `acco-account.azurewebsites.net` and see its own pages, and the portal on its own host will not know who you are |
| Stage 7 — the pipelines, which do not care about host names | Stage 6.2's `CF_COOKIE_DOMAIN`, which has no correct value until a domain exists — leave it **unset**, do not set it to `.azurewebsites.net` |
| Smoke tests 1–3 and 6–8 of Stage 8 on the `azurewebsites.net` hosts | Smoke tests 4, 5 and 9 (the cookie, the photo across a redeploy of a session-holding page, the staff desk as a non-staff member) — they all need one cookie domain |
| The phone app on your Wi-Fi, exactly as before | Stage 9's platform mode. `apps/mobile/src/api/origins.js` turns `accofinder.co.za` into `account.accofinder.co.za`; there is no host value that produces `acco-account.azurewebsites.net`. A domain is the only way the deployed phone path works at all |

**My recommendation: buy it now, and buy it at a registrar rather than through Azure.** A `.co.za` runs about R80–R130 a year depending on the registrar ([one 2026 price roundup](https://www.growthpulsemedia.co.za/domain-registration-costs-south-africa/), [Afrihost's own list](https://www.afrihost.com/domains?src=nav)), which is less than this platform costs in an afternoon, and the price is the same whether you buy it today or in month three — except that buying it today lets you finish Stages 5 and 9 instead of stopping at Stage 4. Azure's domain service is a reseller of `.com`-class names and is not the cheapest or simplest route to a `.co.za`, so this is a registrar purchase and then a nameserver change (§5.1).

Two things to decide while you are at the registrar's search box, because they are hard to undo later:

1. **The domain itself becomes the cookie scope**, so pick the name you want on every member's cookie jar. `accofinder.co.za` is what the whole document assumes; whatever you choose, do not choose one you already use for something else, because `CF_COOKIE_DOMAIN=.thatdomain` reaches every subdomain of it — including ones that have nothing to do with AccoFinder.
2. **Nine host names on it are not negotiable** (`www`, `account`, `portal`, `staff`, `provider`, `notify`, `pay`, `chat`, plus the apex in §5.2), and the phone app assumes those exact words. Names you do *not* need to reserve: `maps` (deliberately public-host-name-free) and `mobile` (there is no mobile server).

Everything below this line is the stage you will run once the domain exists, and it changes not one step if you buy it next week.

---

Everything in the rest of this stage uses `accofinder.co.za` as the **placeholder**. Substitute your domain throughout, including in Stage 6's tables.

### 5.1 Decide who serves DNS

Two ways, both fine — pick one and do not mix them:

- **Your registrar's DNS** (Namecheap, Afrihost, Domainz, Cloudflare…). Cheaper (no zone fee), fewer clicks, and you will manage records in a panel you already know.
- **Azure DNS zone.** Costs $0.50/month, and every record is a command I can help you run and you can see in the portal. Recommended if you would rather the whole platform be in one place.

For Azure DNS: **Create a resource → DNS zone** (resource group from Stage 1), then in the zone's **Overview** you will see four `ns-*.azure-dns.net` names. At the registrar, replace the existing nameservers with those four (the record type is NS at the apex, sometimes labelled "custom nameservers" in the panel). Propagation is minutes to a few hours; while it is settling, `nslookup -type=ns accofinder.co.za` will still show the old ones.

### 5.2 The records

With Azure DNS (a `A` at the apex is required — an apex cannot be a CNAME, which surprises most people):

| Type | Name | Value |
|---|---|---|
| `A` | `@` | the plan's inbound IP (Stage 5.3) |
| `CNAME` | `www` | `acco-web.azurewebsites.net` |
| `CNAME` | `account` | `acco-account.azurewebsites.net` |
| `CNAME` | `portal` | `acco-portal.azurewebsites.net` |
| `CNAME` | `staff` | `acco-staff.azurewebsites.net` |
| `CNAME` | `provider` | `acco-provider.azurewebsites.net` |
| `CNAME` | `notify` | `acco-notify.azurewebsites.net` |
| `CNAME` | `pay` | `acco-pay.azurewebsites.net` |
| `CNAME` | `chat` | `acco-chat.azurewebsites.net` |

`maps` is not in the list on purpose: it has no public host name. It is reached by its `acco-maps.azurewebsites.net` address and guarded by `X-Internal-Token`. If you later want `maps.<domain>`, remember that making it browsable does not make it safe — the token is the only thing between it and a stranger paying for Mapbox calls on your account.

Do **not** create a `mobile` record. There is no mobile server; the phone app dials the web and account hosts.

### 5.3 Get the inbound IP, and prove you own the domain

An app must exist before Azure will verify a domain against it, and the app must be running before it has an inbound IP to put in the `A` record. So this stage is done in two visits:

1. **Now:** 5.1 (who serves DNS) and the *record plan* in 5.2 — write the values down, add the `dnsVerification.txt` record, but leave the `A` record for step 2.
2. **After Stage 6 has created the nine apps:** 5.3 (read the two IPs, add the `A` record), then the custom-domain and certificate work at the end of 5.3.

```bash
# Inbound IP(s): the addresses the apex A record points at. Every app on the plan answers them.
# `az webapp list-inbound-ips` does not exist in CLI 2.91 — the value is an ARM property, so read it
# with az rest:
az rest --method get \
  --url "/subscriptions/<subscription-id>/resourceGroups/AccoFinder/providers/Microsoft.Web/sites/acco-web?api-version=2023-12-01" \
  --query "properties.possibleInboundIpAddresses"

# Outbound IP(s): the addresses the Postgres firewall rule has to allow. Completely different numbers.
az webapp show --name acco-web --resource-group AccoFinder --query "outboundIpAddresses" -o tsv
```

Measured on this plan: `acco-web`'s **inbound** addresses are `102.133.250.161,20.87.81.4`, and its **outbound** list is a **pool of thirteen** addresses (`20.87.229.239, 20.87.227.163, 20.87.202.151, 20.87.230.45, 20.87.230.83, 20.87.230.97, 102.37.122.191, 102.37.122.97, 102.37.121.43, 102.37.122.99, 102.37.122.253, 102.37.121.29, 102.133.250.161`). The draft said "usually one"; that is wrong for a Linux App Service plan — the outbound address is chosen per connection from that pool, so a rule for only the first one lets some requests through and refuses others, which is the most confusing failure this platform can produce. Stage 6.5 has the rule set that covers all thirteen.

Note `20.87.81.4` is not in the outbound list, and `102.133.250.161` is in both: inbound and outbound are genuinely different questions, and one address can appear in either. Do not derive one list from the other.

The same two numbers are in the portal without the CLI, and that is usually the faster route: the app blade's **Settings → Properties** shows **Outbound IP addresses** (what Stage 4's firewall rule needs) and the App Service plan's **Overview** shows **Inbound IP** (what the apex `A` record needs). Two different numbers, both needed; do not substitute one for the other.

Then, per app: **Custom domains → + Add custom domain**. Azure asks for two things — a `TXT` record named `dnsVerification.txt` (add it, then Refresh) and for `www` a verified **CNAME** ownership record, which the blade will show you the exact value of. On the apex it will offer an `A` record mapping instead. Once the domain is listed, use **Create certificate** (App Service managed certificate, free) rather than uploading anything; it validates the record and renews itself. Bind it afterwards via **+ Bindings → TLS/SSL bindings → SN I SSL** with **HTTPS Only** on.

Two App Service defaults to change while you are in each app's **Custom domains** screen:
- **TLS/SSL settings → Minimum TLS version: 1.2.**
- **General settings → HTTPS Only: On.** Our services build canonical URLs from `CF_PUBLIC_URL`, so an http visit that never upgrades is what produces a session cookie that a Secure browser refuses to send back.

**Done when:** from a browser, `https://accofinder.co.za` shows a real certificate and `https://account.accofinder.co.za` answers something (a JSON health payload or a 503 while the app is empty — both are "DNS and TLS work"). `http://` redirects rather than serving.

---

## 9. Stage 6 — the nine apps

Order matters a little: create all nine, configure all nine, then deploy in the order below, so the services that call the account service are not the first thing you smoke-test.

### 6.1 Create them

This ran as `tools/deploy/create-apps.sh`, and it is idempotent — re-running it reports each existing app and skips it, so an interrupted pass can be finished by simply running it again. The command shapes it discovered are not what the CLI's older docs suggest, so they are written out here rather than buried in the script:

```bash
# The eight zip apps. Node 24 LTS is what the stack accepts here; `acco-chat` is the exception.
az webapp create -g AccoFinder -n acco-web -p acco-basic -r 'NODE|24-lts' \
  --https-only --min-tls-version 1.2
az webapp config set -g AccoFinder -n acco-web \
  --generic-configurations '{"healthCheckPath":"/api/health"}' \
  --ftps-state FtpsOnly --always-on true --output none
az webapp config appsettings set -g AccoFinder -n acco-web \
  --settings SCM_DO_BUILD_DURING_DEPLOYMENT=true
```

Four corrections to the way this stage was drafted, each one a command that failed before it worked:

- `az webapp exists` does not exist in 2.91. Existence is `az webapp show -g … -n … --query state -o tsv`, and a non-empty answer means the app is there.
- `--ftps-state` is **not** a `create` flag. It belongs to `az webapp config set`, along with `--always-on` and `--generic-configurations`. Setting the health check through `create` is not possible at all.
- The runtime string is `-r 'NODE|24-lts'`. `Node 20` was the plan's assumption; the stack the portal and CLI actually offer for a Linux Node app in this region includes 24-lts, and that is what all six Node apps got. `acco-chat` is `PYTHON|3.12` and needs the startup command (`python -m uvicorn app.main:app --host 0.0.0.0 --port $PORT`) because Oryx does not infer uvicorn.
- `az webapp appsettings set` is not a command; it is `az webapp config appsettings set`.

**`acco-account` is deliberately not in that loop.** It is a container app, and an app's publish type is one of the things you cannot tidy up afterwards — so Stage 6.7 (the registry) was done first, then the ninth app was created:

```bash
az webapp create -g AccoFinder -n acco-account -p acco-basic \
  --container-image-name 'accoacr.azurecr.io/acco-account:latest' \
  --container-registry-url "https://accoacr.azurecr.io" \
  --container-registry-user "$AZURE_ACR_USERNAME" \
  --container-registry-password "$AZURE_ACR_PASSWORD" \
  --https-only --min-tls-version 1.2
```

**`create` mangles the image name on a private registry: it writes the host twice**, producing `linuxFxVersion: DOCKER|accoacr.azurecr.io/accoacr.azurecr.io/acco-account:latest` — an image that does not exist and a pull that fails forever. The script therefore re-asserts the container config on **every** run, not only on create, and reads it back:

```bash
az webapp config container set -g AccoFinder -n acco-account \
  --container-image-name 'accoacr.azurecr.io/acco-account:latest' \
  --container-registry-url "https://accoacr.azurecr.io" \
  --container-registry-user "$AZURE_ACR_USERNAME" \
  --container-registry-password "$AZURE_ACR_PASSWORD" --output none
az webapp config show -g AccoFinder -n acco-account --query linuxFxVersion -o tsv   # must have ONE host
```

`linuxFxVersion` is on `az webapp config show`, not on `az webapp show` — the plain `show` returns the app's own `state`, which is what `app_exists` uses.

The registry credentials come from the secrets file, never typed: `$AZURE_ACR_USERNAME` / `$AZURE_ACR_PASSWORD`, which the script appends from `az acr credential show` if they are not there yet. The last setting on this app is deliberately different from the other eight: **FTPS is `Disabled`, not `FtpsOnly`**, because an image is not a docroot to drop files into.

It will refuse to start until CI has pushed that tag, which happens in Stage 7. A container app that says "pull image failed" before its first pipeline run is the expected state, not a mistake to fix.

Result of this stage, read back rather than assumed: nine apps in `AccoFinder`, all on plan `acco-basic`, state **Running**, HTTPS-only and minimum TLS 1.2 on each, health check path `/api/health` on each (with `webSocketsEnabled: true` on `acco-chat`), Always On true on `acco-web`, `acco-account`, `acco-portal`, `acco-provider` and false on the other five.

In the portal instead, it is **Create a resource → App Service**, nine times, one per row in §1's table: **Publish: Code** for the eight, **Publish: Docker Container → Single Container** for `acco-account`, **OS: Linux**, the runtime from the table below, region South Africa North, plan `acco-basic`, and the name exactly as CI expects it.

| App | Runtime stack | Startup command (Settings → Configuration → General settings) |
|---|---|---|
| `acco-web`, `acco-portal`, `acco-staff`, `acco-provider`, `acco-notify`, `acco-pay` | **Node 24 LTS** (`NODE\|24-lts`) | empty — the platform runs `npm start`, which is `node src/server.js`, and the service reads the port from `PORT` |
| `acco-account` | **Docker Container**, private registry: `accoacr.azurecr.io/acco-account` | empty — the image's own command is Apache in the foreground. If the container starts and answers nothing, typing `apache2-foreground` here is the fix, not a new Dockerfile line |
| `acco-chat` | **Python 3.12** | `python -m uvicorn app.main:app --host 0.0.0.0 --port $PORT` |
| `acco-maps` | **Node 24 LTS** (`NODE\|24-lts`) | empty |

Three settings that are not app-specific, with the one that is different on the container app:

| Key | Value | Why |
|---|---|---|
| `CF_ENV` | `production` | every Node service; for `acco-account` the equivalent key is `CF_APP_ENV` |
| `SCM_DO_BUILD_DURING_DEPLOYMENT` | `true` on the **eight zip apps**, **not set** on `acco-account` | the zip deliberately has no `node_modules`, so Oryx installs production dependencies at deploy. Inside an image that is already built it is at best wasted minutes and at worst an npm install into a filesystem the app does not read |
| `WEBSITES_ENABLE_APP_SERVICE_STORAGE` | leave it unset | a non-container Linux app gets the persistent `/home` mount by default, and that is where Stage 4.4's uploads live; `false` is the Docker opt-out and setting it would take `/home/data` away. The container app does not need `/home/data` — its uploads are the design system baked into the image, and its state is the database |

Then, per app, two more things in **Settings → General settings**:

- **Health check path = `/api/health`** on all nine. It is what turns "the process is up but the database is not" into something the platform can see; every service answers it, including the PHP one (`services/account/src/Core/App.php` routes it beside `/healthz` and `/api/ready`).
- **Always on** — on **`acco-web`, `acco-account`, `acco-portal`, `acco-provider`** only, and off on the other five. This is §2.3's B1 decision being paid for: Always On reserves each warm container's RAM on an instance that has 1.75 GiB for all nine. The five you switch off take several seconds on their first request after a quiet spell; if that ever becomes a visible problem — a page that times out once, then loads instantly — the fix is one toggle on that one app. Do not set a restart rule you have not watched first: auto-heal on a misconfigured app is a restart loop you pay for in patience, and on B1 it is a restart loop that starves its neighbours.

`PORT`: never set it on the eight zip apps. It is the one thing the platform owns, and pinning it is how a service ends up listening somewhere nothing routes to. `acco-account` does not read it at all — a container's port is fixed by the platform's contract at 8080 and the image listens there (§1's rule 2).

### 6.2 App settings, service by service

Only the keys that *differ from the dev file* are listed. Everything else a service needs is in its `services/<name>/.env.sample`, which is the inventory of what the code reads — but do not copy `.env` files to Azure. `.env` is excluded from every artefact on purpose (Stage 12), and a stray `.env` in a deployed docroot means a credential inside a downloadable zip — or, for the container, inside a published image layer, which is the same mistake with a longer shelf life.

Values are for `accofinder.co.za`; substitute your domain. The database host is the FQDN from Stage 3.2 and the port is **5432**.

**All nine, unchanged keys:** `CF_DB_HOST`, `CF_DB_PORT=5432`, `CF_DB_NAME=accofinder`, `CF_INTERNAL_SECRET`, `CF_COOKIE_DOMAIN=.accofinder.co.za`. `CF_DB_USER`/`CF_DB_PASSWORD` differ per service: `acco_owner` for `acco-account`, `acco_service` for the rest. **Do not set `CF_DB_SSL`** — unset means "decide from the host", and a non-loopback host is reached over TLS with the certificate verified, which is what Azure requires. Setting it to `disable` because "it worked locally" is the single most likely way to break every service at once.

**And until a domain exists (§5.0): leave `CF_COOKIE_DOMAIN` unset on all nine, and set `CF_COOKIE_SECURE=true` only once HTTPS Only is on.** Without a shared registrable domain there is no correct value for the first of those — `.azurewebsites.net` is a public suffix, so browsers refuse it — and the apps will each hold their own cookie on their own host, which is exactly the "sign-in does not carry" state §5.0's table describes.

#### `acco-web` (public marketplace, the apex host)

| Key | Value |
|---|---|
| `CF_PUBLIC_URL` | `https://accofinder.co.za` |
| `CF_ACCOUNT` | `https://account.accofinder.co.za` |
| `CF_ACCOUNT_INTERNAL` | `https://account.accofinder.co.za` |
| `CF_PORTAL` | `https://portal.accofinder.co.za` |
| `CF_STAFF` | `https://staff.accofinder.co.za` |
| `CF_PROVIDER` / `CF_PROVIDER_INTERNAL` | `https://provider.accofinder.co.za` (both) |
| `CF_NOTIFY` / `CF_NOTIFY_PUBLIC` | `https://notify.accofinder.co.za` (both) |
| `CF_CHAT` / `CF_CHAT_PUBLIC` | `https://chat.accofinder.co.za` (both) |
| `CF_MAPS_INTERNAL` | `https://acco-maps.azurewebsites.net` |
| `CF_PORTAL_INTERNAL` / `CF_PORTAL_TIMEOUT_MS` | the portal host / `1500` — or leave both unset: this key falls back to `CF_PORTAL`, and 1500 ms is the code default. Hybrid pricing is the first thing this service calls portal for (`docs/hybrid-pricing-phase-1.md`) |
| `CF_HYBRID_PRICING` / `CF_HYBRID_LANDLORD_IDS` | unset = the feature is off. They decide which cards show "Make an offer", and they must match `acco-portal`'s values exactly — a button on a unit the machine refuses is a seeker told their own number is broken |
| `CF_DB_POOL_MAX` | `4` (see Stage 3.3) |
| `CF_MEDIA_BASE` | `https://accofinderstore.blob.core.windows.net/accophotos` |
| `CF_FIXTURES` | unset — never `1` in production; it renders fake listings when the table is empty |

The `_INTERNAL` keys are server-side origins used for `GET /api/session/validate`; on this PC they are loopback (`http://127.0.0.1:8000`), on Azure they are the service's own https host, because nothing else can reach it. Leaving them at `127.0.0.1` is not a fallback, it is a service that cannot sign anybody in.

#### `acco-account` (PHP identity — the most different one)

| Key | Value |
|---|---|
| `CF_APP_ENV` | `production` |
| `CF_DB_USER` / `CF_DB_PASS` | `acco_owner` / its password — note `CF_DB_PASS`, not `CF_DB_PASSWORD`; this service is PHP and has its own config reader |
| `CF_DB_SSLMODE` | `verify-full` (libpq vocabulary; `require` if the certificate chain ever gives you trouble) |
| `CF_COOKIE_DOMAIN` | `.accofinder.co.za` |
| `CF_COOKIE_SAMESITE` | `Lax` |
| `CF_COOKIE_SECURE` | `true` — it would default to true anyway outside dev; set it so nobody later "fixes" it |
| `CF_SESSION_COOKIE` | `cf_session` |
| `CF_SESSION_TTL_DAYS` | `14` |
| `CF_PUBLIC_URL` | `https://account.accofinder.co.za` |
| `CF_PLATFORM_URL` | `https://accofinder.co.za` |
| `CF_MAIL_TRANSPORT` | `brevo` + `CF_BREVO_API_KEY`, `CF_BREVO_FROM_EMAIL` (a verified sender address), `CF_BREVO_FROM_NAME=AccoFinder` |
| `CF_SMS_TRANSPORT` | `console` for launch, `twilio` + `CF_TWILIO_*` when a number is bought |
| `CF_MFA_DEFAULT_CHANNEL` | `email` |
| `CF_MFA_REQUIRED_ROLES` | `landlord` |
| `CF_MFA_EMAIL_ENABLED` / `CF_MFA_SMS_ENABLED` | `true` / `false` until Twilio is real |
| `CF_SOCIAL_LOGIN_PROVIDERS` | empty — Google/Microsoft/Apple stay off, as you decided |
| `CF_REQUIRE_VERIFIED_LOGIN` | `true` |
| `CF_AUTO_VERIFY_ON_REGISTER` | `false` |
| `CF_DEV_REVEAL_OTP` | **`false`, and check it is false** — on a deployed server it puts verification codes in an HTTP response |
| `CF_IDENTITY_KEY` | a separate 32+ character secret, not `CF_INTERNAL_SECRET`; it encrypts stored identity detail |

**Nothing else about PHP belongs in this app's settings any more.** The old plan had a `PHP_INI_SCAN_DIR` pointing at a hand-written ini in `/home/site/ini`, an upload of `pdo_pgsql.so`, and a Startup Command copying an nginx site file over the image's default — three workarounds for a runtime this repository does not control. They are gone: the extension, `memory_limit`, OPcache, the Apache process cap and the docroot are all in the image (`services/account/Dockerfile`, `deploy/acco.ini`, `deploy/apache-acco.conf`), and the only PHP-shaped thing left to set in the portal is the `CF_DB_SSLMODE` row above, which the application code reads.

`services/account` does not accept photos, so it has no storage settings. Its pages load `/static/accofinder.css`, which the image copies in from `shared/ui` at build time — the same problem the zip solved with a staging copy, for the same reason: a deployed site has nothing above its own root.

#### `acco-portal` (landlord portal — the one that owns the photos)

Everything from its `.env.sample` plus: `CF_SELF_URL=https://portal.accofinder.co.za`, `CF_ACCOUNT_API=https://account.accofinder.co.za`, `CF_ACCOUNT_WEB_URL=https://account.accofinder.co.za`, `CF_CHAT_URL`/`CF_CHAT_WEB_URL`/`CF_CHAT_PUBLIC=https://chat.accofinder.co.za`, `CF_MAPS_INTERNAL_URL=https://acco-maps.azurewebsites.net` (this service's own name for the map key — `services/web` calls it `CF_MAPS_INTERNAL`; same target, two spellings, and setting the wrong one leaves the property form's address search dead), plus the Stage 4.3 blob block and the Stage 4.4 `CF_STORAGE_DIR`/`CF_STAGING_DIR`.

Two more since hybrid pricing Phase 1 (`docs/hybrid-pricing-phase-1.md`):

- `CF_PAY_INTERNAL` — the money peer portal asks for a holding-fee charge when a price is agreed. `notify` already uses this key name for the same host; note that portal does **not** fall back to another key, its code default is `http://127.0.0.1:3500`, so leaving it unset on Azure means a seeker's accepted offer locks the price and then quietly charges nobody. `CF_PAY_TIMEOUT_MS` is optional (5000, deliberately above ARCHITECTURE §9.1.2's 2 s budget: the call may time out but never repeat, so it must not give up early either).
- `CF_HYBRID_PRICING` and `CF_HYBRID_LANDLORD_IDS` — the same two names `acco-web` carries, and the flag has to be spelled **`true`**: portal parses a boolean as the literal string `true`, while web also accepts `1`/`yes`/`on`. `1` is therefore an offer machine that is off while the buttons are on. Empty allowlist with the flag on is nobody, which is the point.

#### `acco-staff`

`CF_ACCOUNT=https://account.accofinder.co.za`, `CF_PORTAL=https://portal.accofinder.co.za`, `CF_WEB=https://accofinder.co.za`, `CF_MEDIA_BASE=` the blob URL, `CF_DB_POOL_MAX=4`. The staff desk is HTML links to neighbours, no server-to-server calls, so it is the simplest one.

Consider a further guard here: `staff.<domain>` is a review desk for your own staff. App Service cannot restrict by IP per app on Basic without a Premium feature, so the practical controls are the account service's role check and the fact that no staff accounts exist until you make them. Tell me if you want a "only these email addresses may sign in as staff" rule in the account service; that is a code change, not a portal setting.

#### `acco-provider`

`CF_ACCOUNT` + `CF_ACCOUNT_INTERNAL` = `https://account.accofinder.co.za`, `CF_MARKET=https://portal.accofinder.co.za`, `CF_WEB_INTERNAL=https://accofinder.co.za`, `CF_CHAT`/`CF_CHAT_PUBLIC` = chat, `CF_WEB=https://accofinder.co.za`, `CF_PORTAL=https://portal.accofinder.co.za`, `CF_DB_POOL_MAX=4`, plus Stage 4.4's two storage paths.

Leave `CF_MEDIA_BACKEND` unset here. Setting it to `blob` on this service is a boot error by design (its evidence photos are on disk and the retention rules depend on that).

#### `acco-notify`

`CF_ACCOUNT` + `CF_ACCOUNT_INTERNAL` = account, `CF_PAY_INTERNAL=https://pay.accofinder.co.za`, `CF_PAY_SUBSCRIPTION_PATH=/internal/subscriptions/active`, `CF_REQUIRE_SUBSCRIPTION=0` for launch, `CF_SELF_URL=https://notify.accofinder.co.za`, `CF_WEB`/`CF_PORTAL`/`CF_PROVIDER`/`CF_STAFF`/`CF_CHAT_PUBLIC` as the https hosts, `CF_DB_POOL_MAX=4`.

Two keys unique to this service:
- `CF_LOG_FILE` — set it to **`none`**. The console transports append to a log file; on App Service the app directory is not a place you want a growing file, and the platform collects stdout anyway.
- `CF_MAIL_TRANSPORT` / `CF_SMS_TRANSPORT` — these are the **notification** credentials, deliberately separate from the account service's auth-flow keys, so a stray `CF_TWILIO_ACCOUNT_SID` here is not a typo but a second product's keys. For launch: `smtp` with `CF_SMTP_HOST=smtp-relay.brevo.com`, `CF_SMTP_PORT=587`, `CF_SMTP_SECURE=0`, `CF_SMTP_USER`/`CF_SMTP_PASSWORD` = the Brevo SMTP login, `CF_SMTP_FROM=notifications@accofinder.co.za`.

#### `acco-pay`

`CF_ACCOUNT` + `CF_ACCOUNT_INTERNAL` = account, `CF_NOTIFY=https://notify.accofinder.co.za`, `CF_WEB`/`CF_PORTAL`/`CF_PROVIDER`/`CF_STAFF` = the https hosts, `CF_PUBLIC_URL=https://pay.accofinder.co.za`, `CF_PAYSTACK_BASE=https://pay.accofinder.co.za`, `CF_CURRENCY=ZAR`, `CF_GATEWAY=paystack` once the keys are in (`auto` silently picks the stub when the secret key is missing, and a stub gateway on a production payment host is the kind of success that looks fine and does nothing), `CF_PAYSTACK_SECRET_KEY`/`CF_PAYSTACK_PUBLIC_KEY`/`CF_PAYSTACK_WEBHOOK_SECRET` from the Paystack dashboard, `CF_DB_POOL_MAX=3`.

Paystack itself needs configuring: a live webhook URL `https://pay.accofinder.co.za/api/webhooks/paystack` — that route is in `services/payments/src/core/Router.js:83` and it is deliberately outside the internal-token guard, because its authenticity comes from the HMAC signature instead. Put the dashboard's "Webhook secret" value in `CF_PAYSTACK_WEBHOOK_SECRET`.

#### `acco-chat`

`CF_ACCOUNT_URL=https://account.accofinder.co.za`, `CF_ACCOUNT_INTERNAL=https://account.accofinder.co.za`, `CF_COOKIE_DOMAIN=.accofinder.co.za`, `CF_SESSION_COOKIE=cf_session`, `CF_REQUIRE_VERIFIED=1`, `CF_REQUIRE_CSRF_HEADER=1` (the dev sample ships `0`; a deployed chat that accepts a state-changing POST without `X-Requested-With` is a CSRF hole), `CF_DB_POOL_MAX=4`, and

```
CF_ALLOWED_ORIGIN_REGEX=https://([a-z0-9-]+\.)*accofinder\.co\.za
```

That regex is what lets a browser on `portal.accofinder.co.za` open a socket to `chat.accofinder.co.za`. Left at its dev value (`.localhost`), every WebSocket from the deployed site is refused by CORS and the symptom is "chat never connects" with no error in the page.

#### `acco-maps`

```
CF_HOST=0.0.0.0
CF_ENV=production
CF_INTERNAL_SECRET=<same as everywhere>
CF_MAPBOX_ACCESS_TOKEN=<the pk. token>
CF_GOOGLE_MAPS_API_KEY=<optional>
CF_MAPS_PROVIDER=auto
CF_MAPS_COUNTRY=za
CF_GEOCODE_USER_AGENT=accofinder-maps/1.0 (https://accofinder.co.za)
```

`CF_HOST=0.0.0.0` is not optional here: `services/maps` defaults to binding `127.0.0.1`, which on a container means the platform cannot route to it and every map in the product goes grey. Nominatim's usage policy asks for a reachable contact in the User-Agent, hence the URL.

Because this app has no custom domain, its `https://acco-maps.azurewebsites.net` address is reachable by anyone who guesses it. The token is the only gate, so `CF_INTERNAL_SECRET` must be the long random value from §3.2 and not the dev fallback that ships in the source — that literal sits in sixteen tracked files (three `.env.sample`s, every service's config default, `services/chat/README.md`, and this document), so it is public by construction and every service refuses it when `CF_ENV=production`. Treating it as a secret is the point of the setting, not a detail.

### 6.3 `acco-account` as a container: what it settles, and how to look inside it

This is the section that used to end in a fork — "check whether Azure's PHP runtime has `pdo_pgsql`, and if not, containerise". You chose the container, so the check became a build step and the fork is gone. Four files, all in the repository, none of them run on this PC:

| File | What it decides |
|---|---|
| `services/account/Dockerfile` | PHP 8.4 + Apache, `pdo_pgsql` compiled at build time, `opcache` enabled, the service copied to `/var/www/html`, `shared/ui` copied to `/var/www/html/public/static`, `.env` kept out by `.dockerignore` |
| `services/account/deploy/apache-acco.conf` | Apache listens on **8080** (the port App Service routes to inside a container), the docroot is `public/`, `AllowOverride All` so the service's two `.htaccess` files are honoured, `src/` and `templates/` denied, logs to the container's stdout/stderr, and **10 concurrent PHP processes** because the instance has 1.75 GiB for all nine apps |
| `services/account/deploy/acco.ini` | `memory_limit = 128M`, errors to stderr, `display_errors` off, OPcache sized, UTC |
| `.dockerignore` (repository root) | The credentials rule: `**/.env` and `**/.env.*` never enter an image layer, anywhere in the context |

Why PHP 8.4 rather than the 8.3 the portal's runtime picker offers: as of today 8.3 is in critical-security-fixes-only, and this PC already runs 8.4.25 — the 55 PHP files in the service (47 `.php`, 8 `.phtml`) parse cleanly under it, which I did verify here. What that proof does not cover is runtime behaviour (§3.3's note about `openssl` is the sharpest example), which is precisely what the pipeline now asserts before anything deploys:

- the build itself, on every pull request, not just on `main`;
- `pdo_pgsql`, `openssl` and `opcache` loaded, by asking the finished image;
- the layout, by running `test -f` inside it: the front controller at `public/index.php`, the design system at `public/static/accofinder.css`, no `.env`, and `Listen 8080` in the site file.

**What the pipeline actually proved, and the two bugs it found first.** Those assertions ran for real on GitHub's Linux runners on 2026-10-14, and the first two runs failed — which was the point of writing them.

The first failure was my probe's, not the image's: it asked `extension_loaded("opcache")`, and opcache is a *Zend* extension, so PHP reports the name `Zend OPcache`; a correctly built image was reported as missing an extension. The step now compares against the names `php -m` prints and additionally asserts `opcache.enable`, because `opcache.enable_cli` defaults to `0` and a CLI process asked "are you running right now" answers no even when the web SAPI is fully accelerated.

The second was the image's, and it is the reason this section exists: `apache2ctl configtest` inside the finished image answered

```
apache2: Syntax error on line 225 of /etc/apache2/apache2.conf: Syntax error on line 34 of
/etc/apache2/sites-enabled/acco.conf: </IfModule> without matching <IfModule> section
```

because the opening tag in `deploy/apache-acco.conf` had been typed as `IfModule mpm_prefork_module` — no angle brackets on either end. Apache refused to parse the file, so it refused to start, so the container exited immediately. Nothing on this PC could ever have found that: the file had been read many times and it *looks* right, and there is no Apache here. Two of the pipeline's checks were then rewritten so a failure like this names its own cause — the container is started without `--rm` and its state, exit code, OOM flag and last forty log lines are printed on the way out, and a container that has stopped is treated as its own answer instead of being mistaken for a slow one.

The third run is green, and this is what it measured (commit `9b29c14`, 2026-10-14T10:13Z):

| Check | Measured answer |
|---|---|
| Image build | succeeds; `pdo_pgsql` compiles against `libpq-dev` |
| Extensions, asked of the finished image | `pdo_pgsql, openssl, Zend OPcache (opcache.enable=1): present` |
| Layout inside the image | `docroot, /static, no .env, port 8080: all present` |
| `apache2ctl configtest` | `Syntax OK` |
| MPM the image enables | `mpm_prefork.load` — so the `MaxRequestWorkers 10` block is in force, which is what the 1.75 GiB reasoning in §0 assumed |
| Container after start | `status=running exit_code=0 oom_killed=false`, log shows `Apache/2.4.68 (Debian) configured -- resuming normal operations` |
| `GET /static/accofinder.css` from the runner | **HTTP 200, 52 115 bytes** — the design system travels inside the image and the web SAPI serves it |
| `GET /` from the runner | HTTP 500, and the log says why: `PDOException: SQLSTATE[08006] ... connection to server at "127.0.0.1", port 5433 failed` at `src/Core/Database.php:28` |

That 500 is the most valuable line in the table. It is not a defect: there is no Postgres on a GitHub runner, so the app fell back to the development DSN in `Config.php` and told the truth about it. What it proves is that under **Apache's** PHP module — not the CLI the earlier probe used — `Database.php` reached the `pgsql:` driver and got a driver-level error back. The one genuine unknown that made this whole service a container is closed.

Two small things the run also showed, neither of them a blocker: the container log opens with `AH00558: Could not reliably determine the server's fully qualified domain name` twice, because `ServerName` is set inside the virtual host and Apache wants it globally — harmless, cosmetic, and it will appear in `az webapp log tail` on every start; and when a job's deploy step is *skipped* the Actions UI shows the reusable workflow's job name uninterpolated (`pipeline / ${{ inputs.service }} · deploy`) instead of the service's name, which is a display quirk of skipped jobs, not a broken pipeline.

**Looking inside the running app.** The app blade's **Development tools → SSH → Go** drops you into the container, where:

```bash
php -m | grep -i -E 'pgsql|openssl|opcache'
apache2ctl -S                                  # shows the 8080 vhost and its DocumentRoot
ls /var/www/html/public/static | head          # the design system travelled inside the image
curl -s localhost:8080/api/health              # answers from inside the container, past the platform
```

That last line is the useful one when the portal shows a red app: an answer from `localhost:8080` means the application is fine and the problem is between it and the platform's front end; no answer means read the log stream and look for the container's own startup errors. Note the paths are `/var/www/html/...`, not `/home/site/wwwroot/...` — the zip apps and the container app have different filesystems, and an old command copied from the zip world will not find anything here.

**Rolling back** is a tag, not a rebuild: `az webapp config container set --name acco-account --resource-group <resource-group> --container-normal-image accoacr.azurecr.io/acco-account:<the-older-commit-sha>`. Every deploy pins the tag to the commit that produced it, so the previous version is still in the registry and still exactly what ran.

### 6.4 The first deploy, and the one thing you cannot do by hand

For the eight zip services, "deploy once by hand before you trust CI" was a reasonable idea. For `acco-account` it is not available: **the artefact is an image, and this PC has no Docker** — deliberately, because the pipeline is the thing that builds it and a laptop build would be a second path that can disagree with the first.

So the order for the identity service is: Stage 6.7 (the registry exists) → Stage 6.1 (the app exists, pointed at `acco-account:latest`, and sits red because there is no such tag yet) → Stage 7 (`ACCOUNT_DEPLOY=true`, plus the three `AZURE_*` variables that exist as soon as the federation does) → the first push, which builds, asserts, pushes and deploys in one run.

Two things to watch in that first pipeline run, because they are the only failures that are Azure's rather than the code's:

- **`denied: requested access to the resource is denied`** at the push step — the service principal has no `AcrPush`. Contributor on the resource group is *not* that role; the registry's data plane is separate, and `bash tools/deploy/make-handover.sh` prints whether it is there.
- **`Manifest not found`** or a container that starts and then reports *pull image failed* — CI pushed to a registry the app is not looking at. The deploy step now derives the host from Azure (`az acr show --name accoacr --query loginServer`), so the two sides cannot be typed differently any more; if they still disagree, compare the app's `DOCKER_REGISTRY_SERVER_URL` with that command's output and the drift is somewhere other than GitHub.

`scripts/package-account-deploy.mjs` still exists and still works, and nothing calls it. It is the fallback for a specific bad day: if the registry or the pipeline is the thing that is broken and the identity service has to be up *now*, it builds the zip that Azure's built-in PHP runtime can run — with the caveats §3.3 names, and with `services/account/deploy/nginx-default` plus the Startup Command that Stage 6.1 no longer sets. Treat that as an incident manoeuvre you tell me about, not a second normal path.

### 6.5 The last Postgres firewall rule — done, and it was not one rule

This ran on 2026-10-14 with `tools/deploy/add-outbound-rules.sh`, and the plan in the paragraph above was wrong in a way that would have bitten within an hour of the first deploy: **the outbound address is not one IP, it is a pool.** All nine apps report the identical 13-address list:

```
20.87.229.239  20.87.227.163  20.87.202.151  20.87.230.45  20.87.230.83  20.87.230.97
102.37.122.191 102.37.122.97  102.37.121.43  102.37.122.99 102.37.122.253 102.37.121.29
102.133.250.161
```

A rule for `acco-web`'s portal-listed "first IP" would have let some connections through and refused others at random, because which address an App Service instance egresses from is not something you choose. So: thirteen single-address rules, one per address in the **union** of all nine apps' `outboundIpAddresses`, named `acco-apps-<dotted-ip>`.

```
added: 13   already present: 0   total in the union: 13
rules now on acco-postgres: 14  (the 13 above + FirewallIPAddress_2026-10-14_9-5-22 = 169.1.32.236,
                                  the Cloud Shell address Stage 3.4 used for the schema apply)
```

The command shapes, because two of them are not guessable:

```bash
ip=$(az webapp show -g AccoFinder -n acco-web --query outboundIpAddresses -o tsv)
az postgres flexible-server firewall-rule create -g AccoFinder --server-name acco-postgres \
  --name "acco-apps-$(printf '%s' "$ip" | tr . -)" --start-ip-address "$ip" --end-ip-address "$ip" --output none
az postgres flexible-server firewall-rule list -g AccoFinder --server-name acco-postgres --query "[].name" -o tsv
```

`--server-name` (not `-n` for the server) and `--name` for the rule — `-n` and `--rule-name` are both rejected, and the error names a parameter you did not mistype. A single address is expressed as start = end; there is no CIDR form here, which is why thirteen rules exist rather than one `20.87.229.224/27`.

**Re-check this after any scale change.** The pool belongs to the plan, not the app: change tier or add an instance and Azure may hand the app different addresses, and the failure mode is intermittent database timeouts rather than a clean refusal. Re-running `add-outbound-rules.sh` is safe — it unions what the apps report today and skips rules that already exist.

**The one proof still owed:** that an app can actually reach `acco-postgres:5432` from inside Azure. The natural way was Kudu's `/api/command` console using the publish profile, and that door is closed — same redaction as Stage 7.1, so the probe script is deleted rather than left to fail confusingly. It gets proved by the first CI deploy instead: the app-side TCP check is one `/api/health` response away, and a `503` naming the database after that deploy is this rule, while an authentication error means the rule is fine and the credentials are not. Until then, treat Stage 6.5 as *configured, not exercised*.

### 6.6 Deploy order, one app at a time

1. `acco-account` — nothing else can sign in without it, and it is the one app you cannot push by hand: its artefact is an image, so its "deploy" is Stage 7's first pipeline run. Do Stage 6.7 and create it in Stage 6.1 before starting this list.
2. `acco-maps`, `acco-notify`, `acco-pay`, `acco-staff`, `acco-provider` — no browser traffic depends on them being first, and they are the services whose failure is least visible.
3. `acco-chat`.
4. `acco-portal`, then `acco-web` last, because the apex is what you will be staring at.

Between each: `/api/health` on that host, and the log stream (**Monitoring → Log stream**) for the first minute. A 502 with nothing in the log is a port/bind problem; a 502 *with* a stack trace is your code; a 200 health plus a broken page is a peer-origin or cookie setting.

### 6.7 The container registry, which exists for one app

**Why:** the identity service's image has to live somewhere App Service can pull from at start-up. Not "at deploy" — at *start*. A container app that cannot reach its registry cannot restart, which is the worst possible time to discover the arrangement, so this is a permanent resource rather than a build artefact.

1. Portal → **Create a resource** → **Container registry**:
   - Name: `accoacr` (globally unique, lowercase, no hyphens; the host becomes `accoacr.azurecr.io`).
   - SKU: **Basic** — $0.1666/day, ≈ R90/month, and it is the tier that can hold a private image. The registry's geography should be South Africa North, same as everything else, because a pull from another region is the billable kind.
   - **Access keys → Admin user: Enabled.** This is what `acco-account` pulls its image with: the three `DOCKER_REGISTRY_SERVER_*` app settings Stage 6.1 wrote hold that pair, and App Service reads them at every container start. It is *not* CI's credential any more — the pipeline pushes with `az acr login` from the OIDC token (Stage 7.3), which is why the registry's admin key is no longer in GitHub at all.
2. Or in Cloud Shell:

```bash
az acr create --name accoacr --resource-group AccoFinder \
  --location southafricanorth --sku Basic --admin-enabled true
az acr credential show --name accoacr --query "userName" -o tsv
az acr credential show --name accoacr --query "passwords[0].value" -o tsv
```

The flag is `--admin-enabled`, **not** `--admin-user-enabled`; the second form is rejected by the CLI, and the error message names a different parameter than the one you typed, which makes it easy to retry wrongly. `create-apps.sh` reads both credential values into the secrets file on this PC the first time it needs them, so the third command above was never run with its output on screen here — but if you do run it, the same warning as always applies: it prints a credential.

**One restriction found the hard way, and it changes Stage 7:** this subscription does not allow ACR Tasks.

```bash
az acr build --registry accoacr --image acco-account:smoke .
# (TasksOperationsNotAllowed) ACR Tasks requests from this subscription are not permitted.
```

So the registry cannot build an image for you — it can only *store* one. `services/account/Dockerfile` must therefore be built by CI, which is what `.github/workflows/account.yml` does, and the first run of that workflow is the only thing that will ever prove the image builds (including whether `pdo_pgsql` compiles on the base PHP image). There is no local rehearsal: this PC has no Docker, and now Azure does not offer one either. See §6.4.

The second command prints a credential on a shared screen — the session is yours, but do not paste that value to me or into a file. The username it prints is the literal `accoacr`; the password belongs in `secrets.txt` as `AZURE_ACR_PASSWORD`, which is where `create-apps.sh` reads it from to fill the app's pull settings.

3. Note the host: `az acr show --name accoacr --query loginServer -o tsv` → `accoacr.azurecr.io`. It is not a secret and it is not a GitHub variable either — `account.yml` asks Azure for it at deploy time, because the shape this value takes when someone types it by hand is `accoacr.azurecr.io.azurecr.io`.

**Two things this resource makes fragile, both worth knowing before they bite:**

- **Rotating the admin key breaks restarts, not deploys.** If you regenerate that password, the app keeps running, and the next time it recycles or you resize the plan it fails to pull. Nothing in CI needs updating — the pipeline authenticates with the federation — but the app's own `DOCKER_REGISTRY_SERVER_USERNAME` and `…_PASSWORD` settings do, and only they: `az webapp config appsettings set -g AccoFinder -n acco-account --settings DOCKER_REGISTRY_SERVER_PASSWORD=<new>`, then restart once to prove it can pull. Both values live in `Desktop/accofinder-azure/secrets.txt`, which is the file `apply-settings.sh` pushes from.
- **Deleting the registry orphans `acco-account`.** The teardown list in Stage 11 therefore deletes the app before the registry, and if you ever take the registry down for cost, tell me and I will move the identity service back to the zip path rather than leave a red app pointing at nothing.

**Done when:** `az acr repository list --name accoacr` returns an empty list without erroring (the registry is reachable and empty), and the admin pair is in `secrets.txt` as the app's pull credential — with the understanding that CI never uses it, because it authenticates with the federation instead (Stage 7.1).

---

## 10. Stage 7 — turn on the pipelines, one service at a time

Each workflow has a `check` job (tests, the design system bundled into the artefact, and for `acco-account` an image build plus four assertions about it) and a `deploy` job that stays off until you say otherwise. Nothing deploys just because you pushed.

### 7.1 The credential, which took a detour worth recording

This stage was written around publish profiles — the XML file each App Service hands you, which embeds a deployment username and password, pasted into a GitHub secret per app. **Azure refused to issue them on these apps**, and the reason is not a permission you can grant by accident:

```bash
az webapp deployment list-publishing-credentials -g AccoFinder -n acco-web --query "[userName,password]" -o tsv
# REDACTED   REDACTED
```

The same answer comes back from the CLI and from three ARM api-versions (`2021-03-01`, `2022-09-01`, `2023-12-01`), because `publishingcredentials/list` only fills in real values when **SCM basic auth is enabled**, and on these apps it is not (`basicPublishingCredentialsPolicies/ftp` = `false`, and the `scmApi` policy does not exist at all). A profile built from that output is a file whose password field literally reads `REDACTED`, and every deploy with it fails at Kudu with `401` — no hint, no diagnosis, nine times.

Two ways out, and you picked the second one:

- turn SCM basic auth back on to get nine long-lived deployment passwords, which is the platform's modern default saying *no* to, and which would put a credential with write access to every app's docroot into nine GitHub secrets and into nine copies of an XML file on this PC;
- **OIDC federation**: one app registration in Entra whose only credential is a *trust* on GitHub's OpenID Connect token, narrowed to runs from this repository's `production` environment. Nothing to paste as a secret, nothing to rotate, nothing that can leak into a commit — and a fork or one of your other repositories cannot use it, because the trust names the subject.

`tools/deploy/setup-oidc.sh` creates it and reads it back; it is idempotent, and running it again says "already trusted" rather than making a second one:

```bash
export PATH="$PATH:/c/Program Files/Microsoft SDKs/Azure/CLI2/wbin"
bash tools/deploy/setup-oidc.sh
```

What it makes, measured afterwards:

| Piece | Value | Why it is that shape |
|---|---|---|
| App registration | `accofinder-deploy`, client id `52529c60-…2bdd4406` | the identity a workflow logs in as |
| Service principal | `8f1ecf21-…47ff89a8` | roles attach to this, not to the app registration; assigning to the app id makes an assignment no token can ever use |
| Federated credential ×2 | `repo:Jabulani637@261686475/AccoFinder-@1417730331:environment:production`, `repo:Jabulani637@261686475/AccoFinder-@1417730331:ref:refs/heads/main` | issuer `https://token.actions.githubusercontent.com`, audience `api://AzureADTokenExchange`. Two subjects because every deploy job declares `environment: production`, and a job that has not been given one yet still needs to be able to authenticate. **Both carry GitHub's numeric owner and repository ids** — the format every token from this repository has used since it was created, and the reason the name-only version of these two lines failed its first login (§7.6). Two name-only credentials still exist and can never match |
| Role | **Contributor** on resource group `AccoFinder` (`b24988ac-…20f7382dd24c`) | enough to redeploy a web app and read its settings. Deliberately **not** Owner: a build that can assign IAM roles can grant itself anything |
| Role | **AcrPush** on `accoacr` (`8311e382-…304f252e45ec`) | the registry's *data plane* is separate. Contributor on a registry lets you manage the registry object; it does not let you push a repository, so without this line `acco-account` authenticates and is then denied |

Then the handover prints the GitHub side from that measured state, and refuses to say a workflow needs a secret it does not:

```bash
bash tools/deploy/make-handover.sh     # writes Desktop/accofinder-azure/oidc-variables.txt + github-checklist.md
```

### 7.2 Two CLI shapes that cost time, so use these

- `az role assignment create --assignee … --scope …` **fails on this subscription**: `ERROR: (MissingSubscription) The request did not have a subscription or a valid tenant level resource provider.` — with the right subscription active, and again with `--subscription` passed explicitly. Listing has the same problem. Both work through ARM directly, which is what the script now does:

  ```bash
  az rest --method put --url "<scope>/providers/Microsoft.Authorization/roleAssignments/<a fresh uuid>?api-version=2022-04-01" \
    --body '{"properties":{"roleDefinitionId":"/subscriptions/<sub>/providers/Microsoft.Authorization/roleDefinitions/<role uuid>","principalId":"<service principal id>"}}'
  ```
- `az ad sp create --id <appId>` is **not** idempotent: a second call says *"the service principal name <appId> is already in use"*. Look it up with `az ad sp show --id <appId> --query id`.
- One more shape worth knowing, because it silently breaks a script: an app object's object id is in `id`, and there is no `objectId` field on this CLI version. Projecting `[objectId,appId]` returns `None` plus the app id on **two lines**, so `cut -f1/-f2` gives you a federation on an app that does not exist. Project an object (`{o:id,a:appId}`) to keep one tab-separated line.

### 7.3 What the workflows do now

Every deploy job is three steps: `.github/actions/azure-oidc-login` (checks the three variables exist and says **which one is missing**, then `azure/login@v2`), the deploy itself, and a read-back of `linuxFxVersion` and `state`. The composite action exists so the four workflow families cannot drift apart, and it takes the three values as **inputs** because a composite action cannot read the `vars` context itself.

- `acco-maps`, `acco-chat`, `acco-account` have their own `deploy` job (their artefacts are not the plain node zip).
- The six services behind `_service-node.yml` inherit it, and the reusable workflow no longer declares a `PUBLISH_PROFILE` secret at all — which is why `make-handover.sh` prints **zero** secrets.
- `account.yml` reads the registry host from Azure (`az acr show --name accoacr --query loginServer`) instead of a GitHub variable, and logs into the registry with `az acr login`, so the ACR admin key is no longer CI's credential. It still is the *app's* pull credential (the three `DOCKER_REGISTRY_SERVER_*` settings), so it stays in `secrets.txt` — see §6.7's warning about rotating it.
- `account.yml` deploys by rewriting `linuxFxVersion` to `DOCKER|…:<commit>` with `az webapp config set` and then a **stop + start**, rather than by handing the action an image and hoping it keeps the registry settings. That is deliberate: the command touches one property, so a deploy cannot blank the pull credential. (The recycle used to be `az webapp restart`; §11H records the deploy that went green while the previous container kept answering, and the step now waits for `/healthz` before it claims a deploy.)

Both the caller workflows and the reusable one declare `permissions: id-token: write`. Without it the runner cannot mint the OIDC token, and the failure lands as an unhelpful "federated token could not be retrieved" inside `azure/login`.

### 7.4 The GitHub clicks, in one table

Everything here is on the **Variables** tab (Settings → Secrets and variables → Actions → Variables). The generated list is in `Desktop/accofinder-azure/github-checklist.md`; this table is the same information, for reading here.

| App | Variable to turn it on | Secrets needed |
|---|---|---|
| every app, once | `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID` | none — the three values are in `oidc-variables.txt` |
| `acco-account` | `ACCOUNT_DEPLOY` | none |
| `acco-maps` | `MAPS_DEPLOY` | none |
| `acco-notify` | `NOTIFY_DEPLOY` | none |
| `acco-pay` | `PAYMENTS_DEPLOY` | none |
| `acco-staff` | `STAFF_DEPLOY` | none |
| `acco-provider` | `PROVIDER_DEPLOY` | none |
| `acco-chat` | `CHAT_DEPLOY` | none |
| `acco-portal` | `PORTAL_DEPLOY` | none |
| `acco-web` | `WEB_DEPLOY` | none |

Deploy jobs run on pushes to `main` only, and `check` runs on pull requests, so turning a variable on is a statement of intent, not a race. If you want a service to be code-updated without ever touching Azure, set its variable back to `false` — the tests still run.

Also worth doing once: **Settings → Environments → production → add a required reviewer** so no workflow can deploy without a human click. With a non-technical operator that is the cheapest safety net on the platform. It pairs well with the federation: the trust says *which repository* may deploy, the reviewer says *you* agreed to this run.

**Done when:** `bash tools/deploy/make-handover.sh` prints four "trusts / role" lines with no `CHECK ME`, the three `AZURE_*` variables exist on GitHub, and the first `ACCOUNT_DEPLOY` run goes green — which is also the first proof that `services/account/Dockerfile` builds anywhere other than in theory (§6.7).

### 7.5 What the pipelines have already done, without being told to deploy

The code is pushed (`main` is `9b29c14` as of 2026-10-14T10:13Z, after four pushes today), and every push runs all nine workflows because a workflow file changed. Nothing was deployed — that is the switch design working — but the half of each pipeline that is *not* a deploy has now been proven on a real Linux runner:

| Workflow | Test job | Artefact | Deploy job |
|---|---|---|---|
| `notify`, `payments`, `portal`, `provider`, `staff`, `web` | success | built and uploaded | **skipped** |
| `maps`, `chat` | success | built and uploaded | **skipped** |
| `account` | success — image build plus the four container assertions (§6.3) | the image, built but not pushed | **skipped** |

Three things follow from that table, and they are the reason it is worth reading before you turn a switch on.

The eight `deploy` jobs show as skipped, which is the *only* state they can be in while the `*_DEPLOY` variables are absent — the condition is `github.event_name == 'push' && github.ref == 'refs/heads/main' && vars.<NAME>_DEPLOY == 'true'`, and an undefined variable is not `'true'`. So a green run today means "the tests pass and the artefact packs", not "Azure was touched". Azure was not touched.

The artefacts are real: each upload step carries `if-no-files-found: error`, so a success is a statement that bytes were produced and stored, which is what the deploy step will download when a switch is on.

And the one half still unproven is the pair of steps that need Azure: `azure/login` minting a token from the federation, and the deploy itself. Those cannot be exercised until a variable exists, so the first time they run is the first time they have ever run — which is why §6.6's order is one service at a time, and why that order starts with `acco-account`: it is the service every other one signs in through, its artefact is an image, and pushing to the registry is a step no other workflow has. Two failure shapes there are Azure's rather than the code's, and §6.4 names both, with the message each one prints. Watch for those two before you conclude the pipeline is wrong.

### 7.6 The first deploy, and the three things it turned out to be about

That paragraph's two predicted failure shapes — `denied: requested access to the resource is denied` at the push, and a `Manifest not found` at the pull — did not happen. What happened instead was three things that no amount of reading the registry docs would have told me, in the order they were found. Every line quoted here is from a log I opened, not reconstructed.

| Time (UTC) | Event | The line, verbatim where there is one |
|---|---|---|
| 10:41 | the four Variables are created through the API, using the git credential already on this PC (`tools`-free script: `Desktop/accofinder-azure/set-github-variables.mjs`) | `ACCOUNT_DEPLOY=true, AZURE_CLIENT_ID=set, AZURE_SUBSCRIPTION_ID=set, AZURE_TENANT_ID=set` |
| 10:42 | the first deploy job in the project's history starts, and `azure/login` fails | `AADSTS700213: No matching federated identity record found for presented assertion subject 'repo:Jabulani637@261686475/AccoFinder-@1417730331:environment:production'` |
| 10:48 | two federated credentials added with those *immutable* subjects | `az ad app federated-credential list` → four rows, two of them now unreachable |
| 10:52 | `rerun-failed-jobs` on the same commit: all eight deploy steps green | `az acr repository show-tags --repository acco-account` → `58f7627…`, `latest`; `linuxFxVersion` → `DOCKER|accoacr.azurecr.io/acco-account:58f7627…` |
| 10:56 | every PHP route answers 500 with **zero bytes**, while `/static/accofinder.css` answers 200 | `PHP Fatal error: Uncaught PDOException: SQLSTATE[08006] [7] connection to server at "acco-postgres…" failed: root certificate file "/var/www/.postgresql/root.crt" does not exist` |
| 11:00 | the first attempt at the fix, silently mangled by the shell | `… root certificate file "C:/Program Files/Git/etc/ssl/certs/ca-certificates.crt" does not exist` |
| 11:03 | `PGSSLROOTCERT` stored correctly, restart | `{"status":"ok","service":"account","env":"production","database":"ok"}` |
| 11:05 | a `workflow_dispatch` run deploys the same commit, again green, and the pages render: `/` 5 147 bytes, `/login` 6 027, `/register` 9 177 | `<title>Create your AccoFinder account</title>` |
| 11:19 | commit `012b317` (the code fix below) pushes; all nine workflows run, `account` builds, pushes and re-pins | `linuxFxVersion` → `DOCKER|accoacr.azurecr.io/acco-account:012b31785b24213aa5f54068615db1ebf69c4d52` |
| 11:28 | `PGSSLROOTCERT` deleted, app restarted **while the container log was being streamed** | four apache startup signatures after the restart, `/api/health` → `{"status":"ok","service":"account","env":"production","database":"ok"}`, and `grep -ci 'root certificate'` = **0** on that stream |

**1. The federation had to carry GitHub's numbers, not just its names.** Since 15 July 2026 GitHub signs the OIDC token of any repository created, renamed or transferred on or after that date with a subject that embeds the numeric owner and repository ids — `repo:<owner>@<owner_id>/<repo>@<repo_id>:…` — so that a credential cannot be hijacked by a later repository inheriting the same name. This repository was created in that window, so its tokens were always in the new shape, and the two credentials Stage 7.1 wrote from the older documentation could not match any token that would ever be minted. [Microsoft's migration note](https://learn.microsoft.com/en-us/entra/workload-id/workload-identities-github-immutable-subjects) is the authority; the ids came from `GET /repos/Jabulani637/AccoFinder-` (`.id` = 1417730331) and `GET /users/Jabulani637` (`.id` = 261686475). `tools/deploy/setup-oidc.sh` now builds the immutable pair by default, with those two ids as variables at the top of the file, and prints the two old subjects as "dead trusts you may delete" rather than deleting them itself — a script that might run while a deploy is in flight has no business removing the credential that deploy is authenticating with. The two name-based credentials were deleted at 11:31Z with no run in flight, by id, and a `workflow_dispatch` immediately afterwards came back green through `azure/login`, so the surviving pair is the only thing the pipeline can authenticate with now. The flag is `--federated-credential-id`, not `--credential-id`, and unlike `create` it takes no `--parameters`.

**2. `sslmode=verify-full` needs a trust anchor, and libpq looks in the process's home.** The handshake never reached the server's certificate, because libpq went looking for `/var/www/.postgresql/root.crt` — `$HOME` inside the container is `/var/www`, and nothing puts a bundle there. The fix is to name the image's Debian bundle, and there are three layers of it:

- `CF_DB_SSLROOTCERT=/etc/ssl/certs/ca-certificates.crt` as an app setting, read by `Database::connect()` and appended to the DSN, so the connection is described in one place and the key is documented in `.env.sample`;
- the image is *asserted* to contain that file, by the §6.3 layout step, so a base-image change that drops `ca-certificates` fails the build instead of failing at the database;
- and, for as long as the diagnosis was being made, the same path in `PGSSLROOTCERT` — libpq's own environment variable, which works with no code change at all and is what an operator on the old image would set.

That third one is **gone**. It was removed from `acco-account` at 11:28 and the app restarted with the log stream open, so the container that answered `{"…,"database":"ok"}` demonstrably started after the deletion, with zero `root certificate … does not exist` lines in its output. That is the measurement that says the fix lives in the code and not in a stray environment variable — the distinction matters the day a new app is created from `apply-settings.sh`, because that script sets `CF_DB_SSLROOTCERT` and has never known about `PGSSLROOTCERT`.

The 11:00 line is the same git-bash quirk §7.2 already records, caught a second time: `az … --settings PGSSLROOTCERT=/etc/…` without `MSYS_NO_PATHCONV=1` sends the path through the POSIX-to-Windows translator and Azure stores `C:/Program Files/Git/etc/…`. The only reason that was visible at all is that the error message quoted the path back.

**This failure cannot recur on the other eight services, and it is worth knowing why before the next switch goes on.** They are Node, and `pg` takes the trust anchor from the runtime's own Mozilla root store rather than from a file in `$HOME`. `Config.dbSsl()` defaults any non-loopback host to `verify-full` with `rejectUnauthorized: true`, and that exact option is what `tools/deploy/rotate-db-password.mjs --check` used when it connected to `acco-postgres.postgres.database.azure.com` from this PC — Azure's certificate chain verified, so Node had the right roots. `apply-settings.sh` therefore sets `CF_DB_SSLMODE` and `CF_DB_SSLROOTCERT` on `acco-account` alone, and that omission on the other eight is deliberate, not a gap.

One more measured line for whoever deploys next: the first `curl` after a container deploy returns **HTTP 000** for up to about a minute while App Service pulls the new tag. It is a cold pull, not an outage — the same URL answering `{"…,"database":"ok"}` sixty seconds later is the whole story. Poll, do not roll back.

**3. The finding about our own code, which is the one that needs an action from you.** An empty HTTP 500 on every route was not Azure's doing. `App::bootstrap()` called `Database::connect()`, which constructed the PDO *then and there*, so an unreachable database threw before routing existed — and PHP prints the arguments of every frame in an uncaught trace. Frame #0 was `PDO::__construct(dsn, user, password)`. App Service's own health probe requests `/api/health` every few seconds, so the container's log received the **live Postgres password once per probe**, and did so from the moment the app started, without anyone making a request. That is a leak, not a style point: it is the same credential that reached this chat earlier, which is why both are now on one rotation list.

Three changes are in commit `012b317`, which is the image `acco-account` is running now, and two of them are permanent gates rather than fixes:

- `Database` connects lazily (`connection()`, first query), so a dead database surfaces inside `HealthController`'s `try`, which answers **503 `{"status":"degraded","database":"unreachable"}`** — the promise its own docblock makes, "unhealthy is a health answer".
- `public/index.php` catches `Throwable` around the bootstrap and logs class + message + file:line, never the trace, so nothing escapes to PHP's default handler with frame arguments attached.
- `.github/workflows/account.yml` asserts two new things on every build: the CA bundle exists in the image, and with no database present `/api/health` returns **503 and names the database**. Had the second been there first, the 10:56 failure would have been a red build at 10:42 rather than a live service answering 500.

§7.6 ended with two credential actions, and **both are now done**: the dead federated credentials were deleted at 11:31Z (below), and `acco_owner`'s password was rotated at 11:45Z, after the exposure was closed at both ends — the trace that printed it cannot happen again (lazy connect plus the `Throwable` boundary), and the value it printed no longer authenticates. The rotation is recorded underneath its own procedure, because the procedure is the thing to keep for `acco_service`. `tools/deploy/rotate-db-password.mjs` is in commit `012b317` and all three of its flags have now been run for real: `--check` proves `secrets.txt` and the server agree, `--probe` creates a throwaway role, alters its password, and drops it — which is how this document could say the admin is allowed to do this on an Azure flexible server *before* it had changed a credential anything uses — and `--rotate <role>` sets the role's password to whatever `secrets.txt` holds for it and then reconnects as that role to prove it.

```powershell
# 1. put a NEW value in Desktop/accofinder-azure/secrets.txt for CF_DB_OWNER_PASSWORD, then:
node tools/deploy/rotate-db-password.mjs --check          # all three connect; the owner line must FAIL now
node tools/deploy/rotate-db-password.mjs --rotate acco_owner
bash "$USERPROFILE/Desktop/accofinder-azure/apply-settings.sh"
az webapp restart --name acco-account --resource-group AccoFinder
node tools/deploy/rotate-db-password.mjs --check          # all three connect again, and nothing is stale
```

Rotating `acco_service` too is the same four lines with that role name and that key — it has not been leaked, so it is optional, but the seven apps that use it have to be restarted in the same minute if you do.

**Done at 11:44–11:50Z, and it went exactly as the design says it should — which is worth writing down because it accidentally tested the fix.** The new value was generated by this machine and written straight into `secrets.txt` (28 characters from `[A-Za-z0-9_-]`, never displayed here or in a terminal), so no credential passed through a chat window, a shell history line, or a screenshot. Then:

| Time (UTC) | Step | The measured result |
|---|---|---|
| 11:44 | `--check` with the new value in the file and the old one on the server | `OK admin`, `failed acco_owner — password authentication failed for user "acco_owner"`, `ok acco_service` — exactly the one red line the procedure predicts |
| 11:45 | `--rotate acco_owner` | `ALTER ROLE acco_owner done (value not printed)`, then `OK acco_owner with the new value — connected as acco_owner` |
| 11:46 | `apply-settings.sh`, then a health probe — the app still held the old password at this moment | `HTTP 503 {"status":"degraded","service":"account","env":"production","database":"unreachable"}`, while `/login` answered **200 with 6 027 bytes and zero trace markers** |
| 11:50 | `--check` again | all three identities `ok`, nothing stale |

That middle row is the production proof of §7.6's finding 3. Before the fix, an unreachable database meant an empty 500 on *every* route and a password in the platform log once per probe; with the fix, the health endpoint says what is wrong in the vocabulary its docblock promises, and a page that needs no database still renders because nothing connects until a query asks for one.

**It also caught a stale generated file, and that is the part to remember.** After the restart the app *still* reported `unreachable`, and reading the settings back showed why:

```
acco-account: CF_DB_SSLROOTCERT=C:/Program Files/Git/etc/ssl/certs/ca-certificates.crt   (before)
acco-account: CF_DB_SSLROOTCERT=/etc/ssl/certs/ca-certificates.crt                        (after)
```

`Desktop/accofinder-azure/apply-settings.sh` is emitted by `tools/deploy/make-settings-plan.mjs`, and the copy on the Desktop had been emitted *before* §7.2's `MSYS_NO_PATHCONV=1` fix went into the generator. So running it re-mangled every value that begins with a slash — `CF_DB_SSLROOTCERT` here, and `CF_STORAGE_DIR`/`CF_STAGING_DIR` on `acco-portal` and `acco-provider`, which the 11:46 run rewrote correctly. **A fix in a generator fixes nothing until the generated file is regenerated and re-applied:** the rule is `node tools/deploy/make-settings-plan.mjs --check && node tools/deploy/make-settings-plan.mjs --write --db-host acco-postgres.postgres.database.azure.com`, then `bash`, and the generator's `--check` is what proves the key names are still the ones the code reads (29 for `acco-account`, all verified against source).

2. ~~delete the two dead federated credentials~~ — **done at 11:31Z on 2026-10-14**, with no run in flight: `az ad app federated-credential delete --id 3c3a1954-7205-4c1b-99a0-4a70193c0957 --federated-credential-id <id>` for `github-deploy-main` (`b0d038fe-…`) and `github-deploy-prod` (`f53d2220-…`). The flag is `--federated-credential-id`; `--credential-id` is not a flag and `--yes` is not accepted. `acco-account` now has exactly two credentials, both immutable, and a `workflow_dispatch` run immediately afterwards went green through `azure/login` — so the deletion is measured, not assumed, and there is no longer a credential in the app registration that can only produce a `AADSTS700213`.

One correction to make here rather than in a footnote: §7.4's "add a required reviewer to the `production` environment" has *not* been done, and the environment did not exist before this deploy — GitHub created it when the job named it, which is also why the federation's `environment:production` subject worked at all once the ids were right. Adding the reviewer now means every future deploy waits for a click in the portal. That is the safety net the plan wanted; it is also friction on a one-person runbook, so it is your call, not mine.

### 7.7 The second deploy, which was really about the eight that had never run

`acco-maps` went on at 11:53Z as `MAPS_DEPLOY`, chosen because it holds no database credential at all: the run could then only fail in one place. It failed twice, and both failures were about the zip path rather than about maps.

| Time (UTC) | Event | The line, verbatim |
|---|---|---|
| 11:53 | run 38559739596: tests and artefact green, deploy job **fails before Azure is contacted** | `##[error]Can't find 'action.yml', 'action.yaml' or 'Dockerfile' under '.../.github/actions/azure-oidc-login'. Did you forget to run actions/checkout before running your local action?` |
| 11:55 | `5489876` adds the missing checkout to the three files that hold the eight deploy jobs; run 38560019763 | `Azure login`, `Deploy acco-maps`, `Confirm the runtime and the app state` — all success |
| 11:57 | first probe of the new app, 1–2 minutes after the deploy finished | `/api/health` → **404 `Cannot GET /api/health`**, `/` → Azure's own welcome page, 4 603 bytes |
| 12:04 | the container log | `npm info using node@v24.20.0` then `> @accofinder/maps@1.0.0 start` / `> node src/server.js` |
| 12:07 | same URLs | `/api/health` → `{"ok":true,"service":"maps","env":"production","configured":true,"capabilities":{"geocode":["nominatim"],…}}`, `/api/geocode` and `/` without a token → `403 {"error":{"code":"bad_internal_token"…}}`, and with the token → `{"placed":true,"lat":-33.9209929,"lng":18.420752,"label":"Long Street, Cape Town Ward 115, …","provider":"nominatim"}` |

**1. A local action has to be on disk, so every deploy job needs its own checkout.** `uses: ./.github/actions/azure-oidc-login` is resolved from the runner's filesystem, not from the workflow reference. The eight zip deploy jobs were written as *download an artefact, log in, push it* — a job that reads like it needs no source, and so had no `actions/checkout@v4`. `acco-account` went green twice because its job does check out. The bug lived in three files (`_service-node.yml`, shared by six services, plus `chat.yml` and `maps.yml`), so eight apps were one variable away from the identical failure, and none of it was visible while every deploy job was gated off — which is exactly what §7.5's "the first time they run is the first time they have ever run" was for.

**2. `azure/webapps-deploy@v3` works under OIDC, and the publishing-credential problem did not follow it here.** Stage 7.2's finding was that `config/publishingcredentials/list` answers `REDACTED` on this subscription, which is what makes every *publish profile* useless. That API is not the one the action uses when it is handed an OIDC token, so the zip path authenticates the same way the container path does. Recorded because the plan predicted a 401 at this step (§6.4) and it did not happen: `Deploy acco-maps` succeeded with no credential in GitHub at all.

**3. A deploy is not verifiable until the process has started.** The 404 at 11:57 was not a broken app — it was the platform's placeholder still answering while Oryx ran `npm install` and `npm start`. The container path has the same window in a different shape (§7.6: `HTTP 000` while the image pulls). Both mean the same rule: after a deploy, poll `/api/health` for a few minutes and read the container log before concluding anything, because a welcome page and a "Cannot GET" are the sound of your code not having begun yet.

`acco-maps` is now the second live service and the first whose *guard* was proven: every route except `/api/health` and `/api/ready` answers 403 without `X-Internal-Token`, and the geocoding that a browser can reach came back from **Nominatim**, because `CF_MAPBOX_ACCESS_TOKEN` is still blank — the fallback documented in §4 is doing its job rather than the vendor. `acco-account` was redeployed by the same push (its switch is still on) and is running tag `5489876…` with the rotated password: `{"status":"ok","service":"account",…,"database":"ok"}`.

One API note for whoever turns the next switch on, because it cost a false reading: repository **variables** are created with `POST /actions/variables` (201) and updated with `PATCH /actions/variables/{name}` (204). `PUT` is not one of them and answers **404 even when the variable exists**, so a script that treats 404 as "not created yet" will create a duplicate and then be told `409 Already exists`. `Desktop/accofinder-azure/set-var.mjs` does POST-then-PATCH and reads the value back, which is the only reason its output can be trusted.


---

## 11. Stage 8 — the smoke test, with commands you can run

**The baseline, measured on 2026-10-14 before anything was deployed.** Every one of the nine `*.azurewebsites.net` hosts already answers, and none of them is running your code yet, so knowing what each returns now is what stops a first-deploy surprise from looking like a regression.

| App | `GET /` | `GET /api/health` | What that is |
|---|---|---|---|
| `acco-web`, `acco-portal`, `acco-staff`, `acco-provider`, `acco-notify`, `acco-pay`, `acco-maps` | 200 | 404 | Microsoft's **"Azure App Service — Welcome"** page (4 597 bytes, links to `appservice.azureedge.net`). It is the platform's placeholder for an app with a runtime and no package; the 404 on the service's own route is the real signal — the application is not there |
| `acco-chat` | 503 | 503 | Not the welcome page, because this app has a **startup command** — `python -m uvicorn app.main:app --host 0.0.0.0 --port $PORT`, read back from `az webapp config show`. With no package, uvicorn cannot import `app.main`, so the container fails to bind and the front end answers 503. The same reason the eight others show a page and this one does not |
| `acco-account` | 503 | 503 | The container app points at `accoacr.azurecr.io/acco-account:latest` and **that tag has never been pushed** (`az acr repository show-tags` reports `repository "acco-account" is not found`), so there is nothing to pull. This clears on the first successful `ACCOUNT_DEPLOY` run — see §6.4 |

Two things to take from that table. A 200 at `/` today is not success and should never be quoted as evidence the site is up: if you ever see that page *after* a deploy, the package did not land. And the 503s are both explained by configuration that is correct for the deployed state — the chat startup command and the account image reference — so neither is a defect to fix before the first deploy; they are the shape of "configured, empty".

The checks themselves: these exist already and they are the reason a deploy can be *proved* rather than eyeballed. From `C:\Users\hp\Desktop\ACCOFINDER`, pointed at the deployed names instead of the LAN:

```powershell
node tools/app-api-check.js --host accofinder.co.za --email <your test account>
```

Caveat worth knowing before you spend twenty minutes: that script builds `http://<host>:<port>` origins, tries the platform's dev ports first, and its `--host` is documented as the address a phone uses. It has not been adapted to the deployed https/subdomain shape — the app has (Stage 9), the checker has not. Until it is, use the browser and these:

| # | Check | Needs the domain? | Expected |
|---|---|---|---|
| 1 | `https://accofinder.co.za` | no | styled homepage (if it loads unstyled, `/static/accofinder.css` 404s: the design system did not travel — for the eight zip apps that is the CI `cp`, for `acco-account` it is the image's `COPY shared/ui`) |
| 2 | `https://account.accofinder.co.za/api/health` | no | JSON naming the account service |
| 3 | register a throwaway account | no | a Brevo email arrives within a minute; the code verifies. On `acco-account.azurewebsites.net` this still works, because it is one host end to end |
| 4 | sign in, then browse the portal | **yes** | the `cf_session` cookie shows on **both** `account.` and `portal.` in DevTools → Application → Cookies, with `Secure` and `Domain=<your domain>`. A cookie that appears on one host only means `CF_COOKIE_DOMAIN` is missing the leading dot on one app |
| 5 | upload a listing photo | **yes** (a landlord session is the whole test) | it appears immediately, and its `img src` is the blob host. Then **redeploy the portal** and look again: still there = Blob is working; gone = the photo went to disk inside the docroot |
| 6 | search listings near a real Cape Town address | no | markers and results; a grey map means `CF_MAPS_INTERNAL` or the Mapbox token or `CF_HOST` |
| 7 | a chat between seeker and landlord | **yes** | the socket connects (if it hangs at "connecting", it is `CF_ALLOWED_ORIGIN_REGEX`) |
| 8 | sign out, then try `/api/me` in DevTools | no, on that one host | 401 `unauthenticated`, not 500 |
| 9 | `https://staff.accofinder.co.za` as a non-staff account | **yes** | refused. A staff desk that admits a landlord is not a deploy problem, it is a platform problem |
| 10 | kill the database firewall rule for a moment | no | health goes 503 and pages fail *loudly*; restore it. Do this once so you know what the failure looks like before it is a surprise |

**Before the domain exists, that is 7 of 10 checks available** — and the three you cannot run are the ones that would have told you whether the cookie design works at all, so budget them for the day the domain goes in rather than skipping them permanently. Rows 1–3, 6, 8 and 10 all run once you swap the written host for Azure's free one, one for one: `https://accofinder.co.za` becomes `https://acco-web.azurewebsites.net`, and `https://account.accofinder.co.za/api/health` becomes `https://acco-account.azurewebsites.net/api/health`. Everything else in the table is a behaviour check, not a name check, so it reads the same either way.

Then re-run the local offline gates, which must still pass after any last-minute setting:

```powershell
node tools/app-origins-check.js
cd services\portal;   node --test --test-concurrency=1; cd ..\..
cd services\provider; node --test --test-concurrency=1; cd ..\..
cd services\web;      node --test --test-concurrency=1; cd ..\..
```

Two things about those three lines, both learned the hard way on this machine (counts from today's run: portal 143/143, provider 59/59, web 84/84):

- `--test-concurrency=1` is not a style choice: parallel Node test processes exhaust the commit limit and a whole file dies in a way that looks like a code failure.
- Each suite runs from **inside its own service folder**, and that is not tidiness. `node --test services/portal/test` from the repository root fails on this Node (v24.19.0) with `Cannot find module 'C:\Users\hp\Desktop\ACCOFINDER\services\portal\test'` — a runner complaint about a directory, not a broken test. The pipelines do the equivalent with `working-directory: services/<name>`, so CI is unaffected; only the local command had to change.

---

## 11A. What actually happened on 2026-10-24 — the first deploy that landed, measured

Everything above was written before a package had ever reached the eight zip apps. This section is
the record of the day they did, and of what the platform then told us about its size.

**1. The zip had no dependencies in it, and the worker tried to install seven at once.** The CI
artefact excluded `node_modules` on the assumption that `SCM_DO_BUILD_DURING_DEPLOYMENT=true` would
let the app install them itself. On a B1 worker that means seven concurrent `npm ci` runs on one
core: the plan sat at 99-100 % `CpuPercentage`, Kudu answered 503 and 504, and every OneDeploy
request (`POST /api/publish?async=true&deployer=GITHUB_ONE_DEPLOY&type=zip`) gave up at about
26 minutes with `Request timeout`. Seven failed deploys, zero bytes landed, and the apps kept
answering the placeholder — which is exactly the "Your application is reporting as unhealthy" banner
on the portal blade. The runbook's own warning in §11 ("if you ever see that page *after* a deploy,
the package did not land") was the symptom; the timeout was the cause.

**2. The artefact now carries its own `node_modules`.** The `zip -x` list dropped that one pattern
and the step immediately proves it: `unzip -l … | grep -q 'node_modules/express/'`, so a zip that
quietly lacks its dependency tree fails in CI instead of deploying a docroot that cannot boot.
`SCM_DO_BUILD_DURING_DEPLOYMENT` is `false` on the eight zip apps, `appCommandLine` is `npm start`
(the package.json scripts are `node src/server.js`, and every service's `devDependencies` is empty,
so nothing is installed at runtime but nothing is missing either), and Always On is on. Measured
after the change, from the same pipeline: `acco-maps` 67 s, `acco-notify` 67 s, `acco-staff` 3 min,
`acco-provider` 3.5 min, `acco-pay` 3.4 min, `acco-portal` 5 min, `acco-web` 7.6 min — every one of
them `Deploy acco-<name> = success`. `acco-chat` is the exception at 14 min because it still lets
Oryx `pip install` `psycopg[binary]` and `uvicorn[standard]` on the worker; its wheels belong to the
app image, so it keeps `SCM_DO_BUILD_DURING_DEPLOYMENT=true`.

**3. `environment: production` is not a lock, and one concurrency group is a queue of one.** Six
services share `_service-node.yml`. Two separate mistakes, both measured the same evening:

- With `concurrency` on the deploy job set to **one group shared by all services**, GitHub keeps
  only one *queued* job per group and a second arrival **replaces** the first. On commit `2d75604`
  every service except the one that got the runner reported `completed cancelled` — the pipeline
  cancelled its own releases.
- Without any group, six jobs pushed into the same single-core worker at once, which is what the
  timeout above partly was.

  The shape that works is per app: `group: deploy-${{ inputs.app_name }}`, `cancel-in-progress:
  false`. One app never overlaps itself (a retry that lands on top of a running deploy), while the
  eight apps keep their own lanes.

**4. The credentials were never the problem; a 700 ms probe was.** `acco-staff` answered
`/api/health` with 503 and `"db": { "reachable": false }` for forty minutes while the plan was
pinned, and its settings are byte-for-byte the same `CF_DB_*` as the apps that worked. Tested
directly against `acco-postgres` from this machine over TLS `verify-full`: `acco_service` connects
and returns `SELECT 1` in 761 ms (a second connection: 224 ms). `Db.health(timeoutMs = 700)` races
a *cold* pooled connection — a TLS handshake plus auth plus the first query — against 700 ms, so on
a saturated core it loses even though the database is fine. Once the worker was quiet the same
process answered `"reachable": true` seconds after boot. If you change one number here, make it the
probe budget, not the password.

**5. One B1 worker does not hold nine apps, and that is a size fact, not a code defect.** The plan
`acco-basic` is B1: **one core, 1.75 GB, `numberOfWorkers: 1`**, shared by all nine apps *and* the
`acco-account` PHP/Apache container. Measured `CpuPercentage` on the plan: 99-100 % with eight apps
running, ~40 % with five, 35 % with one. What that does to a cold start: `acco-web` took 78 s to
answer its first request, `acco-maps` 67 s, `acco-notify` 107 s, and during the boot an app answers
Azure's own instant `503 Service Unavailable` (and `403 Web App - Unavailable` right after a
`start`, before the worker has scheduled it). Azure's health check then reports the app unhealthy —
correctly, for the thirty seconds it takes. **So bring the apps up one at a time and wait for
`/api/health` 200 before starting the next.** Starting six at once is how a healthy platform looks
broken.

**6. A rerun is the deploy switch's companion.** With `*_DEPLOY=false` a push runs CI only; flipping
one variable and `POST /repos/…/actions/runs/<id>/rerun` re-runs that same already-tested commit —
the rerun keeps `event_name == 'push'` and the SHA, and re-evaluates `vars`, which is what the gate
reads. Use `/rerun`, not `/rerun-failed-jobs`: the deploy job on those runs was *skipped*, which is
not a failure GitHub will re-run. A rerun uses the workflow file **as it was at that run's SHA**, so
a fix to the workflow itself needs a new commit.

**7. The operating point, so the next reader does not have to rediscover it.** Same plan, same code,
only the number of running apps changed:

| Running apps | Plan `CpuPercentage` | What a request felt like |
|---|---|---|
| 8 of 9 | 99-100 % | two apps answered in 5-18 s, the rest did not answer inside 20 s |
| 6 | ~95-100 % warm, 100 % while any one booted | 0.6-1.4 s each, but a boot took 67-107 s |
| 2 | 35-40 % | 330 ms, and `acco-account` came back from 18 s to 1.4 s |

Six is where nine apps stop fitting on one core. The two levers that cost nothing and are *not*
yet pulled: `services/staff/src/controllers/AuthController.js:72,98` asks the database in
**700 ms** — raise it to ~2 500 ms and a busy-but-working staff desk stops reporting itself dead —
and `deploy/apache-acco.conf` gives the account container **`MaxRequestWorkers 10`** of prefork PHP
children, which is memory that the Node apps on the same worker would rather have. Both are code
changes with a rebuild, so they wait for a go-ahead like everything else here. The lever that costs
money and fixes the whole thing is **instances on `acco-basic`**: B1 allows up to 3 workers, and
two workers is two cores and two 1.75 GB boxes, so nine apps stop queuing behind each other. The
portal shows the rand figure before you press Save — Scale up (App Service plan) → Instances.

---

## 11B. 2026-10-25 — the site became browsable, measured in the browser's own terms

The owner's complaint was no longer a health banner but *"the deployment is still not running in my
browser"*. Measured first: all eight zip apps answered **HTTP 000 at 25 s** (not 503 — no finished
response at all), while `acco-account` answered in 4.2 s. Nine processes were queuing behind one core.

**What was done, in order, each step proven after:**

1. **Stopped six apps that a browser never contacts** — `acco-pay`, `acco-notify`, `acco-provider`,
   `acco-staff`, `acco-maps`, `acco-chat`. `acco-web` then reached `/api/health` 200 after ~2.5 min of
   cold boot (eight 20 s timeouts before the first answer) and settles at ~300 ms. This is the §11A rule
   in practice: bring up one app, wait for 200, then the next.
2. **Applied the reference-data seed to the Azure database**: `node .scratch/acco-apply-sql.cjs
   acco-account /c/Users/hp/Desktop/ACCOFINDER/db/seeds/taxonomy.sql` → 7 categories, 226 property
   types, idempotent (`ON CONFLICT DO UPDATE`) inserts into `listings.taxonomy_*` only. It ran as the
   account app's own `acco_owner` credential, read out of that app's settings inside the process, so the
   password never touched a command line or an output. `db/seeds/demo.sql` has since been deleted and
   `services/web` refuses `CF_FIXTURES=1` on a production host (either `CF_ENV=production` or
   `NODE_ENV=production`), so the production database holds **no listings and no demo accounts** —
   search legitimately answers "No
   places to plot with these filters."
3. **Restarted `acco-web`.** A restart alone did not show the seed: `TaxonomyService` caches the tree
   for 5 minutes and swallows a failed read into an empty tree, and `az webapp restart` did not visibly
   recycle the process (uptime kept counting). The tree appeared when the cache turned over. **Reading
   `/api/taxonomy` is the fast check; the page is not.**
4. **Started `acco-portal`** (the third app on the core) and confirmed the landlord surface:
   `/` and `/properties/new` both 302 to `acco-account.../login?next=…`, and `/login` on the portal is a
   genuine 404 — sign-in lives only on the account app.
5. **Turned on real mail.** `acco-account` now holds `CF_MAIL_TRANSPORT=brevo`, `CF_BREVO_API_KEY`,
   `CF_BREVO_FROM_EMAIL` and `CF_BREVO_FROM_NAME=AccoFinder`; the key and the sender also live on their
   `CF_BREVO_*` lines in `Desktop/accofinder-azure/secrets.txt` and nowhere else. Two probes shaped this:
   `GET /v3/account` and `/v3/senders` answer **403 `api key is not authorized for resource "account"`**,
   so a scoped key cannot list its own senders and the sender address had to come from the owner; and
   `POST /v3/smtp/email` answered **201 with a 47-character `messageId`**, which is the only request that
   proves a scoped key can send. So: **a 403 from Brevo is not a wrong key** — auth passed, scope did not.

**The sender is a Gmail address, and that is a known cost, not a bug.** Brevo accepts a verified
`debokoanej@gmail.com` and sends from its own servers, so SPF and DKIM align to Brevo but **DMARC does
not align to `gmail.com`**. Strict receivers may junk or reject it. The durable fix is a verified sender
on a domain the owner controls — then only `CF_BREVO_FROM_EMAIL` changes.

**Key hygiene:** the Brevo key was pasted into a chat transcript, so it is burned and must be deleted and
re-created in Brevo once mail is confirmed. The replacement goes into `secrets.txt` and then
`.scratch/acco-set-setting.cjs acco-account CF_BREVO_API_KEY CF_BREVO_API_KEY`, which reads the file,
never echoes the value, and reads the setting back to confirm the length.

**The two throwaway sends on record:** one probe to `probe@invalid-accofinder.example` (a domain that
does not exist, so it hard-bounces) to test the key's scope, and one delivery test to the owner's own
address. No third party received anything.

---

## 11C. 2026-10-25 — the demo-data removal push, and why its deploys timed out

Commit `5409452` deleted `db/seeds/demo.sql`, removed the four dev-account passwords `/login` used to
print, and made `services/web` refuse `CF_FIXTURES=1` when **either** `CF_ENV` or `NODE_ENV` says
production (`Config.isProduction`, proved by `test/fixtures.test.js`). One edit in `shared/ui/` is in
every workflow's `paths` filter, so the push started **seven** deploy jobs at once: `web`, `portal`,
`notify`, `payments`, `provider`, `staff`, `account`.

What came back, measured from the job logs:

| app | in Azure | deploy job |
| --- | --- | --- |
| `acco-portal` | Running | success (≈7 min) |
| `acco-web` | Running | **failure** — OneDeploy `/api/publish` request timeout at 27 min |
| `acco-notify`, `acco-pay`, `acco-staff` | **Stopped** | **failure** — the same OneDeploy timeout |
| `acco-provider` | **Stopped** | cancelled while still waiting on the same publish |
| `acco-account` | Running | skipped (`ACCOUNT_DEPLOY` was false) |

One cause, not six: **a deploy switch left `true` for an app that is Stopped is a publish nobody can
answer**. The zip goes to that app's Kudu, the worker is not running, and the action waits out its full
27-minute timeout — five of those at once on a single B1 core is also what starved the *running*
`acco-web` publish. The fix is the state of the switches, not a retry:

- `MAPS_DEPLOY`, `NOTIFY_DEPLOY`, `PAYMENTS_DEPLOY`, `PROVIDER_DEPLOY`, `STAFF_DEPLOY` → **false**,
  because §11B keeps those apps Stopped to keep the core usable. They go back to `true` in §6.6's order,
  in the same action that starts the app.
- `WEB_DEPLOY`, `PORTAL_DEPLOY` → `true`; `ACCOUNT_DEPLOY` → `true` for this change.
- **A `*_DEPLOY` switch must only ever be `true` for an app that is Running.** `node
  Desktop/accofinder-azure/set-var.mjs <NAME> <value>` writes and reads it back; a rerun
  (`POST /actions/runs/<id>/rerun`) re-evaluates `vars` on the *same tested commit*, so no new push is
  needed. Then rerun the apps **one at a time**, waiting for `/api/health` 200 between them.

A failed publish leaves the app untouched: `acco-web` answered `/api/health` 200 with
`uptime_s` 9 048 the whole way through, so the old build kept serving while the new one never landed.

---

## 11D. 2026-10-26 — the auth-hardening work is committed here and must not be pushed yet

> **Status at the end of the same day: it has been pushed.** The conditions below were the gate, they
> were met in that order (§11G), and the account and web services now run `d785f5a`. Read this section
> for the *why*, §11G for what actually happened.

The account service's authentication rewrite (`db/migrations/2026-10-26-auth-hardening.sql`, the
Argon2id hasher, the HMAC code store, the login throttle, the atomic reset) is committed on this
machine. It is **not** deployed, and a `git push` right now would deploy it. This section is why, and
what has to happen first.

Two things were done against Azure today, both inside the "settings only, no deploy" boundary:

- **`acco-account` now has a `CF_CODE_SECRET`.** It never had one, and `src/Core/CodeHash.php` treats
  a missing or short secret as `500 code_secret_not_configured` — so the new image would have answered
  that on every register, verify, resend and forgot-password call from the moment it started. The value
  was generated with `random_bytes(32)`, written to a JSON file outside the repository, pushed with
  `az webapp config appsettings set --settings "@CF_CODE_SECRET.json"`, read back and compared by
  SHA-256 fingerprint only (`58c9af8d`, 64 hex characters), and recorded in
  `Desktop/accofinder-azure/secrets.txt`. The payload file and its sibling were then deleted. The
  development service has a *different* secret, rotated the same afternoon after measuring zero open
  OTP codes and zero live reset links on the dev database.
- **`/api/health` was re-checked after the write, because an app-setting change restarts the app:**
  `{"status":"ok","service":"account","env":"production","database":"ok"}` at HTTP 200. The running
  container is still the previous image, so this only proves the setting write did not break the boot.

What was deliberately **not** done: no migration, no push, no deploy, and no live code send. The last
of those is not shyness — the deployed code is the old build, so it would have written a plaintext
`account.otp_codes.code` row for a mailbox that belongs to nobody, and the new secret has no effect on
it. A delivery test is worth running against production *after* the new image lands, not before.

### The blocker, measured on the Azure database

`node Desktop/accofinder-azure/probe-azure-auth-schema.mjs` (read-only: it queries
`information_schema` and selects nothing from any table) against
`acco-postgres.postgres.database.azure.com:5432/accofinder`, 2026-10-26:

```
account.users.email_normalized     absent    account.otp_codes.code_hash     absent
account.users.status               absent    account.otp_codes.code          PRESENT
account.users.email_verified_at    absent    account.otp_codes.attempts      absent
account.users.password_changed_at  absent    account.otp_codes.max_attempts  absent
account.password_resets.attempts   absent    table account.auth_throttle     absent
account.users rows: 3
```

So production is on the schema this work replaced, and every one of the new columns is a column the
new code reads. Pushing `main` does deploy it: `.github/workflows/account.yml` triggers on
`push: branches: [main]` with `paths` naming `services/account/**` and `Dockerfile*`, both of which the
auth commit touches, and its deploy job gates on `vars.ACCOUNT_DEPLOY == 'true'` — which is the live
value, read from the GitHub API by `node Desktop/accofinder-azure/get-var.mjs ACCOUNT_DEPLOY`
(`WEB_DEPLOY` and `PORTAL_DEPLOY` are also `true`; the other six are `false`).

The failure would not be subtle. Registration and verification write and read `code_hash`, `attempts`
and `max_attempts`; the throttle guards every login through `account.auth_throttle` *before* the
password check; session validation reads `email_verified_at` and `status`. Each becomes a Postgres
"column does not exist" error, which is every account endpoint, for the three members on the server and
for anyone who arrives after them.

### The order that makes the push safe, and the window it cannot remove

`db/migrations/2026-10-26-auth-hardening.sql` is additive **except for one statement**: line 115's
`ALTER TABLE account.otp_codes DROP COLUMN IF EXISTS code`, guarded by the `DO $$` block above it that
refuses to run while any code is still open. That single drop is why there is no zero-downtime order
here, and pretending otherwise is how a deploy turns into an incident:

- Migrate first → the running old image writes the plaintext `code` column, so its next OTP insert
  fails with "column code does not exist". Registration, verification and forgot-password are down
  until the new image lands.
- Deploy first → the new image reads `code_hash`, `attempts`, `max_attempts` and
  `account.auth_throttle`, none of which exist yet. The same three routes are down, plus every login's
  throttle check.

Both directions are the same hole in the middle, so the choice is about the length of the window, not
its existence:

1. **Rehearse first**, on a copy of the Azure database, as approval condition 5 required — including
   the rollback file, and re-running the duplicate-mailbox probe immediately before the migration
   (§9 of `docs/auth-account-recovery.md` explains why the rollback order is "revert the deployment,
   then the rollback file").
2. **Migrate, then push, back to back** — `tools/db-apply.js --allow-remote` with the migration, then
   `git push` in the same sitting, and watch the single `account` run through to its read-back step.
   With three members on the server and codes that expire within `CF_OTP_TTL_MINUTES`, a few minutes of
   the account service's issue paths is the cheapest version of this.
3. **Or split the drop out** into a second migration that runs *after* the new image is answering,
   which is the only variant that leaves the old image working throughout. That is a code change, not a
   runbook change, so it needs deciding before the run.
4. Then the real delivery check: a registration code and a reset link to a mailbox you own, and
   `account.otp_codes` showing only `code_hash`.

Rollback if step 2 misbehaves is not `git revert` — the image is pinned by tag, so `az webapp config
set --linux-fx-version "DOCKER|accoacr.azurecr.io/acco-account:<previous-sha>"` plus a **stop + start**
(§11F lesson 3 — a restart leaves a container app running the image it already pulled) puts the
old build back. It lands on the migrated schema, which every new column in this migration tolerates
(`IF NOT EXISTS` throughout, and the old code never names the new columns) — with the one exception
above: the reverted build needs `otp_codes.code` back, so the rollback file, not the revert, is what
makes that old image usable again.

---

## 11E. 2026-10-26 — five apps reported "not working": four were stopped, one could not boot

Reported as "maps, chat, portal, provider, staff are not working", so each was measured before
anything was changed. The causes were four different things, and only one of them needed a setting.

**What the measurements said.**

| app | found | now |
| --- | --- | --- |
| `acco-maps` | **Stopped** — Azure's own 403 "Web App - Unavailable" page, not our code | Running, `health=200` 0.17 s |
| `acco-provider` | **Stopped** | Running, 200 in ~75–90 s from cold |
| `acco-staff` | **Stopped** | Running, same |
| `acco-chat` | Running but refusing to boot: `DbError: Cannot reach PostgreSQL: ... root certificate file "/root/.postgresql/root.crt" does not exist` → `ERROR: Application startup failed. Exiting.` | Running, `db.ok=true`, `/api/ready` = `database:ok` |
| `acco-portal` | Was already Running/200 — its `/api/ready` is what misled the diagnosis (below) | Running |

`acco-notify` and `acco-pay` were stopped too, and both sit upstream of portal's bell and the notice
trail, so they were started with the rest. **All nine apps are Running now** — which is the first time
this plan has carried all of them at once; the latency sweep below is the only capacity evidence that
exists, because `az monitor metrics list` on `acco-basic` returned **zero data points** for
`CpuPercentage`, `MemoryPercentage` and `HttpQueueLength` over a 30-minute window. Response times with
nine up: 0.19–0.61 s per app, `web 0.378 / portal 0.424 / account 0.480 / maps 0.609 / provider 0.268 /
staff 0.262 / chat 0.206 / notify 0.195 / pay 0.188`.

**Chat's fix was one app setting, and it is the reusable finding.** `services/chat/app/core/config.py`
derives `sslmode` from the host (`db_sslmode`, ~:184 — non-loopback ⇒ `verify-full`) and `dsn()` (~:73)
emits `sslmode=` but **never** `sslrootcert=`; the comment at :62 says empty "means do not say", which
libpq reads as `prefer`. On the container that leaves libpq looking for `/root/.postgresql/root.crt`,
which does not exist. libpq does read `PGSSLROOTCERT` from the environment, so
`az webapp config appsettings set --name acco-chat --settings PGSSLROOTCERT=/etc/ssl/certs/ca-certificates.crt`
+ restart made it boot — no push, no deploy, no image change. Two traps worth writing down:

- from Git Bash an absolute POSIX path is **mangled into a Windows one** unless `MSYS_NO_PATHCONV=1`
  is on the command line. The first attempt stored `C:/Program Files/Git/etc/ssl/certs/ca-certificates.crt`
  and did nothing, which is why the eight polls after it all failed. Read the value back with
  `appsettings list` before believing a settings write.
- a healthy `acco-chat` after the restart is proof the CA path resolved; a 503 for 4 × 60 s and then
  200 in 17.3 s is a cold container, not a second failure. Poll past 000 before debugging.

The durable version of this belongs in the code, not the portal: chat should emit `sslrootcert` the way
`services/account` does with `CF_DB_SSLROOTCERT`, so a recreated app is not silently un-bootable.

**Portal's `/api/ready` says `ok` about a peer it has never spoken to.** With `acco-notify` and
`acco-pay` Stopped it still reported `notify:"ok", payments:"ok"`, because
`services/portal/src/core/NotifyClient.js` `peerStatus()` only asks the HTTP client's *circuit breaker*
whether it has tripped. A breaker that has seen no traffic has never failed, so a stopped peer reads
green until a real request proves otherwise — which is exactly how four apps came to be described as
broken with a dashboard saying ready. The fix is for readiness to make (or cache) a probe request per
peer rather than assert from an idle breaker.

**Two things no restart can fix, and both were already on this document's open list:**

1. **Sign-in cannot persist anywhere.** The session cookie is built with `CF_COOKIE_DOMAIN`, whose
   default in `services/account/src/Core/Config.php:121` is `.accofinder.localhost`; `Domain=` is only
   omitted when the spec's domain is empty (`src/Core/Response.php:~145`), and `Config::get()` treats an
   empty *environment* value as unset, so setting `CF_COOKIE_DOMAIN=""` in Azure does **not** produce a
   host-only cookie — it falls back to the `.localhost` default, which a browser refuses to store for a
   `*.azurewebsites.net` response. So a login can stick on one host only after a code change, and it
   still cannot be shared across the nine hosts: §5.0 and §16.1 record why `.azurewebsites.net` is on
   the Public Suffix List. This is the domain decision, not a settings gap.
2. **`acco-maps` has no map provider.** Its own `/api/health` answers `mapbox:false, google:false,
   provider:"auto", capabilities:{geocode:["nominatim"], route:[]}` — so address search runs on
   Nominatim and directions have **no** provider at all. `CF_MAPBOX_ACCESS_TOKEN` is §16 item 2's
   still-blank line; nothing here can be fixed by starting anything.

**What was not touched:** no push (`35efb70`, `6dadfe6`, `9cf4d85` are still local for the reason in
§11D), no deploy, no migration on the Azure database, no user data, and no change to any app other
than `acco-chat`'s `PGSSLROOTCERT` and the nine `state = Running`.
*(Superseded the same day: §11G records the migration and the push, on the owner's instruction.)*

---

## 11F. 2026-10-26 — "I sign in as landlord and I don't land anywhere": three stacked defects

Symptom reported from the live site, so each step was walked with `curl -D` against the deployed apps
rather than inferred. The landlord's path is `acco-portal/` → 302 →
`acco-account/login?next=https://acco-portal.azurewebsites.net/` → `POST /api/login` → JS redirect.
Three separate things are wrong on that path, and only one of them was fixable without a deploy.

**1. The session cookie is never stored — and that is the whole symptom.** Proven live, without needing
a password, because the *clearing* cookie is built by the same function as the real one:

```
POST https://acco-account.azurewebsites.net/api/logout   →  200
Set-Cookie: cf_session=; Max-Age=0; Path=/; Domain=.accofinder.localhost; HttpOnly; SameSite=Lax; Secure
```

RFC 6265 §5.2.3 discards a cookie whose `Domain` is not the request host or a parent of it, and
`accofinder.localhost` is neither for `acco-account.azurewebsites.net`. So the successful-login response
is discarded exactly like this one, no app ever sees a session, and every signed-in page bounces back to
the login screen. `Config.php:121` supplies that default, `Response.php:~145` omits `Domain=` only when
the domain is empty, and `Config::get()` treats an **empty environment value as unset** — which is why
there is no setting that produces a host-only cookie either. The only real cures are §16.1's domain
(make the apps subdomains of one name you own, then `CF_COOKIE_DOMAIN=.thatname`) or a code change.

**2. The role landing sent people to hosts that do not exist — FIXED by settings, no deploy.**
`PageController::serviceUrls()` (~:112) builds each portal URL as `<prefix>.<CF_PLATFORM_URL host>` and
lets `CF_PORTAL` / `CF_PROVIDER` / `CF_STAFF` / `CF_CHAT` / `CF_ACCOUNT` override it. None of the five
were set, so the deployed login page was rendering:

```
"landlord":"https://portal.acco-web.azurewebsites.net"   ← invented host, 404 at Azure
```

The dev pattern (`portal.accofinder.localhost:3020`) had been carried into production as a prefix trick
that only pays off once a real domain exists. Setting the five keys to the actual app hosts fixed all
three pages of that flow at once — `/login`, `/verify` and `/register` all render
`"landlord":"https://acco-portal.azurewebsites.net"` now, which is the fix for "after email verification
I don't go anywhere" as far as a setting can reach it.

**3. The container kept its old environment through `az webapp restart` — the operational lesson.**
After `appsettings set` (read back from Azure, values confirmed present) and `az webapp restart`, the
page still rendered the invented host across six polls. A full `stop` + 15 s + `start` picked the new
settings up on the *third* poll (403, 503, then 200 as the container came back). For `acco-account`
— the one app that is a custom container — **settings changes need a stop/start, not a restart**; a
restart is enough for the zip-deployed Node/Python apps. Reading the setting back from `az` proves the
write, not that the process adopted it: check the behaviour the setting is supposed to change.

**Why fix 2 did not make sign-in work.** Landing on a real portal host while the cookie is still
discarded just shortens the loop — the portal still 302s to `/login`. Defect 1 is the gate, and it is
§16.1: no host value under `azurewebsites.net` can carry a shared cookie, because the suffix is on the
Public Suffix List.

**Also seen, not yet acted on:** `acco-web`'s own "Sign in" link is
`acco-account…/login?next=%2F` — a path relative to the *account* app, so a seeker who signs in from the
site lands on the account service's landing page instead of back on the site; and `POST /api/login`'s
401 carried no `Access-Control-Allow-Origin` header at all, so any browser call made from a different
origin cannot read the error (the page works today because the login form is served by the account app
itself).

---

## 11G. 2026-10-26 — the auth migration ran on Azure, then the push: the whole sequence, measured

The owner was shown that a plain push would put the new image on an un-migrated database and chose
**"run the Azure migration, then push"**. That is what happened, in this order. Every number below is
from a probe or a CI log run on the day, not from the plan.

**0. Back up first.** `pg_dump 18.6` (`C:/Program Files/PostgreSQL/18/bin`) dumped schema `account`
before anything was written: `Desktop/accofinder-azure/backup-account-2026-10-26.sql`, 19 940 bytes,
279 content lines, `--no-owner --no-privileges`, password supplied in the child's `PGPASSWORD` only.
That file holds live `password_hash` values: it stays outside the repository, and it is the thing to
restore if the migration ever has to be undone by data rather than by DDL.

**1. `acco_owner` cannot migrate this database.** The first statement,
`ALTER TABLE account.users …`, answered `must be owner of table users`. A read-only owner listing
(`probe-azure-owners.mjs`) shows why: **every table in schema `account` is owned by `acco_admin`** —
the Administrator login typed when the Flexible Server was created — not by `acco_owner`, which holds
DML privileges but never created these tables. `db-apply.js` rolled the attempt back and committed
nothing, which is the behaviour its `--file` path documents.

**2. `--check` is not a dry run for `--file`, and that nearly wrote to production.** `db-apply.js`
plays a `--file` migration's own `BEGIN`/`COMMIT` verbatim on one connection — that is what makes the
OTP guard in §11D real — so the `--check` flag is never consulted on that path. The earlier "check"
only avoided writing because it failed at statement 1. For a genuine rehearsal there is now
`Desktop/accofinder-azure/dryrun-azure-migration.mjs`: it strips the file's `BEGIN`/`COMMIT`, sends the
rest as one transaction and issues `ROLLBACK` itself. Against Azure it reported
`still_has_code=0, added_code_hash=1, added_attempts=2, added_email_norm=1, auth_throttle=account.auth_throttle`
and then wrote nothing. `apply-to-azure.mjs` now refuses `--check` outright rather than letting the next
reader repeat this mistake, and takes `--as-admin` for the role question in step 1.

**3. Applied as `acco_admin`: 22/22 statements, no failure.** The OTP guard passed on its own terms
(zero open codes at apply time), the plaintext `code` column went, and both `GRANT`s landed.

**4. Post-migration verification** (`verify-azure-auth-migration.mjs`, read-only):

| question | answer |
| --- | --- |
| `account.users` | 3 rows — unchanged; `email_verified_at` now set on **2** |
| `account.sessions` | 2 rows, both still unexpired — **nobody was signed out** |
| `account.otp_codes` | 6 historical rows, 0 open, `code_hash`/`attempts`/`max_attempts` present, `code` gone |
| `account.password_resets` | 0 rows, `attempts` present |
| `account.auth_throttle` | exists; `acco_owner` may write, `acco_service` may read — and `acco_service` proved its own `SELECT` by running it |
| `otp_codes_purpose_check` | four purposes including `login_2fa`, so `POST /api/mfa/request` stops failing on SQLSTATE 23514 |
| `users_email_normalized_key` | present, and zero rows disagree with `lower(btrim(email))` |

**5. The push, and the window §11D warned about.** `git push` sent `2d8f574..d785f5a` at 15:22Z. Exactly
two workflows started — `account` and `web` — because only those service directories changed, and only
those two `*_DEPLOY` variables are `true`. Both ran green: `account` lint + image build in 40 s, publish
+ deploy in 134 s, with `Point acco-account at this commit's image` and `Confirm the runtime and the app
state` both succeeding. `az webapp config show` then read
`DOCKER|accoacr.azurecr.io/acco-account:d785f5a2b99bc833ce64b4c10d6ebe4668648d30`. The DROP-COLUMN
window between step 3 (~15:21Z) and that cutover (~15:26Z) is real: during it the *old* image could not
issue a code, because the column it writes had already gone. Five minutes on a Sunday afternoon with
three members and no traffic is the cost of doing the migration before the image instead of after; the
third option in §11D (split the DROP into a post-deploy migration) is the one that removes the window
entirely, and it remains available.

**6. Proof the new code is the thing answering, not just the tag.** `GET /api/health` → `ok`, database
`ok`, eight polls 0.29–1.26 s; `/login` 200 / 17 206 B, `/register` 200 / 18 771 B, `/forgot-password`
200 / 10 401 B. Then one deliberate bad password against `POST /api/login` — with
`X-Requested-With: fetch`, which the CSRF gate requires, and an address that does not exist — answered
`401 invalid_credentials` and left **two rows in `account.auth_throttle`**: `login|account|probe-…` and
`login|address|c08a03e1…`, each `attempts=1, blocked_until=null`. That is the new throttle writing to
the new table on the deployed database. Both rows are mine, from this probe; they age out with the
window and are not member data. `acco-web` came back up on its own commit (200, `uptime_s` consistent
with a 15:26Z boot) and `acco-portal` / `acco-staff` still answer 200.

**7. What this deploy did *not* fix.** §11F defect 1 is untouched: `CF_COOKIE_DOMAIN` is still unset, so
the session cookie is still `.accofinder.localhost` and still discarded by the browser, so **signing in
on the deployed site still goes nowhere**. That is #265 and it needs the domain, not a deploy. Also
still absent from Azure's settings, which means the code's own defaults are what runs:
`CF_OTP_TTL_MINUTES`, `CF_OTP_MAX_ATTEMPTS`, `CF_RESET_TTL_MINUTES`, `CF_LOGIN_MAX_ATTEMPTS`. If the
numbers in those defaults are not the numbers the product wants, they are now a settings change and a
stop/start, not a code change.

**Rollback, if it is ever needed:** the image is pinned by tag, so
`az webapp config set --resource-group AccoFinder --name acco-account --linux-fx-version "DOCKER|accoacr.azurecr.io/acco-account:2d8f574c40468b9b0f2e7ebf06db8cf710c06abd"`
followed by a **stop + start** (not a restart — §11F lesson 3) puts the previous build back, and
`db/migrations/2026-10-26-auth-hardening.rollback.sql` restores the `code` column it needs. Run
`probe-azure-owners.mjs` for the open-OTP count before rolling the schema back, and re-check the
zero-duplicate-emails answer, because the rollback reinstates the case-sensitive `users_email_key`.

---

## 11H. 2026-10-26 — the session-check screen went live, and the deploy that put it there was a lie for one probe

`3aeea72` added `GET /session-check` (§2 of `docs/auth-account-recovery.md`): the post-sign-in handoff that
says "your browser did not keep the session" instead of quietly re-showing the login form. The owner said
**"push"**, so this is what the push did, including the part that did not work the first time.

**The run was green and the app was old.** `git push` sent `12c40a9..3aeea72`. Exactly one workflow started
— `account`, because the commit touched `services/account/**` plus one doc, `ACCOUNT_DEPLOY=true`, and no
other service's paths matched — run `40360129375` took 189 s from 16:32:38Z and reached
`completed success`, and
`az webapp config show` read back
`DOCKER|accoacr.azurecr.io/acco-account:3aeea7212cb5d5dfd2928861ef87cf263e6d520c`. The first live probe
after that answered `/healthz` 200, `/login` 200, **`/session-check` 404** — and the 404 body was this
service's own `templates/error.phtml` (`<title>not_found</title>`), not Azure's welcome page. So PHP was
answering, routing worked, and the route was simply not in the code that was running: the *configured* tag
and the *served* image were two different things.

**Why: `az webapp restart` does not make a container app re-pull.** The workflow's deploy step set
`linuxFxVersion` and then restarted. App Service pulls the image at container **start**, and a restart is
not a start of a new container — this is §11F lesson 3, already written down for settings and already
worked around by hand twice, and the workflow had simply never been corrected. Nothing I did between the
two probes changed Azure (both were reads: `webapp show`, `config show`, `acr show-tags`, `curl`); the
second probe, later the same day, answered `/session-check` **200** with the new screen, and `/login`'s
HTML contained `cfAfterSignIn` — the shared helper this same commit added to `templates/layout.phtml`. That
is the pair of proofs: the route exists and the templates are new, so the image now serving is `3aeea72`.
The gap between the two probes is the window a green run used to be able to hide. Neither probe carries a
timestamp, so what is on the record is the *order* of the two answers — 404, then 200 — rather than the
length of the window.

**The fix is in `.github/workflows/account.yml`, and it deployed itself.** `az webapp restart` became
`az webapp stop` → `az webapp start`, followed by a poll of `https://acco-account.azurewebsites.net/healthz`
that fails the step if the app never answers, so "configured" and "serving" are no longer reported as one
fact. Parsing verified locally (js-yaml loads the file; the rendered step passes `bash -n`). The owner then
said **"push"**, and the push proved the change: the step's own log line reads
`GET https://acco-account.azurewebsites.net/healthz -> HTTP 200 (after 1 poll(s))` at 16:51:55Z, about 18 s
after the step began, and `az webapp config show` now reads
`DOCKER|accoacr.azurecr.io/acco-account:20b75a33fc28d5f9ce55da1f71723c085924c044` — the running tag equals
the running commit for the first time, which is the thing a restart used to be able to fake.

**The recycle still has a cold moment, and it is worth knowing the shape of it.** Two minutes after that
green step, three requests from this PC to `acco-account` returned `000` — connection, not status — while
`acco-web` and `acco-portal` answered 200; ninety seconds later the same three URLs were 200/200/200, and
`az webapp show` reported `Running` when sampled between the two sets of probes. So the step's own
`/healthz` proof is the authoritative one, and a `000` from outside in the minute after a stop/start is the
container coming up, not a failed deploy (§6.4's rule, now seen on the container path too).

**A workflow edit is not a one-app push, and this is the fact to remember before the next one.** Every one
of the nine `on.push.paths` filters includes `.github/workflows/**`, so `git push` of this single file
started **nine** workflows. Six stopped at their test/build jobs because their `*_DEPLOY` variable is
`false`; `account`, `web` and `portal` each redeployed, because those three switches are the ones that are
`true`. All three finished green (`web` 16:51, `portal` 16:52, `account` 16:52), and both zip apps answer
200 afterwards (`https://acco-web.azurewebsites.net/`, `acco-portal` `/api/health`). The cheaper alternative
for a future pipeline edit is `workflow_dispatch`, which runs the same file without touching the other eight.

**What the live screen actually says, measured rather than imagined.** `az webapp config appsettings list`
shows `CF_COOKIE_DOMAIN` is **absent** from the account app (§11G point 7 said the same and this re-read
confirms it), so the code's default `.accofinder.localhost` is what the cookie asks for, and the
domain-mismatch branch is the one a deployed visitor gets. Its text prints both measured values — you are
on `acco-account.azurewebsites.net`, the cookie asks to be stored for `.accofinder.localhost` — and closes
with "This is the deployment, not your password." Three links and nothing else can move the visitor — check
again, open the target anyway, log in again: there is
no `meta http-equiv="refresh"` (0 hits in the served HTML) and no redirecting script of its own — the page
does carry the layout's shared helper block, which is only `fetch` code, and the screen re-checked clean on
the redeployed image (`/session-check` 200, `/login` 200 with `cfAfterSignIn` in it, `?next=` for an
off-site host 200 rather than a redirect).

**One consequence of the missing domain that this screen makes visible.** `NextUrl` accepts an absolute
`?next=` only when its host is inside the cookie domain, so on Azure *every* absolute target is rejected and
the handoff falls back to `CF_PLATFORM_URL`. Verified with two hostile-to-silly probes against the live
route: `?next=https://evil.example/x` and `?next=/session-check` both rendered 200 with `evil.example`
appearing **0 times** in the body and the "Open anyway" link pointing at `https://acco-web.azurewebsites.net`.
That is correct behaviour — no open redirect — but it also means the cookie-domain setting is load-bearing
for more than the cookie: fixing #265 fixes the redirect whitelist in the same line.

**What this section still cannot claim:** the signed-in branch of `/session-check` — the 302 to the platform
with a kept session. It is proven in `services/account/tests/cases.php` case 26 against a real session row,
and it cannot be proven on Azure until a browser can hold a session there, which is #265 and needs the
domain. The 404-on-first-probe and the 200-later are both reported as they happened; the deploy step that
now waits for `/healthz` is what stops the next reader from having to find that out from a browser.

---

## 12. Stage 9 — the phone app

**This stage waits for the domain.** The deployed shape of the app is "one host per service, derived from one name you own": `accofinder.co.za` becomes `account.accofinder.co.za` and `portal.accofinder.co.za`. Azure's free host names do not follow that pattern — the account app is `acco-account.azurewebsites.net`, not `account.<something>` — so there is no value to type into Diagnostics that reaches a domain-less deployment, and `origins.js` is not the thing that is wrong. Until Stage 5 runs, the phone stays on the Wi-Fi addresses it uses today.

The mobile app needed a real change for this, and it has one: `apps/mobile/src/api/origins.js` now decides the topology from the single host value, so `192.168.0.18` means "one machine, three ports, http" and `accofinder.co.za` means "one host per service, https, no port". `tools/app-origins-check.js` proves that rule without a phone (51 assertions, all passing today), including the trap that made this necessary: Expo Go reports `192.168.0.18:8081`, and using 8081 as a service port dials the bundler and reports a healthy platform as dead.

To point a build at the deployed platform, create `apps/mobile/.env.local` with one line:

```
EXPO_PUBLIC_CF_HOST=accofinder.co.za
```

That file does not exist yet, and `apps/mobile/.env.local` is the form to use because `apps/mobile/.gitignore` already ignores `.env*.local` — a plain `.env` there would show up as an untracked file waiting to be committed. (No `https://`, no path. Expo inlines `EXPO_PUBLIC_*` at build time, so changing it means a new build, not a reload.) To test it *right now* without building anything: open the app in Expo Go, **Settings → Diagnostics → the address field**, and type the domain. Diagnostics then shows one host per service and its reachability probes hit the deployed hosts — which is also the fastest way to confirm the mobile path works before you spend an hour on a build.

Things that are true about the app on a deployed platform:
- It stores nothing about the session itself; the React Native cookie jar holds `cf_session` because the app talks to the same host the browser story describes. No code change is needed for the domain move, and there is no per-service host to type.
- Deep links and "share listing" URLs come from `CF_PUBLIC_URL` on the web service, so a mismatch between that and what the app shows is a bug you will see as two different URLs for one listing.
- Sign-in works only if `account.accofinder.co.za` is reachable over https with a valid certificate — the phone will not accept the self-signed convenience of LAN preview.

---

## 13. Stage 10 — keep it alive: backups, logs, alerts

1. **Backups.** Database: the Flexible Server keeps automatic backups (7 days default, retention is a parameter) — confirm **Backup** in the server blade shows a policy, and note that backup storage beyond the provisioned size is billed. Apps: no action; the artefact is the backup, because it is reproducible from a commit. The thing with no backup in this whole design is uploaded photo bytes on `/home/data` for provider evidence — if that matters, say so and I will add a Blob copy rather than pretending the disk is durable.
2. **Logs.** **Monitoring → Log stream** per app is the day-to-day tool. For anything you want to search later, turn on diagnostic settings to a Log Analytics workspace, and understand that this is a real cost line (ingest is billed per GB) — start with `Warning` level and only raise it when debugging.
3. **Alerts**, three, on the app plan or per app (**Monitoring → Alerts → + Alert rule**):
   - *Availability* — "Http Average Response Time" is not what you want first; use the platform's **Http Requests** failure metric, and alert if any app returns ≥ 500s.
   - *Health check failures* — the `/api/health` path from §6.1 exists precisely so this metric means something.
   - *Database connections* — alert near the ceiling from Stage 3.3; a pool exhaustion looks like a hung website, and a text message 20 minutes before is worth the five minutes of setup.
4. **A weekly 10-minute habit:** open `https://accofinder.co.za`, sign in, look at the one thing that is yours. The failures that hurt are the ones where every page still loads but a background service quietly stopped.

---

## 14. Stage 11 — cost guards and how to take it all down

- Budget (**Cost Management → Budgets**) at 1.2× the §2.1 total, with an email alert at 80%. The bill-shock mechanisms on this platform are: someone scales the plan to Standard "to try something", a Postgres disk grows, egress from a busy media host, a forgotten second region, and — since the container decision — the registry's flat ≈ R90/month, which is invisible until you look for it in a bill filtered by resource type.
- Before you delete anything: take a **read-only snapshot of the database** (`az postgres flexible-server backup` or download the .dump) and write down every app setting that is not in a `.env.sample`. For `acco-account`, the image tag it was running is worth writing down too: `az webapp show --name acco-account --resource-group <resource-group> --query linuxFxVersion -o tsv` prints it, and it is the only record of which commit was live.
- Teardown, in the order that refuses nothing — apps before the registry, because a container app pointing at a deleted registry is an app that cannot be deleted by the group without a fight:

```bash
az webapp delete --name acco-account --resource-group <resource-group>   # the container app, first
az webapp delete --name acco-web --resource-group <resource-group>       # …repeat per zip-deployed app
az acr delete --name accoacr --resource-group <resource-group>           # the image store
az appservice plan delete --name acco-basic --resource-group <resource-group> --yes
az postgres flexible-server delete --name acco-postgres --resource-group <resource-group> --yes
az storage account delete --name accofinderstore --resource-group <resource-group> --yes
az network dns zone delete --name <domain> --resource-group <resource-group> --yes  # Azure DNS only
az group delete --name <resource-group> --yes --no-wait                  # the lazy, complete version
```

The domain itself is not an Azure resource; unregistering it happens at the registrar. Delete the nameserver delegation only after the zone is gone, or the registrar will keep serving a broken DNS.

---

## 15. Stage 12 — what I changed in the code, so a deploy is possible

Everything below is committed and pushed — the code landed as `9b29c14`, with these runbook corrections riding on top of it — and tested as far as this machine allows, then again further by the pipelines it describes. This is the list to read if you want to know why a setting exists.

1. **`PORT` is honoured.** `services/*/src/core/Config.js` (maps, portal, staff, provider, notify, payments) reads `CF_PORT` → `PORT` → the service default, with a comment naming the symptom (a silent 502, because an App Service app gets exactly one routable port and it is the one Azure tells it about). `services/chat` honours `PORT` too. `services/account` does not need any of this: as a container it is bound to 8080 by its own Apache config, which is why §1 rule 2 in Stage 6 draws the distinction.
2. **TLS to Postgres for every service.** New `Config.dbSsl(mode, host)` in notify, payments, provider, staff, web and portal: unset means "no TLS on loopback, verified TLS beyond it", which is the Azure requirement expressed without a setting nobody remembers. `CF_DB_SSL` accepts `disable`/`require`/`no-verify`/`verify-full` and throws, naming the value it was given, on anything else. Chat got the same rule in Python (`db_sslmode`, libpq vocabulary), and the PHP service already had `CF_DB_SSLMODE`.
3. **The database name defaults are all `accofinder`.** notify, payments and staff were defaulting to `acco_notify`, `acco_payments` and `acco_staff` — databases that have never existed on any server, as a live cluster probe confirmed. Comments in those files now say so, and `db/schema.sql:821` stopped describing the notify engine as owning its own database.
4. **Sibling links are not hardcoded to `http`.** `Config.publicOrigin(sub, domain, scheme)` plus `CF_PUBLIC_SCHEME` in notify, payments and provider, derived from `CF_ENV=production` → `https`. Before this, a deployed notification email could contain `http://portal.accofinder…`, which is a redirect that strips a Secure cookie.
5. **Upload directories can leave the docroot.** `CF_STORAGE_DIR`/`CF_STAGING_DIR` in provider and portal, resolved absolutely. `services/provider/test/evidence.test.js` got a functional test that the store root, the mount and the uploader all follow the setting (provider suite: 59/59 passing).
6. **`.env`, logs and uploaded bytes are out of every artefact.** `.github/workflows/_service-node.yml` and `chat.yml` zip exclude lists, `scripts/package-account-deploy.mjs`'s leak guard for the same, and (since the container decision) `.dockerignore` for the image. The `.env` rule is about a person, not tidiness: the same zip command runs on a laptop where those files hold live dev passwords — and in an image, a leaked file is not one bad deploy but a layer that survives every rebuild.
7. **The PHP artefact is a real artefact** — `scripts/package-account-deploy.mjs` bundles `shared/ui` to `public/static`, installs `services/account/deploy/nginx-default` as the artefact-root `default`, writes the zip itself so Windows and Linux agree, and self-checks the output. I verified the archive opens, contains both, and contains no `.env`. Since the container decision this is the **incident fallback** rather than the deploy path (§6.4), and the script's own header says so in those words.
8. **The shared design system resolves inside an artefact.** Every Node service mounts `shared/ui` at `/static` from the repo path *or* the bundled copy, so `cp -R shared/ui` in CI is what makes a deployed page styled.
9. **`services/maps` has a pipeline** (`.github/workflows/maps.yml`) — it has no dependencies and no design system, so it could not use the reusable one.
10. **`tools/db-apply.js` can go to a real server** — `--allow-remote`, `--bootstrap` (creates the two roles, passwords from `CF_OWNER_DB_PASSWORD`/`CF_SERVICE_DB_PASSWORD`, never printed), forced TLS beyond loopback, refusal to send the dev login anywhere, and a `current_database()` guard against a pooler that ignores the database name.
11. **The mobile app knows the platform has a domain** — `apps/mobile/src/api/origins.js` and `config.js` (both shapes from one host value), Diagnostics and Settings now explain the topology they are actually using, and `tools/app-origins-check.js` proves it offline.
12. **`services/account` deploys as an image, and the image carries every decision the portal used to make.** Four new files and one rewritten pipeline:
    - `services/account/Dockerfile` — `php:8.4-apache`, `pdo_pgsql` compiled in, `opcache` enabled, the service at `/var/www/html`, `shared/ui` at `/var/www/html/public/static`, Apache listening on 8080 because that is the one port a container app is handed.
    - `services/account/deploy/apache-acco.conf` — the site file, including the worker cap (10) that keeps ten PHP processes off a 1.75 GiB instance, and `Require all denied` for `src` and `templates` so a bad rewrite cannot serve source.
    - `services/account/deploy/acco.ini` — `memory_limit = 128M`, errors to stderr, `display_errors = Off`, `expose_php = Off`, OPcache warm.
    - `.dockerignore` at the repository root — `.env`, keys, `node_modules`, logs, storage, `build/`, the other eight services. The rule that kept a dev password out of a zip now keeps it out of an image layer, where it would have been permanent.
    - `.github/workflows/account.yml` — builds that image on every push, then asks it three questions before pushing anything to Azure (§6.3), then deploys by tag.

13. **The pipelines deploy by federation, and there is no deployment secret left.** `.github/actions/azure-oidc-login/action.yml` is new; `_service-node.yml` lost its `PUBLISH_PROFILE` secret and gained `azure/login` + a read-back of the runtime and the app state; `maps.yml` and `chat.yml` do the same in their own jobs; `account.yml` pushes with `az acr login` and deploys by rewriting `linuxFxVersion` to the commit's tag. Every workflow that deploys now declares `permissions: id-token: write`, in the caller as well as in the reusable file. `tools/deploy/make-publish-profiles.mjs` and `probe-from-app.mjs` are deleted, because both existed only to use credentials Azure would not issue — Stage 7.1 is the reason, and Stage 6.5 is what that deletion postpones.

14. **`tools/deploy/scan-staged-secrets.mjs` — the gate that runs before anything is pushed.** It reads the credential-shaped values out of `Desktop/accofinder-azure/secrets.txt` and every ignored `.env` in the tree, looks for each one in the staged content (`git show :<file>`) or in a committed tree (`--ref HEAD`), and prints *key names and file paths only* — never a value, not even a prefix, because this output is the kind of thing that gets pasted into a chat. `--allow-list` drops a hit that already exists in `HEAD`, which is the difference between "this commit leaks a password" and "this repository has always shipped one dev fallback". Both choices in it were forced by being wrong first: the first draft matched any `.env` value at all and produced 364 findings (`CF_ENV=production` is not a secret), and the allow-list search originally went through a shell string, which a password containing `$()` would have turned into a command — it now passes the value to `git grep` as an argv element. Run it as `node tools/deploy/scan-staged-secrets.mjs --allow-list` before every push; exit 1 means do not push. Its first real use found that two values, `CF_INTERNAL_SECRET` and the chat `CF_DB_PASSWORD`, are this repository's long-standing dev placeholders and have been in history since the first commit — which is why it prints *which* keys it allowed rather than a bare count.

**Verified on this machine:** all fourteen items above as far as a machine with no Azure *and no Docker* can reach — the account zip is a valid archive with the expected contents and no secrets; a Node service laid out exactly like a deployed artefact binds `PORT`, boots, and serves `/static/accofinder.css`; notify and payments reach the shared `accofinder` database (`/api/ready` reported `database=ok`, payments 200); the three browser-facing suites pass from inside their own folders (portal 143/143, provider 59/59, web 84/84); the origins check passes 51 assertions; all 55 of the account service's PHP files parse under 8.4.25; and all ten workflow files plus the composite action parse as YAML, so `account.yml` will at least start before it can fail. One of those checks is worth calling out, because a gate that never fails is a gate nobody trusts: I ran §6.3's extension assertion against this PC's own PHP, and it did what it is supposed to do — printed `missing extension: pdo_pgsql` and exited 1. The same one-liner will therefore only pass in the pipeline when the image genuinely has all three. The pre-push gate from item 14 was tested the same way: a file containing a real Azure password was staged, the tool printed its key name and exited 1, and the commit was blocked until the file was unstaged.

**Now verified by CI rather than by me, because CI had Docker and I did not:** the image builds; `pdo_pgsql` compiles against `libpq-dev` in that base image; the Apache configuration parses (`Syntax OK`) and starts under `mpm_prefork`; the web SAPI serves `/static/accofinder.css` with HTTP 200 (52 115 bytes) from inside the image; and the application reaches the `pgsql:` PDO driver, failing only on the connection a GitHub runner does not have (§6.3 has the table, the two bugs, and the 500's stack trace). §7.5 has the same result for the other eight services.

**Still only the first real deploy can answer:** that the service principal's OIDC token is accepted by `azure/login` and that the token's roles are enough to write to the app; that `az acr login` pushes and the app then *pulls* — the registry credential and the app's `DOCKER_REGISTRY_SERVER_*` trio have never carried a byte between them; and that nine apps fit one B1 instance under traffic. Every one of those is Azure's, not the code's, and each has a stage above where you find out cheaply.

**Still only Azure's to answer:** that nine apps fit one B1 instance; that App Service's front end proxies WebSockets the way chat needs at your scale; that the managed certificate issues for every subdomain; what the outbound IP actually is; and that Paystack's webhook signature check passes against their live endpoint. Each has a named place in the stages above where you will find out cheaply.

**One local limitation to be honest about, and it is broader than the extension:** this PC's PHP has no `pdo_pgsql`, no `openssl` and no `opcache`. So the parts of the account service that have never executed here are its database layer and `src/Core/Crypto.php` — the AES-256-GCM envelope around a tenant's national ID number. The code and its guards are readable and I have read them; the encryption has run on a machine for the first time only when a deployed container does it. The pipeline asserts the extension exists before it lets that code ship, which is the strongest statement available from a laptop.

---

## 16. What I still need from you to run the next stage

Four of this section's questions are now closed by evidence rather than by answer: the resource group is `AccoFinder`; the region is `southafricanorth`; the plan is `acco-basic` at B1 and the registry is `accoacr`, both named as §16 used to ask; and Always On is already set per app — `true` on `acco-web`, `acco-account`, `acco-portal`, `acco-provider` and `false` on the five quiet ones, read back from `az webapp config show --query alwaysOn` on 2026-10-14, which is exactly §2.3's arithmetic applied. What is genuinely still open:

1. **The domain, and the two decisions from §5.0 that come with buying it** — the name itself, and whether Azure or the registrar answers DNS. Until you stand at a registrar's search box I cannot make Stages 5, 9 or the cross-service sign-in concrete, because no host value produces `acco-account.azurewebsites.net` as a cookie domain: `.azurewebsites.net` is on the Public Suffix List and browsers refuse it (§5.0 has the evidence and the can/cannot table). Every `accofinder.co.za` in this document is a placeholder I wrote, not a name you gave, so it stays wrong until you say the real one. This is the item that gates the last third of the plan; Stages 6–7 can carry on regardless.
2. **The nine blank lines in `Desktop/accofinder-azure/secrets.txt`** — read out of the file rather than remembered: `CF_BREVO_API_KEY` and `CF_BREVO_FROM_EMAIL` (verification and reset mail), `CF_PAYSTACK_SECRET_KEY`, `CF_PAYSTACK_PUBLIC_KEY` and `CF_PAYSTACK_WEBHOOK_SECRET` (taking a payment and proving a webhook came from Paystack), `CF_MAPBOX_ACCESS_TOKEN` (address search and routing in `acco-maps`), and `CF_TWILIO_ACCOUNT_SID` / `CF_TWILIO_AUTH_TOKEN` / `CF_TWILIO_FROM` — the last three belong to the SMS path that `services/notify` and the account service's `TransportFactory` will use for a code by text. The file's other thirteen lines are already filled, and they are the ones this run made itself: the Postgres admin and the two database logins, `CF_INTERNAL_SECRET` and `CF_IDENTITY_KEY`, the blob SAS, the display name for Brevo mail, and the three registry credential lines. `apply-settings.sh` refuses to push an empty value, so the thirteen go and these nine wait. Until they are filled and that script is re-run, the apps will deploy and answer `/api/health` but cannot send a verification email, take a payment, or draw a map. Say the word if you want the settings that *are* present pushed first, so the missing ones are a named gap rather than a silent one.
3. **The GitHub clicks, which are Stage 7.4** — twelve variables in total (three `AZURE_*`, nine `*_DEPLOY`), all of them copyable out of `github-checklist.md`. Nothing in this deployment asks you for a secret, and I am not able to write to your repository settings from here, so this is the one stretch where the mouse is yours. Adding a required reviewer to the `production` environment is the same five minutes spent on the cheapest safety net the platform has.

And one handoff that is not a question: the code and the pipelines are committed and pushed, and the build half of every one of them has run green on a GitHub runner (§7.5). The question that paragraph used to pose — whether `services/account/Dockerfile` builds at all, with `pdo_pgsql` compiling against that base image as the specific unknown — **was answered on 2026-10-14, and the answer is yes**: the image builds, its three extensions are loaded, Apache parses the shipped configuration, starts under `mpm_prefork`, serves the design system at `/static` with HTTP 200, and reaches the `pgsql:` driver through the web SAPI (§6.3 has the table and the two bugs the checks caught on the way). What has never run, and cannot until you add a variable, is the two Azure-facing steps: `azure/login` exchanging the run's OIDC token, and the deploy. If the first one goes red, paste the message rather than guessing at it — the two Azure-side failure shapes in §6.4 each have a one-line fix I can make from here.
