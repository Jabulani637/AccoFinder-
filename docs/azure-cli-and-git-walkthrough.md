# Every command that put AccoFinder on Azure, explained

Written 2026-10-14. This is a transcript-with-annotations, not a plan: it lists the commands that
were actually typed or actually run by a script in this repository, what each flag means in plain
words, and what came back. Where a command failed first and worked second, both are here, because
the failure is the part that teaches.

Two rules hold throughout:

- **No secret value appears in this file.** Wherever a password, token, or SAS string is part of a
  command, it is written as `$AZURE_ACR_PASSWORD`, `'<the admin password>'`, or `$VARIABLE`. The real
  values live in one file, `C:\Users\hp\Desktop\accofinder-azure\secrets.txt`, and the commands read
  them from there instead of typing them.
- **Every "it works" claim below was read back from Azure**, not inferred from a command exiting 0.
  That habit is the single biggest thing this page can teach, so it is called out each time.

A note on honesty, because this file is meant to be trusted later: most commands here were typed at a
keyboard or run by a script in `tools/deploy/`. A few are marked **(reference shape)** — those are the
read-back that *should* follow the step and was not the one used at the time, so do not treat them as
evidence that something was checked. Some commands ran inside GitHub Actions rather than on this PC;
those say so.

The plan this came from — the *why* and the portal click-paths — is `docs/deploy-azure.md`. This file
is the *what you type*.

---

## 1. Reading an Azure CLI command before running it

Every command in this project has the same skeleton:

```
az  <service>  <group>  <action>   <resource identifiers>   <what to set>   <how to answer>
└─┘  └──────┘  └─────┘  └─────┘    └─────────────────────┘   └──────────┘    └──────────┘
CLI   e.g.     e.g.     create/    -g AccoFinder -n acco-web  --settings…     --query… -o…
        webapp   config   set/show
```

Three "how to answer" flags do more work than everything else combined, so learn these first:

| Flag | What it does | Why the walkthrough uses it constantly |
|---|---|---|
| `--query "<JMESPath>"` | Filters the JSON Azure returns, server-side-of-the-CLI. `linuxFxVersion` picks one field; `[].name` picks a name from every item in a list; `[?name=='X'].value` picks one item by condition. | Turns a 200-line dump into the one line that proves the operation. A write followed by a read-back `--query` is what separates "the command succeeded" from "the setting is actually there." |
| `-o tsv` / `-o table` / `-o json` | Output format. `tsv` is bare values — the only one you can put in a shell variable or pipe to `grep`. `table` is for a human. `json` is for a script that needs structure. | `-o tsv` is what makes the scripts composable: `ACR_PASS="$(az acr credential show … -o tsv)"` works because tsv has no quotes, headers, or decoration to strip. |
| `--output none` | Run the command, return no body. | Used for writes where the *response* is meaningless and the read-back is the proof. Keeps logs readable. |

Resource identifiers, the other half:

| Flag | Meaning |
|---|---|
| `-g` / `--resource-group` | Which group of resources. Everything in this project is in `AccoFinder`. |
| `-n` / `--name` | The resource's name — but **which** resource depends on the command. `-n` on `az webapp` is the app; `-n` on `az storage container` is the container. This is the most common cause of the "unknown name" errors in §9. |
| `-p` / `--plan` | The App Service plan the app sits on. |
| `-r` / `--runtime` | The stack string, e.g. `'NODE|24-lts'`. The pipe must be inside quotes or the shell reads it as a pipe to another program. |
| `--id` | On `az ad …` commands this is an Entra **object id**, not a name. On `az ad sp show` it also accepts an *appId*. Mixing the two up is §9's second gotcha. |

### 1.1 The two things to fix before typing any `az` command on this machine

**PATH.** Azure CLI installs as a Windows program that Git Bash does not know about. Without this
line every `az` invocation answers `az: command not found`:

```bash
export PATH="$PATH:/c/Program Files/Microsoft SDKs/Azure/CLI2/wbin"
```

The `wbin` directory (not the install root) is the one holding `az.exe`. Note the space inside the
path — that is why it is quoted, and why a script that forgets to quote it "works until it doesn't."

**MSYS path translation.** Git Bash silently rewrites any argument that starts with `/` into a
Windows path, because it thinks it is being helpful about POSIX paths. So:

```bash
az webapp config appsettings set -g AccoFinder -n acco-account \
  --settings CF_DB_SSLROOTCERT=/etc/ssl/certs/ca-certificates.crt      # WRONG, and it is accepted
```

Azure stores `C:/Program Files/Git/etc/ssl/certs/ca-certificates.crt` — a path that exists only on
your laptop, never inside the Linux container. The command returns success. This cost one restart and
about ten minutes of staring at `database":"unreachable"`. The fix is one environment variable in
front of the command, which tells MSYS to leave the arguments alone:

```bash
MSYS_NO_PATHCONV=1 az webapp config appsettings set -g AccoFinder -n acco-account \
  --settings CF_DB_SSLROOTCERT=/etc/ssl/certs/ca-certificates.crt --output none
```

`tools/deploy/make-settings-plan.mjs` now emits that prefix on every `set`, and
`Desktop/accofinder-azure/apply-settings.sh` carries it. **Any other argument starting with a slash
has the same problem** — `/subscriptions/...` URLs in `az rest` included.

---

## 2. Stage 1–2: check what exists, then make the plan

The resource group already existed (you created it), so the first command was a *read*, not a create.
This is worth making a habit: confirm the shape of what you were given before adding to it.

```bash
az group show --name AccoFinder --query "{name:name, location:location}" -o table
# Name        Location
# AccoFinder  southafricanorth
```

`--query "{name:name, location:location}"` is a JMESPath *object constructor*: it builds a small
object out of the big one Azure returns. `name:name` means "call the field `name`, take it from the
field `name`".

Then the plan — one plan is one billable VM, and all nine apps share it:

```bash
az appservice plan create \
  --name acco-basic \
  --resource-group AccoFinder \
  --location southafricanorth \
  --is-linux \
  --sku B1
```

| Flag | Why it is here |
|---|---|
| `--is-linux` | Not a preference. Without it the plan is Windows, and a Windows plan **refuses** a Linux app later, with an error that talks about the app, not the plan. `NODE|24-lts` and `PHP|8.3` on this project are the Linux stacks. |
| `--sku B1` | The size you chose. One vCPU, 1.75 GiB RAM, ≈ $13–14/month. `B1ms` (with an `s`) is a *different, older* tier — do not "fix" this by adding the `s`. |
| `--location southafricanorth` | Must match the group's region. A plan in another region than its group is accepted by some tools and breaks others. |

Read back, and note the property names differ between services **(reference shape** — at the time the
plan was confirmed by eye in the portal**)**:

```bash
az appservice plan list -g AccoFinder \
  --query "[].{name:name, sku:sku.name, workers:sku.capacity, os:reserved}" -o table
```

`reserved` is the historical Azure name for "this is a Linux plan" (`false` = Linux). It is one of
several property names in this API that do not mean what they say.

---

## 3. Stage 3: PostgreSQL, where three flags did not exist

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

Three corrections, each learned from a rejection:

1. **`--database-name` is not a flag on `create`.** This CLI answers *"The --database-name argument
   can only be used when --node-count is present, as it only applies to elastic clusters"* and
   creates nothing. The database is the second command, and there the flag is `--name`.
2. **`--high-availability` is unrecognised** and unnecessary — the server comes up with
   `highAvailability.mode: Disabled`, which is what a single-instance personal deploy wants.
3. **It is `--sku-name`, not `--sku`,** and the value is the service's own casing: `Standard_B1ms`.
   `--tier Burstable` goes alongside it; the tier picks the family, the sku-name picks the size.

A fourth, on the second command, because its error message is unusually easy to mistype past: on
`db create` the resource flag is `--name`, and `-n` **is** accepted as its abbreviation — what is not
accepted is omitting it, and the CLI then helpfully prints its own examples, which look like a
different command shape than the one you wrote.

And a fifth that is not a flag problem at all. The server create finished and *still* exited 1:

```
WARNING: Creating PostgreSQL Server 'acco-postgres' in group 'AccoFinder'...
ERROR: Table output unavailable. Use the --query option to specify an appropriate query. Use --debug for more info.
create exit=1
```

`az postgres flexible-server create` cannot render plain `-o table`. The server was created; the exit
code said it wasn't. **This is the whole argument for read-backs in one log line** — the creation is
carried by the CLI's own warnings and by every later connection to
`acco-postgres.postgres.database.azure.com`, not by an exit code that lied.

`--public-access <YOUR-PUBLIC-IP>` is what lets your laptop connect at all. It is a firewall rule
created during provisioning, and the reason the value is your IP rather than `0.0.0.0.0`: that form is
the tempting one and it says "the whole internet may try to authenticate". Note also that in Cloud
Shell `curl ifconfig.me` returns Cloud Shell's IP, not yours — the address that matters is the one the
browser's "what is my ip" shows on the machine that will run the schema apply.

Read back what the server actually is **(reference shape** — at the time the FQDN was taken from the
server's Overview page, as the plan's Stage 3.1 step 3 says**)**:

```bash
az postgres flexible-server show -g AccoFinder --name acco-postgres \
  --query "{fqdn:fullyQualifiedDomainName, sku:sku.name, storage:storageSizeInGB, ssl:sslEnforcement, ha:highAvailability}" -o json
```

`fullyQualifiedDomainName` is the value every later stage needs. `sslEnforcement` is the one worth
confirming rather than assuming, and it got confirmed by an accident of chronology: §10.6's
`rotate-db-password.mjs --check` connects with Node's `rejectUnauthorized: true`, and it connected
successfully — which is only possible if Azure served a certificate chain the Mozilla root store
trusted. A TLS handshake that verifies is a stronger statement than a parameter reading `Enabled`.

The FQDN also carries a trap worth writing down here: the admin login on Flexible Server is
`acco_admin`, **not** `acco_admin@acco-postgres`. The `user@server` form belongs to the retired Single
Server product, and using it fails authentication in a way that looks exactly like a wrong password.

The connection ceiling — the number nine services compete for — was read **in SQL, not in the CLI**,
because the CLI's parameter command was not used:

```sql
SHOW max_connections;
```

run in the portal's Query editor as `acco_admin`. The answer, ~50 on a Burstable B1MS, is what made the
pool sizes in the plan real: `CF_DB_POOL_MAX` was set to 3–4 per app (total 26) instead of the dev
defaults (52), leaving room for `acco-account`'s per-request PDO connection and this laptop.
**(reference shape** for the CLI equivalent, which would be `az postgres flexible-server parameter get
-g AccoFinder --server-name acco-postgres --database-name accofinder --name max_connections --query value -o tsv`;
changing that parameter asks for a server restart, which is why it was decided once rather than
nudged**)**:

---

## 4. Stage 3.4: schema and roles, without a password on a command line

Nothing in this section is `az`. That is deliberate: `az` cannot apply a SQL file, and putting a
password in a command line puts it in shell history. The tool is
`C:\Users\hp\Desktop\ACCOFINDER\tools\db-apply.js`, driven by a wrapper that sources the secrets file:

```bash
bash tools/deploy/apply-schema.sh acco-postgres.postgres.database.azure.com accofinder
```

which is the password-free form of:

```powershell
$env:CF_DB_HOST="acco-postgres.postgres.database.azure.com"
$env:CF_DB_PORT="5432"
$env:CF_DB_NAME="accofinder"
$env:CF_MIGRATE_DB_USER="acco_admin"
$env:CF_MIGRATE_DB_PASSWORD="<the admin password>"
$env:CF_OWNER_DB_PASSWORD="<the acco_owner password>"
$env:CF_SERVICE_DB_PASSWORD="<the acco_service password>"
node tools/db-apply.js --allow-remote --bootstrap
node tools/db-apply.js --allow-remote --create-schemas \
  --schema account,listings,applications,chat,maintenance,staff,platform,payments,notify
node tools/db-apply.js --allow-remote --check \
  --schema account,listings,applications,chat,maintenance,staff,platform,payments,notify
```

Why each flag:

| Flag | Meaning |
|---|---|
| `--allow-remote` | The tool refuses any host that is not `127.0.0.1` without it. It exists so a mistaken run cannot wipe a production schema while you meant to touch your dev database. |
| `--bootstrap` | Create the two service roles (`acco_owner`, `acco_service`). Never prints their passwords; leaves an existing role alone, so it is safe to re-run. |
| `--create-schemas` | Create the nine schemas. Needed on a brand-new server, and refused on an existing one unless the login is the admin. |
| `--check` | Apply nothing; report what is missing. The clean answer on this server was `0 statement(s) not yet applied` across 51 tables and two views. |
| `--schema a,b,c` | Which schemas you are talking about. The list is the nine service namespaces. |

`--check` after `--create-schemas` is the pattern to copy: **an apply followed by an inventory is a
proof; an apply followed by "it printed no error" is a hope.**

---

## 5. Stage 4: Blob storage, and a SAS you can revoke

The storage account and the registry were created in the same pass. The account is `accofinderstore`
(globally unique, lowercase) and the container is `accophotos`. What the create returned, kept in
`Desktop/accofinder-azure/create-storage.log`, is worth reading as a checklist of the four decisions
that matter on this resource:

```
AccessTier    AllowBlobPublicAccess    CreationTime                 EnableHttpsTrafficOnly  Kind       Location          MinimumTlsVersion  Name             ProvisioningState  StatusOfPrimary
Hot           True                     2026-10-14T06:58:56+00:00    True                    StorageV2  southafricanorth  TLS1_2             accofinderstore  Succeeded          available
```

| Field | Why it is that value |
|---|---|
| `Kind: StorageV2` | General-purpose v2 — the cheap tier for blobs. v1 costs more per GiB for no feature this app uses. |
| `AccessTier: Hot` | Photos are read often. Cool would charge to read them back. |
| `AllowBlobPublicAccess: True` | The one that is easy to get backwards. Listing photos are public on the website; if this is false, every `<img>` needs a signed URL and `services/portal` does not make signed URLs. |
| `MinimumTlsVersion: TLS1_2`, `EnableHttpsTrafficOnly: True` | Refuse TLS 1.0/1.1 and refuse plain http, at the storage layer as well as the app layer. |

The container and its credential are CLI:

```bash
CS="$(az storage account show-connection-string -g AccoFinder -n accofinderstore -o tsv)"
export AZURE_STORAGE_CONNECTION_STRING="$CS"

az storage container create -n accophotos --public-access blob --output table
```

| Flag | Meaning |
|---|---|
| `show-connection-string` | One string containing the account name and an account key. It is a *full-access secret*, which is why it goes straight into a variable and never onto the screen. |
| `AZURE_STORAGE_CONNECTION_STRING` | The environment variable every `az storage …` command reads for its credentials. Setting it once means no command in this section carries a key. |
| `--public-access blob` | Anonymous **read** of individual blobs, no listing. This is what lets a `<img src>` on the site work without the app signing URLs. The level matters: `container` would also let a stranger list every photo you hold. |

Then the revocable credential. A container SAS signed directly is valid until it expires; a SAS
signed against a **stored access policy** stops working the moment you delete or edit that policy:

```bash
az storage container policy create \
  --container-name accophotos --name accofinder-rw \
  --start "<one hour ago, UTC>" --expiry "<two years out, UTC>" \
  --permissions rcwd --auth-mode key

az storage container generate-sas \
  --account-name accofinderstore \
  --name accophotos \
  --permissions rcwd \
  --policy-name accofinder-rw \
  --https-only \
  --auth-mode key \
  --output tsv
```

| Flag | Meaning |
|---|---|
| `--permissions rcwd` | read, create, write, delete. `l` (list) is deliberately absent — adding it would let the token browse the whole container. |
| `--policy-name` | Bind to the stored policy so the window and permissions come from it and revocation is one command. |
| `--https-only` | Pins `spr=https` in the token. Free, since the app's base URL is https anyway. |
| `--auth-mode key` | Sign with the account key. The alternative (a delegated Azure AD entry) is not what a plain REST client in `services/portal` can use. |

Four flag names here are not guessable on `az` 2.91, and all four were learned from an error: there is
no `az storage container sas create` (it says "'sas' is misspelled or not recognized"), the container
is `--name` on `generate-sas` but `--container-name` on `policy create`, the policy is `--policy-name`,
and `--services`/`--resource-types` belong to *blob* service SAS and do not exist on container SAS at
all (a container SAS is always `sr=c`).

The output is a credential. It goes **quoted** into the secrets file:

```
CF_AZURE_BLOB_SAS='<the sv=… string>'
```

The quotes are load-bearing: a SAS is a query string, so it is full of `&`, and bash reads an
unquoted `KEY=sv=…&sp=rcwd&…` as "assign the first piece, background it, then run `sp=rcwd`." The
error you get is `CF_AZURE_BLOB_SAS: unbound variable`, which describes nothing about the real cause.

`tools/deploy/create-photo-container.sh` does all of the above, writes the quoted line into
`secrets.txt`, and closes with the read-back:

```bash
az storage container show -n accophotos --query "properties.publicAccess" -o tsv   # must say blob
az storage container policy list -n accophotos --query "[].id" -o tsv             # must say accofinder-rw
```

---

## 6. Stage 6.7: the registry, which exists so a container can *restart*

```bash
az acr create --name accoacr --resource-group AccoFinder \
  --location southafricanorth --sku Basic --admin-enabled true
```

`--admin-enabled true` is the flag people expect to be called `--admin-user-enabled`. It is not, and
the CLI's rejection names a *different* parameter than the one you typed, which makes it easy to retry
wrongly. The proof is still in the log, right under the storage account's success:

```
ERROR: unrecognized arguments: --admin-user-enabled true
acr exit=2
```

Admin is what the app service pulls its image with — the three `DOCKER_REGISTRY_SERVER_*` settings read
it at every container start.

```bash
az acr credential show --name accoacr --query "userName" -o tsv
az acr credential show --name accoacr --query "passwords[0].value" -o tsv   # prints a secret; scripts capture it
```

`passwords[0].value` is JMESPath indexing: the answer is an array of two keys and you want the first.
The two scripts in this project capture that output into a variable and append it to `secrets.txt`,
so it never lands on the screen.

One important "did not work":

```bash
az acr build --registry accoacr --image acco-account:smoke .
```

This was the cheapest way to prove the image builds in Azure rather than on a laptop. On this
subscription it is refused. So the build moved into CI (`account.yml` builds and pushes the image as a
normal step), which is the better answer anyway: it means the image the production app runs is built
by the same pipeline that deploys it, not by a human remembering to run a command.

Read back that the registry is real and has content — both of these run **inside the account pipeline**
(`.github/workflows/account.yml`), not on this PC, which is the point: the deploy proves its own
preconditions rather than trusting a human to have checked:

```bash
az acr repository show-tags --name accoacr --repository acco-account --output table
az acr show --name accoacr --query loginServer -o tsv
```

The first command is the one that tells you CI actually pushed: the tags are commit SHAs, so seeing
`5489876…` in that list is proof of *which* commit is available to run, not just that something is.

---

## 7. Stage 6: nine apps, one command each and one read-back for all

Run as `tools/deploy/create-apps.sh`, which is idempotent — re-running reports each existing app and
skips it. The eight zip apps take three commands each:

```bash
az webapp create -g AccoFinder -n acco-web -p acco-basic -r 'NODE|24-lts' \
  --https-only --min-tls-version 1.2

az webapp config set -g AccoFinder -n acco-web \
  --generic-configurations '{"healthCheckPath":"/api/health"}' \
  --ftps-state FtpsOnly --always-on true --output none

az webapp config appsettings set -g AccoFinder -n acco-web \
  --settings SCM_DO_BUILD_DURING_DEPLOYMENT=true
```

| Flag | Meaning |
|---|---|
| `-r 'NODE|24-lts'` | The runtime stack. Quote it: the pipe is a shell operator. The list of legal strings is `az webapp list-runtimes --os-type linux`. This is how the plan's assumption of Node 20 was corrected to 24 — the CLI said 20 was not offered and 24-lts was Active. |
| `--https-only` | HTTP gets a 301 to HTTPS. `--min-tls-version 1.2` refuses TLS 1.0/1.1. |
| `--generic-configurations` | The escape hatch for App Service settings the CLI has no dedicated flag for — here the JSON blob the platform reads for its own health probe. The health probe matters: a B1 app that sleeps takes ~30 s to wake, and a probe lets the load balancer route only to healthy instances. |
| `--ftps-state FtpsOnly` | FTPS (FTP over TLS) allowed, plain FTP refused. |
| `--always-on` | On a paid plan this keeps the app from idling. True on the five apps users land on, false on the background ones, because it is the setting that most affects a B1's RAM. |
| `--settings K=V` | App settings — the environment variables the process sees. Free-form, space-separated pairs, and the value may contain `=` only as the first separator. |
| `SCM_DO_BUILD_DURING_DEPLOYMENT` | Tells the deployment engine (Kudu/Oryx) to run `npm install`/`npm start` on the app after the zip lands. Without it a Node zip deploys and answers nothing. |

Four corrections, each from a failed command:

- `az webapp exists` **does not exist** (2.91 answers "'exists' is misspelled or not recognized").
  Existence is `az webapp show -g … -n … --query state -o tsv`; a non-empty answer means it is there.
- `--ftps-state` is **not** a `create` flag. It lives on `az webapp config set`, with `--always-on`
  and `--generic-configurations`. You cannot set the health check at creation time at all.
- `az webapp appsettings set` is not a command; it is `az webapp config appsettings set`.
- `config show --query state` returns `None` — `state` is on `az webapp show`, not on `config show`.
  Two different `show` commands, two different property sets.

The ninth app is a container, and its creation is the one place this stage has a **known CLI bug**:

```bash
az webapp create -g AccoFinder -n acco-account -p acco-basic \
  --container-image-name 'accoacr.azurecr.io/acco-account:latest' \
  --container-registry-url "https://accoacr.azurecr.io" \
  --container-registry-user "$AZURE_ACR_USERNAME" \
  --container-registry-password "$AZURE_ACR_PASSWORD" \
  --https-only --min-tls-version 1.2

# `create` writes the host TWICE, producing an image that does not exist:
#   DOCKER|accoacr.azurecr.io/accoacr.azurecr.io/acco-account:latest
# so the config is re-asserted on EVERY run, and read back:
az webapp config container set -g AccoFinder -n acco-account \
  --container-image-name 'accoacr.azurecr.io/acco-account:latest' \
  --container-registry-url "https://accoacr.azurecr.io" \
  --container-registry-user "$AZURE_ACR_USERNAME" \
  --container-registry-password "$AZURE_ACR_PASSWORD" --output none

az webapp config show -g AccoFinder -n acco-account --query linuxFxVersion -o tsv
```

`linuxFxVersion` is the property that says what the app will actually run. For a container app it is
`DOCKER|<image>`; the read-back must contain **one** host. This is why the script asserts the container
config on every pass rather than only on create: a bug in the create path should not be able to survive
a re-run.

`acco-account`'s FTPS is `Disabled`, not `FtpsOnly`, because an image has no docroot to drop files
into — the setting would be an invitation rather than a control.

The read-back for all nine, in one command:

```bash
az webapp list -g AccoFinder --query "[].{name:name, state:state, kind:kind, https:httpsOnly}" -o table
```

`kind` is how you see the publish type (`app` for the eight, `container,linux` for the ninth). All
nine came back `Running`, HTTPS-only, minimum TLS 1.2, health check `/api/health`.

---

## 8. Stage 6.5: the Postgres firewall, where the plan was wrong

The plan said "add acco-web's outbound IP." The measurement said there is no such thing as *the* IP —
it is a **pool of thirteen addresses**, identical across all nine apps:

```bash
az webapp show -g AccoFinder -n acco-web --query outboundIpAddresses -o tsv
# 20.87.229.239,20.87.227.163,20.87.202.151,20.87.230.45,… (13 addresses)
```

A rule for one of them would have let some connections through and refused others at random, because
which address an instance egresses from is not yours to choose. So thirteen single-address rules, one
per address in the union of all nine apps, created by `tools/deploy/add-outbound-rules.sh`:

```bash
az postgres flexible-server firewall-rule create -g AccoFinder --server-name acco-postgres \
  --name "acco-apps-<ip-with-dashes>" --start-ip-address "$ip" --end-ip-address "$ip" --output none

az postgres flexible-server firewall-rule list -g AccoFinder --server-name acco-postgres \
  --query "[].name" -o tsv
```

| Flag | Meaning |
|---|---|
| `--server-name` | The PostgreSQL server. `-n` is *not* accepted for it here. |
| `--name` | The **rule's** name. `--rule-name` is not a flag either. Rule names cannot contain a dot, so the IP is `tr . -`-converted into the name while staying dotted in the address. |
| `--start-ip-address` / `--end-ip-address` | The range. A single address is start = end; there is no CIDR form, which is exactly why there are thirteen rules instead of one `20.87.229.224/27`. |

Result: 14 rules on `acco-postgres` — the 13 app addresses plus the Cloud Shell address the schema
apply used. **Re-run this script after any tier or instance-count change**: the pool belongs to the
plan, and a scale change can hand the apps different addresses. The failure mode is intermittent
database timeouts, which is the worst kind to debug.

---

## 9. Stage 7.1: the OIDC identity — three CLI shapes that cost real time

Publish profiles were tried first and are the reason this section exists:

```bash
az webapp deployment list-publishing-credentials -g AccoFinder -n acco-web --query "[userName,password]" -o tsv
# REDACTED   REDACTED
```

`REDACTED` is the literal value, from three different ARM api-versions, because SCM basic auth is
disabled on these apps and that endpoint only fills in real values when it is enabled. A publish
profile built from that output has a password field reading `REDACTED` and fails at Kudu with `401`
and no diagnosis. The answer was OIDC: a *trust* rather than a secret.

```bash
az ad app create --display-name accofinder-deploy --query "{o:id,a:appId}" -o tsv
```

| Flag | Meaning |
|---|---|
| `--display-name` | The only name needed. An app registration has no URL for a single-operator deploy, so no other flags. |
| `--query "{o:id,a:appId}"` | Project **both** ids onto one tab-separated line. The trap: `[objectId,appId]` returns `None` and then the app id **on two lines**, so `cut -f1`/`cut -f2` silently gives you a federation attached to nothing. There is no `objectId` field in this CLI version; the object id is in `id`. |

Two ids matter and they are not interchangeable:

- **appId / client id** (`52529c60-…`) — what GitHub Actions names when it asks for a token.
- **object id** (`3c3a1954-…`) — what Entra's Graph commands take, and what federated credentials
  hang off.

```bash
az ad sp show --id "$APP_ID" --query id -o tsv || az ad sp create --id "$APP_ID" --query id -o tsv
```

`az ad sp create` is **not idempotent**: re-running it for an app that already has a principal answers
*"the service principal name <appId> is already in use"*. Hence the `show || create` shape. The
service principal (`8f1ecf21-…`) is the local copy of the identity in your subscription, and **roles
attach to it, not to the app registration** — assigning a role to the app id produces an assignment
no token can ever use.

Federated credentials, which are the actual credential:

```bash
az ad app federated-credential list --id "$APP_OBJECT_ID" --query "[].{id:id,subject:subject}" -o table

az ad app federated-credential create --id "$APP_OBJECT_ID" --parameters '{
  "displayName": "github-deploy-production",
  "issuer": "https://token.actions.githubusercontent.com",
  "subject": "repo:Jabulani637@261686475/AccoFinder-@1417730331:environment:production",
  "audiences": ["api://AzureADTokenExchange"]
}'

az ad app federated-credential delete --id "$APP_OBJECT_ID" --federated-credential-id "<id>"
```

| Field / flag | Meaning |
|---|---|
| `issuer` | Who is allowed to sign the token GitHub mints. Fixed value for Actions. |
| `subject` | The exact claim the token must carry. This is the whole security model: it names your repo, and either its `production` environment or `refs/heads/main`, so a fork or one of your other repositories produces a token this trust will not accept. |
| `audiences` | What the token is for. `api://AzureADTokenExchange` is the fixed value for Azure. |
| `--federated-credential-id` | The flag for `delete`. `--credential-id` is not a flag, `--parameters` is not accepted on delete, and `--yes` does not exist. |

The subject is where the biggest lesson lives. Since 15 July 2026 GitHub signs tokens for any
repository created, renamed, or transferred on or after that date with a subject carrying the
**numeric** owner and repo ids (`repo:<owner>@<owner_id>/<repo>@<repo_id>:…`) so a later repository
inheriting the same name cannot steal the trust. This repo was created in that window, so the
name-only subjects — written from older documentation — could never match:

```
AADSTS700213: No matching federated identity record found for presented assertion subject
  'repo:Jabulani637@261686475/AccoFinder-@1417730331:environment:production'
```

The error is a gift: it *prints the subject that was asked for*. The numbers came from two read-only
API calls (`GET /repos/Jabulani637/AccoFinder-` for `.id`, `GET /users/Jabulani637` for `.id`). After
adding the immutable pair, the two dead name-only credentials were deleted by id, and a
`workflow_dispatch` immediately afterwards went green through `azure/login` — which is the difference
between "the list looks right" and "the surviving pair is provably usable."

Role assignments, where the documented command does not work on this subscription:

```bash
az role assignment create --assignee … --scope … --role …
# ERROR: (MissingSubscription) The request did not have a subscription or a valid tenant level resource provider.
```

Active subscription, correct ids, `--subscription` passed explicitly — still fails. Listing fails the
same way. Both work through ARM directly, and that is what the script uses:

```bash
az rest --method get --url "/subscriptions/$SUB/providers/Microsoft.Authorization/roleAssignments?\$filter=principalId%20eq%20'$SP_ID'&api-version=2022-04-01"

az rest --method put \
  --url "/subscriptions/$SUB/resourceGroups/AccoFinder/providers/Microsoft.Authorization/roleAssignments/<a fresh uuid>?api-version=2022-04-01" \
  --body '{"properties":{"roleDefinitionId":"/subscriptions/$SUB/providers/Microsoft.Authorization/roleDefinitions/b24988ac-6180-42a0-ab88-20f7382dd24c","principalId":"'"$SP_ID"'"}}'
```

| Piece | Meaning |
|---|---|
| `az rest` | Call ARM yourself: `--method`, `--url`, `--body`. The escape hatch for every gap between the CLI's surface and the platform's. |
| `?\$filter=` | The `$` must be escaped inside double quotes or bash eats `$filter` as an empty variable. |
| `%20eq%20` | URL-encoded spaces, required in the filter. |
| `api-version=2022-04-01` | Not decoration. The role assignment API changes shape by version, and a resource URI without one is rejected. |
| a **fresh uuid** | Role assignment ids are client-generated: you name the assignment, so re-PUTting the same uuid is an idempotent update and a new one is a new grant. `uuidgen`, or a node one-liner. |
| `roleDefinitions/<uuid>` | Role definitions are **uuid-only** — you cannot pass `Contributor`. Get them from `az role definition list --name Contributor --query "[].id" -o tsv`, resolved on this subscription rather than remembered. |

Two roles, and each is a decision:

| Role | Scope | Why |
|---|---|---|
| **Contributor** | resource group `AccoFinder` | Enough to redeploy a web app and read its settings. Deliberately **not** Owner: a build that can assign IAM can grant itself anything. |
| **AcrPush** | the registry `accoacr` | The registry's *data plane* is separate from its control plane. Contributor on a registry lets you manage the registry object; it does **not** let you push a repository. Without this, `acco-account` authenticates and is then denied. |

And the last two identity commands, which are easy to forget and hard to debug:

```bash
az account show --query tenantId -o tsv     # GitHub needs AZURE_TENANT_ID, and guessing it is a 400
az ad app list --query "[?displayName=='accofinder-deploy'].{o:id,a:appId}" -o tsv
```

`[?displayName=='X']` is a JMESPath **filter**, and it is how `setup-oidc.sh` stays idempotent: it
asks "does this already exist?" before creating, so running the script twice says "already trusted"
instead of making a second identity.

---

## 10. Operating a live app: the commands that fixed the first deploy

This is the section for the day something is wrong. All of these ran today, in this order, against
`acco-account`.

### 10.1 Is it up, and is the DB reachable?

```bash
curl -sS -o /dev/null -w '%{http_code}\n' https://acco-account.azurewebsites.net/api/health
curl -sS https://acco-account.azurewebsites.net/api/health
# {"status":"degraded","service":"account","env":"production","database":"unreachable"}
```

`-sS` = silent but show errors. `-o /dev/null -w '%{http_code}'` = throw the body away, print only the
status, which is the shape you want inside a poll loop.

**HTTP 000 means no response at all** — for about the first minute after a container deploy it is the
image still being pulled, not an outage. Poll; do not roll back. On the zip apps the equivalent is the
platform placeholder: `/` returns Azure's own welcome page and `/api/health` returns 404 `Cannot GET
/api/health` for one to three minutes while Oryx runs `npm install` and `npm start`. Both windows mean
the same rule: **a deploy is not verifiable until the process has started.**

### 10.2 What is the app actually running?

```bash
az webapp config show -g AccoFinder -n acco-account --query "{fx:linuxFxVersion,ftps:ftpsState}" -o json
az webapp show -g AccoFinder -n acco-account \
  --query "{name:name,state:state,httpsOnly:httpsOnly,host:defaultHostName}" -o json
```

`linuxFxVersion` answered `DOCKER|accoacr.azurecr.io/acco-account:012b31785b24213aa5f54068615db1ebf69c4d52`
— a full commit SHA, which is exactly the answer to "is the fix I just pushed actually live?" The
pipeline pins the tag to the commit, so this one read-back tells you the deployed version and the
commit identity at once.

### 10.3 Read one setting, set one, delete one

```bash
MSYS_NO_PATHCONV=1 az webapp config appsettings set -g AccoFinder -n acco-account \
  --settings CF_DB_SSLROOTCERT=/etc/ssl/certs/ca-certificates.crt --output none

az webapp config appsettings list -g AccoFinder -n acco-account \
  --query "[?name=='CF_DB_SSLROOTCERT'].value" -o tsv

az webapp config appsettings delete -g AccoFinder -n acco-account --setting-names PGSSLROOTCERT
```

Three flag names that are not what you would guess: it is `--setting-names` on delete (not
`--settings`, and not a positional), and `appsettings delete` **rejects `--yes`** — it has no
confirmation prompt to skip.

The middle command is the habit to keep. Today it returned
`C:/Program Files/Git/etc/ssl/certs/ca-certificates.crt` — the MSYS mangling from §1.1, caught by
reading the value back rather than by trusting the exit code. The error message that eventually named
it came from PHP, inside the container, quoting the path it had been given.

### 10.4 Make it take effect, and watch it start

```bash
az webapp restart -g AccoFinder -n acco-account

az webapp log config -g AccoFinder -n acco-account \
  --application-logging filesystem --docker-container-logging filesystem --output none
az webapp log tail -g AccoFinder -n acco-account
```

App Service settings do not all apply to a running process; `restart` is how an app setting becomes
real. `az webapp log tail` streams, and `--application-logging filesystem` is what turns the stream
on — by default App Service discards app logs. `docker-container-logging` is the container equivalent
and is the flag that makes a PHP or container app diagnosable at all.

Restarting `acco-account` **while `log tail` was open** was the deliberate proof for the trust-anchor
fix: four apache startup signatures after the restart, `/api/health` answering `database":"ok"`, and
`grep -ci 'root certificate'` = 0 over that stream. That is the measurement saying the fix lives in the
code, not in a stray environment variable — and the distinction matters, because a new app created from
`apply-settings.sh` would otherwise inherit a setting that only exists on one app by accident.

### 10.5 The proof of the health contract, in the natural experiment

After the password rotation, the app still held the old password for one minute. In that window:

```
GET /api/health  -> 503 {"status":"degraded","service":"account","env":"production","database":"unreachable"}
GET /login       -> 200, 6 027 bytes, no stack trace
```

Before the fix in commit `012b317`, the same state produced an empty 500 on **every** route and wrote
the live database password into the platform log once per health probe — because PHP prints the
arguments of every frame in an uncaught trace, and frame #0 was
`PDO::__construct(dsn, user, password)`. That is the argument for `az webapp log tail` being a
read-back rather than a debugging afterthought: the log is where a leak shows up, and where its fix
gets proven.

### 10.6 Rotating a credential without ever displaying it

```bash
node tools/deploy/rotate-db-password.mjs --check
node tools/deploy/rotate-db-password.mjs --probe
node tools/deploy/rotate-db-password.mjs --rotate acco_owner
bash "$USERPROFILE/Desktop/accofinder-azure/apply-settings.sh"
az webapp restart --name acco-account --resource-group AccoFinder
node tools/deploy/rotate-db-password.mjs --check
```

| Flag | What it does, and why it is separate |
|---|---|
| `--check` | Connect as all three identities using the values in `secrets.txt`. Prints `ok`/`failed` per identity, never a value. Run it **before** rotating: the expected one red line is what proves the tool can see the difference. |
| `--probe` | Create a throwaway role, `ALTER ROLE` its password, connect with the new one, drop it. This proves the admin is permitted to change role passwords on Azure's flexible server *without* touching a credential anything uses. |
| `--rotate <role>` | Set that role's password to whatever `secrets.txt` holds, then reconnect as that role to prove it. Output: `ALTER ROLE acco_owner done (value not printed)`. |

The order is the lesson: `--probe` before `--rotate`, and `--check` on both sides of it. A rotation
procedure that cannot say which of its three identities is stale is a rotation you have to guess at.

### 10.7 The generated-settings round trip

```bash
node tools/deploy/make-settings-plan.mjs --check
node tools/deploy/make-settings-plan.mjs --write --db-host acco-postgres.postgres.database.azure.com
bash "$USERPROFILE/Desktop/accofinder-azure/apply-settings.sh"
```

`--check` is a two-way audit, not a spell-checker: every key the map writes is checked against the
service's source, and every key the source reads with a loopback or `.test` fallback is checked
against the map — the second direction is what caught `CF_OPS` (staff), `CF_OPS_WEB_URL` (portal)
and `CF_PROVIDER_INTERNAL` (ops), reads the old check could not see because each carries a code
default and so never fails a key-name spell-check. Exit 1 with findings means do not write or apply.
`--write` refuses to emit while findings stand, unless `--force` says the operator has read them.
`--write` emits the `apply-settings.sh` that lives on the Desktop. **A fix in a generator fixes nothing until the generated file is regenerated and re-applied:**
today the `MSYS_NO_PATHCONV=1` line went into the generator, and the Desktop copy kept mangling paths
until it was re-emitted and re-run.

---

## 11. The GitHub side, without the `gh` CLI

No `gh` on this machine, and installing one was not needed: the git credential this PC already stores
mints an API token. The token is read into memory, never printed.

```bash
printf 'protocol=https\nhost=github.com\n\n' | git credential fill
# the `password=` line is the token — scripts capture it, humans do not read it
```

### 11.1 Repository Variables: POST creates, PATCH updates, PUT does not exist

```
POST  https://api.github.com/repos/Jabulani637/AccoFinder-/actions/variables            -> 201
PATCH https://api.github.com/repos/Jabulani637/AccoFinder-/actions/variables/{name}     -> 204
GET   https://api.github.com/repos/Jabulani637/AccoFinder-/actions/variables/{name}     -> 200 + body
```

| Header | Why |
|---|---|
| `Accept: application/vnd.github+json` | The media type; without it some endpoints answer a different schema. |
| `X-GitHub-Api-Version: 2022-11-28` | Actions' API is versioned independently of the URL. |

`PUT` returns **404 even when the variable exists**. A script that reads 404 as "not created yet" then
POSTs and is told `409 Already exists`, and an operator who re-runs a create blindly has no idea what
state they are in. Also: create and update answer **201 and 204 with no body**, which means a
successful call and a silent no-op are indistinguishable — hence `Desktop/accofinder-azure/set-var.mjs`
does POST-then-PATCH and then GETs the value back:

```
PATCH MAPS_DEPLOY -> HTTP 204; read back "MAPS_DEPLOY" = "true" (updated …)
```

The five variables set so far, all reads of `GET /actions/variables`: `ACCOUNT_DEPLOY`, `MAPS_DEPLOY`,
`AZURE_CLIENT_ID`, `AZURE_SUBSCRIPTION_ID`, `AZURE_TENANT_ID`. These are **Variables, not Secrets**:
identifiers of an app registration and the literal string `true`. The credential that matters is the
federation in Azure, which never touches GitHub.

### 11.2 Starting a deploy by hand, and reading what happened

```
POST /repos/{repo}/actions/workflows/account.yml/dispatches   -> 204
GET  /repos/{repo}/actions/runs?per_page=20                   -> the run list
GET  /repos/{repo}/actions/runs/{id}/logs                     -> a ZIP of every job's log
GET  /repos/{repo}/actions/runs/{id}/jobs                     -> per-step status
```

Two shapes that produced false readings:

- `dispatches` answers **204 with no body** — you cannot learn the run id from the call that started
  it. Ask for the run list instead.
- A per-job log URL (`/runs/{id}/jobs/{job}/logs`) **404s**. The working form is the whole-run ZIP at
  `/runs/{id}/logs`, unzipped locally:

```powershell
Expand-Archive -Path run-38559739596.zip -DestinationPath run-38559739596 -Force
```

then read the per-job files inside. That is how the failure in §12.3 was found: the deploy job's own
log, not the red X on the page.

Note also that `on.push.paths` in all nine workflows is
`services/<x>/**`, `shared/**`, `Dockerfile*`, `.dockerignore`, `.github/workflows/**`. A push that
touches only `docs/**` or `tools/**` triggers **nothing** — which is why this file can be committed and
pushed without spinning up nine pipelines.

---

## 12. Git, on the same machine, every step of today

Working directory for all of it: `C:\Users\hp\Desktop\ACCOFINDER`.

### 12.1 Look before you stage

```bash
git status --porcelain
git diff --stat
git diff -- services/account/src/Core/Database.php
git log --oneline -12
git show --stat --oneline 012b317
```

| Command | What it is for |
|---|---|
| `status --porcelain` | Machine-readable: one line per file, ` M` unstaged change, `M ` staged, `??` new. ` M services/web/web.err` and ` M services/web/web.out` have been sitting there all day — those are the local dev server's runtime logs, and they are **deliberately never staged**. |
| `diff --stat` | Which files, how many lines. The sanity check that you changed what you meant to. |
| `diff -- <path>` | The actual lines, for the file you are about to commit. |
| `log --oneline -12` | The shape of recent messages, so the next one matches. |
| `show --stat <sha>` | What a commit really contained, as opposed to what its message claims. `012b317` = 7 files, 370 insertions: the code fix, its two CI gates, the rotation tool, the OIDC script, the env sample, and the runbook. |

### 12.2 The gate every push passes through first

```bash
node tools/deploy/scan-staged-secrets.mjs --allow-list
```

`--allow-list` skips the keys that are legitimately blank or are placeholders, and fails on anything
shaped like a live credential. It ran before **every** push today, and every push was clean. The reason
it exists is the reason this whole deploy happened: a password reached a chat window once. A tool that
checks the diff catches that class of mistake at the last point where it is still cheap.

### 12.3 Staging, committing, pushing

```bash
git add services/account/src/Core/Database.php services/account/public/index.php \
        services/account/.env.sample .github/workflows/account.yml \
        tools/deploy/rotate-db-password.mjs tools/deploy/setup-oidc.sh docs/deploy-azure.md
git commit -m "Connect to PostgreSQL lazily so a dead database answers 503 instead of leaking the password"
git push
```

Named files, never `git add -A` or `git add .` — a repo with a dev server writing logs into `services/web/`
and a `.env` per service is a repo where a wildcard stages a credential.

The commit chain from today, in order, with the local time (UTC+2 — the runbook's timelines are UTC):

| Local | SHA | Message, and what it actually fixed |
|---|---|---|
| 12:41 | `285b38b` | Let the secret gate recognise the password key this repository uses — the gate could not see the very thing it was built to stop. |
| 12:41 | `58f7627` | `workflow_dispatch` on the account pipeline, so a deploy can be started by hand and re-run without a fake code change. |
| 13:18 | `012b317` | The lazy `PDO` connect + `Throwable` boundary + two permanent CI gates + `rotate-db-password.mjs` + the immutable-subject OIDC script. This is the image `acco-account` runs. |
| 13:31 | `7a14672` | Record that the trust anchor now lives in the code, not in an environment variable. |
| 13:38 | `a1c1919` | Close out the two leftovers from the first deploy and state why the other eight cannot repeat the failure. |
| 13:51 | `9796dd1` | Rotate `acco_owner`, fix the stale generated settings script, add `workflow_dispatch` to maps. |
| 13:55 | `5489876` | **The git-side lesson of the day.** Add `actions/checkout@v4` to every deploy job. |
| 14:07 | `7cfaff3` | Write §7.7 — the second deploy's findings. |

That 13:55 commit is worth reading closely. The failure was:

```
Can't find 'action.yml', 'action.yaml' or 'Dockerfile' under
'/home/runner/work/AccoFinder-/AccoFinder-/.github/actions/azure-oidc-login'.
Did you forget to run actions/checkout before running your local action?
```

`uses: ./.github/actions/azure-oidc-login` resolves from the **runner's filesystem**, not from the
workflow reference. A deploy job written as "download artefact → log in → push" reads like it needs no
source, so it had no checkout. Eight apps were one variable away from the identical failure, and none
of it was visible while every deploy job was gated off. The commit touched three files
(`_service-node.yml` — which six services inherit — plus `chat.yml` and `maps.yml`) and the message
names the cause rather than the symptom, so the next person reading `git log` learns the rule instead
of the incident.

### 12.4 Commit-message style in this repository

Every message above states **what breaks and why**, not what files moved. The test that produces that
shape: if `git log --oneline` alone cannot tell you whether a deploy is safe to re-run, the message is
too short for its own good. Two lines of body are welcome when the reasoning is non-obvious; a
one-word subject like "fix workflow" is not.

---

## 13. Teardown, and the order that works

```bash
az webapp delete --name acco-account --resource-group AccoFinder   # the container app, first
az webapp delete --name acco-web --resource-group AccoFinder       # …then each zip app
az acr delete --name accoacr --resource-group AccoFinder
az appservice plan delete --name acco-basic --resource-group AccoFinder --yes
az postgres flexible-server delete --name acco-postgres --resource-group AccoFinder --yes
az storage account delete --name accofinderstore --resource-group AccoFinder --yes
az group delete --name AccoFinder --yes --no-wait                  # the lazy, complete version
```

Order matters because a plan refuses deletion while apps reference it. `--yes` exists on `plan delete`
and `group delete` and **not** on `appsettings delete` (§10.3) — confirmation flags are per-command in
this CLI, not global. `--no-wait` returns immediately and deletes in the background; useful because
`group delete` takes minutes and its progress is not interesting.

Also remember the two things `group delete` does **not** remove: the app registration
(`accofinder-deploy`) lives in Entra, outside any resource group, and a DNS zone does too if you ever
create one. The identity is still live and still trusted — retire it deliberately, and only when no
deploy is in flight:

```bash
az ad app delete --id "$APP_OBJECT_ID"     # not run: the identity is in use
```

---

## 14. The gotcha table, all in one place

Everything below was measured on Azure CLI **2.91** against subscription `3d513ca9-eeab-4954-b1fc-dfe9bdbf8a9d`,
on Git Bash on Windows. Most of it is not documented anywhere useful.

| Command you would write | What actually works | The error |
|---|---|---|
| `az webapp exists` | `az webapp show … --query state -o tsv` | `'exists' is misspelled or not recognized` |
| `az webapp appsettings set` | `az webapp config appsettings set` | not a command |
| `az webapp create --ftps-state …` | `az webapp config set --ftps-state …` | unrecognised argument |
| `az webapp config show --query state` | `az webapp show … --query state` | answers `None` |
| `az webapp config appsettings delete … --settings X --yes` | `… --setting-names X` (no `--yes`) | `unrecognized arguments: --yes` |
| `az postgres flexible-server create --database-name` | separate `… db create --name` | "only … when --node-count is present" |
| `az postgres flexible-server create --sku` | `--sku-name Standard_B1ms --tier Burstable` | unrecognised |
| `az postgres … --high-availability` | omit; the server is `Disabled` by default | unrecognised arguments |
| `firewall-rule create -n <server>` | `--server-name <server> --name <rule>` | names a parameter you did not mistype |
| `az storage container sas create` | `az storage container generate-sas` | `'sas' is misspelled or not recognized` |
| `az acr create --admin-user-enabled` | `--admin-enabled true` | rejected, names a different flag |
| `az role assignment create/list` | `az rest --method put/get` on the ARM url | `(MissingSubscription)` |
| `az ad sp create --id <appId>` twice | `az ad sp show --id <appId> --query id` first | "already in use" |
| `--query "[objectId,appId]"` | `--query "{o:id,a:appId}"` | `None` on two lines, silently |
| `az … --settings KEY=/etc/…` | `MSYS_NO_PATHCONV=1 az …` | stores `C:/Program Files/Git/etc/…` |
| `federated-credential delete --credential-id` | `--federated-credential-id` | required argument missing |
| `az acr build` | CI builds and pushes | refused on this subscription |
| `GET /actions/variables/{name}` via `PUT` | `POST` (201) then `PATCH` (204) | `PUT` 404s; blind `POST` 409s |
| `GET /actions/runs/{id}/jobs/{n}/logs` | `GET /actions/runs/{id}/logs` (zip) | 404 |

And the four platform behaviours that are not CLI bugs but cost the same amount of time:

1. **`HTTP 000` for ~60 s after a container deploy** — the image is pulling.
2. **Welcome page + `Cannot GET /api/health` for 1–3 min after a zip deploy** — Oryx is still running
   `npm install`/`npm start`.
3. **`outboundIpAddresses` is a 13-address pool owned by the plan**, not a property of the app.
4. **GitHub OIDC subjects carry numeric repo/owner ids** for any repository created after 15 July 2026.

---

## 15. If you are doing this again, the sequence is

```bash
export PATH="$PATH:/c/Program Files/Microsoft SDKs/Azure/CLI2/wbin"
cd /c/Users/hp/Desktop/ACCOFINDER

az group show --name AccoFinder --query "{n:name,l:location}" -o table   # 1. what exists
# 2. az appservice plan create … --is-linux --sku B1
# 3. az postgres flexible-server create … + db create
bash tools/deploy/apply-schema.sh acco-postgres.postgres.database.azure.com accofinder
# 5. bash tools/deploy/create-photo-container.sh      (blob + policy + SAS into secrets.txt, quoted)
# 6. az acr create … --sku Basic --admin-enabled true
bash tools/deploy/create-apps.sh                       # 7. nine apps + read-back
bash tools/deploy/add-outbound-rules.sh                # 8. the 13-address pool
bash tools/deploy/setup-oidc.sh                        # 9. identity, federation, two roles
bash tools/deploy/make-handover.sh                     #    writes the GitHub checklist
node tools/deploy/make-settings-plan.mjs --write --db-host acco-postgres.postgres.database.azure.com
bash "$USERPROFILE/Desktop/accofinder-azure/apply-settings.sh"          # 10. all app settings
node tools/deploy/rotate-db-password.mjs --check                        #    all three `ok`
# 11. per service: node Desktop/accofinder-azure/set-var.mjs <NAME>_DEPLOY true
#     then a deploy, then: curl the health endpoint until it is ours, then az webapp log tail
```

Each of those scripts ends with its own read-back, so a green run means the state was confirmed rather
than requested. The one thing no script can do for you is step 11: turning on a service's deploy switch
is a decision, and it is yours.
