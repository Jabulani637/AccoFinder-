-- AccoFinder · agencies and management mandates, 2026-12-01
--
-- What this file is: the tables behind "who runs this property". A property is always
-- owned by a landlord (listings.property.landlord_id). It may ALSO be operated by an
-- agency under a mandate the landlord proposed and the agency accepted:
--
--   * no active mandate            → the owner runs it (the self-managed case)
--   * mandate to AccoFinder Hosting → AccoFinder runs it as host (a built-in agency row)
--   * mandate to a third party      → that agency runs it
--
-- Operationally all three resolve the same way: the operator gets property scope in the
-- ops portal through MembershipService.scopeFor. Nothing in the front desk, housekeeping,
-- vault, cash-up or reports needs a second notion of "operator".
--
-- Deliberate shape decisions:
--   * An agency is an org, not a role on the property staff list. Its owner holds the
--     account role `agency`; its staff hold ordinary `manager`/`housekeeper` accounts and
--     reach a building through an AGENCY membership, never through ops.member — so an
--     agency can never squat on a property's team, and revoking the mandate cuts its staff
--     off in one UPDATE.
--   * The mandate is the consent record. `proposed_by` is the landlord (or, later, the
--     agency), `decided_by` is the agency owner accepting it. A partial unique index keeps
--     exactly one ACTIVE mandate per property; history rows (declined/revoked) stay.
--   * `ops.agency.token` is the owner's invite: the row can exist before the account does,
--     the same two-step invite shape ops.member uses.
--
-- Every statement is IF [NOT] EXISTS-tolerant and the file grants for itself (tools/db-apply.js
-- --file applies nothing else); db/schema.sql carries the identical shape for a fresh install.

BEGIN;

CREATE SCHEMA IF NOT EXISTS ops;

-- One agency = one org. The owner is a person with the account role `agency`; `token`
-- carries the invite until they set a password.
CREATE TABLE IF NOT EXISTS ops.agency (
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
  suspended_at   TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS agency_owner_idx ON ops.agency (owner_user_id);

-- Staff of the agency. `role` maps to an account role on accept: manager/agent become
-- `manager`, housekeeper becomes `housekeeper`. Unique per agency email, like ops.member.
CREATE TABLE IF NOT EXISTS ops.agency_member (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  agency_id   BIGINT NOT NULL REFERENCES ops.agency(id) ON DELETE CASCADE,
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
CREATE INDEX IF NOT EXISTS agency_member_user_idx ON ops.agency_member (user_id);

-- The landlord's consent for an agency to operate a property. One active mandate per
-- property, enforced below; declined and revoked rows remain as history.
CREATE TABLE IF NOT EXISTS ops.mandate (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  property_id BIGINT NOT NULL REFERENCES listings.property(id) ON DELETE CASCADE,
  agency_id   BIGINT NOT NULL REFERENCES ops.agency(id) ON DELETE CASCADE,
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
CREATE UNIQUE INDEX IF NOT EXISTS mandate_one_active ON ops.mandate (property_id) WHERE status = 'active';
CREATE UNIQUE INDEX IF NOT EXISTS mandate_one_proposal ON ops.mandate (property_id, agency_id) WHERE status = 'proposed';
CREATE INDEX IF NOT EXISTS mandate_agency_idx ON ops.mandate (agency_id, status);

-- ── privileges (tools/db-apply.js --file applies nothing else) ──────────────────────────────
GRANT USAGE, CREATE ON SCHEMA ops TO acco_owner;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA ops TO acco_owner;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA ops TO acco_owner;

GRANT USAGE ON SCHEMA ops TO acco_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ops TO acco_service;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ops TO acco_service;

COMMIT;
