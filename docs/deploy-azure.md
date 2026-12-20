# Deploying AccoFinder on Microsoft Azure

**Status as of 2026-12-17 — the role-model release, and what a deploy has to prove.** All ten apps run this
tree's code and each one is proven by an observable, not by a green run: `acco-account` from its CI image
(`appCommandLine` cleared with an ARM PATCH — the 2026-12-14 zip overlay in §11H is retired, see §11S), and the
other nine from `workflow_dispatch` runs on commit `8f47f32` (§11T). At 21:23Z a single sweep read
`/api/health` = 200 from all ten hostnames at once, which is the state §11J said this plan size could not hold.
The proof for each is `.scratch/diff-src.cjs <app> <service>` — every file under `src/`, `shared/` and `public/`
hashed on the app and in the worktree — plus one behavioural marker: `ops.accofinder.com/admin/{review,users,providers,audit}` answer 302
to the sign-in host, which the pre-release code cannot do because those surfaces did not exist there. Two lessons
are now encoded in the pipelines rather than remembered:

- **A red run can be a finished deploy, and a green run is not proof of one.** The ops run failed at its last step
  (`Restart and wait for the desk to hold 200`) while its deploy and symlink steps had succeeded and its served
  tree already matched the worktree byte for byte. Read `/actions/runs/<id>/jobs` step by step, then measure the
  desk. Every one of the ten got that pair of checks; §11T carries the numbers.
- **One settings write per pass, then wait for that desk.** On 2026-12-17 three `az webapp config appsettings set`
  calls went in one pass plus a start, and eight of the ten desks were unreachable for four minutes: every
  settings write is a recycle, and ten always-on containers have one vCore between them (§11J). The state cleared
  by itself, so no `stop`/`start` was needed — re-measure twice over three to five minutes before reaching for
  §11J's serial-boot cure, because stop/start adds ten more boots to the queue. The same ceiling applies one level
  up, to the pipeline: three estate-wide `000` windows were measured on this date (18:16Z, 19:47Z, 21:07Z) and two
  of the three followed two `workflow_dispatch` runs started inside the same minute. Before dispatching the next
  desk, read `/actions/runs?per_page=5` and confirm nothing is `in_progress`.

The artefact shape that made those deploys possible is §11S: the zip carries its dependencies as `deps/` and the
pipeline creates `node_modules` as a symlink to it through Kudu, because OneDeploy's NodeProjectOptimizer archives
a top-level `node_modules` into `node_modules.tar.gz` and never unpacks it when `appCommandLine` skips Oryx's
start script. `on.push.paths` on the eight per-service workflows is now `services/<name>/**` only, and every one of
them has a `workflow_dispatch` button — §11A's six-desk stampede is what that narrowing bought.

**Status as of 2026-12-14 — read this first, the paragraphs below are the October and November record.**

`accofinder.com` is live on an Azure DNS zone: apex `A` records, nine subdomains (`www`, `account`, `portal`,
`staff`, `provider`, `ops`, `chat`, `notify`, `pay`), a free managed certificate on every one of them, SPF and
DMARC published, and a 301 from the apex to `www`. All ten apps answer over that domain, `cf_session` is a
`.accofinder.com` cookie that one login hands to every service, and `acco-account` is running the code from
this working tree rather than the last CI image (§11H). The three settings passes that got there, the restart
storm they caused, and the two production defects they uncovered (`CF_CODE_SECRET` never existed; 101 config
keys were unset and silently falling back to `*.accofinder.test` or `127.0.0.1`) are §11I and §11J. Two more
went live the same day and both were domain-shaped (§11K): every login handoff named `http://` because App
Service terminates TLS without ever telling the container, and every non-seeker role was being sent at
`portal.www.accofinder.com`, a host the zone has no record for. Both were then shipped as code, so the
settings that were holding the page up are now a second layer rather than the only one (§11K C). The seven
go-live rows — hostname bindings, certificates, SNI, HTTPS-only, TLS 1.2, cookie domain, integration URLs — were
then re-measured from outside the subscription, and all six infrastructure ones hold on the wire, not just in
settings (§11L). What is
still owed is outside Azure: Brevo's three signing values, Paystack's keys and webhook registration, Twilio if
SMS is ever wanted — plus one decision about the plan size, because ten always-on containers run on a B1 and
cannot start on one.

**Status as of 2026-10-14: the first real deploy has happened.** Stages 1–4, 6.1–6.2, 6.5 and 6.7 were executed against the subscription with Azure CLI 2.91 from this PC, with you authorising each step; the four GitHub Variables went in at 10:41Z, and `acco-account` now runs the image CI built from it. `GET /api/health` answers

```json
{ "status": "ok", "service": "account", "env": "production", "database": "ok" }
```

which is the whole design in one line: GitHub's OIDC federation, an image pushed by the runner to `accoacr`, App Service pulling it, PHP with `pdo_pgsql` reaching Azure Postgres over a verified TLS handshake. §7.6 is what that took — two failures, each with the exact line it printed, and one finding about this repository's own code. Both halves of that finding are closed: `acco-account` is running commit `7a14672`, whose lazy database connection and error boundary mean an unreachable Postgres answers a health-style **503** instead of an empty 500 that printed the DB password into the platform log, and the password it printed was rotated at 11:45Z without its value ever leaving this PC. The rotation accidentally proved the fix in production, which is the row at 11:46 in §7.6.

The other seven apps are configured and idle: their settings are in place, their code is not, because each `*_DEPLOY` switch stays off until it is that service's turn (§6.6). A push that touches a service's own paths still runs its workflow, and its deploy job sits skipped, which is the switch design doing what it was built to do (§7.5). A push that only touches `docs/**` runs nothing at all — each workflow's `on.push.paths` names service directories, `shared/**`, the Dockerfiles and `.github/workflows/**`, so runbook edits cost no runner minutes and no restarts. Two of the eight are now on: `ACCOUNT_DEPLOY` and `MAPS_DEPLOY` (§7.6 and §7.7).

**Still not done, as written in October:** ~~the custom domain and TLS certificate~~ — done 2026-12-14, see the
status block above and §11I; ~~the seven remaining `*_DEPLOY` switches~~ — every one of the ten apps is now
deployed and answering. What was listed there as blank in `Desktop/accofinder-azure/secrets.txt` is now
partly filled: Brevo's API key and SMTP credentials are in and working on both `acco-account` and
`acco-notify`, and the Mapbox token is on `acco-maps` (§11J's audit). Still absent, still blocking, and the
reason is outside Azure each time: Paystack's three keys (so `acco-pay` runs its offline gateway shape, not
real charges) and Twilio's (so SMS stays on the console transport while MFA runs over email). Both credential
actions §7.6 asked for are **done**: `acco_owner`'s password was rotated at 11:45Z with the new value never
leaving this PC, and the two dead federated credentials were deleted at 11:31Z.

The resource group is `AccoFinder`, in `southafricanorth`, on subscription "Azure subscription 1" — a FreeTrial account with its spending limit **On**, which is the fact that decides how long this environment stays up; see §2.4.

Where a stage still reads as an instruction, its **Done when** line is still the gate: run one stage, look at the result, then move on.

**If you want the commands rather than the reasoning**, they are transcribed, flag by flag, with the output each one gave and the errors each one gave first, in `docs/azure-cli-and-git-walkthrough.md`. That file is the *what you type* companion to this *what to decide and why*: it covers the CLI shapes (§1.1's `MSYS_NO_PATHCONV`, §14's gotcha table), the identity work in Stage 7.1, the read-back habits that made every "it works" claim here trustworthy, and the git side of today's eight commits.

---

## 0. What you decided, and what those decisions change

Recorded 2026-10-14, replacing the three options this document was drafted against.

| Decision | What it means in Azure | Where it bites |
|---|---|---|
| **No domain yet** — you have not bought one | Azure cannot give you host names your nine services share. Everything in Stages 5 and 6 that says `accofinder.com` is still a placeholder; it becomes real the day you buy one. | **This is the plan's hard blocker for the last third of the work.** Stages 1–4 and 6–7 can be done now; Stage 5 and anything that depends on cross-service sign-in cannot. Read §5.0 before you create the first app, because it decides the name you buy. |
| **B1**, one shared Basic plan, 1 vCore / 1.75 GiB | Nine apps on one small Linux instance. Accepted, with the watch-list and the two-minute way out in §2.3. | What you give up on Basic specifically: no staging slots, no per-app autoscale rules worth the name, and no IP restrictions. Not "no HTTPS" — Basic has that. |
| **Smaller pools first, grow later** | `CF_DB_POOL_MAX` is set per app in the portal: 4 on web, staff, provider, notify, chat; 3 on portal, payments. Ceiling becomes 26 + the PHP service instead of 52 against a server that reports about 50. | Stage 3.3. Growing it later is an App Setting change per app, not a code change — and it is exactly the kind of setting that must be re-checked when the database tier changes. |
| **`services/account` becomes a container** | The identity service ships as a Docker image built by CI (`services/account/Dockerfile`, PHP 8.4 + Apache + `pdo_pgsql`). Azure's built-in PHP runtime is out, and so is its nginx-vs-`.htaccess` problem, its extension uncertainty, and the `PHP_INI_SCAN_DIR` setting that solved it. | Stage 6.3. Costs one extra Azure resource — a container registry at about R90/month — and one extra role on the deploy identity, because pushing an image is a different permission from redeploying an app (Stage 7.1). It also means this PC can never build the account artefact, because there is no Docker here, and Azure cannot build it either on this subscription (Stage 6.7), so the first pipeline run is the first build that has ever existed. |
| **Region: South Africa** | Everything goes in `southafricanorth`, the only Azure region in the country. | Already assumed by every command in this document. The one thing still missing is the resource group's **name** (Stage 1's blank line), which only you can tell me. |

Region, restated: **South Africa North** for everything. Latency to your users in the Western Cape is single-digit milliseconds, and cross-region traffic is billable per gigabyte, so a second region is a cost rather than an optimisation.

---

## 1. What you are building

Today the platform runs on this PC as ten processes plus a small LAN gateway that turns `portal.accofinder.test` into "port 3100". On Azure the gateway disappears — the platform's own front end (App Service) routes by host name, which is what the gateway was imitating.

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

1. **One cookie domain.** `services/account` mints `cf_session`; every other service validates it over HTTP against `account.<domain>`. For the browser to carry that cookie from `portal.` to `account.` and back, `CF_COOKIE_DOMAIN` must be `.accofinder.com` (leading dot, no scheme) on every service that reads it, and `CF_COOKIE_SECURE=true`.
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

> **Status 2026-12-14: the domain was bought, and this stage has run.** It is `accofinder.com` at
> GoDaddy, DNS in an Azure DNS zone, nine host names bound with free managed certificates, and the
> estate repointed onto it. Read §11I for what is actually on the zone and for the two places where
> §5.2 and §5.3 below were wrong (the record Azure checks is `asuid.<hostname>`, not
> `dnsVerification.txt`, and `ops` needs a host name too). The rest of this stage is kept as written
> because it is the reasoning that produced those steps.

As of 2026-10-14 there is no domain. That is not a small omission on this platform: **the one-cookie-domain rule in §1 cannot be satisfied on Azure's free host names**, because `azurewebsites.net` is on the Public Suffix List — I checked it today at the list's own URL, and it is there at line 14737, next to the other host names the big platforms share. Browsers will not accept a cookie scoped to `.azurewebsites.net`, and neither will the nine services' validation calls. So:

| Can be done before you buy a domain | Cannot |
|---|---|
| Stages 1, 2, 3, 4 and 6.7 — the plan, the database, the storage account, the registry | Anything in this stage: DNS records, custom host names, managed certificates |
| Stage 6 — create and configure all nine apps; they answer on `acco-<name>.azurewebsites.net` | Sign-in that carries between two apps. Each app works alone: you can register on `acco-account.azurewebsites.net` and see its own pages, and the portal on its own host will not know who you are |
| Stage 7 — the pipelines, which do not care about host names | Stage 6.2's `CF_COOKIE_DOMAIN`, which has no correct value until a domain exists — leave it **unset**, do not set it to `.azurewebsites.net` |
| Smoke tests 1–3 and 6–8 of Stage 8 on the `azurewebsites.net` hosts | Smoke tests 4, 5 and 9 (the cookie, the photo across a redeploy of a session-holding page, the staff desk as a non-staff member) — they all need one cookie domain |
| The phone app on your Wi-Fi, exactly as before | Stage 9's platform mode. `apps/mobile/src/api/origins.js` turns `accofinder.com` into `account.accofinder.com`; there is no host value that produces `acco-account.azurewebsites.net`. A domain is the only way the deployed phone path works at all |

**My recommendation: buy it now, and buy it at a registrar rather than through Azure.** A `.co.za` runs about R80–R130 a year depending on the registrar ([one 2026 price roundup](https://www.growthpulsemedia.co.za/domain-registration-costs-south-africa/), [Afrihost's own list](https://www.afrihost.com/domains?src=nav)), which is less than this platform costs in an afternoon, and the price is the same whether you buy it today or in month three — except that buying it today lets you finish Stages 5 and 9 instead of stopping at Stage 4. Azure's domain service is a reseller of `.com`-class names and is not the cheapest or simplest route to a `.co.za`, so this is a registrar purchase and then a nameserver change (§5.1).

Two things to decide while you are at the registrar's search box, because they are hard to undo later:

1. **The domain itself becomes the cookie scope**, so pick the name you want on every member's cookie jar. `accofinder.com` is what the whole document assumes; whatever you choose, do not choose one you already use for something else, because `CF_COOKIE_DOMAIN=.thatdomain` reaches every subdomain of it — including ones that have nothing to do with AccoFinder.
2. **Nine host names on it are not negotiable** (`www`, `account`, `portal`, `staff`, `provider`, `notify`, `pay`, `chat`, plus the apex in §5.2), and the phone app assumes those exact words. Names you do *not* need to reserve: `maps` (deliberately public-host-name-free) and `mobile` (there is no mobile server).

Everything below this line is the stage you will run once the domain exists, and it changes not one step if you buy it next week.

---

Everything in the rest of this stage uses `accofinder.com` as the **placeholder**. Substitute your domain throughout, including in Stage 6's tables.

### 5.1 Decide who serves DNS

Two ways, both fine — pick one and do not mix them:

- **Your registrar's DNS** (Namecheap, Afrihost, Domainz, Cloudflare…). Cheaper (no zone fee), fewer clicks, and you will manage records in a panel you already know.
- **Azure DNS zone.** Costs $0.50/month, and every record is a command I can help you run and you can see in the portal. Recommended if you would rather the whole platform be in one place.

For Azure DNS: **Create a resource → DNS zone** (resource group from Stage 1), then in the zone's **Overview** you will see four `ns-*.azure-dns.net` names. At the registrar, replace the existing nameservers with those four (the record type is NS at the apex, sometimes labelled "custom nameservers" in the panel). Propagation is minutes to a few hours; while it is settling, `nslookup -type=ns accofinder.com` will still show the old ones.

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

Two rows this table was missing, both learned on 2026-12-14: `ops` → `acco-ops-588.azurewebsites.net`
(the staff desk and the platform screens link to it, so it needs a host name like the others), and a
`TXT` record named `asuid.<hostname>` for **every** host including the apex and `www` — see §5.3's
correction. The apps' real names on this subscription carry the `-588` suffix, so `acco-web` above means
`acco-web-588`.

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

Then, per app: **Custom domains → + Add custom domain**. **Correction, measured 2026-12-14:** this is
where the draft was wrong. Azure does not ask for a `dnsVerification.txt` record, and it does not accept
a CNAME as proof for a subdomain. What it requires is a `TXT` record at **`asuid.<hostname>`** carrying
the domain's ownership id, for the apex and for every subdomain you add — `asuid.www`, `asuid.account`,
and so on. Add those first. The id is shown in the blade and is also printed by the failure you get if
you skip it (`Hostname … does not have required verification record asuid.…`), and the CLI equivalent is
§11I's four commands. Once the domain is listed, use **Create certificate** (App Service managed
certificate, free) rather than uploading anything; it validates the record and renews itself. Bind it
afterwards via **+ Bindings → TLS/SSL bindings → SNI SSL** with **HTTPS Only** on — by CLI, `az webapp
config ssl bind` needs `--hostname` or it dies on a null `host_names` (§11I).

Two App Service defaults to change while you are in each app's **Custom domains** screen:
- **TLS/SSL settings → Minimum TLS version: 1.2.**
- **General settings → HTTPS Only: On.** Our services build canonical URLs from `CF_PUBLIC_URL`, so an http visit that never upgrades is what produces a session cookie that a Secure browser refuses to send back.

**Done when:** from a browser, `https://accofinder.com` shows a real certificate and `https://account.accofinder.com` answers something (a JSON health payload or a 503 while the app is empty — both are "DNS and TLS work"). `http://` redirects rather than serving.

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

Values are for `accofinder.com`; substitute your domain. The database host is the FQDN from Stage 3.2 and the port is **5432**.

**All ten, unchanged keys:** `CF_DB_HOST`, `CF_DB_PORT=5432`, `CF_DB_NAME=accofinder`, `CF_INTERNAL_SECRET`, `CF_COOKIE_DOMAIN=.accofinder.com`. `CF_DB_USER`/`CF_DB_PASSWORD` differ per service: `acco_owner` for `acco-account`, `acco_service` for the rest. **Do not set `CF_DB_SSL`** — unset means "decide from the host", and a non-loopback host is reached over TLS with the certificate verified, which is what Azure requires. Setting it to `disable` because "it worked locally" is the single most likely way to break every service at once.

**And until a domain exists (§5.0): leave `CF_COOKIE_DOMAIN` unset on all ten, and set `CF_COOKIE_SECURE=true` only once HTTPS Only is on.** Without a shared registrable domain there is no correct value for the first of those — `.azurewebsites.net` is a public suffix, so browsers refuse it — and the apps will each hold their own cookie on their own host, which is exactly the "sign-in does not carry" state §5.0's table describes.

#### `acco-web` (public marketplace, the apex host)

| Key | Value |
|---|---|
| `CF_PUBLIC_URL` | `https://accofinder.com` |
| `CF_ACCOUNT` | `https://account.accofinder.com` |
| `CF_ACCOUNT_INTERNAL` | `https://acco-account-588.azurewebsites.net` (§11I internal host — the identity check is a machine call) |
| `CF_PORTAL` | `https://portal.accofinder.com` |
| `CF_STAFF` | `https://staff.accofinder.com` |
| `CF_OPS` | `https://ops.accofinder.com` — the tab bar's administration pill (roles brief §8). web has no built-in default on purpose: an unset value keeps the pill on the desk the estate already serves (`shared/ui/navbar.js` resolves the alternate), a stale name rather than a dead hostname |
| `CF_PROVIDER` | `https://provider.accofinder.com` (browser door) |
| `CF_PROVIDER_INTERNAL` | `https://acco-provider-588.azurewebsites.net` (§11I internal host — the machine door) |
| `CF_NOTIFY` | `https://acco-notify-588.azurewebsites.net` (§11I internal host — NotifyClient's baseUrl) |
| `CF_NOTIFY_PUBLIC` | `https://notify.accofinder.com` (browser door) |
| `CF_CHAT` | `https://acco-chat-588.azurewebsites.net` (§11I internal host — the chat client's baseUrl) |
| `CF_CHAT_PUBLIC` | `https://chat.accofinder.com` (browser door) |
| `CF_MAPS_INTERNAL` | `https://acco-maps.azurewebsites.net` |
| `CF_PORTAL_INTERNAL` | `https://acco-portal-588.azurewebsites.net` (§11I internal host). The code default is loopback and there is **no fallback**: `Config.DEFAULTS` pins this key at `http://127.0.0.1:3100`, so the "fall back to `CF_PORTAL`" the getter is written for never engages — an unset key means every desk-bound call from web targets a machine that does not exist. Hybrid pricing is the first thing this service calls portal for (`docs/hybrid-pricing-phase-1.md`) |
| `CF_PORTAL_TIMEOUT_MS` | optional — `1500` is the code default |
| `CF_HYBRID_PRICING` / `CF_HYBRID_LANDLORD_IDS` | unset = the feature is off. They decide which cards show "Make an offer", and they must match `acco-portal`'s values exactly — a button on a unit the machine refuses is a seeker told their own number is broken |
| `CF_DB_POOL_MAX` | `4` (see Stage 3.3) |
| `CF_MEDIA_BASE` | `https://accofinderstore.blob.core.windows.net/accophotos` |
| `CF_FIXTURES` | unset — never `1` in production; it renders fake listings when the table is empty |

The `_INTERNAL` keys are server-side origins used for `GET /api/session/validate`; on this PC they are loopback (`http://127.0.0.1:8000`), on Azure they are the service's own https host, because nothing else can reach it. Leaving them at `127.0.0.1` is not a fallback, it is a service that cannot sign anybody in.

**What this estate runs since 2026-12-14 (§11I):** the `*_INTERNAL` and `*_API` keys point at
`https://acco-<name>-588.azurewebsites.net` rather than at the domain. Both hosts reach the same app, so
either value works; the free host name was kept so an inter-service call never depends on DNS delegation,
a certificate renewal, or the apex redirect being healthy. The browser-facing keys in the tables above
(`CF_ACCOUNT`, `CF_PORTAL`, `CF_CHAT`, …) are the domain, because those are URLs a member is sent to.
`tools/deploy/make-settings-plan.mjs` now writes the map this way itself: machine peers take the internal host from its `internal()` helper and browser-facing keys the domain from `origin()`, so regenerating the script with `--domain` keeps the split without hand-editing.

#### `acco-account` (PHP identity — the most different one)

| Key | Value |
|---|---|
| `CF_APP_ENV` | `production` |
| `CF_DB_USER` / `CF_DB_PASS` | `acco_owner` / its password — note `CF_DB_PASS`, not `CF_DB_PASSWORD`; this service is PHP and has its own config reader |
| `CF_DB_SSLMODE` | `verify-full` (libpq vocabulary; `require` if the certificate chain ever gives you trouble) |
| `CF_COOKIE_DOMAIN` | `.accofinder.com` |
| `CF_COOKIE_SAMESITE` | `Lax` |
| `CF_COOKIE_SECURE` | `true` — it would default to true anyway outside dev; set it so nobody later "fixes" it |
| `CF_SESSION_COOKIE` | `cf_session` |
| `CF_SESSION_TTL_DAYS` | `14` |
| `CF_PUBLIC_URL` | `https://account.accofinder.com` |
| `CF_PLATFORM_URL` | `https://accofinder.com` |
| `CF_MAIL_TRANSPORT` | `brevo` + `CF_BREVO_API_KEY`, `CF_BREVO_FROM_EMAIL` (a verified sender address), `CF_BREVO_FROM_NAME=AccoFinder` |
| `CF_SMS_TRANSPORT` | `console` for launch, `twilio` + `CF_TWILIO_*` when a number is bought |
| `CF_MFA_DEFAULT_CHANNEL` | `email` |
| `CF_MFA_EMAIL_ENABLED` / `CF_MFA_SMS_ENABLED` | `true` / `false` until Twilio is real. `CF_MFA_REQUIRED_ROLES` is **retired** (§11O): step-up moved to the first protected host page, the role list is no longer read, and the generated script now scrubs it from the app settings |
| `CF_SOCIAL_LOGIN_PROVIDERS` | empty — Google/Microsoft/Apple stay off, as you decided |
| `CF_REQUIRE_VERIFIED_LOGIN` | `true` |
| `CF_AUTO_VERIFY_ON_REGISTER` | `false` |
| `CF_DEV_REVEAL_OTP` | **`false`, and check it is false** — on a deployed server it puts verification codes in an HTTP response |
| `CF_IDENTITY_KEY` | a separate 32+ character secret, not `CF_INTERNAL_SECRET`; it encrypts stored identity detail |

**Nothing else about PHP belongs in this app's settings any more.** The old plan had a `PHP_INI_SCAN_DIR` pointing at a hand-written ini in `/home/site/ini`, an upload of `pdo_pgsql.so`, and a Startup Command copying an nginx site file over the image's default — three workarounds for a runtime this repository does not control. They are gone: the extension, `memory_limit`, OPcache, the Apache process cap and the docroot are all in the image (`services/account/Dockerfile`, `deploy/acco.ini`, `deploy/apache-acco.conf`), and the only PHP-shaped thing left to set in the portal is the `CF_DB_SSLMODE` row above, which the application code reads.

`services/account` does not accept photos, so it has no storage settings. Its pages load `/static/accofinder.css`, which the image copies in from `shared/ui` at build time — the same problem the zip solved with a staging copy, for the same reason: a deployed site has nothing above its own root.

#### `acco-portal` (landlord portal — the one that owns the photos)

Everything from its `.env.sample` plus: `CF_SELF_URL=https://portal.accofinder.com`, `CF_ACCOUNT_API=https://acco-account-588.azurewebsites.net` (§11I machine door), `CF_ACCOUNT_WEB_URL=https://account.accofinder.com`, `CF_CHAT_URL=https://acco-chat-588.azurewebsites.net` (§11I machine door) / `CF_CHAT_WEB_URL`/`CF_CHAT_PUBLIC=https://chat.accofinder.com`, `CF_MAPS_INTERNAL_URL=https://acco-maps.azurewebsites.net` (this service's own name for the map key — `services/web` calls it `CF_MAPS_INTERNAL`; same target, two spellings, and setting the wrong one leaves the property form's address search dead), plus the Stage 4.3 blob block and the Stage 4.4 `CF_STORAGE_DIR`/`CF_STAGING_DIR`.

Six more peers since the settings audit, one door each way. Machine: `CF_PROVIDER_API=https://acco-provider-588.azurewebsites.net`, `CF_NOTIFY=https://acco-notify-588.azurewebsites.net` (§11I hosts — IdentityClient, the chat broker and NotifyClient dial them server-side). Browser: `CF_PROVIDER_WEB_URL=https://provider.accofinder.com`, `CF_NOTIFY_WEB_URL=https://notify.accofinder.com`, `CF_OPS_WEB_URL=https://ops.accofinder.com`, `CF_WEB=https://accofinder.com` — the links the desk's pages embed. Every one of the six has a loopback or `.test` code default, so on Azure an unset machine door is a dead fetch and an unset browser door is a dead link in a page.

Two more since hybrid pricing Phase 1 (`docs/hybrid-pricing-phase-1.md`):

- `CF_PAY_INTERNAL` — the money peer portal asks for a holding-fee charge when a price is agreed (`https://acco-pay-588.azurewebsites.net` on Azure, §11I). `notify` already uses this key name for the same host; note that portal does **not** fall back to another key, its code default is `http://127.0.0.1:3500`, so leaving it unset on Azure means a seeker's accepted offer locks the price and then quietly charges nobody. `CF_PAY_TIMEOUT_MS` is optional (5000, deliberately above ARCHITECTURE §9.1.2's 2 s budget: the call may time out but never repeat, so it must not give up early either).
- `CF_HYBRID_PRICING` and `CF_HYBRID_LANDLORD_IDS` — the same two names `acco-web` carries, and the flag has to be spelled **`true`**: portal parses a boolean as the literal string `true`, while web also accepts `1`/`yes`/`on`. `1` is therefore an offer machine that is off while the buttons are on. Empty allowlist with the flag on is nobody, which is the point.

#### `acco-staff`

`CF_ACCOUNT=https://account.accofinder.com`, `CF_ACCOUNT_INTERNAL=https://acco-account-588.azurewebsites.net` (the identity check is a machine call, §11I), `CF_PORTAL=https://portal.accofinder.com`, `CF_MARKET=https://acco-portal-588.azurewebsites.net` / `CF_MAINT=https://acco-provider-588.azurewebsites.net` / `CF_NOTIFY=https://acco-notify-588.azurewebsites.net` / `CF_PAY=https://acco-pay-588.azurewebsites.net` = the internal peers its gateways dial (portal owns the listing rows, provider the maintenance board), `CF_PROVIDER=https://provider.accofinder.com` and `CF_WEB=https://accofinder.com` are read but unused today and keep their browser-door values, **`CF_OPS=https://ops.accofinder.com`**, `CF_SELF_URL=https://staff.accofinder.com` (the origin staff writes into its own login redirects), `CF_MEDIA_BASE=` the blob URL, `CF_INTERNAL_SECRET` = a long random value (with `CF_ENV=production` the service **refuses to start** on the published dev default, because `/api/events` is guarded by that token alone), `CF_DB_POOL_MAX=4`.

`CF_OPS` is the one key this desk gained when its admin surfaces moved (§11N / roles brief §8), and it is the only
place the Operations host is written on this desk: the old `/review`, `/users`, `/providers` and `/audit` bookmarks
answer `301` to `<CF_OPS>/admin/…` with the query string preserved, and the four external navbar tabs are built from
the same value. Unset, it falls back to `http://ops.accofinder.test` — on Azure that is not a crash, it is every staff
member's bookmark landing on a host that does not exist, which is why it belongs in the app settings and not in a
template. The desk still makes no server-to-server call to ops; the dependency is one-way, and ops reads `acco_staff`
under its own service role.

Consider a further guard here: `staff.<domain>` is a review desk for your own staff. App Service cannot restrict by IP per app on Basic without a Premium feature, so the practical controls are the account service's role check and the fact that no staff accounts exist until you make them. Tell me if you want a "only these email addresses may sign in as staff" rule in the account service; that is a code change, not a portal setting.

#### `acco-ops` (Operations console)

`CF_ACCOUNT=https://account.accofinder.com`, `CF_ACCOUNT_INTERNAL=https://acco-account-588.azurewebsites.net` (machine, §11I), `CF_WEB=https://accofinder.com`, `CF_PORTAL=https://portal.accofinder.com`, `CF_SELF_URL=https://ops.accofinder.com`, `CF_PAY_INTERNAL=https://acco-pay-588.azurewebsites.net` (machine — ops still honours web's old `CF_PAYMENTS` spelling as a fallback) / `CF_PAY_URL=https://pay.accofinder.com`, `CF_NOTIFY=https://acco-notify-588.azurewebsites.net` (machine), **`CF_PROVIDER_INTERNAL=https://acco-provider-588.azurewebsites.net`** — the key the settings audit found missing: the desk-sync outbox (§11N) posts every approval decision to it, its code default is loopback, and an unset key means every decision queues forever as "pending". `CF_DB_POOL_MAX=3`, `CF_SESSION_CACHE_MS=60000`, `CF_STORAGE_DIR=/home/data/ops-storage` for the compliance documents, and the `CF_INTERNAL_SECRET` rule every other Node service follows.

#### `acco-provider`

`CF_ACCOUNT=https://account.accofinder.com`, `CF_ACCOUNT_INTERNAL=https://acco-account-588.azurewebsites.net` (machine, §11I), `CF_MARKET=https://portal.accofinder.com`, `CF_WEB_INTERNAL=https://accofinder.com`, `CF_CHAT=https://acco-chat-588.azurewebsites.net` (machine) / `CF_CHAT_PUBLIC=https://chat.accofinder.com`, `CF_WEB=https://accofinder.com`, `CF_PORTAL=https://portal.accofinder.com`, `CF_NOTIFY=https://acco-notify-588.azurewebsites.net` (NotifyClient) and `CF_PAY_INTERNAL=https://acco-pay-588.azurewebsites.net` / `CF_PAY_URL=https://pay.accofinder.com` (PayClient dials the internal host; the "Invoice" link a host's job page opens is built from `CF_PAY_URL`), `CF_DB_POOL_MAX=4`, plus Stage 4.4's two storage paths.

Leave `CF_MEDIA_BACKEND` unset here. Setting it to `blob` on this service is a boot error by design (its evidence photos are on disk and the retention rules depend on that).

#### `acco-notify`

`CF_ACCOUNT` + `CF_ACCOUNT_INTERNAL` = account, `CF_PAY_INTERNAL=https://acco-pay-588.azurewebsites.net` (§11I internal host), `CF_PAY_SUBSCRIPTION_PATH=/internal/subscriptions/active`, `CF_REQUIRE_SUBSCRIPTION=0` for launch, `CF_SELF_URL=https://notify.accofinder.com`, `CF_WEB`/`CF_PORTAL`/`CF_PROVIDER`/`CF_STAFF`/`CF_CHAT_PUBLIC` as the https hosts, `CF_DB_POOL_MAX=4`.

Two keys unique to this service:
- `CF_LOG_FILE` — set it to **`none`**. The console transports append to a log file; on App Service the app directory is not a place you want a growing file, and the platform collects stdout anyway.
- `CF_MAIL_TRANSPORT` / `CF_SMS_TRANSPORT` — these are the **notification** credentials, deliberately separate from the account service's auth-flow keys, so a stray `CF_TWILIO_ACCOUNT_SID` here is not a typo but a second product's keys. For launch: `smtp` with `CF_SMTP_HOST=smtp-relay.brevo.com`, `CF_SMTP_PORT=587`, `CF_SMTP_SECURE=0`, `CF_SMTP_USER`/`CF_SMTP_PASSWORD` = the Brevo SMTP login, `CF_SMTP_FROM=notifications@accofinder.com`.

#### `acco-pay`

`CF_ACCOUNT` + `CF_ACCOUNT_INTERNAL` = account, `CF_NOTIFY=https://acco-notify-588.azurewebsites.net` (§11I internal host), `CF_WEB`/`CF_PORTAL`/`CF_PROVIDER`/`CF_STAFF` = the https hosts, `CF_PUBLIC_URL=https://pay.accofinder.com`, `CF_PAYSTACK_BASE=https://pay.accofinder.com`, `CF_CURRENCY=ZAR`, `CF_GATEWAY=paystack` once the keys are in (`auto` silently picks the stub when the secret key is missing, and a stub gateway on a production payment host is the kind of success that looks fine and does nothing), `CF_PAYSTACK_SECRET_KEY`/`CF_PAYSTACK_PUBLIC_KEY`/`CF_PAYSTACK_WEBHOOK_SECRET` from the Paystack dashboard, `CF_DB_POOL_MAX=3`.

Paystack itself needs configuring: a live webhook URL `https://pay.accofinder.com/api/webhooks/paystack` — that route is in `services/payments/src/core/Router.js:83` and it is deliberately outside the internal-token guard, because its authenticity comes from the HMAC signature instead. Put the dashboard's "Webhook secret" value in `CF_PAYSTACK_WEBHOOK_SECRET`.

#### `acco-chat`

`CF_ACCOUNT_URL=https://account.accofinder.com`, `CF_ACCOUNT_INTERNAL=https://acco-account-588.azurewebsites.net` (§11I internal host), `CF_COOKIE_DOMAIN=.accofinder.com`, `CF_SESSION_COOKIE=cf_session`, `CF_REQUIRE_VERIFIED=1`, `CF_REQUIRE_CSRF_HEADER=1` (the dev sample ships `0`; a deployed chat that accepts a state-changing POST without `X-Requested-With` is a CSRF hole), `CF_DB_POOL_MAX=4`, and

```
CF_ALLOWED_ORIGIN_REGEX=https://([a-z0-9-]+\.)*accofinder\.co\.za
```

That regex is what lets a browser on `portal.accofinder.com` open a socket to `chat.accofinder.com`. Left at its dev value (`.test`), every WebSocket from the deployed site is refused by CORS and the symptom is "chat never connects" with no error in the page.

#### `acco-maps`

```
CF_HOST=0.0.0.0
CF_ENV=production
CF_INTERNAL_SECRET=<same as everywhere>
CF_MAPBOX_ACCESS_TOKEN=<the pk. token>
CF_GOOGLE_MAPS_API_KEY=<optional>
CF_MAPS_PROVIDER=auto
CF_MAPS_COUNTRY=za
CF_GEOCODE_USER_AGENT=accofinder-maps/1.0 (https://accofinder.com)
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
node tools/app-api-check.js --host accofinder.com --email <your test account>
```

Caveat worth knowing before you spend twenty minutes: that script builds `http://<host>:<port>` origins, tries the platform's dev ports first, and its `--host` is documented as the address a phone uses. It has not been adapted to the deployed https/subdomain shape — the app has (Stage 9), the checker has not. Until it is, use the browser and these:

| # | Check | Needs the domain? | Expected |
|---|---|---|---|
| 1 | `https://accofinder.com` | no | styled homepage (if it loads unstyled, `/static/accofinder.css` 404s: the design system did not travel — for the eight zip apps that is the CI `cp`, for `acco-account` it is the image's `COPY shared/ui`) |
| 2 | `https://account.accofinder.com/api/health` | no | JSON naming the account service |
| 3 | register a throwaway account | no | a Brevo email arrives within a minute; the code verifies. On `acco-account.azurewebsites.net` this still works, because it is one host end to end |
| 4 | sign in, then browse the portal | **yes** | the `cf_session` cookie shows on **both** `account.` and `portal.` in DevTools → Application → Cookies, with `Secure` and `Domain=<your domain>`. A cookie that appears on one host only means `CF_COOKIE_DOMAIN` is missing the leading dot on one app |
| 5 | upload a listing photo | **yes** (a landlord session is the whole test) | it appears immediately, and its `img src` is the blob host. Then **redeploy the portal** and look again: still there = Blob is working; gone = the photo went to disk inside the docroot |
| 6 | search listings near a real Cape Town address | no | markers and results; a grey map means `CF_MAPS_INTERNAL` or the Mapbox token or `CF_HOST` |
| 7 | a chat between seeker and landlord | **yes** | the socket connects (if it hangs at "connecting", it is `CF_ALLOWED_ORIGIN_REGEX`) |
| 8 | sign out, then try `/api/me` in DevTools | no, on that one host | 401 `unauthenticated`, not 500 |
| 9 | `https://staff.accofinder.com` as a non-staff account | **yes** | refused. A staff desk that admits a landlord is not a deploy problem, it is a platform problem |
| 10 | kill the database firewall rule for a moment | no | health goes 503 and pages fail *loudly*; restore it. Do this once so you know what the failure looks like before it is a surprise |

**Before the domain exists, that is 7 of 10 checks available** — and the three you cannot run are the ones that would have told you whether the cookie design works at all, so budget them for the day the domain goes in rather than skipping them permanently. Rows 1–3, 6, 8 and 10 all run once you swap the written host for Azure's free one, one for one: `https://accofinder.com` becomes `https://acco-web.azurewebsites.net`, and `https://account.accofinder.com/api/health` becomes `https://acco-account.azurewebsites.net/api/health`. Everything else in the table is a behaviour check, not a name check, so it reads the same either way.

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
   default in `services/account/src/Core/Config.php:121` is `.accofinder.test`; `Domain=` is only
   omitted when the spec's domain is empty (`src/Core/Response.php:~145`), and `Config::get()` treats an
   empty *environment* value as unset, so setting `CF_COOKIE_DOMAIN=""` in Azure does **not** produce a
   host-only cookie — it falls back to the `.test` default, which the browser discards for a
   `*.azurewebsites.net` response because that host is not inside it. So a login can stick on one host only after a code change, and it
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
Set-Cookie: cf_session=; Max-Age=0; Path=/; Domain=.accofinder.test; HttpOnly; SameSite=Lax; Secure
```

RFC 6265 §5.2.3 discards a cookie whose `Domain` is not the request host or a parent of it, and
`accofinder.test` is neither for `acco-account.azurewebsites.net`. So the successful-login response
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

The dev pattern (`portal.accofinder.test:3020`) had been carried into production as a prefix trick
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
the session cookie is still `.accofinder.test` and still discarded by the browser, so **signing in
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
confirms it), so the code's default `.accofinder.test` is what the cookie asks for, and the
domain-mismatch branch is the one a deployed visitor gets. Its text prints both measured values — you are
on `acco-account.azurewebsites.net`, the cookie asks to be stored for `.accofinder.test` — and closes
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

## 11I. 2026-12-14 — the domain cutover, measured

**There is a domain now.** `accofinder.com`, registered at GoDaddy, DNS served by an **Azure DNS
zone** in the `accofinder` resource group. Delegation is complete and visible from this machine:
`nslookup -type=ns accofinder.com` returns `ns1-03.azure-dns.com` … `ns4-03.azure-dns.info`. The nine
host names in §5.2 exist, every one of them has a free managed certificate, and the estate answers on
the domain. This section records what was built, and the places where §5.0–§5.3 were wrong.

### What is on the zone

Twenty-two record sets. The ones that are not obvious:

| Type | Name | Value | Why it is there |
|---|---|---|---|
| `A` | `@` | `20.87.81.8` | the plan's inbound VIP |
| `A` | `@` | `102.133.218.40` | the second address in `possibleInboundIpAddresses` — two `A` records so the apex survives whichever VIP the front end happens to answer on |
| `CNAME` | `www` | `acco-web-588.azurewebsites.net` | web is on `www`, not the apex |
| `CNAME` | `account`, `portal`, `staff`, `provider`, `ops`, `chat`, `notify`, `pay` | `acco-<name>-588.azurewebsites.net` | one per app; `ops` is here now, which §5.2's table did not list |
| `TXT` | `asuid`, `asuid.www`, `asuid.<each sub>` | the domain ownership id | **the record Azure actually checks** — see the correction below |
| `TXT` | `@` | `v=spf1 include:spf.brevo.com ~all` | sender policy for the mail service; `spf.brevo.com` was read live, it publishes Brevo's sending ranges and ends `-all` |
| `TXT` | `_dmarc` | `v=DMARC1; p=none; pct=100;` | monitoring-only policy, the safe first value; no `rua` because `accofinder.com` has no mailbox to receive reports |

`maps` is still deliberately host-name-free, so it is reached only on `acco-maps-588.azurewebsites.net`.

### §5.3 was wrong about how you prove the domain

The draft says Azure asks for a `TXT` record named `dnsVerification.txt` and proves subdomains by
CNAME. On App Service Linux, in December 2026, it asks for neither. **Every hostname needs a `TXT`
record at `asuid.<that hostname>` whose value is the domain's ownership id** — including `asuid.www`
and the apex's own `asuid`. Without it the hostname add fails with
`Hostname (www.accofinder.com) does not have required verification record asuid.www.accofinder.com`,
and that error text is where the expected value is printed (it also appears in the portal blade's
"validate" step). The id for this domain is a 64-hex string; it is public by nature — it lives in DNS —
so read it from the error rather than from this document.

Consequence: the zone has eleven `asuid` records, not one, and they must exist **before** the hostname
add, not after. Sequence that works:

```bash
# 1. one TXT per hostname, plus the apex
az network dns record-set txt add-record -g accofinder -z accofinder.com -n asuid.www \
  -v "<the ownership id>"
# 2. bind the hostname (the app must already be Running)
az webapp config hostname add -g accofinder -w acco-web-588 --hostname www.accofinder.com
# 3. import the free managed cert — this takes minutes, not seconds
az webapp config ssl create -g accofinder --name acco-basic --hostname www.accofinder.com
# 4. bind it. --hostname is not optional here.
az webapp config ssl bind -g accofinder --name acco-web-588 \
  --certificate-thumbprint <thumbprint> --ssl-type SNI --hostname www.accofinder.com
```

### Four things that cost time, so they are written down

1. **`az webapp config ssl bind` crashes without `--hostname`.** For a managed certificate the CLI
   reads `found_cert.host_names`, which ARM returns as `None` for these certs, and the command dies with
   `'NoneType' object has no attribute 'len'` after it has already done nothing. Passing `--hostname`
   takes the other branch and the binding lands.
2. **A site `PUT` must carry `location: "southafricanorth"`, not `"South Africa North"`.** An
   Azure Policy on this subscription ("approved regions") rejects the display form with
   `RequestDisallowedByAzure`, which reads like a permission problem and is not one.
3. **A hostname's SSL state only changes when `toUpdate` is true.** Editing `hostNameSslStates` in a
   site `PUT` with `toRemove: false` and no `toUpdate: true` is accepted with HTTP 202 and silently
   does nothing; the binding appears minutes later only via `ssl bind`.
4. **App settings are a POST-only ARM action.** `GET .../config/appsettings/list` returns 405, so the
   first attempt to back them up wrote ten empty files. `az webapp config appsettings list` is the
   correct read, and a backup of the whole estate costs one loop.

### The restart storm, and the setting that ends it

Writing app settings restarts the app. Ten apps on one B1 core restarted at once, and six of them
came back as `503`/`000` because the platform kills a container that has not bound port 8080 inside
600 s — which is less than ten Node/PHP containers take to boot on a shared vCore. The fix is not
patience, it is:

```bash
az webapp config appsettings set -g accofinder -n <app> \
  --settings WEBSITES_CONTAINER_START_TIME_LIMIT=900
```

That is now on all ten apps. After it, every host returned 200 without further intervention
(`/api/health` on the nine domain hosts, 0.27 s–1.08 s each). Two readings worth keeping: a `503` from
the *frontend* with a `401` from the same app's `scm` host means the container is alive and Kudu is
merely unauthenticated — it is not a dead app; and an empty response from a Kudu command is usually my
own quoting, not a missing log.

### What the repoint wrote

Three passes, because one pass could only see one class of problem:

| Pass | Script | Written | What it could see |
|---|---|---|---|
| 1 repoint | `.scratch/repoint-domain-2026-12-14.js` | 59 settings | URLs already in an app's settings that named `acco-*-588.azurewebsites.net`. Browser-facing keys moved to the domain; `*_INTERNAL`, `CF_ACCOUNT_API`, maps, blob, registry and `CF_DB_*` stayed on `azurewebsites.net` on purpose |
| 2 fill | `.scratch/fill-url-keys-2026-12-14.cjs` | 29 keys | keys the code reads that **no app ever had**. A missing key falls back to the value written in the service's own `Config`, which was `http://portal.accofinder.test` or `http://127.0.0.1:3100` — a name that does not exist. Each value is derived from that fallback: a `.test` default becomes the public origin, a `127.0.0.1:<port>` default becomes the internal origin of whichever service owns that port in its `.env` |
| 3 env | `.scratch/config-gap-2026-12-14.cjs --apply` | 72 keys | integration keys that exist in `services/<name>/.env` and were never pushed. Any value containing `accofinder.test`, `localhost` or `127.0.0.1` is refused by the script, so a dev URL cannot be pushed into production by accident, and `CF_DB_*`/`CF_HOST`/`CF_PORT` are never read from `.env` |

`CF_COOKIE_DOMAIN=.accofinder.com` is on all ten. `services/account`'s `cookieDomainFor()` returns the
shared domain only for a host inside it, so the old `*.azurewebsites.net` URLs degrade to host-only
cookies instead of breaking — which is why they were left reachable.

### A secret that was missing, and one that leaked

`POST /api/register` answered `500 code_secret_not_configured`: **`acco-account-588` had no
`CF_CODE_SECRET`**, so every code endpoint (register, verify, resend, forgot-password) was dead on
arrival. §11D recorded one being written on 2026-10-26 — that was the *previous* estate; this
subscription contains only the ten `-588` apps, and the secret did not travel with them. A fresh
`randomBytes(32)` was written (fingerprint `56ea0adb`, 64 chars) after measuring `account.users` 0 rows,
`account.sessions` 0 and `account.otp_codes` 0 open, so nothing was retired by it. §11D's claim holds:
rotating this key touches no password and no session.

The other direction is worse and is mine: the first settings-dump loop masked keys by *name*
(`SECRET|KEY|TOKEN`) and so printed the live `CF_DB_PASSWORD` and part of a blob SAS into the terminal.
Treat that password as burned — `tools/deploy/rotate-db-password.mjs --rotate acco_owner` is the way out
and it is queued behind the cutover. From here on, settings are read as `name`, `length` and a SHA-256
fingerprint (first 8 hex). Fingerprints are enough to prove the important thing, which is that
`CF_INTERNAL_SECRET` is the same value on all ten apps (`43e323fd`) and `CF_IDENTITY_KEY` exists only
where it is used (`acco-account-588`), which is correct: every other service validates a session by
calling account, it never verifies a token itself.

### The apex redirect

`services/web/src/middleware/CanonicalHost.js` is new and sits first in the stack, before the security
headers and before any session work: a request whose `Host`/`X-Forwarded-Host` is the bare domain gets
`301 → https://www.accofinder.com` with the path and query preserved. It is inert unless
`CF_PUBLIC_URL` names a `www.` host, so a dev box and the `azurewebsites.net` fallback are untouched.
Proven offline (`apex/listing/42?ref=mail → 301 https://www.accofinder.com/listing/42?ref=mail`, and
`www` / `azurewebsites` / no-host / `scm` all fall through) and in production with curl.

### The phone app

`PLATFORM_SUBDOMAINS.web` in `apps/mobile/src/api/origins.js` is now `'www'`, not `''`. The apex answers
301, and a 301 in response to a `POST` is followed by a bodyless `GET` — so a phone dialling the apex
would turn every write into a read. `tools/app-origins-check.js` was updated with the rule and passes
51/51. Point a build at production by creating `apps/mobile/.env.local` with
`EXPO_PUBLIC_CF_HOST=accofinder.com`, or type the same value into **Settings → Diagnostics** in Expo Go
and watch the three origins change.

### Still open because they belong to accounts outside Azure

- **Brevo domain authentication**: the three values are generated per account in Brevo's own UI and
  cannot be derived — a `TXT` at `@` (`brevo-code:<token>`), and two `CNAME`s
  `brevo1._domainkey → b1.<token>.dkim.brevo.com` and `brevo2._domainkey → b2.<token>.dkim.brevo.com`.
  SPF and DMARC are already published, so signing the domain is the last piece. Until it is done,
  `CF_SMTP_FROM` and `CF_BREVO_FROM_EMAIL` stay on the address that Brevo already accepts
  (`debokoanej@gmail.com`); moving them to `no-reply@accofinder.com` first would make Brevo refuse
  the send outright.
- **Paystack**: `acco-pay-588` has `CF_GATEWAY=auto` and **no secret/public/webhook keys** — they are
  empty in `services/payments/.env` too, so checkout is running in its offline shape. Real keys, and
  the Paystack dashboard's success-redirect and webhook URLs pointed at `https://pay.accofinder.com`,
  are one action.
- **Twilio / Google Maps** are likewise unset; notify sends SMS to the console transport and maps uses
  Mapbox, which is now configured.

**Done when**, from a clean shell: `https://accofinder.com/<anything>` is a 301 to `www`; all nine
`https://<sub>.accofinder.com/api/health` answer 200; `openssl s_client` on any of them reports a
`CN=` for that host; `curl -v http://account.accofinder.com` redirects rather than serving; a login on
`account.accofinder.com` sets `cf_session` with `Domain=.accofinder.com; HttpOnly; Secure; SameSite=Lax`;
and the same cookie reaches `/api/me` on web, portal, staff, provider and ops without being re-typed.

Every one of those is now measured, in `.scratch/stage4-smoke-2026-12-14.cjs` — the register → verify →
login → replay run described at the end of §11J.

---

## 11J. 2026-12-14 — the estate would not come back up, and what that costs

**The symptom.** After passes 2 and 3 wrote their settings, eight of ten apps stopped answering:

```
web 000   account 200   portal 000   staff 000   provider 000
ops 000   chat  000     notify 000   pay   200   maps   000
```

Not `503`, `000` — no response at all, because the platform had **stopped** the sites: each container was
killed for never binding port 8080 inside `WEBSITES_CONTAINER_START_TIME_LIMIT`, and then restarted into
the same fate. `acco-web-588` had been looping for over an hour before anyone read a log.

**The two timings that explain it**, from `/home/LogFiles/StartupLogs/` on that same app, same code, same
image, six hours apart:

| | `npm start` issued | npm prints its version | verdict |
|---|---|---|---|
| 08:23:58 | startup.sh runs | 08:24:36 — **38 s** later | probe succeeded after **658 s** |
| 14:31:51 | startup.sh runs | 14:33:42 — **111 s** later | probe failed after **900 s**, `No listening ports were detected` |

Both rows are absurd — `npm` printing a version string should take half a second — and the second is five
times worse than the first. The only difference between them is how many other containers were booting at
the same time. `Kernel.start()` calls `web.listen()` **before** it pings the database, so a container that
was ever scheduled has a socket; the absence of the `listening on` line therefore means the process was
never given a CPU, not that it hung on a peer. Ten always-on containers (`alwaysOn=true` on all ten,
checked) on one B1 (1 shared vCore, 1.75 GB) cannot start together, and a settings write to all ten is the
fastest way to prove it.

**What fixed it.** Two things, both free:

1. `az webapp stop` on the eight thrashing apps, so the core has one boot to make instead of eight.
2. `az webapp config set --startup-file "node src/server.js"` on the eight built-in Node apps. Their
   `npm start` is literally that command, so npm's own bootstrap was 40–170 s of the boot window spent
   doing nothing useful on a starved core. `acco-account` (custom Docker image, `/home/site/startup.sh`)
   and `acco-chat` (PYTHON\|3.12) were left alone.

Then start them one at a time, waiting for `/api/health` between each
(`.scratch/serial-boot-2026-12-14.cjs`, which logs to `.scratch/serial-boot.log`):

```
web 250s (first: image re-pull)   portal 44s   notify 43s   staff  72s   provider 70s
ops  71s                          chat  106s   maps   71s   pay    up     account up
```

44–106 seconds each. The same containers that could not start in 900 together start in about a minute
alone. **The rule this writes down: never let two settings passes touch the whole estate in one go** — write
one app, wait for `/api/health`, move on — because every write is a restart and a restart is 900 seconds of
that app's life it may not get.

**The number that follows from it.** B1 is not enough for ten always-on containers. It is enough for them to
*run* (the estate has been serving on it all day) and not enough for them to *start*. Either the plan grows,
or the estate stops being ten always-on apps. This is a money decision and it belongs to the owner, so it is
recorded here rather than acted on.

**Two audits that came back clean**, because a recovery is not proof of correctness:

- `.scratch/origin-audit-2026-12-14.cjs` — every origin-shaped setting on all ten apps, reported as
  booleans (which host it names) and never as a value: **0 keys still name `accofinder.test`,
  `localhost`/`127.0.0.1`, or a dev port.** 57 browser-facing keys name `accofinder.com`; the
  `*_INTERNAL`/`*_API` peers name the `azurewebsites.net` hosts, which is §6.2's intended split.
- `.scratch/internal-gap-2026-12-14.cjs` — the peer keys that pass 3 refused to copy because their `.env`
  value was a dev URL: **0 left unset**, so nothing falls back to a loopback that does not exist.

**`maps.accofinder.com` does not resolve, and that is correct.** §5.2 keeps `acco-maps` host-name-free on
purpose; no browser dials it, web proxies `/api/maps/*` from its own origin, and the sweep line that prints
`domain maps 000 0.046s` is an instant DNS non-existence, not an outage. Adding it would cost a certificate
and buy nothing.

**Stage 4, measured after the recovery** — one throwaway seeker, created and deleted by the script:

| step | result |
|---|---|
| `POST https://account.accofinder.com/api/register` | **201**, `user_id=2` — this is the proof that the `CF_CODE_SECRET` repair works: it was `500 code_secret_not_configured` before |
| verify in Postgres (`account.users.is_verified`) | 1 row, because the OTP travels only by email and the sender domain is not signed yet |
| `POST /api/login` through a curl cookie jar | **200**, `Set-Cookie cf_session=<64 chars>; Max-Age=1209600; Path=/; Domain=.accofinder.com; HttpOnly; SameSite=Lax; Secure` (attributes printed, never the value) |
| same jar replayed, curl enforces domain matching | `account` 200 · `www` 200 · `staff` 200 · `portal` 200 · `provider` 200 · `ops` 200, each returning the same `user.id` |
| role gate, seeker at the staff desk | `GET https://staff.accofinder.com/api/users` → **403** `This portal is limited to staff and admin accounts` — refused, not unauthenticated |
| cleanup | deleted 1 session + 1 user, `confirmed gone: true` |

The six 200s from one jar are the thing `.test` could never demonstrate: a cookie whose `Domain` is a real
registered domain is accepted by services on different subdomains, which is what makes one login mean one
session across the platform.

**Superseded for that one row, recorded here so the table is not read as current.** `GET /api/users` on the staff
desk no longer answers `403`; since the admin surfaces moved (§11N, roles brief §8) it answers `301` to
`https://ops.accofinder.com/admin/users` without consulting a session at all — a redirect discloses no member data,
so gating it buys a bounce and protects nothing. The refusal a seeker or an ordinary reviewer meets is now Ops's
two-tier check (`services/ops/src/core/SessionAuth.js`), and the staff desk's own guarded reads still answer
`401`/`403` exactly as measured above.

---

## 11K. 2026-12-14 — the login handoff said `http`, and every portal link named a host that does not exist

Two defects survived the repoint, and both were invisible until the platform had a real domain in front of
it. They have the same shape: **code that derives an address from the request, in a deployment where the
request no longer carries the truth.**

### A. The `?next=` handed to the account service named `http://`

`curl -i https://ops.accofinder.com/` answered:

```
Location: https://account.accofinder.com/login?next=http%3A%2F%2Fops.accofinder.com%2F
```

The visitor is on TLS, and the address the desk tells the sign-in page to bring them back to is not. Three
probes pinned it:

1. The `trust proxy` line was in the container — `grep -n "trust proxy" src/core/App.js` through Kudu
   printed `32: this.http.set('trust proxy', 1);` — and the redirect still said `http`.
2. Sending the header by hand, `curl -H 'x-forwarded-proto: https' https://ops.accofinder.com/`, flipped it
   to `next=https%3A%2F%2F…`. So Express was right and its input was empty.
3. `az webapp show` on all ten: `httpsOnly=True`, `minTls=1.2`. The frontend *knows* the scheme — it is the
   one holding the certificate — and it forwards plain HTTP to 8080 without ever naming what it terminated.

That third row is the difference from the dev box. On this PC, `services/gateway` is the hop that sets
`x-forwarded-proto`, so `trust proxy` was always enough and always would be; the estate's real front door
is a Microsoft load balancer that does not speak that header.

**The fix is to stop inferring it.** In each of the five services that build a browser-facing URL from
`req.protocol` — `services/{ops,staff}/src/core/SessionAuth.js`, `services/provider/src/core/ProviderAuth.js`,
`services/notify/src/core/NotifyAuth.js`, `services/payments/src/core/BillingAuth.js` (plus the two
`AuthController`s and the two log lines that print a peer address) — the scheme is now **declared** from what
the deployment was configured to serve:

```js
if (/^https:\/\//i.test(String(config.selfUrl || config.publicUrl || ''))) {
  this.http.use((req, res, next) => {
    req.headers['x-forwarded-proto'] = 'https';
    next();
  });
}
```

`CF_SELF_URL` / `CF_PUBLIC_URL` / `CF_PROVIDER_PUBLIC` are https on Azure (`acco-*` app settings, read back
before writing this) and http on the desk, so the middleware is not even mounted locally. It writes the
header rather than trusting one: a client that sends `x-forwarded-proto: http` gets overridden, because the
config is the authority and an address in an email is not. The host still comes from the request, so a LAN
preview keeps naming its IP.

`.scratch/scheme-shim-verify-2026-12-14.cjs` proves all three cases per service against the real `App` and
`Config` classes — no copied logic, no database, no Azure:

```
ops       selfUrl     | no-header -> https PASS | client-http -> https PASS | http-config -> http  PASS
staff     selfUrl     | no-header -> https PASS | client-http -> https PASS | http-config -> http  PASS
provider  selfUrl     | no-header -> https PASS | client-http -> https PASS | http-config -> http  PASS
notify    publicUrl   | no-header -> https PASS | client-http -> https PASS | http-config -> http  PASS
payments  publicUrl   | no-header -> https PASS | client-http -> https PASS | http-config -> http  PASS
```

`services/web` already set `trust proxy` (`src/WebApp.js:101`) and never reads `req.protocol`;
`services/portal` builds its `?next=` from `CF_SELF_URL`, which is why it was already https in §11J's sweep;
`acco-maps` has no browser-facing URL. The five that needed it were shipped one at a time with
`.scratch/deploy-trust-proxy-2026-12-14.cjs`, and measured on the public host with a plain curl that sends
no forwarded header of its own:

| desk | `?next=` before | after | deploy |
|---|---|---|---|
| `ops` | `http://ops.accofinder.com/` | **`https://ops.accofinder.com/`** | zip pushed 15:50:01Z, healthy, restarted |
| `staff` | `http://staff.accofinder.com/` | **`https://staff.accofinder.com/`** | pushed 15:54:50Z, healthy 15:59:37Z, restarted 16:03:51Z |
| `provider` | `http://provider.accofinder.com/` | **`https://provider.accofinder.com/`** | pushed 16:06:34Z, healthy 16:10:09Z, restarted 16:11:52Z |
| `notify` | `http://notify.accofinder.com/` | **`https://notify.accofinder.com/`** | pushed 16:13:39Z, healthy 16:18:06Z, restarted 16:23:29Z |
| `pay` | `http://pay.accofinder.com/` | **`https://pay.accofinder.com/`** | pushed 16:25:24Z, healthy 16:31:07Z — the zipdeploy alone swapped the code |

Every row was re-read at the end with a plain `curl -w '%{redirect_url}' https://<desk>.accofinder.com/` —
no header added by the tester — and the same sweep confirms the http string is gone from the HTML too:

```
ops none · staff none · provider none · notify none · pay none     (http://…accofinder… in the page body)
```

The script's own probe line printed `no next in (no redirect)` for three of these; that is a broken
`spawnSync('curl', …)` inside it, not a broken service, and the numbers above come from curl run directly.
Two of the five runs also overlapped (the `ops` canary was still restarting when the `staff` push began),
which is the §11J rule being broken by impatience rather than by design — both apps survived, and it is
recorded here so the next person does not read the timings as a single serial pass.

The same curl against `https://account.accofinder.com/login` used to echo the http address back into the
page, so this was never only a redirect — the http string was in the HTML the visitor read.

### B. `ROLE_LANDING` pointed every non-seeker at a host the zone has no record for

Reading the live login page, not the code:

```json
{"seeker":"https://www.accofinder.com",
 "landlord":"https://portal.www.accofinder.com","provider":"https://provider.www.accofinder.com",
 "staff":"https://staff.www.accofinder.com","admin":"https://staff.www.accofinder.com",
 "manager":"https://ops.www.accofinder.com","housekeeper":"https://ops.www.accofinder.com",
 "agency":"https://ops.www.accofinder.com"}
```

`az network dns record-set list -z accofinder.com` returns nine CNAME labels plus the apex A record and **no
wildcard**, so none of those hosts answer. `services/account/src/Controllers/PageController.php:200` builds
siblings by prefixing a label onto the platform host, and the platform host is
`CF_PLATFORM_URL=https://www.accofinder.com` — correct as a front door, wrong as a base to prefix. Only that
one key was ever set on `acco-account-588`; the six override keys the function also reads
(`CF_PORTAL`, `CF_STAFF`, `CF_PROVIDER`, `CF_OPS`, `CF_CHAT`, `CF_WWW`) were absent, so every sibling fell
through the prefix trick. A seeker signs in and lands. Everyone else signs in and gets a browser error.

`NextUrl` could not save this either: it accepts a `next` whose host ends in the cookie domain, and
`portal.www.accofinder.com` ends in `accofinder.com`. A whitelist that checks suffixes cannot tell a real
label from a invented one.

Two fixes, deliberately redundant:

- **The settings**, which is what the platform reads today: `CF_WWW`, `CF_PORTAL`, `CF_STAFF`,
  `CF_PROVIDER`, `CF_OPS`, `CF_CHAT` written to `acco-account-588` as the six real `https://…accofinder.com`
  origins. This is the mechanism `.env.sample:43-49` documents, so it is the intended shape, not a workaround.
- **The code**, so a deployment that forgets them is still correct: `serviceUrls()` now strips a leading
  `www.`/`account.` from the platform host before prefixing siblings, and `'web'` keeps the configured front
  door instead of the bare domain (no pointless 301 for the largest group of users).

Proven locally against two running copies of the account service rather than by reading the diff —
127.0.0.1:8100 on the patched code with `CF_PLATFORM_URL=https://www.accofinder.com`, and the untouched dev
instance on 8000:

```
8100 (patched, www front door)  https://www.accofinder.com  https://portal.accofinder.com
                                https://staff.accofinder.com  https://provider.accofinder.com  https://ops.accofinder.com
8000 (dev, unchanged .env)      http://accofinder.test  http://portal.accofinder.test  http://staff.accofinder.test …
```

The second line is the point: the fix changes nothing on the desk.

**The settings landed at 16:38Z, and the propagation is not instant.** `GET /healthz` was already 200 when
first probed — that is the *old* process answering, because a settings write recycles the container
asynchronously — and the login page read back the same dead hosts 90 seconds later. Wait for the app, then
read the page, rather than reading the settings API and assuming the running process has them:

```json
{"seeker":"https://www.accofinder.com","landlord":"https://portal.accofinder.com",
 "provider":"https://provider.accofinder.com","staff":"https://staff.accofinder.com",
 "admin":"https://staff.accofinder.com","manager":"https://ops.accofinder.com",
 "housekeeper":"https://ops.accofinder.com","agency":"https://ops.accofinder.com"}
```

`/login`, `/register` and `/verify` now contain five distinct hosts each, all of them real, none matching
`.www.`. And a target is only worth trusting if it answers, so each one was requested with redirects
followed:

```
https://www.accofinder.com      200   (stays on www)
https://portal.accofinder.com   200   via /login?next=https%3A%2F%2Fportal.accofinder.com%2F
https://staff.accofinder.com    200   via the same shape
https://provider.accofinder.com 200   via the same shape
https://ops.accofinder.com      200   via the same shape
https://chat.accofinder.com     200   (its own page, no redirect)
```

The four `via` lines are part A and part B meeting: a visitor who is not signed in, sent at a portal, gets
back to the account service over https with an https `next`. One key is inert on purpose — `CF_WEB` is set
for symmetry with the other services' `.env`, and the account app reads `CF_PLATFORM_URL` for the mart
instead; nothing is broken by it, and §15 item 15 is where the code's own rule lives.

### Why §11J's audit passed over B, and what now catches it

`.scratch/origin-audit-2026-12-14.cjs` asked whether any setting still named `accofinder.test`,
`localhost` or a dev port, and the honest answer was none. `https://portal.www.accofinder.com` passes that
test — it names the production domain — while being a dead address. The dead hosts were never in a setting;
they were assembled at request time by PHP. So the audit was not wrong, it was asking a question one level
too shallow, and that is worth writing down because the same trap catches anyone who trusts a substring
check on their own config.

`.scratch/host-shape-audit-2026-12-14.cjs` asks the sharper question instead: for every setting whose name is
URL-shaped **or whose value is an absolute URL**, print the host it names and resolve it. First run said
"CLEAN" over zero hosts, because `spawnSync('az', …)` throws ENOENT and `spawnSync('az.cmd', …)` throws
EINVAL on Node 24 and the loop only logged a warning; it now refuses to report anything but
`INCONCLUSIVE` when it could not read the apps. Its real result:

```
16 hosts named by 43 URL-shaped settings — all resolve, 0 dead
non-estate hosts, all expected: blob.core.windows.net ×3, azurecr.io, api.twilio.com,
                                api.paystack.co, nominatim.openstreetmap.org, and chat's CORS regex
```

**Also measured on the estate today, because it is a public domain now:** `http://` on every custom host
returns a 301 to the https form; `https://accofinder.com/` is one hop to `https://www.accofinder.com/`
(200, TLS verify clean); and the internal API is closed from the outside on both host shapes —
`/internal/usage`, `/internal/engine`, `/internal/inbox` on `notify` and `/internal/charges` on `pay` each
answer **401** from the public internet, on `*.accofinder.com` and on
`https://acco-*-588.azurewebsites.net` alike.

### C. The PHP is on the server now too — and the startup command that cost nine minutes

Part B left the fix half-deployed: the live page was correct because of `CF_PORTAL` & friends, while the
`PageController.php` Apache was actually serving was still the one that invents `portal.www.accofinder.com`.
Settings are per-app and disposable; the file is what the next image build ships. So the artefact was
rebuilt and pushed.

`node scripts/package-account-deploy.mjs` → `build/accofinder-account.zip`, **351,634 bytes, 224 files,
18:00Z**, guard output `no .env, no logs, design system present at public/static`. The zip it replaced was
351,230 bytes at 06:04Z and its `PageController.php` contained zero occurrences of `preg_replace` — that is
the copy the container had been running all day. The artefact was checked rather than trusted: bsdtar
extracted `src/Controllers/PageController.php` out of the zip itself (not the staging folder) and found the
strip at line 210 and `'web' => $front` at line 228.

`zipdeploy` returned 202 at 18:03:58Z and Kudu finished deployment `01b45fcc` at **18:05:22Z**. On the
server: `grep -c preg_replace /home/site/wwwroot/src/Controllers/PageController.php` → **1**, printing
`210: $host = preg_replace('/^(?:www|account)\./', '', $apex, 1);`.

**Then every request became a 503 for nine minutes.** The overlay script rewrote `appCommandLine` to the
inline form `sh -c "cp -a /home/site/wwwroot/. /var/www/html/ && exec apache2-foreground"`, and App Service
does not deliver that string to a shell intact: the platform log repeated `Container exited with exit code 2
during startup after 3.2s` with `LastError: ContainerStartupFailure` on every attempt. Setting
`appCommandLine` back to **`/home/site/startup.sh`** — a file that already sits on the mounted home and does
the same two things, `cp -a /home/site/wwwroot/. /var/www/html/` then `exec apache2-foreground` — booted
clean: 200 on `/healthz` 83 seconds after `az webapp restart` at 18:15:48Z. **A path is parsed; a quoted
compound command is not.** `.scratch/deploy-account-overlay-2026-12-14.sh` now writes the file and points the
setting at it, and says so in a comment, because the script is the thing a future me re-runs.

Two honest limits in that proof chain:

*The race.* The 18:00Z attempt that I read as "the background task died after its restart" had not died — its
stdout was simply buffered, so the log looked truncated while the script went on to upload at 18:04, write the
bad startup value, and finish at 18:07:02Z reporting `HEALTH … /healthz -> 200` (true at that moment, before
the crash loop). Both runs uploaded the same 18:00 artefact, so the code that landed is the code I built; what
the overlap bought was the outage. A background task whose log has stopped growing is not evidence that it
stopped — check `tasklist` for its child processes, which is how this one was misread.

*The docroot was never read.* Kudu's `/api/command` runs in the **Kudu** container, which shares only `/home`,
so `grep /var/www/html/…` answers `No such file or directory` — that is the wrong container, not a missing
file. What stands in for the byte-level check: `/home/LogFiles/overlay.log` was rewritten to 0 bytes at
**18:16Z** — which only `startup.sh` does, and only during a boot, so the copy ran after the new tree landed —
and `/login` renders 200 with the full eight-role table. The final link (the file Apache is serving) is
inferred from those two, not observed.

And it cannot be observed *behaviourally* even now: with all seven `CF_*` sibling keys set, the old file and
the new one produce byte-identical HTML, because `serviceUrls()` lets the override win before the derivation
line ever runs (`PageController.php:220-224`). A live page therefore proves the settings; only the staged
file plus `overlay.log` plus a healthy boot prove the code. The local instance without overrides stays as the
evidence for the derivation itself.

**Found while sweeping afterwards: `maps.accofinder.com` does not exist, and must not be "fixed".** The
Azure zone has no `maps` record — NXDOMAIN straight from `ns1-03.azure-dns.com` — and nothing browser-side
names it: `acco-web-588` carries `CF_MAPS_INTERNAL=https://acco-maps-588.azurewebsites.net` and
`acco-portal-588` carries `CF_MAPS_INTERNAL_URL` to the same origin, because maps is a server-side geocoding
proxy. Its guard holds from the internet: `/api/geocode` and `/api/places/search` each answer **403** without
`x-internal-token` (`services/maps/src/MapsApp.js:19`, `:35`). A `curl` that returns `000` for that host is a
missing record, not an outage; publishing a host for a service that has no business being public would be the
bug. Post-fix estate: `www` 200, `account` 200, `chat` 200, `portal`/`staff`/`provider`/`ops`/`notify`/`pay`
302 to login, `maps` 200 on its default host, every `/api/health` ok. One caveat from that sweep: `staff` answered
`"ok":false` with `db.reachable:false` on its first probe and `"ok":true` 39 seconds later without any
intervention, so a cold pool probe is not an incident — re-ask before acting on it.

---

## 11L. 2026-12-14 — the seven-row go-live checklist, re-measured from the internet

A list came back asking whether the hostname/cert/TLS/cookie/integration rows were actually done, so each row
was answered twice where possible: once from the control plane (`az webapp show`, `az webapp config show`,
`appsettings list`) and once from outside, because §11K C proved that a platform can report `state: Running`
while every request is a 503. The harness is `.scratch/checklist-audit-2026-12-14.cjs`; it refuses to print a
clean verdict when an app read fails, which is the lesson from the host audit that once said "CLEAN" over zero
hosts.

| Row | Verdict | Evidence, measured 18:30–18:40Z |
| --- | --- | --- |
| Hostname bindings | **Done** — 10 custom names on 9 apps | Every app's `hostNameSslStates` shows its `*.accofinder.com` name with `hostType: Standard`; `acco-web-588` carries both `www.` and the apex. `acco-maps-588` has **no** custom name, on purpose: nothing browser-side names it (`CF_MAPS_INTERNAL` on web and portal both point at `https://acco-maps-588.azurewebsites.net`). |
| SSL certificates | **Done** | Live TLS handshake on all ten names, each with `rejectUnauthorized: true` passing — so every certificate matches its own hostname rather than being a default. Custom names: issuer `DigiCert Inc`, valid to **14 Jun 2027**. The `*.azurewebsites.net` / `*.scm.` names: issuer `Microsoft Corporation`, valid to 7 Jun 2027. Verification for the managed certs is still published: one `asuid.<name>` TXT on the apex and on all nine subdomains. |
| SNI | **Done** | Every custom binding is `SniEnabled`, never `IpEnabled`. Nine of the ten names terminate on one front-end VIP, **20.87.81.8**, reached through `waws-prod-jnb21-035-45c7.southafricanorth.cloudapp.azure.com` — ten hostnames, one address, one padlock each. |
| HTTPS Only | **Done** | `httpsOnly: true` on all ten apps, and the live proof is a **301** from `http://` on every name measured — the apex, the nine subdomains, and the `*.azurewebsites.net` / `*.scm.` platform hosts — each with `Location:` on the `https` form. |
| TLS 1.2 | **Done, and stronger than the setting** | `minTlsVersion: 1.2` on all ten. Proved on the wire, not read from config: a forced `TLSv1.1` handshake is rejected on every host (`ERR_SSL_NO_PROTOCOLS_AVAILABLE`) while `TLSv1.2` and `TLSv1.3` both negotiate. |
| Cookie domain | **Done** | `CF_COOKIE_DOMAIN=.accofinder.com` on all ten apps, `CF_COOKIE_SAMESITE=Lax`. Issuance is hand-built in `services/account/src/Core/Response.php:129-150`, and the live header proves it: `POST /api/logout` with `X-Requested-With: fetch` returns 200 and `Set-Cookie: cf_session=; Max-Age=0; Path=/; Domain=.accofinder.com; HttpOnly; SameSite=Lax; Secure`. The clearing cookie carries the same attributes as the session cookie, so no login was needed to see it. |
| Paystack / SSO URLs | **URLs correct, gateway still a stub; SSO has nothing to register** | See below. |

**The two halves of the last row.** `services/payments/src/gateways/PaystackAdapter.js:48` builds its
redirect as `${CF_PAYSTACK_BASE}/pay/return`, and `CF_PAYSTACK_BASE` is live `https://pay.accofinder.com`, so
the two strings to type into the Paystack dashboard are `https://pay.accofinder.com/pay/return` and
`https://pay.accofinder.com/api/webhooks/paystack` (`core/Router.js:85`). Both endpoints exist and behave
before any key is present: `GET /pay/return` answers **302** to
`https://account.accofinder.com/login?next=https%3A%2F%2Fpay.accofinder.com%2Fpay%2Freturn` — which is §11K A
showing itself in production, since the same route was handing out `http://` until the scheme was declared —
and an unsigned `POST /api/webhooks/paystack` answers **400**, not 404. What is missing is the credential set:
`acco-pay-588` has `CF_PAYSTACK_BASE` and `CF_PAYSTACK_API` but no `CF_PAYSTACK_SECRET_KEY`, no
`CF_PAYSTACK_PUBLIC_KEY` (`payments/src/core/Config.js:94`) and no `CF_PAYSTACK_WEBHOOK_SECRET`
(`PaystackAdapter.js:173`), and `CF_GATEWAY=auto` therefore resolves to the stub. `/api/health` on `pay` says
`"gateway":"stub","live":false` out loud, which is the honest version of the claim.

On the SSO side there is nothing to register, because **social sign-in is deliberately closed**:
`services/account/src/Services/AuthService.php:707` refuses every provider until a provider ID token can be
verified server-side, and `CF_SOCIAL_LOGIN_PROVIDERS` is absent on `acco-account-588`, so the allow-list is
empty by design (`:549`) and a login attempt gets `422 provider_not_allowed`. The route stays mounted so an
unfinished deployment says so instead of pretending. The only `google` in the estate is
`services/maps/src/providers/GoogleProvider.js`, a server-side Places API key with no redirect URI. Registering
an OAuth client would be work for a feature that does not exist yet, not a gap in this deployment.

**One finding that is not a defect but is worth knowing.** The apex resolves to a *different* address than the
subdomains: `accofinder.com` returns **102.133.218.40** while `www.` and the eight desks land on
**20.87.81.8**. `az network dns record-set a list` explains it — the apex holds an **A record set with both
VIPs** (`.scratch/zone-dump-2026-12-14.cjs`, 24 record sets total), because App Service has more than one
front-end address and an A record can only name the ones known at publish time. The consequence for whoever
scales this plan: the nine `CNAME`s follow the service automatically if its VIP moves, and the apex does not. If
the apex ever stops answering after a plan change or an app re-create, refresh `A` at `@` against
`az appservice plan list --query "[].{name:name,hosts:...}"` / the new inbound VIP — that is the row to look at,
not the certificate.

---

## 11M. 2026-12-15 — a development hostname was living in production, and one file took it out

**The bug, in one sentence.** Every desk served `shared/ui/navbar.js` with the literal
`http://account.accofinder.test/login` inside it, and `*.accofinder.test` resolves only from the hosts file on
the machine that built the estate — so a member on the live site who clicked *Log out* was sent to a name the
public internet has never heard of, and Chrome answered `ERR_CONNECTION_REFUSED`. The screenshot that started
this was exactly that page.

**What the file does instead.** `siblingSigninUrl()` takes the apex out of the host the page is already on
(`www.accofinder.com` → `account.accofinder.com`, `.test` on the dev gateway, and correct on any future apex),
and a page that knows better still wins through `data-signin-url`. It gives up and returns the relative
`/login` for an IP host, `localhost`, or a `*.azurewebsites.net` name — those have no sibling to derive.
Repo copy at the time of writing: 21 356 bytes, md5 `7856a4f14a32a8dc8295903c195d36d4`. The two surviving
`accofinder.test` strings are inside the comment that explains this paragraph; the two that were code are gone.

**Why a file push and not a deploy.** Each desk serves precisely the bytes at
`/home/site/wwwroot/shared/ui/navbar.js` — proven before touching anything, by comparing the md5 Kudu reads at
that path with the md5 `https://www.accofinder.com/static/navbar.js` returns. `express.static` is mounted with
`maxAge: 0`, so the next request after a write is served the new file: no restart, no App Setting, no image
rebuild, and none of the 10-20 minute OneDeploy cost that took the estate down in §11J. The harness is
`.scratch/navbar-live-deploy-2026-12-15.cjs` (`--check`, `--backup`, `--write`, `--verify`, `--restore`); the
payload travels as base64 inside one Kudu command, and `--write` refuses to run unless the md5 of the backup
equals the md5 of the live file, so a blind overwrite is not expressible. The backup is kept in place at
`navbar.js.pre-2026-12-15.bak` (md5 `bfb06284772ae13a7b13fc4366211242`, 18 159 bytes).

| desk | on disk | served over TLS | backup kept | state |
| --- | --- | --- | --- | --- |
| `acco-web-588` | `7856a4f1…` | `7856a4f1…` 21 356 b | yes | deployed |
| `acco-portal-588` | `7856a4f1…` | `7856a4f1…` | yes | deployed |
| `acco-staff-588` | `7856a4f1…` | `7856a4f1…` | yes | deployed |
| `acco-provider-588` | `7856a4f1…` | `7856a4f1…` | yes | deployed |
| `acco-notify-588` | `7856a4f1…` | `7856a4f1…` | yes | deployed |
| `acco-pay-588` | `7856a4f1…` | `7856a4f1…` | yes | deployed |
| `acco-ops-588` | `7856a4f1…` | `7856a4f1…` | yes | deployed |
| `acco-chat-588` | unreadable | `bfb06284…` 18 159 b | no | **blocked** |

**The one desk that is still wrong, and what that costs.** `acco-chat-588` answers `200` on `/` and its app is
`Running`, but every authenticated Kudu endpoint — `/api`, `/api/deployments`, `/api/process`,
`/api/vfs/site/wwwroot/shared/ui/` — returns the platform's styled `503 Service Unavailable`. That is the
site-extensions container, not the app: FTP, zipdeploy and `/api/command` are all behind the same host, so
there is no write channel to that docroot at all, and `WEBSITES_ENABLE_APP_SERVICE_STORAGE` is unset, so there
is no Azure Files door either. The shape is the one §11J already documented: the plan sat at 94.4 % CPU over
`acco-basic` between 14:00Z and 14:10Z while nine other apps share the same core. Bringing that container back
means a start/stop or a restart of `acco-chat-588`, which this deployment explicitly excluded, so the desk was
left alone and reported instead. **Until it is dealt with, a member who signs out from `chat.accofinder.com`
still gets the dead-host error page** — the fix is live on the other seven doors.

**Measured on the live estate, not inferred.** In the browser, signed out on `https://www.accofinder.com/`, the
bar's *Log in* href is
`https://account.accofinder.com/login?next=https%3A%2F%2Fwww.accofinder.com%2F`, and the identity-down banner
("Sign-in is unavailable … browsing as a guest") is absent from the rendered page. `https://ops.accofinder.com/`
redirects to `https://account.accofinder.com/login?next=https%3A%2F%2Fops.accofinder.com%2F` and renders the
form. From a signed-in session, *Log out* landed on `https://account.accofinder.com/login` and `GET /api/me`
went `200 → 401`, which is the proof that the session really ended rather than the page merely changing.

**What the pipelines were missing, found while wiring the push-to-deploy.** Every workflow named resources that
do not exist — `acco-web`, `acco-portal`, `acco-account`, `accoacr` — while the estate runs `acco-*-588` and
`accoacr588`, so no CI deploy could ever have landed (§16's "all ten services are deployed" was true of Azure,
not of GitHub: the apps were pushed by the local scripts in `.scratch/`). Eleven files corrected by
`.scratch/fix-workflow-resource-names-2026-12-15.cjs`, verified by a scan that now finds no name without its
`-588`. `chat.yml` also lacked `shared/**` in its `on.push.paths`, which meant a design-system fix reached the
seven Node desks and silently not the Python one; it is in both filters now, and `maps.yml` stays without it on
purpose because maps serves no HTML and bundles no `shared/ui`. The deploy jobs keep a **per-app** concurrency
group: one group shared by eight services was measured on `2d75604` and GitHub cancelled every job but one, so
serialising on the lock is not how this estate can be protected — the `production` environment's *required
reviewer* setting is, because a push of the working tree touches all ten services' paths at once and ten
simultaneous zipdeploys onto one B1 core is the outage in §11J.

**The trap this section leaves behind.** A CI deploy replaces `/home/site/wwwroot` wholesale, so a push deploys
whatever commit it came from. `HEAD` (`21a4ecb`) carries `shared/ui/navbar.js` at 15 040 bytes, md5
`e93173ac0b6273d5e9654ce6edc96591` — still the hardcoded dev host, because today's fix exists only in the
working tree. `origin/main` is one commit behind `HEAD`, with 230 modified and 43 untracked files on top of it
(`git status --porcelain`, 14:20Z). **A push of anything that does not contain this file restores the bug on the
seven desks that now serve it.** Commit the tree (or at least `shared/ui/navbar.js`) before pushing, and run
`node tools/deploy/scan-staged-secrets.mjs --allow-list` first, as §16 asks.

---

## 11N. 2026-12-16 — the administration surfaces moved from staff to Operations, locally

`docs/roles-applications-contracts-brief.md` §8 asked for one management centre instead of two desks that each held
half the truth. **Built and verified on this machine; nothing here is on Azure yet** — §16's standing instruction holds,
so this section describes a working tree, not a running estate.

**What moved.** Four surfaces: listing moderation (`/review`, `POST /api/review/:id`), the member register
(`/users`, `/users/:id`, suspend/unsuspend/verify/unverify/set-role), the service-professional board (`/providers` +
its verify) and the audit trail (`/audit`). They are now `/admin/review`, `/admin/users`, `/admin/providers`,
`/admin/audit` on ops, behind a **two-tier** door rather than ops's flat `opsRoles` list: `boardPage`/`boardApi`
(`staff` or `admin`) for the reads, `adminPage`/`adminApi` (`admin`, plus the form token or the
`X-Requested-With: fetch` proof) for every write — `services/ops/src/core/{SessionAuth,Router,Config}.js`,
`services/ops/src/services/{ListingReviewService,UserAdminService,ProviderBoardService,AuditFeedService}.js`. That split
is the strength the old staff desk already had, and an ordinary reviewer still cannot close somebody's account by
typing a URL.

**What stayed on staff.** The desk is now intake + oversight + outbox: `/`, `/listings`, `/maintenance`,
`/accommodations/*` (§8.1/§8.3, written through portal's internal API), `/api/me`, `/api/logout`, the health lines, and
`GET /api/events`. The outbox did not follow the audit *page*, because notify and any exporter dial that URL with a
token and a machine client's base address is not something a refactor may change; the rows are written by ops now, and
the read stayed where the `staff` schema's owner is.

**The old URLs answer, they do not die.** Ten reads `301` to `<CF_OPS>/…` with the query string spliced byte for byte
from `originalUrl` and `Cache-Control: no-store`; seven writes `410 moved_to_operations` naming `details.moved_to`.
A write is refused instead of redirected because most clients turn a `301` into a `GET` — a reviewer's approve click
would read as "nothing happened" — and because re-pointing a decision silently would apply this desk's rules to a
console that no longer takes it. The redirect handlers carry no session gate on purpose: a redirect discloses no
member data, so gating one buys a bounce and protects nothing, and Operations' two-tier check is what guards the row.
`services/staff/src/controllers/MovedController.js` publishes `PAGES/READS/WRITES`, and
`services/staff/test/moved-routes.test.js` reads those lists against the router *and* against the templates, so an
admin surface added without a redirect fails a test rather than breaking a bookmark.

**Config delta for the deploy** (nothing else changes, no migration, no restart of an unrelated app):

| app | key | value | why it matters |
|---|---|---|---|
| `acco-staff-588` | `CF_OPS` | `https://ops.accofinder.com` | the target of every moved bookmark and the host of the four external navbar tabs. Unset it falls back to `http://ops.accofinder.test`, which on Azure is not a crash but a redirect onto a host that does not exist |
| `acco-ops-588` | `CF_PROVIDER_INTERNAL` | `https://acco-provider-588.azurewebsites.net` | the desk-sync outbox posts every approval decision to the provider register over this key; its code default is loopback, so an unset key means every decision queues forever as "pending". The tiers stay configurable the same as before: `CF_OPS_BOARD_CAPABILITIES` (default `staff,admin`) for the reads, `CF_OPS_ADMIN_CAPABILITIES` (default `admin`) for the writes, each with a `*_ROLES` fallback for a payload that carries no capability list |
| `acco-account-588` | — | no new key | the `staff`/`admin` capability tokens it publishes are what both desks now read |

**Order, if this is ever released:** ops first (it must be able to take the actions before anything points at it), then
staff (its redirects then land on a console that works), then the desks that serve `shared/ui/navbar.js` — the bar's
four admin tabs are part of the same change. Staff's app settings must carry `CF_OPS` **before** its code ships, or the
first thing a reviewer hits after the deploy is a `.test` hostname. Serialise the publishes: §11J measured what ten
simultaneous zipdeploys do to one shared B1 core.

**Measured, not inferred.** Shadow staff desk on `:3213` with a real session: all ten moved reads `301` with the query
preserved (`?status=submitted&q=clare` arrives intact), all seven writes `410`, `/healthz 200`, `/api/me 401`
anonymous, the four guarded pages `302` to the account login, `/api/dashboard 401`, `/api/events 403` without the
token, unknown URL `404`. On `:3214` (identity stubbed in-process) `/`, `/listings`, `/maintenance` and
`/accommodations/new` render `200` and each emits `http://ops.accofinder.test/admin/…` for the moved tabs, with
`data-ops-url` on the navbar mount. Suites: staff `moved-routes / peer-resilience / photo-urls / user-boundary`
→ **29 pass, 0 fail**; ops `audit-feed / desk-sync / listing-review / provider-board / user-admin`
→ **166 pass, 0 fail**, `npm run check` clean.

**What this leaves open, stated plainly.** `staff.accofinder.com` → `ops.accofinder.com` as a *host* redirect is a
gateway/App Service binding change and has not been made; the per-URL redirects above ship with the app's code either
way. Provider decisions are currently written by two code paths on ops — `ProviderBoardService` inserts
`staff.user_admin_log` directly while `UserAdminService` goes through `AdminLogRepo` — one writer would be cleaner and
is not yet done. And `/admin/agencies` plus `/admin/applications*` are registered behind ops's flat `pageGuard`, with
the admin rule living in the service (`ApplicationQueueService.assertAdmin`) rather than in the router, which is the
one place the two-tier pattern is not expressed where a reader looks for it.

---

## 11O. 2026-12-16 — every door asks the grant, and the host second factor moved off the sign-in, locally

`docs/roles-applications-contracts-brief.md` §3 and §4. Like §11N, **built and measured on this machine, nothing here is on
Azure yet**; the working tree carries it and the estate still runs the code §11M shipped.

**#59 — what "are you a host?" is now answered from.** Every desk that opens one used to ask the question of
`account.users.role`, and that column has been a compatibility mirror since grants stacked. Six Node desks
(`portal`, `staff`, `provider`, `ops`, `notify`, `payments`) now carry the same `IdentityClient.capabilities()` fold, which
reads `capabilities[]` and the two grant booleans and falls back to the role word *only* for a payload that says nothing
about a desk — an identity service older than `2026-12-15-role-grants.sql`. The order inside the fold is the security
property: a payload that states its grants is answered from its grants, so **an emptied list reads as a revocation and
not as silence** (brief §11.4). `services/ops/src/core/Grants.js` is the same rule for the two-tier back office, with
`CF_OPS_BOARD_CAPABILITIES` / `CF_OPS_ADMIN_CAPABILITIES` over `*_ROLES` fallbacks. `web` needed a different fix: it
never decided a desk, it *searched* one — `searchUserIds()` asked the directory for `role=landlord` and now asks for
`capability=host`, so a withdrawn landlord stops surfacing in a guest's person search and a member approved after
sign-up starts appearing in it. `services/portal/src/core/SessionAuth.js::holdsHost` replaced the last portal door, and
`IdentityClient::actsAsStaff` replaced `actor.role === 'staff'` on the three rules that turn on "is the back office
working on somebody else's row" (publish queue, rent-reason, Premium verification). What is deliberately still answered
from the word: `staff`, `admin`, `manager`, `housekeeper`, `agency` — those have no grant column, so the word *is* the
grant, and inventing a column for them would be a migration that buys nothing.

**#64 — where the factor lives.** Signing in used to demand a code from every account the role word named, which meant a
member approved to host last month met a code at every ordinary login, and one whose desk was withdrawn met one too.
`/api/login` now asks only for the member's own 2FA (`account.user_mfa.is_enabled`), and the Host Portal asks for the
step-up at its own boundary: `GET /mfa/step-up` (+ `POST /api/mfa/step-up/request`, `POST /api/mfa/step-up`), stamped on
`account.sessions.mfa_verified_at` and read by every guarded portal request through
`GET /api/internal/session/step-up`. Four properties carry the design: the marker is **session/family-bound**, so a
member who answers at the account host is answered on the portal host too (`SessionRepository::create()` inherits the
head's stamp, which is what a handoff-minted row needs); the read is **never cached**, unlike the identity read beside it,
because it is the one answer that changes the moment the code is typed; `?again=1` is the **sensitive arm**, mounted on
five destructive portal routes (`contract revoke`, `building/floor/bed delete`, `allocation cancel`) against a
CF_STEP_UP_FRESH_MINUTES window; and a withdrawn grant closes the guarded pages on the next read even though the marker
survives on the row, because nothing asks a marker without asking the grant first.

**Migration delta** — one file, additive, no backfill:

| file | what it does | note |
|---|---|---|
| `db/migrations/2026-12-16-host-step-up.sql` | `ALTER TABLE account.sessions ADD COLUMN mfa_verified_at TIMESTAMPTZ` | grants nothing to `acco_service`: the state crosses to the desks over HTTP, and the column is unreadable outside this schema on purpose. `db/schema.sql` carries it too, so a fresh install gets the shape without replaying history |

Applied locally to `accofinder` and `accofinder_authtest`. Nothing else in this change needs a migration — #59 is
enforcement over the grants `2026-12-15-role-grants.sql` already wrote.

**Config delta:**

| app | key | value | why it matters |
|---|---|---|---|
| `acco-account-588` | `CF_STEP_UP_FRESH_MINUTES` | unset, or `15` | the sensitive-action window. Unset is the shipped default; a value under 1 is read as 1 minute (`max(60, m*60)`) |
| `acco-account-588` | `CF_MFA_REQUIRED_ROLES` | **retired** | nothing reads it any more. It can stay in the app settings — it is inert — but it must not be relied on to gate a desk, and it is out of `services/account/.env.sample` so nobody sets it believing it does something |
| `acco-portal-588` | — | no new key | it reaches the state with the internal secret it already has |

**Order, if this is ever released — and this one has a real dependency.** First the migration, then
**account before portal**. An account older than this change has no `/api/internal/session/step-up`, so it answers
`404`; `IdentityClient.stepUpState()` turns that into `503 identity_unavailable` rather than assuming "no step needed",
which is the right way to fail and the wrong way to sequence a deploy: portal-first takes the Host Portal down until
account catches up, account-first costs nothing because an older portal never calls the new endpoint. The desk moves in
§11N's order (ops, then staff, then the navbar-serving desks) and is independent of this pair. Serialise the publishes —
§11J measured ten zip deploys on one shared B1 core.

**Measured, not inferred.** `services/account` PHP suite **36 passed, 0 failed** — run once before the third fix below
(102.1 s, database `accofinder_authtest`, 1 643 queries) and again after it with case 35 extended (**59.2 s, 1 651
queries**), including the two step-up cases: the marker's whole life on the session and its
family, and
the screen itself — 200 on a granted-and-unanswered session, 302 to the destination when nothing is owed or the step is
answered, masked address with no full mailbox and no token in the body, and a mailer count that does not move while the
page draws. Node suites, each run `node --test --test-concurrency=1` from its own service directory: portal
**491/491**, ops **186/186**, payments **189/189**, provider **114/114**, notify **42/42**, staff **39/39**. `web` is
**394 passed, 23 failed**, and those 23 are the pre-existing group #63 (stale expectations at HEAD, listed there) — the
count is the same as before this change touched the desk, which is the point of writing it down.

**Three bugs the running site and the new cases found in code I had already written**, in the order they matter.
`SessionRepository::validate()`
did not select `u.phone`, and `AuthService::issueCode()` sends SMS to `$user->phone`: every step-up requested through a
session silently downgraded a member who has a number to their mailbox while the screen above it was offering the text.
Fixed by carrying the column in that projection — `User::toSessionArray()` still omits it, so no desk receives a phone
number it did not have before. And `AuthService::enableMfa()` called `requiredMfaRoles()`, the method #64 deleted: no
route reaches it, so the suite stayed green while a fatal sat behind it, and it is now written to leave
`required_for_roles` alone instead of merging the role word into it — the merge was how a withdrawn desk could have kept
demanding codes.

The third one was invisible to every case in the suite and is the reason the brief's "verify on the running site" is not
a courtesy. `AuthService::confirmStepUp()` finished with `UserMfaRepository::markVerified()`, which is the *login
factor's* bookkeeping: it writes `is_enabled = true`, because answering your own second factor proves you have one. A
host step-up is asked by the desk, not chosen by the member, so the first time a host answered it they were enrolled in
a code at every ordinary sign-in afterwards — the exact thing brief §4 forbids, arrived at from the opposite direction.
No case could see it, because no case signs the same member in twice. `markStepUpVerified()` now writes the evidence
(`last_verified_at`, and the channel the member actually used) and leaves `is_enabled` out of the UPDATE list entirely: a
member who turned their own factor on keeps it, one who never did is never enrolled by a step-up. Case 35 signs the
member in again after the step and asserts both halves — the login ends in a session with `challenge_required` absent,
and the row still reads `is_enabled = false`, `required_for_roles = {}`.

**Walked on the running site, which is where the third bug was found.** Two shadow desks against the same dev database,
leaving the four services the owner is running untouched: a portal on `CF_PORT=3199` (default `CF_SESSION_CACHE_MS`) and
one on `CF_PORT=3198 CF_SESSION_CACHE_MS=0`, plus an account dev server on `127.0.0.1:8009` started with
`CF_MAIL_TRANSPORT=console CF_SMS_TRANSPORT=console CF_DEV_REVEAL_OTP=true` so the codes are readable without a mailbox
(`services/account/.env` holds `CF_MAIL_TRANSPORT=brevo` and `CF_DEV_REVEAL_OTP=false`, and process env wins). A throwaway
member is registered through the real API, verified with the code the response carries, and granted host by SQL with
`account.users.role` deliberately left at `seeker` — so the desk can only open from the grant, which is #59 on the wire:
`GET /api/me` then answers `capabilities=["host"]` beside `role="seeker"`. From there, in order: sign-in with a password
alone (200, `challenge_required` absent); `GET /properties` → `302` to
`/mfa/step-up?next=http%3A%2F%2Fportal.accofinder.test%2Fproperties`; the same session's `GET /api/properties` → `403
step_up_required` with `next_step` naming the screen, so the API is closed by the server and not merely by the page; the
screen → 200 with the heading, the desk named, the entry hidden and no mail sent; code requested and confirmed → the
marker set on that session row; `GET /properties` → 200 rendering *Properties · AccoFinder portal*. Then the two arms:
with the same row aged 3 h, `POST /housing/beds/1/delete` → `303` to `/mfa/step-up?next=http://127.0.0.1:3199/housing&again=1`
(it returns the member where they came from, and `listings.bed` counted 2 rows before and after), while the ordinary
`GET /properties` on the same aged marker stayed 200 — the freshness window only tightens the destructive few. `POST
/api/logout` deletes the family's rows, the old cookie then gets `302 /login`, and the next sign-in mints a row whose
marker is empty so the desk asks again: session-bound, as §4 requires. Nothing here ran against Azure.

**What this leaves open, stated plainly.** The 60 s identity cache is still a cache, and it is now measured rather than
described: after `can_host` is switched off on a live session, the default-cache desk answered `200 /properties` at t+0 s
and t+20 s and `403` (both page and API) by t+70 s, while the `CF_SESSION_CACHE_MS=0` desk answered `403` at t+0 s. So a
revocation reaches a desk within the TTL, not at the instant Operations presses the button — brief §6 asks for
invalidation on grant change, and the honest answer is that the step-up half is immediate (that read is uncached) and the
grant half is bounded by `CF_SESSION_CACHE_MS`. The same bound applies to any identity change a desk reads from that
cache, suspension included, which is the argument for a cross-desk invalidation push (the `ops.desk_sync` outbox #53/#54
built for the provider desk is the shape of it) rather than a shorter TTL on every request. `POST /api/mfa/step-up/request`
is reachable by any signed-in member whatever their grants; it can only send to their own address, under the resend
window and the per-window cap, and it stamps nothing without the code. `enableMfa()` has no caller anywhere in the
repository — reachable through nothing, and kept because the settings screen is #58's work, not this.
`AuthService::adminSetSuspended()` takes an `$adminId` for the audit line and performs no actor-role authorisation: the
desk that calls it owns that check, which is where ops's `adminApi` tier now sits. And the browser journey through the
moved factor (#43) is not walked yet — the suites prove the rule, not the click.

---

## 11P. 2026-12-16 — the desk work is reconciled and written up for a deploy, still local

Three things closed the release, none of them a new behaviour.

**`docs/release-desk-model.md` is now the deployer's document.** §11N and §11O explain what was built and what it cost
to find; the new file is the inventory a release needs — the three migrations in execution order with their
re-run/rollback shapes, the permission rules in one place, every route that moved with its 301 or 410 target, the
settings added and retired by name and shape, the nine-step one-application-at-a-time order with the health check that
ends each step, and rollback per application against a schema that stays. It also carries the commit set (§11 of that
file), which is what an approval is being asked for.

**The development database reconciles clean, and the way to check it is not the obvious one.** Every object the three
migrations name exists in `accofinder` on `127.0.0.1:5433`, all nine indexes by name, all constraints, and
`acco_service` holds DML without DDL on both new tables while holding **no** UPDATE on `account.sessions` — which is
the point of `2026-12-16-host-step-up.sql` having no GRANT block at all. The trap: read as `acco_owner`,
`information_schema.tables` answers that `ops.desk_sync` does not exist. It does — it is owned by the migrating role
and granted to `acco_service`, so a role that holds neither is shown nothing. Reconcile as the role that applied the
migration, or through `pg_class`/`has_*_privilege()`, or just run `node tools/db-apply.js --check`, which connects as
the migrating role and therefore reports the truth. A hand-written `information_schema` query is the one that is wrong.

**The step-up screen was offering a text this deployment will not send.** `phoneSet` was
`trim($user->phone) !== ''`, while `requestMfaChallenge()` answers a refused SMS by quietly sending to the mailbox
rather than by failing. Production has `CF_MFA_SMS_ENABLED=false` and `CF_SMS_TRANSPORT=console` (§11A, test-urls §6),
so the button would have promised a code to a handset and delivered one to an inbox. `AuthService::smsChannelOpen()`
now answers the question the sender asks, the page renders from it, and the case asserts both arms plus a mailer/SMS
count that proves which one moved. Nobody was locked out by the old behaviour, so this changes no position in the deploy
order.

Re-measured on this tree: account PHP **36 passed, 0 failed**; portal **491, 0 failed**; ops **186**; payments **189**;
provider **114**; notify **42**; staff **39** — all zero failures; web **417 tests, 394 passed, 23 failed**, the #63 set
unchanged in count and in names. Still nothing pushed: `main` is six commits ahead of `origin/main` and the release's
145 paths (92 modified, 38 new, 15 deleted) are uncommitted, awaiting the owner's word in chat. §11R records the eight commits that followed, and the count they actually carry.

---

## 11Q. 2026-12-16 — the desk model walked in a browser, and the revocation clock measured

The suites said the grant model works. This is the same path driven by a person-shaped client: register, sign in with a
password, be asked for a code once, host a building, have the grant withdrawn, and see exactly which doors close and
which stay open. **Nothing here ran against the deployed estate.** Three throwaway desks on this machine — the account
service twice (`127.0.0.1:8014` with `CF_MFA_SMS_ENABLED=false`, `127.0.0.1:8015` with it `true`) and one portal on
`127.0.0.1:3211` — all stopped and every harness under `.scratch/` deleted afterwards, along with the one member row the
walk registered.

**Why a port topology and not the `.test` hosts.** The real local topology puts each desk on its own hostname behind the
shared `:80` router, and that router belongs to the services already running on `3020/3021/3100/3110`. Booting a fourth
`.test` host would have meant editing that router or stealing a port from a live desk. All three throwaway desks are
therefore on `127.0.0.1`, differing only by port: `AuthService::cookieDomainFor()` returns an empty string — a host-only
cookie — when the responding host is not inside `CF_COOKIE_DOMAIN`, and a host-only cookie is shared by every port on
`127.0.0.1`, which is exactly the property the walk needs. Console mail/SMS transports plus `CF_DEV_REVEAL_OTP=true`
supply the codes.

**What the browser saw, in order.**

1. `GET /api/me` on the portal for a member whose row reads `role='seeker'` and `can_host=true` answered
   `{role:"seeker", capabilities:["host"], desk:"web"}` — the wire carries the grant, and the legacy word is only a label
   (§11O's rule, observed rather than asserted).
2. Sign out, sign back in with the password alone: no OTP screen. The browser landed on `/mfa/step-up?next=…:3211/` —
   kicker `EXTRA CHECK`, masked address, and the sentence promising that "you will keep your normal access to the mart
   and the rest of AccoFinder while this is pending". That is brief §4's order: approval does not interrupt the account,
   the first protected host page asks.
3. `Send my code` → email → code → `Dashboard · AccoFinder portal`, and `/properties` on the same session answered 200
   without a second ask. `account.sessions.mfa_verified_at` was set on the row the session presented, while
   `account.user_mfa` stayed `is_enabled=false, required_for_roles=[]`: **a step-up verifies, it does not enrol.**
4. On `:8015`, the same member on the same day got the SMS arm ("Text it to my phone instead"), and clicking it produced
   one `purpose:"login_2fa"` SMS. On `:8014` the arm is absent and the log holds one SMS line for the whole walk — the
   registration phone check. §11P's fix gates the offer on the transport the sender will actually use.
5. `…/mfa/step-up?next=…&again=1` renders the sensitive arm: kicker `SENSITIVE ACTION`, "Your earlier code opened the
   portal; this one is for the action itself." The five destructive posts stay the only routes behind it
   (`Portal.js:647,669,671,675,678`).

**The revocation clock, measured rather than assumed.** `can_host=false` written at 20:50:40. `/properties` answered 200
at +14 s, +19 s and +24 s, then 403 at +100 s, +104 s and +109 s. The flip sits at the expiry of the 60-second identity
cache (`CF_SESSION_CACHE_MS`), counted from the last read that actually went to the database — the three cached hits did
not extend it, which is the behaviour worth knowing: **a revocation is not instant, and its bound is one TTL, not one
request.** Through the same window the member kept everything else: `/api/me` on the portal still answered 200 with
`capabilities:[]`, and the account desk's own `/api/me` on a second host returned the same row with `is_verified=true,
is_suspended=false`. The session survived; only the host door closed.

**Existing data survived the grant, in both directions.** A read-only pass over the development database counted, per
member, the rows the desk model is not allowed to disturb:

| member | legacy role | grants | personal rows still attached |
| --- | --- | --- | --- |
| #3 | `landlord` | host | 1 property, 2 host-raised jobs, 1 contract, 4 allocations |
| #54 | `provider` | host only | 3 saved listings, 2 views, 1 application |
| #4 | `seeker` | none | 2 views, 1 application, 3 allocations |
| #19 | `landlord` | host + provider | provider profile, desk application |

Platform totals with both grants present: 21 saved-listing rows, 21 view rows, 3 applications, 1 property, 6 provider
profiles, 3 jobs raised, 1 contract each way, 4 allocations. `role='landlord'` with `can_host=false` counts **zero**
rows — §5's backfill in `2026-12-15-role-grants.sql` did reach every existing host — and #54 is the live counterexample
the brief asked for: the word says provider, the grant says no, the door closes, and the seeker's three saved listings
are untouched. After the walk's member was deleted, every one of those totals was re-read and unchanged; only
`users`, `can_host` and the `seeker_with_host` count moved by one.

**Three things this walk found that are not blockers, and one that is worth a decision later.**

- **A deep link survives a sign-in only inside the whitelist.** `GET /session-check?next=http://127.0.0.1:3211/properties`
  landed on `http://127.0.0.1:3211/`, the desk root rather than the page. `NextUrl::sanitize()` accepts an absolute URL
  only when its host equals or sits under `allowedHostSuffix()` (the cookie domain minus dots) *and* its port is one of
  `[80, 443, CF_PORT, CF_PLATFORM_URL port]` (`Core/NextUrl.php`, `Core/App.php:234`); `127.0.0.1:3211` satisfies
  neither in this configuration, so the value falls back — and because the fallback then equals `CF_PLATFORM_URL`,
  `nextExplicit` is false and the member lands on the desk's root instead of the requested page. **On the deployed
  topology this is inert**: every desk is a subdomain of `accofinder.com` on 443. It is a note for anyone who later
  drives the platform over LAN IPs or non-standard ports, where a bookmarked deep link would quietly lose its path.
- **The refusal page renders the whole host sidebar.** `views/errors/forbidden.ejs` includes `partials/sidebar`, so a
  member with no host grant is shown Dashboard, Properties, Allocations, Rent — every door that answers 403. The copy is
  correct and the guard is server-side, so this is presentation. Cleaning it means passing the grant set into the error
  render, which is a page-design task, not a security one, and brief §1 says do not disturb working behaviour to polish it.
- **`sidebar.ejs:28` prints "Accommodation Provider" as desk copy** regardless of which grants a member holds, and it is
  the only place that string is built. It is a heading, not an access decision: no `role` read is involved, so it is not
  a §3 leak. Noted for whoever next touches the nav.
- **A step-up email is titled "Your AccoFinder sign-in code"** because `deliverCode()` reuses purpose `login_2fa` for it
  (`AuthService.php:678-680`, deliberately: the code table's uniqueness is per purpose). Changing the subject means a new
  purpose value and a matching `otp_codes` row shape. Cosmetic; left alone here.

---

## 11R. 2026-12-17 — the eight commits are made, locally, and nothing is pushed

The owner answered the ask in §11 of `docs/release-desk-model.md` with "proceed with the eight commits", and named three
things to do before each one: run that section's tests, run the staged secret scan, and read the staged diff to confirm
nothing unrelated is in it. All three were done for each commit. Push and deploy were excluded from that approval and stay
excluded: `main` is now fourteen commits ahead of `origin/main` — the six the owner asked for earlier and these eight — and
**no Azure application has been touched**.

| # | commit | subject | paths |
| --- | --- | --- | --- |
| 1 | `f7ec86a` | Make the host second factor a session fact | 10 |
| 2 | `68598e8` | Ask the grant, not the word, in the PHP identity layer | 6 |
| 3 | `fce1fda` | Meet the host step-up at the Host Portal's door | 13 |
| 4 | `8b1f845` | Give Operations the two back-office tiers and a door vocabulary | 21 |
| 5 | `875de33` | Move moderation, members, providers and the audit log onto Operations | 26 |
| 6 | `d097027` | Answer the moved staff URLs permanently | 44 paths, 43 entries |
| 7 | `401e666` | Let every peer desk read the grant instead of the label | 22 |
| 8 | this commit | Record the desk work | 4 |

**146 paths, 92 modified, 39 new, 15 deleted.** §11 counted 145, and the difference is a counting artefact rather
than a change of scope: that figure came from `git status --porcelain`, which folds a whole untracked directory into one
line. Measured from the history these eight commits made, the release carries 146 paths. The commit 6 row shows 44 paths against 43 entries because git
pairs the deleted `services/staff/src/controllers/AuditController.js` with the new `EventsController.js` as a 51% rename —
which, in that one case, is what actually happened: the outbox handler is the part of the audit controller that stayed on
the staff desk.

Three files did not land where the proposed table put them, each for the same reason — a checkout of the earlier commit
would not have run:

- `services/account/tests/{cases,harness}.php` → commit 2, because `cases.php` is one `return […]` array and its step-up
  cases cannot be split from its grant cases. Consequence: commit 1 registers `GET /api/internal/session/step-up` and
  commit 2 supplies `InternalController::stepUpState`, so those two revert as one unit.
- `services/ops/src/core/Router.js` and `services/ops/test/grants.test.js` → commit 5. Router mounts
  `this.c.{users,providers,review,audit}`, which are commit 5's controllers, so commit 4 would fail at boot;
  grants.test.js `readFileSync`s five commit 5 files, so it would throw.
- the fifteen `services/staff/**` deletions → commit 6 rather than 5, so no revision between them has the moved console and
  its old copy live behind two different doors.

Evidence, re-measured on the tree each commit was taken from. Every suite line quoted in the eight messages traces back to
one of these runs, each of which measured the complete working tree rather than an intermediate checkout:

- account PHP: **36 passed, 0 failed** in 108.5 s (124.1 s at commit 1), database `accofinder_authtest`, 1665 queries
- portal: **491 tests, 491 passed, 0 failed** in 22.6 s
- ops: **186 tests, 186 passed, 0 failed** (7.5 s at commit 4, 5.7 s at commit 5)
- staff: **39 tests, 39 passed, 0 failed** in 3.3 s
- notify **42/42**, payments **189/189**, provider **114/114** — all zero failures
- web: **417 tests, 394 passed, 23 failed** — the #63 set, unchanged in count and in names, and untouched by this release

**One repair no earlier write-up recorded.** `services/portal/src/views/pricing.ejs` carries "Resident interest" and
"signed-in residents only" from `7a9878c`, and two portal tests were never updated with that copy, so `price-insights` and
`price-suggestion` were red at the parent of commit 3. The portal suite has therefore not been green at any earlier commit
in this range, and the "portal 491, 0 failed" figure §11P quoted describes this working tree rather than `main`. Two test
lines, no behaviour change.

**Secret scanning.** `node tools/deploy/scan-staged-secrets.mjs --allow-list` ran against the index before every commit —
146 paths across the eight, zero matches. The tool names three known-and-allowed values on each run
(`services/account/.env:CF_DB_PASS`, `services/account/.env:CF_INTERNAL_SECRET`, `services/chat/.env:CF_DB_PASSWORD`):
those are `.env` files already present in HEAD from before this release, and none of them appears in a path any commit
above carries. No `.env`, no `.scratch` harness, no `stepup-cred-*.txt`, no `build/` staging tree and no `node_modules`
entered the history this release created.

---

## 12. Stage 9 — the phone app

**This stage waits for the domain.** It no longer has to: `accofinder.com` went live on 2026-12-14 (§11I).
The deployed shape of the app is "one host per service, derived from one name you own": `accofinder.com` becomes `www.accofinder.com`, `account.accofinder.com` and `portal.accofinder.com`. Azure's free host names do not follow that pattern — the account app is `acco-account-588.azurewebsites.net`, not `account.<something>` — so there is no value to type into Diagnostics that reaches a domain-less deployment, and `origins.js` is not the thing that is wrong. Before Stage 5 ran, the phone stayed on the Wi-Fi addresses it uses today.

The mobile app needed a real change for this, and it has one: `apps/mobile/src/api/origins.js` now decides the topology from the single host value, so `192.168.0.18` means "one machine, three ports, http" and `accofinder.com` means "one host per service, https, no port". `tools/app-origins-check.js` proves that rule without a phone (51 assertions, all passing today), including the trap that made this necessary: Expo Go reports `192.168.0.18:8081`, and using 8081 as a service port dials the bundler and reports a healthy platform as dead.

To point a build at the deployed platform, create `apps/mobile/.env.local` with one line:

```
EXPO_PUBLIC_CF_HOST=accofinder.com
```

That file **now exists** (created 2026-12-14), and `apps/mobile/.env.local` is the form to use because `apps/mobile/.gitignore` already ignores `.env*.local` — a plain `.env` there would show up as an untracked file waiting to be committed. (No `https://`, no path. Expo inlines `EXPO_PUBLIC_*` at build time, so changing it means a new build, not a reload.) Its three origins were proven against `src/api/origins.js` without a phone: `https://www.accofinder.com`, `https://account.accofinder.com`, `https://portal.accofinder.com`. To test it *right now* without building anything: open the app in Expo Go, **Settings → Diagnostics → the address field**, and type the domain. Diagnostics then shows one host per service and its reachability probes hit the deployed hosts — which is also the fastest way to confirm the mobile path works before you spend an hour on a build.

Things that are true about the app on a deployed platform:
- It stores nothing about the session itself; the React Native cookie jar holds `cf_session` because the app talks to the same host the browser story describes. No code change is needed for the domain move, and there is no per-service host to type.
- Deep links and "share listing" URLs come from `CF_PUBLIC_URL` on the web service, so a mismatch between that and what the app shows is a bug you will see as two different URLs for one listing.
- Sign-in works only if `account.accofinder.com` is reachable over https with a valid certificate — the phone will not accept the self-signed convenience of LAN preview.

---

## 13. Stage 10 — keep it alive: backups, logs, alerts

1. **Backups.** Database: the Flexible Server keeps automatic backups (7 days default, retention is a parameter) — confirm **Backup** in the server blade shows a policy, and note that backup storage beyond the provisioned size is billed. Apps: no action; the artefact is the backup, because it is reproducible from a commit. The thing with no backup in this whole design is uploaded photo bytes on `/home/data` for provider evidence — if that matters, say so and I will add a Blob copy rather than pretending the disk is durable.
2. **Logs.** **Monitoring → Log stream** per app is the day-to-day tool. For anything you want to search later, turn on diagnostic settings to a Log Analytics workspace, and understand that this is a real cost line (ingest is billed per GB) — start with `Warning` level and only raise it when debugging.
3. **Alerts**, three, on the app plan or per app (**Monitoring → Alerts → + Alert rule**):
   - *Availability* — "Http Average Response Time" is not what you want first; use the platform's **Http Requests** failure metric, and alert if any app returns ≥ 500s.
   - *Health check failures* — the `/api/health` path from §6.1 exists precisely so this metric means something.
   - *Database connections* — alert near the ceiling from Stage 3.3; a pool exhaustion looks like a hung website, and a text message 20 minutes before is worth the five minutes of setup.
4. **A weekly 10-minute habit:** open `https://accofinder.com`, sign in, look at the one thing that is yours. The failures that hurt are the ones where every page still loads but a background service quietly stopped.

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

15. **The scheme a browser was served is declared, not guessed, and the account service prefixes siblings onto the registered domain.** Six files, from the measurements in §11K: `trust proxy` was added to `services/{ops,staff,provider,notify,payments}/src/core/App.js`, then each of those constructors began writing `x-forwarded-proto` from its own configured origin (`CF_SELF_URL`/`CF_PUBLIC_URL`/`CF_PROVIDER_PUBLIC`), because App Service's frontend terminates TLS and never names the scheme it spoke; and `services/account/src/Controllers/PageController.php:192` stopped prefixing `portal.`/`staff.`/`ops.` onto a front door that is already `www.accofinder.com`. **All six are live on Azure and none of them are in git** — item 1's "committed and pushed" sentence describes `9b29c14`; the five Node copies went by zip in §11K A, and the PHP one went as deployment `01b45fcc` at 18:05Z in §11K C, which also left the `CF_PORTAL` & friends settings on `acco-account-588` as a second, redundant layer of the same rule rather than the only thing holding the page up.

**Verified on this machine:** all fifteen items above as far as a machine with no Azure *and no Docker* can reach — the account zip is a valid archive with the expected contents and no secrets; a Node service laid out exactly like a deployed artefact binds `PORT`, boots, and serves `/static/accofinder.css`; notify and payments reach the shared `accofinder` database (`/api/ready` reported `database=ok`, payments 200); the three browser-facing suites pass from inside their own folders (portal 143/143, provider 59/59, web 84/84); the origins check passes 51 assertions; all 55 of the account service's PHP files parse under 8.4.25; and all ten workflow files plus the composite action parse as YAML, so `account.yml` will at least start before it can fail. One of those checks is worth calling out, because a gate that never fails is a gate nobody trusts: I ran §6.3's extension assertion against this PC's own PHP, and it did what it is supposed to do — printed `missing extension: pdo_pgsql` and exited 1. The same one-liner will therefore only pass in the pipeline when the image genuinely has all three. The pre-push gate from item 14 was tested the same way: a file containing a real Azure password was staged, the tool printed its key name and exited 1, and the commit was blocked until the file was unstaged.

**Now verified by CI rather than by me, because CI had Docker and I did not:** the image builds; `pdo_pgsql` compiles against `libpq-dev` in that base image; the Apache configuration parses (`Syntax OK`) and starts under `mpm_prefork`; the web SAPI serves `/static/accofinder.css` with HTTP 200 (52 115 bytes) from inside the image; and the application reaches the `pgsql:` PDO driver, failing only on the connection a GitHub runner does not have (§6.3 has the table, the two bugs, and the 500's stack trace). §7.5 has the same result for the other eight services.

**Still only the first real deploy can answer:** that the service principal's OIDC token is accepted by `azure/login` and that the token's roles are enough to write to the app; that `az acr login` pushes and the app then *pulls* — the registry credential and the app's `DOCKER_REGISTRY_SERVER_*` trio have never carried a byte between them; and that nine apps fit one B1 instance under traffic. Every one of those is Azure's, not the code's, and each has a stage above where you find out cheaply.

**Still only Azure's to answer:** that nine apps fit one B1 instance; that App Service's front end proxies WebSockets the way chat needs at your scale; that the managed certificate issues for every subdomain; what the outbound IP actually is; and that Paystack's webhook signature check passes against their live endpoint. Each has a named place in the stages above where you will find out cheaply.

**One local limitation to be honest about, and it is broader than the extension:** this PC's PHP has no `pdo_pgsql`, no `openssl` and no `opcache`. So the parts of the account service that have never executed here are its database layer and `src/Core/Crypto.php` — the AES-256-GCM envelope around a tenant's national ID number. The code and its guards are readable and I have read them; the encryption has run on a machine for the first time only when a deployed container does it. The pipeline asserts the extension exists before it lets that code ship, which is the strongest statement available from a laptop.

---

## 16. What I still need from you to run the next stage

Most of what this section used to ask for is closed by evidence rather than by answer: the resource group is
`AccoFinder`; the region is `southafricanorth`; the plan is `acco-basic` at B1; **the domain question is
answered — `accofinder.com`, bought, delegated to an Azure DNS zone, certificated, and live on every service
(§11I)**; and the phone app has its host file (§12). What is genuinely still open, with the exact shape of
each thing so it can be pasted rather than described:

1. **Brevo's three signing values** — they are generated per account in Brevo's own UI, so nothing outside
   that dashboard can derive them: a `TXT` at `@` (`brevo-code:<token>`), and two `CNAME`s,
   `brevo1._domainkey → b1.<token>.dkim.brevo.com` and `brevo2._domainkey → b2.<token>.dkim.brevo.com`.
   Give me those three strings and I publish them in the same zone in one command each, then flip
   `CF_SMTP_FROM` (`acco-notify-588`) and `CF_BREVO_FROM_EMAIL` (`acco-account-588`) from the Gmail address
   they hold today to `no-reply@accofinder.com`. **Order matters and is the reason this is item 1:** Brevo
   refuses to send from a sender it has not authenticated, so moving the address first would turn working
   mail into refused mail. SPF (`v=spf1 include:spf.brevo.com ~all`) and DMARC (`p=none`) are already
   published and verified resolvable.
2. **Paystack's three keys, and two URLs typed into its dashboard** — `acco-pay-588` has
   `CF_GATEWAY=auto` and no `CF_PAYSTACK_SECRET_KEY`, so `Config.gatewayMode()` resolves to the stub
   (`services/payments/src/core/Config.js:203`) and **a payment on the live site is currently fabricated, not
   charged**. The keys go in `Desktop/accofinder-azure/secrets.txt` and I push them; the URLs are read out of
   the code rather than guessed: Paystack's redirect/authorised URL is
   `https://pay.accofinder.com/pay/return` (`PaystackAdapter.js:48` builds it from `CF_PAYSTACK_BASE`, which
   is already correct) and its webhook endpoint is `https://pay.accofinder.com/api/webhooks/paystack`
   (`core/Router.js:85`), whose signing secret is the third key.
3. **The two database passwords and the blob SAS that a settings dump printed (§11I)** — this one is yours to
   run, not mine. `Desktop/accofinder-azure/secrets.txt` is outside this workspace and I have agreed not to
   read it, so a rotation that has to write a new value into that file cannot be driven from here. Three
   commands, in this order, from a normal shell:

   ```bash
   node tools/deploy/rotate-db-password.mjs --check        # today: all three lines say "ok"
   # edit CF_DB_OWNER_PASSWORD and CF_DB_SERVICE_PASSWORD in secrets.txt to new values first, then:
   node tools/deploy/rotate-db-password.mjs --rotate acco_owner
   node tools/deploy/rotate-db-password.mjs --rotate acco_service
   ```

   `acco_owner` is used by `acco-account-588` alone; `acco_service` by the other seven that hold a database
   credential at all (`acco-maps-588` holds none, it is stateless). After each `--rotate`, tell me and I will
   push the new `CF_DB_PASS` to the apps that carry it **one at a time**, waiting for `/api/health` between
   each — that is the lesson of §11J, and a parallel push here is a 20-minute outage. A blob SAS needs no
   rotation if its own `se=` expiry has already passed; `plan`-style reading of the setting answers that in
   one line, and it is the storage account key that has to be regenerated if it has not.
4. **Whether the plan stays a B1** — §11J measured it: ten always-on containers *run* on one shared vCore and
   cannot *start* on it (44–106 s alone, over 900 s together, and the platform kills the container when that
   window ends). Right now that is a deploy-time problem, not a runtime one, so B1 is workable as long as
   settings are written one app at a time. The day this takes real traffic, `B2s` (2 vCore, 3.5 GB) is the
   step that makes a restart boring instead of an event. It is your money, so it is a question and not a
   change: `az appservice plan update -g accofinder --name acco-basic --sku B2s`.
5. **Twilio, only if SMS is ever wanted** — `CF_TWILIO_ACCOUNT_SID` / `CF_TWILIO_AUTH_TOKEN` /
   `CF_TWILIO_FROM` are absent, `acco-notify-588` runs `CF_SMS_TRANSPORT=console`, and
   `CF_MFA_SMS_ENABLED=false`, so a code by text is not a path anyone can fall down. Nothing is broken;
   nothing is available either.
6. **A word before any of this reaches GitHub.** The working tree is `209` files modified and `42` untracked
   ahead of `HEAD` (`21a4ecb`), and production is running much of it: five `App.js` files, `PageController.php`,
   every migration under `db/migrations/2026-12-*.sql`, `.github/workflows/ops.yml`. Nothing has been committed
   or pushed here because that is yours to ask for, and the pre-push gate exists precisely so a push is a
   decision — `node tools/deploy/scan-staged-secrets.mjs --allow-list` first, then `git commit`, then `git push`.
   Say the word and I will do exactly that, per service, with the runbook updated to name the commit each app
   is running. Until then the honest statement of what is live is this file, not `git log`.

Two things this section used to ask for are **not** open any more, and it is worth naming them so nobody
re-does the work: the GitHub variables (item 3 above, §7.4) are in and all ten services are deployed, and the
question of whether `services/account/Dockerfile` builds was answered on 2026-10-14 — it builds, its three
extensions load, and the app runs the working tree's code today (§11H). If a pipeline step goes red, paste the
message rather than guessing at it: the Azure-side failure shapes in §6.4 and §11J each have a one-line fix
I can make from here.


## 11S. 2026-12-17 — the pipeline became the thing that had to be fixed, then four desks landed

This section is the record of the first four role-model deploys, and of the two pipeline changes they
required. Everything here was measured on the wire and on the served filesystem, not inferred from a run's
colour.

**1. The account app was not running the image its own pipeline had built.** Run `account #3`
(`workflow_dispatch`, commit `4732f0f`) was green end to end: the OIDC login exchanged the runner token,
`az acr login --name accoacr588` worked, the tag `4732f0fd6b7f…` landed in the registry, `linuxFxVersion`
named it, the app reported `Running`, `/healthz` answered 200 — and the site still served the 2026-12-14
tree. The cause was one setting: `appCommandLine = /home/site/startup.sh` with
`WEBSITES_ENABLE_APP_SERVICE_STORAGE=true`. That script is the 2026-12-14 overlay method (§11K); it runs
`cp -a /home/site/wwwroot/. /var/www/html/` and then `exec apache2-foreground`, so every boot copies the
stale zip tree over the freshly pulled image. **A container app with a startup command has delegated its
own entrypoint**, and every future image deploy is a no-op while that is true.

Two things about clearing it, both measured:

- `az webapp config set --startup-file ""` exits 0 and changes nothing. The value that works is the ARM
  PATCH: `az rest --method PATCH --uri "…/Microsoft.Web/sites/acco-account-588/config/web?api-version=2022-09-01"
  --body '{"properties":{"appCommandLine":""}}'`, confirmed by `az webapp config show --query appCommandLine`
  returning empty. On this setting the CLI's exit code is not evidence.
- The cold start took about seven minutes, not the one to three the plan assumed. `WEBSITES_CONTAINER_START_TIME_LIMIT`
  is 900 on the app, so the platform was still willing to wait while the health loop in `account.yml` was not:
  it polled 40 × 10 s and accepted *any* non-`000` code, which is both too short a budget and too weak a
  condition — a crash-looping container reports 503. It now polls 90 × 10 s and requires 200.

`restart` is not enough to make an image change take effect either. On 2026-10-26 a run went green with the tag
correctly pinned and the route that commit added still answered 404 for minutes: `az webapp restart` leaves the
app in the same process slot, while `stop` → `start` tears the container down and makes the platform pull the tag
again. So the account workflow does stop/start, then reads `/healthz` from the internet.

The rollback anchor was made first: the registry held only `latest`, and the same build overwrites `latest`, so
`az acr import --name accoacr588 --source accoacr588.azurecr.io/acco-account-588:latest --image
acco-account-588:pre-release-20261217` (same digest `sha256:33b6c1d8d9aa…`, verified with
`az acr repository show --query digest`). Note `az acr update` is registry-level, not per-image, and `acr import`
has no `--quiet`.

**2. The zip apps could not ship a `node_modules` directory, and a three-file sample could not prove they
did.** Two findings from the provider deploy:

- OneDeploy's NodeProjectOptimizer archives a top-level `node_modules` into `node_modules.tar.gz` and leaves it
  packed, because `appCommandLine=node src/server.js` skips the Oryx start script that would unpack it. The
  container then boots and reports `Cannot find module 'express'`. The artefact therefore carries the tree as
  **`deps/`**, and the deploy job creates the link the platform will not: a `POST /api/command` to the app's Kudu
  with `/bin/sh -c "rm -rf node_modules; ln -sfn deps node_modules; test -f node_modules/express/package.json &&
  echo LINKED"`, retried twelve times at fifteen-second intervals, with a plain GET first to wake a sleeping Kudu
  (the ARM bearer token is accepted there). The build step proves the artefact before uploading it:
  `unzip -l … | grep -q 'deps/express/package.json'`.
- Sampling three files proved provider was behind and proved nothing about portal, where all three happened to
  match by luck. The replacement is a whole-tree comparison: `find src shared public -type f | sort |
  xargs sha256sum` on the app and the same walk in the worktree, reporting `identical / differing` and the files
  present on only one side. Provider: 64 of 64 identical. Portal: 121 of 121. Ops: 108 of 108.

**3. "Holds 200" replaced "answers 200".** Commit `8f47f32` changed every node desk's gate to five consecutive
200s across up to sixty polls. The reason is the provider deploy: `SiteStartupCancelled` at 17:16:23, the probe
succeeded at 17:21:14, and between the two the desk answered 503 and then nothing for five minutes — behind a run
that a weaker gate would have called finished.

**4. What each desk's proof was.** `acco-account` from its image, and `acco-provider` (run 50111183103, green),
`acco-portal` (50114211834, green) and `acco-ops` (50118440217, **red at its health gate**) from zip runs on
main. Ops is the case that justifies measuring rather than trusting: its deploy and symlink steps both succeeded,
the served tree matched the worktree 108/108, and the four surfaces this release moved —
`ops.accofinder.com/admin/review`, `/admin/users`, `/admin/providers`, `/admin/audit` — answer 302 to the sign-in
host, which the old code cannot do because they did not exist on ops. The gate went red because of item 5.

**5. Three settings writes in one pass took the estate down for four minutes.** `ops CF_PROVIDER_INTERNAL`,
`staff CF_OPS` and `web CF_OPS` were written back to back and ops was then started, because they had been
approved together. At 18:16Z the sweep read `account 200, maps 200` and `000` for the other eight — TCP connected
in 0.04-0.09 s and then hung, while ARM reported every app `Running`. At 18:19Z it read nine 200s and one 503;
at 18:20:55 all ten were 200. **Nothing was written in between.** This is §11J's single-core ceiling exactly as it
is documented, and the rule it broke is the one §11J states: never let two settings passes touch the whole estate
in one go. The correction for the six remaining desks is one write, then that desk held at 200, then the next.
It also carries a second lesson for the runbook: when a whole-estate `000` follows a settings write, re-measure
twice over three to five minutes before issuing `stop`/`start`. The serial-boot cure in §11J is for a state that
survives that window; applying it to a self-recovering estate adds ten boots to the queue it is meant to drain.

**6. The gates, and what they do not cover.** `on.push.paths` on the eight per-service workflows is now
`services/<name>/**` only; `pull_request.paths` stays broad so a shared or pipeline change is still reviewed.
Every service workflow has `workflow_dispatch`, which is how a desk is redeployed after an App Setting changes —
a settings change has no commit to hang a push on. `MAPS_DEPLOY` and `CHAT_DEPLOY` were written here as
"deliberately still absent"; both were switched on later the same evening and both desks are in §11T, with the
reasons kept there rather than dropped: maps must keep `/` at 403, and chat is the one zip app still letting
`pip install` run on the worker.
`.github/workflows/oidc-probe.yml` has been deleted; it existed to print one `sub` claim and did.

## 11T. 2026-12-17, evening — the other six desks, and the ceiling that turned out to cover dispatches too

Six `workflow_dispatch` runs later the estate was on this release everywhere. Each one is recorded with the
number that proves it, because "the run was green" is the claim this section exists to replace.

| desk | run | commit | deploy job | whole-tree hash against the worktree | the observable only the new code produces |
| --- | --- | --- | --- | --- | --- |
| staff | 50129105431 | `8f47f32` | completed success | 44 identical / 0 differing | `/review`, `/users`, `/providers`, `/audit` → **301** to `ops.accofinder.com/admin/…` |
| pay | 50141387568 | `8f47f32` | completed success | 73 / 0 | `/api/health` 200, gateway still offline by design (no Paystack keys, §11J) |
| notify | 50147516743 | `8f47f32` | completed success | 61 / 0 | `/api/health` 200 on the new tree; the Brevo transport itself predates this release (§11J) |
| web | 50150784955 | `8f47f32` | completed success | 100 / 0 | `/` 200 — the capability tabs are behind a session, so that walk is still owed |
| maps | 50155337340 + 50155418823 | `8f47f32` | both completed success | already matched HEAD | `/` stays **403**, `/api/health` 200 |
| chat | 50159042369 | `8f47f32` | completed success | 28 / 0 | `/api/health` 200 after a fresh boot line in `/home/LogFiles/app-run.log` |

Ops was redeployed once more after its settings pass (run 50141475683, green), which is the desk §11S item 5
took down. Provider ran on `6f4df0f` and account on `4732f0f`, both older than HEAD, and neither needs a re-run:
`git diff --name-only 4732f0f..HEAD` returns **thirteen paths, every one of them under `.github/`**. That single
command is what turns "this desk deployed an older commit" into a decision instead of a worry — the two commits
after the account deploy changed the pipeline, not the service.

**The ten switches, proved from the side that is readable.** `GET /repos/…/actions/variables` answers 401 without
a token, and this PC has no `gh` and no `GITHUB_TOKEN`, so the repository variables cannot be listed from here.
They do not need to be. Each deploy job carries `if: vars.<NAME>_DEPLOY == 'true'`, so a deploy job that *ran and
succeeded* is a durable record that the variable was true at that moment — `.scratch/deploy-proof.cjs` prints the
ten side by side with their shas. The end state the owner asked for is reached: a push that touches
`services/<name>/**` now deploys that desk and only that desk.

**A dispatch is a settings write wearing a different hat.** §11J's ceiling was written about `appsettings set`;
the same one vCore also refuses two *deploys*. Three estate-wide `000` windows were measured today — 18:16Z
(eight desks), 19:47Z (ops and pay `000`, staff 503), 21:07Z (maps `000`) — and two of the three followed two
`workflow_dispatch` clicks inside the same minute. Every one cleared itself within four minutes with nothing
written in between, which is the re-measure-before-`stop`/`start` rule from §11S item 5 working. The operational
form is: before dispatching the next desk, `GET /actions/runs?per_page=5` and confirm nothing is `in_progress` or
`queued`.

The `concurrency` groups are `group: <service>-${{ github.ref }}` with
`cancel-in-progress: ${{ github.event_name == 'pull_request' }}`, so a second dispatch on main is **queued behind
the first, not cancelled** — maps is the proof, where both runs completed successfully back to back and the desk
was sent its artefact twice. On web and chat the queued twin shows `cancelled` with no jobs at all, which is what
a hand-cancelled pending run looks like. Either way the queue is not a guard rail: it turns one stampede into two
sequential restarts.

**A second overlay trap, found in chat and not yet closed.** Chat is `PYTHON|3.12` with
`appCommandLine=/home/site/startup.sh`, which is the shape §11S item 1 warns about, and it is harmless here for a
different reason: the script `cd`s into `/home/site/wwwroot` and runs the app from there — it copies nothing over
anything, and the deploy landed (files dated 21:13–21:14, `vendor/` kept from 2026-12-14 because OneDeploy does not
delete directories the zip does not contain). But line 10 of that script is
`if [ ! -f vendor/fastapi/__init__.py ]; then pip install --target vendor -r requirements.txt; fi`. The install is
guarded on **one package's presence**, not on `requirements.txt`, and `vendor/` survives every deploy. So the next
time a dependency is added or bumped, chat will boot the old vendor tree and the change will not take effect — the
same class of silent no-op as the account overlay, found by reading the script rather than by a failed deploy.
Two things would close it: a requirements-hash guard (`vendor/.requirements.sha256`, reinstall when it differs),
and bringing `startup.sh` into `services/chat/` so the pipeline writes it instead of it living only on the volume.
Both are production writes and neither has been done.

**What this release does not close.** Five things, none of them a deploy:

1. The signed-in walk. Every row above is an unauthenticated observable; the capability-driven tabs, the host
   application form and the ops approval queue all need a member session and a landlord session in a browser.
2. Chat's dependency guard (§above) — a `requirements.txt` change will not reach the running desk today.
3. `acco-account-588` is safe only while `appCommandLine` stays empty. A future zip deploy would set it again and
   silently defeat every image deploy after it, so `account.yml` should assert the value as a deploy step. Measured
   empty at 21:24Z: `az webapp config show --query '{cmd:appCommandLine,fx:linuxFxVersion}'` returns
   `""` and `DOCKER|accoacr588.azurecr.io/acco-account-588:4732f0fd6b7f…`.
4. The `production` GitHub environment is still unprotected, and nothing routes through it: the deploys are
   variable-gated, not environment-gated.
5. Outside Azure, unchanged: Paystack's three keys, Twilio's, and the sender-authentication rows in §10.

Two naming traps worth writing down while they are fresh. The payments service lives in `services/payments/` and
deploys to `acco-pay-588` — `git diff … -- services/pay` returns an empty list and looks exactly like "nothing
changed". And `maps.accofinder.com` has no DNS record at all, so a `000` from that name is a lookup failure, not an
outage; the desk is reached on `acco-maps-588.azurewebsites.net`, where `/` is 403 by design and `/api/health` is
200.

**The closing sweep, run twice (21:23Z and 21:33Z) with no writes in between.** `.scratch/gate-sweep.cjs` walks
the release's security surfaces from the open internet: `/register` renders **0** `name="role"` inputs, account's
three internal reads (`/api/internal/users`, `/session/step-up`, `/applications`) and portal's two
(`/internal/listings`, `/internal/taxonomy`) answer **403**, staff's four old surfaces answer **301** to
`ops.accofinder.com`, ops's four `/admin/…` answer **302** to the sign-in host, maps stays **403**, web answers
**200**, and all ten `/api/health` come back **200 in the same sweep**. Two desks answer **401** where the pattern
above says 403 — provider's JSON API and chat's `/internal/messages` — and that is deliberate, not a defect to
"fix": `services/chat/app/api/internal.py` documents *"missing or wrong token → 401 (never 403: the caller is
written against 401)"*. What a guard has to prove is that it refuses; the number it refuses with is each desk's own
convention. The reading that matters is 403/401 versus **404**, because 404 is what an old router says.

## 11U. 2026-12-18 — the audit release goes out, and the four desks that had to come back

Fourteen commits (`76c7eb1`…`457d128`) carry the audit's remediations. They were built one service per commit and
reordered so that a push could be aimed at one desk, for exactly the reason §11T records: six desks deploying into
one single-core worker on one push is an outage, not a release. **The ordering was then defeated by my own push,
and the record of that is more useful than the record of the six desks that went out cleanly.**

**What happened, in order.** The tip went out at about 12:43Z — the first of its runs is recorded at
12:44Z. Six desks were meant to follow it serially, and they did
(account 3m27s, payments 6m16s, ops 7m20s, staff 7m41s, maps 6m8s, notify 8m31s, one run finishing before the next
started). But the tip at that moment also contained chat, provider, portal and web — the four desks whose SQL names
columns this release *adds*. `db/**` is outside every push filter on purpose, so the migrations were not on the
server and could not be; pushing the service trees anyway meant four builds against a database in the old shape.
The consequence is not a slow page, it is a wrong answer on a working surface: `ConversationRepo.get()` lists
`chat.conversation.kind` in its SELECT, so **every** conversation read — not only a community room — fails with
`42703` the moment that build is live. Portal's `BASE_SQL`/`APPLICANT_SQL` both list `a.confirmed_at`; provider's
thread reads `maintenance.request_message` and `maintenance.request_attachment`.

**The correction, and how it was proved.** Four revert commits, one service each:

| revert | desk | what it takes back |
| --- | --- | --- |
| `385e7ee` | chat | `kind` reads, the community-room internal API, the socket/health detail gating, `.env.sample` |
| `94af00e` | portal | `confirmed_at` reads, the per-job page, the reply route |
| `819017c` | provider | `request_message` / `request_attachment` reads and the media routes |
| `457d128` | web | the report-issue composer, the confirm step, the community page |

`git diff --stat f179ed3 HEAD -- services/chat services/portal services/provider services/web` prints **nothing**,
which is the only proof that matters here: those four trees on `main` are byte-for-byte the code that was running
before this release. Reverting the reverts later restores the release exactly, because each revert is single-service
and so each un-revert push triggers exactly one workflow.

**Measured from the open internet, 13:36Z–13:45Z.** A green run is not a deploy; §11T's rule was tested again on
this release, and the payload delta is what settled every row:

| desk | run | observable only the new code produces | verdict |
| --- | --- | --- | --- |
| pay | 12:50Z | `/api/health` → `{"status":"ok","service":"payments"}` — `gateway` and `live` gone (baseline had `gateway:"stub","live":false`) | **landed** |
| ops | 12:58Z | `/api/health` → `{"ok":true,"service":"ops","uptime_s":2264}` — `port` and `db` gone | **landed** |
| staff | 13:06Z | `/api/health` no longer carries the wiring block; `/api/ready` answers `{"status":"ready",…"checks":{database,identity,listings,providers}}` | **landed** |
| notify | 13:26Z | `/api/health` → `{"status":"ok","service":"notify","uptime_s":58}` — `mail`/`sms` gone | **landed at 13:43Z**, not at 13:34Z |
| account | 12:44Z | *none exists* — `HealthController.php` is not in the commit's diff | run-level only |
| maps | 13:18Z | *none exists* — one file changed, `src/core/Config.js`, and `/api/health` prints the same keys either way | run-level only |
| chat | 13:27Z (in flight) | still `db.pool`, `hub.online_users`, `identity.base_url` | **old code serving** |
| provider | 13:27Z (in flight) | still `deps.{identity,listings}` with breaker detail | **old code serving** |
| portal | 13:27Z (in flight) | `GET /internal/applications` → **404** (the route exists only in `16f606d`) | **old code serving** |
| web | 13:27Z (in flight) | `uptime_s` 24315 at 13:45Z → process start 07:02Z, hours before any push | **old code serving** |

Portal's 404-versus-403 is the marker to reuse: a route that only the new router knows answers **404**, and every
internal route that does exist answers 401/403 without a token. It is the cheapest "which build is this?" test on a
desk that has no uptime in its health payload.

**Two things that looked like outages and were not.** `acco-ops-588/api/health` answered `{"ok":false}` with a 503
at 13:33Z, and `acco-staff-588/api/ready` answered `not_ready / database: unreachable` with a 503 at 13:38Z. Both
were the next probe away from green: ops 200 `ok:true` four times in a row at 13:39Z, staff `status":"ready"` on its
second sample. Both desks had just rebooted into a new build, and `db.health(700)` gives the pool's first connection
700 ms — on a B1 in South Africa, waking up, that is sometimes not enough. One sample of a readiness probe after a
restart is not a finding. Re-measure before touching anything.

**And one thing that looked like a finished deploy and was not.** notify's run reported success at 13:34 with
`mail`/`sms` still in the payload and `uptime_s` at 23622 — i.e. still the 07:02Z process. Probing again at 13:41Z
gave `000` (the container was mid-swap) and at 13:43Z `uptime_s: 58` with the transports gone. The workflow's own
finish time runs ahead of the platform's restart by minutes. Wait for the payload, not the tick.

**The two in-flight deploys failed on their own, and that is the luckier outcome.** chat run #6 (`16f606d`) and
provider run #5 (`16f606d`) both came back **failed** after 28m36s and 26m40s. Their `check` jobs were green in 13s;
both died in `azure/webapps-deploy@v3` on the same annotation — a timeout against
`/api/publish?async=true&deployer=GITHUB_ONE_DEPLOY`, `Failed to deploy web package to App Service.` That is
§11A's stampede signature, and it is why those two desks never served code that read a missing column: the artefact
was refused, and the live process proves it — chat's health counters (`identity_cache_hits: 10`, `misses: 2`) were
identical at 13:34Z and 14:01Z, so the same process that booted at 07:02Z is still answering.

**`concurrency` serialises a desk against itself, never against the other nine.** Each workflow's group is
`<service>-${{ github.ref }}`, so one push that touches four services starts four jobs that build and publish at the
same instant on the same single-core worker. That is the mechanism behind §11A, and this release is the second time
it has cost a stampede: the fix is not a longer timeout, it is one service per push, which is what the commit
reordering was for and what the four revert commits restore. A red deploy is also not automatically an undeployed
deploy — `async=true` means the platform may still apply the package after the action gives up, so a failed run gets
the same payload re-check as a green one.

**Migrations.** `tools/deploy/apply-2026-12-18.sh` is on `main` (`16f606d`) and is the whole remaining database step:
three files, in order, each in one transaction, then a re-check of nine schemas against `db/schema.sql`. Read the
three files before running it — none of them contains `DROP`, `DELETE`, `TRUNCATE` or `ALTER COLUMN`; the only
destructive-looking clauses are `ON DELETE CASCADE` on the two new child tables, whose parents are new too. The
script reads the admin login by sourcing `Desktop/accofinder-azure/secrets.txt` inside itself, so no value appears
in the terminal, in chat, or in shell history; it prints the login name and the host it is writing to, and nothing
else about the credential. This PC can reach the server — a bare TCP connect to
`acco-postgres.postgres.database.azure.com:5432` succeeds — but the agent is not permitted to open the secrets file,
so this command is an owner command.

**The order from here.**

1. `bash tools/deploy/apply-2026-12-18.sh`, and read its last lines. Correcting what was written here on the day:
   the script used to end on `db-apply.js --check` and claim `check exit=0` proved the live database and
   `db/schema.sql` agree "statement for statement". It does not prove that. `--check` reads
   `information_schema.tables` and compares **table names** (`tools/db-apply.js`, the inventory block), so a missing
   column or a missing index passes it — and two of this release's three files are a column plus an index and a
   column. The script now runs `tools/deploy/verify-2026-12-18.mjs --azure --post` afterwards, which reads
   `pg_index`/`pg_constraint`/`pg_class` and asserts all 32 objects by shape, not by name. Measured on the three
   files rather than remembered: **12 CREATE** (one index + one column set per desk, eight objects for the thread),
   **2 ALTER … ADD COLUMN**, **8 GRANT**, and **0** of anything else.
2. `git revert --no-edit 385e7ee && git push` — chat only, because `385e7ee` touches `services/chat/**` and no
   other path. Wait for `/api/health` to lose `db.pool`, `hub` and
   `identity` and for the uptime to reset.
3. Then `819017c` (provider), `94af00e` (portal), `457d128` (web), one push each, same payload check between.
4. ~~Then the settings pass: `CF_SIGNUP_IP_MAX`/`CF_SIGNUP_WINDOW_MINUTES`/
   `CF_SIGNUP_BLOCK_MINUTES` on account, `CF_CHECKOUT_BUDGET_PER_MIN` on pay, `CF_SEND_LIMIT`/`CF_SEND_WINDOW_SECONDS`
   on chat — one desk per ARM write pass, per §11S's thrash measurement, reported as name + length + sha256 only.~~
   **Withdrawn on 2026-12-19.** None of those keys is set in `AccoFinder`, and none needs to be: each is read by the
   code that documents it, and the code default already equals the audited limit. See §11W item 4 before adding any
   of them — the step to run instead is the ARM audit that confirms no setting was *lost* during the deploys.

Until step 1 runs, the released behaviour of chat, portal, provider and web is the 2026-12-17 behaviour, and the
report-an-issue flow, the confirm step and the community room exist only in git. That is the honest state of the
release: **six desks forward, four desks back, no data touched, and the difference between the two is one command.**

## 11V · The 2026-12-18 migration rehearsed end to end, and the commands that run it

The four held desks wait on one command, so the command was rehearsed on a scratch database rather than
discovered on production. `accofinder_probe` was created on the local cluster in the **pre-release shape** —
`applications.application`, `chat.conversation`, `chat.participant`, `maintenance.service_request`,
`account.users`, three conversations two of them sharing a `listing_id`, one accepted application — then the
three files were applied, verified, rolled back, and applied twice in a row. The probe database was dropped
afterwards. Every row below is an observed result of that run, not a prediction.

| what was asked | what happened |
| --- | --- |
| do the three files apply from the old shape? | 5, then 7, then 17 statements, all `ok`, exit 0 |
| does `--post` pass when the shape is right? | `--post result: PASS`, exit 0 |
| does `--post` fail when it is wrong? | `32 MISSING`, exit 1 — it is a gate, not a formality |
| existing data? | `chat.conversation` 3 rows before, 3 rows after, all labelled `kind=direct`; `application` 1 row, `confirmed_at` NULL |
| is the run repeatable? | a second full pass left `dup_col=1`, `dup_idx=1`, `dup_tbl=1`, row counts unchanged |
| can the app role actually write? | as `acco_service`: INSERT into both new tables succeeded (so the identity sequences are usable), UPDATE was refused — the grants are exactly SELECT/INSERT/DELETE |
| does one community room per accommodation hold? | a second `kind='community'` row for `listing_id=10` failed with `duplicate key ... conversation_community_listing_idx`, and `ON CONFLICT (listing_id) WHERE kind='community' DO NOTHING` was accepted, which is the upsert web issues |
| does the index over-reach? | no: a second `kind='direct'` pair on the same listing inserted normally, because the index is partial |
| does the rollback run? | `db/migrations/2026-12-18-ROLLBACK.sql`, 11 statements, exit 0; `--post` returned to MISSING; the pre-existing rows survived it |

**What the rollback deliberately does not undo:** `GRANT ... ON SCHEMA maintenance TO acco_service` stays. That is
why a rolled-back probe reports 31 missing rather than 32 — the schema-level `USAGE` privilege was already there.
A rollback of privileges is a roles conversation, not a migration side effect, and `db/roles.sql` owns it.

**The commands, in order, from Git Bash on this PC.** Steps 1 and 3 are read-only and may be run at any time.

```bash
cd /c/Users/hp/Desktop/ACCOFINDER

# 1 · preflight. SELECT-only. Names the server it looked at; prints no credential value.
set -a; . ~/Desktop/accofinder-azure/secrets.txt; set +a
node tools/deploy/verify-2026-12-18.mjs --azure --pre

# 2 · the apply. Three transactions, then both structural checks.
bash tools/deploy/apply-2026-12-18.sh

# 3 · the same preflight read again, this time for the objects the release must have produced.
node tools/deploy/verify-2026-12-18.mjs --azure --post    # expect: --post result: PASS
```

Two things to read before trusting step 1. If its `target` line is not
`...@acco-postgres.postgres.database.azure.com:5432/accofinder`, stop: `db-apply.js` refuses a
`current_database()` that is not `CF_DB_NAME`, but the preflight is a separate program and the banner is the
half of the guard that runs before any write exists. And if `--pre` prints a `MISSING` dependency, do not run
step 2 to find out — a `role acco_owner` line missing means the last `GRANT` block of the issue-thread file
fails, which is the failure that leaves two tables nobody can read.

`lock_timeout` and `statement_timeout` were `0` on the local server, which is also Azure's default. `ALTER TABLE
... ADD COLUMN` takes ACCESS EXCLUSIVE on `applications.application` and `chat.conversation`; it is a metadata
change (Postgres 11+ does not rewrite a table for a nullable column, nor for `NOT NULL` with a non-volatile
default), so it is fast — but it queues behind any long writer, and every read queues behind it. `--pre` looks
for exactly that and names the pids. If it finds one, wait rather than run.

**Backup proof, which step 2 does not do for itself.** The migrations are additive, so the recovery point is what
makes them safe, and Azure's point-in-time restore is the artifact to confirm rather than assume:

```bash
az account show --query name                                  # am I logged in at all
az postgres flexible-server show -n acco-postgres -g AccoFinder --query backup -o json
az postgres flexible-server backup list -n acco-postgres -g AccoFinder -o table
```

A `backupRetentionDays` of 0 or an empty backup list means there is no restore point, and a restore is the only
way back from `DROP`. If that is the answer, stop and say so rather than running step 2 — the option then is
`az postgres flexible-server restore` to a throwaway server first (that is a **new billable server**, so it needs
its own approval and a named region decision, per §11C's North-Is-West-Cape constraint).

**Why an owner runs this and not the agent.** The agent may inspect, test and prepare, and the brief is explicit
that the production migration waits for authorisation; separately, reading
`Desktop/accofinder-azure/secrets.txt` is outside what the agent is permitted to open, which is the same reason
`tools/deploy/rotate-db-password.mjs` is an owner tool. Pasting the output back is enough to continue — nothing in
the three commands prints a value, so their output is safe to paste in full.
## 11W · 2026-12-19 — the published secret defaults came out of all ten desks, and the push shape had to change to do it

Twelve commits remove the published development default — the literal that `services/*/Config` used to
fall back to, and which `tools/deploy/scan-staged-secrets.mjs` still finds in every local `.env` — from
every `Config` in the repository, one service per
commit, and six desks landed before this section was written. Nothing here is theory: each item cost a
measurement to learn.

**1. A push is scoped by *range*, not by the commit you meant to name.**
`git push origin <sha>:main` moves `main` to that sha, and Actions evaluates `on.push.paths` against
*every* commit in `before..after`. The staff push (`a9cf911`) was meant to deploy staff; its range also
contained the payments commit `cb7f17c`, so two zip deploys landed in one B1 worker at 01:54:05Z — the
exact shape §11J documents as an outage. The change was caught only because the payments desk's
`Config.js` digest already read the new blob, which forced the question. Before any push in a serial
release:

```bash
git log --oneline <remote-sha>..<local-sha>          # which commits actually move
git diff --name-only <remote-sha>..<local-sha>       # which service directories they name
```

If that second command names two services, the history has to be re-ordered rather than pushed. On
2026-12-19 that meant cherry-picking the chat test fix onto the remote tip (`95fc8d9`), then web
(`b9680e9`), then account (`4d1cece`), pushing each sha explicitly and verifying between them. A
docs-only commit triggers nothing at all: every workflow's `push.paths` is `services/<name>/**`, and no
workflow lists `docs/**`.

**2. Removing a committed fallback breaks any test that borrowed it.**
`services/chat/tests/test_chat_unit.py` asserted that `X-Internal-Token` was sent, and built its client
from `Config.load()`. With the fallback gone, that config has no credential unless the machine has a
`services/chat/.env` — and CI never does, because the file is ignored. So the suite was green on the
laptop and red upstream (run 50450317888, `Tests` step, deploy skipped). The fix belongs in the test:
`identity_config()` declares `IDENTITY_SECRET = "internal-token-fixture"` instead of inheriting the
developer's environment. Proof required both directions, and both are cheap:

```bash
cd services/chat && python -m pytest -q                     # with .env
mv .env .env.hold && python -m pytest -q; mv .env.hold .env # CI's condition
```

**3. For this class of change, `/api/health` returning 200 proves nothing.**
Production sets `CF_INTERNAL_SECRET` as an App Setting, so a desk behaves identically with and without
the code default. The observable that answers is the deployed file: `sha256sum` of the file under
`/home/site/wwwroot` through Kudu, compared with `git show <commit>:<path> | sha256sum`. The tool is
`.scratch/desk-file-proof-2026-12-19.cjs` (`<app> "<repoPath>-><wwwrootPath>"`); Kudu's `dir` must be
empty (`home` asks the platform for `/home/home`) and the first call often needs a wake request.
`uptime_s` from `/api/ready` is the secondary signal — it has to reset, because the deploy restarts.

**4. An empty ARM query is not a finding without a positive control.**
The settings audit first ran against `acco-rg-588`, a resource group that does not exist; the estate is
in **`AccoFinder`**. Azure CLI returned nothing for a bad group exactly as it returns nothing for
"genuinely absent", and the wrong answer was one line away from being written down. Re-run with the
right group, then prove the query can produce output before trusting its silence:

```bash
az webapp list --query "[].{name:name,rg:resourceGroup}" -o tsv
az webapp config appsettings list --name acco-chat-588 --resource-group AccoFinder --query "[].name" -o tsv
```

That control listed 25 names including `CF_INTERNAL_SECRET`, and none of `CF_SIGNUP_*`,
`CF_CHECKOUT_*` or `CF_SEND_*`. **PHASE 6 decision: leave them unset.** `CF_SIGNUP_IP_MAX` is read at
`services/account/src/Services/AuthService.php:840` (default 12), `CF_CHECKOUT_BUDGET_PER_MIN` at
`services/payments/src/core/Router.js:42` (default 10), `CF_SEND_LIMIT`/`CF_SEND_WINDOW_SECONDS` at
`services/chat/app/core/config.py:206,211` (12 per 10 s). Every documented limit is the code default,
so writing the same numbers into App Settings would only move the authority out of the source and into a
panel nobody reviews. This supersedes the "settings pass" step in §11U: there is no setting missing, and
`CF_SEND_LIMIT` has been supported since the flood guard landed.

**5. Rotation is a separate approval, and the scan says why.**
`node tools/deploy/scan-staged-secrets.mjs --ref HEAD --history` finds the published value in 141
commits. Deleting it from the tree does not delete it from `.git`, so the credential that ten desks
trust is readable by anyone who can clone the repository. Production currently sets a 32-character value
that is not the published one, which is why removal was safe to deploy — but the dev `.env` files across
the estate still contain the published literal, and rotating `CF_INTERNAL_SECRET` everywhere is the
action that actually closes the finding.

## 11X · 2026-12-20 — every per-address limit was charging Azure, and what it took to make one caller one bucket

F11 of the 2026-12-19 release report is the kind of defect that passes every test and does nothing in
production: `CF_SIGNUP_IP_MAX` (12, `AuthService.php:840`), the login and OTP counters, and web's three
`RequestBudget` ceilings (maps 30/60 s, report 5/60 s, qa 10/60 s) were all implemented, all running,
and all keyed on an address that is not the caller's. This section is what was built to fix it, the
numbers it was measured against, and the sequence that landed it — including the part where the first fix
was deployed, worked as specified, and still charged the wrong address, because the assumption that made
it look complete was a local one. Two readings are recorded here deliberately: what the reasoning said
before production was probed, and what the probe said afterwards.

**1. The reading that shipped was right for a normal proxy and wrong for this one.**
`X-Forwarded-For` is a chain the caller can start, and each proxy is supposed to append its own peer.
Right-most extraction therefore assumes the last hop was written by a machine we control. On App Service
that machine is the ARR front end, so the right-most entry is *Azure's own address*, which rotates per
request across the scale unit's front ends. A burst of twelve from one laptop became twelve buckets. The
local gateway hides this completely: `:80` replaces the header with the socket peer, so the right-most
answer is stable and correct on a laptop. This is the first finding in this document where a passing
local suite was evidence for the wrong conclusion.

**2. The fix as designed: a trusted-proxy walk, not a longer header list.**
`services/account/src/Core/ClientAddress.php` and `services/web/src/core/ClientAddress.js` (a line-for-line
port, deliberately copying PHP's classifications rather than the RFC's, because matching the platform it
runs on matters more than matching a document) walk the chain **right to left**, skipping entries that are
themselves trusted, and stop at the first address that is not. Two settings select the behaviour, and both
desks read both:

- `CF_IP_STRATEGY` — `walk` (the default, and the fix), `last` (the shipped 2026-12-19 reading, kept so a
  deployment can be reproduced and compared rather than argued about), `first` (left-most: the canary. It
  is the only reading a caller controls, so it is never a default).
- `CF_TRUSTED_PROXIES` — IPs and CIDRs, comma- or space-separated. A loopback, private or **link-local**
  peer is believed without being listed, so the local gateway needs no setting; an **unlisted public** peer's
  header is not read at all, which is what refuses the spoofed case.

That last rule is why an empty `CF_TRUSTED_PROXIES` in production is not neutral: with no trust list and a
*public* peer, the header is ignored and the answer is the rotating peer address — F11 again, by a
different route. Nothing else keys a limit on an address: `payments` budgets on the member id, and chat's
twelve-per-ten-seconds is per member by design (`app/core/config.py:201`).

That is the reasoning as it stood, and it was sound as far as it went. It went as far as the *hop*. This
platform's defect is not about which hop.

**3. What production actually sends, measured against the live account desk (2026-12-20).**
The walk was deployed to `acco-account-588` and proven landed — `/api/internal/ip-shape` answered 404
before the push and 403 `bad_internal_token` after, which is an observable only the new code produces — and
then twelve requests from one laptop still made twelve buckets. So the door was opened from the outside:
each candidate header was sent carrying a known forgery, and the *classes and digests* were read back,
which is all the endpoint returns. Eight fresh connections, one machine:

```
REMOTE_ADDR        169.254.x.x          link-local — believed *by class*, so the trust list is never consulted
X-Forwarded-For    20.87.80.141:49163   the ARR front end's socket **with its ephemeral port**; the port moves per connection
client-ip          20.87.80.141:49162   the same value, overwritten by the platform rather than appended to
X-Client-IP        203.0.113.9          the caller — steady across all eight, and appended to (a forgery stays left of it)
Forwarded          absent               never reaches the desk
X-Real-IP          absent               never reaches the desk
```

Two things follow, and the second is why the walk alone could not close this.

*A port-bearing value is not an address.* `classOf('20.87.80.141:49162')` is `invalid`, not `public`, so no
CIDR — Microsoft's own service tag included — can ever match the hop the trust list was written to believe.
`CF_TRUSTED_PROXIES` is inert on this estate: the peer is link-local and therefore already believed, and
the right-most hop is unparseable. That is how F11 survived the walk shipping. It is also why the region's
prefixes were taken **out** of `tools/deploy/make-settings-plan.mjs` rather than left in it: a key that
proposes a write which changes nothing reads, to the next operator, as though the finding were handled.

*The caller does arrive — in a different header.* `X-Client-IP` carries the steady public address, appended
right, proven by sending `x-client-ip: 203.0.113.77` and reading back two hops with the forgery leftmost.
So the missing lever was never only *which hop*, it was *which header*.

**4. The remedy is a candidate list: `CF_IP_HEADERS`.**
`ClientAddress::select()`/`::trace()` and their Node mirrors try each header named in `CF_IP_HEADERS` in
order and take the first answer that is a real address. The default is `x-forwarded-for, x-client-ip`
(`ClientAddress::DEFAULT_HEADERS`, both runtimes), which is correct for this platform — so **the code
default is the policy and no App Setting has to be written to close F11**. `make-settings-plan.mjs --check`
passes with both keys absent from the web and account maps, because a defaulted key whose only honest value
is its default is not a finding (the audit flags a read with *no* default, or one whose default is a dev
host). `trace()` returns `{address, source}` and the diagnostic reports `source` as `chosen_from`, with
`header_candidates` listing the order in force, because "which header won" is the fact a deployment has to
audit: a walk that silently falls back to the socket is otherwise indistinguishable from one that read a
header.

The rule that came out of the forgery test, and the one that makes this design safe rather than merely
different: **a header whose answer is not an address is rejected whole, and the reader never steps further
left inside it.** Left of the unusable hop is exactly what the caller wrote. `X-Forwarded-For` arrives here
as `8.8.8.8, 20.87.80.141:49163`; had the port-bearing hop made the walk continue instead of discarding the
header, the answer would have been `8.8.8.8` and any script could buy a fresh window per request — every
per-address limit on the estate switched off by the fix meant to close them. The case is pinned in both
runtimes (`services/web/test/client-address-azure.test.js`, and *F11 · which header, not only which hop* in
`services/account/tests/cases.php`), each asserting both forgeries and the same answer. `x-client-ip` is
still read only behind a peer we believe, so the gate that refuses a stranger's header sits upstream of the
order and is unchanged.

The service-tag list, kept for the case it does not apply to yet: the estate is in South Africa North on
`acco-basic`, and the seven v4 and four v6 `AppService.SouthAfricaNorth` prefixes were measured twice on
2026-12-20 with exact agreement — the ARM call below, and the published file
(`ServiceTags_Public_20261214.json`, changeNumber 431). Write them into `CF_TRUSTED_PROXIES` the day a
front end presents a clean address (a Dedicated IP, or a move behind a gateway that strips the port); a
list for the wrong region behaves exactly like an empty one, quietly. Narrowing it to the app's own inbound
VIPs needs a Dedicated IP, which Basic does not offer, so a regional tag would be the honest value at this
price tier — a neighbour tenant's request would arrive from a trusted peer, gaining only the right to name
the hop immediately left of its own request, never ours.

```bash
# needs Microsoft.Network/locations/serviceTags/read; answers Forbidden for an identity that lacks it
az rest --method get --uri "https://management.azure.com/providers/Microsoft.Network/locations/southafricanorth/serviceTags?api-version=2021-05-01&%24expand=values"
# no credential at all: https://www.microsoft.com/en-us/download/details.aspx?id=56519 → the JSON link on that page
```

**5. `tools/ip-chain-check.js` is the proof, and it answers two separate questions.**
`GET /api/internal/ip-shape` (token-guarded, on account) reports what the address reader decided on that
very request. The script samples it N times from one machine, then writes its own `X-Forwarded-For` N more
times:

```bash
node tools/ip-chain-check.js --base https://acco-account-588.azurewebsites.net \
  --samples 12 --spoof 4 --token-file ~/Desktop/accofinder-azure/secrets.txt --check
```

One distinct `chosen_fingerprint` over N samples is the pass condition — that digest is the same
truncation `AuthThrottleRepository` builds its `login|address|…` key from, so the probe and the throttle
agree by construction. N distinct digests is F11. The spoof probe is a separate verdict because the two
failures have different causes, and because nothing was assumed about which of them Azure does: Microsoft's
own pages describe both appending and replacing depending on tier, and the searches came back inconclusive,
so the deployment was asked. **It answers "appends"** — measured above, in `x-forwarded-for` and in
`x-client-ip` alike, which is exactly why the rejection rule in point 4 is a per-header discard rather than
a hop step. `chosen_from` is now part of the payload, and the tool reads it: a run where the digest is
steady but `chosen_from` says `peer` is a desk charging the machine, which is a different finding from a
rotating one and needs a different fix.

Every payload carries classes and 12-hex digests, never an address, in either direction. A local run reports
the spoof case as a *note* rather than a failure, because on a laptop the peer is loopback and the answer is
correct behaviour; that distinction is the reason the tool can be run from anywhere without producing a
false defect report.

**6. Local measurement, on the running code.**
No production write, and no restart of the owner's servers: `php -S` recompiles per request, so the new
door was live the moment the file was saved.

```
node tools/ip-chain-check.js --base http://127.0.0.1:8000 --samples 3 --spoof 4 --pause 60 \
  --token-file services/account/.env
  strategy in force walk · trust list 0 entries · peer loopback, believed
  1 distinct caller over 3 requests → the pass condition
  four forgeries: charged to the baseline digest instead · header carried 1 entry
  note — a caller's own header is believed here because the peer is loopback
  PASSED — one caller, one bucket.                                    exit=0
```

Suites, run at this commit: `services/web` **439 pass / 0 fail** (13 in `test/client-address.test.js`, 7 of
them Azure-shaped in `test/client-address-azure.test.js`), `services/account` PHP **44 passed / 0 failed**
(2 195 queries), `services/payments` **199 / 0**, `services/notify` **42 / 0**, `services/chat` **47
passed**. The two address suites assert the *same* table from both runtimes; the Node file is where the
parity is kept honest, including the case that shows the whole defect in one number — twelve rotating
requests leave **one** window in memory under `walk` and **two** under `last`, and `refused` changes from 7
to 2 with it. The Azure file holds the same number for the shipped reading with the real headers: one
caller, twelve connections, `keys == [caller]`, **one** window, seven refused.

**7. Four log lines and one stored field stopped carrying an address.**
`notify/src/core/InternalAuth.js`, `payments/src/core/InternalAuth.js`,
`payments/src/controllers/WebhookController.js` and `chat/app/api/ws.py` each printed the peer. They are
gone rather than digested, for the same reason twice over: `trust proxy = 1` on those desks resolves
`req.ip` to the rotating ARR hop, so the value would spread one misconfigured peer across a hundred
lines — personal data with negative diagnostic value. `PaystackAdapter.sanitise` also drops the
`ip_address` Paystack returns; no code in the repository reads it, the receipt column is kept for the
life of the ledger, and Paystack hold their own copy for the dispute that would be the only reason to ask.
Existing rows are untouched; only new receipts stop carrying it. `test/receipt-privacy.test.js` fails when
the whitelist is reverted to include it, which was checked by putting the key back and re-running.

**8. What was landed, in what order, and the three traps on the way.**
A push deploys every service in the `before..after` range (§11W), so one desk per push, with
`git diff --name-only origin/main..HEAD` read before each one.

```bash
node tools/deploy/make-settings-plan.mjs --check   # "agree in both directions" — with no F11 key mapped
# account first (it owns the door the probe calls), then web, then the header-order change on both
node tools/ip-chain-check.js --base https://acco-account-588.azurewebsites.net --samples 12 --token-file \
  ~/Desktop/accofinder-azure/secrets.txt --check
```

- `78c99ad` put the walk on `acco-account-588`; proven by `/api/internal/ip-shape` moving 404 → 403
  `bad_internal_token`. `c427c57` did the same for `acco-web-588`, proven by a Kudu `sha256sum` of
  `src/core/ClientAddress.js` (`f5f0223e…`) matching `git show c427c57:…` byte for byte.
- The header-order change is the second commit on each desk, and it needs no panel value. Re-run the probe
  after it lands and require all three: `chosen_class: public`, `chosen_from: "x-client-ip"`, and one digest
  across twelve fresh connections. Anything else is a new finding, not a passing deploy.
- **That set landed 2026-12-20, one desk per push, each push made by SHA so the range held exactly one
  service tree:** `baa6a8d` account → `e96cab1` web → `81471e1` notify → `b9ef55a` payments → `588c6b5` chat
  → `020bf0b` tools + docs (no service path, so no deploy). Every run completed success. The proof differs by
  desk type and the difference is load-bearing: account is a *container* app, so its Kudu door opens a
  sidecar whose `/home/site/wwwroot` is not the served tree — the instrument there is
  `az webapp config show --query linuxFxVersion`, which reads
  `accoacr588.azurecr.io/acco-account-588:baa6a8d4f1906f841c409b4fe8335ee0ad826c83`, equal to
  `git rev-parse baa6a8d`, and the job then had to see `/healthz` return 200 *after* a stop/start. On the
  Node and Python desks the served digest equals the committed blob: web `src/core/ClientAddress.js`
  `0ce1f895a8fe…`, notify `src/core/InternalAuth.js` `b7a9543e7f85…`, payments' three files
  (`dc07db54addb…`, `c4f1d150f2be…`, `39d31ce2cfc0…`), chat `app/api/ws.py` `db6241b7506c…`. All ten
  `/api/health` endpoints answered 200 when the sequence finished.
- The mirror image of trap two, met on payments: its first digest read returned three *clean* digests that
  did not match the commit, because the zip is written late in the deploy job and the read landed six
  minutes early. A working instrument, describing a moment that had already passed. Re-read after the run
  reports finished, and record both readings rather than only the one that agrees.

Trap one, and it is the one that cost the round trip: **a correct mechanism can be wired to the wrong
input.** The walk shipped, behaved exactly as specified, and fixed nothing, because the assumption "Azure
puts the caller in `X-Forwarded-For`" was never tested against Azure. Every per-address claim therefore
gets a live probe before it gets a CLOSED.

Trap two: a green Actions run proves the push happened, not that the desk is serving it. Pre-pick one
observable only the new code produces, and remember a **red** reading from a broken instrument proves
nothing either — the first Kudu digest check reported `NO DIGEST` for three files because the harness's
scratch body had been deleted mid-run. `tools/deploy/kudu-read.cjs` is the replacement: one read-only
command per invocation, the body written to the OS temp directory, a `--probe` positive control, and exit 3
with "a silent door is not an absent file" when the command returns nothing.

Trap three: writing App Settings restarts the worker, and §11W's neighbour on a shared B1 core is the
reason to write **one desk per pass** — three settings writes in one pass hung eight desks for four minutes
on 2026-12-19. Re-measure `/api/ready` between writes; do not assume silence means healthy. This round
writes none, which is the cheapest version of that trap to avoid.

F11's status is decided by the probe, not by this section. Until a production run reports one public digest
read from `x-client-ip`, the row in the release report stays *fixed in code, partially verified in
production*, and should be reported that way.

### The behavioural half, measured on production the same day (2026-12-20, 10:22Z)

That paragraph was written before the run below, and the run answers the part of it that needs no
credential. Twenty-seven `POST https://account.accofinder.com/api/login` calls, each with a **nonexistent**
email and three **rotating** forgeries — `X-Forwarded-For: 203.0.113.<n>`, `X-Client-IP: 198.51.100.<n>`,
`Client-IP: 192.0.2.<n>` — returned `401 invalid_credentials` twenty-six times and then
**`429 too_many_login_attempts` on attempt 27**, against a live ceiling of 30 attempts per address per
15-minute window (`CF_LOGIN_IP_MAX_ATTEMPTS` is unset on the desk — 52 settings measured, no `CF_LOGIN_*`
key — so the code default *is* the policy). A clean request from the same machine, for a **different**
account with the **correct** password, was then refused inside the same window with `retry_after: 895`.

One bucket filled. Twenty-seven different values in all three forwarding headers could not produce one
bucket per request, which is exactly what the 2026-12-19 walk recorded (twelve attempts, twelve buckets of
one). **F11 is closed as a rate-limiting defect on this evidence**: the ceiling now constrains a caller
rather than the platform. `.scratch/qa/20-recheck-throttle.log`, script
`.scratch/qa/20-recheck-throttle.sh`.

What it does not settle, and still needs `tools/ip-chain-check.js` run with the internal token: *which*
address is in that bucket. A steady-but-wrong bucket — the front end's own address, shared by every visitor
— throttles a single burst just as convincingly, so behaviour alone cannot tell the two apart. `--spoof 4`
is the discriminator: it has to show that a forged left-most hop neither moves `chosen_from` off
`x-client-ip` nor splits the digest. Both halves stay recorded separately rather than merged, because a
reader who only sees "closed" would otherwise assume the behavioural run proved more than it did.


## 11Y · 2026-12-20 — "we pushed it and the live site did not change": four causes, two defects, both fixed

The report came from the owner rather than from a test, and it was about the running site: changes pushed to
GitHub do not appear on `www.accofinder.com` at all. Walking the whole path — push → workflow filter → deploy →
served bytes → the browser's own caches — turned up four separate things. Two of them are the system behaving
as designed and are worth writing down because they will surprise the next reader. Two were real defects, and
both are now deployed and measured in a real browser.

### Cause one, the surprising one: a push to `shared/` deploys nothing

Every service workflow is filtered to its own tree — `.github/workflows/web.yml` carries
`on.push.paths: ['services/web/**']`, and the other eight name their own `services/<svc>/**`. That narrowing
was deliberate: on 2026-10-24 six workflows deployed into one single-core B1 at the same time and every
OneDeploy timed out on `/api/publish` near the 26-minute mark.

The cost is the one being paid here. `shared/ui` is the design system every desk renders, and it is bundled at
build time (`_service-node.yml:84-88` runs `cp -R shared/ui/. services/${{ inputs.service }}/shared/ui`). So a
commit touching only `shared/**`, `db/**`, `tools/**`, `docs/**` or `.github/**` starts **no** deploy at all,
and it looks exactly like a deploy that failed silently. `27405e7` reached production only because it changed
a file under `services/web/**` in the same commit as `shared/ui/sw.js`. A design-system change reaches a desk
either that way or by one `workflow_dispatch` run per desk, one desk at a time.

### Cause two: most of December's work has no visible surface

The six credential commits (`cacb42c`, `e6a1fb9`, `2443984`, `c6944ae`, `9434ed4`, `209dd6c`) each removed a
published default from a server-side config object, and the F11 work changed which header a rate-limit bucket
is keyed on. None of that renders. A desk can be running brand-new code while the page looks identical, which
is why §11Y's proofs are digests rather than screenshots.

### Cause three, the first defect: an hour of freshness in front of a URL that never changed

`services/web/src/WebApp.js:110` serves `/assets` with `max-age=3600` in production, and until `556de80` the
views asked for the bare `/assets/web.css`. A fixed stylesheet could therefore be live on the worker and
invisible to a member's phone for up to an hour, and a redeploy would not shorten it. `556de80` made the URL
carry the file's bytes: `Template.asset()` answers an `/assets/` path with `?v=<first 12 hex of its sha256>`,
computed once per file per process. Live proof from that push: `https://www.accofinder.com/` went from
`/assets/web.css` (15:59Z, before the push) to `/assets/web.css?v=58c34591a584` (after), and `58c34591a584`
equals `git show 556de80:services/web/public/web.css | sha256sum | cut -c1-12`. `/static` is left alone on
purpose — it is served with `max-age=0` already, and it is not this service's file to make claims about.

### Cause four, the second defect: the service worker answered the new URL with the old file

This is the one that made `556de80` look like it had not landed. `shared/ui/sw.js` was cache-first with
`cache.match(request, { ignoreSearch: true })`. The digest query the fingerprinting fix exists to produce *was
the thing the worker threw away*: a cache keyed on paths, asked to ignore queries, returns the copy it already
holds, so every revision after the first warm-up was served from an entry written on 8 December. The tag
appeared in the HTML, the desk had the new bytes, and the browser still painted the old stylesheet.

`27405e7` changes the strategy for `/static/` and `/assets/` only: fetch first, and consult the cache solely
when the network fails (`cache.match(request)` exact, then `latestForPath()` for a file whose digest has moved
on — the offline promise is kept, not weakened). A successful fetch is stored under its own URL and every other
entry with the same pathname is deleted by `keepOnlyLatest()`, so the cache holds one copy per file rather than
a pile of digests. The cache name moved `accofinder-shell-v2` → `accofinder-shell-v3`, because only a new name
clears the stale copies already sitting on phones. The install, activate and navigation branches are unchanged.

`services/web/test/service-worker.test.js` (9 cases) runs the worker in a `vm` context against a fake
`CacheStorage` that implements `ignoreSearch` the way the spec does. The first draft of the headline case
seeded the cache by writing to a cache *named* `accofinder-shell-v3`, and passed against the old worker — a
test that names the thing under test proves nothing. Every case now warms the cache with a real online request
and flips the stub offline. That rewrite is what makes the negative control honest:

```
node --test test/service-worker.test.js   # against the worker at 27405e7 (deployed code)
  tests 9  pass 9  fail 0
node --test test/service-worker.test.js   # against the worker at 27405e7^ (the old worker)
  tests 9  pass 4  fail 5
  ✖ a versioned asset is answered by the desk, not by the copy the worker cached under the bare path
  ✖ the worker never asks the cache to ignore a query string, which is how a digest was undone
  ✖ the cache is renamed, because only a new name clears the stale copies already on phones
  ✖ one copy of a file is kept, so a week of deploys does not fill the phone
  ✖ the shipped source carries the new strategy, with no ignoreSearch left in the code
```

The four that pass on both are the behaviours the rewrite deliberately keeps: an unreachable file still comes
out of the cache, a new digest is served offline by path, a navigation falls back to the offline page rather
than a remembered listing, and `/api/*` plus other origins are never intercepted. The old worker was placed at
the path the test prefers (`services/web/shared/ui/sw.js`, the build-time location) and removed again; the run
is in `.scratch/qa/20-sw-negative-control.log`.

### Proof in a browser, not only in a test

Chrome, on the live `https://www.accofinder.com/` tab, rather than a substring of rendered HTML:

- served worker: `GET /sw.js` → 200, 6,359 bytes, sha256 `fa87a6e9f52cff2f…458b`, equal to
  `git show 27405e7:shared/ui/sw.js`, containing `accofinder-shell-v3`.
- before a reload the tab was still controlled by the old worker (`caches = ["accofinder-shell-v2"]`), which is
  itself worth knowing: a landing is not a takeover until the client navigates.
- after one navigation, `caches = ["accofinder-shell-v3"]` and `accofinder-shell-v2` is gone — deleted by the
  new worker's own `activate()` handler, so its presence is what proves which code is running.
- the decisive probe: `cache.put('/assets/js/cf.js', 'STALE-MARKER-8-DEC-COPY')`, then
  `fetch('/assets/js/cf.js?v=qamxw3ysrk')` → 200, `answeredFromStaleCache: false`, body starts
  `/* AccoFinder web — shared browser helpers …`, 9,862 characters, and the cache's entries for that pathname
  are exactly `["/assets/js/cf.js?v=qamxw3ysrk"]`. Under the old worker the marker comes back and no new entry
  is ever created, so both observables are impossible unless the fix is live. `.scratch/qa/20-deploy-serial.log`.

### The HSTS pin, and the reading that was nearly a phantom

The same push added `strict-transport-security: max-age=86400` in production
(`services/web/src/middleware/SecurityHeaders.js`, 5 cases in `security-headers.test.js`). A probe at ~17:05Z
found no header while the deployed file already matched the git blob — `0c76e509c122d605d459f2bd094dcb65fb18bb39c9a329b0f2a03a97fd007e3e`
read over Kudu from `/home/site/wwwroot/src/middleware/SecurityHeaders.js`. The explanation was process
recycling, not a bad deploy: by 17:14:34Z `https://www.accofinder.com/` answers 200 and `/compare` answers 302,
both carrying `Strict-Transport-Security: max-age=86400`. It is recorded because the inverse mistake is the
expensive one — §11X's trap two was "a green run proves the push happened, not that the desk is serving it",
and here a correct reading lagged a correct deploy by nine minutes.

`max-age=86400` is one day, not a year, and there is deliberately no `includeSubDomains` or `preload`: §11K's
http-scheme defect is six days old and some of these hostnames are still reached over plain http. One day pins
a browser that has already been broken by it, and expires on its own.

### The six desks that took a published password out today, digested

One desk per push, `/api/health` re-measured between them. `sha256sum` read over Kudu from the running
container, against `git show <commit>:<file>`:

| desk | commit | file read | digest match |
| --- | --- | --- | --- |
| ops | `cacb42c` | `src/core/Config.js` | `30b895e0…3df6` |
| staff | `e6a1fb9` | `src/core/Config.js` | `c884c48149ea41bd…` |
| portal | `2443984` | `src/core/Config.js` | `a7bacb8079bcaa9b…` |
| provider | `c6944ae` | `src/core/Config.js` | `98438477fc3ca818…` |
| payments | `9434ed4` | `src/core/Config.js` | `4d8635928dec02d0…` |
| chat | `209dd6c` | `app/core/config.py` | `2559cbec8de7af1b…` |

chat carries the control reading that makes the column mean something: at 17:01:31Z the same command returned
`2954485abfc300f2…`, which equals `git show 9434ed4:services/chat/app/core/config.py` — the pre-change blob.
The instrument distinguishes the two states, so the later match is a landing rather than a coincidence. The
instrument *changed* at provider, and that is on the record too: polling `/actions/runs` every 20 seconds
burned the whole unauthenticated GitHub quota (60/hour) at 16:44Z, so payments and chat are proven by the
served digest on the desk itself instead of by a workflow status — which is the observable that mattered anyway.

### Suites and scanner at this commit

web `node --test`: **464 tests, 463 pass, 0 fail, 1 skipped** (3,559 ms), including the 14 new cases above.
`tools/deploy/scan-staged-secrets.mjs --ref <sha>` on the last two pushes: `clean: 1431 file(s) scanned`; on
the staged set for `27405e7`: `clean: 4 file(s) scanned`.

### Still open, named rather than absorbed

- `Strict-Transport-Security` now exists on web only. The other nine desks send none, and `az webapp config show`
  returns no `customHeaders` key at all for these apps, so the App Settings route means nine writes on a shared
  core that §11W's thrash says must be one per pass. The cheaper route is the same middleware change per desk.
- `chat.accofinder.com` serves `/docs`, `/openapi.json` and `/redoc` to an unauthenticated caller and answers
  with `Server: uvicorn`; `account.accofinder.com` discloses `Server: Apache/2.4.72 (Debian)`, and its sign-in
  page has neither a CSP nor `X-Frame-Options`. **[closed 2026-12-20, later the same day — see §11Z. The doors
  are 404 on production, both desks now send the five headers, and the version banner is off account. The
  `Server: uvicorn` line on chat is the part that is still open.]**
- Which address sits inside F11's one bucket still needs the owner-run `tools/ip-chain-check.js` pass (§11X).

### The rule, for the next person who says "I pushed it and nothing changed"

1. Ask what the commit touched. If nothing under `services/<desk>/**`, no deploy ran and none was meant to —
   run that desk's `workflow_dispatch`, or land the change beside a file in that desk's own tree.
2. Ask whether the change has a surface at all. Server-side defaults and migrations do not.
3. Then read the desk: `tools/deploy/kudu-read.cjs <app> "sha256sum /home/site/wwwroot/<file>"` against
   `git show HEAD:<path> | sha256sum`. A green Actions run is not this step.
4. Then read the browser: navigate and check `await caches.keys()`. A landed worker does not replace the one a
   tab is already running; the version rename in cause four is what forces it.
5. Header changes need the process to recycle before they are visible. Re-probe a few minutes later rather than
   concluding the file is wrong.

## 11Z · 2026-12-20 — the account desk took four green container deploys that changed nothing, and the fifth said why

§11Y's open list left two desks bare: chat served its OpenAPI doors with no security headers, and account
disclosed `Server: Apache/2.4.72 (Debian)` on every response while its sign-in page carried no CSP and no
`X-Frame-Options`. Both are closed on production now. Chat closed in one push. Account took five, and the
four wasted ones are the reason this section is longer than the fix.

The baseline, from `.scratch/qa/20-headers-probe.log` before anything was pushed:

```
account   code=405  hsts=0 xfo=0 csp=0 refpol=0 xcto=0 cache=0 server=Apache/2.4.72 (Debian)
chat      code=405  hsts=0 xfo=0 csp=0 refpol=0 xcto=0 cache=0 server=uvicorn
  /docs          200  1014 bytes
  /openapi.json  200  9610 bytes
  /redoc         200  896 bytes
```

### Why the usual instrument is missing on this desk

Eight of the ten desks are zip-deployed Node or Python apps, and §11Y's rule three works there: read the
file back over Kudu and compare its digest with `git show HEAD:<path>`. Account cannot be read that way. It
is a custom container (`php:8.4-apache`), its image is built by `.github/workflows/account.yml` and tagged
with the short commit sha, and the only thing the workflow does to Azure is point `linuxFxVersion` at that
tag, then stop, start and wait for `/healthz`. Its Kudu endpoint is a sidecar process, so a digest read
there describes a container that is not answering traffic. The whole proof therefore has to come from the
response, which is what made round one's failure so easy to misread.

### The five rounds

| # | commit | what was changed | what the live desk answered |
| --- | --- | --- | --- |
| 1 | `251d362` | `deploy/apache-acco.conf` written with the header set inside `<VirtualHost *:8080>`, `a2enmod rewrite` + `headers`, `a2dissite 000-default` | no headers, `Server: Apache/2.4.72 (Debian)` — read as "the file is not live" |
| 2 | `9846992` | split the `a2enmod` layer and added a build gate: `apache2ctl -M \| grep -q headers_module \|\| { apache2ctl -M; echo 'FAIL: mod_headers is not loaded…'; exit 1; }` | build **passed**, so mod_headers was loaded all along; still no headers — the module theory died here |
| 3 | `dd4b8c6` | removed the `<IfModule mod_headers.c>` wrapper around the header set | still no headers — the guard theory died here |
| 4 | `dcf1fc9` | header set lifted to server scope, plus a canary answering the only open question: `Header always set X-Acco-Scope "server"` at server scope and `Header always set X-Acco-Scope "vhost"` inside the VirtualHost | 19:17:37Z, `X-Acco-Scope: server` on `/login`, `/api/health` and `/static/` — the VirtualHost is **not** what serves production traffic |
| 5 | `10f548f` | canary taken out, and the two `Require all denied` blocks moved to server scope for the same reason | canary gone, five headers on every path, `Server: Apache` with no version |

Round four is the whole lesson of this section. Three theories had been disproved one deploy at a time
(file not shipped, module not loaded, directive wrapped in a guard), and each green run had been read as
supporting the next guess. A canary that tests the *variable* — config scope — settled it in one push, and
it settled it against the reading written in the file's own comments.

### What the canary actually proved

App Service runs the container's Apache with the **main server** context: DocumentRoot `/var/www/html`,
which is the service root, and `services/account/.htaccess` rewrites every URL into `public/`
(`RewriteRule ^(.*)$ public/$1 [L]`), where `public/.htaccess` then rewrites anything that is not a real
file to `public/index.php`. `<VirtualHost *:8080>` is never selected for that traffic, which means three
things written inside it were inert:

- its `DocumentRoot /var/www/html/public` is not the docroot in use — the `.htaccess` pair is what makes
  `public/` the effective root, which is why the app worked at all;
- its `AllowOverride All` for `/var/www/html/public` is not why `.htaccess` files are read;
- its two `Require all denied` blocks did not deny anything.

`ServerTokens Prod` and `ServerSignature Off` worked on the first push because they are core directives that
Apache reads in server context only, and the file is `conf-enabled`, not `sites-enabled`. That was the
clue round one should have taken and did not: the one directive that landed was the one that could not
have been in the VirtualHost.

The VirtualHost block is left in place, unwidened. Changing it to `<VirtualHost *:80 *:8080>` would install
a second DocumentRoot against the base image's own default host on :80, and that needs its own measured
round rather than a guess attached to a header fix. Recorded as open below.

### Round five, measured

Run 15 (`10f548f`) completed success at 19:22:06Z; `az webapp config show -g AccoFinder -n acco-account-588`
returns `DOCKER|accoacr588.azurecr.io/acco-account-588:10f548f7d3be88dadb103f525fb065a5671cb512`.

19:23:16Z, `GET https://account.accofinder.com/login` → 200:

```
Server: Apache
Strict-Transport-Security: max-age=86400
X-Content-Type-Options: nosniff
X-Frame-Options: DENY
Referrer-Policy: strict-origin-when-cross-origin
Content-Security-Policy: frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'
```

`/api/health` (200) and `/static/app.css` (404) answer the same five headers at 19:23:18Z and 19:23:19Z, and
`X-Acco-Scope` is absent from all three. Two observations carry the proof, because neither is something the
previous image could produce: the version banner is gone (`Apache/2.4.72 (Debian)` → `Apache`), and the
canary that only round four's image ever set is gone.

The access controls were checked against a control set, same host and same rewrite chain, at 19:25Z:

| path | answer | who answered |
| --- | --- | --- |
| `/src/Core/App.php` | 403, `text/html; charset=iso-8859-1`, 239 bytes | Apache |
| `/templates/login.phtml` | 403, same signature | Apache |
| `/src/` | 403, same signature | Apache |
| `/deploy/apache-acco.conf` | 404, `text/html; charset=utf-8`, 10,294 bytes | the app's own 404 page |
| `/.env` | 404, 10,275 bytes | the app |
| `/var/` | 404, 10,274 bytes | the app |

Only the two directories named in a server-scope `Require all denied` block are refused at the web-server
layer. Everything else falls through to the front controller. That is the discriminator the deny blocks
needed, and it is why `.scratch/qa/20-static403.head` (a 239-byte Apache 403 captured at 19:11:06Z, before
round five deployed) is *not* cited here as a before/after pair: I cannot recover which URL produced it, so
it proves nothing about either image.

### Sign-in still works, and one guard got a free test

`GET /login` at 19:23:16Z → 200, 9,112 bytes, `<form id="login-form" autocomplete="on" novalidate>`, three
inline `<script>` blocks, `type="password"` present. The CSP deliberately carries no `script-src` and no
`default-src`: `git grep -cE "<script" -- services/account/templates` counts nine inline script blocks across
eight templates (`login.phtml` has two), so a `script-src` would have to ship with a nonce or a hash and
that is a different piece of work. `form-action 'self'` is written but untested here — none of the six
`<form>` tags in those templates carries an `action` attribute, so there is nothing for it to act on.

19:26Z, one probe of the credential path with an address that does not exist:

- `POST /api/login` with no `X-Requested-With` → **403 `csrf_check_failed`** — "State-changing API calls must
  send the header \"X-Requested-With: fetch\"." The guard is live.
- `POST /api/login` with `X-Requested-With: fetch` → **401 `invalid_credentials`** — sign-in still reaches the
  password check after five container rebuilds.

### The chat half, read off the response rather than off a digest

Chat closed on `e3e57d4` + `79424c1` (run 13, success), and the live reading at 19:27Z is better evidence
than the digests:

- `/docs`, `/openapi.json`, `/redoc` → **404** each, against the baseline's 200 / 200 / 200.
- `/` → 200 and `/api/health` → 200, both with the same five headers quoted above.
- `Server: uvicorn` is **still there**. That one needs `--no-server-header` (or `--header` disabled) in the
  live `/home/site/startup.sh`, which sits above `wwwroot` and so is never replaced by a zip deploy — it is
  deliberately the last thing in this brief, because editing it means a Kudu write to the file that starts
  the desk.

The suite for the chat change: 59 passed. Its negative control is on the record because the first attempt
at it was worthless — deleting the assertion bodies gave `ImportError: cannot import name 'SECURITY_HEADERS'
from 'app.main'` instead of failures, which proved the import was the only thing under test. The second
attempt removed the header set and the docs gate from the source and produced **8 failed / 4 passed**.

### A probe that finds nothing is usually the probe

The first sweep of chat's URLs printed no security headers on any of the five paths, which reads as "the
deploy did not land". It had. `curl -D -` output is CRLF on this machine, so the field separator was
`"x-frame-options\r"` and every equality test missed. `| tr -d '\r'` before matching turned the same
requests into the five-header reading above. Any header probe written into these notes goes through `tr -d
'\r'` now.

### The rule for a desk you cannot read files from

1. Before the first push, name the response you expect to change and confirm the desk cannot produce it
   today. Round one had two candidates (`Server:` without the version, and any header at all) and neither
   was written down in advance, which is why three rounds were spent guessing at a file that was being read
   correctly the whole time.
2. On a container desk, "green run + pinned tag + `/healthz` 200" is a deploy, not a change. The pin
   (`linuxFxVersion`) and the health check both pass with the old behaviour intact.
3. When config *scope* is the variable, put the same directive in both scopes with different values and let
   the answer name the node. One push replaces three rounds of theory.
4. Comments in a config file, including the ones I wrote myself, are a claim, not a measurement.

### Still open after this pass

- `Server: uvicorn` on chat — needs the startup-command change described above.
- `<VirtualHost *:8080>` on account is dead config. Either widen it with its own measured round or delete it
  and move `public/`'s `AllowOverride All` to server scope; leaving it is the option that keeps misleading
  the next reader.
- HSTS is one day, no `includeSubDomains`, no `preload`, for §11Y's reason: the http-scheme defect is still
  open on some hostnames.
- The eight non-header desks still send no `Strict-Transport-Security`, and the F11 address question still
  needs the owner-run `tools/ip-chain-check.js` pass (§11X).

No App Settings were written in this pass. One desk was deploying at a time, and account stayed reachable
through all five stop/start cycles.
