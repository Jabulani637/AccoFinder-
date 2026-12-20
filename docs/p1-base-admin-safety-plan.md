# P1 · the base administrator — how it reaches production without putting the front door at risk

Written 2026-12-20 at 19:40Z, after the account suite was re-run this hour. This document does not replace
`docs/ops-stage-1-base-account.md` — that is the design and the deploy order. This is the **risk sheet**: the
five ways this could hurt the live system, what already answers each one, what does not, and the gate sequence
that keeps a bug in the base-admin code from becoming an outage on the desk every employee and member signs
through.

Nothing in this file has been deployed.

## 1. What is measured right now

| what | reading | how it was taken |
| --- | --- | --- |
| account auth suite | **63 passed, 0 failed in 145.7 s** (database `accofinder_authtest`, 3,405 queries) | `php -d extension_dir=… -d extension=php_pdo_pgsql.dll -d extension=php_openssl.dll -d extension=php_curl.dll -d memory_limit=512M services/account/tests/run.php` |
| the base-account cases inside it | cases 45–63, all PASS | same run, listed by name below |
| ops console suite | **37 tests, 37 pass, 0 fail, 652 ms** | `node --test --test-concurrency=1 test/platform-account.test.js test/user-admin.test.js` in `services/ops` |
| the bootstrap door on production | `404 not_found` — *"Nothing lives at /api/internal/system-account"* | `POST https://account.accofinder.com/api/internal/system-account` with no secrets, 19:38Z |
| the same door in git | 0 mentions of `system-account` in `HEAD:services/account/src/Core/App.php`, 3 in the working file | `git show HEAD:… \| grep -c` |
| size of the uncommitted change | 18 files, **+2,949 / −21** | `git diff --stat services/ops services/account/src services/account/tests db/schema.sql` |

Two corrections to what was reported earlier, because both change the decision:

- The number in the 2026-12-20 inspection (**52/61**) is out of date. The suite now carries 63 cases and all
  of them pass. The four fixture bugs, the three escaping `PlatformAccountExistsException` paths, the
  `42501` expectation and the `text[]` read-back are fixed.
- The door being 404 in production is not an accident of routing. The route does not exist in any deployed
  commit. So today, nobody — not me, not an attacker, not a mis-typed script — can create the base account.
  The risk window opens only when this code is deployed *and* a bootstrap token is set.

## 2. Your five risks, answered one by one

Each row cites a case that ran twelve minutes ago, not an intention.

**"Employees unable to log in."** The migration adds a column with a default and a trigger; it does not touch
`account.users.password_hash`, and `is_system` is false for every existing row, so every existing sign-in
walks the same branch it walked yesterday. The suite proves the ordinary paths still work on the migrated
shape: 21 *the old password stops working at the moment of the reset*, 22 *logout revokes one session and a
reset revokes every one*, 30 *an approved host signs in with a password, and only the member's own 2FA asks a
code there*, 33/34 the cross-host handoff and the single-factor carry, 48 *the password is hashed with the
service scheme and the account signs in*. **Not yet proven:** that this holds for the rows that actually exist
in production, because the suite builds its schema from `db/schema.sql` and inserts its own users. That is
gap G1 below, and it is the one test I would add before any push.

**"Incorrect permissions."** Covered on both sides of the wire: account case 57 *ordinary employees are
created, suspended and deleted by the same console*, 58 *a staff permission set is assigned and revoked
without waiting for a cache* (the cache part is the one that usually bites), and on the ops side
*a landlord with a host desk cannot open the register at all*, *a staff reviewer may read the register but may
not relabel an account*, *a suspended administrator is stopped by every tier, including the write tier*.

**"Unauthorized access."** 45 *the bootstrap creates one platform account, and no other route can*, 46 *a call
without both secrets is refused, and each refusal names its own cause*, 47 *the second bootstrap attempt is
refused at the door and inside the table*, 60 *an administrator cannot promote themselves into the permanent
account*, 55 *the platform flag cannot be removed, and it cannot be given away*. Two secrets are needed — the
internal service secret and `CF_OPS_BOOTSTRAP_TOKEN` — and the token is not set on any Azure app today, so
even a successful deploy leaves the endpoint unable to do anything.

**"Administrators losing access."** This is the one that deserves the most scepticism, and it is the reason the
work exists: `adminSetRole` used to check only that the new role was a valid word, which meant any signed-in
admin could demote every admin including themselves, with no supported way back in. 61 *the last live
administrator cannot be locked out of the console*, 62 *a bootstrap that dies halfway leaves no platform row
at all*, 63 *a spent recovery code tells a human, and the telling cannot undo the spend*, 52/53/54 the account
cannot be deleted by the service, by SQL or by a cascade, cannot be demoted by an admin action or by an
`UPDATE`, cannot be suspended. 59 *the rollback file runs, and an undone transaction leaves the protection
intact*. The honest limit is in `docs/ops-stage-1-base-account.md` §6 and it does not go away: **there is no
vendor support path back in.** Whoever holds the `acco_owner` database login can drop the trigger. The printed
recovery kit is the way back, not a formality.

**"Problems with existing user accounts."** The migration is one file, one transaction (a failure rolls back
whole), additive, and its rollback exists and is exercised by case 59. Against production-shaped data it is
still unproven — same gap, G1.

## 3. The four things that are not proven yet

**G1 — the rehearsal on a copy of the real data.** The suite proves the shape on fresh rows. It cannot prove
that a table holding months of real accounts, with the role spellings that drifted in, accepts the trigger and
keeps signing in. Azure has a full backup at 2026-12-18T01:20Z and PITR back to 2026-12-12. The rehearsal is:
restore to a **temporary** Postgres server in the same region, point a scratch env at it
(`tools/db-apply.js` resolves the `pg` driver from `services/ops/node_modules`, so no `psql` is needed on this
machine), apply `db/migrations/2026-12-20-base-account.sql`, then sign in over HTTP against a handful of real
pre-existing accounts on that restored copy, and finally run the rollback and re-check. Then delete the server.
This creates an Azure resource and costs a few rand — it needs your approval, and it is the only step here that
touches Azure before the deploy itself.

**G2 — a negative control.** §11Z's lesson. Sixty-three green cases prove nothing until the suite is shown to
be capable of failing for *these* guards: remove the protected-account check in `set_role` and confirm 60 goes
red; drop the trigger from the migration and confirm 52/53/54 go red; unset one of the two secrets and confirm
46 fails on the named cause. Three deliberate breaks, three expected reds, then restore and re-run to green.

**G3 — the peer desks reading the new identity payload.** Account now answers session validation with an extra
field. Nine other desks parse that payload. Before pushing, each desk's identity parser gets read for strict
shape validation (unknown key = reject), because "employees cannot log in" is far more likely to come from a
peer desk refusing a payload it has never seen than from the account service itself. `services/ops` already has
a case for the compatible direction — *the legacy role word still opens the door when a payload carries no
capability list* — which is the right shape; the other eight need the same reading.

**G4 — the base account depends on mail.** Its second factor is an emailed one-time code: SMS is a stub on
Azure (`docs/test-urls.md` §6), passkeys are off (`CF_PASSKEYS_ENABLED=false`) and passkey sign-in answers 501
even when enrolment is on. Mail signing is not finished — the zone has no Brevo DKIM records and DMARC is
`p=none` (P5). So a mail delay or a spam-folder day is a day nobody can reach the back office. Sequencing
consequence: **the code and the migration can land without P5, but the bootstrap ceremony should wait until
DKIM and a real DMARC policy are proven with a delivered message.**

## 4. The gate sequence, one desk per pass

Each stage ends with an observation that only the new code can produce, and a stop condition. Nothing moves to
the next stage while the estate is still in a post-deploy saturation window (§11W: about nine minutes of
cross-desk CPU after a push on the shared B1; the 19:08 sweep had ops and staff at 503 and chat timing out,
and the 19:33 sweep had all ten back to 200/200 on its own).

| stage | action | proof that it landed | stop condition |
| --- | --- | --- | --- |
| 0 | commit the 18 files as a series — account, ops, db+migrations, docs — **without pushing** | `git log` shows one commit per service; scanner says `clean: N file(s) scanned`; no workflow can run because nothing was pushed | any staged file carrying a credential-shaped value |
| 1 | G1 rehearsal, G2 negative control, G3 parser reading | three red/green pairs in the log; eight parser readings written down | any old account that fails to sign in on the restored copy |
| 2 | apply the migration to production (one file, one transaction) | `bash tools/deploy/verify-schema-2026-12-20.sh` from the catalogue, plus a live write that the trigger answers with `42501` | catalogue verification fails twice — do not improvise a second DDL pass |
| 3 | deploy `services/account` | `linuxFxVersion` tag equals the commit sha; `/api/internal/system-account` answers **401/403 instead of 404**; `/login` still 200; a QA member and a QA staff login still succeed | any existing login regresses → revert the pin to the previous tag (stop/start), do not fix forward |
| 4 | deploy `services/ops` | digest read over Kudu for `src/core/IdentityClient.js`; `/admin/users` renders with the base row absent | console error page → revert ops only |
| 5 | set `CF_OPS_BOOTSTRAP_TOKEN` (one App Setting, one desk, its own pass — §11W's thrash) | `az webapp config show` lists the key, and `tools/ops-base.mjs status` reports the door armed | eight desks stop answering within 4 minutes → remove the write and wait |
| 6 | the ceremony: `node tools/ops-base.mjs bootstrap --yes`, confirm by emailed code, print the kit, store it off this machine | runbook §10's proof lines observed in a browser, not asserted by a suite | the confirmation mail does not arrive in 10 minutes → stop, do not run it a second time hoping for luck |
| 7 | remove `CF_OPS_BOOTSTRAP_TOKEN`, and re-verify the door refuses | the endpoint answers 410 `already_bootstrapped` for a fully-signed call, and refuses for an unsigned one | — |

Stage 6 is the point of no casual return: after it the endpoint closes forever and the row is permanent and
undeletable. Everything before it is reversible by design.

## 5. The decisions that are yours, not mine

1. **When to run the ceremony** — now, or after DKIM/DMARC delivery proof (G4). My recommendation: land stages
   0–5 now, hold stage 6 until a test message provably lands in a real inbox.
2. **Who holds the base account, and where the printed kit lives** — one named holder, and a second sealed copy
   held somewhere that is not this machine or this house. There is only one platform account by design; case 47
   proves a second cannot be created.
3. **Who else may use the `acco_owner` SQL path** — it is the only break-glass, and it is also the only way to
   undo the protection. Naming that person and writing the procedure is part of P1, not an afterthought.
4. **Whether stage 0's commits get pushed as a batch or one at a time** — pushing account and ops in one commit
   series would deploy both desks in the same window, which breaks the one-desk-per-pass rule. Recommendation:
   commit all four, then push in the stage order above, waiting for health between them.

## 6. What the gates produced tonight (measured 19:35Z–20:15Z)

### Stage 0 is committed and deliberately not pushed

| commit | area | scanner line at staging |
| --- | --- | --- |
| `403a049` | `db/schema.sql` + both migrations and both rollbacks | `clean: 5 file(s) scanned` |
| `7bad4c9` | `services/account` — the doors, the model, the repositories, 1,527 lines of cases | `clean: 13 file(s) scanned` |
| `5f7967e` | `services/ops` — the console, the register, the inbox, two test files | `clean: 13 file(s) scanned` |
| `2729590` | `shared/ui/navbar.js` — the inbox leading both admin tiers | `clean: 1 file(s) scanned` |
| `5a8a785` | `tools/ops-base.mjs`, `tools/verify-inbox-counts.mjs` | `clean: 2 file(s) scanned` |
| `8948d6c` | the four runbook/evidence docs | `clean: 4 file(s) scanned` |

Six, not the four the plan listed, because the tree also held the inbox tooling, the operator scripts and the
navbar door — each of which is inert for deployment and deserves its own message rather than being buried in
the account commit.

**`git push` at this point would deploy account and ops in the same window**, because these commits touch both
services' trees and each desk's workflow keys on its own path. The push is therefore not one action but the
stage 3 and stage 4 rows of §4, in that order, with a health sweep between them.

### G2 — the negative control, three breaks, all named

Each break was made, the base-account block was run with `--only=Stage`, and the file was restored with
`git checkout --` immediately after. The tree is byte-identical to `8948d6c:HEAD`, which is the same tree that
measured **63 passed, 0 failed** at 19:35Z.

| break | where | cases that went red | run |
| --- | --- | --- | --- |
| `RAISE EXCEPTION` → `RAISE NOTICE`, five of them | `account.protect_system_user()` in the migration | **1.8, 1.9, 1.10, 1.11, 1.13, 1.15, 1.16, 1.17** | 11 passed, 8 failed, 74.2 s → `.scratch/qa/20-g2-control1.log` |
| `guardNotProtectedAccount()` returns before reading `isSystem` | `services/account/src/Services/AuthService.php:2465` | **1.9, 1.10, 1.17** | 16 passed, 3 failed, 139.3 s → `.scratch/qa/20-g2-control2.log` |
| `guardBootstrapToken()` returns before comparing either secret | `services/account/src/Services/AuthService.php:2185` | **1.2, 1.12, 1.16** | 16 passed, 3 failed, 137.8 s → `.scratch/qa/20-g2-control3.log` |

The interesting part is the middle row. With the database trigger intact and only the PHP guard removed, three
cases still fail — and with the trigger neutered and the PHP guard intact, five other cases fail. Neither layer
is doing all the work, and the suite can see each one missing. That is defence in depth measured rather than
claimed, which is what §11Z's rule asks of a green suite.

### G3 — the eight desks that read the session payload

`User::toSessionArray()` publishes the new key (`services/account/src/Models/User.php:242`, with the reasoning
in the comment above it: it is not a capability, so it is not inside `capabilities()`), and
`GET /api/session/validate` returns that array. Every caller was read for whether an unexpected key can break
it:

| desk | what it does with the payload | verdict |
| --- | --- | --- |
| ops | `is_system: IdentityClient.flag(raw.is_system)` (`src/core/IdentityClient.js:342`) | consumes it, coerced |
| staff, provider, notify, payments, portal | named-field reads — `Array.isArray(raw.capabilities)`, plus a `says(key)` helper that answers for a payload that predates the key (e.g. `services/staff/src/core/IdentityClient.js:88`) | inert |
| web | reads `user.suspended` and caches the user (`src/core/IdentityClient.js:303`) | inert |
| chat | merges two shapes and treats the second lookup as best-effort so a missing field "must never lock anybody out of their own chat" (`app/core/identity_client.py` docstring) | inert |
| maps | no call to `/api/session/validate` anywhere in the service | not involved |

A grep for strict shape rejection across those files returns seven hits, all of them the literal
`'use strict'` on line 1 — a module directive, not a validator. So the added key is consumed by the one desk
that needs it and ignored by the rest, and the "employees cannot log in" risk does not come from payload
shape.

### One thing that is not mine, found in the tree

`services/ops/test/inbox.test.js` — 35,481 bytes, modified 20:13Z, i.e. *after* the ops commit at §6 stage 0 —
appeared in the working tree while the control runs were going. It is not a file I wrote. It passes 25/25
(`node --test --test-concurrency=1 test/inbox.test.js`). It has been left untracked on purpose: committing
another writer's in-flight file into a history that writer has not seen is how work gets silently claimed and
later reverted. Whoever is driving the inbox feature should commit their own test.
