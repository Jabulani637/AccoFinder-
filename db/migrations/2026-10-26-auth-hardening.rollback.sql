-- AccoFinder · rollback of 2026-10-26-auth-hardening.sql
--
-- Reads as the migration played backwards, one shape at a time. Two facts to hold onto first:
--
--   1. Roll the CODE back before the SCHEMA back. The hardened code reads otp_codes.code_hash and
--      writes nothing to code; the previous code does the opposite. Either version pointed at a
--      database in the other shape fails on every verification, so the order is: revert the
--      deployment, then run this file.
--   2. Re-run the duplicate probe (.scratch/acco-email-dupes.cjs) immediately before this file.
--      Restoring case-sensitive UNIQUE (email) fails — loudly, inside this transaction — if two
--      rows that differ only by case arrived since the migration. That is the answer we want; it
--      is not a reason to weaken the constraint.
--
-- otp_codes.code comes back empty. Its digits were dropped after a guard proved every one of them
-- belonged to a consumed or expired code, so there is nothing honest to restore; the previous
-- version repopulates the column the moment it issues its next code.

BEGIN;

-- ── 5 · the throttle table ───────────────────────────────────────────────────────────────────
DROP TABLE IF EXISTS account.auth_throttle;

-- ── 4 · reset link attempt counter ───────────────────────────────────────────────────────────
-- No index is dropped here. password_resets_user_idx belongs to db/schema.sql, not to this
-- migration; an earlier draft of this file dropped it and the rehearsal on a database copy
-- caught the difference.
ALTER TABLE account.password_resets DROP COLUMN IF EXISTS attempts;

-- ── 3 · the plaintext column returns for the previous version's SQL ──────────────────────────
-- Restored NOT NULL, because that is the shape the previous application version's INSERT requires.
-- (db/schema.sql no longer creates `code` at all — it ships the hardened shape now — so this file
-- rolls a database back to what the OLD CODE needs, which is not the same thing as what a fresh
-- install gets.) Its digits were dropped after a guard proved every one of them belonged to a
-- consumed or expired code, so there is nothing honest to restore: existing rows get the empty
-- string, which matches no real code and is overwritten by the next issue.
-- The one thing this file cannot restore is column ORDER (Postgres appends), so `code` comes back
-- last in otp_codes instead of between channel and purpose. Every statement in the previous
-- version names its columns, so this is cosmetic.
DROP INDEX IF EXISTS account.otp_codes_user_purpose_idx;
ALTER TABLE account.otp_codes DROP COLUMN IF EXISTS max_attempts;
ALTER TABLE account.otp_codes DROP COLUMN IF EXISTS attempts;
ALTER TABLE account.otp_codes DROP COLUMN IF EXISTS code_hash;
ALTER TABLE account.otp_codes ADD COLUMN IF NOT EXISTS code TEXT;
UPDATE account.otp_codes SET code = '' WHERE code IS NULL;
ALTER TABLE account.otp_codes ALTER COLUMN code SET NOT NULL;

-- Codes written while the hardened version ran exist only as HMAC hashes. Under the previous code
-- they could never be verified, so they are closed out rather than left looking usable.
UPDATE account.otp_codes SET consumed_at = now()
 WHERE consumed_at IS NULL AND expires_at > now();

-- otp_codes_purpose_check is deliberately NOT narrowed back to the three purposes the deployed
-- database had. The previous code can still read the widened list, and re-narrowing it would make
-- this rollback abort with 23514 on any login_2fa row issued between the two runs — a rollback that
-- fails halfway is worse than a constraint that stays one value wider than it once was.

-- ── 2 · the state columns the migration added ────────────────────────────────────────────────
ALTER TABLE account.users DROP COLUMN IF EXISTS password_changed_at;
ALTER TABLE account.users DROP COLUMN IF EXISTS email_verified_at;
ALTER TABLE account.users DROP COLUMN IF EXISTS status;

-- ── 1 · back to the case-sensitive guard ─────────────────────────────────────────────────────
DROP INDEX IF EXISTS account.users_email_normalized_key;
ALTER TABLE account.users DROP COLUMN IF EXISTS email_normalized;

-- If this line fails on a unique violation, a case-variant duplicate was created after the
-- migration and the rollback has to stop and merge those two members first. It is left to fail
-- rather than be made tolerant: silently rolling back into a database with two owners of one
-- mailbox is how a password reset starts mailing itself to the wrong person.
ALTER TABLE account.users DROP CONSTRAINT IF EXISTS users_email_key;
ALTER TABLE account.users ADD CONSTRAINT users_email_key UNIQUE (email);

COMMIT;

-- Verification after rollback:
--
--   SELECT count(*) FROM account.users;                     -- unchanged
--   SELECT count(*) FROM account.sessions;                  -- unchanged: a rollback signs nobody out
--   SELECT column_name FROM information_schema.columns
--    WHERE table_schema='account' AND table_name='otp_codes';   -- code back, code_hash gone
--   SELECT conname FROM pg_constraint WHERE conrelid='account.users'::regclass AND conname='users_email_key';
