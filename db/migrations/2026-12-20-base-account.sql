-- AccoFinder · the platform base account, the recovery kit, and the staff register, 2026-12-20
--
-- What this file is: the schema half of docs/ops-stage-1-base-account.md. It answers a gap measured on
-- 2026-12-20 rather than a preference: nothing in this repository could produce an admin account —
-- AuthService::register() writes User::DEFAULT_ROLE and ignores a posted role, createInvitedUser() admits
-- only User::INVITED_ROLES (manager|housekeeper|agency), and db/seeds/ carries no staff row — so the
-- console that docs/release-desk-model.md §2 calls the only back office could not be signed into at all.
-- And `adminSetRole` checked only that the new role was a valid word, which meant one signed-in admin
-- could demote every admin, themselves included, with no supported way back in.
--
-- Deliberate shape decisions, each one a reason rather than a preference:
--
--   * The guarantee is a trigger, not a controller. services/ops and services/account are both redeployed
--     from artefacts, and an invariant that lives only in application code survives exactly one careless
--     refactor. A trigger also stops `psql`, and stops a cascading delete arriving from a parent table.
--   * The trigger never consults the actor. There is nothing it needs to permit: a holder who wants a new
--     password or address goes through the password and profile paths, which already gate on the current
--     credential. An actor check would have to be told who is calling by the same connection that can
--     declare anything it likes — services/account connects as acco_owner locally and on Azure
--     (docs/auth-account-recovery.md §9) — and a question that can be answered dishonestly is not a guard.
--   * Partial unique index rather than a CHECK or a reserved id: no magic number in the schema, it survives
--     a dump and restore, and it is the shape the estate already uses for the single platform agency
--     (`agency_one_platform`, db/migrations/2026-12-02-platform-agency.sql).
--   * `is_system` DEFAULT FALSE on every existing row, so this file changes nobody who signed up before it.
--   * `account.recovery_code.status` is one column carrying valid→used→voided rather than two booleans that
--     can disagree, because an unused-and-voided code is a row nobody can explain to a reviewer. The
--     lifecycle vocabulary is copied from ops.mandate and account.role_application on purpose: two consent
--     records in one product that use different words for the same transition is how a reviewer ends up
--     trusting neither.
--   * A code stores `sha256(code)` and never the code, exactly like account.password_resets and
--     account.otp_codes, and for the same reason: a dump of this table must not be a bag of credentials.
--   * `ops.staff_account.permissions` lives in the ops schema rather than on account.users. Identity is the
--     account service's business; who is employed, by which desk, and with what authority is the console's.
--     It also means withdrawing a tab bites on the next click instead of after the 60-second identity cache
--     docs/release-desk-model.md §10 records.
--   * There is no 'owner' role_bundle. Owner authority is `is_system` and nothing else, so no grant write
--     can promote an employee into the permanent account — which is the requirement the bundle column would
--     otherwise quietly defeat.
--   * Grants are stated here rather than trusted to db-apply.js's pass: this file creates two tables *after*
--     the schema grants ran, and `GRANT … ON ALL TABLES` only covers what exists at that moment. Both roles
--     are named because services/account connects as acco_owner and every Node desk connects as acco_service.

BEGIN;

-- ── 1 · the flag, the one-row promise, and the trigger that keeps it ────────────────────────────

ALTER TABLE account.users
  ADD COLUMN IF NOT EXISTS is_system BOOLEAN NOT NULL DEFAULT FALSE;

CREATE UNIQUE INDEX IF NOT EXISTS users_one_system
  ON account.users (is_system) WHERE is_system;

CREATE OR REPLACE FUNCTION account.protect_system_user() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  -- DELETE first, and never read NEW on this branch: in a PL/pgSQL DELETE trigger NEW is an unassigned
  -- record, so touching a field of it raises `record "new" is not assigned yet` — which would abort every
  -- ordinary account deletion in the platform. Measured on the dev cluster 2026-12-20; the first draft of
  -- this function read NEW before it looked at TG_OP, and the probe is what caught it
  -- (.scratch/probe-base-account-trigger.cjs, 11/11 after the fix).
  IF TG_OP = 'DELETE' THEN
    IF OLD.is_system THEN
      RAISE EXCEPTION 'the AccoFinder base account cannot be removed'
        USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  -- An ordinary row: only one thing is refused on the way in, and it is turning into the platform account.
  IF NOT OLD.is_system THEN
    IF NEW.is_system THEN
      RAISE EXCEPTION 'only one platform account may exist'
        USING ERRCODE = '23505';
    END IF;
    RETURN NEW;
  END IF;

  -- The base row. `status` is generated from is_suspended and is_verified (db/schema.sql), so refusing the
  -- flag here is what refuses the state; there is no third column to guard.
  IF NEW.role IS DISTINCT FROM OLD.role THEN
    RAISE EXCEPTION 'the role of the AccoFinder base account is fixed'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.is_suspended IS DISTINCT FROM OLD.is_suspended THEN
    RAISE EXCEPTION 'the AccoFinder base account cannot be suspended'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.is_system IS DISTINCT FROM OLD.is_system THEN
    RAISE EXCEPTION 'the base account cannot be made ordinary'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$fn$;

DROP TRIGGER IF EXISTS account_users_protect_system ON account.users;
CREATE TRIGGER account_users_protect_system
  BEFORE UPDATE OR DELETE ON account.users
  FOR EACH ROW EXECUTE FUNCTION account.protect_system_user();

-- ── 2 · the recovery kit ─────────────────────────────────────────────────────────────────────────
--
-- Single-use codes for the one account that cannot be changed by anyone else. They copy the reset-token
-- construction (docs/auth-account-recovery.md §6) rather than inventing one: 32 random bytes hex, only the
-- sha256 stored, the raw value in no log line and no column.

CREATE TABLE IF NOT EXISTS account.recovery_code (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  -- sha256(hex code), hex-encoded. Same reason as password_resets.token_hash: a read of this table, or a
  -- dump of it, must not hand over working credentials.
  code_hash   TEXT   NOT NULL UNIQUE,
  status      TEXT   NOT NULL DEFAULT 'valid'
              CHECK (status IN ('valid','used','voided')),
  -- Groups one mint, so issuing a new kit can void the outstanding set in one statement instead of by
  -- guessing which rows came from which evening.
  kit_id      TEXT   NOT NULL DEFAULT '',
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Codes outlive a password reset link deliberately: the kit is printed and put in a drawer, and a kit
  -- that expired in twenty minutes is a kit nobody can use. Rotating it is an explicit action
  -- (docs/ops-console-brief.md §8.4), not a calendar accident.
  expires_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS recovery_code_user_idx
  ON account.recovery_code (user_id, status, created_at);

-- ── 3 · the staff register ───────────────────────────────────────────────────────────────────────
--
-- AccoFinder's own employees. NOT the same population as ops.member (one landlord's property team,
-- admin|manager|housekeeper) or ops.agency_member (an agency's staff). Reusing either would put a
-- landlord's housekeeper inside the platform's own permission set, which is the mistake
-- docs/ops-console-brief.md §3 exists to prevent.

CREATE TABLE IF NOT EXISTS ops.staff_account (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id      BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  -- Denormalised for the register screen, the way ops.member already does it: the directory is read more
  -- often than identity changes, and the account service is reached over HTTP, not by joining its schema.
  full_name    TEXT   NOT NULL,
  work_email   TEXT   NOT NULL,
  title        TEXT   NOT NULL DEFAULT '',
  department   TEXT   NOT NULL DEFAULT '',
  reports_to   BIGINT REFERENCES ops.staff_account(id) ON DELETE SET NULL,
  -- The starting point, not the authority: `permissions` is what a desk checks, and a bundle only says what
  -- a person was hired to do before an operator edited the list. The words are validated in
  -- StaffAccountService, matching account.user_mfa.required_for_roles, which is also an unchecked TEXT[].
  role_bundle  TEXT   NOT NULL DEFAULT 'support'
               CHECK (role_bundle IN ('moderator','support','accounts')),
  permissions  TEXT[] NOT NULL DEFAULT '{}',
  status       TEXT   NOT NULL DEFAULT 'invited'
               CHECK (status IN ('invited','active','paused','ended')),
  start_date   DATE,
  -- An account is *ended*, never deleted: the audit rows a person wrote keep naming them, which is the
  -- whole reason one permanent account is worth having.
  end_date     DATE,
  ended_reason TEXT   NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id)
);
-- Two live people may not share a work mailbox; an ended one may be replaced, so the guard excludes
-- 'ended' rather than the whole table. Keyed on the folded address, for the reason users_email_normalized
-- carries (db/schema.sql:9): a case-sensitive unique lets `A@x` and `a@x` both insert.
CREATE UNIQUE INDEX IF NOT EXISTS staff_account_work_email_live
  ON ops.staff_account (lower(work_email)) WHERE status <> 'ended';
CREATE INDEX IF NOT EXISTS staff_account_directory_idx
  ON ops.staff_account (status, role_bundle);

-- ── 4 · the grants this file owes its own tables ─────────────────────────────────────────────────

GRANT USAGE, CREATE ON SCHEMA account TO acco_owner;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA account TO acco_owner;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA account TO acco_owner;

GRANT USAGE ON SCHEMA account TO acco_service;
GRANT SELECT ON account.recovery_code TO acco_service;

GRANT USAGE, CREATE ON SCHEMA ops TO acco_owner;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA ops TO acco_owner;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ops TO acco_owner;

GRANT USAGE ON SCHEMA ops TO acco_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON ops.staff_account TO acco_service;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ops TO acco_service;

COMMIT;
