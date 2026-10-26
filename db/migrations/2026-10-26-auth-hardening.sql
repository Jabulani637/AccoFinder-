-- AccoFinder · auth hardening and account recovery (Phase 2, 2026-10-26)
--
-- Applies to a database created from db/schema.sql before this change. A fresh install gets the
-- same shape from db/schema.sql itself; the two must stay equal. Because they are equal, this file
-- is also safe — and unnecessary — on a database created from the current db/schema.sql: every
-- statement is IF [NOT] EXISTS-tolerant, so it reports the shape it found rather than aborting on
-- one that is already there.
--
-- Three facts decided this file, both measured on 2026-10-26 with read-only probes
-- (.scratch/acco-email-dupes.cjs and .scratch/acco-prefs-probe.cjs, dev and Azure alike):
--
--   * zero case-insensitive duplicate emails and zero padded or blank ones, so the lower(email)
--     unique index below has no rows to reject and no member needs merging;
--   * zero open OTP codes (every row is consumed or expired), so the plaintext digits can leave;
--   * the only honest "when was this email proved" value in the database is
--     preferences->>'verify_email_verified_at', written by the verify flow itself. It exists for
--     3 of 11 dev users and 1 of 2 Azure users. Those rows are backfilled. The others keep
--     email_verified_at NULL, which means "verified before this column existed" — not a date.
--
-- Nothing here deletes or rewrites a user row, and sessions are untouched: a signed-in member stays
-- signed in. Run it once, inside its own transaction, as the schema owner (acco_owner).

BEGIN;

-- ── 1 · one member, one mailbox, whatever the caps look like ─────────────────────────────────
-- The lookup was already lower(email) = lower(:email) (UserRepository::findByEmail) while the guard
-- was case-sensitive UNIQUE (email). Those two cannot both be true: `Bob@x.com` and `bob@x.com`
-- would each insert, and the lookup would then pick one by LIMIT 1. The generated column makes the
-- stored shape match the lookup, and the index guards it.
ALTER TABLE account.users
  ADD COLUMN IF NOT EXISTS email_normalized TEXT
    GENERATED ALWAYS AS (lower(btrim(email))) STORED;

-- Replaced inside this transaction, and the ALTER above already holds ACCESS EXCLUSIVE on the
-- table, so there is no moment in which another writer can slip a duplicate through. IF EXISTS on
-- both: a database created from the current db/schema.sql never had the constraint and already has
-- the index.
ALTER TABLE account.users DROP CONSTRAINT IF EXISTS users_email_key;
CREATE UNIQUE INDEX IF NOT EXISTS users_email_normalized_key ON account.users (email_normalized);

-- ── 2 · the three states, over the two columns nine services already read ─────────────────────
-- ARCHITECTURE.md §3 makes the account service the identity source of record and the other eight
-- services read is_verified / is_suspended through /api/session/validate. Those two columns stay
-- the model; `status` names the state the specification asks for without inventing a third flag
-- that could disagree with them.
ALTER TABLE account.users
  ADD COLUMN IF NOT EXISTS status TEXT
    GENERATED ALWAYS AS (
      CASE WHEN is_suspended THEN 'SUSPENDED'
           WHEN is_verified   THEN 'ACTIVE'
           ELSE 'PENDING_VERIFICATION' END
    ) STORED;

ALTER TABLE account.users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;

-- NOT NULL DEFAULT now() only stamps rows this migration touches for the first time, which is
-- none of them: an existing row keeps its real history in password_hash's own digest and gets the
-- migration date, meaning "no password change was seen before this point".
ALTER TABLE account.users
  ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ NOT NULL DEFAULT now();

-- The backfill, and the only statement here that writes a value the migration did not invent.
-- The regex is not decoration: preferences is free-form JSONB, and one stray string would abort
-- the whole migration on a cast error. Rows that fail the shape stay NULL.
UPDATE account.users u
   SET email_verified_at = (p.preferences ->> 'verify_email_verified_at')::timestamptz
  FROM account.profiles p
 WHERE p.user_id = u.id
   AND u.is_verified
   AND u.email_verified_at IS NULL
   AND jsonb_typeof(p.preferences -> 'verify_email_verified_at') = 'string'
   AND (p.preferences ->> 'verify_email_verified_at')
         ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?([+-][0-9:]{4,5}|Z)$';

-- ── 3 · a code stops existing as its own digits ──────────────────────────────────────────────
-- Six digits is a 10^6 keyspace: an unsalted sha256 of it is a lookup table away from every live
-- code in the table, and the plaintext column is worse — a SELECT dump is the code list. The hash
-- is HMAC-SHA256 keyed by CF_CODE_SECRET (outside the database) over user_id | purpose | digits,
-- so a code cannot be carried from one purpose to another and a leaked table proves nothing.
ALTER TABLE account.otp_codes ADD COLUMN IF NOT EXISTS code_hash TEXT;
ALTER TABLE account.otp_codes ADD COLUMN IF NOT EXISTS attempts INT NOT NULL DEFAULT 0;
-- Recorded per row, not read from config at verify time: a code issued while the cap was 5 keeps
-- behaving like a 5-attempt code if the deployment lowers it afterwards.
ALTER TABLE account.otp_codes ADD COLUMN IF NOT EXISTS max_attempts INT NOT NULL DEFAULT 5;

CREATE INDEX IF NOT EXISTS otp_codes_user_purpose_idx
  ON account.otp_codes (user_id, purpose, id DESC);

-- Found by running the hardened code against a copy of the dev database: db/schema.sql has allowed
-- 'login_2fa' in this list since the MFA work, but the deployed databases were created from an
-- earlier revision and their constraint still names only three purposes. Every POST /api/mfa/request
-- therefore failed with SQLSTATE 23514 instead of sending a code. This brings the live shape to the
-- documented one; no row is touched.
ALTER TABLE account.otp_codes DROP CONSTRAINT IF EXISTS otp_codes_purpose_check;
ALTER TABLE account.otp_codes ADD CONSTRAINT otp_codes_purpose_check
  CHECK (purpose IN ('verify_phone','verify_email','login_2fa','reset_password'));

DO $$
DECLARE live INT;
BEGIN
  SELECT count(*) INTO live FROM account.otp_codes
   WHERE consumed_at IS NULL AND expires_at > now();

  IF live > 0 THEN
    RAISE EXCEPTION
      'auth-hardening refused: % OTP code(s) are still open and would lose their digits. '
      'They expire within CF_OTP_TTL_MINUTES; rerun this migration after they do.', live
      USING HINT = 'SELECT id, user_id, purpose, expires_at FROM account.otp_codes '
                   'WHERE consumed_at IS NULL AND expires_at > now()';
  END IF;
END $$;

-- Past that guard every remaining digit belongs to a code that can never be used again. A database
-- created from the current db/schema.sql has no such column to drop.
ALTER TABLE account.otp_codes DROP COLUMN IF EXISTS code;

-- ── 4 · a reset link gets its own attempt counter ─────────────────────────────────────────────
-- The token itself is already stored as sha256(raw) and a raw token is 256 bits, so no keyed hash
-- is needed to make it unreadable; the counter is what stops a link from being guessed around.
ALTER TABLE account.password_resets ADD COLUMN IF NOT EXISTS attempts INT NOT NULL DEFAULT 0;

-- No new index here: db/schema.sql already creates password_resets_user_idx (user_id), and a
-- migration that `CREATE INDEX IF NOT EXISTS` over it does nothing while implying it did something.
-- Rehearsing the rollback on a copy is what found that — its DROP would have deleted a schema-owned
-- index. Replacing the existing index with a (user_id, created_at DESC) one is not worth a
-- shape change on a table this size.

-- ── 5 · failed logins land somewhere that can answer "is this caller blocked?" ────────────────
-- There was no such table: AuthService counted OTP resends only, so a password guesser met no
-- counter at all. The bucket is (kind, subject, hashed caller address) — subject-keyed first, so
-- one shared carrier-grade NAT address cannot lock a whole neighbourhood out of somebody's
-- account. The address is hashed rather than stored because this table is read by support staff.
CREATE TABLE IF NOT EXISTS account.auth_throttle (
  bucket           TEXT PRIMARY KEY,
  attempts         INT  NOT NULL DEFAULT 0,
  first_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  blocked_until    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS auth_throttle_last_attempt_idx
  ON account.auth_throttle (last_attempt_at);

-- db-apply.js re-runs the schema grants for tables that exist at apply time; this migration creates
-- a table after that step, so it grants its own. The two roles are not interchangeable, and getting
-- this wrong is not a 500 in a corner of the app: services/account connects as acco_owner — locally
-- and on Azure (docs/deploy-azure.md §4) — so a grant that names only acco_service leaves the login
-- route permission-denied on its very first failed password. The shape of it matches the neighbouring
-- account tables the probe found on dev: acco_owner holds the write privileges, acco_service reads.
GRANT SELECT, INSERT, UPDATE, DELETE ON account.auth_throttle TO acco_owner;
GRANT SELECT ON account.auth_throttle TO acco_service;

COMMIT;

-- Verification, run after this file and before shipping anything that reads it:
--
--   SELECT count(*) FROM account.users;                          -- unchanged from before
--   SELECT count(*) FROM account.users WHERE email_verified_at IS NOT NULL;   -- 3 on dev, 1 on Azure
--   SELECT count(*) FROM information_schema.columns
--    WHERE table_schema = 'account' AND table_name = 'otp_codes' AND column_name = 'code';  -- 0
--   SELECT count(*) FROM account.sessions;                       -- unchanged: nobody signed out
--
-- Rollback: db/migrations/2026-10-26-auth-hardening.rollback.sql, and re-run
-- .scratch/acco-email-dupes.cjs before rolling back — restoring the case-sensitive UNIQUE needs
-- the zero-duplicates answer to still be true.
