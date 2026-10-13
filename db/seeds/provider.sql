-- AccoFinder service provider fixture (run AFTER db/seeds/landlord.sql, and after
-- `php src/Console.php seed-admins` in services/account has created the users).
--
-- This is the row set every acceptance check in
-- PROJECT-DESIGN/AccoFinder-provider-design-package is written against, so "it works" means the
-- same thing to whoever runs it. One idempotent DO block: run it twice and the second run
-- inserts nothing.
--
-- The business, bio, trades and service areas are the same words the clickable prototype shows
-- (6-prototype/accofinder-provider-prototype.html), so a screenshot of the desk and a screenshot
-- of the design are describing one company.
--
-- Two things this seed deliberately does NOT do:
--   * It does not create a second provider account for the directory to rank. `provider_profile
--     .user_id` is a foreign key into `account.users`, which belongs to services/account, and this
--     file has no business inserting identity rows. So on a fresh database the directory (V6) has
--     one row: this provider. Peers are a fixture-account question, not a seed question.
--   * It does not fake an unreachable listing. `service_request.listing_id` carries a foreign key,
--     so there is no way to point a job at a listing that does not exist — the degraded bands
--     ('unknown_listing', 'unavailable') are produced at runtime by which neighbour is answering,
--     not by a row. The job on Room 4 is here because that unit is 'draft', i.e. a provider is
--     being sent to a property no seeker can see yet, which is a real case V3 has to display.
--
-- `verification` is set to 'verified' here. In production only staff's internal route writes that
-- column (services/provider/src/core/Router.js:101); a seed that left it 'unverified' would produce
-- a provider who can sign in but can never be assigned, i.e. a desk with nothing on it.

DO $$
DECLARE
  pv_id   BIGINT;
  ll_id   BIGINT;
  sk_id   BIGINT;
  u1      BIGINT;
  u2      BIGINT;
  u3      BIGINT;
  u4      BIGINT;
  c_plumb INT;
  c_gas   INT;
  c_water INT;
  c_elec  INT;
  c_lock  INT;
  r_open  BIGINT;
  r_active BIGINT;
  r_second BIGINT;
  r_done  BIGINT;
  r_conf1 BIGINT;
  r_conf2 BIGINT;
  r_back  BIGINT;
  r_market BIGINT;
  r_draft BIGINT;
BEGIN
  SELECT id INTO pv_id FROM account.users WHERE email = 'provider@accofinder.local';
  SELECT id INTO ll_id FROM account.users WHERE email = 'landlord@accofinder.local';
  SELECT id INTO sk_id FROM account.users WHERE email = 'seeker@accofinder.local';
  IF pv_id IS NULL THEN
    RAISE EXCEPTION 'no provider user: run `php src/Console.php seed-admins` in services/account first';
  END IF;
  IF ll_id IS NULL OR sk_id IS NULL THEN
    RAISE EXCEPTION 'no landlord/seeker user: run `php src/Console.php seed-admins` in services/account first';
  END IF;

  SELECT id INTO u1 FROM listings.listing WHERE title = 'Flat 1, Klipfontein Court';
  SELECT id INTO u2 FROM listings.listing WHERE title = 'Flat 2, Klipfontein Court';
  SELECT id INTO u3 FROM listings.listing WHERE title = 'Flat 3, Klipfontein Court';
  SELECT id INTO u4 FROM listings.listing WHERE title = 'Room 4, Klipfontein Court';
  IF u1 IS NULL OR u2 IS NULL OR u3 IS NULL OR u4 IS NULL THEN
    RAISE EXCEPTION 'no Klipfontein Court units: run `node tools/db-apply.js --schema listings,applications --seed` first';
  END IF;

  SELECT id INTO c_plumb  FROM maintenance.service_category WHERE slug = 'plumbing';
  SELECT id INTO c_gas    FROM maintenance.service_category WHERE slug = 'gas';
  SELECT id INTO c_water  FROM maintenance.service_category WHERE slug = 'water';
  SELECT id INTO c_elec   FROM maintenance.service_category WHERE slug = 'electrical';
  SELECT id INTO c_lock   FROM maintenance.service_category WHERE slug = 'locksmith';

  -- The business. Three trades, four areas, phone published, available, verified — every one of
  -- those five flags is what a screen in the package is checking (discoverability needs
  -- business + >=1 trade + >=1 area, ProfileService.js:66; the risky-trade checklist is computed
  -- from trades containing gas/electrical/water/hvac, R10).
  INSERT INTO maintenance.provider_profile
    (user_id, business_name, trades, service_areas, bio, phone_public, available, verification)
  SELECT pv_id,
         'Bhanze Plumbing & Gas',
         ARRAY[c_plumb, c_gas, c_water],
         ARRAY['Goodwood', 'Kuils River', 'Claremont', 'Glenhaven'],
         'Twelve years on geysers, bores and burst pipes. I carry a pressure tester and a phone camera.',
         '+27 82 115 0044',
         true,
         'verified'
  WHERE NOT EXISTS (SELECT 1 FROM maintenance.provider_profile WHERE user_id = pv_id);

  -- ---------------------------------------------------------------- jobs, one per lane
  -- The statuses are not decoration. Each lane the desk counts (ProviderRepo.stateCounts:109-124)
  -- needs a row it can count, and each row carries the timestamps its own screen prints.

  -- open / assigned, emergency: sorts above everything else on V1 and V2 (JobRepo.js:45,66).
  INSERT INTO maintenance.service_request
    (listing_id, tenant_id, landlord_id, category_id, title, description, urgency, status,
     landlord_note, decided_at, provider_id, assigned_at, quote_zar, scheduled_for, created_at)
  SELECT u1, sk_id, ll_id, c_water,
         'Geyser drips from the pressure-relief valve',
         'Steady drip into the drip tray since Sunday, water is still hot. Tray is full by morning.',
         'emergency', 'assigned',
         'Safe to work around the tenant, they are at work until 17:00.',
         now() - interval '1 day',
         pv_id, now() - interval '4 hours', 1850.00, CURRENT_DATE + 1,
         now() - interval '1 day'
  WHERE NOT EXISTS (SELECT 1 FROM maintenance.service_request WHERE title = 'Geyser drips from the pressure-relief valve')
  RETURNING id INTO r_open;
  -- Each job id is re-read after its insert. `RETURNING id INTO` on a statement that inserts
  -- nothing — which is exactly what the second run of this file is — leaves the variable NULL, and
  -- the history block underneath would then fail on request_id NOT NULL. Same reason landlord.sql
  -- re-selects each unit id.
  SELECT id INTO r_open FROM maintenance.service_request WHERE title = 'Geyser drips from the pressure-relief valve';

  -- active / in_progress: started_at is set, scheduled_for is today, the quote is the provider's.
  INSERT INTO maintenance.service_request
    (listing_id, tenant_id, landlord_id, category_id, title, description, urgency, status,
     landlord_note, decided_at, provider_id, assigned_at, quote_zar, scheduled_for, started_at,
     created_at)
  SELECT u1, sk_id, ll_id, c_plumb,
         'Kitchen tap drips into a full sink',
         'Cold side washer, I think. The sink fills and then drains slowly as well.',
         'standard', 'in_progress',
         'Tenant is home all day.',
         now() - interval '6 days',
         pv_id, now() - interval '5 days', 780.00, CURRENT_DATE, now() - interval '3 hours',
         now() - interval '6 days'
  WHERE NOT EXISTS (SELECT 1 FROM maintenance.service_request WHERE title = 'Kitchen tap drips into a full sink')
  RETURNING id INTO r_active;
  SELECT id INTO r_active FROM maintenance.service_request WHERE title = 'Kitchen tap drips into a full sink';

  -- open / assigned, second row so the lane is not a single item.
  INSERT INTO maintenance.service_request
    (listing_id, tenant_id, landlord_id, category_id, title, description, urgency, status,
     landlord_note, decided_at, provider_id, assigned_at, quote_zar, scheduled_for, created_at)
  SELECT u2, sk_id, ll_id, c_elec,
         'Half the sockets in the lounge are dead',
         'Trip the breaker and it comes back, but the lounge ring main stays off. Two sockets still work.',
         'standard', 'assigned',
         'Sparking stopped after I turned the lounge off at the board.',
         now() - interval '2 days',
         pv_id, now() - interval '90 minutes', NULL, NULL,
         now() - interval '2 days'
  WHERE NOT EXISTS (SELECT 1 FROM maintenance.service_request WHERE title = 'Half the sockets in the lounge are dead')
  RETURNING id INTO r_second;
  SELECT id INTO r_second FROM maintenance.service_request WHERE title = 'Half the sockets in the lounge are dead';

  -- done / completed: the landlord has not confirmed it, so V1 counts it in awaiting_confirm and
  -- R5 still allows photos here.
  INSERT INTO maintenance.service_request
    (listing_id, tenant_id, landlord_id, category_id, title, description, urgency, status,
     landlord_note, decided_at, provider_id, assigned_at, quote_zar, scheduled_for, started_at,
     completed_at, completion_notes, created_at)
  SELECT u1, sk_id, ll_id, c_plumb,
         'Burst pipe behind the kitchen wall',
         'Water coming through the plaster above the sink cabinet since last night, meter running.',
         'emergency', 'completed',
         'Shut the water off at the mains, please do it today.',
         now() - interval '8 days',
         pv_id, now() - interval '7 days', 2400.00, CURRENT_DATE - 2,
         now() - interval '2 days', now() - interval '6 hours',
         'Cut out 400mm of damaged copper back to clean pipe, new couplings, pressure tested at 6 bar for ten minutes. Plaster repair is a job for a builder, not me.',
         now() - interval '8 days'
  WHERE NOT EXISTS (SELECT 1 FROM maintenance.service_request WHERE title = 'Burst pipe behind the kitchen wall')
  RETURNING id INTO r_done;
  SELECT id INTO r_done FROM maintenance.service_request WHERE title = 'Burst pipe behind the kitchen wall';

  -- closed / confirmed with a rating — the aggregate the directory ranks on (R11).
  INSERT INTO maintenance.service_request
    (listing_id, tenant_id, landlord_id, category_id, title, description, urgency, status,
     landlord_note, decided_at, provider_id, assigned_at, quote_zar, scheduled_for, started_at,
     completed_at, completion_notes, confirmed_at, rating, created_at)
  SELECT u2, sk_id, ll_id, c_gas,
         'Gas hob cuts the supply every night',
         'The valve trips about an hour after the hob is used. Smells of gas near the wall.',
         'emergency', 'confirmed',
         'Do not let the tenant use the hob until this is looked at.',
         now() - interval '20 days',
         pv_id, now() - interval '19 days', 1650.00, CURRENT_DATE - 17,
         now() - interval '17 days', now() - interval '17 days',
         'Replaced the faulty solenoid on the meter and leak-tested every joint with foam. Nothing to report — no leak now.',
         now() - interval '4 days', 5,
         now() - interval '20 days'
  WHERE NOT EXISTS (SELECT 1 FROM maintenance.service_request WHERE title = 'Gas hob cuts the supply every night')
  RETURNING id INTO r_conf1;
  SELECT id INTO r_conf1 FROM maintenance.service_request WHERE title = 'Gas hob cuts the supply every night';

  INSERT INTO maintenance.service_request
    (listing_id, tenant_id, landlord_id, category_id, title, description, urgency, status,
     landlord_note, decided_at, provider_id, assigned_at, quote_zar, scheduled_for, started_at,
     completed_at, completion_notes, confirmed_at, rating, created_at)
  SELECT u3, sk_id, ll_id, c_water,
         'Outside drain backs up when it rains',
         'Water comes back up through the manhole near the side gate after any heavy rain.',
         'flexible', 'confirmed',
         'Not urgent unless it floods the passage.',
         now() - interval '40 days',
         pv_id, now() - interval '38 days', 980.00, CURRENT_DATE - 34,
         now() - interval '34 days', now() - interval '34 days',
         'Rodded 12 metres of the run and pulled out roots and silt. Advised the building to line the section nearest the tree.',
         now() - interval '18 days', 4,
         now() - interval '40 days'
  WHERE NOT EXISTS (SELECT 1 FROM maintenance.service_request WHERE title = 'Outside drain backs up when it rains')
  RETURNING id INTO r_conf2;
  SELECT id INTO r_conf2 FROM maintenance.service_request WHERE title = 'Outside drain backs up when it rains';

  -- R15 / B1: the hand-back. `assigned:approved` clears provider_id (RequestTransition.js:82-84),
  -- so the row is invisible to every WHERE provider_id = $me read on this desk. The only thing that
  -- still remembers it is this history row, and the returned lane selects on its by_user_id.
  INSERT INTO maintenance.service_request
    (listing_id, tenant_id, landlord_id, category_id, title, description, urgency, status,
     landlord_note, decided_at, provider_id, created_at, updated_at)
  SELECT u3, sk_id, ll_id, c_plumb,
         'Bathroom riser sweats condensation down the wall',
         'Cold water riser running the outside wall is wet to the touch and the paint is lifting.',
         'standard', 'approved',
         'Quoted 900 to sleeve it, approved.',
         now() - interval '9 days',
         NULL,
         now() - interval '9 days', now() - interval '8 days'
  WHERE NOT EXISTS (SELECT 1 FROM maintenance.service_request WHERE title = 'Bathroom riser sweats condensation down the wall')
  RETURNING id INTO r_back;
  SELECT id INTO r_back FROM maintenance.service_request WHERE title = 'Bathroom riser sweats condensation down the wall';

  -- approved and never placed: what the landlord sees in their own portal, and what the desk must
  -- NOT show (it has no provider_id, so it is nobody's job yet).
  INSERT INTO maintenance.service_request
    (listing_id, tenant_id, landlord_id, category_id, title, description, urgency, status,
     landlord_note, decided_at, created_at)
  SELECT u1, sk_id, ll_id, c_lock,
         'Front gate intercom does not release',
         'Press the button, hear the buzzer, gate still locked. Have to walk down every time.',
         'standard', 'approved',
         'Approved — find me a locksmith and tell me the price first.',
         now() - interval '3 days',
         now() - interval '3 days'
  WHERE NOT EXISTS (SELECT 1 FROM maintenance.service_request WHERE title = 'Front gate intercom does not release')
  RETURNING id INTO r_market;
  SELECT id INTO r_market FROM maintenance.service_request WHERE title = 'Front gate intercom does not release';

  -- The draft unit. A provider can be sent to a property no seeker has ever seen; V3 has to show
  -- the address it was given and not pretend a published listing stands behind it.
  INSERT INTO maintenance.service_request
    (listing_id, tenant_id, landlord_id, category_id, title, description, urgency, status,
     landlord_note, decided_at, provider_id, assigned_at, quote_zar, scheduled_for, created_at)
  SELECT u4, sk_id, ll_id, c_plumb,
         'Studio kitchenette has no hot water',
         'Tap runs cold only. The geysers in the main building are fine, so it is this line.',
         'standard', 'assigned',
         'Unit is not advertised yet, tenant moved in early.',
         now() - interval '4 days',
         pv_id, now() - interval '2 days', 650.00, CURRENT_DATE + 3,
         now() - interval '4 days'
  WHERE NOT EXISTS (SELECT 1 FROM maintenance.service_request WHERE title = 'Studio kitchenette has no hot water')
  RETURNING id INTO r_draft;
  SELECT id INTO r_draft FROM maintenance.service_request WHERE title = 'Studio kitchenette has no hot water';

  -- ---------------------------------------------------------------- history
  -- Written by whoever actually moved the row, because the returned lane and the timeline both read
  -- by_user_id. One row per transition above; the hand-back is the row R15 needs.
  INSERT INTO maintenance.request_status_history (request_id, from_status, to_status, note, by_user_id, at)
  SELECT * FROM (VALUES
    (r_open,   'pending',  'approved',   'Approved, water is off at the mains in the cupboard.', ll_id,  now() - interval '1 day'),
    (r_open,   'approved', 'assigned',   'Bhanze answered the directory listing same hour.',      ll_id,  now() - interval '4 hours'),
    (r_active, 'pending',  'approved',   'Approved.',                                             ll_id,  now() - interval '6 days'),
    (r_active, 'approved', 'assigned',   NULL,                                                    ll_id,  now() - interval '5 days'),
    (r_active, 'assigned', 'in_progress', NULL,                                                   pv_id,  now() - interval '3 hours'),
    (r_second, 'pending',  'approved',   'Approved.',                                             ll_id,  now() - interval '2 days'),
    (r_second, 'approved', 'assigned',   NULL,                                                    ll_id,  now() - interval '90 minutes'),
    (r_done,   'pending',  'approved',   'Emergency, approved without a quote.',                  ll_id,  now() - interval '8 days'),
    (r_done,   'approved', 'assigned',   'Only Bhanze had a van free that day.',                   ll_id,  now() - interval '7 days'),
    (r_done,   'assigned', 'in_progress', NULL,                                                   pv_id,  now() - interval '2 days'),
    (r_done,   'in_progress', 'completed', 'Cut out and re-coupled, pressure tested.',             pv_id,  now() - interval '6 hours'),
    (r_conf1,  'pending',  'approved',   'Approved.',                                             ll_id,  now() - interval '20 days'),
    (r_conf1,  'approved', 'assigned',   NULL,                                                    ll_id,  now() - interval '19 days'),
    (r_conf1,  'assigned', 'in_progress', NULL,                                                   pv_id,  now() - interval '17 days'),
    (r_conf1,  'in_progress', 'completed', 'Solenoid replaced, leak tested.',                      pv_id,  now() - interval '17 days'),
    (r_conf1,  'completed', 'confirmed',  'Tenant says the smell is gone. Good job.',               ll_id,  now() - interval '4 days'),
    (r_conf2,  'pending',  'approved',   'Approved.',                                             ll_id,  now() - interval '40 days'),
    (r_conf2,  'approved', 'assigned',   NULL,                                                    ll_id,  now() - interval '38 days'),
    (r_conf2,  'assigned', 'in_progress', NULL,                                                   pv_id,  now() - interval '34 days'),
    (r_conf2,  'in_progress', 'completed', 'Rodded the run.',                                      pv_id,  now() - interval '34 days'),
    (r_conf2,  'completed', 'confirmed',  'Dry since, no more backing up.',                         ll_id,  now() - interval '18 days'),
    (r_back,   'pending',  'approved',   'Approved, quoted 900.',                                  ll_id,  now() - interval '9 days'),
    (r_back,   'approved', 'assigned',   NULL,                                                     ll_id,  now() - interval '8 days' + interval '20 minutes'),
    (r_back,   'assigned', 'approved',   'Fully booked until the 30th, do not wait on me.',        pv_id,  now() - interval '8 days'),
    (r_market, 'pending',  'approved',   'Approved, looking for a locksmith.',                     ll_id,  now() - interval '3 days'),
    (r_draft,  'pending',  'approved',   'Approved.',                                              ll_id,  now() - interval '4 days'),
    (r_draft,  'approved', 'assigned',   NULL,                                                     ll_id,  now() - interval '2 days')
  ) AS v(request_id, from_status, to_status, note, by_user_id, at)
  -- Matched on the transition itself, not on its timestamp: `at` is `now() - interval ...`, so it
  -- is a different instant on every run, and a guard that included it would let the second run
  -- insert a second copy of every step.
  WHERE NOT EXISTS (SELECT 1 FROM maintenance.request_status_history h
                    WHERE h.request_id = v.request_id AND h.from_status = v.from_status
                      AND h.to_status = v.to_status);

  RAISE NOTICE 'provider fixture: profile % / jobs open % % draft % active % waiting % closed % % returned % unplaced %',
    pv_id, r_open, r_second, r_draft, r_active, r_done, r_conf1, r_conf2, r_back, r_market;
END $$;
