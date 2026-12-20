-- AccoFinder · rollback of 2026-12-20-approvals-inbox.sql
--
-- Revert the deployment FIRST — services/ops only — and only then run this file. The order matters for one
-- reason and not for style: `server.js`'s inbox sweep reads and writes `ops.pending_item` on a timer, so a
-- console that is still running against a database that stopped having the table logs a failure every
-- `CF_INBOX_INTERVAL_MS` until it is replaced. The previous image does not know the table exists, so the
-- window between the two steps is empty rather than dangerous.
--
-- What this costs, stated plainly:
--
--   * Nothing a customer sees, and nothing that cannot be rebuilt. `ops.pending_item` is a derived index of
--     state owned by other services: dropping it removes the queue's history — who claimed what, and which
--     items were voided with a reason — and the next reconciler pass on a console that still has the desk
--     reproduces every open item from its source, with the original ages, because `age_anchor` came from
--     those rows and not from this table.
--   * What is genuinely lost is that history, and it is the reason the table keeps `done` and `void` rows
--     instead of deleting them. If the inbox has been used to answer "who approved this and when", that
--     answer is in these rows. `staff.review_log` and `staff.user_admin_log` hold the decisions themselves,
--     so nothing here is the only record of a choice.
--   * The claim columns go with it. No desk was locked by a claim, so no desk is left stuck by dropping one.
--
-- Nothing else is touched. The six source tables live in other schemas and other services' ownership; this
-- file never reads or writes them, and `ops.staff_account`, `ops.desk_sync` and every other ops table stay
-- exactly as they were.

BEGIN;

-- Index first, then table: the same reverse-creation order 2026-12-20-base-account.rollback.sql uses, so
-- a reviewer can check the file line by line without working out which cascade reaches what.

DROP INDEX IF EXISTS ops.pending_item_open_idx;
DROP TABLE IF EXISTS ops.pending_item;

-- The grants are dropped with the object — a privilege on a table that no longer exists cannot be
-- exercised — so there is no REVOKE here. Stated because its absence is deliberate.

COMMIT;
