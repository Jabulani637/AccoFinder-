# Stage 2 · the approvals inbox

The plan for the first desk after the foundation: `ops.pending_item`, one page, and the reconciler that keeps it
truthful. This file is a plan, not a report — nothing here has been built, and every number in it was measured on the
dev database today rather than assumed from the brief.

**Standing constraint, unchanged from the Stage 1 approval (§6 and §8).** Local implementation and testing only. No
production migration, no real base account, no Azure app settings, no reading of production credentials, no push, no
deploy, no customer mail. Stage 1's work is still uncommitted at the time of writing (`git status` shows it), and this
stage does not change that.

---

## 1. What was asked for

`docs/ops-console-brief.md` §4, verbatim:

> One table, one page: every decision AccoFinder owes somebody, with its age. Not a rebuild of each desk — a queue
> that links out.

> the inbox may **aggregate** but must not **decide**: it reads pending state, links to the desk that owns the
> decision, and the decision travels by the existing route.

> Add `ops.pending_item`: kind, subject id, actor (who is waiting), age anchor, priority, claimed_by, state
> `open | claimed | done | void`.

and its proof line (§6, Stage 3):

> the inbox count equals the sum of the per-desk pending counts read independently from each desk, and a `failed`
> `ops.desk_sync` row appears in the inbox within one reconcile.

Two rules bound everything else. "A stage is done when its proof line is observed on the running site, not when the
code is written" (§6), and §7's "No raw SQL console for any principal" — so the inbox is a page with a fixed set of
queries, not a query box.

---

## 2. What was measured first, and what it changed

### 2.1 The grants question, answered by asking the database

The design hinges on whether ops can read eight other desks' pending state at all. Measured with
`.scratch/baseproof/privileges.mjs` — read-only, `information_schema.table_privileges`, connected as the ops runtime
role:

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
tables, so "must not decide" cannot be enforced by the database. It has to be enforced by there being no route, no
service method, and a test that says so. The one table where the read shape is already right is
`account.recovery_code`, which Stage 1 granted SELECT-only.

### 2.2 Three access patterns already coexist in ops

- **Over HTTP** — `ApplicationQueueService.js` holds *zero* SQL (its comment says so deliberately, :10-13) and reaches
  `account.role_application` through `IdentityClient` → `/api/internal/applications`.
- **Direct SQL into another schema** — `ReviewRepo.js:42` INSERTs `staff.review_log`, `:57` INSERTs `staff.events`,
  `AdminLogRepo.js:22` INSERTs `staff.user_admin_log`.
- **Direct SQL into its own schema** — `DeskSyncRepo.js` on `ops.desk_sync`.

The brief cites this as licence (`SupportRepo.js:64`, `AgencyRepo.js:161` — both checked, both correct). It is a fact
about the estate, not a precedent worth extending: cross-schema *writes* are how a console stops being decomposable.
The inbox therefore reads cross-schema and writes only `ops.*`.

### 2.3 The reconcile mechanism already exists and should be copied, not invented

`ops.desk_sync` (schema.sql:2745) is the estate's one working queue-with-retry: `status IN
('pending_decision','owed','synced','failed','void')`, `attempts`, `last_error`, a partial index on the unsettled
states, `DeskSyncRepo.due()`, and `server.js:267-286 startDeskSync()` — a boot catch-up `setTimeout`, a `setInterval`,
both `unref()`'d, switched off entirely by `CF_DESK_SYNC_INTERVAL_MS=0`, with a manual retry button left working
during the outage. The inbox reuses this exact shape, including the off switch.

### 2.4 Eight sources measured one by one — six survive

| # | kind | source, as read | pending predicate | links to | verdict |
|---|---|---|---|---|---|
| 1 | `role_application` | `account.role_application` | `status IN ('pending','action_required')`, age from `submitted_at` | `/admin/applications/:id` | **in** |
| 2 | `listing_review` | `listings.listing` | `status = 'submitted'`, age from `created_at` | `/admin/review/:id` | **in** |
| 3 | `provider_verify` | `maintenance.provider_profile` | `verification = 'pending'` | `/admin/providers/:user_id` | **in** |
| 4 | `mandate_signature` | `ops.mandate` | `status = 'proposed'`, age from `created_at` | `/admin/agencies` | **in**, weakest link: there is no `/agencies/:id` page, so the item lands a reader on a list, not the mandate |
| 5 | `support_ticket` | `support.ticket` | `status IN ('open','waiting')`, age from `due_at` else `created_at` | `/support/:id` | **in** |
| 6 | `desk_sync_stuck` | `ops.desk_sync` | `status IN ('owed','failed')`, age from `updated_at` | `/admin/applications/:id` | **in** — and the only one the brief's proof line names |
| 7 | `tenant_review` | `housing.tenant_review` | — | — | **out**: the table has `rating`, `comment`, `created_at` and **no moderation column**, and `staff.review_log` is keyed `listing_id NOT NULL` (schema.sql:1742-4, 1756), so no review is ever *awaiting* a decision. The brief's "already `/admin/review`" was wrong; §4 of the brief now says so |
| 8 | `money` | `payments.payout` / `subscription.past_due` / `charge` / `gateway_event` | `payout.status='pending'`, `subscription.status='past_due'`, `charge.status IN ('pending','auth')` | — | **out at v1**: all readable (2.1), none has a desk. `payout` appears exactly once in `services/ops/src` — inside a comment in `StatementService.js:15` — and `past_due` appears nowhere. These are Stage 4's money desk; queueing them means a row that goes nowhere |

Two corrections came out of this and are already applied to the brief: `review_log` is at `schema.sql:1742`, not the
`:1654` the source table cited, and the "Sources, all of which exist today" sentence is replaced with the six/two
split above.

### 2.5 The gate is not what the brief assumed

`Grants.js` answers tier questions from the identity payload's `capabilities` list, with three configured vocabularies
(`ops`, `board`, `admin`, DEFAULTS at :36-40) and a role-word fallback. `ops.staff_account.permissions` — the token
list from the brief's §3 (`people`, `applications`, `listings`, … with `.read`/`.act`) — has **zero references in
`services/ops/src`**. Stage 1 shipped the column, the register and the immediate-revocation read; no desk consults
them. Measured, not inferred: `grep -rn "staff_account" services/ops/src` returns nothing.

So the inbox cannot be gated on staff tokens without first wiring them, and wiring them is the brief's own Stage 2.
Recommendation in §5.3: put the inbox behind the existing **board** door (read) and the **admin** door (claim), which
is the same pairing `/admin/review` already uses, and wire the token vocabulary as its own stage when a second desk
needs it — not smuggled into a queue.

---

## 3. The table

`ops.pending_item` is a **derived cache of somebody else's state**, not a record of merit. Everything below follows
from that: it is rebuildable from the sources, its rows are voided rather than deleted, and its timestamps come from
the source row, never from the moment the reconciler happened to run.

```sql
CREATE TABLE IF NOT EXISTS ops.pending_item (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind           TEXT NOT NULL CHECK (kind IN ('role_application','listing_review','provider_verify',
                                               'mandate_signature','support_ticket','desk_sync_stuck')),
  subject_id     BIGINT NOT NULL,                    -- the source row's own id, never a foreign key: the source
  subject_label  TEXT   NOT NULL DEFAULT '',         -- may live in another schema, and ops must not be able to
  actor_user_id  BIGINT,                             -- break a landlord's row by holding a lock on it
  desk_path      TEXT   NOT NULL,                    -- the only link the page is allowed to render
  age_anchor     TIMESTAMPTZ NOT NULL,               -- copied from the source column, so an age survives a rebuild
  priority       TEXT   NOT NULL DEFAULT 'normal'
                 CHECK (priority IN ('low','normal','high','urgent')),
  state          TEXT   NOT NULL DEFAULT 'open'
                 CHECK (state IN ('open','claimed','done','void')),
  claimed_by     BIGINT REFERENCES ops.staff_account(id) ON DELETE SET NULL,
  claimed_name   TEXT   NOT NULL DEFAULT '',         -- denormalised, as staff_account does for the same reason:
  claimed_at     TIMESTAMPTZ,                        -- a person ends, the claim should still say who it was
  resolved_at    TIMESTAMPTZ,
  void_reason    TEXT   NOT NULL DEFAULT '',
  first_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seen_at   TIMESTAMPTZ NOT NULL DEFAULT now(), -- the reconciler's heartbeat; a row nobody saw is a stale row
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (kind, subject_id)
);
CREATE INDEX IF NOT EXISTS pending_item_open_idx ON ops.pending_item (kind, age_anchor)
  WHERE state IN ('open','claimed');
```

The shape decisions worth arguing with:

- **`UNIQUE (kind, subject_id)` is the whole design.** It is what lets the reconciler be an UPSERT instead of a
  diff, what makes a retried pass idempotent (the same lesson `review_log_once_idx` carries), and what stops one
  stuck sync producing three rows on three reloads.
- **No FK to `account.users` for `actor_user_id`.** `account` is a peer service; ops reads it, it does not constrain
  itself to it. `claimed_by` *does* reference `ops.staff_account`, which is ops' own table.
- **`desk_path` is stored, not composed in the view.** A queue that invents its own links will eventually link to a
  route that refuses the reader. The reconciler writes the path the source desk actually serves, and a case asserts a
  rendered row's link is one the router knows.
- **`done` and `void` are kept, not deleted.** The brief's own verb is "void" (§8.3 voids a payout batch *into* the
  inbox with a reason). Retention is a separate question the owner should answer, not a silent `DELETE`.
- Grants: `GRANT SELECT, INSERT, UPDATE, DELETE ON ops.pending_item TO acco_service;` plus its sequence — the reason
  Stage 1's migration §4 spells this out is that `GRANT … ON ALL TABLES` only covers what exists at that moment, so a
  new table must re-grant for itself.
- Rollback file `db/migrations/2026-12-XX-approvals-inbox.rollback.sql` drops the index and the table. There is
  nothing to protect: an empty inbox is a working inbox, and a half-built one is a rebuild away.

---

## 4. The reconciler

One pass, six predicates, no peer calls:

1. For each kind, run its SELECT (id, label, actor, age anchor, priority, desk path) — the *same* predicate the desk
   page uses, from one shared `src/services/inboxSources.js` map rather than a copy per file.
2. UPSERT on `(kind, subject_id)`; set `last_seen_at`; refresh label/age/priority; leave `state` alone if it is
   already `claimed` (a reconcile must never silently drop somebody's claim) and move `open → done` only when the
   source no longer returns the row.
3. Void is for the case where the source says the item is settled; `done` and `void` differ by whether a human
   resolved it or the world moved on, and `void_reason` says which.

**The rule that is easy to get wrong:** a source that *errors* must void nothing. If `support` is unreachable and the
pass treats a failed read as an empty set, every open ticket flips to `done` and the queue lies exactly when the
platform is already in trouble. A failed kind is recorded, its rows keep their previous state, and the page shows a
per-kind "last read …" line with the failure named. `ops.desk_sync` learned this the same way — a refused push is
`owed`, not `synced`.

Timer: `startInboxSweep()` beside `startDeskSync()`, `CF_INBOX_INTERVAL_MS` (60000 default, `0` = off with a manual
"recount now" button), boot catch-up, both handles `unref()`'d.

Ops' committed tests never touch Postgres (`test/desk-sync.test.js` header says so plainly; every collaborator is
faked). So the behaviour gets a committed `test/inbox.test.js` against a fake DB, and the *SQL* — which is the part a
fake cannot check — gets a read-only `tools/verify-inbox-counts.mjs` that prints, per kind, the inbox count against
the same predicate evaluated directly on the source table, and exits non-zero on any mismatch. That script *is* the
brief's proof line, and it is runnable locally today and against a named database later without changing it.

---

## 5. The desk

**5.1 Read.** `GET /admin/inbox` → `inbox.index`, behind `boardPage()`; `GET /api/admin/inbox` behind `boardApi()`.
One table: oldest first, kind filter, per-kind counts in the header, each row's only affordances are *open in desk*
and *claim*. Age is rendered from `age_anchor`, and a row whose `last_seen_at` is older than the interval reads as
stale rather than as fresh.

**5.2 Claim, and nothing else.** `POST /admin/inbox/:id/claim` and `/unclaim`, behind `adminPage()`, CSRF'd like every
other write route. Claim is advisory: it changes who the queue says is on it, it does not lock the underlying desk —
`/admin/review/:id` still decides whoever arrives there first. Making a claim *block* a decision would mean a claim
TTL and a second lock in eight other desks' code paths, which is Stage 4's argument to make, not this one's.

**5.3 No decide path exists.** There is no `/admin/inbox/:id/decide`, no service method that writes outside `ops.*`,
and a committed case that asserts the rendered inbox page contains no control capable of approving, declining,
verifying or refunding anything. This is the brief's constraint made testable rather than aspirational.

**5.4 Navigation.** The bar is not per-view: `views/partials/header.ejs:11` mounts `<div id="cf-nav">` and
`views/partials/footer.ejs:2` loads `/static/navbar.js`, whose `ops.doors` lists (`shared/ui/navbar.js:131-132`) are
keyed on the *platform grant* — a `staff` or `admin` holder gets Members / Review queue / Service providers / Audit
log. Adding the inbox is one entry in each of those two arrays. Two consequences to plan for rather than discover:
`shared/ui/navbar.js` is shared by every app, so the change ships with whichever service serves `/static` and not with
ops alone; and the arrays are the same place the brief's later token gate would read from, so a tab added here is a tab
the permission stage will have to take over.

---

## 6. Build order, each step with the line that proves it

| Step | Files | Proof, observed locally |
|---|---|---|
| **2a — schema** | `db/migrations/2026-12-XX-approvals-inbox.sql` + `.rollback.sql`, mirrored into `db/schema.sql`'s ops block before its `RESET search_path` | the migration applies over a database that already ran `schema.sql` and reports 0 errors; the objects appear; the rollback removes them and leaves every `ops.*` row intact |
| **2b — reconciler** | `src/repositories/PendingItemRepo.js`, `src/services/inboxSources.js`, `src/services/InboxService.js`, `src/core/Config.js`, `src/server.js` | against the dev DB: `tools/verify-inbox-counts.mjs` exits 0; a hand-inserted `ops.desk_sync` row with `status='failed'` appears within one pass, with the measured interval printed; a faked failing source voids nothing |
| **2c — desk** | `src/controllers/InboxController.js`, `src/core/Router.js`, `src/views/admin-inbox.ejs`, `shared/ui/navbar.js` (the two `ops.doors` arrays) | a visible browser on the running local console: counts per kind match the script's numbers on the same database; a second signed-in account sees "claimed by …"; the page contains no decide control; a refused claim names who holds it |
| **2d — evidence** | `test/inbox.test.js`, `tools/verify-inbox-counts.mjs`, this file rewritten as a report, brief §4/§6 updated | `npm test` green with the new file counted by name, `npm run check` exit 0, the account suite still 63/0, and §4's proof line pasted from the run rather than described |

Nothing in 2a–2d reaches a socket outside loopback. Deployment of any of it is a separate approval.

---

## 7. What this stage deliberately does not do

It does not decide anything, from any screen, for any kind. It does not queue money items (Stage 4's desk) or tenant
reviews (no state to queue). It does not wire `ops.staff_account.permissions` into a door, does not implement
`CF_PAYOUT_APPROVAL_HOURS`, does not notify anybody when an item ages past a threshold — an ageing alert needs the
notify path, and building it here would mean the inbox owns a message, which is a different argument. It does not
replace any existing desk page; eight sources keep their own screens and their own decide routes.

---

## 8. Decisions left for the owner

Each has a recommendation, and none of them blocks 2a.

1. **Do the money kinds wait for Stage 4?** Recommendation: yes. Four `payments` tables are readable today, so the
   alternative is cheap to do later, and an item that links to a page which does not exist trains people to ignore the
   queue.
2. **Tenant reviews: add a moderation state or drop the kind?** Adding it means a review becomes invisible until staff
   approve it — a product change to what tenants see, and a write into `housing`. Recommendation: drop the kind, keep
   the row in the brief with the measured reason, and revisit if abuse actually appears.
3. **Claim: advisory or blocking?** Recommendation: advisory (5.2). Blocking needs a TTL and touches eight desks.
4. **How is `priority` set?** Recommendation: derived, not typed — `support.ticket.priority` and `desk_sync` failures
   carry their own urgency; an age threshold (`CF_INBOX_STALE_HOURS`, 48 to start, matching the payout number the brief
   already uses) promotes a stale item. A manually-prioritised queue is a queue its author is guessing at.
5. **Retention of `done`/`void` rows.** Recommendation: keep for 90 days, then a manual prune button on the page —
   automatic deletion of audit-adjacent rows should not be a timer nobody watches.
6. **Stage numbering.** The brief calls this Stage 3, because its Stage 2 (invites, the token gate, offboarding) is
   only half-shipped. Recommendation: build the inbox now on the board/admin doors, and label the token gate its own
   stage when a second desk needs it.
