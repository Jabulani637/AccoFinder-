-- AccoFinder platform schema (PostgreSQL 14+)

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============ account (owned by services/account PHP — identity source of record) ============
CREATE SCHEMA IF NOT EXISTS account;

CREATE TABLE IF NOT EXISTS account.users (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email         TEXT NOT NULL,
  -- The uniqueness guard sits on the form the lookup uses. UserRepository::findByEmail asks
  -- lower(email) = lower(:email), so a case-sensitive UNIQUE (email) cannot also be true: `Bob@x.com`
  -- and `bob@x.com` would each insert and the lookup would then pick one of them by LIMIT 1 — one
  -- mailbox, two owners, and a password reset that mails whichever row the scan met first.
  -- Added, with the three columns below, by db/migrations/2026-10-26-auth-hardening.sql §1–2.
  email_normalized TEXT GENERATED ALWAYS AS (lower(btrim(email))) STORED,
  phone         TEXT UNIQUE,
  -- PHP password_hash() output: Argon2id on a runtime that has it (CF_PASSWORD_ALGORITHM), bcrypt
  -- where it does not. password_verify()/crypt() read either digest, and a bcrypt hash is upgraded
  -- transparently on the next correct login (AuthService::rehashOnLogin).
  password_hash TEXT NOT NULL,
  full_name     TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('seeker','landlord','provider','staff','admin','manager','housekeeper','agency')),
  -- The platform account. Exactly one row may carry it (users_one_system below) and the trigger under it
  -- refuses every change that would unmake the guarantee, whoever asks. Placed beside `role` rather than at
  -- the end of the list because that is the question it answers: `role = 'admin'` says what a person may
  -- reach, this says the account is the company and is not anybody's to remove. Added by
  -- db/migrations/2026-12-20-base-account.sql §1; docs/ops-console-brief.md §2 is why it exists.
  is_system     BOOLEAN NOT NULL DEFAULT false,
  is_verified   BOOLEAN NOT NULL DEFAULT false,
  is_suspended  BOOLEAN NOT NULL DEFAULT false,
  -- The account states the recovery spec names, derived from the two flags above rather than stored
  -- beside them as a third boolean that could disagree with the pair.
  status        TEXT GENERATED ALWAYS AS (
                                        CASE WHEN is_suspended THEN 'SUSPENDED'
                                             WHEN is_verified   THEN 'ACTIVE'
                                             ELSE 'PENDING_VERIFICATION' END
                                    ) STORED,
  -- NULL means "proved before this column existed", not "never proved": the migration backfills only
  -- the rows whose verification date is honestly recorded in preferences, and invents nothing.
  email_verified_at TIMESTAMPTZ,
  password_changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  avatar_seed   TEXT NOT NULL DEFAULT substr(md5(random()::text), 1, 16),
  -- The two granted desks. `role` says which hat the account signed up wearing; these say what the platform has
  -- approved, which is a question with a separate history (an account can hold both). Written only in the same
  -- transaction as the approved account.role_application row, and rebuildable from it — db/migrations/
  -- 2026-12-15-role-grants.sql §1 explains why the answer sits on the user row instead of being joined per request.
  can_host      BOOLEAN NOT NULL DEFAULT false,
  can_provider  BOOLEAN NOT NULL DEFAULT false,
  -- Which desk the member lands on. Kept separate from the grants because a host who mostly rents still wants to
  -- arrive at the mart.
  last_desk     TEXT NOT NULL DEFAULT 'web'
                CHECK (last_desk IN ('web','portal','provider','ops','staff')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_normalized_key ON account.users (email_normalized);
-- Not UNIQUE (email): see email_normalized. A database created before 2026-10-26 still carries the
-- constraint and the migration drops it; a fresh one never has it.

-- The one-platform-account promise, and the thing that keeps it. Partial unique index rather than a CHECK
-- or a reserved id: no magic number in the schema, it survives a dump and restore, and it is the shape the
-- estate already uses for the single platform agency (agency_one_platform,
-- db/migrations/2026-12-02-platform-agency.sql).
CREATE UNIQUE INDEX IF NOT EXISTS users_one_system ON account.users (is_system) WHERE is_system;

-- Mirrors db/migrations/2026-12-20-base-account.sql §1 character for character; the auth suite replays
-- both files in deployment order and the second application is what proves they agree.
--
-- The trigger never consults the actor because there is nothing it needs to permit: a base-account holder
-- who wants a new password or address goes through the password and profile paths, which already gate on
-- the current credential. An actor check would have to be told who is calling by the same connection that
-- can declare anything it likes — services/account connects as acco_owner locally and on Azure
-- (docs/auth-account-recovery.md §9) — and a question that can be answered dishonestly is not a guard.
CREATE OR REPLACE FUNCTION account.protect_system_user() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  -- DELETE first, and never read NEW on this branch: in a PL/pgSQL DELETE trigger NEW is an unassigned
  -- record, so touching a field of it raises `record "new" is not assigned yet` — which would abort every
  -- ordinary account deletion in the platform.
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

  -- The base row. `status` is generated from is_suspended and is_verified, so refusing the flag here is
  -- what refuses the state; there is no third column to guard.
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

-- One row carries both halves of a desk application: what the member asked for, and whether the platform said
-- yes. 'approved' IS the grant — there is no second grants table to fall out of step with it. The host and
-- provider forms ask for different things, so the form itself lives in `answers` and the decisions live in
-- columns the queue filters on. ops.mandate is the precedent for the status vocabulary.
CREATE TABLE IF NOT EXISTS account.role_application (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id         BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  kind            TEXT   NOT NULL CHECK (kind IN ('host','provider')),
  status          TEXT   NOT NULL DEFAULT 'draft'
                  CHECK (status IN ('draft','pending','action_required',
                                    'approved','declined','withdrawn','suspended')),
  answers         JSONB  NOT NULL DEFAULT '{}'::jsonb,
  -- A storage key on the account service's disk, never a public URL: an ownership document is not a listing
  -- photo and does not get to live behind CF_MEDIA_BASE.
  document_path   TEXT,
  document_mime   TEXT,
  document_bytes  INT,
  document_name   TEXT,
  submitted_at    TIMESTAMPTZ,
  decided_by      BIGINT REFERENCES account.users(id),
  decided_at      TIMESTAMPTZ,
  reason          TEXT   NOT NULL DEFAULT '',
  requested_item  TEXT   NOT NULL DEFAULT '',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, kind)
);
CREATE INDEX IF NOT EXISTS role_application_queue_idx
  ON account.role_application (kind, status, submitted_at);
CREATE INDEX IF NOT EXISTS role_application_user_idx
  ON account.role_application (user_id, kind, status);

CREATE TABLE IF NOT EXISTS account.profiles (
  user_id    BIGINT PRIMARY KEY REFERENCES account.users(id) ON DELETE CASCADE,
  about      TEXT DEFAULT '',
  city       TEXT DEFAULT '',
  preferences JSONB DEFAULT '{}'::jsonb,    -- seekers: desired type/budget; landlords: agency info
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Social logins are linked to an existing local account only. This keeps identity ownership
-- in the central account service and avoids "provider account without a local user" conflicts.
CREATE TABLE IF NOT EXISTS account.auth_providers (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id          BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  provider         TEXT NOT NULL CHECK (provider IN ('google','microsoft','apple')),
  provider_user_id TEXT NOT NULL,
  email            TEXT NOT NULL DEFAULT '',
  email_verified   BOOLEAN NOT NULL DEFAULT false,
  access_token_enc TEXT NOT NULL DEFAULT '',
  refresh_token_enc TEXT NOT NULL DEFAULT '',
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at     TIMESTAMPTZ,
  UNIQUE (provider, provider_user_id),
  UNIQUE (user_id, provider)
);
CREATE INDEX IF NOT EXISTS auth_providers_user_idx ON account.auth_providers (user_id);

-- MFA state controlled by the account service. Default channel is email; SMS remains an
-- allowed alternate or backup. Landlord role is required to enroll in 2FA and login with it.
CREATE TABLE IF NOT EXISTS account.user_mfa (
  user_id            BIGINT PRIMARY KEY REFERENCES account.users(id) ON DELETE CASCADE,
  is_enabled         BOOLEAN NOT NULL DEFAULT false,
  required_for_roles TEXT[] NOT NULL DEFAULT '{}',
  default_channel    TEXT NOT NULL DEFAULT 'email' CHECK (default_channel IN ('email','sms')),
  backup_sms_enabled BOOLEAN NOT NULL DEFAULT false,
  last_verified_at   TIMESTAMPTZ,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS user_mfa_roles_idx ON account.user_mfa USING GIN (required_for_roles);

-- Passkeys / WebAuthn credentials prove device-bound ownership of the local account.
CREATE TABLE IF NOT EXISTS account.passkeys (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id      BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL UNIQUE,
  public_key   TEXT NOT NULL,
  rp_id        TEXT NOT NULL DEFAULT '',
  counter      BIGINT NOT NULL DEFAULT 0,
  transports   TEXT[] NOT NULL DEFAULT '{}',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_used_at TIMESTAMPTZ,
  UNIQUE (user_id, credential_id)
);
CREATE INDEX IF NOT EXISTS passkeys_user_idx ON account.passkeys (user_id);

-- Server-side sessions only (no JWT), per Auth brief. token_hash = hex(sha256(cookie_value))
--
-- family_token_hash groups the sessions that one sign-in produced. A sign-in can legitimately
-- produce two: the cookie the account host wrote, and the cookie the web host wrote after
-- redeeming a sign-in ticket (below) — the two hosts cannot share one cookie, so each needs its
-- own row to carry its own lifetime and user agent. "Log out" has to end both, otherwise signing
-- out on one site would leave a live session on the other. A row's family is its own hash when it
-- started the sign-in itself.
CREATE TABLE IF NOT EXISTS account.sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  -- Brief §4 / migrations/2026-12-16-host-step-up.sql: when this session last answered a second factor, which is
  -- what opens the Host Portal's protected pages. Per session rather than per member on purpose — logout, a
  -- password reset and a suspension all delete these rows, and each of them now takes the remembered
  -- verification with it. NULL = this session has never answered one.
  mfa_verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  user_agent TEXT DEFAULT '',
  family_token_hash TEXT
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON account.sessions (user_id);
CREATE INDEX IF NOT EXISTS sessions_family_idx ON account.sessions (family_token_hash);

-- One-time sign-in tickets (2026-10-27). The browser on the account host cannot carry a session
-- cookie to the web host, because those two addresses share no registrable domain — on
-- *.azurewebsites.net every browser discards a shared Domain= (public suffix), and RFC 6265 says
-- the same about any domain that does not cover the host that answered. So the session is carried
-- across by a ticket the *server* redeems: the account host mints it when it has just confirmed a
-- kept session and is sending the member to a different host, and the destination host swaps it
-- over X-Internal-Token for a session of its own.
--
-- Only the sha256 of the ticket is stored, same rule as session tokens. `audience` is the host the
-- ticket was minted for, so a ticket handed to acco-web can never be redeemed by another service.
-- The row is never deleted: consumed_at is what makes a second redemption fail, and it keeps the
-- audit trail of who handed a session to whom.
CREATE TABLE IF NOT EXISTS account.signin_tickets (
  ticket_hash TEXT PRIMARY KEY,
  session_token_hash TEXT NOT NULL,
  family_token_hash TEXT NOT NULL,
  user_id    BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  audience   TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS signin_tickets_expiry_idx ON account.signin_tickets (expires_at);

-- One-time codes. The digits never land in the database: code_hash is
-- HMAC-SHA256(CF_CODE_SECRET, user_id | purpose | digits), so a leaked table is not a code list and a
-- code cannot be carried from one purpose to another. max_attempts is recorded per row rather than
-- read from config at verify time, so a code issued while the cap was 5 keeps behaving like a
-- 5-attempt code if a later deployment lowers it. Nullable code_hash only matches the shape the
-- migration had to add to rows that predate it; the service writes it on every INSERT.
CREATE TABLE IF NOT EXISTS account.otp_codes (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  channel    TEXT NOT NULL CHECK (channel IN ('email','sms')),
  code_hash  TEXT,
  purpose    TEXT NOT NULL CHECK (purpose IN ('verify_phone','verify_email','login_2fa','reset_password')),
  attempts   INT NOT NULL DEFAULT 0,
  max_attempts INT NOT NULL DEFAULT 5,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS otp_codes_user_purpose_idx ON account.otp_codes (user_id, purpose, id DESC);

-- SMTP password-reset link (Phase 3 brief §5): time-limited, single use. The token
-- itself is never stored, only its sha256 hash, same rule as session tokens. A raw token is 256
-- bits, so the hash is about unreadability, not guessability — `attempts` is what stops a link from
-- being guessed around.
CREATE TABLE IF NOT EXISTS account.password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at    TIMESTAMPTZ,
  attempts   INT NOT NULL DEFAULT 0,
  created_ip TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS password_resets_user_idx ON account.password_resets (user_id);

-- Failed logins, OTP guesses and resend bursts, in one table so any request can be answered with
-- "is this caller blocked?" before the password is touched. The bucket is
-- kind | subject | hashed caller address: subject-keyed first, so one shared carrier-grade NAT
-- address cannot lock a whole neighbourhood out of somebody's account, and the address is hashed
-- because this table is read by support staff.
CREATE TABLE IF NOT EXISTS account.auth_throttle (
  bucket           TEXT PRIMARY KEY,
  attempts         INT  NOT NULL DEFAULT 0,
  first_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_attempt_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  blocked_until    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS auth_throttle_last_attempt_idx ON account.auth_throttle (last_attempt_at);

-- The recovery kit for the one account nobody else can change (db/migrations/2026-12-20-base-account.sql §2).
-- Single-use codes, copied from the reset-token construction rather than invented: 32 random bytes hex,
-- only the sha256 stored, the raw value in no column and no log line. `status` carries valid→used→voided in
-- one column instead of two booleans that can disagree, in the vocabulary ops.mandate and
-- account.role_application already use. `kit_id` groups one mint so issuing a new kit can void the
-- outstanding set in one statement. `expires_at` is nullable on purpose: a printed kit lives in a drawer,
-- and a kit that expired in twenty minutes is a kit nobody can use — rotating it is an explicit action
-- (docs/ops-console-brief.md §8.4), not a calendar accident.
CREATE TABLE IF NOT EXISTS account.recovery_code (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  code_hash   TEXT   NOT NULL UNIQUE,
  status      TEXT   NOT NULL DEFAULT 'valid'
              CHECK (status IN ('valid','used','voided')),
  kit_id      TEXT   NOT NULL DEFAULT '',
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS recovery_code_user_idx
  ON account.recovery_code (user_id, status, created_at);

-- What a landlord needs before offering a lease: who the tenant is, where they
-- live, how they earn, who to call in an emergency. Owned by services/account;
-- every other service reaches it through /api/tenant-profile* (CONTRACTS §4).
-- No service outside account ever reads this table, and the ID number is only
-- ever stored as an AES-256-GCM envelope (see account/src/Core/Crypto.php).
CREATE TABLE IF NOT EXISTS account.tenant_profiles (
  user_id         BIGINT PRIMARY KEY REFERENCES account.users(id) ON DELETE CASCADE,

  -- who you are
  first_name      TEXT NOT NULL DEFAULT '',
  last_name       TEXT NOT NULL DEFAULT '',
  id_type         TEXT NOT NULL DEFAULT 'sa_id' CHECK (id_type IN ('sa_id','passport','refugee_permit','none')),
  id_number_enc   TEXT NOT NULL DEFAULT '',        -- "v1:iv:tag:ciphertext", never the digits
  id_number_tail  TEXT NOT NULL DEFAULT '',        -- last 4, safe to print on a list
  nationality     TEXT NOT NULL DEFAULT '',
  date_of_birth   DATE,
  gender          TEXT NOT NULL DEFAULT '' CHECK (gender IN ('','male','female','other','prefer_not_to_say')),

  -- where you are
  country         TEXT NOT NULL DEFAULT '',
  province        TEXT NOT NULL DEFAULT '',
  city            TEXT NOT NULL DEFAULT '',
  suburb          TEXT NOT NULL DEFAULT '',
  street          TEXT NOT NULL DEFAULT '',
  postal_code     TEXT NOT NULL DEFAULT '',

  -- how you pay
  employment_status TEXT NOT NULL DEFAULT '' CHECK (employment_status IN ('','employed','self_employed','part_time','student','retired','unemployed','other')),
  occupation      TEXT NOT NULL DEFAULT '',
  employer_name   TEXT NOT NULL DEFAULT '',
  employer_phone  TEXT NOT NULL DEFAULT '',
  monthly_income  NUMERIC(12,2),
  bank_name       TEXT NOT NULL DEFAULT '',
  bank_account_enc TEXT NOT NULL DEFAULT '',   -- "v1:iv:tag:ciphertext", never the digits
  bank_account_tail TEXT NOT NULL DEFAULT '',  -- last 4, safe to print on a list
  bank_branch_code TEXT NOT NULL DEFAULT '',

  -- who and what you bring
  occupants       INT NOT NULL DEFAULT 1 CHECK (occupants >= 0 AND occupants <= 20),
  has_vehicle     BOOLEAN NOT NULL DEFAULT false,
  vehicle_desc    TEXT NOT NULL DEFAULT '',
  has_pets        BOOLEAN NOT NULL DEFAULT false,
  pet_desc        TEXT NOT NULL DEFAULT '',
  smokes          BOOLEAN NOT NULL DEFAULT false,
  likes           TEXT NOT NULL DEFAULT '',    -- optional: how they live, what they enjoy

  -- next of kin
  kin_name        TEXT NOT NULL DEFAULT '',
  kin_relation    TEXT NOT NULL DEFAULT '',
  kin_phone       TEXT NOT NULL DEFAULT '',
  kin_email       TEXT NOT NULL DEFAULT '',
  kin_address     TEXT NOT NULL DEFAULT '',

  -- referees: [{name, relation, phone, years}] — a previous landlord is the usual one
  referees        JSONB NOT NULL DEFAULT '[]'::jsonb,

  -- the tenant's standing permission to hand this row to a landlord they apply to
  share_consent_at TIMESTAMPTZ,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One landlord's copy of one application, frozen at the moment the tenant
-- applied. The token is the only handle another service ever holds; the tenant
-- editing their profile afterwards does not rewrite what a landlord already saw.

-- Mirror of the migration's section 8: the two fields a placement letter needs. Kept as ALTERs at
-- the foot of the table rather than folded into the CREATE above, so the column order in a fresh
-- install matches the order a migrated database ended up with. account.tenant_profiles IS the
-- student record (owner decision 2026-11-25): a seeker is a tenant with a placement.
-- ── 8 · the student fields a placement letter needs (§11, §16) ─────────────────────────────────
-- account.tenant_profiles already holds the person: name, id_type, gender, employment_status with
-- 'student' among its values, and the encrypted id_number_enc. Two columns are missing for a
-- university residence letter.
-- What the privilege block does to them matters as much as the columns: tools/db-apply.js ends its
-- account section with `REVOKE ALL ON account.tenant_profiles, account.profile_shares FROM
-- acco_service`, and measured across all ten services' source, no Node service names either table
-- once (services/web/src/core/Db.js:15 documents that revocation as the point; the only thing an
-- application carries toward an applicant's personal record is the opaque disclosure_token). New
-- columns inherit the revocation, so this is a decision about SHAPE, not about access: institution
-- and student_number are read and written by services/account, which connects as acco_owner, and a
-- placement letter asks that service for them the way the acceptance letter already asks it for the
-- rest of the person (CONTRACTS §1). The gap is not to be closed by granting portal or staff SELECT
-- on tenant_profiles — that is the one privilege this database refused deliberately.
ALTER TABLE account.tenant_profiles ADD COLUMN IF NOT EXISTS institution     TEXT NOT NULL DEFAULT '';
ALTER TABLE account.tenant_profiles ADD COLUMN IF NOT EXISTS student_number  TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS account.profile_shares (
  token             TEXT PRIMARY KEY,
  user_id           BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  listing_id        BIGINT NOT NULL,
  landlord_user_id  BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  snapshot          JSONB NOT NULL,          -- every field except the raw ID number and bank account
  id_number_enc     TEXT NOT NULL DEFAULT '',
  bank_account_enc  TEXT NOT NULL DEFAULT '',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, listing_id)
);
CREATE INDEX IF NOT EXISTS profile_shares_landlord_idx ON account.profile_shares (landlord_user_id);

-- Idempotent so an existing dev box picks these up by re-running this file.
ALTER TABLE account.tenant_profiles ADD COLUMN IF NOT EXISTS likes            TEXT NOT NULL DEFAULT '';
ALTER TABLE account.tenant_profiles ADD COLUMN IF NOT EXISTS bank_name        TEXT NOT NULL DEFAULT '';
ALTER TABLE account.tenant_profiles ADD COLUMN IF NOT EXISTS bank_account_enc TEXT NOT NULL DEFAULT '';
ALTER TABLE account.tenant_profiles ADD COLUMN IF NOT EXISTS bank_account_tail TEXT NOT NULL DEFAULT '';
ALTER TABLE account.tenant_profiles ADD COLUMN IF NOT EXISTS bank_branch_code TEXT NOT NULL DEFAULT '';
ALTER TABLE account.profile_shares  ADD COLUMN IF NOT EXISTS bank_account_enc TEXT NOT NULL DEFAULT '';

-- ============ listings (owned by services/portal; staff transitions status; web reads) ============
CREATE SCHEMA IF NOT EXISTS listings;

SET search_path TO listings;

CREATE TABLE IF NOT EXISTS taxonomy_category (
  id   INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS taxonomy_type (
  id          INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  category_id INT NOT NULL REFERENCES taxonomy_category(id),
  slug        TEXT NOT NULL UNIQUE,
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS amenity (
  id   INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS listing (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  landlord_id  BIGINT NOT NULL REFERENCES account.users(id),
  type_id      INT REFERENCES listings.taxonomy_type(id),
  title        TEXT NOT NULL,
  description  TEXT NOT NULL DEFAULT '',
  address      TEXT NOT NULL DEFAULT '',
  city         TEXT NOT NULL DEFAULT '',
  lat          DOUBLE PRECISION,
  lng          DOUBLE PRECISION,
  capacity     INT NOT NULL DEFAULT 1,
  rooms        INT NOT NULL DEFAULT 1,
  bathrooms    INT NOT NULL DEFAULT 1,
  area_sqm     NUMERIC(8,2),
  rent_zar     NUMERIC(12,2) NOT NULL DEFAULT 0,
  deposit_zar  NUMERIC(12,2) NOT NULL DEFAULT 0,
  period       TEXT NOT NULL DEFAULT 'month' CHECK (period IN ('week','month','year')),
  min_lease_months INT NOT NULL DEFAULT 6,
  available_from DATE NOT NULL DEFAULT CURRENT_DATE,
  available_to   DATE,
  status       TEXT NOT NULL DEFAULT 'draft'
               CHECK (status IN ('draft','submitted','live','rejected','deactivated')),
  reject_reason TEXT,
  taken_down_by  BIGINT,          -- staff who took a live listing down; a landlord cannot undo this
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS listing_status_idx ON listing (status);
CREATE INDEX IF NOT EXISTS listing_landlord_idx ON listing (landlord_id);
CREATE INDEX IF NOT EXISTS listing_city_idx ON listing (lower(city));

-- Idempotent so an existing dev box picks this up by re-running this file.
ALTER TABLE listings.listing ADD COLUMN IF NOT EXISTS taken_down_by BIGINT;
-- The suburb on its own, so a seeker's card can say "Wynberg, Cape Town" without the street
-- being revealed (the address column is withheld until the first message). A unit inherits
-- its property's suburb and only overrides it when the unit really is on the next street.
ALTER TABLE listings.listing ADD COLUMN IF NOT EXISTS suburb TEXT NOT NULL DEFAULT '';

-- CONTRACTS §10: the acceptance letter a landlord writes for THIS listing. `{token}`
-- placeholders (see services/portal/src/services/AcceptanceLetter.js) are filled from the
-- application at decision time, so one stored template reads correctly for every applicant.
-- An empty letter means "send AccoFinder's standard wording", not "send nothing".
ALTER TABLE listings.listing ADD COLUMN IF NOT EXISTS approval_letter TEXT NOT NULL DEFAULT '';
-- How the landlord wants that letter delivered: a subset of inapp|email|sms. The notify
-- engine still narrows it by plan entitlement, the applicant's preferences and quota.
ALTER TABLE listings.listing ADD COLUMN IF NOT EXISTS approval_channels TEXT[] NOT NULL DEFAULT '{inapp}';

-- ============ hybrid pricing (docs/hybrid-pricing-brief.md §2–§4) ============
-- How the landlord wants THIS listing priced. `fixed` is what every existing listing already
-- did, so the default keeps the whole catalogue behaving as it does today; a listing only
-- becomes negotiable when the landlord opts in. `both` is the third mode in the brief's table:
-- the seeker is offered "Apply at R6,500 now" AND "Make an offer".
ALTER TABLE listings.listing ADD COLUMN IF NOT EXISTS pricing_mode TEXT NOT NULL DEFAULT 'fixed'
  CHECK (pricing_mode IN ('fixed','negotiable','both'));
-- Stored now, acted on in Phase 2 (the brief's §3 tier defaults and promotion rules). It is in
-- Phase 1's schema because a tier is a property of the listing, and adding the column later
-- means every deploy ordering a migration behind a feature it gates.
ALTER TABLE listings.listing ADD COLUMN IF NOT EXISTS pricing_tier TEXT NOT NULL DEFAULT 'standard'
  CHECK (pricing_tier IN ('premium','standard','budget','flexible','promo'));
-- The landlord's PRIVATE floor. It is never sent to a browser and never rendered: an offer
-- below it is declined as "outside the landlord's range" without naming a number, because
-- showing the floor teaches a seeker how to bid against it.
ALTER TABLE listings.listing ADD COLUMN IF NOT EXISTS price_floor_zar NUMERIC(12,2);
-- Automatic rules, which run before any human turn (brief §4). NULL means "no rule": auto-accept
-- falls back to the list price (an offer at the asking price needs no discussion) and
-- auto-reject falls back to the floor.
ALTER TABLE listings.listing ADD COLUMN IF NOT EXISTS auto_accept_zar NUMERIC(12,2);
ALTER TABLE listings.listing ADD COLUMN IF NOT EXISTS auto_reject_zar NUMERIC(12,2);
-- Negotiation limits, per listing rather than global, because a landlord who prices a room at
-- R2 500 and one who prices a house at R25 000 do not want the same clock. `max_offer_rounds`
-- counts OFFERS, not exchanges: with the default of 3 the path is seeker → landlord counter →
-- seeker counter, and a fourth offer is refused by the UNIQUE index on offer (negotiation_id,
-- round) rather than by application code remembering to stop.
ALTER TABLE listings.listing ADD COLUMN IF NOT EXISTS max_offer_rounds INT NOT NULL DEFAULT 3
  CHECK (max_offer_rounds BETWEEN 1 AND 3);
ALTER TABLE listings.listing ADD COLUMN IF NOT EXISTS offer_turn_hours INT NOT NULL DEFAULT 24
  CHECK (offer_turn_hours BETWEEN 1 AND 168);
-- The §4 reply style: 0 means "reply as offers arrive"; 48 means "collect for two days and
-- choose the best". Collecting is a property of the listing because it is a property of how the
-- landlord runs that property, and a seeker's offer must say which of the two it walked into.
ALTER TABLE listings.listing ADD COLUMN IF NOT EXISTS offer_collect_hours INT NOT NULL DEFAULT 0
  CHECK (offer_collect_hours BETWEEN 0 AND 72);
-- Two limits that can only be checked across columns, so they are a table constraint. Named, and
-- dropped-and-readded below the same way review_log's decision check is, so an existing dev box
-- picks the rule up by re-running this file instead of failing on a duplicate constraint.
ALTER TABLE listings.listing DROP CONSTRAINT IF EXISTS listing_pricing_limits_check;
ALTER TABLE listings.listing ADD CONSTRAINT listing_pricing_limits_check CHECK (
  -- An auto-accept at or below the floor is not a rule, it is a way for the landlord to
  -- accidentally hand over the property at the worst price they said they would take.
  (auto_accept_zar IS NULL OR price_floor_zar IS NULL OR auto_accept_zar >= price_floor_zar)
  AND
  -- If auto-reject is at or above auto-accept, every offer is decided the moment it arrives and
  -- the negotiation the landlord asked for cannot happen.
  (auto_reject_zar IS NULL OR auto_accept_zar IS NULL OR auto_reject_zar < auto_accept_zar)
);

-- ============ hybrid pricing, phases 2 and 3 (docs/hybrid-pricing-brief.md §3, §6) ============
-- The ceiling a landlord will advertise up to. `price_floor_zar` (§2, phase 1) is the least they
-- would take; this is the most, and §6's suggested price is clamped between the two — "adjusted for
-- demand … clamped between the landlord's floor and cap" is unreadable without a cap. Nullable on
-- purpose: a landlord who named no ceiling gets no clamp from above, because a suggestion that had to
-- invent one would be pricing somebody's unit by guessing.
ALTER TABLE listings.listing ADD COLUMN IF NOT EXISTS price_cap_zar NUMERIC(12,2);

ALTER TABLE listings.listing DROP CONSTRAINT IF EXISTS listing_price_band_check;
ALTER TABLE listings.listing ADD CONSTRAINT listing_price_band_check CHECK (
  price_cap_zar IS NULL OR price_floor_zar IS NULL OR price_cap_zar >= price_floor_zar
);

-- What this unit's own rent was, and when it stood. One row per change, written by
-- `services/portal/src/services/ListingService.js` wherever `rent_zar` moves, and the open row
-- (`valid_until IS NULL`) is the current price.
--
-- The table exists for one sentence of §3: "a struck-through price is only shown if it was genuinely
-- charged before". Without a record of what the rent used to be, that sentence can only be asserted by
-- the person advertising the discount — and the cheapest way to fake one is to raise the rent on
-- Monday and promote it on Tuesday. So `services/web` will not draw a line through a figure unless
-- this table says that figure was the price for at least `Promotion.GENUINE_MIN_DAYS` days before the
-- promotion opened. §7's "show how every price was worked out" reads the same rows for the other half:
-- a landlord's price history, with the reason each one moved.
CREATE TABLE IF NOT EXISTS listing_price_history (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  listing_id     BIGINT NOT NULL REFERENCES listing(id) ON DELETE CASCADE,
  rent_zar       NUMERIC(12,2) NOT NULL CHECK (rent_zar >= 0),
  from_rent_zar  NUMERIC(12,2),
  -- `listed` is the row every listing gets when it is first priced (including one seeded before this
  -- table existed). `landlord` and `staff` are who moved it. `suggestion` is a landlord applying one
  -- of §6's numbers, which is the same write through the same path with a different reason on it —
  -- the tool proposes, the landlord's own click is what changes a price.
  reason         TEXT NOT NULL DEFAULT 'listed'
                 CHECK (reason IN ('listed','landlord','staff','suggestion')),
  note           TEXT NOT NULL DEFAULT '',
  changed_by     BIGINT,
  valid_from     TIMESTAMPTZ NOT NULL DEFAULT now(),
  valid_until    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS listing_price_history_listing_idx
  ON listing_price_history (listing_id, valid_from DESC);
-- One open window per listing, so "what does this unit cost" cannot have two answers. A second
-- writer that forgets to close the row it moved gets an error rather than a price history that
-- contradicts itself the first time somebody asks how long a discount has been real.
CREATE UNIQUE INDEX IF NOT EXISTS listing_price_history_one_open
  ON listing_price_history (listing_id) WHERE valid_until IS NULL;

-- A scheduled discount (§3's third tier: "move-in specials, long-vacancy discounts, student-season
-- deals"). It does NOT touch `listing.rent_zar`: the asking price stays the price, and the promotion
-- is a window over it. That is what makes the struck-through figure honest — the line goes through a
-- number the platform can prove was charged, not through a number raised for the occasion.
CREATE TABLE IF NOT EXISTS promotion (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  listing_id   BIGINT NOT NULL REFERENCES listing(id) ON DELETE CASCADE,
  -- The three kinds the brief names, plus `custom` for a discount that is none of them. The kind is
  -- not decoration: it decides who may believe the reason (`vacancy` claims the unit has stood empty,
  -- and `Promotion.vacancy()` is checked against the listing's own `available_from`, for at least
  -- `Promotion.MIN_VACANCY_DAYS` of it).
  kind         TEXT NOT NULL DEFAULT 'custom'
               CHECK (kind IN ('move_in','vacancy','student_season','custom')),
  label        TEXT NOT NULL DEFAULT '',
  -- Exactly one way to discount. Both at once would make the advertised price depend on the order the
  -- two were applied, and neither would make the row a promotion with no number in it.
  off_zar      NUMERIC(12,2),
  off_pct      NUMERIC(5,2),
  starts_on    DATE NOT NULL,
  ends_on      DATE NOT NULL,
  -- Cancelling is the only state a promotion *stores*. Scheduled, live and over are questions about
  -- today's date, and phase 1 settled the doctrine for the whole feature (see turn_expires_at on
  -- applications.negotiation): expiry is evaluated on read, because this deployment is one sleeping
  -- B1 instance with no cron, and a `status` column nobody's job is to update would simply be wrong
  -- the morning after a quiet weekend.
  cancelled_at TIMESTAMPTZ,
  created_by   BIGINT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT promotion_window_check CHECK (ends_on > starts_on),
  CONSTRAINT promotion_amount_check CHECK (
    (off_zar IS NULL) <> (off_pct IS NULL)
    AND (off_zar IS NULL OR off_zar > 0)
    -- Half off is a promotion; 90% off is an advertising error somebody's rent depends on. The number
    -- is deliberately below the floor's reach too: a discount that went past the landlord's private
    -- floor would let a promo hand over the unit at a price they said they would not take.
    AND (off_pct IS NULL OR (off_pct > 0 AND off_pct <= 50))
  )
);
CREATE INDEX IF NOT EXISTS promotion_listing_window_idx ON promotion (listing_id, starts_on, ends_on);

-- Demand, as §6 measures it: views and saves. Applications are not here — `applications.application`
-- already is one, and a second copy of a fact is a second way to disagree about it.
--
-- `user_id` is NOT NULL, so an anonymous visitor is not recorded. Without an id there is nothing to
-- deduplicate on, and a figure that counts refreshes is worse than no figure, because a landlord is
-- going to change a price because of it. `services/web/src/services/DemandService.js` says so on the
-- suggestion panel rather than hiding the gap.
CREATE TABLE IF NOT EXISTS listing_demand_event (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  listing_id BIGINT NOT NULL REFERENCES listing(id) ON DELETE CASCADE,
  user_id    BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  kind       TEXT NOT NULL CHECK (kind IN ('view','save')),
  -- The view's date, stored rather than derived from created_at: the deduplication below is per
  -- calendar day, and a generated expression on two indexes would make "today" mean the server's
  -- timezone in one place and the app's in another.
  day        DATE NOT NULL DEFAULT CURRENT_DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- A view counts once per seeker per listing per day. Someone who browses back through six cards in one
-- evening is one interested seeker, and demand that measures session length is a surge the landlord
-- watches happen through a number they cannot interpret.
CREATE UNIQUE INDEX IF NOT EXISTS listing_demand_view_once_per_day
  ON listing_demand_event (listing_id, user_id, day) WHERE kind = 'view';
-- A save is a state, not an event: saving twice is one save, and un-saving deletes the row. This is
-- the table the heart on a card has been waiting for — `views/partials/listing-card.ejs` has had the
-- control disabled with the comment "saving has no table behind it yet" since the cards were built.
CREATE UNIQUE INDEX IF NOT EXISTS listing_demand_save_once
  ON listing_demand_event (listing_id, user_id) WHERE kind = 'save';
CREATE INDEX IF NOT EXISTS listing_demand_listing_kind_idx ON listing_demand_event (listing_id, kind, day);
CREATE INDEX IF NOT EXISTS listing_demand_user_idx ON listing_demand_event (user_id, kind);

-- Every listing priced before this table existed gets its open row. Without this, the first rent
-- change after an apply would find nothing to close and the unit's current price would have no
-- history — and a listing with no history is a listing whose promotion can never show a struck price,
-- because there is nothing to prove was charged. Idempotent, and dated from the listing itself so a
-- backfilled unit does not look like it has only been on the market since the migration.
INSERT INTO listing_price_history (listing_id, rent_zar, from_rent_zar, reason, valid_from)
SELECT l.id, l.rent_zar, NULL, 'listed', l.created_at
  FROM listings.listing l
 WHERE NOT EXISTS (SELECT 1 FROM listing_price_history h WHERE h.listing_id = l.id);

CREATE TABLE IF NOT EXISTS listing_amenity (
  listing_id BIGINT REFERENCES listing(id) ON DELETE CASCADE,
  amenity_id INT REFERENCES amenity(id),
  PRIMARY KEY (listing_id, amenity_id)
);

CREATE TABLE IF NOT EXISTS listing_photo (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  listing_id BIGINT NOT NULL REFERENCES listing(id) ON DELETE CASCADE,
  path       TEXT NOT NULL,          -- relative: photos/<uuid>.jpg
  position   INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS status_history (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  listing_id BIGINT NOT NULL REFERENCES listing(id) ON DELETE CASCADE,
  from_status TEXT NOT NULL,
  to_status   TEXT NOT NULL,
  reason      TEXT,
  by_user_id  BIGINT,
  at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- landlord P1 — the portfolio. A property is the address; a listing is one rentable unit at
-- it. Additive and nullable: every listing that exists today keeps working with
-- property_id IS NULL and simply shows up as "unassigned" on L1.
CREATE TABLE IF NOT EXISTS listings.property (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  landlord_id   BIGINT NOT NULL REFERENCES account.users(id),
  name          TEXT NOT NULL,                 -- "Klipfontein Court" — the landlord's own label
  address       TEXT NOT NULL,                 -- street + suburb, as shown to seekers
  suburb        TEXT NOT NULL DEFAULT '',
  city          TEXT NOT NULL,
  postal_code   TEXT NOT NULL DEFAULT '',
  lat           DOUBLE PRECISION,
  lng           DOUBLE PRECISION,
  kind          TEXT NOT NULL DEFAULT 'house'
                CHECK (kind IN ('house','block_of_flats','townhouse','student_accommodation',
                                'backyard_room','guesthouse','commercial')),
  -- gate codes, body corporate contacts, laundry rules. Never rendered to a seeker.
  notes         TEXT NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS property_landlord_idx ON listings.property (landlord_id);
CREATE INDEX IF NOT EXISTS property_city_idx     ON listings.property (lower(city));

-- ON DELETE SET NULL, not CASCADE: deleting a property must never take a live listing — and
-- with it a seeker's search result and an applicant's pending application — down. The portal
-- refuses the delete outright while any unit still points here (02-data-model.md §2).
ALTER TABLE listings.listing ADD COLUMN IF NOT EXISTS property_id BIGINT
  REFERENCES listings.property(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS listing_property_idx ON listings.listing (property_id);

-- Map integration. A property row is the one place an address is geocoded to a pin (the
-- landlord does it once in the portal); a unit at that address inherits the pin instead of
-- being geocoded again. So a seeker's "within 5 km of UCT" reads a unit's own pin when it
-- has one and the property's when it does not — and `unit_location` is the only place that
-- decides which, so no service can disagree about where a listing is.
CREATE OR REPLACE VIEW listings.unit_location AS
SELECT l.id                     AS listing_id,
       p.id                     AS property_id,
       COALESCE(l.lat, p.lat)   AS lat,
       COALESCE(l.lng, p.lng)   AS lng,
       COALESCE(NULLIF(l.address, ''), p.address) AS address,
       COALESCE(NULLIF(l.city, ''), p.city)       AS city,
       COALESCE(NULLIF(l.suburb, ''), p.suburb)   AS suburb,
       p.postal_code            AS postal_code,
       p.name                   AS property_name
  FROM listings.listing l
  LEFT JOIN listings.property p ON p.id = l.property_id;

-- Proximity search bounds a box and reads the pins inside it. Both tables are mostly NULL
-- pins (every listing written before the map feature, and every draft that has no address
-- yet), so the indexes are partial: they cost space only on rows a map search can use.
CREATE INDEX IF NOT EXISTS listing_lat_lng_idx  ON listings.listing (lat, lng)
  WHERE lat IS NOT NULL AND lng IS NOT NULL;
CREATE INDEX IF NOT EXISTS property_lat_lng_idx ON listings.property (lat, lng)
  WHERE lat IS NOT NULL AND lng IS NOT NULL;

-- One definition of "how many units, how many live, who is waiting" for the portal's L1 and
-- L2 and the app's M1 is defined at the END of this file, not here, and the reason is a hard
-- dependency: its `applicants_waiting` subquery reads applications.application, which this
-- section does not own and which appears 70 lines further down. Anywhere else in the file that
-- ordering is invisible, because the dev database has had both tables for months; on a server
-- that has neither, `CREATE OR REPLACE VIEW` fails with `relation "applications.application"
-- does not exist`, which is what it did onto the first Azure box. A view that spans sections
-- goes after every section it reads, so the file stays applyable top to bottom in one pass.

-- landlord P2 — the availability calendar. available_from is a promise to a seeker; a block is
-- what the landlord actually knows. portal owns both and republishes available_from from the
-- blocks, never the other way round (3-states/02-calendar-lanes.md §3).
CREATE TABLE IF NOT EXISTS listings.listing_block (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  listing_id  BIGINT NOT NULL REFERENCES listings.listing(id) ON DELETE CASCADE,
  starts_on   DATE NOT NULL,
  ends_on     DATE NOT NULL,
  reason      TEXT NOT NULL DEFAULT 'manual'
              CHECK (reason IN ('occupied','renovation','owner_use','manual')),
  note        TEXT NOT NULL DEFAULT '',
  created_by  BIGINT NOT NULL REFERENCES account.users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (ends_on >= starts_on)
);
CREATE INDEX IF NOT EXISTS listing_block_listing_idx ON listings.listing_block (listing_id, starts_on);

-- landlord P3 — the building's own photos. A courtyard, a gate, a shared laundry belongs to the
-- address, not to one unit, so it lives beside — not inside — listings.listing_photo. L2 shows this
-- set as its own `shared for this property` band (2-screens/02 §L2); a unit's cover row stays the
-- unit's own first photo, so neither table stands in for the other.
-- ON DELETE CASCADE: the rows follow their parent building, so a property cannot be deleted and
-- leave orphan bytes behind.
CREATE TABLE IF NOT EXISTS listings.property_photo (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  property_id  BIGINT NOT NULL REFERENCES listings.property(id) ON DELETE CASCADE,
  path         TEXT NOT NULL,
  position     INT NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ============ applications (web: seekers apply; portal: landlord decides) ============

-- ---- the inventory: building -> floor -> room -> bed, and the structured address (brief 3, 4, 5, 6) ----
-- Mirror of db/migrations/2026-11-25-inventory-housing.sql sections 1-5 and 7, kept verbatim so a fresh
-- install and a migrated database agree on every key. Section 7 travels with them because the two
-- listing foreign keys need the composite unique pairs their own CREATE TABLE cannot carry once a
-- row exists - the same ordering the migration had to find the hard way, on a dev box holding 16
-- listings, rather than on an empty one.
-- ── 1 · the building and the floor, between the address and the room ──────────────────────────
-- `listings.property` is the address and `listings.listing` is the unit; §4 needs two levels
-- between them. Neither is optional: the 16 listings that exist today have no building, and every
-- one of them must go on working, so both links on `listing` are nullable and the roll-up views
-- below treat "no building" as "the address is the building".
-- ON DELETE CASCADE down the hierarchy (a floor cannot exist without its building, and §4 gives a
-- building no life of its own), but the listing→building link is SET NULL for the same reason
-- property_id is: "deleting a property must never take a live listing down" (schema.sql:578).
CREATE TABLE IF NOT EXISTS listings.building (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  property_id  BIGINT NOT NULL REFERENCES listings.property(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,                 -- "Main Building", "Building B" — the landlord's label
  description  TEXT NOT NULL DEFAULT '',
  -- §4 asks for a floor count. It is not a column: `listings.floor` is the record of floors, and a
  -- number that can be counted from the child rows is a number that disagrees with them (the same
  -- rule schema.sql:1219 states for a bill's paid total).
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
  -- The composite key §7's foreign key needs is declared there, not here: an inline UNIQUE would be
  -- auto-named building_property_id_id_key, and §7's named one would then sit beside it as a second
  -- index over the same two columns. One declaration, one name.
);
-- Two buildings called "Annex" on one address is a data-entry bug that every later screen has to
-- guess around, so the database refuses it. lower(btrim()) because the portal's own lookup rule for
-- emails is already case-and-space insensitive. It has to be an INDEX rather than a table UNIQUE:
-- Postgres rejects an expression inside a UNIQUE constraint (42601, measured on the clone), and
-- listing_room_number_key below is the same shape for the same reason.
CREATE UNIQUE INDEX IF NOT EXISTS building_name_per_property_key
  ON listings.building (property_id, lower(btrim(name)));
CREATE INDEX IF NOT EXISTS building_property_idx ON listings.building (property_id);

CREATE TABLE IF NOT EXISTS listings.floor (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  building_id  BIGINT NOT NULL REFERENCES listings.building(id) ON DELETE CASCADE,
  -- A real number, not a name: "Ground" in one building and "G" in the next cannot be ordered.
  -- Negative is a basement; §4's "add floors where applicable" has no other honest reading.
  level        INT  NOT NULL,
  name         TEXT NOT NULL DEFAULT '',      -- optional label shown instead of the number
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (building_id, level)                        -- (building_id, id) comes in §7, same reason
);
CREATE INDEX IF NOT EXISTS floor_building_idx ON listings.floor (building_id, level);

-- ── 2 · the room is the listing ───────────────────────────────────────────────────────────────
-- `room_number` is what §5 calls a room's human name ("001"); `id` stays the machine key. Empty
-- string rather than NULL because the column does not exist yet on 16 rows and an absent number is
-- a different fact from an unknown one — the portal fills it on the room form.
ALTER TABLE listings.listing ADD COLUMN IF NOT EXISTS building_id BIGINT REFERENCES listings.building(id) ON DELETE SET NULL;
ALTER TABLE listings.listing ADD COLUMN IF NOT EXISTS floor_id    BIGINT REFERENCES listings.floor(id)    ON DELETE SET NULL;
ALTER TABLE listings.listing ADD COLUMN IF NOT EXISTS room_number TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS listing_building_idx ON listings.listing (building_id) WHERE building_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS listing_floor_idx    ON listings.listing (floor_id)    WHERE floor_id IS NOT NULL;

-- §5's "Room number" is unique inside a floor, and the database is the only place that can keep it
-- that way once two landlords' screens write at the same moment. The NULLS NOT DISTINCT default
-- (NULLS DISTINCT) is deliberate: a room with no floor yet is not a duplicate of another such room.
CREATE UNIQUE INDEX IF NOT EXISTS listing_room_number_key
  ON listings.listing (coalesce(floor_id, building_id, property_id, -1), lower(btrim(room_number)))
  WHERE room_number <> '';

-- ── 3 · the bed ───────────────────────────────────────────────────────────────────────────────
-- §6 wants "Bed 1: Occupied / Bed 2: Available" and §5 forbids the landlord typing an occupancy
-- figure the system can derive. So this table stores a bed's PHYSICAL state and nothing else.
-- Whether a bed is occupied is a fact about `housing.allocation`, never about this row: two screens
-- that both remembered "occupied" is the failure this split exists to prevent.
-- `capacity` on the listing stays what the landlord advertises; `count(bed)` is what they actually
-- built, and the roll-up below shows both, because §6 asks the system to distinguish them.
CREATE TABLE IF NOT EXISTS listings.bed (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  listing_id   BIGINT NOT NULL REFERENCES listings.listing(id) ON DELETE CASCADE,
  number       INT  NOT NULL CHECK (number >= 1),   -- Bed 1, Bed 2 … (§6's labels)
  label        TEXT NOT NULL DEFAULT '',            -- "top left", when the number is not enough
  state        TEXT NOT NULL DEFAULT 'active'
               CHECK (state IN ('active','maintenance','retired')),
  state_note   TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (listing_id, number),
  -- The composite key the allocation's bed↔room check is built on (§8 "Bed-room relationship").
  UNIQUE (listing_id, id)
);
CREATE INDEX IF NOT EXISTS bed_listing_idx ON listings.bed (listing_id, number);
CREATE INDEX IF NOT EXISTS bed_state_idx   ON listings.bed (state) WHERE state <> 'active';

-- ── 3B · public questions and comments on a listing ───────────────────────────────────────────
-- Behind the "Questions and comments" block: a verified seeker asks in public, the landlord and
-- other seekers reply. Questions and replies share one table, split by parent_id; a reply's parent
-- is always a root post, which the service enforces because a CHECK cannot read another row.
-- author_name/author_role are snapshots taken from the signed-in member (portal and web read this
-- table, account.users belongs to neither), and author_id survives so the person a landlord answers
-- can be notified. `hidden` is the landlord's reversible lever; nothing is ever deleted.
CREATE TABLE IF NOT EXISTS listings.listing_post (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  listing_id   BIGINT NOT NULL REFERENCES listings.listing(id) ON DELETE CASCADE,
  parent_id    BIGINT REFERENCES listings.listing_post(id) ON DELETE CASCADE,
  author_id    BIGINT REFERENCES account.users(id) ON DELETE SET NULL,
  author_name  TEXT NOT NULL DEFAULT '',
  author_role  TEXT NOT NULL DEFAULT 'seeker'
               CHECK (author_role IN ('seeker','landlord','staff')),
  body         TEXT NOT NULL
               CHECK (char_length(btrim(body)) BETWEEN 2 AND 1200),
  status       TEXT NOT NULL DEFAULT 'visible'
               CHECK (status IN ('visible','hidden')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (parent_id IS NULL OR parent_id <> id)
);
CREATE INDEX IF NOT EXISTS listing_post_listing_idx
  ON listings.listing_post (listing_id, created_at);
CREATE INDEX IF NOT EXISTS listing_post_parent_idx
  ON listings.listing_post (parent_id, created_at) WHERE parent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS listing_post_open_idx
  ON listings.listing_post (listing_id) WHERE parent_id IS NULL AND status = 'visible';

-- ── 4 · the structured address (§3B) ──────────────────────────────────────────────────────────
-- Additive columns on the row that already holds the address, following the precedent this database
-- set for a person's address at account.tenant_profiles (schema.sql:215): country, province, city,
-- suburb, street, postal_code as columns of the owner's row, not a child table.
ALTER TABLE listings.property ADD COLUMN IF NOT EXISTS country       TEXT NOT NULL DEFAULT 'South Africa';
ALTER TABLE listings.property ADD COLUMN IF NOT EXISTS province      TEXT NOT NULL DEFAULT '';
ALTER TABLE listings.property ADD COLUMN IF NOT EXISTS municipality  TEXT NOT NULL DEFAULT '';
ALTER TABLE listings.property ADD COLUMN IF NOT EXISTS street_name   TEXT NOT NULL DEFAULT '';
ALTER TABLE listings.property ADD COLUMN IF NOT EXISTS street_number TEXT NOT NULL DEFAULT '';
ALTER TABLE listings.property ADD COLUMN IF NOT EXISTS building_name TEXT NOT NULL DEFAULT '';
ALTER TABLE listings.property ADD COLUMN IF NOT EXISTS unit_number   TEXT NOT NULL DEFAULT '';

-- §3B's "Generate a formatted address automatically", as a generated column so it cannot disagree
-- with the parts it is made of. NULL — not a half-string — while the street is unknown, because the
-- one thing worse than an unformatted address is a formatted one that dropped the street number.
-- `listings.property.address` (NOT NULL, read by listings.unit_location and by web search) then
-- stays the legacy line, and the views prefer the generated one.
--
-- Only IMMUTABLE functions may appear here, which is why the join is spelled with || and not with
-- concat_ws: measured on pg_proc, concat and concat_ws are provolatile='s' and Postgres refuses the
-- column with 42P17 "generation expression is not immutable", while textcat (||), btrim, lower and
-- lpad are 'i'. The same rule is what `||` buys allocation.ref below.
ALTER TABLE listings.property ADD COLUMN IF NOT EXISTS formatted_address TEXT
  GENERATED ALWAYS AS (
    CASE
      WHEN btrim(street_name) = '' OR btrim(street_number) = '' THEN NULL
      ELSE btrim(
       (CASE WHEN btrim(unit_number)  <> '' THEN btrim(unit_number) || ', ' ELSE '' END) ||
        btrim(street_number) || ' ' || btrim(street_name) || ', ' ||
       (CASE WHEN btrim(building_name) <> '' THEN btrim(building_name) || ', ' ELSE '' END) ||
       (CASE WHEN btrim(suburb)        <> '' THEN btrim(suburb) || ', ' ELSE '' END) ||
       (CASE WHEN btrim(city)          <> '' THEN btrim(city) || ', ' ELSE '' END) ||
       (CASE WHEN btrim(municipality)  <> '' THEN btrim(municipality) || ', ' ELSE '' END) ||
       (CASE WHEN btrim(province)      <> '' THEN btrim(province) || ', ' ELSE '' END) ||
        btrim(country), ', ')
    END
  ) STORED;

-- The §3B levels are only useful if a provider cannot leave a half of them out. Named constraints,
-- dropped and re-added the way listing_pricing_limits_check is (schema.sql:386), so an existing dev
-- box picks the rule up by re-running this file instead of failing on a duplicate constraint.
ALTER TABLE listings.property DROP CONSTRAINT IF EXISTS property_address_levels_check;
ALTER TABLE listings.property ADD CONSTRAINT property_address_levels_check CHECK (
  -- A street number with no street, or the reverse, is a form that was half submitted.
  (btrim(street_name) = '') = (btrim(street_number) = '')
  AND
  -- Country is defaulted, so the only way it is blank is somebody clearing it on purpose; a
  -- property with no country has no valid address regardless of what the other fields say.
  btrim(country) <> ''
);
-- An incomplete address stays saveable: §3B validates mandatory fields, and a draft building is a
-- legitimate state for the portal's own draft rules. The service refuses to SUBMIT a property whose
-- address is not complete, which is where the rule belongs — schema.sql's listing submit already
-- refuses on missing fields rather than on insert.

-- ── 5 · the property's own §3A fields, and its facilities, photos, videos, floor plans ─────────
-- `listings.property.notes` is gate codes and body-corporate contacts and is documented as "never
-- rendered to a seeker" (schema.sql:570), so the two §3A fields seekers must see cannot live there.
ALTER TABLE listings.property ADD COLUMN IF NOT EXISTS description  TEXT NOT NULL DEFAULT '';
ALTER TABLE listings.property ADD COLUMN IF NOT EXISTS house_rules  TEXT NOT NULL DEFAULT '';
ALTER TABLE listings.property ADD COLUMN IF NOT EXISTS rental_conditions TEXT NOT NULL DEFAULT '';
ALTER TABLE listings.property ADD COLUMN IF NOT EXISTS management_type TEXT NOT NULL DEFAULT 'owner'
  CHECK (management_type IN ('owner','managing_agent','student_housing_company','trust'));
ALTER TABLE listings.property ADD COLUMN IF NOT EXISTS manager_name TEXT NOT NULL DEFAULT '';
ALTER TABLE listings.property ADD COLUMN IF NOT EXISTS manager_contact TEXT NOT NULL DEFAULT '';
-- §3A "Gender preference". 'any' is the default because every property in the database is one today.
ALTER TABLE listings.property ADD COLUMN IF NOT EXISTS gender_policy TEXT NOT NULL DEFAULT 'any'
  CHECK (gender_policy IN ('any','female','male','mixed'));
-- §3A "Maximum accommodation capacity". A ceiling the landlord states, checked against the beds the
-- roll-up counts — deliberately not a copy of either, for the reason given at §3 above.
ALTER TABLE listings.property ADD COLUMN IF NOT EXISTS max_capacity INT
  CHECK (max_capacity IS NULL OR max_capacity >= 0);

-- §3C asks for facilities at the property (a pool, parking, security) as well as at the unit, and
-- `listings.amenity` is already the catalogue. Same join shape as listings.listing_amenity.
CREATE TABLE IF NOT EXISTS listings.property_amenity (
  property_id BIGINT NOT NULL REFERENCES listings.property(id) ON DELETE CASCADE,
  amenity_id  INT    NOT NULL REFERENCES listings.amenity(id)  ON DELETE CASCADE,
  PRIMARY KEY (property_id, amenity_id)
);

-- §3A photographs, videos and floor plans of the same building. A third table for three media kinds
-- would be three code paths to the same uploader; one idempotent column on the two tables that
-- already hold bytes keeps the storage, the path rule and the cascade exactly as they are. Default
-- 'photo', so every existing row is still what it is today.
ALTER TABLE listings.property_photo ADD COLUMN IF NOT EXISTS media_kind TEXT NOT NULL DEFAULT 'photo'
  CHECK (media_kind IN ('photo','video','floor_plan'));
ALTER TABLE listings.listing_photo  ADD COLUMN IF NOT EXISTS media_kind TEXT NOT NULL DEFAULT 'photo'
  CHECK (media_kind IN ('photo','video','floor_plan'));
-- The seeker's gallery must not have a video where it expects a still, so every reader that did not
-- ask is a photo reader. This partial index is what makes that filter free rather than a scan.
CREATE INDEX IF NOT EXISTS property_photo_kind_idx ON listings.property_photo (property_id, position)
  WHERE media_kind = 'photo';
CREATE INDEX IF NOT EXISTS listing_photo_kind_idx  ON listings.listing_photo (listing_id, position)
  WHERE media_kind = 'photo';

-- ── 7 · §8's structural chain, as foreign keys rather than as validation code ──────────────────
-- The room must sit at the building its property holds, and a floor must be named inside the room's
-- own building. Both are NULL-tolerant by MATCH SIMPLE: a legacy listing with building_id NULL is
-- not a violation, which is the difference between an additive migration and a blocked one.
-- The order is the whole section. A UNIQUE cannot be dropped while a foreign key references it
-- (2BP01, found by running this file twice on the clone), so the two listing keys come off first, the
-- pairs are added only where they are missing, and the keys go back on afterwards. Nothing here is a
-- no-op on a fresh box and nothing here is a failure on a box that already has the shape — which is
-- what M2 of .scratch/p1-validate.cjs tests.
ALTER TABLE listings.listing DROP CONSTRAINT IF EXISTS listing_building_belongs_to_property;
ALTER TABLE listings.listing DROP CONSTRAINT IF EXISTS listing_floor_belongs_to_building;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'listings.building'::regclass AND conname = 'building_property_key') THEN
    ALTER TABLE listings.building ADD CONSTRAINT building_property_key UNIQUE (property_id, id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'listings.floor'::regclass AND conname = 'floor_building_key') THEN
    ALTER TABLE listings.floor ADD CONSTRAINT floor_building_key UNIQUE (building_id, id);
  END IF;
END $$;

ALTER TABLE listings.listing ADD CONSTRAINT listing_building_belongs_to_property
  FOREIGN KEY (property_id, building_id) REFERENCES listings.building (property_id, id);

ALTER TABLE listings.listing ADD CONSTRAINT listing_floor_belongs_to_building
  FOREIGN KEY (building_id, floor_id) REFERENCES listings.floor (building_id, id);

CREATE SCHEMA IF NOT EXISTS applications;
SET search_path TO applications;

CREATE TABLE IF NOT EXISTS application (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  listing_id   BIGINT NOT NULL REFERENCES listings.listing(id),
  applicant_id BIGINT NOT NULL REFERENCES account.users(id),
  status       TEXT NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending','accepted','declined','withdrawn')),
  message      TEXT NOT NULL DEFAULT '',
  move_in_date DATE,
  occupants    INT NOT NULL DEFAULT 1,
  monthly_income NUMERIC(12,2),
  employment   TEXT DEFAULT '',
  decision_note TEXT,
  -- opaque handle onto account.profile_shares: the landlord's portal asks the
  -- identity API with this token, it holds no personal data itself.
  disclosure_token TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at   TIMESTAMPTZ,
  UNIQUE (listing_id, applicant_id)
);
CREATE INDEX IF NOT EXISTS application_status_idx ON application (status);
CREATE INDEX IF NOT EXISTS application_listing_idx ON application (listing_id);

-- The letter as it actually went out, frozen at decision time: a landlord who edits the
-- listing wording afterwards must not rewrite a letter an applicant already received, and
-- the applicant's application page shows this text rather than the notification's excerpt.
ALTER TABLE applications.application ADD COLUMN IF NOT EXISTS decision_letter TEXT NOT NULL DEFAULT '';

-- The price the seeker was actually shown when they applied, and the price a negotiation ended
-- on (docs/hybrid-pricing-brief.md §6: "every seeker sees one price at a time, and it is locked
-- for 48 hours once they apply"). A listing's rent is allowed to move after an application
-- exists — that is what §6's suggestion tool is for — so an application must not read the
-- listing's current rent when it says what was agreed. `price_source` is how the acceptance
-- letter and the applicant's own page know which figure to quote, and it is the row a dispute
-- about "the price I applied at" is settled with.
ALTER TABLE applications.application ADD COLUMN IF NOT EXISTS quoted_rent_zar NUMERIC(12,2);
ALTER TABLE applications.application ADD COLUMN IF NOT EXISTS agreed_rent_zar NUMERIC(12,2);
ALTER TABLE applications.application ADD COLUMN IF NOT EXISTS price_source TEXT NOT NULL DEFAULT 'listed';
ALTER TABLE applications.application ADD COLUMN IF NOT EXISTS price_locked_at TIMESTAMPTZ;
-- The CHECK is dropped and re-added rather than written inline, because a column that already exists is
-- never re-checked by `ADD COLUMN IF NOT EXISTS`: the constraint is the thing that has to move. It now
-- carries a third source — a plain Apply filed while a §3 discount window is running is neither the
-- listing's asking rent nor a number somebody negotiated, and the acceptance letter and the seeker's own
-- page both have to know which figure they are quoting. Without this spelling the row can only say
-- 'listed' while `quoted_rent_zar` holds the discounted one, and the words disagree with the number.
ALTER TABLE applications.application DROP CONSTRAINT IF EXISTS application_price_source_check;
ALTER TABLE applications.application ADD CONSTRAINT application_price_source_check
  CHECK (price_source IN ('listed','offer','promotion'));

-- "The member said yes, and when." An acceptance a seeker never answered is not a household: a landlord's
-- approval can sit for a week before the flat is taken elsewhere, and every surface that reads
-- `status='accepted'` as "this person lives here" is guessing. `confirmed_at` is the second half of the
-- handshake, kept on its own axis rather than as a fifth `status` value, because the landlord's decision and
-- the member's answer are two facts that both survive the other changing. NULL means not answered.
-- Full reasoning: db/migrations/2026-12-18-acceptance-confirmed.sql.
ALTER TABLE applications.application ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ;
-- "The homes I am confirmed into", one member at a time — the community page and the report composer both ask
-- it, and /applications reads the same member's whole list, so the index is not partial on the NULL half.
CREATE INDEX IF NOT EXISTS application_applicant_confirmed_idx
  ON application (applicant_id, confirmed_at);

-- ============ negotiation (hybrid pricing Phase 1) ============
-- One thread per (listing, applicant), holding the counters. The application is NOT duplicated
-- here: a negotiation always hangs off a real application row, created at the same moment the
-- seeker's first offer is. That is deliberate — the consent freeze, the duplicate guard
-- (UNIQUE listing_id/applicant_id), the landlord's existing application list and the decision
-- letter all already work on an application, and a parallel "offer-only" entity would have to
-- reimplement every one of them and would drift on the first change.
CREATE TABLE IF NOT EXISTS negotiation (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  listing_id     BIGINT NOT NULL REFERENCES listings.listing(id),
  applicant_id   BIGINT NOT NULL REFERENCES account.users(id),
  landlord_id    BIGINT NOT NULL REFERENCES account.users(id),
  application_id BIGINT NOT NULL REFERENCES application(id),
  status         TEXT NOT NULL DEFAULT 'awaiting_landlord'
                 CHECK (status IN ('awaiting_landlord','awaiting_applicant','accepted',
                                   'rejected','withdrawn','expired')),
  rounds         INT NOT NULL DEFAULT 1 CHECK (rounds >= 1),
  -- Whose turn it is, and when that turn dies. Expiry is evaluated on read (see
  -- services/portal/src/services/NegotiationService.js) rather than by a scheduler: a B1 App
  -- Service plan sleeps between requests and has no cron, so "expired" must be a fact the data
  -- can answer at any moment, not the residue of a job that may not have run.
  turn_expires_at TIMESTAMPTZ,
  -- §4's other reply style, on the thread rather than read off the listing: "reply as offers arrive"
  -- or "collect offers for 48 hours and choose the best". Set at opening from the listing's
  -- `offer_collect_hours` and never moved afterwards, because the listing's window is a setting the
  -- landlord can change tomorrow and a seeker's offer has to say which of the two it walked into.
  -- NULL means the landlord wanted immediate replies, so the automatic rules run the moment the offer
  -- lands; a timestamp means they do not run until this instant passes — and then they are evaluated
  -- on read, exactly like `turn_expires_at` above.
  collect_until  TIMESTAMPTZ,
  -- payments owns this row; a plain id with no FK is the house rule for cross-schema money
  -- references (see payments.charge's own listing_id). Set once, when the price is agreed.
  holding_fee_charge_id BIGINT,
  -- §4: "Landlords see the seeker's commute area or suburb, never the exact home address."
  -- A coarse label captured at offer time from the seeker's own profile. The negotiation never
  -- reads account.tenant_profiles — that table is revoked from acco_service on purpose, and the
  -- share-snapshot path hands the landlord a sealed document set, not a field for a card.
  seeker_area    TEXT NOT NULL DEFAULT '',
  accepted_at    TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Idempotent for a database created before §4's collection window existed: the column is in the
-- CREATE above for a fresh one, and `CREATE TABLE IF NOT EXISTS` is a no-op on a table that is
-- already there — which is exactly how the first apply of this block failed, building an index over
-- a column the skipped CREATE never added.
ALTER TABLE applications.negotiation ADD COLUMN IF NOT EXISTS collect_until TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS negotiation_status_idx ON negotiation (status);
CREATE INDEX IF NOT EXISTS negotiation_landlord_idx ON negotiation (landlord_id, status);
CREATE INDEX IF NOT EXISTS negotiation_applicant_idx ON negotiation (applicant_id, status);
-- The landlord's "choose the best" page asks one question: which threads on this listing are still
-- inside their collection window. Partial, because the overwhelming majority never were.
CREATE INDEX IF NOT EXISTS negotiation_collecting_idx ON negotiation (listing_id, collect_until)
  WHERE collect_until IS NOT NULL;
-- "One live negotiation per seeker per listing" (brief §4) — partial, so a rejected or lapsed
-- thread stays as history while a new one can still be opened. A plain UNIQUE on the pair would
-- have made one bad offer a permanent bar to ever applying again.
CREATE UNIQUE INDEX IF NOT EXISTS negotiation_one_live_per_pair ON negotiation (listing_id, applicant_id)
  WHERE status IN ('awaiting_landlord','awaiting_applicant');

-- Every offer in a thread, including the ones that were declined. The brief's §4 asks for an
-- accepted price to be "shown with its history", and the history is this table — so an offer row
-- is never updated to say anything about its own terms, only its outcome, and never deleted.
CREATE TABLE IF NOT EXISTS offer (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  negotiation_id BIGINT NOT NULL REFERENCES negotiation(id) ON DELETE CASCADE,
  round          INT NOT NULL CHECK (round >= 1),
  author_role    TEXT NOT NULL CHECK (author_role IN ('applicant','landlord')),
  author_id      BIGINT NOT NULL REFERENCES account.users(id),
  rent_zar       NUMERIC(12,2) NOT NULL CHECK (rent_zar > 0),
  -- The four things a seeker may put on the table (brief §2). Each is optional except the rent,
  -- and a counter from the landlord may move any of them: the offer IS the message.
  deposit_zar    NUMERIC(12,2),
  lease_months   INT CHECK (lease_months IS NULL OR lease_months >= 0),
  move_in_date   DATE,
  message        TEXT NOT NULL DEFAULT '',
  outcome        TEXT NOT NULL DEFAULT 'open'
                 CHECK (outcome IN ('open','accepted','countered','rejected','withdrawn',
                                    'auto_accepted','auto_rejected','expired')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- The round cap, enforced where it cannot be forgotten: the fourth offer in a thread capped at
  -- 3 has nowhere to be written. Code still checks the cap to produce a readable error, but this
  -- is what makes a bug in that check impossible to ship.
  UNIQUE (negotiation_id, round)
);
CREATE INDEX IF NOT EXISTS offer_negotiation_idx ON offer (negotiation_id, round);
CREATE INDEX IF NOT EXISTS offer_open_idx ON offer (outcome) WHERE outcome = 'open';

-- Seeker wants, powering cheaper-first sorting + recommendations + the
-- "how far is my work/school/mall" map panel (CONTRACTS §4 services/web).
CREATE TABLE IF NOT EXISTS seeker_preference (
  user_id       BIGINT PRIMARY KEY REFERENCES account.users(id),
  max_rent_zar  NUMERIC(12,2),
  cities        TEXT[] NOT NULL DEFAULT '{}',
  category_ids  INT[]  NOT NULL DEFAULT '{}',
  amenity_ids   INT[]  NOT NULL DEFAULT '{}',
  commute       JSONB,            -- {label, address, lat, lng} — e.g. workplace
  school        JSONB,            -- same shape, optional
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 24h cache of Google Places responses per listing (quota safety).
CREATE TABLE IF NOT EXISTS listing_nearby_cache (
  listing_id  BIGINT PRIMARY KEY REFERENCES listings.listing(id),
  payload     JSONB NOT NULL,
  fetched_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ============ chat (owned by services/chat Python) ============

-- ============ housing: who is placed in which bed (owned by services/portal - MASTER PROMPT 8-14) ============
-- Mirror of db/migrations/2026-11-25-inventory-housing.sql (section 6). A fresh install gets this shape
-- from this file; a database that already exists gets it from that migration, and the two must stay
-- equal. It sits after applications because housing.allocation cites applications.application, and
-- db-apply.js attributes it to the housing schema by following the file's own SET search_path, so
-- `node tools/db-apply.js --schema housing` reaches it and grants for it.
-- ── 6 · housing: the allocation, and everything that hangs off it ──────────────────────────────
-- A new schema, not a new table inside `applications` or `listings`, because an allocation is
-- neither: it is the landlord's answer to an application, about a bed, that creates a lease. schema.sql
-- already refuses to mis-claim ownership that way (the property_rollup comment at :1487 explains why
-- a view's name has to agree with its owner), and `notify` lives in its own schema for the same
-- reason despite being ten tables of the same product.
-- Owned by services/portal: it is the landlord who allocates, transfers, checks in and checks out.
-- The key the applicant proof below is built on. `id` alone is the primary key, so this pair rules
-- out nothing that is not already ruled out — it exists because a foreign key must land on a
-- declared unique set of columns, and this is the set worth naming.
-- DROP-then-ADD is this repository's idiom for a constraint that has to change shape, and it is the
-- wrong idiom here: housing.allocation's foreign key lands on this pair, so a second run would have
-- to drop the pair from under a live key, and Postgres answers 2BP01 "other objects depend on it"
-- (measured on the clone). Create-if-absent is the only re-runnable form for a UNIQUE something
-- references.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'applications.application'::regclass
                    AND conname = 'application_id_applicant_key') THEN
    ALTER TABLE applications.application ADD CONSTRAINT application_id_applicant_key UNIQUE (id, applicant_id);
  END IF;
END $$;

CREATE SCHEMA IF NOT EXISTS housing;
SET search_path TO housing;

-- The reference number §8 asks for, as a generated column over the row's own id. There is no
-- document-numbering rule anywhere in this repository to reuse (measured 2026-11-25: no
-- reference_number, no nextNumber, no AF- prefix in any service), so this is the rule, and it is
-- the only shape that cannot collide, gap, or need a counter table to keep in step with:
--     AF-A-000001
-- It is stable across edits because `id` never changes, and printable on a letter today.
CREATE TABLE IF NOT EXISTS allocation (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ref              TEXT NOT NULL
                     GENERATED ALWAYS AS ('AF-A-' || lpad(id::text, 6, '0')) STORED,
  application_id   BIGINT NOT NULL REFERENCES applications.application(id),
  -- §14's `students` is account.users with role='seeker' (owner decision 2026-11-25): identity,
  -- credentials and the POPIA-encrypted personal record already live in `account`, and a second
  -- student table would be a second copy of a person.
  student_user_id  BIGINT NOT NULL REFERENCES account.users(id),
  landlord_id      BIGINT NOT NULL REFERENCES account.users(id),   -- denormalised from the listing,
  -- which is the service_request precedent (schema.sql:903: "denormalized from listing"). Safe
  -- because no route in the portal transfers a listing between landlords, and it is what lets every
  -- provider query scope by the session's landlord in one WHERE instead of a three-table join.
  listing_id       BIGINT NOT NULL REFERENCES listings.listing(id),   -- the room
  bed_id           BIGINT NOT NULL,                                   -- no FK of its own: the
  -- composite below is the one that carries the meaning, and two foreign keys on one column is a
  -- mystery to whoever reads this in six months.
  move_in_on       DATE NOT NULL,
  move_out_on      DATE,                    -- the landlord's expectation, not a switch: see the
  -- check_out table for what actually releases a bed (§10).
  rent_zar         NUMERIC(12,2) NOT NULL CHECK (rent_zar >= 0),
  deposit_zar      NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (deposit_zar >= 0),
  status           TEXT NOT NULL DEFAULT 'pending'
                   CHECK (status IN ('pending','confirmed','active','completed','cancelled','transferred')),
  -- The lease this allocation produced. Plain id, no foreign key, exactly the rule lease.listing_id
  -- states for itself (schema.sql:1177): money outlives the row that describes it.
  lease_id         BIGINT,
  created_by       BIGINT NOT NULL REFERENCES account.users(id),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (move_out_on IS NULL OR move_out_on > move_in_on),
  -- The pairing that §8's "Application approval" and "Student eligibility" checks rest on: the
  -- student named here IS the applicant on the application cited, proven by the database. This
  -- deliberately does NOT tie the application to the room, because after a §9 transfer the two
  -- legitimately differ — a student approved for room 001 and moved to 014 keeps the application
  -- that authorised them and the allocation row that records the new bed. "The first allocation is
  -- for the applied-for room" is therefore a service rule; "the student is the applicant" is a
  -- schema rule, and the difference is exactly what a transfer is.
  CONSTRAINT allocation_student_is_the_applicant
    FOREIGN KEY (application_id, student_user_id)
    REFERENCES applications.application (id, applicant_id),
  -- §8's "Bed-room relationship", as a fact the database enforces rather than a service that
  -- remembers to check. (listing_id, id) is unique on listings.bed for exactly this. A bed of
  -- another room cannot be named here at all, so the whole §8 validation list item survives a bug
  -- in AllocationService.
  CONSTRAINT allocation_bed_belongs_to_room
    FOREIGN KEY (listing_id, bed_id) REFERENCES listings.bed (listing_id, id),
  -- The pair room_transfer's two keys land on. `id` alone is the primary key, so this rules out
  -- nothing new; it exists because a foreign key has to reference a declared unique set, and
  -- "(this allocation, this bed)" is the set a transfer has to be checked against.
  UNIQUE (id, bed_id)
);

-- §6 "A bed cannot have two overlapping active allocations" and §8's concurrency requirement, in
-- the only place either can be guaranteed: two portal requests that both read "bed 3 is free" and
-- both insert cannot both land. This is lease_one_per_pair (schema.sql:1195) applied one level
-- down, and it is what makes listings.bed_state's LEFT JOIN return at most one row.
CREATE UNIQUE INDEX IF NOT EXISTS allocation_one_live_per_bed ON allocation (bed_id)
  WHERE status IN ('pending','confirmed','active');
-- §8 "Conflicting student allocations": a student holds one place at a time. The seeker who applies
-- to three properties is admitted to two and allocated by one; the other allocation is completed or
-- cancelled first, and its history stays.
CREATE UNIQUE INDEX IF NOT EXISTS allocation_one_live_per_student ON allocation (student_user_id)
  WHERE status IN ('pending','confirmed','active');
CREATE INDEX IF NOT EXISTS allocation_landlord_idx ON allocation (landlord_id, status);
CREATE INDEX IF NOT EXISTS allocation_listing_idx  ON allocation (listing_id, status);
CREATE INDEX IF NOT EXISTS allocation_open_idx     ON allocation (move_in_on, id)
  WHERE status IN ('pending','confirmed','active');
CREATE UNIQUE INDEX IF NOT EXISTS allocation_ref_key ON allocation (ref);

-- §8 "Maintain a complete allocation history. Never permanently delete historical allocation
-- records." Two things do that. The table itself is append-only — nothing here updates or removes a
-- history row — and the foreign key deliberately has NO on-delete rule, so an allocation that has
-- ever been written cannot be deleted while its history exists. The database refuses, which is a
-- different guarantee from a portal that does not offer the button.
CREATE TABLE IF NOT EXISTS allocation_history (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  allocation_id  BIGINT NOT NULL REFERENCES allocation(id),
  from_status    TEXT NOT NULL,
  to_status      TEXT NOT NULL,
  reason         TEXT NOT NULL DEFAULT '',
  by_user_id     BIGINT REFERENCES account.users(id),
  snapshot       JSONB NOT NULL DEFAULT '{}'::jsonb,   -- staff.review_log's shape: what the row held
  at             TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS allocation_history_allocation_idx ON allocation_history (allocation_id, at DESC);

-- §9. A transfer is not an update of an allocation: the old bed has to be released at the effective
-- time and the old record preserved, so a transfer closes one allocation and opens another. The
-- pairing is the audit trail, and `to_allocation_id` is what makes the chain walkable forwards.
CREATE TABLE IF NOT EXISTS room_transfer (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  from_allocation_id BIGINT NOT NULL REFERENCES allocation(id),
  to_allocation_id  BIGINT REFERENCES allocation(id),
  from_bed_id       BIGINT NOT NULL REFERENCES listings.bed(id),
  to_bed_id         BIGINT NOT NULL REFERENCES listings.bed(id),
  effective_on      DATE NOT NULL,
  reason            TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','completed','cancelled')),
  requested_by      BIGINT NOT NULL REFERENCES account.users(id),
  completed_at      TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Moving a student to the bed they are already in is not a transfer, and a row that says so would
  -- be written by a bug, not by a person.
  CHECK (to_bed_id <> from_bed_id),
  -- The audit trail §9 asks for is only worth having if it describes the tenancy it cites. Both keys
  -- say "the bed named on this row IS the bed that allocation holds", so a portal bug cannot write a
  -- transfer out of a bed the student never slept in. to_allocation_id is nullable until the new
  -- allocation is written, and MATCH SIMPLE leaves that row unchecked rather than rejecting it.
  -- The destination bed may legitimately be in another room — that is what a room transfer is — so
  -- there is deliberately no room-level pairing here, only the bed-to-allocation pairing.
  CONSTRAINT room_transfer_from_is_the_old_bed
    FOREIGN KEY (from_allocation_id, from_bed_id) REFERENCES allocation (id, bed_id),
  CONSTRAINT room_transfer_to_is_the_new_bed
    FOREIGN KEY (to_allocation_id, to_bed_id) REFERENCES allocation (id, bed_id)
);
CREATE INDEX IF NOT EXISTS room_transfer_from_idx ON room_transfer (from_allocation_id, created_at DESC);

-- §10. `UNIQUE (allocation_id)` on both of these is the whole point: an allocation is checked in
-- once and checked out once, so a double tap cannot issue two sets of keys and a re-check-in after
-- a transfer is a new allocation — which is what the transfer table above produces.
CREATE TABLE IF NOT EXISTS check_in (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  allocation_id    BIGINT NOT NULL REFERENCES allocation(id),
  checked_in_on    DATE NOT NULL,
  -- §10 "Verify student identity": who stood at the desk and what they were shown. Held as a user id,
  -- never a copy of an ID number; the personal record stays in account.tenant_profiles.
  verified_by      BIGINT NOT NULL REFERENCES account.users(id),
  identity_method  TEXT NOT NULL DEFAULT 'sa_id'
                   CHECK (identity_method IN ('sa_id','passport','refugee_permit','student_card','other')),
  condition_note   TEXT NOT NULL DEFAULT '',
  condition_rating TEXT NOT NULL DEFAULT ''
                   CHECK (condition_rating IN ('','good','fair','damaged')),
  keys_issued      TEXT[] NOT NULL DEFAULT '{}',
  other_items      TEXT[] NOT NULL DEFAULT '{}',
  meter_readings   JSONB NOT NULL DEFAULT '{}'::jsonb,   -- {water:…, electricity:…} at handover
  checked_in_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (allocation_id)
);

CREATE TABLE IF NOT EXISTS check_out (
  id                   BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  allocation_id        BIGINT NOT NULL REFERENCES allocation(id),
  checked_out_on       DATE NOT NULL,
  verified_by          BIGINT NOT NULL REFERENCES account.users(id),
  condition_note       TEXT NOT NULL DEFAULT '',
  condition_rating     TEXT NOT NULL DEFAULT ''
                       CHECK (condition_rating IN ('','good','fair','damaged')),
  outstanding_issues   TEXT NOT NULL DEFAULT '',
  keys_returned        TEXT[] NOT NULL DEFAULT '{}',
  keys_missing         TEXT[] NOT NULL DEFAULT '{}',
  -- §10 "Record outstanding charges where applicable". A figure on a record, not a bill: the rent
  -- rail's bill/bill_item pair is the only thing that may state what is owed, and this column is
  -- the landlord's note that something happened, which the ledger then turns into lines.
  outstanding_charges_zar NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (outstanding_charges_zar >= 0),
  checked_out_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (allocation_id)
);

-- §11. The documents housing issues. `lease_agreement` is deliberately NOT one of the kinds:
-- payments.lease plus the existing AcceptanceLetter/decision_letter machinery already own that
-- document, and §11 says not to build a second lease system. A placement letter is a housing
-- record; a lease is a money record.
CREATE TABLE IF NOT EXISTS placement_document (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  allocation_id  BIGINT NOT NULL REFERENCES allocation(id),
  kind           TEXT NOT NULL CHECK (kind IN ('placement_confirmation','allocation_letter',
                                               'check_in_form','check_out_form')),
  -- The document number, derived from the allocation it certifies, so one allocation's papers all
  -- carry the same spine and a dispute about a letter can be traced to a bed.
  number         TEXT NOT NULL,
  path           TEXT NOT NULL,               -- a storage key, never a host or directory (schema.sql:940)
  issued_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  issued_by      BIGINT REFERENCES account.users(id),
  UNIQUE (allocation_id, kind),
  UNIQUE (number)
);
CREATE INDEX IF NOT EXISTS placement_document_allocation_idx ON placement_document (allocation_id);

-- §"what other hosts say about this person" (owner request 2026-12-08): a host reviewing a resident
-- after their stay ends, so the next host reads the verdict before accepting them. One review per
-- completed stay, keyed on the allocation — the reviewer is always that allocation's own landlord,
-- checked in HousingService. A rating is required (1–5) and the words are optional. Held as user
-- ids like everything else here; names stay in account.
CREATE TABLE IF NOT EXISTS tenant_review (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  allocation_id  BIGINT NOT NULL REFERENCES allocation(id),
  reviewer_id    BIGINT NOT NULL REFERENCES account.users(id),
  tenant_user_id BIGINT NOT NULL REFERENCES account.users(id),
  rating         SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment        TEXT NOT NULL DEFAULT '' CHECK (char_length(comment) <= 1200),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (allocation_id)
);
CREATE INDEX IF NOT EXISTS tenant_review_tenant_idx ON tenant_review (tenant_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS tenant_review_reviewer_idx ON tenant_review (reviewer_id, created_at DESC);

RESET search_path;

CREATE SCHEMA IF NOT EXISTS chat;
SET search_path TO chat;

CREATE TABLE IF NOT EXISTS conversation (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  listing_id BIGINT REFERENCES listings.listing(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_seq   BIGINT NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS participant (
  conversation_id BIGINT REFERENCES conversation(id) ON DELETE CASCADE,
  user_id         BIGINT REFERENCES account.users(id),
  joined_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_read_seq   BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (conversation_id, user_id)
);

CREATE TABLE IF NOT EXISTS message (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id BIGINT NOT NULL REFERENCES conversation(id) ON DELETE CASCADE,
  sender_id       BIGINT NOT NULL REFERENCES account.users(id),
  seq             BIGINT NOT NULL,
  body            TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'sent' CHECK (status IN ('sent','delivered','read')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  delivered_at    TIMESTAMPTZ,
  read_at         TIMESTAMPTZ,
  UNIQUE (conversation_id, seq)
);
CREATE INDEX IF NOT EXISTS message_conv_idx ON message (conversation_id, seq);

-- A message that is not prose. `chat.message` was text-only, which meant anything structured had
-- to be written into a sentence — and a sentence cannot be rendered as a card with buttons on it,
-- or re-read by a client that needs the numbers rather than the phrasing.
-- `body` stays NOT NULL and stays the whole story on its own: a card's text line is what an old
-- client, a notification excerpt, and a search of the thread all show. `payload` is the same facts
-- in fields. That is why an offer card can be added without breaking a phone that has not updated.
ALTER TABLE chat.message ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'text'
  CHECK (kind IN ('text','offer','offer_outcome'));
-- The shape is the offer's own: {negotiation_id, offer_id, round, rent_zar, deposit_zar,
-- lease_months, move_in_date, message, outcome, by_role}. Kept as a snapshot rather than a set of
-- foreign keys into applications.*, because a chat thread outlives the negotiation it was written
-- about and must still be readable afterwards.
ALTER TABLE chat.message ADD COLUMN IF NOT EXISTS payload JSONB NOT NULL DEFAULT '{}';

-- A client retry after a lost ack must not write a second message. `client_ref` is the sender's
-- own id for that send; the partial index makes the same (conversation, sender, ref) the SAME
-- message, while every row written before this column existed (NULL) stays unconstrained.
ALTER TABLE chat.message ADD COLUMN IF NOT EXISTS client_ref TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS message_client_ref_idx
  ON chat.message (conversation_id, sender_id, client_ref)
  WHERE client_ref IS NOT NULL;

CREATE TABLE IF NOT EXISTS presence (
  user_id     BIGINT PRIMARY KEY REFERENCES account.users(id),
  online      BOOLEAN NOT NULL DEFAULT false,
  conn_count  INT NOT NULL DEFAULT 0,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A room, or a building. Every conversation this service has ever made is a listing-scoped pair — one seeker,
-- one landlord, with the offer machine attached — and a community group is the same table with more than two
-- readers in it. `kind` is the one column that says which, so the thread list, the read state, the seq
-- numbering and the WebSocket fan-out serve both without a parallel table reimplementing all four. Default
-- 'direct' describes what the existing rows already were. Full reasoning and the two indexes:
-- db/migrations/2026-12-18-community-group.sql.
ALTER TABLE chat.conversation ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'direct'
  CHECK (kind IN ('direct','community'));
-- One community room per accommodation. Partial, because a listing must still hold many pair threads.
CREATE UNIQUE INDEX IF NOT EXISTS conversation_community_listing_idx
  ON chat.conversation (listing_id) WHERE kind = 'community';
-- "Which rooms am I in" — `participant`'s primary key answers the opposite question only.
CREATE INDEX IF NOT EXISTS participant_user_idx ON chat.participant (user_id, conversation_id);

-- ============ maintenance (providers; requests by tenants; approved/assigned by landlords) ============
CREATE SCHEMA IF NOT EXISTS maintenance;
SET search_path TO maintenance;

CREATE TABLE IF NOT EXISTS service_category (
  id   INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,           -- plumbing, electrical, roofing, locksmith, pest, cleaning, appliance, painting, water, gas, hvac, general
  name TEXT NOT NULL
);

-- Provider business profile (identity lives in account.users with role='provider')
CREATE TABLE IF NOT EXISTS provider_profile (
  user_id       BIGINT PRIMARY KEY REFERENCES account.users(id) ON DELETE CASCADE,
  business_name TEXT NOT NULL DEFAULT '',
  trades        INT[] NOT NULL DEFAULT '{}',       -- service_category ids
  service_areas TEXT[] NOT NULL DEFAULT '{}',      -- cities/suburbs, e.g. { Wynberg, Claremont }
  bio           TEXT NOT NULL DEFAULT '',
  phone_public  TEXT NOT NULL DEFAULT '',
  available     BOOLEAN NOT NULL DEFAULT true,
  verification  TEXT NOT NULL DEFAULT 'unverified'
                CHECK (verification IN ('unverified','pending','verified','suspended')),  -- staff-verified (paperwork)
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A host's standing arrangement with a provider: the thing that was missing when the only record of "this host
-- uses this plumber" was one shortlist table nobody read (landlord_provider, below, still declared for that
-- reason) and a provider_id on one tenant's fault report. Lifecycle verbs are copied from ops.mandate on
-- purpose, and the columns a job needs to be quotable (rate_note, valid dates) live here rather than on the job.
CREATE TABLE IF NOT EXISTS contract (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  landlord_user_id  BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  provider_user_id  BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  property_id       BIGINT REFERENCES listings.property(id) ON DELETE SET NULL,  -- NULL = every property this host has
  trades            INT[]    NOT NULL DEFAULT '{}',        -- empty = any trade
  rate_note         TEXT     NOT NULL DEFAULT '',
  scope_note        TEXT     NOT NULL DEFAULT '',
  -- What the decision said, in the deciding party's own words: a provider's reason for declining, a host's
  -- reason for revoking. `role_application.reason` carries the same idea for a desk grant, for the same
  -- reason — a refusal the other side cannot re-read is a refusal they cannot answer.
  decision_note     TEXT     NOT NULL DEFAULT '',
  status            TEXT     NOT NULL DEFAULT 'proposed'
                    CHECK (status IN ('proposed','active','declined','revoked')),
  proposed_by       BIGINT REFERENCES account.users(id),
  decided_by        BIGINT REFERENCES account.users(id),
  proposed_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at        TIMESTAMPTZ,
  valid_from        DATE,
  valid_to          DATE,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (landlord_user_id <> provider_user_id),
  CHECK (valid_to IS NULL OR valid_from IS NULL OR valid_to >= valid_from)
);
CREATE UNIQUE INDEX IF NOT EXISTS contract_one_active
  ON contract (landlord_user_id, provider_user_id, COALESCE(property_id, 0))
  WHERE status = 'active';
CREATE INDEX IF NOT EXISTS contract_provider_idx ON contract (provider_user_id, status, proposed_at DESC);
CREATE INDEX IF NOT EXISTS contract_landlord_idx ON contract (landlord_user_id, status);

-- Landlord's own shortlist of providers ("pick a service provider from his portal"). Kept: a host can favour a
-- provider without any agreement being in force. `maintenance.contract` is what carries terms.
CREATE TABLE IF NOT EXISTS landlord_provider (
  landlord_id  BIGINT REFERENCES account.users(id),
  provider_id  BIGINT REFERENCES account.users(id),
  note         TEXT DEFAULT '',
  added_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (landlord_id, provider_id)
);

-- The work order. approval by landlord, assignment + confirmation by landlord,
-- execution status by provider (documented per-transition writers).
--
-- 2026-12-15: the host became able to originate work, not only to react to a tenant's report. That is why
-- tenant_id and listing_id are both nullable now — a geyser in an empty flat has no occupant and, depending on
-- how the property is sold, no listing either — and why `property_id` and `contract_id` exist to point at the
-- place and the arrangement instead. `service_request_has_a_place` is the guard that keeps that honest: a job
-- must resolve to somebody's home one way or the other. Status values did not change, because RequestTransition
-- already permits the landlord to move pending → approved (services/provider/src/models/RequestTransition.js:46);
-- the new path only decides who is allowed to create the row.
CREATE TABLE IF NOT EXISTS service_request (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  listing_id     BIGINT REFERENCES listings.listing(id),
  tenant_id      BIGINT REFERENCES account.users(id),   -- accepted applicant (occupant), when there is one
  property_id    BIGINT REFERENCES listings.property(id) ON DELETE SET NULL,   -- the host's building
  contract_id    BIGINT REFERENCES contract(id) ON DELETE SET NULL,
  landlord_id    BIGINT NOT NULL REFERENCES account.users(id),   -- denormalized from listing
  source         TEXT NOT NULL DEFAULT 'tenant_report'
                 CHECK (source IN ('tenant_report','host_request','scheduled')),
  raised_by      BIGINT REFERENCES account.users(id) ON DELETE SET NULL,   -- who filed it, whichever desk
  category_id    INT REFERENCES service_category(id),
  title          TEXT NOT NULL,
  description    TEXT NOT NULL DEFAULT '',
  urgency        TEXT NOT NULL DEFAULT 'standard' CHECK (urgency IN ('emergency','standard','flexible')),
  status         TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','approved','declined','assigned','in_progress',
                      'completed','confirmed','cancelled')),
  -- landlord decision
  landlord_note  TEXT, decided_at TIMESTAMPTZ,
  -- assignment (landlord picks provider)
  provider_id    BIGINT REFERENCES account.users(id),
  assigned_at    TIMESTAMPTZ, quote_zar NUMERIC(12,2), scheduled_for DATE,
  -- provider execution
  started_at     TIMESTAMPTZ, completed_at TIMESTAMPTZ,
  completion_notes TEXT DEFAULT '',
  -- landlord close-out
  confirmed_at   TIMESTAMPTZ, rating INT CHECK (rating BETWEEN 1 AND 5),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT service_request_has_a_place CHECK (tenant_id IS NOT NULL OR property_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS sr_status_idx ON service_request (status);
CREATE INDEX IF NOT EXISTS sr_landlord_idx ON service_request (landlord_id);
CREATE INDEX IF NOT EXISTS sr_provider_idx ON service_request (provider_id);
CREATE INDEX IF NOT EXISTS sr_tenant_idx ON service_request (tenant_id);
CREATE INDEX IF NOT EXISTS sr_property_idx ON service_request (property_id) WHERE property_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS sr_contract_idx ON service_request (contract_id) WHERE contract_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS sr_source_idx ON service_request (source, status);

CREATE TABLE IF NOT EXISTS request_photo (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id BIGINT NOT NULL REFERENCES service_request(id) ON DELETE CASCADE,
  path       TEXT NOT NULL,
  position   INT NOT NULL DEFAULT 0
);

-- Q2 (provider desk): this table was declared and never used — no repository, no route, no view.
-- Two columns make it a record instead of a gallery. `added_by` is who may delete the photo (R6);
-- without it the honest UI has no caption. `created_at` is what a landlord confirms against: the
-- job page interleaves transitions and photos by time, and "after 14:02 on the day he marked it
-- complete" is the whole evidentiary value. Both NOT NULL because the table holds zero rows — a
-- nullable column would be a permanent "unknown" branch in every template, and there is nothing
-- to be kind to. `path` stays a storage key (`photos/<uuid>.jpg`), never a host or a directory,
-- so a disk dev box and a blob deployment write rows of one shape.
ALTER TABLE request_photo ADD COLUMN IF NOT EXISTS added_by   BIGINT NOT NULL REFERENCES account.users(id);
ALTER TABLE request_photo ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT now();
CREATE INDEX IF NOT EXISTS request_photo_request_idx ON request_photo (request_id, position);

CREATE TABLE IF NOT EXISTS request_status_history (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id BIGINT NOT NULL REFERENCES service_request(id) ON DELETE CASCADE,
  from_status TEXT NOT NULL, to_status TEXT NOT NULL,
  note TEXT, by_user_id BIGINT,
  at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- R15 (provider desk): the "Handed back" lane reads history by the provider who moved the row,
-- and every job page reads a job's timeline by request. Both are provider/at + request_id lookups
-- on a table that so far was only ever written to.
CREATE INDEX IF NOT EXISTS rsh_by_user_idx ON request_status_history (by_user_id, at DESC, request_id);
CREATE INDEX IF NOT EXISTS rsh_request_idx ON request_status_history (request_id, at DESC);

-- 2026-12-18 (migrations/2026-12-18-issue-thread.sql): a report gets evidence and the two parties get a thread.
-- `request_message` is the thread — every word written on a job after it exists, by whichever party. It is NOT
-- chat's `conversation` (services/chat): that table is listing-scoped, its kind CHECK is an offer machine, and
-- a work order whose reply thread lives in another service's rows is a desk that stops when a container does.
-- `request_attachment` is the bytes, and it is NOT more columns on `request_photo`, because that table's two
-- rules — the evidence window (R5) and uploader-only delete (R6) — are written into its SQL for a PROVIDER's
-- completion photos. A tenant's report media is added while the job is `pending` by somebody who is not the
-- provider; one table would need `AND source = …` in every statement, and that is how a rule proven by the
-- database becomes a rule the next query forgot.
-- `message_id` NULL means "attached to the report itself": the words of a report are `service_request.description`,
-- so a mandatory first message would duplicate them into a second copy that drifts on the first edit.
-- `author_id` is NOT NULL with no cascade for the same reason `request_photo.added_by` is: erasing a member must
-- not silently delete the other party's evidence. A deletion runbook removes the requests first.
CREATE TABLE IF NOT EXISTS request_message (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id  BIGINT NOT NULL REFERENCES service_request(id) ON DELETE CASCADE,
  author_id   BIGINT NOT NULL REFERENCES account.users(id),
  body        TEXT   NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS request_message_request_idx ON request_message (request_id, id);
CREATE INDEX IF NOT EXISTS request_message_author_idx ON request_message (author_id, id DESC);

CREATE TABLE IF NOT EXISTS request_attachment (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id  BIGINT NOT NULL REFERENCES service_request(id) ON DELETE CASCADE,
  message_id  BIGINT REFERENCES request_message(id) ON DELETE CASCADE,
  author_id   BIGINT NOT NULL REFERENCES account.users(id),
  kind        TEXT   NOT NULL CHECK (kind IN ('photo','video')),
  path        TEXT   NOT NULL,
  mime        TEXT   NOT NULL,
  bytes       BIGINT NOT NULL CHECK (bytes > 0),
  position    INT    NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS request_attachment_request_idx ON request_attachment (request_id, message_id, position, id);
CREATE INDEX IF NOT EXISTS request_attachment_author_idx ON request_attachment (author_id, id DESC);

INSERT INTO service_category (slug,name) VALUES
 ('plumbing','Plumbing'),('electrical','Electrical'),('roofing','Roofing'),
 ('locksmith','Locksmith'),('pest','Pest control'),('cleaning','Cleaning'),
 ('appliance','Appliance repair'),('painting','Painting'),('water','Geyser/Water'),
 ('gas','Gas'),('hvac','Air-con/Heating'),('general','General maintenance'),
 ('gardening','Garden'),('security','Security systems')
ON CONFLICT (slug) DO NOTHING;

-- ============ staff (owned by services/staff) ============
CREATE SCHEMA IF NOT EXISTS staff;
SET search_path TO staff;

CREATE TABLE IF NOT EXISTS review_log (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  listing_id BIGINT NOT NULL REFERENCES listings.listing(id),
  reviewer_id BIGINT NOT NULL REFERENCES account.users(id),
  decision   TEXT NOT NULL CHECK (decision IN ('approve','reject','takedown','restore')),
  reason     TEXT DEFAULT '',
  snapshot   JSONB NOT NULL DEFAULT '{}'::jsonb,
  at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- A box built while moderation was approve/reject only keeps its old CHECK: replace it.
ALTER TABLE review_log DROP CONSTRAINT IF EXISTS review_log_decision_check;
ALTER TABLE review_log ADD CONSTRAINT review_log_decision_check
  CHECK (decision IN ('approve','reject','takedown','restore'));

-- One decision, one row. The service sends the decision's own timestamp for the whole write,
-- so a retried audit write collides here and is read back instead of logged twice. Without
-- this, a transient failure AFTER the commit produced a duplicate verdict on the next attempt.
CREATE UNIQUE INDEX IF NOT EXISTS review_log_once_idx
  ON review_log (listing_id, reviewer_id, decision, at);

CREATE TABLE IF NOT EXISTS user_admin_log (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  admin_id    BIGINT NOT NULL REFERENCES account.users(id),
  target_id   BIGINT NOT NULL REFERENCES account.users(id),
  action      TEXT NOT NULL,   -- suspend | unsuspend | set_role | verify_provider | suspend_provider
  detail      TEXT DEFAULT '',
  ok          BOOLEAN NOT NULL DEFAULT true,  -- false = the peer service refused; the attempt is still worth reading
  at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Databases created before the outcome was logged gain the column on the next db-init run.
ALTER TABLE user_admin_log ADD COLUMN IF NOT EXISTS ok BOOLEAN NOT NULL DEFAULT true;

-- Mirrors db/migrations/2026-12-20-staff-register.sql §2. Every writer this table had before the staff register
-- describes an act with a member account on the end of it, so NOT NULL was correct for all of them. An invitation
-- to the register is an act about a *mailbox* that may not be an account yet — the obstacle that table exists to
-- get around — so its target is permitted to be absent. Idempotent, catalog-only, and read tolerantly by
-- construction (`AuditFeedService.nameOf` answers '—' for a falsy id, and admin-audit.ejs prints '—' and hides the
-- Open button under `if (row.target_id)`), so the constraint was the only thing disagreeing with the view.
ALTER TABLE user_admin_log ALTER COLUMN target_id DROP NOT NULL;

-- Mirrors db/migrations/2026-12-20-staff-register.sql §3. Two of this table's readers key on target_id and had
-- nothing but the primary key to do it with: `AdminLogRepo.forTarget` (the history box on a member's page) and the
-- per-seat `last_action` subqueries on the staff register page, which measured 4.4ms against 500 rows with
-- `Rows Removed by Filter: 477` per seat. Ordered the way both queries read it, and not partial, because every
-- audit row stays a lookup candidate for the rest of its life.
CREATE INDEX IF NOT EXISTS user_admin_log_target_idx ON user_admin_log (target_id, at DESC, id DESC);

-- staff's own outbox (§3.4): consumers tail it through GET /api/events behind X-Internal-Token.
CREATE TABLE IF NOT EXISTS events (
  id       BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type     TEXT NOT NULL,
  actor    TEXT NOT NULL DEFAULT '',
  payload  JSONB NOT NULL DEFAULT '{}'::jsonb,
  at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS staff_events_idx ON events (type, id);

-- ============ platform event outbox (cross-service push, tail by id) ============
CREATE SCHEMA IF NOT EXISTS platform;
SET search_path TO platform;

CREATE TABLE IF NOT EXISTS events (
  id       BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type     TEXT NOT NULL,
  actor    TEXT NOT NULL DEFAULT '',
  payload  JSONB NOT NULL DEFAULT '{}'::jsonb,
  at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS events_type_idx ON events (type, id);

-- ============ application seeds that are cheap (amenities) ============
SET search_path TO listings;
INSERT INTO amenity (slug, name) VALUES
 ('wifi','Wi-Fi'),('parking','Parking'),('security','Gated security'),('water','Borehole water'),
 ('stove','Stove/oven'),('fridge','Fridge'),('furnished','Furnished'),('pets','Pet friendly'),
 ('own_entrance','Own entrance'),('geyser','Geyser/hot water'),('aircon','Air conditioning'),
 ('balcony','Balcony'),('garden','Garden'),('dsm','DSM/TV'),('bakkies_share','Share transport nearby')
ON CONFLICT (slug) DO NOTHING;

-- ============ payments (owned by services/payments — pay.accofinder.test) ============
-- Money doctrine: this service is the ONLY place card/charge/payout state lives.
-- Other services never move money themselves — they create invoices through the
-- internal API (CONTRACTS §4/§8) and read status back. Amounts are ZAR NUMERIC(12,2),
-- matching rent_zar elsewhere.
CREATE SCHEMA IF NOT EXISTS payments;
SET search_path TO payments;

-- one gateway customer (Paystack) per platform user, created lazily on first charge
CREATE TABLE IF NOT EXISTS payer (
  user_id         BIGINT PRIMARY KEY REFERENCES account.users(id),
  gateway         TEXT NOT NULL DEFAULT 'paystack',
  customer_ref    TEXT,                     -- gateway customer code
  default_auth_id TEXT,                     -- saved card authorization code
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- what a user/org subscribes to (landlord plans; provider pro tier later)
CREATE TABLE IF NOT EXISTS plan (
  id           INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code         TEXT UNIQUE NOT NULL,        -- e.g. landlord_basic | landlord_pro
  name         TEXT NOT NULL,
  amount_zar   NUMERIC(12,2) NOT NULL,
  period       TEXT NOT NULL CHECK (period IN ('month','year')),
  perks        JSONB NOT NULL DEFAULT '{}'  -- {"max_listings":5,"email_sms":true}
);

CREATE TABLE IF NOT EXISTS subscription (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id      BIGINT NOT NULL REFERENCES account.users(id),
  plan_id      INT NOT NULL REFERENCES plan(id),
  status       TEXT NOT NULL DEFAULT 'active'
               CHECK (status IN ('active','past_due','canceled')),
  gateway_sub  TEXT,
  renews_at    TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- money-in (application fee, deposit, plan charge, provider-job invoice) and
-- money-out (payout to landlord/provider) share one immutable ledger.
CREATE TABLE IF NOT EXISTS charge (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id       BIGINT NOT NULL REFERENCES account.users(id),   -- who pays
  kind          TEXT NOT NULL CHECK (kind IN ('application_fee','deposit','plan','invoice','usage')),
  listing_id    BIGINT,                 -- plain id, no FK (cross-DB safe)
  request_id    BIGINT,                 -- maintenance job this money relates to, if any
  amount_zar    NUMERIC(12,2) NOT NULL CHECK (amount_zar >= 0),
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','auth','paid','failed','refunded')),
  gateway_ref   TEXT,                   -- gateway reference we reconciled against
  receipt       JSONB NOT NULL DEFAULT '{}',  -- last gateway response (sanitised)
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS charge_user_idx ON charge (user_id, status);

-- `holding_fee`: the money that takes a place off the market while the paperwork finishes, raised
-- the moment one side accepts a price (docs/hybrid-pricing-brief.md §2). It is a new kind rather
-- than a second `deposit` because the two are different promises — a deposit is refundable
-- damage cover handed to the landlord, a holding fee is what the seeker pays AccoFinder to keep
-- the listing advertised and the application queued — and a ledger whose kinds cannot tell those
-- apart cannot answer "show all fees up front" (§7) or a refund dispute. The CHECK is dropped and
-- re-added by name so a database that already has the constraint picks up the new value from a
-- plain re-run of this file, the way review_log's decision check does.
-- `rent` and `booking_fee` join for the rent-and-fees feature (docs/rent-payments-brief.md): `rent` is
-- money a resident pays against a lease bill — ONE kind for the whole bill, because a single payment
-- commonly covers rent plus a water or electricity line and `payment_allocation` is what says which
-- lines it settled; a per-line kind would force one charge per line and make a part-payment a lie.
-- `booking_fee` is the guest-facing confirmation charge the booking flow raises; it carries the
-- add-on platform fee (Charge.feePolicy), which is why it is a kind and not a bill line.
-- `hosting_fee` is the built-in AccoFinder Hosting agency's share of a property's desk receipts
-- (db/migrations/2026-12-03-hosting-fee-kind.sql): the platform's own money, so fee policy is
-- `none` and no provider payout is created.
ALTER TABLE payments.charge DROP CONSTRAINT IF EXISTS charge_kind_check;
ALTER TABLE payments.charge ADD CONSTRAINT charge_kind_check
  CHECK (kind IN ('application_fee','deposit','holding_fee','plan','invoice','usage','rent','booking_fee','hosting_fee'));

CREATE TABLE IF NOT EXISTS payout (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id       BIGINT NOT NULL REFERENCES account.users(id),   -- who gets paid (landlord/provider)
  amount_zar    NUMERIC(12,2) NOT NULL CHECK (amount_zar > 0),
  bank_ref      TEXT,
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','in_transit','paid','reversed')),
  gateway_ref   TEXT,
  note          TEXT DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- what the gateway told us (webhook log — idempotency + audit)
CREATE TABLE IF NOT EXISTS gateway_event (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source        TEXT NOT NULL,            -- 'paystack'
  event_id      TEXT NOT NULL,            -- gateway event id (dedupe key)
  type          TEXT NOT NULL,            -- charge.success, transfer.success, ...
  payload       JSONB NOT NULL,
  processed_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (source, event_id)
);

-- every state change, for the ledger trail (mirrors listings.status_history idea)
CREATE TABLE IF NOT EXISTS money_history (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  table_name TEXT NOT NULL CHECK (table_name IN ('charge','payout','subscription')),
  row_id     BIGINT NOT NULL,
  from_state TEXT,
  to_state   TEXT NOT NULL,
  by_actor   TEXT NOT NULL DEFAULT 'system',  -- user:<id> | staff:<id> | webhook | system
  at         TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- payments service event outbox (charge.paid, payout.completed → consumers pull)
CREATE TABLE IF NOT EXISTS payments.events (
  id       BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type     TEXT NOT NULL,
  actor    TEXT NOT NULL DEFAULT '',
  payload  JSONB NOT NULL DEFAULT '{}',
  at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- starter plans (landlord tiering per Phase 5 monetization model)
INSERT INTO plan (code, name, amount_zar, period, perks) VALUES
 ('landlord_basic','Basic',0,'month','{"max_listings": 3, "email_sms": false}'),
 ('landlord_pro','Pro',199,'month','{"max_listings": 25, "email_sms": true}'),
 ('landlord_agency','Agency',599,'month','{"max_listings": -1, "email_sms": true}')
ON CONFLICT (code) DO NOTHING;

-- ---------- rent, bills and DebiCheck mandates (docs/rent-payments-brief.md) ----------
-- Everything above models money as it MOVES: a charge, a payout, a subscription renewal. Nothing above
-- answers "what does this resident owe, and how much of it has arrived", because a rent obligation is not
-- a transaction — it is a standing debt that transactions settle. So the obligation gets its own rows:
-- `lease` (the agreement a debt exists under) → `lease_line` (the host's standing extras on top of rent)
-- → `bill` (one period) → `bill_item` (one line of it) → `payment_allocation` (which lines a payment
-- settled). The alternative — subtracting charges from `listing.rent_zar` at read time — is wrong the
-- first time someone pays part of two lines in one checkout, and a host's outstanding balance is exactly
-- the number they will argue about.
--
-- Vocabulary: these tables are written in the product's new words, before the repo-wide rename pass.
-- `host_user_id` is who is owed (the word the codebase still spells `landlord`), `resident_user_id` is
-- the occupant who owes (still spelled `tenant`), and every sentence a user reads calls that person a
-- guest. Deliberately NOT `guest_user_id`: the account role that books and applies and the person living
-- under a lease are two stages, and collapsing them here would lose the distinction the offer state
-- machine already depends on.
CREATE TABLE IF NOT EXISTS lease (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  listing_id       BIGINT NOT NULL,                    -- plain id, no FK (the `charge` table's rule)
  resident_user_id BIGINT NOT NULL REFERENCES account.users(id),   -- who owes (was: tenant)
  host_user_id     BIGINT NOT NULL REFERENCES account.users(id),   -- who is owed (was: landlord)
  negotiation_id   BIGINT,                            -- the thread that produced this, so money ties to a price
  base_rent_zar    NUMERIC(12,2) NOT NULL CHECK (base_rent_zar >= 0),
  period           TEXT NOT NULL DEFAULT 'month' CHECK (period IN ('week','month')),
  billing_day      SMALLINT NOT NULL DEFAULT 1 CHECK (billing_day BETWEEN 1 AND 28),
  start_date       DATE NOT NULL,
  end_date         DATE,
  collect          TEXT NOT NULL DEFAULT 'manual'
                   CHECK (collect IN ('mandate','manual')),   -- auto through DebiCheck, or the guest pays
  status           TEXT NOT NULL DEFAULT 'active'
                   CHECK (status IN ('active','paused','ended','canceled')),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 1-28, not 1-31: a billing day of 31 silently becomes 28/29/30 in the short months, which means the
-- rent is due on a different date depending on the calendar and the mandate authorises a schedule the
-- guest never agreed to. A host who wants "end of month" picks 28 and the pass treats it as last-day.
CREATE UNIQUE INDEX IF NOT EXISTS lease_one_per_pair ON lease (listing_id, resident_user_id)
  WHERE status IN ('active','paused');
CREATE INDEX IF NOT EXISTS lease_billable_idx ON lease (billing_day, id) WHERE status = 'active';

-- The host's standing charges on top of rent. `kind <> 'rent'` is not tidiness: rent lives on
-- `lease.base_rent_zar` and the bill pass always emits it, so a rent row here would be a second copy of
-- one number, free to drift the first time the rent is negotiated up.
CREATE TABLE IF NOT EXISTS lease_line (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  lease_id    BIGINT NOT NULL REFERENCES lease(id),
  kind        TEXT NOT NULL CHECK (kind IN ('water','electricity','wifi','cleaning','rates','levy',
                                            'insurance','security','parking','other')),
  label       TEXT NOT NULL,                    -- printed on the bill: "Water and electricity, shared"
  amount_zar  NUMERIC(12,2) NOT NULL CHECK (amount_zar >= 0),
  every       TEXT NOT NULL DEFAULT 'month' CHECK (every IN ('once','week','month')),
  from_date   DATE,
  to_date     DATE,
  active      BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lease_line_lease_idx ON lease_line (lease_id, active);

-- One statement per lease per period. `UNIQUE (lease_id, period_from)` is the idempotence key the monthly
-- pass writes against — run it twice on the same morning and the second run must find the bill already
-- there, exactly the way `gateway_event UNIQUE (source, event_id)` stops a replayed webhook from paying
-- for a charge twice.
CREATE TABLE IF NOT EXISTS bill (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  lease_id    BIGINT NOT NULL REFERENCES lease(id),
  period_from DATE NOT NULL,
  period_to   DATE NOT NULL,
  due_date    DATE NOT NULL,
  status      TEXT NOT NULL DEFAULT 'open'
              CHECK (status IN ('draft','open','partial','paid','void','refunded')),
  issued_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at   TIMESTAMPTZ,
  note        TEXT DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (lease_id, period_from)
);
CREATE INDEX IF NOT EXISTS bill_due_idx ON bill (due_date, id) WHERE status IN ('open','partial');

-- `amount_zar` is what was agreed for the line; what has been paid against it is the sum of
-- `payment_allocation`, never a second column that has to be kept in step by every writer. `status` is a
-- coarse label for filters and is derived on write; the statement prints the arithmetic.
CREATE TABLE IF NOT EXISTS bill_item (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bill_id     BIGINT NOT NULL REFERENCES bill(id),
  kind        TEXT NOT NULL CHECK (kind IN ('rent','water','electricity','wifi','cleaning','rates',
                                            'levy','insurance','security','parking','other')),
  label       TEXT NOT NULL,
  amount_zar  NUMERIC(12,2) NOT NULL CHECK (amount_zar >= 0),
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','partial','paid','void')),
  from_line_id BIGINT,                          -- the lease_line this came from, so an edit shows up
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS bill_item_bill_idx ON bill_item (bill_id, id);

-- Which lines a payment settled. One charge can cover rent and water at once; one line can be settled by
-- two charges (a part-payment then the balance). Anything that answers "what is still owed" has to go
-- through here, which is why the sum cannot exceed the charge: that rule is arithmetic across two tables,
-- so it lives in AllocationService, and the CHECK that could not express it is not a gap in the schema.
CREATE TABLE IF NOT EXISTS payment_allocation (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  charge_id    BIGINT NOT NULL REFERENCES charge(id),
  bill_item_id BIGINT NOT NULL REFERENCES bill_item(id),
  amount_zar   NUMERIC(12,2) NOT NULL CHECK (amount_zar > 0),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (charge_id, bill_item_id)
);
CREATE INDEX IF NOT EXISTS allocation_item_idx ON payment_allocation (bill_item_id);
CREATE INDEX IF NOT EXISTS allocation_charge_idx ON payment_allocation (charge_id);

-- A DebiCheck mandate: the guest's authenticated instruction to their bank to let a fixed amount be
-- collected on a schedule. Since 2019 no new AED/NAED mandates are accepted, so this — authenticated in
-- the customer's own banking app — is the only way to pull money from a South African account, and the
-- rules that shape the columns are its: a completed collection cannot be reversed, the customer can
-- cancel future collections at their bank without asking us, and a changed amount needs fresh consent.
-- Hence `authorised_amount_zar`: it is the fixed base rent and nothing else, so variable extras stay
-- checkout-only instead of requiring a new mandate every time the water bill moves.
--
-- NO BANK ACCOUNT NUMBER IS STORED HERE. The provider holds the account and returns a reference; what
-- we keep is enough to talk to a guest about their own mandate — bank, account type, the last four
-- digits — because a platform that copies a customer's account number into its own database has taken on
-- a POPIA responsibility it does not need, and the encryption this project does have (account service's
-- Crypto) is for identity documents the disclosure flow actually shows.
CREATE TABLE IF NOT EXISTS mandate (
  id                    BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  lease_id              BIGINT NOT NULL REFERENCES lease(id),
  user_id               BIGINT NOT NULL REFERENCES account.users(id),   -- the guest whose bank is debited
  provider              TEXT NOT NULL DEFAULT 'stitch',                 -- 'stitch' | 'stub'
  mandate_ref           TEXT,                         -- the provider's id; we collect against THIS
  bank_id               TEXT,                         -- SA bank code, not a name: the provider needs the code
  account_type          TEXT NOT NULL DEFAULT 'cheque'
                        CHECK (account_type IN ('cheque','savings','business')),
  masked_account        TEXT,                         -- last four digits only, for display and disputes
  account_holder_name   TEXT NOT NULL DEFAULT '',
  authorised_amount_zar NUMERIC(12,2) NOT NULL CHECK (authorised_amount_zar >= 0),
  frequency             TEXT NOT NULL DEFAULT 'monthly' CHECK (frequency IN ('weekly','monthly')),
  status                TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending','authenticating','active','paused','cancelled','declined','expired')),
  authentication_url    TEXT,                         -- where the guest goes to approve it in their bank app
  pending_since         TIMESTAMPTZ NOT NULL DEFAULT now(),
  authenticated_at      TIMESTAMPTZ,
  cancelled_at          TIMESTAMPTZ,
  cancel_reason         TEXT DEFAULT '',              -- 'at_bank' | 'by_guest' | 'revoked' | 'expired' | 'declined' (Mandate.CANCEL_REASONS)
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- One live mandate per lease, at any point in its life: pending → authenticating → active is one journey,
-- and two pending mandates would mean the guest was asked to authenticate the same rent twice. `paused`
-- counts as live because the bank can hand the same mandate back to us; replacing it would mean asking the
-- guest to authenticate the same rent a second time.
-- Dropped and rebuilt rather than `CREATE INDEX IF NOT EXISTS`: an index that already exists keeps its OLD
-- predicate no matter what the file now says, so a lease with a paused mandate would be free to open a
-- second one on a database that was created before `paused` existed.
DROP INDEX IF EXISTS payments.mandate_one_live_per_lease;
CREATE UNIQUE INDEX mandate_one_live_per_lease ON mandate (lease_id)
  WHERE status IN ('pending','authenticating','active','paused');
CREATE INDEX IF NOT EXISTS mandate_collect_idx ON mandate (lease_id) WHERE status = 'active';

-- Stitch speaks DebiCheck in two ids and we have to keep both: `provider_consent_ref` is the consent
-- request we created (cancel it, poll it, and match a `payment-consent-request` webhook back to this row),
-- while `mandate_ref` holds the BANK-issued mandate reference the debit order is written against.
-- `contract_ref` is the creditor contract number we supplied: it is what the guest sees on their own bank
-- statement, it is immutable once a collection has run, and a guest who phones their bank quotes it — so
-- it is data, not a detail, and a re-issued mandate must not silently invent a new one.
ALTER TABLE payments.mandate ADD COLUMN IF NOT EXISTS provider_consent_ref TEXT;
ALTER TABLE payments.mandate ADD COLUMN IF NOT EXISTS contract_ref TEXT;

-- The consent status list grows a `paused` member because Stitch publishes `PaymentConsentPaused` as a
-- state a DebiCheck consent can sit in, and a bank-side pause is not a cancellation — the guest does not
-- need to authenticate again when it resumes. An inline column CHECK cannot be altered, so it is dropped
-- and re-added under the name Postgres itself gives it, so a re-run replaces the same constraint instead of
-- piling a second one next to it (see `money_history_table_check` below for what the other choice costs).
ALTER TABLE payments.mandate DROP CONSTRAINT IF EXISTS mandate_status_check;
ALTER TABLE payments.mandate ADD CONSTRAINT mandate_status_check
  CHECK (status IN ('pending','authenticating','active','paused','cancelled','declined','expired'));

-- One attempt to collect one bill through one mandate. This table exists because DebiCheck is not an API
-- call: Stitch takes a batch file at least three business days before the day the bank may debit, the
-- answer comes back in a file the next morning, and "it failed — insufficient funds" is a fact that
-- arrives days after we asked. Without a row per attempt there is nowhere to park a submitted-but-
-- unanswered collection, and a re-run would submit the same debit twice.
-- A failure must be retryable, so the unique key is partial: one LIVE attempt per bill, and a failed or
-- cancelled row frees the way for the next one (the fresh row is what carries the new nonce).
CREATE TABLE IF NOT EXISTS mandate_collection (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  mandate_id      BIGINT NOT NULL REFERENCES mandate(id),
  bill_id         BIGINT NOT NULL REFERENCES bill(id),
  lease_id        BIGINT NOT NULL,                    -- plain id, for the "show me this lease's pulls" read
  action_date     DATE NOT NULL,                      -- the day the bank is told to debit
  amount_zar      NUMERIC(12,2) NOT NULL CHECK (amount_zar > 0),
  status          TEXT NOT NULL DEFAULT 'scheduled'
                  CHECK (status IN ('scheduled','submitted','success','failed','cancelled')),
  provider        TEXT NOT NULL DEFAULT 'stitch',
  batch_ref       TEXT,                               -- which file carried it out
  collection_ref  TEXT,                               -- the provider's per-row id, so a webhook finds us
  failure_reason  TEXT DEFAULT '',                    -- 'insufficientFunds' | 'cancelled' | … verbatim
  note            TEXT DEFAULT '',
  scheduled_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  submitted_at    TIMESTAMPTZ,
  settled_at      TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS mandate_collection_one_live_per_bill
  ON mandate_collection (bill_id) WHERE status IN ('scheduled','submitted');
CREATE INDEX IF NOT EXISTS mandate_collection_batch_idx
  ON mandate_collection (status, action_date) WHERE status IN ('scheduled','submitted');
CREATE INDEX IF NOT EXISTS mandate_collection_lease_idx ON mandate_collection (lease_id, action_date);

-- The link the statement needs from the other side: a charge that settled a bill knows which bill, and a
-- payout knows which money funded it (so a transfer can never exceed what actually arrived after the
-- platform's share). Both are nullable plain ids rather than FKs because most charges are not bill
-- payments and most payouts are not funded by one charge — a NOT NULL would be a fiction the writers
-- would work around.
ALTER TABLE payments.charge  ADD COLUMN IF NOT EXISTS bill_id BIGINT;
ALTER TABLE payments.payout  ADD COLUMN IF NOT EXISTS charge_id BIGINT;
CREATE INDEX IF NOT EXISTS charge_bill_idx  ON payments.charge (bill_id) WHERE bill_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS payout_charge_idx ON payments.payout (charge_id) WHERE charge_id IS NOT NULL;

-- A charge funds at most one payout. This is the constraint that makes a redelivered `charge.success`
-- harmless rather than expensive: without it, two deliveries of the same "the host paid the invoice"
-- webhook would create two transfers to the provider, and a duplicate INBOUND charge is merely
-- confusing while a duplicate OUTBOUND transfer is money the platform has to chase. It is partial
-- because a payout that was not funded by one of our charges (a peer calling POST /internal/payouts
-- directly) has NULL here and must be allowed as many of its own rows as it likes — and the writer
-- matches this exact predicate, because ON CONFLICT only recognises a partial index when the arbiter
-- inference names it.
DROP INDEX IF EXISTS payout_charge_idx;
CREATE UNIQUE INDEX IF NOT EXISTS payout_one_per_charge
  ON payments.payout (charge_id) WHERE charge_id IS NOT NULL;

-- The ledger trail has to be able to name these rows, or a mandate cancelled at the bank leaves no trace
-- of who knew and when. Dropped and re-added by name like `charge_kind_check`, so a database that already
-- has the old list picks up the new one from a plain re-run.
-- BOTH names are dropped on purpose. Postgres names an inline column CHECK after the column
-- (`money_history_table_name_check`), and the first time this block ran on a live database it replaced
-- that with the explicit one below. A re-run that only drops the old name then fails with "constraint
-- already exists" — which is how a schema file that is meant to be re-applied becomes a deploy blocker.
ALTER TABLE payments.money_history DROP CONSTRAINT IF EXISTS money_history_table_check;
ALTER TABLE payments.money_history DROP CONSTRAINT IF EXISTS money_history_table_name_check;
ALTER TABLE payments.money_history ADD CONSTRAINT money_history_table_check
  CHECK (table_name IN ('charge','payout','subscription','lease','bill','mandate'));

-- ============ notifications (owned by services/notify — notify.accofinder.test, Phase 5 brief) ============
CREATE SCHEMA IF NOT EXISTS notify;
SET search_path TO notify;

-- premium-channel entitlement per owner (landlord) — Phase 5 brief §4
CREATE TABLE IF NOT EXISTS entitlement (
  owner_user_id  BIGINT PRIMARY KEY REFERENCES account.users(id),
  email_enabled  BOOLEAN NOT NULL DEFAULT false,
  sms_enabled    BOOLEAN NOT NULL DEFAULT false,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- the RECIPIENT's own consent (Phase 5 §5): no row = consented, nothing muted
CREATE TABLE IF NOT EXISTS recipient_preference (
  recipient_user_id BIGINT PRIMARY KEY,
  email_enabled     BOOLEAN NOT NULL DEFAULT true,
  sms_enabled       BOOLEAN NOT NULL DEFAULT true,
  muted_kinds       TEXT[]  NOT NULL DEFAULT '{}',
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS notification (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  recipient_id BIGINT NOT NULL REFERENCES account.users(id),
  kind         TEXT NOT NULL,              -- application.new | job.assigned | request.approved ...
  title        TEXT NOT NULL,
  body         TEXT NOT NULL DEFAULT '',
  link         TEXT DEFAULT '',            -- in-app click target (same-subdomain URL)
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS notification_recipient_idx ON notification (recipient_id, id DESC);

-- one row per channel attempt; read-state exists ONLY for in-app (Phase 5 §5)
CREATE TABLE IF NOT EXISTS delivery (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  notification_id  BIGINT NOT NULL REFERENCES notification(id),
  channel          TEXT NOT NULL CHECK (channel IN ('inapp','email','sms')),
  status           TEXT NOT NULL DEFAULT 'queued'
                   CHECK (status IN ('queued','sent','delivered','read','failed','skipped')),
  skip_reason      TEXT,                   -- 'no_entitlement' | 'no_channel_target' ...
  provider_ref     TEXT,                   -- SMTP message-id / SMS sid for receipts
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (notification_id, channel)
);

-- billable usage per owner per premium channel (Phase 5: feeds services/payments)
CREATE TABLE IF NOT EXISTS usage_log (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_user_id    BIGINT NOT NULL REFERENCES account.users(id),
  channel          TEXT NOT NULL CHECK (channel IN ('email','sms')),
  notification_id  BIGINT NOT NULL,
  cost_minor       INT NOT NULL DEFAULT 0,     -- gateway price snapshot at send time
  billed           BOOLEAN NOT NULL DEFAULT false,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS usage_unbilled_idx ON usage_log (owner_user_id) WHERE NOT billed;

-- outbox for event push (§3) — one per service; consumers pull GET /api/events?after_id=
CREATE TABLE IF NOT EXISTS notify.events (
  id       BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  type     TEXT NOT NULL,
  actor    TEXT NOT NULL DEFAULT '',
  payload  JSONB NOT NULL DEFAULT '{}',
  at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------- services/notify: what the built engine needs on top of the above ----------
-- The engine owns the `notify` SCHEMA of the shared `accofinder` database, so the
-- `REFERENCES account.users(id)` clauses above cannot travel with it: cross-service
-- ids are plain BIGINTs and identity is resolved over HTTP (CONTRACTS §1).
-- `node tools/db-apply.js --schema notify` applies this section with those clauses
-- stripped, then these idempotent extensions. Nothing is re-designed. (An earlier draft
-- of this file and of services/notify/.env described a separate `acco_notify` database; no
-- cluster this project has ever run has held one, and a deployed server would be asked to
-- connect to a database that does not exist.)
ALTER TABLE notification ADD COLUMN IF NOT EXISTS owner_user_id BIGINT;   -- landlord whose entitlement gates email/SMS and whose usage_log rows grow
CREATE INDEX IF NOT EXISTS notification_owner_idx ON notification (owner_user_id);

ALTER TABLE entitlement ADD COLUMN IF NOT EXISTS plan_code TEXT;           -- landlord_pro / landlord_agency: the tier that justified the toggle (services/payments §8.6)

-- Email/SMS need an address, but the account service's identity card deliberately
-- carries no PII — so the engine stores only what it was legitimately handed: the
-- recipient's own email at session validation, or a `to.email`/`to.phone` a trusted
-- caller passed. Missing row ⇒ delivery skip_reason 'no_channel_target'.
CREATE TABLE IF NOT EXISTS recipient_contact (
  recipient_user_id BIGINT PRIMARY KEY,
  email             TEXT,
  phone             TEXT,
  full_name         TEXT,
  source            TEXT NOT NULL DEFAULT 'session',  -- 'session' | 'trigger'
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ============ cross-section views: defined last, because they read more than one section ============
-- `property_rollup` is owned by listings (its name says so, and services/portal queries it), but it
-- counts pending applications, so it cannot exist before the applications section has created its
-- table. db/schema.sql is applied by `psql -f` and by `node tools/db-apply.js --schema <list>` in
-- file order, and both stop at the first error, so any statement that reaches forward into a later
-- section has to live down here. `db-apply.js` still files this under `listings` — it reads the
-- qualified name, not the position — so `--schema listings` continues to bring the view with it.
CREATE OR REPLACE VIEW listings.property_rollup AS
SELECT p.id AS property_id,
       p.name,
       count(l.id)                                              AS units,
       count(l.id) FILTER (WHERE l.status = 'live')             AS live,
       count(l.id) FILTER (WHERE l.status = 'draft')            AS drafts,
       count(l.id) FILTER (WHERE l.status = 'deactivated')      AS deactivated,
       min(l.available_from)                                    AS earliest_available,
       (SELECT count(*) FROM applications.application a
          JOIN listings.listing ll ON ll.id = a.listing_id
         WHERE ll.property_id = p.id AND a.status = 'pending')  AS applicants_waiting
  FROM listings.property p
  LEFT JOIN listings.listing l ON l.property_id = p.id
 GROUP BY p.id;


-- Mirror of db/migrations/2026-11-25-inventory-housing.sql (section 9), the same two views that
-- migration adds to a database that already exists. Both reach across sections - listings, housing,
-- applications - so they live here rather than in the housing block, which is the rule this whole
-- tail of the file exists for.
-- ── 9 · one definition of "occupied" (§5, §6, §12) ────────────────────────────────────────────
-- §5 forbids a landlord typing an occupancy figure the system can derive, and §6 asks for the bed
-- grid. Both need exactly one place that answers "what is this bed doing right now", or the L2 card
-- and the allocation screen will disagree — which is the reason listings.property_rollup was written
-- as a view in the first place (schema.sql:1487).
--
-- Four words answer for the bed: 'available', 'held' (a pending allocation, not yet confirmed),
-- 'reserved' (confirmed, nobody at the desk) and 'occupied' (active, or confirmed after check-in),
-- plus 'maintenance' and 'retired' from the physical row. The join to allocation is single-valued
-- *because of* allocation_one_live_per_bed above, and that is the whole design: the index is what
-- makes this view return one row per bed, so no service has to remember to pick the newest one.
-- 'held' is in the list because the index counts a pending row as live — a view that called that bed
-- available would show the landlord a free bed the schema is about to reject. A completed or
-- cancelled allocation drops out and the bed is free again — and a move_out_on that has simply gone
-- by does not, because the status only moves when somebody writes the check_out row (§10).
CREATE OR REPLACE VIEW housing.bed_state AS
SELECT b.id                AS bed_id,
       b.listing_id,
       l.property_id,
       l.landlord_id,
       b.number,
       b.label,
       b.state             AS physical_state,
       a.id                AS allocation_id,
       a.ref               AS allocation_ref,
       a.status            AS allocation_status,
       a.student_user_id,
       a.move_in_on,
       a.move_out_on,
       (ci.id IS NOT NULL) AS checked_in,
       CASE
         WHEN b.state = 'retired'     THEN 'retired'
         WHEN b.state = 'maintenance' THEN 'maintenance'
         WHEN a.id IS NULL            THEN 'available'
         WHEN a.status = 'active'     THEN 'occupied'
         WHEN a.status = 'confirmed'  THEN CASE WHEN ci.id IS NOT NULL THEN 'occupied' ELSE 'reserved' END
         -- 'pending' is NOT available. allocation_one_live_per_bed counts a pending row as live, so
         -- the database will refuse a second allocation onto this bed; a view that answered
         -- 'available' would show the landlord a free bed the schema is about to reject. One word
         -- narrower than the index is the whole reason this branch is written out.
         WHEN a.status = 'pending'    THEN 'held'
         ELSE 'available'
       END                 AS state
  FROM listings.bed b
  JOIN listings.listing l ON l.id = b.listing_id
  LEFT JOIN housing.allocation a
         ON a.bed_id = b.id AND a.status IN ('pending','confirmed','active')
  LEFT JOIN housing.check_in ci ON ci.allocation_id = a.id;

-- The room, as §5 wants it managed: the advertised capacity the landlord entered, the bed count the
-- inventory actually holds, and the status derived from both. `capacity` and `beds` sit side by side
-- on purpose — §6 asks the system to distinguish a room's stated capacity from its real available
-- beds, and a screen cannot show the gap if one number overwrites the other.
-- 'under_maintenance' reads listings.listing_block, because that table is already what the landlord
-- knows about a room being out of service (schema.sql:620: "available_from is a promise to a seeker;
-- a block is what the landlord actually knows"), and a second source for the same fact would be a
-- second thing to keep in step.
CREATE OR REPLACE VIEW listings.room_inventory AS
SELECT l.id       AS listing_id,
       l.landlord_id,
       l.property_id,
       l.building_id,
       l.floor_id,
       l.room_number,
       l.title,
       l.status   AS listing_status,
       l.capacity AS advertised_capacity,
       l.rent_zar,
       l.available_from,
       count(bs.bed_id)                                                   AS beds,
       count(bs.bed_id) FILTER (WHERE bs.physical_state = 'active')       AS sellable_beds,
       count(bs.bed_id) FILTER (WHERE bs.state = 'occupied')              AS occupied_beds,
       count(bs.bed_id) FILTER (WHERE bs.state = 'reserved')              AS reserved_beds,
       count(bs.bed_id) FILTER (WHERE bs.state = 'held')                  AS held_beds,
       count(bs.bed_id) FILTER (WHERE bs.state = 'available')             AS available_beds,
       count(bs.bed_id) FILTER (WHERE bs.physical_state IN ('maintenance','retired'))
                                                                          AS unavailable_beds,
       CASE
         WHEN l.status IN ('draft','deactivated')                        THEN 'inactive'
         WHEN EXISTS (SELECT 1 FROM listings.listing_block lb
                       WHERE lb.listing_id = l.id AND lb.reason = 'renovation'
                         AND lb.ends_on >= CURRENT_DATE)                 THEN 'under_maintenance'
         WHEN count(bs.bed_id) = 0
           OR count(bs.bed_id) FILTER (WHERE bs.physical_state = 'active') = 0
                                                                         THEN 'maintenance'
         -- Nothing free, and at least one bed lived in: the room is full of tenants.
         WHEN count(bs.bed_id) FILTER (WHERE bs.state = 'available') = 0
           AND count(bs.bed_id) FILTER (WHERE bs.state = 'occupied') > 0 THEN 'fully_occupied'
         -- Nothing free and nothing lived in, but places are taken.
         WHEN count(bs.bed_id) FILTER (WHERE bs.state = 'available') = 0
           AND count(bs.bed_id) FILTER (WHERE bs.state = 'reserved') > 0 THEN 'reserved'
         -- Nothing free, only unconfirmed claims: a landlord's allocation form open somewhere.
         WHEN count(bs.bed_id) FILTER (WHERE bs.state = 'available') = 0 THEN 'held'
         -- Some beds free, some taken in any of the three ways the index counts as taken.
         WHEN count(bs.bed_id) FILTER (WHERE bs.state IN ('occupied','reserved','held')) > 0
                                                                         THEN 'partially_occupied'
         ELSE 'available'
       END        AS room_state
  FROM listings.listing l
  LEFT JOIN housing.bed_state bs ON bs.bed_id IN (
    SELECT b.id FROM listings.bed b WHERE b.listing_id = l.id)
 GROUP BY l.id, l.landlord_id, l.property_id, l.building_id, l.floor_id, l.room_number, l.title,
          l.status, l.capacity, l.rent_zar, l.available_from;

-- A room with no beds yet is not "available" in the §6 sense — it is inventory the landlord has not
-- finished describing. That distinction is room_state='maintenance' above, reached through the
-- sellable_beds = 0 branch, and the portal's screens will label it "no beds yet" rather than reuse
-- the word maintenance for it.

RESET search_path;

-- ============ ops (owned by services/ops Node — accommodation operations portal) ============
-- Mirrors db/migrations/2026-11-29-ops-portal.sql (minus the constraint-swap DO block, because a
-- fresh install creates account.users with the widened role list above). Privileges are granted by
-- tools/db-apply.js for every schema it applies, exactly as for the blocks above.
CREATE SCHEMA IF NOT EXISTS ops;
SET search_path TO ops;

-- One person, one property, one role. The owner (landlord) needs no row: he reaches every
-- property he owns by listings.property.landlord_id. A member row grants a manager or housekeeper
-- access to exactly one building, which is why the unique key is (property, email).
CREATE TABLE IF NOT EXISTS member (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  landlord_id  BIGINT NOT NULL REFERENCES account.users(id),
  property_id  BIGINT NOT NULL REFERENCES listings.property(id) ON DELETE CASCADE,
  user_id      BIGINT REFERENCES account.users(id),
  email        TEXT NOT NULL,
  full_name    TEXT NOT NULL DEFAULT '',
  role         TEXT NOT NULL CHECK (role IN ('admin','manager','housekeeper')),
  status       TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited','active','revoked')),
  token        TEXT UNIQUE,
  invited_by   BIGINT REFERENCES account.users(id),
  invited_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  accepted_at  TIMESTAMPTZ,
  UNIQUE (property_id, email)
);
CREATE INDEX IF NOT EXISTS member_user_idx ON member (user_id);
CREATE INDEX IF NOT EXISTS member_landlord_idx ON member (landlord_id);

-- The legal guest register: what a check-in form records about the person, kept once per guest
-- so a repeat visitor is one row and their history is the bookings that point here.
CREATE TABLE IF NOT EXISTS guest (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  landlord_id  BIGINT NOT NULL REFERENCES account.users(id),
  property_id  BIGINT NOT NULL REFERENCES listings.property(id) ON DELETE CASCADE,
  full_name    TEXT NOT NULL,
  id_type      TEXT NOT NULL DEFAULT 'sa_id' CHECK (id_type IN ('sa_id','passport','other')),
  id_number    TEXT NOT NULL DEFAULT '',
  phone        TEXT NOT NULL DEFAULT '',
  email        TEXT NOT NULL DEFAULT '',
  vehicle_reg  TEXT NOT NULL DEFAULT '',
  notes        TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS guest_property_idx ON guest (property_id, lower(full_name));

-- A reservation from enquiry to check-out. `ref` is the number a guest quotes on the phone and
-- the desk writes on the receipt; it is derived from the id so it can never disagree with it.
CREATE TABLE IF NOT EXISTS booking (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ref             TEXT GENERATED ALWAYS AS ('AFB-' || lpad(id::text, 6, '0')) STORED,
  landlord_id     BIGINT NOT NULL REFERENCES account.users(id),
  property_id     BIGINT NOT NULL REFERENCES listings.property(id) ON DELETE CASCADE,
  room_listing_id BIGINT REFERENCES listings.listing(id) ON DELETE SET NULL,
  guest_id        BIGINT NOT NULL REFERENCES guest(id),
  check_in        DATE NOT NULL,
  check_out       DATE NOT NULL,
  guests          INT NOT NULL DEFAULT 1 CHECK (guests > 0),
  nightly_rate    NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (nightly_rate >= 0),
  status          TEXT NOT NULL DEFAULT 'confirmed'
                  CHECK (status IN ('enquiry','confirmed','checked_in','checked_out','cancelled','no_show')),
  source          TEXT NOT NULL DEFAULT 'phone',
  notes           TEXT NOT NULL DEFAULT '',
  created_by      BIGINT REFERENCES account.users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at    TIMESTAMPTZ,
  checked_in_at   TIMESTAMPTZ,
  checked_out_at  TIMESTAMPTZ,
  cancelled_at    TIMESTAMPTZ,
  cancel_reason   TEXT,
  CHECK (check_out > check_in)
);
CREATE INDEX IF NOT EXISTS booking_property_idx ON booking (property_id, check_in);
CREATE INDEX IF NOT EXISTS booking_status_idx ON booking (property_id, status);

-- Extras on a folio. Room nights are computed, never stored; a discount is a negative amount.
CREATE TABLE IF NOT EXISTS folio_line (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  booking_id  BIGINT NOT NULL REFERENCES booking(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('extra','meal','damage','discount')),
  description TEXT NOT NULL,
  amount      NUMERIC(12,2) NOT NULL,
  added_by    BIGINT REFERENCES account.users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS folio_booking_idx ON folio_line (booking_id);

-- Every rand received, with the day it was taken, so the cash-up sheet and the receipt both
-- read the same rows. A refund is its own kind rather than a negative payment.
CREATE TABLE IF NOT EXISTS payment (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  booking_id  BIGINT NOT NULL REFERENCES booking(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL DEFAULT 'deposit' CHECK (kind IN ('deposit','balance','refund')),
  amount      NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  method      TEXT NOT NULL DEFAULT 'cash' CHECK (method IN ('cash','card','eft','other')),
  reference   TEXT NOT NULL DEFAULT '',
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  received_by BIGINT REFERENCES account.users(id),
  notes       TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS payment_booking_idx ON payment (booking_id);
CREATE INDEX IF NOT EXISTS payment_received_idx ON payment (received_at);

-- One row per room per day. Absence means "nobody has touched it today", which the board shows
-- as `to_clean`; a row exists once a housekeeper or the manager says anything about that room.
CREATE TABLE IF NOT EXISTS housekeeping (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  property_id BIGINT NOT NULL REFERENCES listings.property(id) ON DELETE CASCADE,
  listing_id  BIGINT NOT NULL REFERENCES listings.listing(id) ON DELETE CASCADE,
  on_date     DATE NOT NULL DEFAULT CURRENT_DATE,
  state       TEXT NOT NULL DEFAULT 'to_clean'
              CHECK (state IN ('to_clean','cleaning','inspected','ready')),
  notes       TEXT NOT NULL DEFAULT '',
  updated_by  BIGINT REFERENCES account.users(id),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (listing_id, on_date)
);
CREATE INDEX IF NOT EXISTS housekeeping_date_idx ON housekeeping (property_id, on_date);

-- Linen, toiletries, cleaning supplies: a running count with a reorder floor.
CREATE TABLE IF NOT EXISTS supply (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  property_id BIGINT NOT NULL REFERENCES listings.property(id) ON DELETE CASCADE,
  item        TEXT NOT NULL,
  qty         INT NOT NULL DEFAULT 0,
  min_qty     INT NOT NULL DEFAULT 0,
  updated_by  BIGINT REFERENCES account.users(id),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (property_id, item)
);

CREATE TABLE IF NOT EXISTS lost_property (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  property_id     BIGINT NOT NULL REFERENCES listings.property(id) ON DELETE CASCADE,
  room_listing_id BIGINT REFERENCES listings.listing(id) ON DELETE SET NULL,
  found_on        DATE NOT NULL DEFAULT CURRENT_DATE,
  description     TEXT NOT NULL,
  held_by         TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'stored' CHECK (status IN ('stored','returned','disposed')),
  notes           TEXT NOT NULL DEFAULT '',
  created_by      BIGINT REFERENCES account.users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The maintenance log: anything the desk or a housekeeper reports, with what it cost to fix.
CREATE TABLE IF NOT EXISTS fault (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  property_id     BIGINT NOT NULL REFERENCES listings.property(id) ON DELETE CASCADE,
  room_listing_id BIGINT REFERENCES listings.listing(id) ON DELETE SET NULL,
  title           TEXT NOT NULL,
  detail          TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','fixed')),
  cost            NUMERIC(12,2) NOT NULL DEFAULT 0,
  reported_by     BIGINT REFERENCES account.users(id),
  opened_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at       TIMESTAMPTZ,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fault_property_idx ON fault (property_id, status);

-- Compliance and staff paperwork: the certificate is a stored file plus the facts that make it
-- findable — what it is, who issued it, and the date it stops protecting anyone.
CREATE TABLE IF NOT EXISTS document (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  landlord_id   BIGINT NOT NULL REFERENCES account.users(id),
  property_id   BIGINT REFERENCES listings.property(id) ON DELETE CASCADE,
  category      TEXT NOT NULL
                CHECK (category IN ('licence','certificate','insurance','staff','supplier','policy','tax','other')),
  title         TEXT NOT NULL,
  issuer        TEXT NOT NULL DEFAULT '',
  reference     TEXT NOT NULL DEFAULT '',
  issued_on     DATE,
  expires_on    DATE,
  storage_key   TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime          TEXT NOT NULL,
  size_bytes    BIGINT NOT NULL DEFAULT 0,
  notes         TEXT NOT NULL DEFAULT '',
  uploaded_by   BIGINT REFERENCES account.users(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS document_property_idx ON document (property_id, category);
CREATE INDEX IF NOT EXISTS document_expiry_idx ON document (expires_on);

-- Who operates a property, when it is not the owner himself. An agency is an org whose
-- owner holds the account role `agency`; its staff reach a building through agency_member,
-- never through ops.member. A mandate is the landlord's consent: one ACTIVE mandate per
-- property (partial unique index), with declined/revoked rows kept as history.
CREATE TABLE IF NOT EXISTS agency (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  owner_user_id  BIGINT REFERENCES account.users(id),
  name           TEXT NOT NULL,
  reg_no         TEXT NOT NULL DEFAULT '',
  invited_email  TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  fee_pct        NUMERIC(5,2) NOT NULL DEFAULT 15.00 CHECK (fee_pct >= 0 AND fee_pct <= 50),
  token          TEXT UNIQUE,
  created_by     BIGINT REFERENCES account.users(id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  owner_joined_at TIMESTAMPTZ,
  suspended_at   TIMESTAMPTZ,
  is_platform    BOOLEAN NOT NULL DEFAULT false    -- the built-in AccoFinder Hosting row
);
CREATE INDEX IF NOT EXISTS agency_owner_idx ON agency (owner_user_id);
CREATE UNIQUE INDEX IF NOT EXISTS agency_one_platform ON agency (is_platform) WHERE is_platform;

CREATE TABLE IF NOT EXISTS agency_member (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  agency_id   BIGINT NOT NULL REFERENCES agency(id) ON DELETE CASCADE,
  user_id     BIGINT REFERENCES account.users(id),
  email       TEXT NOT NULL,
  full_name   TEXT NOT NULL DEFAULT '',
  role        TEXT NOT NULL DEFAULT 'agent' CHECK (role IN ('manager','agent','housekeeper')),
  status      TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited','active','revoked')),
  token       TEXT UNIQUE,
  invited_by  BIGINT REFERENCES account.users(id),
  invited_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  accepted_at TIMESTAMPTZ,
  UNIQUE (agency_id, email)
);
CREATE INDEX IF NOT EXISTS agency_member_user_idx ON agency_member (user_id);

CREATE TABLE IF NOT EXISTS mandate (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  property_id BIGINT NOT NULL REFERENCES listings.property(id) ON DELETE CASCADE,
  agency_id   BIGINT NOT NULL REFERENCES agency(id) ON DELETE CASCADE,
  scope       TEXT NOT NULL DEFAULT 'manage' CHECK (scope IN ('manage','market','recruit')),
  fee_pct     NUMERIC(5,2) NOT NULL DEFAULT 15.00 CHECK (fee_pct >= 0 AND fee_pct <= 50),
  status      TEXT NOT NULL DEFAULT 'proposed'
              CHECK (status IN ('proposed','active','declined','revoked')),
  note        TEXT NOT NULL DEFAULT '',
  proposed_by BIGINT REFERENCES account.users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_by  BIGINT REFERENCES account.users(id),
  decided_at  TIMESTAMPTZ,
  revoked_by  BIGINT REFERENCES account.users(id),
  revoked_at  TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS mandate_one_active ON mandate (property_id) WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS mandate_one_proposal ON mandate (property_id, agency_id) WHERE status = 'proposed';
CREATE INDEX IF NOT EXISTS mandate_agency_idx ON mandate (agency_id, status);

-- The built-in hosting agency: one of the three ways a property can be run (see
-- db/migrations/2026-12-02-platform-agency.sql). A proposal to it is stored active at once.
INSERT INTO agency (name, reg_no, invited_email, status, fee_pct, is_platform)
SELECT 'AccoFinder Hosting', 'AccoFinder', '', 'active', 15.00, true
WHERE NOT EXISTS (SELECT 1 FROM agency WHERE is_platform);

-- One cash-up sheet per property per day: what came in, what went to the bank, what was spent.
CREATE TABLE IF NOT EXISTS cashup (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  property_id BIGINT NOT NULL REFERENCES listings.property(id) ON DELETE CASCADE,
  on_date     DATE NOT NULL DEFAULT CURRENT_DATE,
  takings     NUMERIC(12,2) NOT NULL DEFAULT 0,
  cash_banked NUMERIC(12,2) NOT NULL DEFAULT 0,
  expenses    NUMERIC(12,2) NOT NULL DEFAULT 0,
  notes       TEXT NOT NULL DEFAULT '',
  by_user     BIGINT REFERENCES account.users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (property_id, on_date)
);

-- The operator's share of one property's desk receipts for one month, frozen when the
-- landlord raises the invoice (db/migrations/2026-12-03-commission-statements.sql).
-- Desk money comes from ops.payment; online rent is shown but not commissioned, because
-- payments already applied its platform fee at settlement.
CREATE TABLE IF NOT EXISTS commission_statement (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  mandate_id        BIGINT NOT NULL REFERENCES mandate(id) ON DELETE CASCADE,
  property_id       BIGINT NOT NULL REFERENCES listings.property(id) ON DELETE CASCADE,
  agency_id         BIGINT NOT NULL REFERENCES agency(id) ON DELETE CASCADE,
  period_start      DATE NOT NULL,
  period_end        DATE NOT NULL,
  receipts_zar      NUMERIC(12,2) NOT NULL DEFAULT 0,
  refunds_zar       NUMERIC(12,2) NOT NULL DEFAULT 0,
  gross_zar         NUMERIC(12,2) NOT NULL DEFAULT 0,
  fee_pct           NUMERIC(5,2) NOT NULL,
  commission_zar    NUMERIC(12,2) NOT NULL DEFAULT 0,
  platform_pct      NUMERIC(5,2),                    -- null for the platform's own hosting fee
  platform_cut_zar  NUMERIC(12,2) NOT NULL DEFAULT 0,
  agency_net_zar    NUMERIC(12,2) NOT NULL DEFAULT 0,
  landlord_net_zar  NUMERIC(12,2) NOT NULL DEFAULT 0,
  online_zar        NUMERIC(12,2) NOT NULL DEFAULT 0,
  charge_id         BIGINT,                          -- payments.charge (plain id, no FK)
  charge_kind       TEXT,                            -- hosting_fee | invoice
  raised_by         BIGINT REFERENCES account.users(id),
  raised_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (mandate_id, period_start)
);
CREATE INDEX IF NOT EXISTS commission_statement_property_idx
  ON commission_statement (property_id, period_start DESC);
CREATE INDEX IF NOT EXISTS commission_statement_agency_idx
  ON commission_statement (agency_id, period_start DESC);
CREATE UNIQUE INDEX IF NOT EXISTS commission_statement_charge
  ON commission_statement (charge_id) WHERE charge_id IS NOT NULL;

-- The agency's book of prospective landlords — everything before a mandate exists
-- (db/migrations/2026-12-03-recruitment-leads.sql). `signed` is only reached through a
-- property whose mandate to that agency is ACTIVE; earned commission is read from
-- commission_statement for the linked mandate, never copied here.
CREATE TABLE IF NOT EXISTS lead (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  agency_id       BIGINT NOT NULL REFERENCES agency(id) ON DELETE CASCADE,
  created_by      BIGINT REFERENCES account.users(id),
  contact_name    TEXT NOT NULL,
  email           TEXT NOT NULL DEFAULT '',
  phone           TEXT NOT NULL DEFAULT '',
  property_name   TEXT NOT NULL DEFAULT '',
  address         TEXT NOT NULL DEFAULT '',
  suburb          TEXT NOT NULL DEFAULT '',
  city            TEXT NOT NULL DEFAULT '',
  stage           TEXT NOT NULL DEFAULT 'new'
                  CHECK (stage IN ('new','contacted','viewing','signed','lost')),
  source          TEXT NOT NULL DEFAULT 'field'
                  CHECK (source IN ('referral','walk_in','call','online','field')),
  note            TEXT NOT NULL DEFAULT '',
  lost_reason     TEXT NOT NULL DEFAULT '',
  property_id     BIGINT REFERENCES listings.property(id) ON DELETE SET NULL,
  mandate_id      BIGINT REFERENCES mandate(id) ON DELETE SET NULL,
  last_contact_at TIMESTAMPTZ,
  signed_at       TIMESTAMPTZ,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lead_agency_idx ON lead (agency_id, stage);
CREATE INDEX IF NOT EXISTS lead_property_idx ON lead (property_id) WHERE property_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS lead_mandate_idx ON lead (mandate_id) WHERE mandate_id IS NOT NULL;

-- The peer-sync outbox for a desk decision (roles brief §6; mirrors db/migrations/2026-12-16-desk-sync.sql).
-- One row per application, holding the state the last decision asked the peer desk to publish. It is here because
-- an approval has two effects in two services and this platform has no distributed transaction: `approve` grants
-- the desk on account's side and opens the directory on provider's side, and a provider desk that is restarting
-- when the reviewer clicks must not lose it. `pending_decision` means the decision itself is not yet confirmed by
-- account, which is what lets the intent be written before the call without ever publishing an unapproved desk.
CREATE TABLE IF NOT EXISTS desk_sync (
  application_id  BIGINT PRIMARY KEY,
  user_id         BIGINT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('host','provider')),
  desk            TEXT NOT NULL CHECK (desk IN ('provider','portal')),
  target_state    TEXT NOT NULL CHECK (target_state IN ('pending','verified','unverified','suspended')),
  status          TEXT NOT NULL DEFAULT 'pending_decision'
                  CHECK (status IN ('pending_decision','owed','synced','failed','void')),
  attempts        INT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error      TEXT NOT NULL DEFAULT '',
  requested_by    BIGINT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  synced_at       TIMESTAMPTZ
);
-- The drain's only scan, partial for the same reason the notifications queue is: settled rows are the majority
-- of the table within a week, and `updated_at` is the backoff column.
CREATE INDEX IF NOT EXISTS desk_sync_due_idx ON desk_sync (updated_at)
  WHERE status IN ('pending_decision','owed');

-- AccoFinder's own employees (db/migrations/2026-12-20-base-account.sql §3; docs/ops-console-brief.md §3).
-- NOT the same population as member (one landlord's property team, admin|manager|housekeeper) or
-- agency_member (an agency's staff). Reusing either would put a landlord's housekeeper inside the
-- platform's own permission set, which is the mistake that section exists to prevent.
--
-- There is no 'owner' role_bundle: owner authority is account.users.is_system and nothing else, so no
-- grant write here can promote an employee into the permanent account. `permissions` is the authority a
-- desk checks and role_bundle only records what a person was hired to do before an operator edited the
-- list — the words are validated in StaffAccountService, matching account.user_mfa.required_for_roles,
-- which is also an unchecked TEXT[]. `reports_to` and the denormalised name/mailbox copy what member
-- already does: the directory is read far more often than identity changes, and account is reached over
-- HTTP rather than joined.
CREATE TABLE IF NOT EXISTS staff_account (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id      BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  full_name    TEXT   NOT NULL,
  work_email   TEXT   NOT NULL,
  title        TEXT   NOT NULL DEFAULT '',
  department   TEXT   NOT NULL DEFAULT '',
  reports_to   BIGINT REFERENCES staff_account(id) ON DELETE SET NULL,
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
-- 'ended' rather than the whole table. Keyed on the folded address for the reason users_email_normalized
-- carries: a case-sensitive unique lets `A@x` and `a@x` both insert.
CREATE UNIQUE INDEX IF NOT EXISTS staff_account_work_email_live
  ON staff_account (lower(work_email)) WHERE status <> 'ended';
CREATE INDEX IF NOT EXISTS staff_account_directory_idx
  ON staff_account (status, role_bundle);

-- The approvals inbox (docs/ops-console-brief.md §4; mirrors db/migrations/2026-12-20-approvals-inbox.sql).
-- A DERIVED INDEX of state other services own, never a record of merit: every open row is rebuildable from
-- its source, `age_anchor` is copied from the source column so an age survives a rebuild, and `subject_id`
-- carries no foreign key because the sources live in account, listings, maintenance and support — ops reads
-- all five, it must not be able to lock a landlord's row by queueing it. `UNIQUE (kind, subject_id)` is what
-- lets the reconciler UPSERT instead of diff, so a pass that runs twice equals a pass that runs once. `done`
-- and `void` are kept rather than deleted because the brief's verb for a batch nobody approved is void *with
-- a reason*, and a queue that erases its history cannot answer who was on it yesterday. `priority` reuses
-- support.ticket's vocabulary and `state` reuses desk_sync's `void` so one pill set serves three desks.
-- Six kinds, the ones §2.4 could read and link: money items have no desk page yet and tenant reviews have
-- no moderation state, so both are deliberately absent from the CHECK.
CREATE TABLE IF NOT EXISTS pending_item (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  kind           TEXT   NOT NULL CHECK (kind IN ('role_application','listing_review','provider_verify',
                                                 'mandate_signature','support_ticket','desk_sync_stuck')),
  subject_id     BIGINT NOT NULL,
  subject_label  TEXT   NOT NULL DEFAULT '',
  actor_user_id  BIGINT,
  desk_path      TEXT   NOT NULL,
  age_anchor     TIMESTAMPTZ NOT NULL,
  priority       TEXT   NOT NULL DEFAULT 'normal'
                 CHECK (priority IN ('low','normal','high','urgent')),
  state          TEXT   NOT NULL DEFAULT 'open'
                 CHECK (state IN ('open','claimed','done','void')),
  -- Advisory, not a lock: the owning page still decides whoever arrives there first, which is why there is
  -- no claim TTL. No foreign key to staff_account — the migration's §1 records the committed Stage 1 rollback
  -- case that refused it, and that a staff row is ended rather than deleted, so the constraint could never
  -- fire. `claimed_name` is copied at claim time as staff_account copies its names, so an old claim still
  -- reads correctly after the register changes.
  claimed_by     BIGINT,
  claimed_name   TEXT   NOT NULL DEFAULT '',
  claimed_at     TIMESTAMPTZ,
  resolved_at    TIMESTAMPTZ,
  void_reason    TEXT   NOT NULL DEFAULT '',
  first_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- The reconciler's heartbeat: a row whose last_seen_at is older than the sweep interval reads as stale on
  -- the page rather than as "nothing owed", which is the failure that matters while a source is down.
  last_seen_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (kind, subject_id)
);
-- The desk's only scan and its per-kind counts in one index; partial because settled rows are the majority
-- of a queue within a week, as desk_sync_due_idx above.
CREATE INDEX IF NOT EXISTS pending_item_open_idx ON pending_item (kind, age_anchor)
  WHERE state IN ('open','claimed');

-- AccoFinder's own staff, invited but not yet attached (docs/ops-stage-3-staff-register.md §4; mirrors
-- db/migrations/2026-12-20-staff-register.sql). Why this exists next to staff_account above rather than
-- inside it: `user_id` there is NOT NULL REFERENCES account.users(id) (:2779), and identity will not mint a
-- platform seat — User::INVITED_ROLES is manager|housekeeper|agency (services/account/src/Models/User.php:21).
-- So the register attaches accounts and this table is the thing that waits for one: a token, a mailbox and
-- the seat as offered. `permissions` is copied into staff_account.permissions on accept and never the other
-- way round, so editing a live seat cannot rewrite an outstanding invitation.
--
-- `expires_at` is NOT NULL with no precedent anywhere in this schema — no invite here has ever expired —
-- because a stale landlord-manager invite opens a building and a stale staff invite opens the back office.
-- `expired` is a state and not a deletion, and no sweep writes it: the service reads
-- `state = 'pending' AND expires_at < now()` as expired and records the transition when somebody acts.
-- No foreign key on `accepted_user_id`, no CHECK on the permission words, and `invited_name` denormalised
-- beside `invited_by`, all three for the reasons the two blocks above give for `subject_id`, the vocabulary
-- and `claimed_name`.
CREATE TABLE IF NOT EXISTS staff_invite (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  work_email    TEXT   NOT NULL,
  full_name     TEXT   NOT NULL,
  title         TEXT   NOT NULL DEFAULT '',
  department    TEXT   NOT NULL DEFAULT '',
  role_bundle   TEXT   NOT NULL DEFAULT 'support'
                CHECK (role_bundle IN ('moderator','support','accounts')),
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
-- Two live invitations may not share a mailbox; a cancelled one must not block a re-invite, hence the
-- predicate. Folded for the reason staff_account_work_email_live and users_email_normalized are folded.
CREATE UNIQUE INDEX IF NOT EXISTS staff_invite_live_email
  ON staff_invite (lower(work_email)) WHERE state = 'pending';
-- The expiry list the register page shows. Partial for the standing reason in this schema
-- (desk_sync_due_idx, pending_item_open_idx): settled rows become the bulk of the table within a quarter.
CREATE INDEX IF NOT EXISTS staff_invite_expiry
  ON staff_invite (expires_at) WHERE state = 'pending';

RESET search_path;

-- ============ support (platform customer support — master prompt §15) ============
-- Mirrors db/migrations/2026-12-03-platform-support.sql. A customer of AccoFinder asking
-- AccoFinder for help (account, listing verification, billing, visibility, technical, complaint),
-- kept apart from maintenance.service_request, which is a tenant reporting a fault to a landlord.
-- Privileges are granted by tools/db-apply.js for every schema it applies, exactly as above.
CREATE SCHEMA IF NOT EXISTS support;
SET search_path TO support;

CREATE TABLE IF NOT EXISTS ticket (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ref            TEXT NOT NULL
                   GENERATED ALWAYS AS ('AF-S-' || lpad(id::text, 6, '0')) STORED,
  created_by     BIGINT NOT NULL REFERENCES account.users(id),
  requester_role TEXT NOT NULL DEFAULT 'landlord',
  property_id    BIGINT REFERENCES listings.property(id) ON DELETE SET NULL,
  category       TEXT NOT NULL DEFAULT 'other'
                 CHECK (category IN ('account','listing_verification','billing',
                                     'marketing','technical','complaint','other')),
  subject        TEXT NOT NULL,
  body           TEXT NOT NULL DEFAULT '',
  priority       TEXT NOT NULL DEFAULT 'normal'
                 CHECK (priority IN ('low','normal','high','urgent')),
  status         TEXT NOT NULL DEFAULT 'open'
                 CHECK (status IN ('open','in_progress','waiting','resolved','closed')),
  assigned_to    BIGINT REFERENCES account.users(id),
  channel        TEXT NOT NULL DEFAULT 'portal'
                 CHECK (channel IN ('portal','email','phone','chat','call')),
  due_at         TIMESTAMPTZ,
  last_reply_at  TIMESTAMPTZ,
  last_reply_by  TEXT CHECK (last_reply_by IS NULL OR last_reply_by IN ('requester','staff')),
  resolved_at    TIMESTAMPTZ,
  closed_at      TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ticket_ref_key ON ticket (ref);
CREATE INDEX IF NOT EXISTS ticket_creator_idx ON ticket (created_by, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS ticket_queue_idx ON ticket (status, priority, updated_at DESC);
CREATE INDEX IF NOT EXISTS ticket_assignee_idx ON ticket (assigned_to, status)
  WHERE assigned_to IS NOT NULL;
CREATE INDEX IF NOT EXISTS ticket_property_idx ON ticket (property_id)
  WHERE property_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ticket_due_idx ON ticket (due_at)
  WHERE status IN ('open','in_progress','waiting');

CREATE TABLE IF NOT EXISTS interaction (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ticket_id   BIGINT NOT NULL REFERENCES ticket(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL DEFAULT 'message'
              CHECK (kind IN ('message','call','note','status','assignment','follow_up')),
  direction   TEXT NOT NULL DEFAULT 'inbound'
              CHECK (direction IN ('inbound','outbound','internal')),
  author_id   BIGINT REFERENCES account.users(id),
  author_role TEXT NOT NULL DEFAULT 'requester'
              CHECK (author_role IN ('requester','staff','system')),
  body        TEXT NOT NULL DEFAULT '',
  metadata    JSONB NOT NULL DEFAULT '{}'::jsonb,
  visibility  TEXT NOT NULL DEFAULT 'public'
              CHECK (visibility IN ('public','internal')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS interaction_ticket_idx ON interaction (ticket_id, created_at, id);
CREATE INDEX IF NOT EXISTS interaction_public_idx ON interaction (ticket_id, visibility, created_at);

CREATE TABLE IF NOT EXISTS follow_up (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ticket_id   BIGINT NOT NULL REFERENCES ticket(id) ON DELETE CASCADE,
  due_on      DATE NOT NULL,
  assigned_to BIGINT REFERENCES account.users(id),
  note        TEXT NOT NULL DEFAULT '',
  done_at     TIMESTAMPTZ,
  created_by  BIGINT REFERENCES account.users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS follow_up_ticket_idx ON follow_up (ticket_id, done_at);
CREATE INDEX IF NOT EXISTS follow_up_due_idx ON follow_up (due_on) WHERE done_at IS NULL;

RESET search_path;

-- ============ signing (embedded lease signing — the host/agency desk) ============
-- Mirrors db/migrations/2026-12-20-lease-signing.sql. Four tables, one per question the desk
-- answers: what is the document, who signs it, where does each mark go, and what happened when
-- they did. Owned by services/ops, whose scope already resolves a host, an agency principal and an
-- agency staff member to the same landlordId; the reasoning for each column is in that file.
-- Privileges are granted by tools/db-apply.js for every schema it applies.
CREATE SCHEMA IF NOT EXISTS signing;
SET search_path TO signing;

-- ---------------------------------------------------------------------------
-- The document, its parties and their positions
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS agreement (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ref            TEXT NOT NULL
                   GENERATED ALWAYS AS ('AF-L-' || lpad(id::text, 6, '0')) STORED,
  -- Whose desk this sits on. For a host it is the host; for an agency's member it is the agency
  -- principal, resolved by the scope (`scope.landlordId`) rather than by whoever clicked, so a
  -- housekeeper's upload is still the owner's document.
  owner_user_id  BIGINT NOT NULL REFERENCES account.users(id),
  created_by     BIGINT REFERENCES account.users(id),
  property_id    BIGINT REFERENCES listings.property(id) ON DELETE SET NULL,
  listing_id     BIGINT,
  application_id BIGINT,
  title          TEXT NOT NULL,
  kind           TEXT NOT NULL DEFAULT 'lease'
                   CHECK (kind IN ('lease','additional_terms','condition_report','mandate','guarantee','other')),
  origin         TEXT NOT NULL DEFAULT 'upload' CHECK (origin IN ('upload','template')),
  template_code  TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT 'draft'
                   CHECK (status IN ('draft','in_review','sent','completed','void','expired')),
  -- The unsigned paper. `source_sha256` is what the first party was shown: if the bytes the host
  -- uploaded are not the bytes the parties signed, the audit trail would be describing a document
  -- nobody saw.
  source_key     TEXT NOT NULL DEFAULT '',
  source_sha256  TEXT NOT NULL DEFAULT '',
  source_name    TEXT NOT NULL DEFAULT '',
  page_count     INT NOT NULL DEFAULT 0 CHECK (page_count >= 0),
  -- [{page,width,height}] in PDF points, read once at intake. Fractions are stored per field; this
  -- is what turns them back into points, and it is kept rather than re-read from the file so a
  -- placement survives a corrupt or replaced byte store.
  pages          JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- The signed paper. Empty until every required field is stamped.
  final_key      TEXT NOT NULL DEFAULT '',
  final_sha256   TEXT NOT NULL DEFAULT '',
  -- The certificate page appended to `final_key`, as data first: a page the parties can read, and
  -- the same facts the desk can query without opening a PDF.
  certificate    JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- The commercial facts, copied from the application where one is attached and editable by the
  -- host where it is not. They are what the generated template fills and what a dispute reads
  -- first, so they belong to the agreement rather than to a field.
  rent_zar       NUMERIC(12,2) CHECK (rent_zar IS NULL OR rent_zar >= 0),
  deposit_zar    NUMERIC(12,2) CHECK (deposit_zar IS NULL OR deposit_zar >= 0),
  starts_on      DATE,
  ends_on        DATE,
  lease_id       BIGINT,
  signed_count   SMALLINT NOT NULL DEFAULT 0,
  signer_count   SMALLINT NOT NULL DEFAULT 0,
  -- Ask the parties in `signer.position` order, or let any of them sign today. True is the default
  -- because the safe rule should be the one you get by forgetting to set anything: an out-of-order
  -- lease has a tenant bound to a document the landlord could still replace. An agency working a
  -- mandate for three co-tenants sets it false, since one absent person would otherwise stall it.
  in_order       BOOLEAN NOT NULL DEFAULT true,
  -- The sentence the host wants under the parties' names — "Rent is payable by the 1st", a pet
  -- allowance, whatever this deal adds. `send()` turns it into one ordinary text field at the foot of
  -- the last page, which the host can move before sending: so it is part of the paper the parties were
  -- shown and stamped, not a note beside it. 160 characters, because it is one line of one field.
  offer_note     TEXT NOT NULL DEFAULT '',
  -- sha256 of the read-only credential for the executed document, minted when the last mark is drawn.
  -- It exists because the signing links are hashes and cannot be read back out: without this, the
  -- "your lease is ready" notice has nowhere to point. It opens the signed PDF and its certificate and
  -- nothing else — not the ceremony, not the unsigned paper. Empty until completion.
  copy_token_hash TEXT NOT NULL DEFAULT '',
  expires_at     TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at        TIMESTAMPTZ,
  completed_at   TIMESTAMPTZ,
  void_at        TIMESTAMPTZ,
  void_note      TEXT NOT NULL DEFAULT '',
  CHECK (ends_on IS NULL OR starts_on IS NULL OR ends_on > starts_on)
);

CREATE INDEX IF NOT EXISTS agreement_owner_idx ON agreement (owner_user_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS agreement_property_idx ON agreement (property_id, status);
CREATE INDEX IF NOT EXISTS agreement_application_idx ON agreement (application_id) WHERE application_id IS NOT NULL;
-- The sweep that expires an unanswered request needs to find open ones by their deadline without
-- walking every agreement a host has ever drafted.
CREATE INDEX IF NOT EXISTS agreement_expiry_idx ON agreement (expires_at, id)
  WHERE status IN ('draft','in_review','sent');
-- The copy page looks a document up by its credential alone, so the digest needs an index.
CREATE UNIQUE INDEX IF NOT EXISTS agreement_copy_idx ON agreement (copy_token_hash)
  WHERE copy_token_hash <> '';

-- ---------------------------------------------------------------------------
-- A party, their credential, and what their signature was
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS signer (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  agreement_id  BIGINT NOT NULL REFERENCES agreement(id) ON DELETE CASCADE,
  -- 1..n. `position` is the order the parties are asked, and the reason it exists: a tenant who
  -- signs first is signing a document the host has not yet bound, and both of them want to know
  -- whose name went on first. A single-signer agreement is position 1 like any other.
  position      SMALLINT NOT NULL DEFAULT 1 CHECK (position >= 1),
  role          TEXT NOT NULL DEFAULT 'tenant'
                  CHECK (role IN ('tenant','co_tenant','host','agency','witness','guarantor','landlord_agent','other')),
  full_name     TEXT NOT NULL,
  email         TEXT NOT NULL DEFAULT '',
  phone         TEXT NOT NULL DEFAULT '',
  -- The member, when the signer holds an account. Identity is read over HTTP (account §1) and never
  -- joined, so this is a plain id and a signer without one is signed for by link and code alone.
  user_id       BIGINT,
  -- How the request can reach this person at all: `member` means notify can deliver email and an
  -- in-app card, `link_only` means the host has to carry it themselves (WhatsApp, their own inbox),
  -- because notify can only write a notification against a real account (schema.sql:2203). `unknown`
  -- is "we have not looked yet". Recorded, not derived, so the certificate can say what was verified
  -- and when.
  delivery      TEXT NOT NULL DEFAULT 'unknown'
                  CHECK (delivery IN ('unknown','member','link_only')),
  -- A guest's second factor, standing in for the code notify cannot send them: the identity number the
  -- host recorded when adding them. Stored as a digest for matching plus four characters for display,
  -- never the number itself — it carries a date of birth, POPIA treats it as personal information, and
  -- a signing log has no use for it. The number belongs on the lease, where the parties put it.
  id_number_hash TEXT NOT NULL DEFAULT '',
  id_number_hint TEXT NOT NULL DEFAULT '',
  -- sha256 of the 48-hex link credential. Looked up by digest; never printed anywhere after the
  -- link is shown to the host.
  token_hash    TEXT NOT NULL,
  -- sha256 of the current email/SMS code plus the token, so a code is only worth anything inside
  -- one ceremony. NULL until a code is issued. A member who is not at their own desk still signs
  -- through the link, and a link is one thing a browser can carry off; this is the second thing.
  code_hash     TEXT,
  code_sent_at  TIMESTAMPTZ,
  code_expires_at TIMESTAMPTZ,
  code_attempts SMALLINT NOT NULL DEFAULT 0,
  -- When this party last proved who they are. A timestamp rather than another bearer token, because
  -- the secret is already the link and this only says the second half of the pair was answered
  -- recently: `sign()` requires it inside fifteen minutes and clears it the moment a signature lands,
  -- so the browser cannot claim it signed anything on its own word.
  unlocked_at   TIMESTAMPTZ,
  status        TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','delivered','viewed','signed','declined','revoked')),
  -- How the name was made a mark: a drawn path or a typed name set in the script face. Both are
  -- the signer's own declaration; the difference is only what the page shows.
  signature_kind TEXT CHECK (signature_kind IS NULL OR signature_kind IN ('drawn','typed')),
  signature_key  TEXT,
  -- The sentence they ticked, in the words it had at the time. Consent wording changes; a signature
  -- must be readable against the consent that stood under it.
  consent_text   TEXT NOT NULL DEFAULT '',
  ip_class       TEXT NOT NULL DEFAULT '',
  ip_fingerprint TEXT NOT NULL DEFAULT '',
  user_agent     TEXT NOT NULL DEFAULT '',
  viewed_at      TIMESTAMPTZ,
  signed_at      TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (agreement_id, position)
);

CREATE INDEX IF NOT EXISTS signer_agreement_idx ON signer (agreement_id, position);
CREATE UNIQUE INDEX IF NOT EXISTS signer_token_idx ON signer (token_hash);
CREATE INDEX IF NOT EXISTS signer_user_idx ON signer (user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS signer_email_idx ON signer (lower(email)) WHERE email <> '';
-- The desk prints "send this one yourself" next to every guest, so it asks for them as a group.
CREATE INDEX IF NOT EXISTS signer_delivery_idx ON signer (agreement_id, delivery);

-- ---------------------------------------------------------------------------
-- Where each mark goes
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS field (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  agreement_id BIGINT NOT NULL REFERENCES agreement(id) ON DELETE CASCADE,
  signer_id    BIGINT NOT NULL REFERENCES signer(id) ON DELETE CASCADE,
  page         SMALLINT NOT NULL CHECK (page >= 1),
  kind         TEXT NOT NULL CHECK (kind IN ('signature','initials','date','text','checkbox')),
  label        TEXT NOT NULL DEFAULT '',
  -- Left/bottom/top/height as fractions of the page (0..1). `y` is measured from the TOP of the
  -- page, because that is what a person clicking a picture of a page means; the PDF's bottom-left
  -- origin is PdfDesk's problem, not the desk's or the browser's.
  x            NUMERIC(9,6) NOT NULL CHECK (x >= 0 AND x <= 1),
  y            NUMERIC(9,6) NOT NULL CHECK (y >= 0 AND y <= 1),
  w            NUMERIC(9,6) NOT NULL CHECK (w > 0 AND w <= 1),
  h            NUMERIC(9,6) NOT NULL CHECK (h > 0 AND h <= 1),
  required     BOOLEAN NOT NULL DEFAULT true,
  -- The value a text/date/checkbox field carries when it is not the signer's own answer: a name,
  -- an address, a rent copied from the application. Stamped at send, so a party reads a filled
  -- document rather than a form.
  preset       TEXT NOT NULL DEFAULT '',
  value        TEXT NOT NULL DEFAULT '',
  font_size    SMALLINT NOT NULL DEFAULT 12 CHECK (font_size BETWEEN 6 AND 36),
  stamped_at   TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS field_agreement_idx ON field (agreement_id, page);
CREATE INDEX IF NOT EXISTS field_signer_idx ON field (signer_id);

-- ---------------------------------------------------------------------------
-- The evidence trail
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS event (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  agreement_id   BIGINT NOT NULL REFERENCES agreement(id) ON DELETE CASCADE,
  signer_id      BIGINT,
  actor_user_id  BIGINT,
  kind           TEXT NOT NULL,
  detail         JSONB NOT NULL DEFAULT '{}'::jsonb,
  ip_class       TEXT NOT NULL DEFAULT '',
  ip_fingerprint TEXT NOT NULL DEFAULT '',
  user_agent     TEXT NOT NULL DEFAULT '',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS event_agreement_idx ON event (agreement_id, id);
CREATE INDEX IF NOT EXISTS event_signer_idx ON event (signer_id, id) WHERE signer_id IS NOT NULL;

RESET search_path;
