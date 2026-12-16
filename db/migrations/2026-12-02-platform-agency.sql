-- AccoFinder · the built-in hosting agency, 2026-12-02
--
-- "AccoFinder as host" is the second of the three ways a landlord can have a property run.
-- It uses the same consent chain as a third-party agency: the landlord proposes a mandate,
-- the operator accepts. Because the platform has already consented, a proposal to the
-- built-in agency is stored ACTIVE in one statement — there is no owner to accept it.
--
-- The row is flagged `is_platform` so the app can tell it apart: it needs no owner invite,
-- its fee is the hosting tier's own (default 15%), and platform staff staff it from
-- /admin/agencies rather than the agency owner page. A partial unique index guarantees at
-- most one hosting agency exists.
--
-- db/schema.sql carries the identical shape and seed for a fresh install.

BEGIN;

ALTER TABLE ops.agency ADD COLUMN IF NOT EXISTS is_platform BOOLEAN NOT NULL DEFAULT false;

-- At most one built-in hosting agency. The index only contains rows where the flag is true,
-- so uniqueness applies to "the platform's own agency" alone.
CREATE UNIQUE INDEX IF NOT EXISTS agency_one_platform
  ON ops.agency (is_platform) WHERE is_platform;

INSERT INTO ops.agency (name, reg_no, invited_email, status, fee_pct, is_platform)
SELECT 'AccoFinder Hosting', 'AccoFinder', '', 'active', 15.00, true
WHERE NOT EXISTS (SELECT 1 FROM ops.agency WHERE is_platform);

COMMIT;
