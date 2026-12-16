-- AccoFinder · recruitment pipeline, 2026-12-03
--
-- What this file is: the agency's book of prospective landlords. An agency earns its
-- living by recruiting supply — a landlord it brings in proposes a mandate on that
-- property, the agency accepts, and from then on the statement split (ops.commission_statement)
-- pays it for running the building. This table is everything BEFORE the mandate: the name,
-- the building the agent saw, how far the conversation got, and — once the landlord signs —
-- the property/mandate the lead became.
--
-- Deliberate shape decisions:
--   * A lead belongs to an AGENCY, not to the person who typed it: staff leave, the book stays.
--   * `stage` is the conversation, `lost_reason` is why it ended. `signed` is never set by
--     hand alone — the service only signs a lead whose linked mandate is ACTIVE, and it
--     re-signs linked leads on page load if the landlord activated the mandate afterwards.
--   * There is no money column here. What a signed lead has earned is the sum of the
--     agency's share of ops.commission_statement for its mandate, read at page time — a
--     stored copy would drift the first time a statement is raised.
--   * `property_id` and `mandate_id` are plain FKs with ON DELETE SET NULL: losing the
--     building must not lose the record that the agency found that landlord.
--
-- Every statement is IF [NOT] EXISTS-tolerant and the file grants for itself (tools/db-apply.js
-- --file applies nothing else); db/schema.sql carries the identical shape for a fresh install.

BEGIN;

CREATE TABLE IF NOT EXISTS ops.lead (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  agency_id      BIGINT NOT NULL REFERENCES ops.agency(id) ON DELETE CASCADE,
  created_by     BIGINT REFERENCES account.users(id),
  contact_name   TEXT NOT NULL,
  email          TEXT NOT NULL DEFAULT '',
  phone          TEXT NOT NULL DEFAULT '',
  property_name  TEXT NOT NULL DEFAULT '',
  address        TEXT NOT NULL DEFAULT '',
  suburb         TEXT NOT NULL DEFAULT '',
  city           TEXT NOT NULL DEFAULT '',
  stage          TEXT NOT NULL DEFAULT 'new'
                 CHECK (stage IN ('new','contacted','viewing','signed','lost')),
  source         TEXT NOT NULL DEFAULT 'field'
                 CHECK (source IN ('referral','walk_in','call','online','field')),
  note           TEXT NOT NULL DEFAULT '',
  lost_reason    TEXT NOT NULL DEFAULT '',
  property_id    BIGINT REFERENCES listings.property(id) ON DELETE SET NULL,
  mandate_id     BIGINT REFERENCES ops.mandate(id) ON DELETE SET NULL,
  last_contact_at TIMESTAMPTZ,
  signed_at      TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS lead_agency_idx ON ops.lead (agency_id, stage);
CREATE INDEX IF NOT EXISTS lead_property_idx ON ops.lead (property_id) WHERE property_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS lead_mandate_idx ON ops.lead (mandate_id) WHERE mandate_id IS NOT NULL;

-- ── privileges (tools/db-apply.js --file applies nothing else) ──────────────────────────────
GRANT USAGE, CREATE ON SCHEMA ops TO acco_owner;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA ops TO acco_owner;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA ops TO acco_owner;

GRANT USAGE ON SCHEMA ops TO acco_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ops TO acco_service;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ops TO acco_service;

COMMIT;
