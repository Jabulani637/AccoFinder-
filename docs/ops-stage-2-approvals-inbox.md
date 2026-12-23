# Stage 2 · the approvals inbox

This file was the plan. It is now the report: what was built, the eight places where the build had to depart from what
was planned, and the line that proves each claim. §2 is kept from the plan because it is still the reasoning the shape
follows from — measurements of the estate, not preferences — and where one of those measurements turned out to be
wrong about its own subject, the correction is in place rather than quietly edited.

**Standing constraint, unchanged from the Stage 1 approval (§6 and §8).** Local implementation and testing only: no
production migration, no real base account, no Azure app settings, no reading of production credentials, no push, no
deploy, no customer mail. What git shows at 23:14 local on 2026-12-20, read twice because the first read was already
out of date by the time it was written down:

```
$ git status --short
 M db/schema.sql
 M docs/ops-console-brief.md
 M docs/ops-stage-2-approvals-inbox.md
 M services/ops/package.json
 M services/ops/package-lock.json
?? db/migrations/2026-12-20-lease-signing.sql
?? db/migrations/2026-12-20-lease-signing.rollback.sql
?? services/ops/assets/
?? services/ops/src/core/PdfDesk.js
?? services/ops/test/inbox.test.js
$ git log -1                          97012be  22:58:31  Name the failing probes in the control honestly…
$ git rev-list --count origin/main..HEAD   11
$ git log -1 origin/main              f4159a9  2026-12-20 21:52:00 +0200
```

**Another writer is in this tree.** Between two reads twenty minutes apart, `main` moved from seven local commits to
eleven — `5d1e564` "Rehearse the base-account migrations against rows that already exist" at 22:48, `3debad4` at
22:52, `770006f` at 22:57, `97012be` at 22:58 — and an untracked lease-signing desk appeared: `src/core/PdfDesk.js`
written at 23:12, `services/ops/assets/fonts` at 23:02, `db/migrations/2026-12-20-lease-signing.sql` at 23:04, with
`db/schema.sql` and `services/ops/package.json` modified in the same window. None of that is this session's work, and
this session has committed nothing and pushed nothing at any point. What is true of this stage's *actions* is
therefore not true of the *tree*: its output — both migrations, every service file, the navbar, both tools, all four
docs — now sits inside eleven unpushed commits authored by something else, on top of a `origin/main` that has not
moved since 21:52.

Two corrections to the first version of this block, which is the honest reason it is written from commands rather
than from memory. Its timestamp ("23:20 local") was not measured — it was typed from a sense of the clock, and the
real time of the run was earlier; the counts under it were real. And **`tools/rehearse-base-account.mjs` was found
staged in the index** (43,732 bytes on disk, 799 insertions staged), so the next commit of any kind would have swept
it in; on the owner's instruction it was unstaged with `git restore --staged tools/rehearse-base-account.mjs` at
23:13, leaving the file itself untouched. Whether those eleven commits get pushed, and by whom, is the owner's call
under §8 of the approval — not a step to take quietly, and certainly not one to take into a tree two writers are in.

---

## 1. What was asked for

`docs/ops-console-brief.md` §4, verbatim:

> One table, one page: every decision AccoFinder owes somebody, with its age. Not a rebuild of each desk — a queue
> that links out.

> the inbox may **aggregate** but must not **decide**: it reads pending state, links to the desk that owns the
> decision, and the decision travels by the existing route.

> Add `ops.pending_item`: kind, subject id, actor (who is waiting), age anchor, priority, claimed_by, state
> `open | claimed | done | void`.

and its proof line (§6):

> the inbox count equals the sum of the per-desk pending counts read independently from each desk, and a `failed`
> `ops.desk_sync` row appears in the inbox within one reconcile.

Both halves of that proof line have been observed on the running local console (§6 below), once as a script's output
and once as a page in a browser. Neither has been observed against production, and the stage is not done until that
second one happens.

Two rules from the brief bound everything else: "a stage is done when its proof line is observed on the running site,
not when the code is written" (§6), and §7's "No raw SQL console for any principal" — so the inbox is a page with a
fixed set of queries, not a query box.

---

## 2. What was measured first, and what it changed

### 2.1 The grants question, answered by asking the database

Measured with a read-only query against `information_schema.table_privileges`, connected as the ops runtime role:

```
connected as acco_service to accofinder
account.role_application   table=yes select=yes     listings.listing      table=yes select=yes
staff.review_log           table=yes select=yes     maintenance.provider_profile  table=yes select=yes
housing.tenant_review      table=yes select=yes     ops.mandate           table=yes select=yes
support.ticket             table=yes select=yes     ops.desk_sync         table=yes select=yes
payments.payout            table=yes select=yes     payments.subscription table=yes select=yes
ops.staff_account          table=yes select=yes     account.recovery_code table=yes select=yes  ins=NO upd=NO
total selectable tables: 100
```

**No new grant is needed for the inbox to read any source.** That is a convenience and a hazard in the same line:
`acco_service` also holds INSERT/UPDATE on `listings.listing`, `staff.review_log`, `support.ticket` and the payments
tables, so "must not decide" cannot be enforced by the database. It is enforced by there being no route, one table
written by one repository file, and a committed test that says so (§5.3).

### 2.2 Three access patterns already coexist in ops

- **Over HTTP** — `ApplicationQueueService.js` holds *zero* SQL (its comment says so deliberately, :10-13) and reaches
  `account.role_application` through `IdentityClient` → `/api/internal/applications`.
- **Direct SQL into another schema** — `ReviewRepo.js:42` INSERTs `staff.review_log`, `:57` INSERTs `staff.events`,
  `AdminLogRepo.js:22` INSERTs `staff.user_admin_log`.
- **Direct SQL into its own schema** — `DeskSyncRepo.js` on `ops.desk_sync`.

The inbox reads cross-schema and writes only `ops.*`. Cross-schema *writes* are how a console stops being
decomposable, and the queue is the one place where ops would otherwise be tempted.

### 2.3 The reconcile mechanism already existed and was copied, not invented

`ops.desk_sync` is the estate's one working queue-with-retry: `status`, `attempts`, `last_error`, a partial index on
the unsettled states, `DeskSyncRepo.due()`, and `startDeskSync()` — a boot catch-up `setTimeout`, a `setInterval`,
both `unref()`'d, switched off entirely by `CF_DESK_SYNC_INTERVAL_MS=0`, with a manual retry button left working
during the outage. The inbox reuses that shape exactly, including the off switch (`startInboxSweep()`,
`server.js:331`) and the same `running` guard.

### 2.4 Eight candidate sources, six of which survive — two predicates corrected since

| # | kind | source, as read | pending predicate, as built | links to | verdict |
|---|---|---|---|---|---|
| 1 | `role_application` | `account.role_application`, **over HTTP** | `status IN ('pending','action_required')`, age from `submitted_at` | `/admin/applications/:id` | **in** |
| 2 | `listing_review` | `listings.listing` | `status = 'submitted'`, age from `created_at` | `/admin/review/:id` | **in** |
| 3 | `provider_verify` | `maintenance.provider_profile` | `verification = 'pending'`, age from the profile's `created_at` | `/admin/providers/:user_id` | **in** |
| 4 | `mandate_signature` | `ops.mandate` LEFT JOIN `ops.agency` | `status = 'proposed'`, age from `created_at` | `/admin/agencies` | **in**, weakest link: there is no `/agencies/:id` page, so the item lands a reader on a list, not the mandate |
| 5 | `support_ticket` | `support.ticket` | `status IN ('open','in_progress','waiting')`, age from `due_at` else `created_at` | `/support/:id` | **in** — *the plan wrote two states; the desk's own `SupportRepo.js:29 OPEN_STATUSES` has three. The build follows the desk.* |
| 6 | `desk_sync_stuck` | `ops.desk_sync` | `status IN ('owed','failed')`, age from **`created_at`** | `/admin/applications/:id` | **in** — and the only kind the brief's proof line names. *The plan aged this on `updated_at`, which a retry moves: an item would get younger every time the drain failed.* Also **`pending_decision` is not queued**, though the brief's source table listed it: `DeskSyncRepo.js:20` names it one of the two statuses "the drain may act on", and `SETTLE_SECONDS = 10` (with `due()`) leaves such a row to the request that wrote it for ten seconds. Queueing it would show a machine-owned row that resolves itself before a reader can act, and would make the inbox count disagree with any desk read that filters the way the drain does. |
| 7 | `tenant_review` | `housing.tenant_review` | — | — | **out**: the table has `rating`, `comment`, `created_at` and **no moderation column**, and `staff.review_log` is keyed `listing_id NOT NULL`, so no review is ever *awaiting* a decision. The brief's "already `/admin/review`" was wrong; brief §4 now says so |
| 8 | `money` | `payments.payout` / `subscription.past_due` / `charge` / `gateway_event` | — | — | **out at v1**: all readable (2.1), none has a desk. These are the money desk's kinds; queueing them means a row that goes nowhere |

### 2.5 The gate is not what the brief assumed

`Grants.js` answers tier questions from the identity payload's `capabilities` list, with three configured vocabularies
(`ops`, `board`, `admin`) and a role-word fallback. `ops.staff_account.permissions` — the token list from the brief's §3
— has **zero references in `services/ops/src`**. Stage 1 shipped the column, the register and the immediate-revocation
read; no desk consults them.

So the inbox is gated on the existing doors, and wiring the token vocabulary stays its own stage rather than being
smuggled into a queue.

---

## 3. The table, as built

`ops.pending_item` is a **derived cache of somebody else's state**, not a record of merit. It is rebuildable from the
sources, its rows are voided rather than deleted, and its timestamps come from the source row, never from the moment
the reconciler happened to run.

`db/migrations/2026-12-20-approvals-inbox.sql` (+ `.rollback.sql`), mirrored into `db/schema.sql`:

```sql
CREATE TABLE IF NOT EXISTS ops.pending_item (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind           TEXT   NOT NULL CHECK (kind IN ('role_application','listing_review','provider_verify',
                                                'mandate_signature','support_ticket','desk_sync_stuck')),
  subject_id     BIGINT NOT NULL,
  subject_label  TEXT   NOT NULL DEFAULT '',
  actor_user_id  BIGINT,
  desk_path      TEXT   NOT NULL,
  age_anchor     TIMESTAMPTZ NOT NULL,
  priority       TEXT   NOT NULL DEFAULT 'normal' CHECK (priority IN ('low','normal','high','urgent')),
  state          TEXT   NOT NULL DEFAULT 'open'   CHECK (state IN ('open','claimed','done','void')),
  claimed_by     BIGINT,                          -- no foreign key: see below
  claimed_name   TEXT   NOT NULL DEFAULT '',
  claimed_at     TIMESTAMPTZ,
  resolved_at    TIMESTAMPTZ,
  void_reason    TEXT   NOT NULL DEFAULT '',
  first_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (kind, subject_id)
);
CREATE INDEX IF NOT EXISTS pending_item_open_idx ON ops.pending_item (kind, age_anchor)
  WHERE state IN ('open','claimed');
GRANT SELECT, INSERT, UPDATE, DELETE ON ops.pending_item TO acco_service;
GRANT USAGE, SELECT ON SEQUENCE ops.pending_item_id_seq TO acco_service;
```

The shape decisions worth arguing with:

- **`UNIQUE (kind, subject_id)` is the whole design.** It is what lets a pass be an UPSERT instead of a diff, makes a
  retried pass idempotent, and stops one stuck sync producing three rows on three reloads.
- **`claimed_by` carries no foreign key, and that is a measured result, not a shortcut.** The first draft declared
  `REFERENCES ops.staff_account(id) ON DELETE SET NULL`. Postgres refused the *drop* path: an `ALTER TABLE … DROP
  CONSTRAINT` on a table another role holds grants over answers `SQLSTATE 2BP01` (dependent objects still exist), so
  the constraint would have made this migration un-rollbackable on a database with real rows. The column is a plain
  BIGINT and the code that reads it treats a missing register row as normal. §5.5 is what that decision actually cost,
  and what was built to pay it back.
- **No FK to `account.users` for `actor_user_id`.** `account` is a peer service; ops reads it, it does not constrain
  itself to it.
- **`desk_path` is stored, not composed in the view.** A queue that invents its own links will eventually link to a
  route that refuses the reader. The reconciler writes the path the source desk serves, and a committed case parses
  `core/Router.js` and asserts every produced path is a GET route this console answers.
- **`done` and `void` are kept, not deleted.** Retention is a button, not a timer (§5.2, §8.5).

---

## 4. The reconciler, as built

Four files: `src/services/inboxSources.js` (the one spelling of every predicate), `src/repositories/PendingItemRepo.js`
(the only file in the desk holding an INSERT/UPDATE/DELETE), `src/services/InboxService.js` (the pass and the page's
payload), and the timer in `src/server.js`.

One pass, `reconcile()` (`InboxService.js:108`), in a fixed order per kind: **read → touch → settle**. Never the
reverse, because a pass that settled first shows every row `void` for the length of a slow read, and a page refreshed
in that window reports an empty queue. `touch()` is one statement per kind, built from parallel arrays over
`unnest(...)`, so a few hundred pending items cost one round trip rather than one per row; `settle()` voids what the
desk no longer reports.

**The rule the whole reconciler turns on: a source that errors voids nothing.** A `read` that throws is recorded with
its message, its rows keep their state and their age, and the failure is logged at `error` — because the cheap
implementation, `rows = await read().catch(() => [])`, voids an entire desk's queue the first time that desk has a bad
afternoon. `test/inbox.test.js` asserts the absence of both a touch and a settle for a failing kind, and asserts the
logged sentence.

`touch()` also carries two rules the page depends on, both inside the `ON CONFLICT` arm: a claimed item keeps its
claim (a pass that silently dropped somebody's name would make "who is on this" untrustworthy), and an item the desk
reports again after it settled comes back to `open` — the queue is not the audit log, and `staff.review_log` /
`staff.user_admin_log` are where a decision is kept.

Three departures from the plan, each of which is a correction rather than a change of mind:

1. **§4 said "no peer calls". One source is HTTP.** `server.js` states this host's layering as "Identity is HTTP only
   … no query against the account schema", so `role_application` is read through `IdentityClient.applications()` and
   normalised into the same seven columns the five SQL sources return. A test asserts that normalisation, so the queue
   cannot accidentally depend on a field the account service stops sending.
2. **Paging is correctness, not politeness.** The account service caps that endpoint at 200 rows. Because `settle()`
   voids everything the source did not return, a capped read would void the applications that arrived after the cap —
   the queue would lose its newest work first. So `#readApplications()` pages three times, and a third full page
   *throws*: the kind is recorded unread rather than silently truncated.
3. **Priority is derived in one JavaScript function**, `derivePriority()` in `inboxSources.js`, rather than as a CASE
   repeated across five statements. A source's own urgency is a floor and never a ceiling: `attempts >= 12` or age ≥
   2×`CF_INBOX_STALE_HOURS` makes an item `urgent`, age ≥ 1× makes it `high`, and nothing demotes. Both thresholds are
   configured once (`CF_INBOX_STALE_HOURS` 48, and `CF_DESK_SYNC_MAX_ATTEMPTS` 12 doubles as the inbox's give-up
   ceiling, because a row the drain stopped pushing is exactly the row a human must see).

The committed ops tests never touch Postgres (`test/desk-sync.test.js` says so plainly; every collaborator is faked),
so the SQL gets a separate read-only proof: `tools/verify-inbox-counts.mjs` prints, per kind, the cached count against
the same predicate evaluated directly on the source table, plus a per-table line, and exits non-zero on any mismatch.
That script *is* the brief's proof line, and it runs unchanged against a named database later.

---

## 5. The desk, as built

### 5.1 Read

`GET /admin/inbox` → `InboxController.index`, behind `boardPage()`; `GET /api/admin/inbox` behind `boardApi()`
(`Router.js:251,257`). The page reads `ops.pending_item` only — one indexed read for the rows, one aggregate for the
per-kind counts, one for the totals, one for the reader's register row, all four in parallel (`InboxService.feed()`,
:225).

`feed()` answers three questions the view is not allowed to guess at:

- `openable` — whether *this* reader would get through the door that owns the item's desk, taken from `requires` on the
  source map, not from the row. The cache stores what a desk is waiting on, not which door owns it.
- `requires` / `words` — the same map, so the chip and the column heading cannot drift from the reconciler's vocabulary.
- `stale` and `failed` per kind — a kind whose last successful read is older than three intervals, or that failed the
  last pass, is labelled unread with its error named. **An unread desk is not an empty one, and the two never look the
  same on the page.**

### 5.2 Five actions, and the doors they sit behind

| action | route | door | what it writes |
|---|---|---|---|
| recount | `POST /admin/inbox/recount` | `boardPage()` + form CSRF | `ops.pending_item` only |
| claim | `POST /admin/inbox/:id/claim` | `boardPage()` + form CSRF | `state`, `claimed_by`, `claimed_name`, `claimed_at` |
| release | `POST /admin/inbox/:id/release` | `boardPage()` + form CSRF | the four claim columns, cleared |
| void | `POST /admin/inbox/:id/void` | `adminPage()` + form CSRF | `state='void'`, `void_reason` |
| prune | `POST /admin/inbox/prune` | `adminPage()` + form CSRF | deletes `done`/`void` rows older than `CF_INBOX_RETENTION_DAYS` |

Every one of them redirects (303) with one sentence, so a refresh cannot post a decision twice, and the sentence keeps
the `kind` filter that was open while dropping a null notice. Claim is **advisory**: it changes who the queue says is
on it and does not lock the underlying desk — `/admin/review/:id` still decides whoever arrives there first. Making a
claim *block* a decision would mean a claim TTL and a second lock in six other desks' code paths, which is a stage's
argument to make, not this one's.

Void needs a reason the form will not let you post empty (`required` on the textarea, and a `confirm()`), because an
unexplained removal from a queue is indistinguishable from a bug. Prune asks how many rows it will remove before it
removes them (`countSettled()`), and refuses a zero-day cut.

### 5.3 No decide path exists

There is no `/admin/inbox/:id/decide`, no service method that writes outside `ops.pending_item`, and two committed
cases that check the rendered page rather than the intention: every form action on it matches
`/^\/admin\/inbox(\/\d+)?\/(recount|claim|release|void|prune)$/`, and the page contains no control whose label or
route approves, declines, verifies or refunds anything. The brief's constraint is a test, not an aspiration.

### 5.4 Navigation

The bar is not per-view: `views/partials/header.ejs:11` mounts `<div id="cf-nav">` and `shared/ui/navbar.js` renders
`ops.doors`, keyed on the *platform grant*. The inbox was added as the first entry in both the `staff` and `admin`
arrays — the read tier's own door, so a reviewer who cannot void anything still sees the queue and can put their name
on an item. Two consequences that were planned for rather than discovered: `shared/ui/navbar.js` is shared by every
app, so that one-line change ships with whichever service serves `/static`; and the same arrays are where a later
token gate would read from.

**Observed limitation, not fixed here:** at `max-width: 1280px` (`shared/ui/accofinder.css:251`) the shared bar hides
pill labels, and most ops pills fall back to the same generic person glyph. On a laptop-width window the admin bar is
therefore icon-only and ambiguous — five identical glyphs in a row. It is a pre-existing property of the shared
navbar, not of this desk, and it needs its own change to `shared/ui/navbar.js` plus a distinct glyph per desk.

### 5.5 The bug the browser found, and what it changed

The first pass at claim/release was wrong in a way no fake-DB test could see, and it was found by clicking through the
running page: **every claim came back with `claimed_by` null.**

The chain: `InboxService.#holder()` resolves a person to `ops.staff_account.id`; no console screen writes that register
(Stage 1 shipped the table and the read, and `docs/ops-stage-1-base-account.md` records the gap), so `staffId` is
always null; `release` guarded on `claimed_by = $2`, and `NULL = NULL` is not true. **A reviewer could never release
their own claim — only an administrator, via the override, could clear anything at all.** The queue would have looked
healthy and worked only for one tier.

Three pieces fixed it, and all three are now covered by cases:

- `PendingItemRepo.unclaim(id, { staffId, name, anyHolder })` — two match arms: the id when the claim carries one, and
  the recorded name **only** when `claimed_by IS NULL`. The loose arm cannot be reached by an administrator's override
  and cannot match an anonymous session.
- `InboxService.holds(row, holder)` — one static spelling of "is this claim the reader's own", used both by the view's
  tooltip and by the release guard, so a button cannot offer "Release" over somebody else's name.
- `feed()` sets `row.mine` from the same predicate, and the view stops doing arithmetic on ids it does not own. (The
  first attempt compared the identity payload's `id` with `claimed_by`, which is wrong twice over: `claimed_by` is a
  *staff register* id, and the identity payload spells `id` as a String.)

Re-claiming a claim you already hold is now reported as `Already yours — item #<id> still names you`, not as a theft,
because the queue's job is to say who is on it and a person double-clicking must not be told they lost it.

---

## 6. The runs, as they came out

Everything below was measured on this machine on 2026-12-20, against the dev database, with the local console running.
The commands are in §9 so any of it can be re-run.

**Suites and syntax:**

```
services/ops $ node --test --test-concurrency=1 test/inbox.test.js   →  tests 25, pass 25, fail 0
services/ops $ npm test -- --test-concurrency=1                      →  tests 224, pass 224, fail 0   (199 baseline + 25)
services/ops $ npm run check                                         →  exit 0
services/account $ php -d extension_dir=… tests/run.php              →  63 passed, 0 failed in 427.9 s
                                                               (database accofinder_authtest, 3,405 queries)
```

No existing case was weakened, renamed or removed to get there; the ops baseline was 199 before the new file and is
199 + 25 after it.

**The brief's proof line, as the script answers it:**

```
kind               desk                                                            source cached extra verdict
role_application   account.role_application · status IN ('pending','action_required')     2     2    0  match
listing_review     listings.listing · status = 'submitted'                                0     0    0  match
provider_verify    maintenance.provider_profile · verification = 'pending'                0     0    0  match
mandate_signature  ops.mandate · status = 'proposed'                                      0     0    0  match
support_ticket     support.ticket · status IN ('open','in_progress','waiting')             1     1    0  match
desk_sync_stuck    ops.desk_sync · status IN ('owed','failed')                            0     0    0  match
table              ops.pending_item                                                       3     3     3 rows · 3 pending · 0 claimed · 0 voided
[inbox] every kind matches its desk, read independently, in accofinder.                    exit 0
```

**The proof line's second half, watched end to end on the running page (22:36–22:40 local).** One `failed` row was
inserted into `ops.desk_sync` in the dev database — `application_id 999001`, `attempts 12`, `status 'failed'`. It is an
inert row by construction: `failed` is the drain's give-up state, so `DeskSyncRepo.due()` does not select it and no
peer is dialled on its account. Then, in order:

- **one recount, and it is there.** The notice read `Recounted — 2 item(s) reported, 0 settled, 1 desk(s) unread.`, and
  the queue gained row `122 · host desk for portal · urgent · unclaimed · /admin/applications/999001`. Its age cell
  read `just now / 0 h · seen just now` with the tooltip showing the *source* row's timestamp (`2026-12-20 22:36`), not
  the pass's — which is the `age_anchor` rule visible rather than asserted.
- **the priority came out of the attempts rule alone.** The item was 0 hours old, so `urgent` can only have come from
  `attempts 12 ≥ CF_DESK_SYNC_MAX_ATTEMPTS` — §4's derivation, observed on a real row rather than in a fixture.
- **the source row was deleted, and the item left without being destroyed.** One recount:
  `Recounted — 3 item(s) reported, 1 settled.` The kind's *Settled* column read 1, the queue dropped the row, and the
  cache row stayed behind as `state = void`, `void_reason = 'the desk no longer reports it pending'`, `resolved_at`
  set. Rows are settled, not deleted.
- **the same source row was inserted again, and the same cache row came back.** One recount:
  `Recounted — 4 item(s) reported, 0 settled.` and row **id 122** returned to `open` with its void reason cleared —
  `UNIQUE (kind, subject_id)` reusing the row instead of appending a second one.
- **after the last delete and recount, the cache still agrees with every desk.**
  `node tools/verify-inbox-counts.mjs` → six kinds `match`, exit 0, table line
  `4 rows · 3 pending · 0 claimed · 1 voided`. The residue of the proof is the retention design, in the open.

Nothing synthetic is left in `ops.desk_sync`: the helper inserted and deleted the same `application_id 999001`, and
the last `shape`/`drop` output reads `deleted 1`. The only leftover is the voided cache row above, which the page's
own prune button will take when it is 90 days old.

**Re-measured after the proof servers were stopped.** The three stub consoles (`:3711/:3712/:3713`) were
killed and `netstat` shows nothing listening on them. `npm run check` → exit 0; `npm test -- --test-concurrency=1` →
`tests 224, pass 224, fail 0`; `node tools/verify-inbox-counts.mjs` → six kinds `match`, `4 rows · 3 pending · 0
claimed · 1 voided`, exit 0. With no process running the sweep, that last output also carries the stale arm the page
shows: `note: 1 row(s) not seen in 10 minutes — is the sweep on?` and `last write: 2026-12-20T20:40:28Z` — the moment
of the proof, not of the read. A cache nobody is refreshing says so instead of looking settled.

**What those numbers are, and are not.** They are as-read against the dev `accofinder` database at that moment. The
same database is shared with the other writer named above, whose work includes a lease-signing desk and a rehearsal of
migrations "against rows that already exist", so a source count can move without anything in this stage changing. The
verifier is the thing to trust for a current number; this file is evidence that the shape works, not a reading to
quote later.

**The tiers, from the same two pages rather than from the route table.** On the board card (`Proof Reviewer`,
capabilities `staff, host`) the kind table renders `needs the admin tier` for exactly the four kinds whose door is
`adminPage()` — `role_application`, `provider_verify`, `support_ticket`, `desk_sync_stuck` — and `Show` for
`listing_review` (board) and `mandate_signature` (page). All three queue rows on that card carry `openable: false`, so
their item column prints the label unlinked with the sentence *"this reader cannot open the owning page — it is listed
so nobody loses it"*: the reviewer still sees the work, and is told exactly why they cannot reach it.

**The running console, driven in a visible browser** (chrome-devtools against `127.0.0.1:3711/3712/3713`, one signed-in
identity per process):

| what was looked for | what came back |
|---|---|
| three tiers on one database | admin `GET /admin/inbox 200`, staff `200`, host `403`; the JSON route answers `200/200/403` the same way |
| a host sees no inbox door | the bar on the host card has no Inbox entry; the 403 body is "Platform staff only" |
| a claim survives a reload, and names a person | the reviewer's page rendered the administrator's name in its *Claimed by* cell, and the administrator's page rendered `Clear Proof Reviewer's claim` for the row the reviewer held |
| a reviewer releases their own claim | `POST /admin/inbox/31/release 303` → `…?notice` (works, after §5.5; refused before it) |
| a reviewer cannot release somebody else's | `POST /admin/inbox/33/release 303` → `…?error=Claimed+by+Proof+Administrator+…` |
| an administrator can, and is told so by the button | tooltip reads `Clear Proof Reviewer's claim` before the post, and the row returns to `open` |
| a hand void leaves the queue and says why | `POST /admin/inbox/31/void 303` → "Taken out of the queue — item #31 is void", and the card foot counts it: `1 of them voided (first built …)` |
| an empty reason cannot be posted | the void form's `checkValidity()` answers false while the textarea is empty |
| a void is not a deletion | the next recount returns item #31 to `open`, unclaimed, while the surviving claim keeps its holder |
| an unread desk keeps its items | the identity desk was cold twice during these runs. Both times the kind row rendered `could not be read` + `identity service is not reachable (This operation was aborted)`, its owed count stayed on the page, the two cached applications stayed in the queue, and the banner added `One or more desks could not be read, so their items keep their last state.` — the arm the whole design exists for, seen by accident and then on purpose |
| a stale cache says so | with `CF_INBOX_INTERVAL_MS=0` and no pass for 35 minutes, `/api/admin/inbox` answered `stale: true` for every kind — the state the view renders as `not read this pass` ("the number below is the last one this desk reported"), which is a committed case rather than something watched on this page |
| the timer-off setting is said honestly | `CF_INBOX_INTERVAL_MS=0` renders "rebuilt when somebody presses *Recount now* — this console has no timer", and the log line `inbox timer off (CF_INBOX_INTERVAL_MS=0)` |
| no decide control | the page's only forms are recount / claim / release / void / prune; the four owning desks appear as buttons in the header and as links per row |

Two honesty notes about the proof itself:

- **The first harness was invalid, and the fix is in the harness file.** The dev login stub picked the identity from
  `?as=staff`, which a `<form method="post" action="/admin/inbox/33/release">` does not carry — so the reviewer's
  *refused* release had silently been answered by the administrator's card and "passed". The servers now take one card
  per process, and the refusal reproduced the first time it was driven correctly.
- The cold-start failure above is a dev artifact: the idle PHP server takes ~2.1 s on the first internal call. The
  reconciler's behaviour in that window is the point, not the cause. A warm pass read all six kinds.

---

## 7. Where the build departs from the plan

1. **Support tickets queue in three states, not two** (`open`, `in_progress`, `waiting`) — the desk's own
   `SupportRepo.js:29`. A queue that misses `in_progress` hides the items most likely to stall.
2. **`desk_sync_stuck` ages from `created_at`**, not `updated_at`, because the drain writes `updated_at` on every
   retry. Same reason `age_anchor` is copied from the source row rather than stamped by the pass.
3. **`claimed_by` has no foreign key** (SQLSTATE 2BP01 on the constraint's own removal) **and the release guard has a
   name-keyed arm** (§3, §5.5). The plan's `REFERENCES` was the tidy version of this and it does not survive a
   rollback test.
4. **Claim and release are board-tier, not admin-tier.** The plan §5.2 gated them behind `adminPage()`; the page is
   read at `boardPage()`, and a reviewer who can see an item but cannot put their name on it produces a queue where
   two people open the same listing. Void and prune stayed administrator-only, which is the half that removes
   evidence.
5. **Two actions the plan did not list exist**: `void` with a mandatory reason, and `prune` with a pre-count. Both
   were §8.5's recommendations (keep terminal rows, delete on a human's instruction), and §5.2's "nothing else" was
   about *deciding*, not about tending the queue.
6. **Priority is derived in JavaScript, one function, five call sites**; the plan said the same thing in prose and
   left the spelling open.
7. **`pending_decision` is not queued**, although the brief's source table named it as one of three stuck statuses
   (§2.4 row 6 has the reason). The brief now carries the built predicate.
8. **The brief's "written by the same request that changes the underlying state" was not buildable** — those requests
   belong to four other services, none of which may write `ops.*`. The reconciler replaces it, and the drift bound it
   pays (one interval) is made visible by `last_seen_at`, the *could not be read* arm and the source-copied
   `age_anchor`. Brief §4 now describes the cache rather than the write-through.

---

## 8. The six decisions, as taken

The plan left six questions open. All six were answered, and the answer is in the build rather than only in this file.

1. **Money kinds wait for the money desk.** Yes — `inboxSources.js` has six entries and none of them is a payment.
   An item that links to a page which does not exist trains people to ignore the queue.
2. **Tenant reviews are dropped, not given a moderation state.** `housing.tenant_review` has no column to queue on,
   and inventing one is a product change to what tenants see plus a write into another service's schema.
3. **Claims are advisory.** No lock, no TTL, nothing outside `ops.pending_item` is touched.
4. **Priority is derived, never typed.** `CF_INBOX_STALE_HOURS` (48) and `CF_DESK_SYNC_MAX_ATTEMPTS` (12); a source's
   own urgency is a floor.
5. **Terminal rows are kept for `CF_INBOX_RETENTION_DAYS` (90) and removed by a button** that says how many it will
   take. Automatic deletion of audit-adjacent rows on a timer nobody watches is how a queue becomes something you
   have to trust blindly.
6. **This is Stage 2 of the build and Stage 3 of the brief's numbering.** The brief's Stage 2 (invites, the token
   gate, offboarding) is half-shipped, so the inbox was built now on the existing doors and the token gate remains its
   own stage, to be wired when a second desk needs it.

**Still owed by the owner, unchanged from Stage 1:** the company-controlled mailbox for `CF_OPS_BASE_EMAIL` (nothing is
hardcoded; the bootstrap refuses fixture addresses), the value of `CF_RECOVERY_ALERT_EMAIL` (it ships empty), who
holds the printed recovery kit, and separate explicit approval for pushing, deploying, applying a production migration,
or bootstrapping the real base account.

---

## 9. How to re-run it, and how to undo it

```bash
# the queue, the page and its tests
cd services/ops && npm run check && npm test -- --test-concurrency=1

# the proof line, against a named database (read-only: it writes nothing)
node tools/verify-inbox-counts.mjs                      # exit 0 = every kind matches its desk

# the console, with the reconciler on a timer instead of the button
CF_INBOX_INTERVAL_MS=60000 npm start                    # then open /admin/inbox
```

The identity used for the browser proofs was a local dev stub outside the repo: three copies of the console on
`:3711/:3712/:3713`, each with `portal.auth.userFromRequest` pinned to one fixed card (administrator, reviewer,
landlord), started with `CF_INBOX_INTERVAL_MS=0`. One identity per process, not one per query string — see the first
honesty note in §6. The stub and the captures it produced live in the scratch area, not in the tree, so re-running
those particular rows needs the stub rebuilt; every claim it demonstrated is also made by a committed case in
`test/inbox.test.js`.

Undo, in order: stop the timer (`CF_INBOX_INTERVAL_MS=0` leaves the button working), then
`psql -f db/migrations/2026-12-20-approvals-inbox.rollback.sql`, which drops the index and the table and touches no
other `ops.*` object. There is nothing to migrate back out: an empty inbox is a working inbox, and every row in it is
rebuildable from a desk that still owns its own state. The navbar entry is one line in each of two arrays and reverts
on its own.

---

## 10. What this stage deliberately does not do

It does not decide anything, from any screen, for any kind. It does not queue money items or tenant reviews. It does
not wire `ops.staff_account.permissions` into a door — which is why §5.5's register gap exists at all, and why that
stage should close it. It does not implement `CF_PAYOUT_APPROVAL_HOURS`, and it does not notify anybody when an item
ages past a threshold: an ageing alert needs the notify path, and building it here would mean the inbox owns a
message, which is a different argument. It does not replace any existing desk page; six sources keep their own screens
and their own decide routes.

---

## 11. The host desk decided for real, 2026-12-22

§10's first sentence held for the inbox, not for the platform: `/admin/applications/:id/decide` is an existing desk
route with an existing button. What had never been done was to walk a member from nothing to a live listing across
four services and read every screen on the way. That is what this section records, on the shadow quartet of
`docs/local-shadow-processes.md` §10 — nothing in it was run against the live 8000/3020/3100/3700 estate.

The subject is a throwaway member (`walk.host.dc22@accofinder.test`, account id 101), registered and verified through
the sunk console transport, with one host application (#51) and one listing (12).

| step | observation, as it came back |
| --- | --- |
| apply | `POST /become-host` multipart → **303**. Windows curl cannot open a `-F document=@/c/...` path; the file had to be named `@C:/Users/...` before the upload was accepted at all. |
| "was it sent?" | `/desk-applications?sent=host` → `Sent — your host application is with a reviewer`, `Reference #51`, `submitted at 00:37`, `A decision usually lands within 2-3 hours — decision expected by 03:37 (about 2 h 59 min from now).` |
| the member's mail | sunk, subject `We have your AccoFinder host application`, body ending `usually within 2-3 hours of it arriving` |
| door while waiting | portal `GET /` → **403**, `<h1>Your application is with a reviewer</h1>`, the window sentence, and no apply button. The same URL before the application still shows the apply copy, which is the control that says the page distinguishes the two. |
| reviewer's clock | ops `/admin/applications` row chip `due in 2 h 58 min`; detail `due in 2 h 58 min (by 2026-12-22 03:37)` |
| decide | `POST /admin/applications/51/decide` → **303**, notice `Approved — the desk is open and the member has been told.` |
| the grant | account `/api/applications` → `host.state: approved`, `decided_at: 2026-12-21 22:40:17`; the step-up payload answers `role: landlord, can_host: true, capabilities: ["host"]` |
| the approved mail | sunk, subject `You are approved as an AccoFinder host`, body `your host desk is open. Sign in at … and go to … to start. Your first step is to add your first property, which is reviewed on its own.` |
| door after approval | portal `GET /` → **302** to `/mfa/step-up` and, once the code is typed, **200** with `/listings/new`. The portal log is the clearest line here: the same request that read `user=101:seeker` at 403 reads `user=101:landlord` at 302. |
| list it | `POST /listings` (action=draft) → 302, card `data-listing-id="12"` status `draft`; `POST /listings/12/photos` → 302; `POST /listings/12/submit` → 302; `/api/listings/12` → `status=live` |
| seeker sees it | cookieless `GET /` on the shadow web → the card is present, `link: /listing/12`, `R4 800 per month … Geyser/hot water … Available now`. `GET /search?city=Cape Town` → same listing. `GET /api/listings/12` → 200. |

Two things the walk changed in the code, beyond what §1-§10 built. The portal's `errors/forbidden` page is now
state-aware rather than one sentence for every refusal, and `?sent=host` on the member's desk page is keyed on the
answer and not only on the query string: a member who reloads that URL after approval reads `Approved — your host desk
is open` instead of being told a second time that a reviewer has their application.

A third thing came out of reading the captures back. The portal door rendered
`A decision usually lands within 3 hours`, while the member's own card and the acknowledgement mail said **2-3 hours**
— one wait, two sentences, because the door printed the raw `CF_ROLE_SLA_HOURS` and the mail derived a range from it
(`RoleApplicationService.php::slaWords()`). Both the web controller and `portal/src/core/SessionAuth.js` now carry the
same two-thirds rule, so four surfaces read from one number:

```
portal slaWords(1) = the same hour       web slaWords(1) = the same hour
portal slaWords(3) = 2-3 hours           web slaWords(3) = 2-3 hours
portal slaWords(6) = 4-6 hours           web slaWords(6) = 4-6 hours
portal door sentence = A decision usually lands within 2-3 hours — roughly 2 h 59 min from now, by 04:02.
web card note        = We are looking at it. A decision usually lands within 2-3 hours; you will get an email either way.
```

Which layer proved which line matters here. The door sentence and the card note are static calls into the two changed
modules, not renders: by the time the fix landed, the walk's only pending subject was already approved, so there was
no live pending page left to photograph. The live renders after the shadow web and portal were restarted on the new
code are the approved panel and the seeker home page above, both at 200.

**Two honesty notes.**

The first pending render of the confirmation panel, kept in `desk.html`, printed `— Decision expected by 03:37` with
a capital D: the lowercase fix had not been rendered yet when that capture was taken. The three shapes of the panel
were therefore re-read from the real template block (§11's files hold the extract) before the sentence above was
written, and the live shadow web served the approved shape at 200.

The decide request did not work as multipart. `POST /admin/applications/:id/decide` reads a form-urlencoded body; the
multipart attempt was answered **400** with the error card `A decision is one of: approve, ask for what is missing,
decline, suspend.` — worth knowing before anyone scripts the desk.

**Remaining risks.**

Nothing here is committed. `HEAD` is still `d2230c6` and the four live processes started 2026-12-18, so
`portal.accofinder.com`, `www.accofinder.com` and the staff console are running the pre-walk code: the live portal door
still says "apply" to a pending member, and the live ops queue has no due chip. Verification of the built thing is not
verification of the deployed thing.

`docs/ops-lease-signing-deploy.md` carries the deployment gate list, which is unchanged by this section: the three
`*_DEPLOY` switches read from the owner's Azure configuration, `CF_OPS_API` on `acco-portal-588`, the commit split,
and the notify → ops → portal order.

**Cleanup manifest — recorded, not executed.** Every row below was created by this walk and nothing below it was
already in the database.

| artefact | identity | how it goes away |
| --- | --- | --- |
| member | `account.users` id 101 | `DELETE FROM account.users WHERE id = 101` — only as the `postgres` superuser on 5433; the app role is refused on that table |
| sessions | `account.session` rows for user 101 | deletable as the app role |
| application | `account.role_application` id 51 | `DELETE … WHERE id = 51` |
| its document | the stored upload behind #51 (proof of a SA ID, synthetic) | remove with the row; it is a file in the dev storage tree, not a listing asset |
| listing | `listings.listing` id 12, title "Walk Test Unit Ottery Cape Town" | visible to seekers on the dev database until deleted; the app role may delete `listings.*` |
| its photo | the png under the portal storage dir for listing 12 | goes with the row |
| stray jars | `jar-member.txt`, `jar-landlord.txt` at the repo root | Read field by field before calling them a leak: both hold only `ARRAffinity` / `ARRAffinitySameSite` sticky-session cookies for `www.accofinder.com`. There is no `cf_session` and no credential in either file. |

Deleting any of it needs the owner's go-ahead as a chat reply, and the user rows and the application are the parts
that would need re-creating to re-run the walk.
