-- AccoFinder · rollback of 2026-12-20-staff-register.sql
--
-- Revert the deployment FIRST — services/ops only — and only then run this file, the same order
-- 2026-12-20-approvals-inbox.rollback.sql states and for the same reason: the console is the thing that
-- reads this table, and a running console against a database that stopped having it logs a failure on
-- every staff page until it is replaced. The previous image never heard of `ops.staff_invite`, so the
-- window between the two steps is empty rather than dangerous.
--
-- What this costs, stated plainly:
--
--   * Every outstanding invitation, and the link in the person's inbox or chat window that goes with it.
--     That is the real loss and it is a small one: an invite is a courtesy, not a record, and the
--     operator re-invites in four clicks. Anyone who already accepted is unaffected — their seat lives in
--     `ops.staff_account`.
--   * The history of who was invited and never arrived. `staff.user_admin_log` holds the *inviting* act
--     (`staff_invite`, with the mailbox in `detail`), so the answer to "did we ever try to hire this
--     person" survives in the audit trail; what is lost is the structured list and the expiry bookkeeping.
--   * Nothing that a person's access depends on. This table grants nothing: the doors read
--     `ops.staff_account.permissions`, and if the register itself is being rolled back too, the gate is
--     `CF_STAFF_GATE=off` by default, so no door's answer on either side of this file depends on it.
--
-- What is NOT touched, and this is the part to check before running it: `ops.staff_account`, its two
-- indexes, `ops.pending_item`, `ops.desk_sync`, `ops.mandate`, `ops.agency*`, `ops.member` and every other
-- ops object stay exactly as they were. This file drops one table with its two indexes, drops one index in the
-- `staff` schema, and restores one column constraint there (§2/§3 below). It never reads or writes anything
-- else, and dropping the invite table cannot cascade anywhere, because nothing references it — the deliberate
-- absence of foreign keys in the forward file is what makes that true rather than hopeful.

BEGIN;

-- Index first, then table: the reverse-creation order the other two rollbacks use, so a reviewer can check
-- the file line by line without working out which cascade reaches what.

DROP INDEX IF EXISTS ops.staff_invite_expiry;
DROP INDEX IF EXISTS ops.staff_invite_live_email;
DROP TABLE IF EXISTS ops.staff_invite;

-- The grants go with the object — a privilege on a table that no longer exists cannot be exercised — so
-- there is no REVOKE here. Stated because its absence is deliberate.

-- §3 in reverse: the lookup index goes first, because unlike the constraint below it costs nothing to drop and
-- nothing depends on it. `AdminLogRepo.forTarget` and the register's list page fall back to a sequential scan —
-- the state every other writer to this table has been in since the surface existed.
DROP INDEX IF EXISTS staff.user_admin_log_target_idx;

-- §2 in reverse: put the NOT NULL back on the audit column.
--
-- This statement is expected to FAIL on any database where the register has invited a mailbox that never became
-- an account, and that is the correct outcome rather than an inconvenience to be coded around. `SET NOT NULL`
-- scans the column and refuses while a null remains, which is Postgres saying that history written under the
-- relaxed rule cannot be re-narrowed. Two answers exist and only one of them is acceptable:
--
--   * delete the offending audit rows so the constraint fits. This is an audit trail — the rows record that a
--     back-office offer was made to a named mailbox, which is precisely the fact somebody will later ask for.
--     A rollback file that deletes it would be the most damaging line in this directory.
--   * leave the constraint relaxed and revert the code. The column being nullable costs nothing on its own: every
--     existing writer still supplies a target, so a null can only have come from the register. The older console
--     simply never writes one, and the constraint can be restored later by an operator who has decided what to do
--     with those rows.
--
-- So run this file inside a transaction, as it is written: if the ALTER refuses, the table drop rolls back with it
-- and the database is left exactly as it was, with both halves to be reconsidered together.

ALTER TABLE staff.user_admin_log ALTER COLUMN target_id SET NOT NULL;

COMMIT;
