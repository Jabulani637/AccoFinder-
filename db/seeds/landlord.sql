-- AccoFinder landlord fixture (run AFTER db/schema.sql and after the account service seeds users).
--
-- This is the row set every acceptance check in PROJECT-DESIGN/AccoFinder-landlord-design-package
-- is written against, so "it works" means the same thing to whoever runs it. It is a single
-- idempotent DO block: run it twice and the second run inserts nothing.
--
-- Deliberately not grouped here: any listing this seed does not own. The plan
-- (4-build-plan.md, P1) says assigning property_id for existing rows is the landlord's own action
-- through POST /api/listings/:id/property, and that guessing a building from an address string is
-- off limits. A unit that arrives unassigned stays unassigned, which is what makes L1's
-- "N units have no property yet" row real.
--
-- No \set here: tools/db-apply.js --seed runs these statements through pg
-- directly, and a psql meta-command is not SQL to that driver. Either runner gets the same rows.

DO $$
DECLARE
  ll_id   BIGINT;
  sk_id   BIGINT;
  pid     BIGINT;
  apt     INT;
  studio  INT;
  u1 BIGINT; u2 BIGINT; u3 BIGINT; u4 BIGINT;
BEGIN
  SELECT id INTO ll_id FROM account.users WHERE email = 'landlord@accofinder.local';
  SELECT id INTO sk_id FROM account.users WHERE email = 'seeker@accofinder.local';
  IF ll_id IS NULL OR sk_id IS NULL THEN
    RAISE EXCEPTION 'seed users first (php src/Console.php seed-admins in services/account)';
  END IF;

  SELECT id INTO apt    FROM listings.taxonomy_type WHERE slug = 'apartment';
  SELECT id INTO studio FROM listings.taxonomy_type WHERE slug = 'studio';

  -- 1 property. Klipfontein Court is the building the whole package is demoed against.
  -- The pin lives here, once: it is what "14 Klipfontein Road, Glenhaven" geocodes to, and
  -- every unit in the building inherits it through listings.unit_location. A unit carries
  -- its own pin only when it stands somewhere else than the front door.
  INSERT INTO listings.property (landlord_id, name, address, suburb, city, postal_code, kind, lat, lng, notes)
  SELECT ll_id, 'Klipfontein Court', '14 Klipfontein Road', 'Glenhaven', 'Cape Town', '7700',
         'block_of_flats', -33.9921, 18.4702,
         'Gate code 4471. Body corporate meets the last Tuesday of the month; water is included, electricity is prepaid per unit.'
  WHERE NOT EXISTS (SELECT 1 FROM listings.property WHERE landlord_id = ll_id AND name = 'Klipfontein Court')
  RETURNING id INTO pid;
  SELECT id INTO pid FROM listings.property WHERE landlord_id = ll_id AND name = 'Klipfontein Court';

  -- 4 units. The statuses and the dates are chosen so each one exercises a different rule:
  --   Flat 1 advertises a date its own occupied block has already outrun  -> L5's stale strip.
  --   Flat 2 has nothing in the way until December                        -> "free now" is not a defect.
  --   Flat 3 is under renovation for the whole of November                -> the P2 search filter case.
  --   Room 4 is a draft, so a seeker never sees its date at all           -> L4's no-review path.
  INSERT INTO listings.listing (landlord_id, property_id, type_id, title, description, address, city,
                                capacity, rooms, bathrooms, area_sqm, rent_zar, deposit_zar,
                                min_lease_months, available_from, status)
  SELECT ll_id, pid, apt, 'Flat 1, Klipfontein Court',
         'Second-floor two-bedroom flat with mountain views and a covered balcony. Secured parking bay included.',
         '14 Klipfontein Road, Glenhaven', 'Cape Town', 3, 2, 1, 71, 7200, 7200, 12,
         DATE '2026-10-01', 'live'
  WHERE NOT EXISTS (SELECT 1 FROM listings.listing WHERE title = 'Flat 1, Klipfontein Court')
  RETURNING id INTO u1;
  SELECT id INTO u1 FROM listings.listing WHERE title = 'Flat 1, Klipfontein Court';

  INSERT INTO listings.listing (landlord_id, property_id, type_id, title, description, address, city,
                                capacity, rooms, bathrooms, area_sqm, rent_zar, deposit_zar,
                                min_lease_months, available_from, status)
  SELECT ll_id, pid, apt, 'Flat 2, Klipfontein Court',
         'Ground-floor one-bedroom with its own entrance and a small garden strip. Quiet side of the building.',
         '14 Klipfontein Road, Glenhaven', 'Cape Town', 2, 1, 1, 48, 5600, 5600, 6,
         DATE '2026-10-01', 'live'
  WHERE NOT EXISTS (SELECT 1 FROM listings.listing WHERE title = 'Flat 2, Klipfontein Court')
  RETURNING id INTO u2;
  SELECT id INTO u2 FROM listings.listing WHERE title = 'Flat 2, Klipfontein Court';

  INSERT INTO listings.listing (landlord_id, property_id, type_id, title, description, address, city,
                                capacity, rooms, bathrooms, area_sqm, rent_zar, deposit_zar,
                                min_lease_months, available_from, status)
  SELECT ll_id, pid, apt, 'Flat 3, Klipfontein Court',
         'Top-floor two-bedroom, freshly repiped and being repainted. Move-in ready once the paint is done.',
         '14 Klipfontein Road, Glenhaven', 'Cape Town', 4, 2, 2, 76, 7900, 7900, 12,
         DATE '2026-12-01', 'live'
  WHERE NOT EXISTS (SELECT 1 FROM listings.listing WHERE title = 'Flat 3, Klipfontein Court')
  RETURNING id INTO u3;
  SELECT id INTO u3 FROM listings.listing WHERE title = 'Flat 3, Klipfontein Court';

  INSERT INTO listings.listing (landlord_id, property_id, type_id, title, description, address, city,
                                capacity, rooms, bathrooms, area_sqm, rent_zar, deposit_zar,
                                min_lease_months, available_from, status)
  SELECT ll_id, pid, studio, 'Room 4, Klipfontein Court',
         'Self-contained studio at the back of the court, own kitchenette and shower. Single occupant.',
         '14 Klipfontein Road, Glenhaven', 'Cape Town', 1, 1, 1, 26, 4200, 4200, 6,
         CURRENT_DATE, 'draft'
  WHERE NOT EXISTS (SELECT 1 FROM listings.listing WHERE title = 'Room 4, Klipfontein Court')
  RETURNING id INTO u4;
  SELECT id INTO u4 FROM listings.listing WHERE title = 'Room 4, Klipfontein Court';

  -- 3 blocks. Flat 1's occupied range is the one the advertised date contradicts; Flat 3's is the
  -- November range that must disappear from a November search; Flat 2's owner-use starts after its
  -- advertised date, which is the case that must NOT move the published promise.
  INSERT INTO listings.listing_block (listing_id, starts_on, ends_on, reason, note, created_by)
  SELECT * FROM (VALUES
    (u1, DATE '2026-10-01', DATE '2027-01-31', 'occupied',   'Current tenant on a lease that runs to the end of January.', ll_id),
    (u3, DATE '2026-11-01', DATE '2026-11-30', 'renovation', 'Whole flat being repainted and the bathroom redone.',         ll_id),
    (u2, DATE '2026-12-20', DATE '2027-01-05', 'owner_use',  'Family visiting over the festive period.',                   ll_id)
  ) AS v(listing_id, starts_on, ends_on, reason, note, created_by)
  WHERE NOT EXISTS (SELECT 1 FROM listings.listing_block b
                    WHERE b.listing_id = v.listing_id AND b.starts_on = v.starts_on AND b.ends_on = v.ends_on);

  -- 2 pending applications. Flat 1's asks for a move-in date that sits inside that flat's own
  -- occupied block, which is the case the calendar must answer with 409 block_conflicts_application.
  INSERT INTO applications.application (listing_id, applicant_id, status, message, move_in_date,
                                        occupants, monthly_income, employment)
  SELECT * FROM (VALUES
    (u1, sk_id, 'pending', 'Working at the Groote Schuur nursing scheme, sole occupant plus my sister.', DATE '2026-11-15', 2, 14800, 'permanent'),
    (u3, sk_id, 'pending', 'Final-year student, looking for a place ready before the November exam block.', DATE '2026-12-05', 1,  6500, 'part-time')
  ) AS v(listing_id, applicant_id, status, message, move_in_date, occupants, monthly_income, employment)
  WHERE NOT EXISTS (SELECT 1 FROM applications.application a
                    WHERE a.listing_id = v.listing_id AND a.applicant_id = v.applicant_id);

  RAISE NOTICE 'landlord fixture: property % / units % % % %', pid, u1, u2, u3, u4;
END $$;
