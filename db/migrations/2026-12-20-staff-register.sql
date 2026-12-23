-- AccoFinder · the staff register, 2026-12-20
--
-- What this file is: the schema half of docs/ops-stage-3-staff-register.md, which is brief §3's desk — the
-- platform's own employees, `ops.staff_account`, made writable, and the permission tokens that decide which
-- desk each of them can reach. It creates exactly one table. Everything else it does is two lines against
-- `staff.user_admin_log` (§2, §3) — one column relaxed and one index added — which is the whole of what this
-- stage changes in an object it does not own, and each is argued where it is written.
--
-- Why one table and not two: `ops.staff_account` already carries every column §3 asked for (user id, name,
-- work mailbox, title, department, reports-to, start date, end date, status, the permission array —
-- schema.sql:2777-2805). What it cannot hold is an invitation to somebody who has no account, because
-- `user_id` is NOT NULL REFERENCES account.users(id) (:2779) and identity will not mint a platform role:
-- `User::INVITED_ROLES` is `manager|housekeeper|agency` (services/account/src/Models/User.php:21), and the
-- internal create endpoint is open to any service holding CF_INTERNAL_SECRET. Widening that list so the
-- console can mint back-office staff from a shared secret is the wrong trade, so the register attaches
-- accounts instead of creating them — and the thing that waits for an account is an invite, which is this
-- table.
--
-- Deliberate shape decisions, each a reason rather than a preference:
--
--   * `token` is plaintext, not a hash, and that is the estate's existing convention rather than a lapse:
--     `ops.member.token` (:2430) and `ops.agency.token` are both plaintext UNIQUE, generated as 48 hex
--     (`crypto.randomBytes(24)`), consumed by nulling on accept, and served one generic 404 for unknown,
--     used and revoked alike. The copy is what makes the accept route reviewable against a screen the
--     platform already runs.
--   * `expires_at` is NOT NULL and there is no precedent for it anywhere in the estate — no invite in this
--     database has ever expired. It exists because the seat is privileged: a stale landlord-manager invite
--     opens a building, a stale staff invite opens the back office. The owner's decision §10.5 records the
--     departure. There is deliberately no CHECK `expires_at > created_at`: an expired invite has to be
--     insertable in a test and reconstructable in a rehearsal, and a check that forbids the interesting row
--     is a check that gets dropped the first time somebody needs it.
--   * `accepted_user_id` carries no foreign key, and `invited_by` points at ops' own register without one
--     either. The account may be suspended, renamed, or erased by a service that has never heard of this
--     table, and the console must not be able to block that by having invited somebody. The same argument
--     is in 2026-12-20-approvals-inbox.sql for `subject_id` and in `pending_item` for `actor_user_id`.
--   * `invited_by` + `invited_name` are stored together, denormalised, for the reason `pending_item` pairs
--     `claimed_by` with `claimed_name`: the inviter may themselves be ended by the time anyone asks who
--     invited this person, and an audit-adjacent fact must survive the disappearance of its author.
--   * Two live invites may not share a mailbox; a cancelled one must not block a re-invite. Hence the
--     partial unique on `lower(work_email) WHERE state = 'pending'` — the fold is the same one
--     `staff_account_work_email_live` (:2802) and `users_email_normalized` carry, because a
--     case-sensitive unique lets `A@x` and `a@x` both insert.
--   * `expired` is a state, never a deletion. "Who was invited to what, and did they ever arrive" is the
--     question this table exists to answer, and a row that vanishes at its deadline cannot answer it. No
--     timer writes it: the service treats `state = 'pending' AND expires_at < now()` as expired on read and
--     records the transition when somebody acts on the row, because this stage has no reason to add a
--     second sweep to a host that already runs two.
--   * `permissions TEXT[]` is not constrained here either, and that is the one place this file declines to
--     do what the schema comment above `staff_account` (:2771-2774) promises. The comment says the words
--     "are validated in StaffAccountService"; no such file exists today (measured 2026-12-20: nothing in
--     services/ops matches "StaffAccount"), which is a Stage 1 report rather than a Stage 3 obstacle. The
--     validation lands in `src/core/staffDesks.js`, and keeping the DDL word-agnostic is what lets the
--     vocabulary change without a migration.

BEGIN;

-- ── 1 · the pending invitation ───────────────────────────────────────────────────────────────────

CREATE TABLE IF NOT EXISTS ops.staff_invite (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  work_email    TEXT   NOT NULL,
  full_name     TEXT   NOT NULL,
  title         TEXT   NOT NULL DEFAULT '',
  department    TEXT   NOT NULL DEFAULT '',
  role_bundle   TEXT   NOT NULL DEFAULT 'support'
                CHECK (role_bundle IN ('moderator','support','accounts')),
  -- The seat as offered. `staff_account.permissions` is the seat as held; the accept step copies this
  -- array into it and never the other way round, so editing a live seat cannot rewrite an outstanding
  -- invitation, and an invitation cannot silently widen a seat that has already been filled.
  permissions   TEXT[] NOT NULL DEFAULT '{}',
  token         TEXT   NOT NULL,
  invited_by    BIGINT,
  invited_name  TEXT   NOT NULL DEFAULT '',
  expires_at    TIMESTAMPTZ NOT NULL,
  state         TEXT   NOT NULL DEFAULT 'pending'
                CHECK (state IN ('pending','accepted','cancelled','expired')),
  accepted_user_id BIGINT,
  accepted_at   TIMESTAMPTZ,
  cancel_reason TEXT   NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (token)
);

-- One live invitation per mailbox, and only live ones count.
CREATE UNIQUE INDEX IF NOT EXISTS staff_invite_live_email
  ON ops.staff_invite (lower(work_email)) WHERE state = 'pending';
-- The expiry list the register page shows and the accept route must consult. Partial for the standing
-- reason in this estate (`desk_sync_due_idx`, `pending_item_open_idx`): settled rows become the bulk of
-- the table within a quarter, and an index over all of them is bought with every write.
CREATE INDEX IF NOT EXISTS staff_invite_expiry
  ON ops.staff_invite (expires_at) WHERE state = 'pending';

-- No index on `accepted_user_id`. The table's live set is the size of a hiring plan, not of a customer
-- base; a `seq scan` over it is the right answer until somebody can name a query that needs another.

-- ── 2 · the one relaxation the register's audit trail needs ──────────────────────────
--
-- `staff.user_admin_log` requires both of its id columns to name a real account: NOT NULL *and* a foreign key to
-- `account.users` on each (schema.sql:1765-1766). That shape was drawn when every logged act had a member account
-- on the end of it — suspend, reinstate, verify, re-label — and it has held for every writer since.
--
-- The register writes two acts that do not fit it: an invitation, and the withdrawal of one. Both are about a
-- *mailbox*, and §3 of docs/ops-stage-3-staff-register.md is the whole reason this table exists — at the moment an
-- offer is made there may be no account holding that address, and identity will not mint one. So the target of
-- those two audit rows does not exist yet, and may never come to exist.
--
-- Three ways out, and only one of them tells the truth in both directions:
--
--   * skip the audit write when there is no account. Then whether "who was given back-office access" can be
--     answered from /admin/audit depends on whether the invitee happened to already own an account, which is an
--     accident of registration history and not a design.
--   * aim the row at the acting administrator. Cheap, and it corrupts the column's meaning: `target_id` would
--     sometimes read "done to" and sometimes "done by", and `AdminLogRepo.forTarget` — which is the history box on
--     a member's page — would list the invitations that person sent as things that were done to them.
--   * let the target be absent. NULL is what "not an account yet" means in a schema; the foreign key already
--     permits a null; and every reader of this table was written for the case without knowing it
--     (`AuditFeedService.js:220` → `nameOf()` answers '—' for a falsy id, and `admin-audit.ejs:179-192` prints '—'
--     and suppresses the Open button under `if (row.target_id)`). The view is already correct; only the DDL
--     disagrees with it.
--
-- Dropping NOT NULL is a catalog flip — no rewrite, no data movement — and it narrows nothing: no door, service or
-- report reads `target_id` as authority. Existing writers always supply a value, so their rows are unchanged.

ALTER TABLE staff.user_admin_log ALTER COLUMN target_id DROP NOT NULL;

-- ── 3 · the lookup index the register's own list page needs ──────────────────────────
--
-- `repositories/StaffAccountRepo.js:92-95` asks, for every seat on the page, what the last thing done to that
-- person was: two correlated subqueries over `staff.user_admin_log` per row. The only index that table has is its
-- primary key (measured: `pg_indexes` for staff.user_admin_log returns `user_admin_log_pkey`, one row).
--
-- With 20 seats and 500 audit rows the read costs 4.4ms and the plan says
-- `Seq Scan on user_admin_log … Rows Removed by Filter: 477` — twice, once per seat. Free today, quadratic
-- tomorrow, and the table it scans is an audit trail: it only ever grows, on a platform whose whole purpose is to
-- accumulate decisions. `AdminLogRepo.forTarget` (:69-78), the history box on a member's page, has had the same
-- shape since the surface came over from the staff desk, so this index pays for an existing read as well as the new
-- one, and it is the reason the register page is allowed to keep the two columns instead of dropping them.
--
-- The column order is the query's: `target_id` for the filter, then `at DESC, id DESC`, so both
-- `ORDER BY a.at DESC, a.id DESC LIMIT 1` and `max(a.at)` come straight off the index with no sort. Not partial,
-- unlike `pending_item_open_idx` and `staff_invite_expiry` above: every audit row stays a lookup candidate for the
-- rest of its life, so a predicate there would only decide which history the page is permitted to find.

CREATE INDEX IF NOT EXISTS user_admin_log_target_idx ON staff.user_admin_log (target_id, at DESC, id DESC);

-- ── 4 · the grants this file owes its own table ───────────────────────────────────────────────────
-- Stated here rather than left to tools/db-apply.js, for the reason 2026-12-20-base-account.sql §4 and
-- 2026-12-20-approvals-inbox.sql §2 both give: `GRANT … ON ALL TABLES` only covers what exists at the
-- moment it runs. The sequence is named rather than swept because `staff_invite_id_seq` is the only
-- sequence this file creates, and a grant that names a missing object aborts the transaction instead of
-- quietly covering somebody else's.

GRANT SELECT, INSERT, UPDATE, DELETE ON ops.staff_invite TO acco_service;
GRANT USAGE, SELECT ON SEQUENCE ops.staff_invite_id_seq TO acco_service;

COMMIT;
