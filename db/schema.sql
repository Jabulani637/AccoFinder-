-- AccoFinder platform schema (PostgreSQL 14+)

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============ account (owned by services/account PHP — identity source of record) ============
CREATE SCHEMA IF NOT EXISTS account;

CREATE TABLE IF NOT EXISTS account.users (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  phone         TEXT UNIQUE,
  password_hash TEXT NOT NULL,             -- PHP password_hash() bcrypt; verify via crypt()
  full_name     TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('seeker','landlord','provider','staff','admin')),
  is_verified   BOOLEAN NOT NULL DEFAULT false,
  is_suspended  BOOLEAN NOT NULL DEFAULT false,
  avatar_seed   TEXT NOT NULL DEFAULT substr(md5(random()::text), 1, 16),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_login_at TIMESTAMPTZ
);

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
CREATE TABLE IF NOT EXISTS account.sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  user_agent TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON account.sessions (user_id);

CREATE TABLE IF NOT EXISTS account.otp_codes (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  channel    TEXT NOT NULL CHECK (channel IN ('email','sms')),
  code       TEXT NOT NULL,
  purpose    TEXT NOT NULL CHECK (purpose IN ('verify_phone','verify_email','login_2fa','reset_password')),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- SMTP password-reset link (Phase 3 brief §5): time-limited, single use. The token
-- itself is never stored, only its sha256 hash, same rule as session tokens.
CREATE TABLE IF NOT EXISTS account.password_resets (
  token_hash TEXT PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at    TIMESTAMPTZ,
  created_ip TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS password_resets_user_idx ON account.password_resets (user_id);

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

CREATE TABLE IF NOT EXISTS presence (
  user_id     BIGINT PRIMARY KEY REFERENCES account.users(id),
  online      BOOLEAN NOT NULL DEFAULT false,
  conn_count  INT NOT NULL DEFAULT 0,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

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

-- Landlord's own shortlist of providers ("pick a service provider from his portal")
CREATE TABLE IF NOT EXISTS landlord_provider (
  landlord_id  BIGINT REFERENCES account.users(id),
  provider_id  BIGINT REFERENCES account.users(id),
  note         TEXT DEFAULT '',
  added_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (landlord_id, provider_id)
);

-- The work order. approval by landlord, assignment + confirmation by landlord,
-- execution status by provider (documented per-transition writers).
CREATE TABLE IF NOT EXISTS service_request (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  listing_id     BIGINT NOT NULL REFERENCES listings.listing(id),
  tenant_id      BIGINT NOT NULL REFERENCES account.users(id),   -- accepted applicant (occupant)
  landlord_id    BIGINT NOT NULL REFERENCES account.users(id),   -- denormalized from listing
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
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS sr_status_idx ON service_request (status);
CREATE INDEX IF NOT EXISTS sr_landlord_idx ON service_request (landlord_id);
CREATE INDEX IF NOT EXISTS sr_provider_idx ON service_request (provider_id);
CREATE INDEX IF NOT EXISTS sr_tenant_idx ON service_request (tenant_id);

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

-- ============ payments (owned by services/payments — pay.accofinder.localhost) ============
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

-- ============ notifications (owned by services/notify — notify.accofinder.localhost, Phase 5 brief) ============
CREATE SCHEMA IF NOT EXISTS notify;
SET search_path TO notify;

-- premium-channel entitlement per owner (landlord) — Phase 5 brief §4
CREATE TABLE IF NOT EXISTS entitlement (
  owner_user_id  BIGINT PRIMARY KEY REFERENCES account.users(id),
  email_enabled  BOOLEAN NOT NULL DEFAULT false,
  sms_enabled    BOOLEAN NOT NULL DEFAULT false,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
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

RESET search_path;
