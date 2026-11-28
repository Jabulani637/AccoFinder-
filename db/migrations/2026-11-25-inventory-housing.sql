-- AccoFinder · accommodation inventory and student housing (Phase 1, 2026-11-25)
--
-- What this file is: the property → building → floor → room → bed hierarchy, and the allocation
-- layer that puts a student into a bed, added underneath the model that already works. It changes
-- no existing column's meaning, no existing status, and no existing route's behaviour. A fresh
-- install gets the identical shape from db/schema.sql; the two must stay equal, which is what
-- 2026-10-26-auth-hardening.sql §1-3 of its own header demands.
--
-- Measured on 2026-11-25, after this file was applied to dev: db/schema.sql now carries §1-§9 verbatim, in its own four places (inventory at the foot of the listings section, housing after applications, the student fields under account.tenant_profiles, the two views in the cross-section block). A database built from schema.sql alone and this migrated dev database agree on every object this file creates — 0 of 1,869 shared shape facts differ — and `--check --schema housing` finds the section, so a fresh install grants for it the way every other section does.
--
-- Four facts measured on dev before writing it (2026-11-25, .scratch/db-rows.cjs against
-- 127.0.0.1:5433/accofinder as acco_service):
--
--   * 16 listings, 1 property, 17 applications, 18 users (8 seeker / 7 landlord / 1 provider /
--     1 staff / 1 admin). Every application is still `pending` and payments.lease holds ZERO rows,
--     so the allocation layer below has no existing occupancy to reconcile against. That is the
--     only reason a new layer can be inserted here rather than a migration of live tenancies.
--   * `listings.listing` already carries capacity, rooms, bathrooms, rent, deposit, period,
--     min_lease_months, available_from/to, status, property_id and suburb, and `db/schema.sql:552`
--     defines it: "A property is the address; a listing is one rentable unit at it." A room is
--     therefore a listing, and this file says so with foreign keys rather than with a parallel
--     `rooms` table (owner decision, 2026-11-25).
--   * `listings.taxonomy_type` is already a configurable type catalogue (slug, name, description,
--     parent category) reached by `listing.type_id`, and `listings.amenity` + `listing_amenity`
--     are already the facilities catalogue. Both requirements are met by the rows that exist.
--   * `city` does NOT hold the §3B "City / Town". Dev says city='Cape Town' for twelve suburbs and
--     city='East Rand' with suburb='Springs' for one, so the column is the searchable metro/region
--     an address is filed under. Adding a second town-level column would create the exact confusion
--     §3B warns against, so `suburb` keeps the street-level place and only the genuinely missing
--     levels (country, province, municipality, street, number, building, unit) are added.
--
-- Every statement is IF [NOT] EXISTS-tolerant, so this file is safe — and unnecessary — on a
-- database already built from the current db/schema.sql. Nothing here deletes, renames or rewrites
-- a row. Run it once, inside its own transaction, as the schema owner (acco_owner), then re-run the
-- grants (`node tools/db-apply.js` does both).

BEGIN;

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

RESET search_path;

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

-- ── 10 · the privileges, because `--file` runs nothing else ─────────────────────────────────────
-- tools/db-apply.js --schema re-runs its grants() block after every apply, and its own header says
-- why that is not optional here: "GRANT ... ON ALL TABLES only covers tables that exist at that
-- moment". But --file deliberately applies nothing but the file it is handed (db-apply.js:63: "a
-- migration grants for itself"), so a migration that created a schema and never granted on it
-- would leave the portal unable to see its own feature — a 42501 on the first allocation, on a
-- database that looks fully migrated. These are db-apply's own seven statements, scoped to what
-- this file added.
--
-- The order is the same as the tool's: owner first (the migrating role on a dev box is `postgres`,
-- so acco_owner is not the tables' owner and needs the grant like any other role), then
-- acco_service, then only SELECT/USAGE for the app role — never CREATE, because an app role that
-- can migrate is one injection away from a redesigned database.
GRANT USAGE, CREATE ON SCHEMA housing TO acco_owner;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA housing TO acco_owner;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA housing TO acco_owner;

GRANT USAGE ON SCHEMA housing TO acco_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA housing TO acco_service;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA housing TO acco_service;

-- listings gained four tables and a view in this file. The new COLUMNS on property, listing,
-- property_photo and listing_photo need nothing: column privileges are table privileges, and
-- acco_service already holds them.
GRANT SELECT, INSERT, UPDATE, DELETE ON
  listings.building, listings.floor, listings.bed, listings.property_amenity, listings.room_inventory
  TO acco_service;
GRANT USAGE, SELECT ON listings.building_id_seq, listings.floor_id_seq, listings.bed_id_seq TO acco_service;
GRANT ALL PRIVILEGES ON
  listings.building, listings.floor, listings.bed, listings.property_amenity, listings.room_inventory
  TO acco_owner;
GRANT ALL PRIVILEGES ON listings.building_id_seq, listings.floor_id_seq, listings.bed_id_seq TO acco_owner;

COMMIT;

-- Verification after applying (as acco_service, i.e. what the portal sees):
--
--   SELECT count(*) FROM housing.allocation;                 -- 0, and readable, not 42501
--   SELECT count(*) FROM listings.room_inventory;            -- 16 on dev, one row per listing
--   SELECT count(*) FROM housing.bed_state;                  -- 0 until a bed is created
--   \dn+ housing                                             -- owner acco_owner, acco_service=U/
--
-- db/schema.sql must carry the identical shape (task 295); a fresh install is built from that file,
-- and a dev box that only ran this migration is the drift that db-apply --check exists to catch.
