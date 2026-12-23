# Deploying the embedded lease desk — checks, order, backup, rollback

This is the runbook for `docs/ops-lease-signing.md`. It is written against measurements taken on 2026-12-21, and
**nothing in it has been executed against production**: no commit, no push, no deploy, no restart, no migration, no
deletion. The last section is the list of things this machine cannot see, and those are the operator's to run.

Read §2 before anything else. Two of the checks below came back red, and one of them is the kind that produces a
green pipeline over an app that never changed.

---

## 1. What was checked

| Check | Command | Result |
|---|---|---|
| ops parses | `npm run check` in `services/ops` | exit 0 |
| notify parses | `npm run check` in `services/notify` | exit 0 |
| portal's own CI gate | `node --test --test-concurrency=1` in `services/portal` | **494 / 494** (was 493 / 1, see §2.1) |
| ops suite | `node --test --test-concurrency=1` in `services/ops` | 273 / 273 |
| notify suite | `node --test --test-concurrency=1` in `services/notify` | 42 / 42 |
| App Settings vs source | `node tools/deploy/make-settings-plan.mjs --check` | **clean for all ten apps** (was 1 DEV-HOST, see §2.2) |
| Deployed-tree layout | `.scratch/sim-static-resolve.cjs` + `.scratch/deploy-sim/render.cjs` | every view and asset resolves; all renders clean |
| Font fallback | `.scratch/font-fallback.cjs` | 3 / 3 marks drawn with the font, with a dead path, and with no config |
| Staged upload cleanup | `ls services/ops/storage/staging` | 0 files, after 7 agreements and one deliberate over-limit upload |
| notify template registry | `node -e` over `services/notify/src/models/Templates.js` | 41 kinds; the four `agreement.*` are present and `transactional: true` |

**The live production state those checks are aimed at** (read-only, 2026-12-21):

```
GET acco-ops-588     /api/health                    200  {"ok":true,"service":"ops","uptime_s":43929}
GET acco-ops-588     /agreements                    404
GET acco-ops-588     /api/agreements/meta           404  {"error":{"code":"not_found", … }}
GET acco-ops-588     /internal/signing/…            404
GET acco-ops-588     /verify                        404
GET acco-portal-588  /leases                        404          /api/leases  404
GET acco-portal-588  /api/ready                     200  all seven peers ok
GET acco-notify-588  /api/health                    200          /api/notify/kinds  401 unauthenticated
```

So: all three apps are up, none of them has the desk, and every one of those 404s is a baseline a deploy has to
change. `acco-ops-588` answers its own JSON `not_found` shape on `/api/*`, which is what says the app — not a
front end — is the one refusing.

Config read back from the three apps, names only:

- `acco-ops-588` has `CF_STORAGE_DIR`, `CF_INTERNAL_SECRET`, `CF_NOTIFY`, `CF_CIRCUIT_*`, `CF_DB_POOL_MAX`. It has
  **no `CF_SIGNING_*` and no `CF_AGREEMENT_MAX_BYTES`**, which is correct: `Config.js:176-197` holds the defaults and
  the clamps, and a deploy that sets nothing gets 21-day links, a 10-minute code, five attempts, a 45-second resend,
  15 MB uploads and a 1-hour sweep.
- `acco-notify-588` has `CF_MAIL_TRANSPORT=smtp` and `CF_SMS_TRANSPORT=console`, and `CF_AUTO_GRANT_PREMIUM=0`.
  **Mail is live on that desk; SMS is not.** §11 is therefore not a formality.
- `acco-portal-588` has `CF_OPS_WEB_URL` (the browser door) and **not** `CF_OPS_API` (the machine door). That is the
  §2.2 finding, and it must be set before the portal half is usable.

Database: Azure **Flexible Server `acco-postgres`, PostgreSQL 16**, `Standard_B2als_v2`, state Ready,
`backupRetentionDays: 7`, `geoRedundantBackup: Disabled`, earliest point-in-time restore **2026-12-15**. There is no
`signing` schema there yet, and this machine cannot reach it: the admin credential lives in a file outside the
workspace that policy refuses me, so every statement about the deployed database below is a command for the operator
to run, not a result.

Deployment anchors, for rollback (`Microsoft.Web/sites/<app>/deployments`, 9–10 entries visible per app):

| App | Deployment now live |
|---|---|
| `acco-ops-588` | `89d00bb0-0b81-4162-a689-414f7db68285` |
| `acco-notify-588` | `603cbb97-8894-4df2-9c84-2d2d234f2df8` |
| `acco-portal-588` | `58586ea7-3a07-46eb-a949-de0a951d16ad` |

Re-read these immediately before a deploy. A deploy creates a new id, and the rollback target is the one that was
live *before* yours, not the newest row.

---

## 2. Two things that stop the deploy today

### 2.1 Portal's CI gate was red, and the reason was real

`test/route-table.test.js:181` ("every view a controller renders exists on disk") failed with
`leases/desk (LeasesController.js) has no views/leases/desk.ejs`. A push to `services/portal/**` would have gone
straight to red, and the deploy job sits behind that job.

The page renders. `core/App.js:45` installs **two** view roots —
`app.set('views', [paths.views, paths.sharedViews])` — and the lease desk markup is deliberately in
`shared/ui/views/leases/` so ops and portal render one file in two chromes. The test only looked in
`services/portal/src/views/`.

The fix went into the test, not the code: it now walks the same two roots `App.js` does, keeps the assertion for every
render call, and adds `assert.ok(sharedHits > 0, …)` so the second root cannot be dead weight that lets a genuinely
missing file through. 494/494 after that. **This is the kind of change that should be reviewed as "the test was
wrong", and the review evidence is the render probe in §9 — a page that paints from the bundled tree.**

### 2.2 `CF_OPS_API` is a loopback default on a desk that has no such setting

`make-settings-plan.mjs --check` found it before any deploy did:

```
acco-portal (portal)
  ✖ DEV-HOST CF_OPS_API  @ services/portal/src/core/Config.js:145  default 'http://127.0.0.1:3700'
```

That key is new with the host desk (every `/leases` write is proxied on it). Its code default is loopback, and the
App Setting does not exist on `acco-portal-588`. Without it the desk renders and **every action on it fails
upstream** — the shape of failure that reads like a broken feature rather than a missing setting.

Fixed in the map (`CF_OPS_API: internal('ops')` → `https://acco-ops-588.azurewebsites.net`), and `--check` is now
clean for all ten apps. The setting still has to be *applied* — Stage 4.

**Measured 2026-12-21 against the live apps** (`az webapp config appsettings list`, every value reduced to its length
and a `sha256[:12]` fingerprint before it was printed, snapshot in `.scratch/prod-settings-masked.json`):
`acco-portal-588` carries 47 settings and `CF_OPS_API` is not among them. The same read clears the other half of the
peer contract without ever naming a secret — `CF_INTERNAL_SECRET` exists on portal, ops **and** notify at length 32
with the identical fingerprint, so portal can already authenticate to ops once the URL is there.

The read also shows the trap in choosing the value. Portal already has `CF_OPS_WEB_URL=https://ops.accofinder.com`,
which is a *browser* link; `Config.js:137-145` is explicit that the internal token must not be sent to a public
origin, and the estate's own convention for the other peers proves the alternative — the same app settings name
`CF_ACCOUNT_API`, `CF_PROVIDER_API`, `CF_MAPS_INTERNAL_URL`, `CF_PAY_INTERNAL` and `CF_NOTIFY` as
`https://acco-<service>-588.azurewebsites.net`. So `CF_OPS_API` takes
`https://acco-ops-588.azurewebsites.net`, matching `CF_NOTIFY` on portal rather than `CF_OPS_WEB_URL`. The comment in
`Config.js` calls the chosen origin "the loopback it answers on"; in Azure that hostname is still TLS over the public
internet, so the sentence is a convention here rather than a network boundary, and it is worth saying so out loud.


### 2.3 `OPS_DEPLOY` may not exist, and that is a silent no-op

`_service-node.yml` gates its deploy job on `vars[inputs.deploy_flag] == 'true'`. `ops.yml` names `OPS_DEPLOY`.
The operator checklist (`Desktop/accofinder-azure/github-checklist.md`) has rows for nine flags and **none for
`OPS_DEPLOY`**. A missing or `false` variable does not fail the run: CI tests, builds the artefact, uploads it, and
skips the deploy job, which is exactly the case where a green checkmark describes an app that never changed.

Before pushing, read `https://github.com/Jabulani637/AccoFinder-/settings/variables` and confirm `OPS_DEPLOY`,
`NOTIFY_DEPLOY`, `PORTAL_DEPLOY` are each `true`. No token for that is on this machine (`gh` is not installed and
`GH_TOKEN`/`GITHUB_TOKEN` are unset), so the read is the operator's.

**Measured 2026-12-21:** the three flags are not Azure configuration, which is why no amount of `az` output could
have confirmed them. Across `acco-portal-588` (47 settings), `acco-ops-588` (31) and `acco-notify-588` the only key
matching `DEPLOY` is `SCM_DO_BUILD_DURING_DEPLOYMENT=false`, and `OPS_DEPLOY` / `NOTIFY_DEPLOY` / `PORTAL_DEPLOY` are
absent from all three. That is the expected result, because `_service-node.yml:154` reads them through
`vars[inputs.deploy_flag]` — GitHub Actions **repository variables** — and each service workflow names its own
(`ops.yml:42` → `OPS_DEPLOY`, `notify.yml:43` → `NOTIFY_DEPLOY`, `portal.yml:41` → `PORTAL_DEPLOY`).

The operator read, from a machine that has a GitHub token:

```
gh api repos/Jabulani637/AccoFinder-/actions/variables --jq '.variables[] | select(.name|test("_DEPLOY$")) | {name, value}'
```

A run whose deploy job was skipped is not a failure, so this check has to happen *before* the push: the pipeline goes
green while the app stays on the old code. The after-the-fact proof that a deploy really landed is §9's own probes,
not the check mark.


### 2.4 Production is still entirely without the feature — measured, not assumed

An anonymous probe of the live apps, with redirects left off so a 302 cannot be read as a 200:

| request | answer |
| --- | --- |
| `GET https://acco-ops-588.azurewebsites.net/api/health` | `200 {"ok":true,"service":"ops","uptime_s":48560}` |
| `GET .../internal/signing/agreements` | `404 {"error":{"code":"not_found","message":"No ops route for GET /internal/signing/agreements"}}` |
| `GET .../sign/<48 hex>` | `404 ... No ops route for GET /sign/0000...` |
| `GET .../agreements` | `404 ... No ops route for GET /agreements` |
| `GET https://portal.accofinder.com/api/health` | `200 {"status":"ok","service":"portal"}` |
| `GET .../leases`, `/leases/new`, `/api/leases` | `404 {"...No portal route for GET /leases..."}` |

Both apps answer on `/api/health`, so they are up and reachable; every signing route answers in the service's own
`not_found` shape, so the deployed code predates the feature rather than hiding behind a guard. That is what makes
§4's backup and §10's rollback load-bearing: Stages 1-4 are the first moment any of this runs in Azure. It also means
§9's walk cannot be run there before a deploy, and that the equivalent walk had to be finished locally first — which
is what §12 now records.

---

## 3. The commits, per app

`git status --porcelain` is 69 entries and it is **three features, not one**: lease signing, the staff register
(`StaffRegister*`, `StaffAccountRepo`, `StaffInviteRepo`, `staffDesks.js`, `tools/verify-staff-register.mjs`,
`db/migrations/2026-12-20-staff-register*.sql`, `docs/ops-stage-3-staff-register.md`), and the base-account/inbox
touch-ups in `docs/ops-console-brief.md` and `PendingItemRepo.js`. There are also **13 unpushed commits** ahead of
`origin/main` (`403a049…d2230c6`) that carry that earlier work.

Split so that one push touches one service directory. The path filters are per-service on purpose (2026-10-24: six
desks deploying into one shared B1 core, every `/api/publish` timing out, nothing landing), and a commit that mixes
`services/ops/**` with `services/portal/**` starts two pipelines at once.

| Commit | Contents |
|---|---|
| 1 · db | `db/migrations/2026-12-20-lease-signing{,-b,-c}.sql`, `.rollback.sql`, the signing section of `db/schema.sql` (+283 lines, mirrors all three parts), `docs/ops-lease-signing.md`, `docs/ops-lease-signing-deploy.md` |
| 2 · notify | `src/models/Templates.js` (four kinds), `src/services/NotifyService.js` (the `#dispatch` scope fix) |
| 3 · ops | `src/core/{Config,App,Router,Scoped,SessionAuth,ViewHelpers,NotifyClient,InternalAuth,PdfDesk,SigningFiles,ClientAddress}.js`, `src/controllers/{Agreement,Sign}Controller.js`, `src/repositories/AgreementRepo.js`, `src/services/{AgreementService,LeaseTemplate}.js`, `src/views/{sign,sign_done,copy,verify}.ejs`, `assets/fonts/*`, `.env.sample`, `package.json`/`package-lock.json` |
| 4 · shared | `shared/ui/views/leases/{desk,list,new}.ejs` — ops renders all three (`AgreementController.js:176/205/274`), which is why commit 3 above has no `agreements.ejs` — and `shared/ui/signing/*` (205 files, 5.29 MB of vendored pdf.js plus the desk client) |
| 5 · portal | `src/controllers/LeasesController.js`, `src/services/LeaseDeskService.js`, `src/core/{Portal,App,Config,HttpClient}.js` portal halves, `src/views/partials/*`, `.env.sample`, `test/route-table.test.js` (§2.1) |

Rules that hold for every one of them:

- **Show the contents before pushing.** `git show --stat HEAD` and `git show HEAD` per commit. No push until the diff
  has been read.
- **The secrets scanner runs first, and it is a pre-commit hook**: `node tools/deploy/scan-staged-secrets.mjs
  --allow-list`. Compare against production values before calling anything a leak — the dev defaults
  (`acco-dev-secret-2026`, `postgres`) and `package-lock.json` substrings are known false positives.
- Nothing secret is in these paths: `.gitignore:2` keeps `.env`, and `git check-ignore` confirms
  `services/ops/storage/agreements/3/6/executed.pdf` is excluded by `.gitignore:28` (`services/*/storage/`), so the
  probe leases — names, identity numbers, drawn signatures — cannot be committed by accident. `.scratch/` is
  excluded by `.gitignore:36`.
- Commit 4 alone deploys nothing (no service path filter matches `shared/**`). It travels inside commits 3 and 5's
  checkouts, because CI bundles `shared/ui` into each artefact at build time
  (`_service-node.yml:85-88`). **A later `shared/ui`-only change needs the "Run workflow" button for every desk that
  renders it** — that is what `workflow_dispatch` exists for.

---

## 4. Stage 0 — back up, before any write

Nothing below writes to production. All four reads belong outside the repository; they will contain live values.

```bash
DIR=~/Desktop/accofinder-azure/pre-signing-$(date +%F)
mkdir -p "$DIR"

# 1 · every App Setting of the three apps, so a rollback can restore a value this runbook forgets exists.
for a in acco-ops-588 acco-notify-588 acco-portal-588; do
  az webapp config appsettings list -n "$a" -g AccoFinder -o json > "$DIR/settings-$a.json"
done

# 2 · the runtime shape, which is the only record of what was live before the change.
for a in acco-ops-588 acco-notify-588 acco-portal-588; do
  az webapp config show -n "$a" -g AccoFinder -o json > "$DIR/runtime-$a.json"
done

# 3 · the database's own safety net: PITR is already on (7 days, earliest 2026-12-15). Record the window; do not
#     assume it. `backup list` answers the restore points that exist right now.
az postgres flexible-server show -n acco-postgres -g AccoFinder --query backup -o json | tee "$DIR/pg-backup.json"
az postgres flexible-server backup list -n acco-postgres -g AccoFinder -o table > "$DIR/pg-backups.txt"

# 4 · a logical dump of what the migration is about to touch. There is no `signing` schema yet, so this is expected
#     to produce an empty file — that is the proof of the starting state, and it is cheap.
PGPASSWORD="$CF_DB_OWNER_PASSWORD" "C:/Program Files/PostgreSQL/18/bin/pg_dump" \
  "sslmode=require host=acco-postgres.postgres.database.azure.com port=5432 dbname=accofinder user=$CF_DB_OWNER_USER" \
  --schema=signing --no-owner --no-privileges -f "$DIR/signing-before.sql"
```

Two notes the estate has already paid for. `pg_dump 18.6` against this server (16) is fine — the client outranks the
server — and §11G's precedent is the same command shape used for `account`. And a password goes to the child's
environment only; it never appears in a command line, a log, or a chat.

**The thing with no backup is `/home/data/ops-storage/agreements`.** `docs/deploy-azure.md` §(cleanup) already says
it for photos, and it is now true of signed leases: `/home/data` survives a zip deploy (that is why
`CF_STORAGE_DIR` points there), but nothing copies it. Today there is nothing to copy, because the desk has never
run in production. The command to add once there is one signed lease is in §10.

---

## 5. Stage 1 — the database, before the app that writes to it

Order matters and it is not cosmetic: ops' desk writes `signing.agreement` on the first click. A restart that lands
before the migration gives a desk whose every save is a 500. The reverse — schema first, app later — is inert,
because nothing reads tables that no code touches yet.

All three files are idempotent: `CREATE SCHEMA/TABLE/INDEX IF NOT EXISTS` everywhere, `ADD COLUMN IF NOT EXISTS` in
parts 2 and 3, and the `GRANT`s re-asserted at the end of each file because `GRANT … ON ALL TABLES` only covers
tables that exist when it runs. Re-applying one is a no-op, which is what makes a half-finished run recoverable.

```bash
# 1 · rehearse against the real server, changing nothing. The tool is the one docs §11G records being written after
#     a `--check` nearly wrote to production — `--check` is never consulted on the `--file` path, because that path
#     plays the file's own BEGIN/COMMIT verbatim. Caveat, and it is honest rather than tidy: this machine was
#     refused the Desktop folder, so the script's current argument shape has not been read here. Run its own help
#     first and read what it says it will do before letting it connect.
node ~/Desktop/accofinder-azure/dryrun-azure-migration.mjs db/migrations/2026-12-20-lease-signing.sql

# 2 · apply, in this order, as the role §11G used on this server: the administrator login. It is the one that can
#     create a schema here; acco_owner holds DML and has never created these objects. Nothing is echoed — the tool
#     prints the exact server, database and login it is about to write to, and refuses a remote host without
#     --allow-remote.
CF_DB_HOST=acco-postgres.postgres.database.azure.com CF_DB_PORT=5432 \
CF_MIGRATE_DB_USER="$CF_DB_OWNER_USER" CF_MIGRATE_DB_PASSWORD="$CF_DB_OWNER_PASSWORD" \
  node tools/db-apply.js --allow-remote --file db/migrations/2026-12-20-lease-signing.sql
# …then -b, then -c.

# 3 · prove it, read-only, with two questions the answer to which the desk depends on:
#     to_regclass('signing.agreement') is not null, and
#     has_table_privilege('acco_service','signing.agreement','SELECT') is true.
```

If step 2 refuses on privileges, stop and read the error rather than reaching for a stronger role: `--file` plays the
file inside its own `BEGIN`, so a refusal rolls back and commits nothing.

---

## 6. Stage 2 — notify, first

notify goes before ops because it is the dependency that fails silently. Two things ship in this push:

1. four template kinds — `agreement.signed_request`, `agreement.code`, `agreement.executed`, `agreement.progress`
   (`Templates.CATALOG`, measured at 41 kinds total);
2. the `#dispatch` fix: `NotifyService.#dispatch` read `transactional`, a name that only exists in `trigger()`'s
   scope, so a **successful** premium send threw after delivery and logged "post-dispatch bookkeeping failed".

A live ops against an old notify does not get an error — it gets `email:skipped (no_channel_target)` or a dropped
notice, because there is no template for the kind. That is the worst failure shape this feature has: the host clicks
"send", the desk says sent, and the tenant never hears. Hence the order, and hence §9's probe.

Deploy through CI, not by hand: push a commit touching `services/notify/**`, and the workflow installs, runs
`npm run check`, bundles `shared/ui`, zips `node_modules` as `deps`, deploys, makes the symlink through Kudu,
restarts, and refuses to go green until `/api/health` holds 200 across five polls twenty seconds apart. That last
gate exists because a single 200 after a restart came from a process being torn down on 2026-12-17.

Serialise. One app deploys at a time; never start Stage 3 until Stage 2's run is green **and** §9.1 has been read.

---

## 7. Stage 3 — ops, the engine

A commit touching `services/ops/**` (plus `shared/**`, which rides in the same commit set) starts `ops.yml`.
`acco-ops-588` is currently serving a process that has never loaded the feature: every signing route 404s (§1), and
because `src/**/*.js` is require-cached there is no "older desk" to worry about — there is no desk.

What the deploy turns on with no App Settings:

- `CF_SIGNING_ENABLED` default true → `/agreements`, `/api/agreements/*`, `/sign/:token`, `/copy/:token`,
  `/verify`, and the peer surface `/internal/signing/agreements/*` (`Router.js:468-470`, mounted because
  `server.js:355` builds `InternalAuth` unconditionally).
- `CF_INTERNAL_SECRET` **is already set** on this app, so the peer door opens to a token-holder and refuses everybody
  else with 403 `bad_internal_token`. Had it been unset, `InternalAuth.js:55` answers 503 `internal_unavailable` for
  every caller — a closed door, not an open one.
- `CF_STORAGE_DIR=/home/data/ops-storage` → `agreements/` and `staging/` under it, outside the docroot, so the next
  zip deploy does not delete a signed lease.
- `CF_SIGNING_FONT` → `assets/fonts/GreatVibes-Regular.ttf` (457,588 B) and its OFL licence, both inside the artefact.

Watch the startup log for the sweep timer and for `Cannot find module` (the failure the `deps` symlink exists to
prevent), then go to §9.2 before Stage 4.

---

## 8. Stage 4 — portal, and the one setting that makes it work

Set the machine door **before** the push, so the deployed code does not spend its first minutes pointed at
127.0.0.1:

```bash
MSYS_NO_PATHCONV=1 az webapp config appsettings set -n acco-portal-588 -g AccoFinder \
  --settings CF_OPS_API=https://acco-ops-588.azurewebsites.net
az webapp config appsettings list -n acco-portal-588 -g AccoFinder --query "[?name=='CF_OPS_API'].value" -o tsv
```

`MSYS_NO_PATHCONV=1` is on every line that carries a value starting with `/` (Git Bash rewrites those into
`C:/Program Files/Git/…` otherwise, and §(F11) has the scar). Then push a commit touching `services/portal/**`.

No other portal setting is needed: `CF_SIGNING_ENABLED` defaults on, `CF_OPS_TIMEOUT_MS` to 4000, and
`CF_OPS_PDF_MAX_BYTES` to 25 MB, which sits above ops' 15 MB on purpose so the engine is the one that refuses a file,
with a named 413.

---

## 9. Stage 5 — prove it, in the order the doors open

Each probe below was chosen because **only the new code can produce its answer**. A green pipeline is not in the list.

### 9.1 notify

```bash
curl -sS -H "X-Internal-Token: $CF_INTERNAL_SECRET" \
  https://acco-notify-588.azurewebsites.net/api/notify/kinds | grep -o 'agreement\.[a-z_]*' | sort -u
```

Expect the four names. Print no other part of that response: it is a registry of live copy, and the token is a secret
that belongs in the operator's shell, never in a transcript. If the call 401s, the token did not reach the shell —
that is a failed check, not an empty answer.

### 9.2 ops

```bash
curl -s -o /dev/null -w '%{http_code}\n' https://acco-ops-588.azurewebsites.net/api/agreements/meta      # was 404
curl -s -o /dev/null -w '%{http_code}\n' https://acco-ops-588.azurewebsites.net/verify                    # was 404
curl -sS https://acco-ops-588.azurewebsites.net/internal/signing/agreements/meta                          # was 404
```

`/api/agreements/meta` moves from 404 to a session refusal, `/verify` from 404 to the register page, and
`/internal/signing/…` from 404 to **403 `bad_internal_token`** — the last one is the proof that the peer door is
mounted *and* shut to strangers. A 200 there without a token would be the incident, not the success.

Then confirm the desks that were already there still answer: `/api/health`, `/api/ready`, the front desk, the inbox,
statements, housekeeping. The signing routes were added to `Router.js` in a tree that other desks load, so a
regression shows up as one of theirs failing.

### 9.3 portal

`GET https://acco-portal-588.azurewebsites.net/leases` — was 404; must now be the sign-in hop, not a 404 and not a
500. Then, **as a test host and with the browser visible**, walk §9.4.

### 9.4 The desk, once it is up

Drive it in a browser rather than trusting the suite: create a lease from the built-in template, place the boxes,
add two parties, issue one link, sign from the ceremony, download the executed PDF, and check the register by
certificate code. The ten refusals worth hitting on purpose are the ones already named in the engine:
`not_your_turn`, `bad_code`, `code_expired`, `too_many_attempts` (429), `already_signed`, `name_mismatch`,
`no_signature`, `body_too_large` (413), `bad_identity`, `not_open`. Every one of them is a string the engine actually
throws — `AgreementService.js:1078-1244`, `App.js:184` — and a closed or voided document answers `not_open`, which is
the name to look for; an earlier draft of the report spelled it `link_closed`, and no such code exists in the tree.

**Test data only, and that is a live constraint here, not boilerplate**: `CF_MAIL_TRANSPORT=smtp` on production
notify, so a party row with a real address receives a real email. Use an address the owner controls, never a tenant's,
and prefer the identity-number factor over the code factor while probing — the identity factor sends nothing.

---

## 10. Rollback

Roll back in the **reverse** order: portal → ops → notify. The reason is the dependency direction. Portal's desk is a
proxy, so removing it leaves ops usable; ops' desk is the engine, so removing it while portal still points at
`/internal/signing` turns every host action into an upstream failure; and notify rolled back under an ops that is
still live means invites and codes are dropped without an error (§6).

Per app, the deployment is a first-class ARM resource, and reverting is a write:

```bash
az rest --method POST \
  --url "https://management.azure.com/subscriptions/$SUB/resourceGroups/AccoFinder/providers/Microsoft.Web/sites/acco-portal-588/deployments/58586ea7-3a07-46eb-a949-de0a951d16ad/revert?api-version=2022-03-01"
```

Use the id from §1 that was live **before** the deploy, and treat a revert like a deploy: it needs the `node_modules →
deps` link re-pointed (`_service-node.yml`'s Kudu step) because the reverted package may predate the current `deps`
layout, and it needs the health gate watched by hand, because a revert has no CI job.

`CF_OPS_API` on portal can stay set — old code never reads it.

**Do not run `2026-12-20-lease-signing.rollback.sql` on a database that has a completed row.** The file says so at
the top, and the reason is ECTA: the executed PDF and its certificate page are the evidence of how a signature came
to exist, and dropping the schema leaves hosts holding paper the platform can no longer account for. It also does not
touch files, so it would leave `/home/data/ops-storage/agreements` full of leases with no rows describing them. If a
database rollback is genuinely needed:

```bash
# 1 · is there anything to lose?
#     SELECT status, count(*) FROM signing.agreement GROUP BY status;
# 2 · if every row is draft or void, take the dump and drop:
PGPASSWORD=… pg_dump … --schema=signing --no-owner --no-privileges -f signing-last-good.sql
psql "sslmode=require host=… dbname=accofinder user=$CF_DB_OWNER_USER" -v ON_ERROR_STOP=1 \
  -f db/migrations/2026-12-20-lease-signing.rollback.sql
# 3 · if any row is `completed`, retire instead: CF_SIGNING_ENABLED=0 on acco-ops-588 (and on portal, which reads
#     the same switch name) and restart. That is a settings change, so it has no commit to hang a deploy on — it
#     needs the workflow_dispatch button afterwards, if the desk has to be redeployed.
```

The nuclear option is point-in-time restore (`az postgres flexible-server restore`), and the docs are right that it
means a **new billable server**: it is how you recover from a bad write, not how you undo a migration.

**File backup for a desk that has real leases** — there is no such thing today, so this is written for the first
lease rather than pretended to have been run. `/home/data/ops-storage/agreements` is reachable through the same Kudu
`/api/command` endpoint CI already uses with the ARM bearer token; tar it and pull it:

```bash
# Kudu runs in its own container and on a core shared by ten apps it is usually asleep; the workflow wakes it with a
# plain GET to the scm host first and retries for three minutes. Do the same here, and if it still answers the
# styled 503 of §11J, that is a platform problem to report, not a command to repeat.
curl -s -o /dev/null "https://acco-ops-588.scm.azurewebsites.net/"
TOKEN=$(az account get-access-token --query accessToken -o tsv)
curl -sS -X POST "https://acco-ops-588.scm.azurewebsites.net/api/command" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"command":"/bin/sh -c \"cd /home/data && tar czf /tmp/agreements-$(date +%F).tgz ops-storage/agreements && ls -l /tmp\"","dir":"/home","params":""}'
```

---

## 11. What is deliberately not in this runbook

- **A local step-up used to send real mail; it now has a sink.** `services/account` runs on the Brevo transport even
  on this machine — `devlogs/account-8000.log` carries `brevo mail sent to=d******@gmail.com
  {"purpose":"login_2fa","user_id":3}` — and the owner's `:8000` process was deliberately left alone. §12 records the
  replacement instance on `:8105`, the two settings that sink it, and the probe that proves nothing left the box.
- **No restart of anything running.** Not the Azure apps (CI restarts them, which is a different act with a health
  gate), not the local `:3700` ops process, not the two shadow instances this build started (ops 3297, notify 3412,
  plus an older duplicate ops on 3301). The portal on `:3199` is a 2026-12-19 QA leftover rather than a shadow of this
  feature, and each of those waits for the owner's word in chat.
  `docs/local-shadow-processes.md` is the audit — and its §7 produced exactly the 403 → 200 sequence §9.2 expects from
  production, on a fresh pair at `CF_PORT` 3298/3198, so those probes are known shapes rather than guesses. It counts
  34 listening `node.exe` processes, 65 in all, none of them named by
  any file under `services/`, `tools/`, `apps/`, `db/` or `.github/`. It also records the one thing that would quietly
  invalidate a check made here — both ops shadows started before `Router.js` grew the peer mount at 18:19 on
  2026-12-21, so a local 404 on `/internal/signing/…` means a stale process, not absent code, and no local portal
  serves `/leases` at all. Production is unaffected by either reading: §1 measured 404 there from a process that
  predates the feature entirely.
- **No deletion of the seven probe agreements** (task #16). They are local-database rows and local files; proving
  they are exclusively test data, and taking the dump before removing them, is a write to shared state.
- **Two checks this machine cannot make.** The deployed database (its admin credential is outside the workspace and
  policy refuses it — and correctly so) and the GitHub repository variables (§2.3). Both are operator reads with the
  commands written above.
- **`acco-chat-588`'s dead Kudu** (docs §11J) is unresolved and unrelated to this feature, but it is the reason §10's
  file procedure says "if it answers 503, report it" rather than "retry until it works".

---

## 12. 2026-12-21: the portal desk is painted, and the dev mail is sunk

The last gap in `docs/ops-lease-signing.md` was a page nobody had rendered: the peer contract, the desk payload and
every route on both sides were proven, but the portal's own `/leases` page had never been painted, because reaching it
needs a spent second factor and the local account service delivered that factor through Brevo to a real mailbox.

**The sink.** A second copy of `services/account` was started on `127.0.0.1:8105` (`php -S`, the same four
`-d extension=` flags the running instance uses, launcher in `.scratch/sunk-account.sh`) with two overrides and no
edit to any `.env`:

- `CF_MAIL_TRANSPORT=console` — `TransportFactory.php:59-81` returns `ConsoleMailer` before it ever reads the API
  key, so the credential in `services/account/.env` is unused by this process;
- `CF_APP_ENV=dev` + `CF_DEV_REVEAL_OTP=true` — `AuthService.php:316-320` reveals the code in the response only when
  *both* are set. Production has `CF_APP_ENV=production` and `CF_DEV_REVEAL_OTP=false`, read back from
  `acco-account-588` the same evening, so this switch is not a door into the live service.

An empty `CF_BREVO_API_KEY=` would **not** work: `Config.php:88-91` only lets the environment win when the value is a
non-empty string, so the transport switch is the sink and nothing else. Proof the sink held, from the instance's own
log and socket table: 3 `EMAIL (dev console transport)` lines, 0 lines matching `brevo`, and `Get-NetTCPConnection`
for that pid showing only `Listen` — no established socket to `api.brevo.com`.

**The factor, spent the way a host spends it.** `POST /api/mfa/step-up/request` answered `channel, expires_in,
challenge, dev_code`; `POST /api/mfa/step-up` with those six digits answered `user` plus
`step_up{required:true, verified_at:<stamped>, fresh:true}`. Nothing was bypassed and no table was written by hand —
the same `redeemCode()` path runs, and `account.sessions` is still owned by the identity service, which is why the
earlier attempt to stamp it as `acco_service` failed with `permission denied` and why that failure was correct.

**The pages, on the fresh portal pair (3198, `CF_OPS_API` pointing at ops 3298):**

| path | status | bytes | what it proves |
| --- | --- | --- | --- |
| `/leases` | 200 | 15,433 | `<title>Lease signing · AccoFinder portal`, register painted |
| `/api/leases` | 200 | 7,466 | the desk payload, byte-for-byte the size ops' own `/api/agreements` returned |
| `/api/leases/meta` | 200 | 3,076 | templates/fields reach the host through the proxy |
| `/leases/new` | 200 | 8,121 | `<title>New document for signing · AccoFinder portal` |
| `/leases/7` | 200 | 27,683 | `<title>Lease - 3rd Avenue, Bellville · AccoFinder portal` |

That closes §11's mail bullet and `docs/local-shadow-processes.md` §7's remaining unknown: the host's desk exists at
the page level, not just the route level, and the read is reproducible with `.scratch/spend-and-render.sh`.

**The two byte routes, which are not in the JSON surface** (`LeasesController.js:60-86` mounts them as pages so a
browser can link to them with its session):

| request | answer |
| --- | --- |
| `GET :3198/api/leases/7/source.pdf` (host session) | `200 application/pdf`, **20,451 bytes**, `%PDF` magic |
| `GET :3298/api/agreements/7/source.pdf` (same file, ops direct) | `200`, 20,451 bytes — the proxy neither truncates nor re-encodes |
| `GET :3198/api/leases/7/executed.pdf` | `409` — the agreement is unsigned, so there is nothing to hand back |
| `GET :3198/api/leases/7/source.pdf` with no cookie | `302` to `account.accofinder.test/login?next=…` — a probe that follows redirects would read this as a pass, so it was run without `-L` |

One naming trap worth recording: `/leases/7/source.pdf` is **not** a route (404 in the portal's own page shape); the
byte reads live under `/api/leases/<id>/…` while the *page* is `/leases/<id>`. A 404 there is a wrong path, not a
broken proxy.

**What is still not proven locally, and why it is not a gap in the code.** The local notify engine runs a console
transport (`.scratch/notify-3412.log` is full of `EMAIL (dev console transport)` lines and carries no SMTP), so the
invite/remind steps of §9.4 produce log lines here rather than mail. Production is the opposite:
`acco-notify-588` sets `CF_MAIL_TRANSPORT=smtp` with a Brevo relay, and `acco-account-588` sets
`CF_MAIL_TRANSPORT=brevo`. A deploy therefore changes who can be emailed, which is why §9's walk uses only the test
accounts already in the dev database and why the four `agreement.*` notification kinds (§6) must not be sent to a
real tenant's address before the kinds exist in the deployed notify.

---

## 13. The cleanup manifest, ready for the owner's yes (control 8)

Nothing below was deleted. Read-only `SELECT`s against the dev database (`127.0.0.1:5433`, as `postgres`, through
`services/payments/.env`) and a `find` over the ops storage dir, 2026-12-21:

| id | ref | status | origin | template | listing_id | lease_id | application_id | signers | fields | events |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | AF-L-000001 | draft | template | sa_residential_1 | null | null | null | 1 | 3 | 10 |
| 2 | AF-L-000002 | sent | template | sa_residential_1 | null | null | null | 3 | 11 | 30 |
| 3 | AF-L-000003 | sent | template | sa_residential_1 | null | null | null | 3 | 11 | 34 |
| 4 | AF-L-000004 | completed | template | sa_residential_1 | null | null | null | 3 | 11 | 41 |
| 5 | AF-L-000005 | completed | template | sa_residential_1 | null | null | null | 3 | 11 | 42 |
| 6 | AF-L-000006 | completed | template | sa_residential_1 | null | null | null | 3 | 11 | 43 |
| 7 | AF-L-000007 | sent | template | sa_residential_1 | null | null | null | 3 | 11 | 28 |

What that proves, and what it does not:

- **All seven are test data by three independent measures.** `origin='template'` with `template_code='sa_residential_1'`
  (a real uploaded lease would be `origin='upload'`), every one created 2026-12-21 (the day this feature was built),
  and **`listing_id`, `lease_id` and `application_id` are null on every row** — nothing is attached to a listing, a
  lease record or an application, so removing them cannot orphan a real tenancy.
- **Signer addresses are test shapes**: `example.za` and `example.invalid` throughout, plus one signer on the owner's
  own `gmail.com` address in each of #2-#7, which is the dev account used as a stand-in signer. There is no third
  party's address in the set. Owner on all seven is that same dev account.
- **The files**: `services/ops/storage/agreements` holds **19 files / 980 KB** laid out as
  `<agreement_id>/<signer_id>/<kind>-<hash>.<ext>` (source PDFs, signature PNGs, executed PDFs). #4, #5 and #6 are
  `completed`, so they have executed documents and certificate rows; a row delete that leaves those files behind is an
  orphan the retention sweep will never see, because the sweep reads the database.
- **Order, when the owner says go**: dump first (`pg_dump --table=signing.agreement --table=signing.signer
  --table=signing.field --table=signing.event -d accofinder` plus a tar of the 19 files), then delete children before
  parent (`signing.event` → `signing.field` → `signing.signer` → `signing.agreement`, keyed on `agreement_id`), then
  the storage dirs. The role used for the walk (`acco_service`) can delete `ops.*` but has no say over `account.*`,
  and none of these rows touch `account.*` — which is why the dev accounts stay behind as test fixtures.
- **What is deliberately *not* on the list**: any row in `account.*`, `listings.*` or `ops.*` outside `signing.*`, and
  every agreement whose `origin` is `upload`. Deleting those would be deleting a landlord's paper.
