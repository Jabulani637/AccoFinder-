-- AccoFinder · rollback of 2026-12-20-base-account.sql
--
-- Revert the deployment FIRST — services/account, then services/ops — and only then run this file.
-- The order is not ceremony. The new account image reads `is_system` on every session validate and
-- refuses to bootstrap a second time when the column is missing; the ops console lists
-- `ops.staff_account` on its people desk. A database returned to the old shape underneath either
-- process fails on its next query, so the code has to stop asking before the columns stop existing.
--
-- What this costs, stated plainly:
--
--   * Dropping the trigger removes the guarantee, not just the mechanism. Between this file running
--     and the previous image being back, *nothing* protects the base account — not deletion, not
--     demotion. That window is the reason the image goes first.
--   * `account.recovery_code` is dropped, and the printed kit in the drawer becomes a list of strings
--     that no longer match any row. Anyone holding those codes must be told to use a password reset
--     instead. The codes are never recoverable from the database: only sha256(code) is stored.
--   * `ops.staff_account` is dropped, and the staff register is gone. The person rows in
--     `account.users` survive — the FK is on `user_id`, and dropping a child table never deletes a
--     parent — so nobody loses an account or their audit history. What is lost is the employment
--     facts (title, department, reporting line) and the per-person permission tokens, which revert to
--     whatever `account.users.role` says.
--   * `DROP … CASCADE` on the column takes the index and the trigger with it; both are also dropped
--     explicitly first so the intent is readable rather than inferred from a cascade.
--
-- The base account row itself is left alone by design. If a real base account was bootstrapped and
-- this file is run, it remains in `account.users` with `role = 'admin'` and behaves like any other
-- administrator: sign-in keeps working, and `AuthService::adminSetRole` can now change it. To end it
-- deliberately, demote it *after* reverting the image, while the old code is back in place.

BEGIN;

-- ── 1 · the protection, in the order it was built ────────────────────────────────────────────────

DROP TRIGGER IF EXISTS account_users_protect_system ON account.users;
DROP FUNCTION IF EXISTS account.protect_system_user();
DROP INDEX IF EXISTS account.users_one_system;

ALTER TABLE account.users
  DROP COLUMN IF EXISTS is_system;

-- ── 2 · the recovery kit ─────────────────────────────────────────────────────────────────────────

DROP INDEX IF EXISTS account.recovery_code_user_idx;
DROP TABLE IF EXISTS account.recovery_code;

-- ── 3 · the staff register ───────────────────────────────────────────────────────────────────────
-- Both secondary indexes first: `staff_account_work_email_live` is unique, and dropping the table
-- would take them anyway, but a rollback that reads in reverse creation order is one a reviewer can
-- check line by line without knowing which cascade reaches what.

DROP INDEX IF EXISTS ops.staff_account_directory_idx;
DROP INDEX IF EXISTS ops.staff_account_work_email_live;
DROP TABLE IF EXISTS ops.staff_account;

COMMIT;
