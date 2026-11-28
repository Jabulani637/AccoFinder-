-- AccoFinder · rollback of 2026-10-27-signin-handoff.sql
--
-- Revert the image FIRST. A deployment that mints tickets cannot run against this shape: the
-- cross-host sign-in INSERT would fail. With the previous image back, nothing reads either object,
-- so these statements drop only what no code touches.
--
-- Dropping family_token_hash costs no session. Every row keeps its own token_hash, its own expiry
-- and its own user agent; only the grouping that lets one logout end a handoff's second session
-- goes away, which is precisely the behaviour that existed before the migration.

BEGIN;

DROP TABLE IF EXISTS account.signin_tickets;
DROP INDEX IF EXISTS account.sessions_family_idx;
ALTER TABLE account.sessions DROP COLUMN IF EXISTS family_token_hash;

COMMIT;
