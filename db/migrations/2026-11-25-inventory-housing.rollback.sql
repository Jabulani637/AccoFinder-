-- AccoFinder · rollback of 2026-11-25-inventory-housing.sql
--
-- Reads as the migration played backwards, one shape at a time. Three facts to hold onto first:
--
--   1. Roll the CODE back before the SCHEMA back. Phase 1 ships schema only, so today nothing in any
--      of the ten services reads a building, a bed or an allocation, and this file is safe to run on
--      a dev box. Once Phase 2 (portal inventory) or Phase 4 (staff) is deployed, the order is
--      mandatory rather than advisable: a portal that INSERTs into housing.allocation pointed at a
--      database without that schema fails on every allocation, and the landlord's screen will show it
--      as a form error rather than as a missing table.
--   2. The guard below is the file. Everything after it is mechanical; the DO block is the decision.
--      This migration's own §6 promises "never permanently delete historical allocation records", and
--      a rollback that DROPs a schema holding tenancies would break that promise with the best
--      intentions in the world. So this refuses. It is the same choice 2026-10-26-auth-hardening
--      .rollback.sql made about case-duplicate emails: a rollback that fails loudly is a rollback you
--      can still recover from, and a rollback that succeeds past real data is not.
--   3. Nothing here touches `listings.property.address` or `listings.property.notes`. The legacy
--      address line is what listings.unit_location and web search read, and the migration only added
--      columns beside it — so rolling back leaves every address, listing, application and lease
--      exactly where it was. That is the property this whole file is built on: it is additive, so its
--      inverse is subtraction, and subtraction is only safe where nothing was added to.
--
-- A note on what does NOT need a statement: the CHECK constraints this file created inline with
-- `ADD COLUMN` (property_management_type_check, property_gender_policy_check, property_max_capacity_check,
-- the two media_kind checks) are column-owned, so their column's DROP takes them with them. Only the
-- constraint this file named by hand — property_address_levels_check — needs naming here, and only the
-- indexes this file created outside a table need their own DROP.

BEGIN;

-- ── guard · anything a person entered is a reason to stop ──────────────────────────────────────
DO $$
DECLARE
  n_alloc   INT;
  n_bed     INT;
  n_media   INT;
  n_address INT;
  n_student INT;
  problems  TEXT := '';
BEGIN
  SELECT count(*) INTO n_alloc   FROM housing.allocation;
  SELECT count(*) INTO n_bed     FROM listings.bed;
  SELECT count(*) INTO n_media   FROM (
    SELECT id FROM listings.property_photo WHERE media_kind <> 'photo'
    UNION ALL
    SELECT id FROM listings.listing_photo  WHERE media_kind <> 'photo') x;
  SELECT count(*) INTO n_address FROM listings.property
   WHERE btrim(street_name) <> '' OR btrim(province) <> '' OR btrim(municipality) <> '';
  SELECT count(*) INTO n_student FROM account.tenant_profiles
   WHERE btrim(institution) <> '' OR btrim(student_number) <> '';

  IF n_alloc   > 0 THEN problems := problems || format('%s allocation row(s) in housing ', n_alloc); END IF;
  IF n_bed     > 0 THEN problems := problems || format('%s bed(s) in listings.bed ', n_bed); END IF;
  IF n_media   > 0 THEN problems := problems || format('%s video/floor-plan row(s) whose kind would silently become ''photo'' ', n_media); END IF;
  IF n_address > 0 THEN problems := problems || format('%s property(ies) with a structured address entered ', n_address); END IF;
  IF n_student > 0 THEN problems := problems || format('%s member(s) with an institution or student number ', n_student); END IF;

  IF problems <> '' THEN
    RAISE EXCEPTION 'inventory-housing rollback refused: %— dropping these columns destroys what a '
      'person typed, and for allocations it destroys the placement record that §8 says is permanent.', problems
      USING HINT = 'Back the database up, then decide per fact: copy housing.* to a staging schema and '
                   'roll back, or keep the shape and roll back only the code. Count them first with: '
                   'SELECT (SELECT count(*) FROM housing.allocation) allocations, '
                   '(SELECT count(*) FROM listings.bed) beds, '
                   '(SELECT count(*) FROM listings.property WHERE street_name <> '''') addresses;';
  END IF;
END $$;

-- Past the guard every count above is zero, so the drops below remove structure only.

-- ── 9 · the two derived views go first, because they read what is about to be dropped ──────────
-- listings.room_inventory selects listing.building_id, floor_id and room_number and joins
-- housing.bed_state; dropping the columns underneath a live view fails with 2BP01, so the view
-- that depends on them has to leave before they do. Order is dependency-first throughout this file.
DROP VIEW IF EXISTS listings.room_inventory;
DROP VIEW IF EXISTS housing.bed_state;

-- ── 6 · the whole housing schema, with the allocation keys it added ─────────────────────────────
-- CASCADE is honest here only because the guard proved the schema is empty: it takes allocation,
-- allocation_history, room_transfer, check_in, check_out, placement_document, bed_state and every
-- index and constraint declared in that section, in one statement.
DROP SCHEMA IF EXISTS housing CASCADE;

-- The two composite keys the allocation's proof rested on. application_id_applicant_key ruled out
-- nothing that the primary key did not already rule out — it exists because a foreign key has to
-- land on a declared unique set — so removing it loses no rule, and the pair is not referenced by
-- anything else in db/schema.sql.
ALTER TABLE applications.application DROP CONSTRAINT IF EXISTS application_id_applicant_key;

-- ── 8 · the two student fields ─────────────────────────────────────────────────────────────────
-- (The guard proved both blank everywhere, so this costs no member their university.)
ALTER TABLE account.tenant_profiles DROP COLUMN IF EXISTS student_number;
ALTER TABLE account.tenant_profiles DROP COLUMN IF EXISTS institution;

-- ── 7 · §8's structural chain, as the constraints this file named ──────────────────────────────
ALTER TABLE listings.listing DROP CONSTRAINT IF EXISTS listing_floor_belongs_to_building;
ALTER TABLE listings.listing DROP CONSTRAINT IF EXISTS listing_building_belongs_to_property;
ALTER TABLE listings.floor   DROP CONSTRAINT IF EXISTS floor_building_key;
ALTER TABLE listings.building DROP CONSTRAINT IF EXISTS building_property_key;
-- The inline UNIQUE (property_id, id) / UNIQUE (building_id, id) on those two tables are dropped with
-- the tables below; naming them here is for a box where this file ran twice and §1 never created them.

-- ── 5 · the property's §3A fields, its facilities, its media kinds ─────────────────────────────
DROP INDEX IF EXISTS listings.property_photo_kind_idx;
DROP INDEX IF EXISTS listings.listing_photo_kind_idx;
ALTER TABLE listings.property_photo DROP COLUMN IF EXISTS media_kind;
ALTER TABLE listings.listing_photo  DROP COLUMN IF EXISTS media_kind;
-- Rows survive this only as rows that were 'photo', which is every row the guard let through.
DROP TABLE IF EXISTS listings.property_amenity;
-- Every listing's amenity links are untouched: listings.amenity and listings.listing_amenity belong
-- to db/schema.sql, not to this migration, and are not this file's to remove.
ALTER TABLE listings.property DROP COLUMN IF EXISTS max_capacity;
ALTER TABLE listings.property DROP COLUMN IF EXISTS gender_policy;
ALTER TABLE listings.property DROP COLUMN IF EXISTS manager_contact;
ALTER TABLE listings.property DROP COLUMN IF EXISTS manager_name;
ALTER TABLE listings.property DROP COLUMN IF EXISTS management_type;
ALTER TABLE listings.property DROP COLUMN IF EXISTS rental_conditions;
ALTER TABLE listings.property DROP COLUMN IF EXISTS house_rules;
ALTER TABLE listings.property DROP COLUMN IF EXISTS description;

-- ── 4 · the structured address ─────────────────────────────────────────────────────────────────
-- property_address_levels_check is the only one named by hand, so it is the only one named here.
ALTER TABLE listings.property DROP CONSTRAINT IF EXISTS property_address_levels_check;
-- A generated column is dropped as a column: there is no separate constraint to release, and an
-- earlier draft of this file assumed there was.
ALTER TABLE listings.property DROP COLUMN IF EXISTS formatted_address;
ALTER TABLE listings.property DROP COLUMN IF EXISTS unit_number;
ALTER TABLE listings.property DROP COLUMN IF EXISTS building_name;
ALTER TABLE listings.property DROP COLUMN IF EXISTS street_number;
ALTER TABLE listings.property DROP COLUMN IF EXISTS street_name;
ALTER TABLE listings.property DROP COLUMN IF EXISTS municipality;
ALTER TABLE listings.property DROP COLUMN IF EXISTS province;
ALTER TABLE listings.property DROP COLUMN IF EXISTS country;
-- `address`, `suburb`, `city`, `postal_code`, `lat`, `lng` were never touched by the migration, so
-- there is nothing to restore: the address every seeker searched on is still the one in those columns.

-- ── 3 · the bed ────────────────────────────────────────────────────────────────────────────────
DROP TABLE IF EXISTS listings.bed;

-- ── 2 · the room, back to being a listing with no number ───────────────────────────────────────
DROP INDEX IF EXISTS listings.listing_room_number_key;
DROP INDEX IF EXISTS listings.listing_floor_idx;
DROP INDEX IF EXISTS listings.listing_building_idx;
ALTER TABLE listings.listing DROP COLUMN IF EXISTS room_number;
ALTER TABLE listings.listing DROP COLUMN IF EXISTS floor_id;
ALTER TABLE listings.listing DROP COLUMN IF EXISTS building_id;
-- The 16 listings that existed before the migration are the 16 that exist after it, with the same
-- capacity, rooms, rent and status on the same rows. Nothing was rewritten, so nothing is restored.

-- ── 1 · the floor and the building ─────────────────────────────────────────────────────────────
-- The name rule is an index, not a constraint (Postgres will not put lower() inside a UNIQUE), so it
-- is dropped as one. Both go away with their tables regardless; naming them keeps this file readable
-- as the exact inverse of §1.
DROP INDEX IF EXISTS listings.building_name_per_property_key;
DROP INDEX IF EXISTS listings.building_property_idx;
DROP INDEX IF EXISTS listings.floor_building_idx;
DROP TABLE IF EXISTS listings.floor;
DROP TABLE IF EXISTS listings.building;
-- ON DELETE CASCADE on building.property_id never fired and never needed un-declaring: dropping the
-- table takes its foreign key with it, and listings.property itself is not this file's to touch.

COMMIT;

-- Verification after rollback:
--
--   SELECT count(*) FROM listings.listing;                   -- unchanged (16 on dev)
--   SELECT count(*) FROM listings.property;                  -- unchanged, address intact
--   SELECT count(*) FROM applications.application;           -- unchanged (17 on dev)
--   SELECT schema_name FROM information_schema.schemata;     -- nine again: housing is gone
--   SELECT column_name FROM information_schema.columns
--    WHERE table_schema='listings' AND table_name='property'
--      AND column_name IN ('country','province','formatted_address');   -- no rows
--   SELECT conname FROM pg_constraint WHERE conname='application_id_applicant_key';   -- no row
--
-- Then: db/schema.sql still contains the housing sections, and on a box that re-applies it (a fresh
-- install, or `node tools/db-apply.js --schema listings,housing`) this rollback is undone. That is
-- correct — schema.sql is the source of truth — but it means this file is a dev-box operation, not a
-- way to keep a deployed database un-migrated. To take the shape back out of production, the
-- Phase-1 sections have to come out of db/schema.sql in the same change that reverts the code.
