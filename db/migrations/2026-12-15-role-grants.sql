-- AccoFinder · role grants, host vetting, provider vetting, and host→provider contracts, 2026-12-15
--
-- What this file is: the schema half of docs/roles-applications-contracts-brief.md. An account stops being one
-- exclusive role and becomes a member that can be *granted* extra desks, and the host→provider relationship
-- stops being a column bolted onto a tenant's fault report and becomes a record of its own.
--
-- Deliberate shape decisions, each one a reason rather than a preference:
--
--   * `can_host` / `can_provider` live on account.users even though role_application is the source of truth.
--     Every desk re-reads the user row on every request through one projection
--     (UserRepository::COLUMNS); an aggregate subquery would run per request, per desk, on the busiest read in
--     the platform. Two booleans written in the same transaction as the approving row cost nothing to read and
--     can be rebuilt from role_application at any time (see the backfill at the bottom, which is that rebuild).
--   * role_application holds BOTH the application and the grant, because ops.mandate already proved that shape
--     works here: one row carrying proposed→active→declined→revoked keeps a decision from ever being two rows
--     that can disagree (db/schema.sql:2380, migrations/2026-12-01-agency-mandates.sql).
--   * `answers` is JSONB rather than thirty columns. The host and the provider forms ask for different things,
--     the list will change the first week real applicants use it, and a reviewer must see what was actually
--     submitted — not what the schema happened to remember. Status and decisions stay real columns, because
--     those are what queues and gates filter on.
--   * `reason` is stored, not mailed and thrown away. A decline a member cannot re-read is a decline they
--     cannot answer.
--   * maintenance.contract copies ops.mandate's lifecycle verb set ('proposed','active','declined','revoked')
--     deliberately: two consent records in one product that use different words for the same transition is how
--     a reviewer ends up trusting neither. The dead `maintenance.landlord_provider` shortlist (declared at
--     db/schema.sql:1406, referenced by no code anywhere) is subsumed by it: a shortlist with no terms is a
--     contract with an empty scope, so there is now one notion of "this host works with this provider".
--   * service_request keeps its status enum untouched. Host-raised work needs a new way IN, not a new set of
--     moves out: RequestTransition already lets the landlord take a job from pending to approved
--     (services/provider/src/models/RequestTransition.js:46, actor 'landlord'), so raising the job as the host
--     rather than as the occupant changes who creates the row, not what happens to it.
--   * tenant_id and listing_id both become nullable and a CHECK requires at least one real place. A host fixing
--     the geyser in an empty flat has no occupant; a studio let through a listing has no separate property
--     record in every path. Requiring both would have broken the flow this migration exists to open.
--   * Existing landlords and providers are grandfathered APPROVED rather than moved to pending. A change nobody
--     opted into must not take a live desk away from a person who is using it: instead the missing paperwork is
--     asked for at the next listing submission, and `answers.paperwork_required` is what that prompt reads.
--
-- Every statement is IF [NOT] EXISTS-tolerant and the file grants for itself (tools/db-apply.js --file applies
-- nothing else); db/schema.sql carries the identical shape for a fresh install.

BEGIN;

-- ── 1. the member account, and what it has been granted ────────────────────────────────────────────────
ALTER TABLE account.users ADD COLUMN IF NOT EXISTS can_host     BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE account.users ADD COLUMN IF NOT EXISTS can_provider BOOLEAN NOT NULL DEFAULT false;

-- Which desk a multi-granted member lands on next. NULL means "never chose", which is not the same answer as
-- "chose the member home", so it is not defaulted. The vocabulary is the desks, not the roles: this column
-- survives the day a role name changes.
ALTER TABLE account.users ADD COLUMN IF NOT EXISTS last_desk TEXT
  NOT NULL DEFAULT 'web'
  CHECK (last_desk IN ('web','portal','provider','ops','staff'));

-- ── 2. the application that becomes the grant ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS account.role_application (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id         BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  kind            TEXT   NOT NULL CHECK (kind IN ('host','provider')),
  status          TEXT   NOT NULL DEFAULT 'draft'
                  CHECK (status IN ('draft','pending','action_required',
                                    'approved','declined','withdrawn','suspended')),
  answers         JSONB  NOT NULL DEFAULT '{}'::jsonb,
  -- The ownership-or-authority document. `document_path` is a storage key, never a URL: the bytes sit on the
  -- account service's own disk and leave it only through a session-checked download, because a title deed on a
  -- guessable public path is a leak, not a filing system (contrast CF_MEDIA_BASE, which exists to publish
  -- listing photos precisely because they are not sensitive).
  document_path   TEXT,
  document_mime   TEXT,
  document_bytes  INT,
  document_name   TEXT,
  submitted_at    TIMESTAMPTZ,
  decided_by      BIGINT REFERENCES account.users(id),
  decided_at      TIMESTAMPTZ,
  reason          TEXT   NOT NULL DEFAULT '',
  -- What "action_required" actually asks for, in one line, so the member sees the same sentence the reviewer
  -- typed rather than a status word they have to interpret.
  requested_item  TEXT   NOT NULL DEFAULT '',
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- One live application per kind per account. A withdrawn or declined applicant may reapply by editing the
  -- same row (the 30-day rule lives in the service, where the clock is); a second row would mean the queue can
  -- approve one and suspend the other.
  UNIQUE (user_id, kind)
);
-- The queue's only two reads: what is waiting, per kind.
CREATE INDEX IF NOT EXISTS role_application_queue_idx
  ON account.role_application (kind, status, submitted_at);
-- ...and the member's own status page.
CREATE INDEX IF NOT EXISTS role_application_user_idx
  ON account.role_application (user_id, kind, status);

-- ── 3. the contract between a host and a provider ─────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS maintenance.contract (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  landlord_user_id  BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  provider_user_id  BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  -- NULL scope = every property this host has, which is what "you are my plumber" actually means in practice.
  property_id       BIGINT REFERENCES listings.property(id) ON DELETE SET NULL,
  trades            INT[]    NOT NULL DEFAULT '{}',   -- empty = any trade
  rate_note         TEXT     NOT NULL DEFAULT '',     -- agreed terms, in the host's words, snapshotted here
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
-- One live relationship per host/provider/building — the mandate rule (ops.mandate_one_active_property) copied
-- on purpose. COALESCE(property_id,0) folds the whole-portfolio invitation into the same key, because a host
-- who has both a portfolio agreement and a per-building one is confusing to the provider as well.
CREATE UNIQUE INDEX IF NOT EXISTS contract_one_active
  ON maintenance.contract (landlord_user_id, provider_user_id, COALESCE(property_id, 0))
  WHERE status = 'active';
CREATE INDEX IF NOT EXISTS contract_provider_idx ON maintenance.contract (provider_user_id, status, proposed_at DESC);
CREATE INDEX IF NOT EXISTS contract_landlord_idx ON maintenance.contract (landlord_user_id, status);

-- Re-runnability for a database that already has the table above: CREATE TABLE IF NOT EXISTS is a no-op
-- there, so a column added to the DDL after the fact has to be said again as an ALTER. Fresh installs get it
-- twice-over (once in the CREATE, once here) and both paths end on the same shape.
ALTER TABLE maintenance.contract ADD COLUMN IF NOT EXISTS decision_note TEXT NOT NULL DEFAULT '';

-- ── 4. work a host originates, at a property, under a contract ────────────────────────────────────────
ALTER TABLE maintenance.service_request ALTER COLUMN tenant_id  DROP NOT NULL;
ALTER TABLE maintenance.service_request ALTER COLUMN listing_id DROP NOT NULL;
ALTER TABLE maintenance.service_request ADD COLUMN IF NOT EXISTS property_id BIGINT
  REFERENCES listings.property(id) ON DELETE SET NULL;
ALTER TABLE maintenance.service_request ADD COLUMN IF NOT EXISTS contract_id BIGINT
  REFERENCES maintenance.contract(id) ON DELETE SET NULL;
ALTER TABLE maintenance.service_request ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'tenant_report'
  CHECK (source IN ('tenant_report','host_request','scheduled'));
ALTER TABLE maintenance.service_request ADD COLUMN IF NOT EXISTS raised_by BIGINT
  REFERENCES account.users(id) ON DELETE SET NULL;

-- Exactly one place must be resolvable. Added through a DO block because ADD CONSTRAINT has no IF NOT EXISTS,
-- and this file must be re-runnable. NOT NULL on the pair would be the wrong guard: it is the OR that matters.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                 WHERE conrelid = 'maintenance.service_request'::regclass AND conname = 'service_request_has_a_place') THEN
    ALTER TABLE maintenance.service_request
      ADD CONSTRAINT service_request_has_a_place CHECK (tenant_id IS NOT NULL OR property_id IS NOT NULL);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS sr_property_idx  ON maintenance.service_request (property_id)  WHERE property_id  IS NOT NULL;
CREATE INDEX IF NOT EXISTS sr_contract_idx  ON maintenance.service_request (contract_id)  WHERE contract_id  IS NOT NULL;
CREATE INDEX IF NOT EXISTS sr_source_idx    ON maintenance.service_request (source, status);

-- ── 5. grandfathering: nobody loses a desk they are using today ───────────────────────────────────────
UPDATE account.users SET can_host = true WHERE role = 'landlord' AND can_host IS NOT true;
UPDATE account.users SET can_provider = true WHERE role = 'provider' AND can_provider IS NOT true;

-- Mirror each grandfathered identity into the queue as an approved row, so the admin console has one place to
-- read "why does this person have the host desk" and the answer is `grandfathered`, with a date, rather than
-- nothing at all. `paperwork_required` is the flag the next listing submission asks about.
INSERT INTO account.role_application
         (user_id, kind, status, answers, submitted_at, decided_at, reason, created_at, updated_at)
SELECT   u.id, 'host', 'approved',
         jsonb_build_object('grandfathered', true, 'paperwork_required', true,
                            'role_at_cutover', u.role,
                            'note', 'Approved before host vetting existed. Documents are asked for at the next listing submission.'),
         u.created_at, u.created_at, '', u.created_at, now()
FROM     account.users u
WHERE    u.role = 'landlord'
ON CONFLICT (user_id, kind) DO NOTHING;

INSERT INTO account.role_application
         (user_id, kind, status, answers, submitted_at, decided_at, reason, created_at, updated_at)
SELECT   u.id, 'provider',
         -- A provider staff already checked the paperwork for is approved outright. Anyone else is approved
         -- too — the desk stays open — but carries paperwork_required so the queue lists them as owing rather
         -- than pretending they were vetted.
         'approved',
         jsonb_build_object('grandfathered', true,
                            'paperwork_required', COALESCE(p.verification, 'unverified') <> 'verified',
                            'verification_at_cutover', COALESCE(p.verification, 'unverified'),
                            'role_at_cutover', u.role,
                            'note', 'Approved before provider vetting existed.'),
         u.created_at, u.created_at, '', u.created_at, now()
FROM     account.users u
LEFT JOIN maintenance.provider_profile p ON p.user_id = u.id
WHERE    u.role = 'provider'
ON CONFLICT (user_id, kind) DO NOTHING;

-- ── 6. privileges (tools/db-apply.js --file applies nothing else) ────────────────────────────────────
GRANT USAGE, CREATE ON SCHEMA account TO acco_owner;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA account TO acco_owner;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA account TO acco_owner;

GRANT USAGE ON SCHEMA account TO acco_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON account.role_application TO acco_service;
GRANT USAGE, SELECT ON SEQUENCE account.role_application_id_seq TO acco_service;
-- The user projection reads the new columns; ALTER never changed the table's grants, so say it outright.
GRANT SELECT, INSERT, UPDATE (can_host, can_provider, last_desk) ON account.users TO acco_service;

GRANT USAGE, CREATE ON SCHEMA maintenance TO acco_owner;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA maintenance TO acco_owner;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA maintenance TO acco_owner;

GRANT USAGE ON SCHEMA maintenance TO acco_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON maintenance.contract TO acco_service;
GRANT USAGE, SELECT ON SEQUENCE maintenance.contract_id_seq TO acco_service;

COMMIT;
