-- AccoFinder · the approvals inbox, 2026-12-20
--
-- What this file is: the schema half of docs/ops-stage-2-approvals-inbox.md, which is the first desk
-- docs/ops-console-brief.md §4 asks for after the foundation — "one table, one page: every decision
-- AccoFinder owes somebody, with its age". Nothing in it is a copy of a desk. `ops.pending_item` is a
-- derived index of state that other services own, rebuilt from six read-only predicates on a timer, and
-- every shape decision below follows from that one sentence.
--
-- Deliberate shape decisions, each one a reason rather than a preference:
--
--   * It caches, it does not own. A row is rebuildable from its source, so the table can be emptied by
--     the reconciler without argument; and an item's `age_anchor` is copied FROM the source column rather
--     than stamped at the moment a pass happened to run. An inbox that resets an application's age every
--     time it recounts is an inbox that never shows anything ageing.
--   * `UNIQUE (kind, subject_id)` is the whole design, and it is the reason there is no diff step. The
--     reconciler UPSERTs, so a pass that runs twice is the same as a pass that runs once — the same
--     promise `desk_sync` makes by keying on `application_id` instead of appending. Without it one stuck
--     sync row becomes three rows on three reloads and the counts stop being countable.
--   * `subject_id` is NOT a foreign key. The sources live in `account`, `listings`, `maintenance`,
--     `ops` and `support`. Four of them are read by SQL — `acco_service` holds SELECT on every one, measured
--     2026-12-20 with `.scratch/baseproof/privileges.mjs` — and `account.role_application` is read over HTTP
--     through `IdentityClient.applications()`, the same read the applications page uses, because `server.js`
--     states this host's layering as "Identity is HTTP only (account §1 + §4); no query against the account
--     schema", and queuing an applicant by joining their identity row would break it.
--     Either way, constraining the queue to a source would put a lock on a landlord's listing for the length
--     of a console page load, and would make the console able to break a customer's row by existing.
--   * There is no foreign key anywhere in this table, not even to ops' own register, and each half has a
--     different reason. `actor_user_id` cannot point at `account.users`, because `account` is a peer service
--     this host reaches over HTTP — `server.js`'s own layering line says "Identity is HTTP only … no query
--     against the account schema", and the queue row this column copies comes from exactly that read, so a
--     constraint here would be a promise the reconciler cannot keep after an account delete. `claimed_by`
--     could have pointed at `ops.staff_account`, which is this schema's own table, and does not: see §1.
--   * `desk_path` is stored rather than composed by the page. A queue that invents its own links ends up
--     linking to a route that refuses the reader; the reconciler writes the path the owning desk actually
--     serves, and a committed case asserts a rendered row's link is one the router knows.
--   * `done` and `void` are kept, not deleted. The brief's own verb for a batch nobody approved is
--     "void", with a reason (docs/ops-console-brief.md §8.3), and a queue that erases its history cannot
--     answer "who was on this yesterday". Retention is a decision, not a side effect of a pass.
--   * The two settled words split by whether a person had taken the item up. `PendingItemRepo.settle()` maps a
--     row the desk stopped reporting while it was `open` to `void` — nothing here resolved it, the world did, and
--     `void_reason` says so in a sentence — and a row that was `claimed` to `done`, because somebody was on it
--     and the owning desk has moved on. Nothing in the console writes `done` by hand: the inbox has no decide
--     control, so a completion is always observed rather than declared, and the only human-settled state this
--     table can reach is `void`, from an administrator who gives a reason.
--   * `priority` reuses `support.ticket`'s vocabulary (schema.sql:2829) rather than introducing a fourth
--     word list, so one pill set serves both desks; and `state` reuses `desk_sync`'s `void` for the same
--     reason `role_application`'s status words were reused for `recovery_code.status` in
--     2026-12-20-base-account.sql §2 — two queues in one product that spell the same transition
--     differently is how a reviewer ends up trusting neither.
--   * The `kind` CHECK is a closed list on purpose: it makes adding a kind a schema change. Money items
--     (`payments.payout`, `subscription.past_due`) are readable today and deliberately absent, because
--     none of them has a desk page to link to (docs/ops-stage-2-approvals-inbox.md §2.4) — an item that
--     goes nowhere trains people to ignore the queue. Tenant reviews are absent because
--     `housing.tenant_review` has no moderation column, so no review is awaiting anything.
--   * What is NOT here: a per-kind "last read" table. A failed source must void nothing, and the record
--     of which kind failed is a property of the last pass, not of any row — it lives in InboxService and
--     is printed on the page. A table for it would outlive the process that writes it and read as truth
--     after a restart.
--   * "Must not decide" cannot be a database rule. `acco_service` already holds UPDATE on
--     `listings.listing`, `staff.review_log`, `support.ticket` and the payments tables, so the constraint
--     is enforced by there being no route, no service method that writes outside `ops.*`, and a committed
--     case that asserts the inbox page renders no control capable of approving anything. This file grants
--     the inbox its own table and nothing more.

BEGIN;

-- ── 1 · the queue ────────────────────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ops.pending_item (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  -- The six kinds are the sources docs/ops-stage-2-approvals-inbox.md §2.4 could actually read, in the
  -- order the brief lists their desks. Two candidates were measured out: `tenant_review` (no state to
  -- queue) and the money kinds (no page to link to).
  kind           TEXT   NOT NULL CHECK (kind IN ('role_application','listing_review','provider_verify',
                                                 'mandate_signature','support_ticket','desk_sync_stuck')),
  subject_id     BIGINT NOT NULL,
  -- A short human string copied from the source (an applicant's name, a listing title, a ticket ref) so a
  -- reader knows what they are about to open without a second query per row. Trimmed in the reconciler
  -- for the reason `desk_sync.last_error` is capped: it arrives from somebody else's row.
  subject_label  TEXT   NOT NULL DEFAULT '',
  -- Whoever is waiting, which is not always whoever the desk is about: a `role_application`'s actor is
  -- the member who filed it, a `desk_sync_stuck` item's actor is the reviewer who clicked approve.
  actor_user_id  BIGINT,
  -- The only link the page may render, and the only one it renders: see the shape decision above.
  desk_path      TEXT   NOT NULL,
  age_anchor     TIMESTAMPTZ NOT NULL,
  priority       TEXT   NOT NULL DEFAULT 'normal'
                 CHECK (priority IN ('low','normal','high','urgent')),
  state          TEXT   NOT NULL DEFAULT 'open'
                 CHECK (state IN ('open','claimed','done','void')),
  -- A claim says who the queue believes is on it. It does not lock the desk: the owning page still
  -- decides whoever arrives there first, which is why there is no claim TTL and no expiry column
  -- (docs/ops-stage-2-approvals-inbox.md §5.2).
  --
  -- `claimed_by` carries no foreign key, and that is a measured result rather than a shortcut. The first
  -- draft declared `REFERENCES ops.staff_account(id) ON DELETE SET NULL`, and the committed Stage 1 case
  -- "the rollback file runs, and an undone transaction leaves the protection intact" then failed with
  -- SQLSTATE 2BP01 — `cannot drop table ops.staff_account because other objects depend on it`. The queue had
  -- attached itself to the register's lifecycle: reverting Stage 1 would have needed Stage 2 reverted first.
  -- What the constraint bought was nothing observable, because a staff row is *ended*, never deleted
  -- (2026-12-20-base-account.sql §3), so `ON DELETE SET NULL` is unreachable by construction, and the readable
  -- record of a claim is `claimed_name`, copied at claim time precisely so it outlives the register changing.
  claimed_by     BIGINT,
  -- Denormalised exactly as `staff_account` does its name and mailbox: a person is ended rather than
  -- deleted, and the row should still say who held it. The name is copied at claim time, so an old claim
  -- reads correctly after the register changes.
  claimed_name   TEXT   NOT NULL DEFAULT '',
  claimed_at     TIMESTAMPTZ,
  resolved_at    TIMESTAMPTZ,
  void_reason    TEXT   NOT NULL DEFAULT '',
  first_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- The reconciler's heartbeat. A row nobody has read since the interval is stale, and the page has to be
  -- able to say so: an inbox that looks fresh while its source service is down is worse than no inbox,
  -- because it is read as "nothing owed" by the person who should have been alerted.
  last_seen_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (kind, subject_id)
);

-- The desk's only scan and the per-kind counts, in one index: the page lists unsettled rows oldest first
-- within a kind, and every read it can make is against that shape. Partial for the reason
-- `desk_sync_due_idx` is (schema.sql:2762) — settled rows are the overwhelming majority of a queue within
-- a week, and an index over all of them is an index that gets dropped to buy write throughput back.
CREATE INDEX IF NOT EXISTS pending_item_open_idx ON ops.pending_item (kind, age_anchor)
  WHERE state IN ('open','claimed');

-- No index for the retention prune. It walks terminal rows by `resolved_at` at most once per operator
-- per quarter, over a table whose live set is counted in tens; adding an index for it would be a guess
-- about a query shape nobody has run yet.

-- ── 2 · the grants this file owes its own table ───────────────────────────────────────────────────
-- Stated here rather than left to tools/db-apply.js, for the reason 2026-12-20-base-account.sql §4 gives:
-- `GRANT … ON ALL TABLES` only covers what exists at that moment, and `--file` deliberately runs nothing
-- else. The sequence is named rather than swept because `pending_item_id_seq` is the only sequence this
-- file creates, and a grant that names a missing object aborts the transaction instead of quietly
-- covering somebody else's.

GRANT SELECT, INSERT, UPDATE, DELETE ON ops.pending_item TO acco_service;
GRANT USAGE, SELECT ON SEQUENCE ops.pending_item_id_seq TO acco_service;

COMMIT;
