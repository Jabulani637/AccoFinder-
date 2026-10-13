-- AccoFinder demo content (run AFTER account service seeds users). Uses account.users by email.
-- Inserts: live listings, one submitted (for staff queue), one draft, one pending application, status history, events.
\set ON_ERROR_STOP on
SET search_path TO listings;

DO $$
DECLARE
  ll_id BIGINT; sk_id BIGINT; t_apt INT; t_studio INT; t_th INT; t_hostel INT; t_bung INT; t_rooming INT;
  l1 BIGINT; l2 BIGINT; l3 BIGINT; l4 BIGINT; l5 BIGINT; l6 BIGINT;
BEGIN
  SELECT id INTO ll_id FROM account.users WHERE email='landlord@accofinder.local';
  SELECT id INTO sk_id FROM account.users WHERE email='seeker@accofinder.local';
  IF ll_id IS NULL OR sk_id IS NULL THEN RAISE EXCEPTION 'seed users first (php src/Console.php seed-admins in services/account)'; END IF;

  SELECT id INTO t_apt    FROM taxonomy_type WHERE slug='apartment';
  SELECT id INTO t_studio FROM taxonomy_type WHERE slug='studio';
  SELECT id INTO t_th     FROM taxonomy_type WHERE slug='townhouse';
  SELECT id INTO t_hostel FROM taxonomy_type WHERE slug='hostel';
  SELECT id INTO t_bung   FROM taxonomy_type WHERE slug='bungalow';
  SELECT id INTO t_rooming FROM taxonomy_type WHERE slug='rooming-house';

  -- lat/lng are the real rooftops of the seeded addresses: the Find page's map panel
  -- plots these, so a pin on it is a place that exists at that coordinate.
  INSERT INTO listing (landlord_id,type_id,title,description,address,city,capacity,rooms,bathrooms,area_sqm,rent_zar,deposit_zar,min_lease_months,available_from,status,lat,lng)
  VALUES (ll_id,t_apt,'Sunrise 2-bed apartment, Wynberg','Bright second-floor apartment with mountain views, secure parking and 24h gate. Close to Wynberg station and the CBD shuttle route.','12 Ravensworth Rd, Wynberg','Cape Town',4,2,1,78,8500,8500,6,'2026-10-01','live',-33.9886,18.4611) RETURNING id INTO l1;
  INSERT INTO listing (landlord_id,type_id,title,description,address,city,capacity,rooms,bathrooms,area_sqm,rent_zar,deposit_zar,min_lease_months,available_from,status,lat,lng)
  VALUES (ll_id,t_studio,'Garden studio behind family home','Private garden studio with own entrance, small kitchenette and borehole water. Perfect for a single person or student.','7 Alrobe St, Claremont','Cape Town',1,1,1,28,5200,5200,6,'2026-09-25','live',-33.9850,18.4730) RETURNING id INTO l2;
  INSERT INTO listing (landlord_id,type_id,title,description,address,city,capacity,rooms,bathrooms,area_sqm,rent_zar,deposit_zar,min_lease_months,available_from,status,lat,lng)
  VALUES (ll_id,t_th,'Townhouse near Century City','3-bedroom duplex townhouse in a small complex with pool and pets allowed. Load-shedding proof (inverter + solar).','Boland St, Cape Town','Cape Town',6,3,2,142,16500,16500,12,'2026-11-01','live',-33.9205,18.4245) RETURNING id INTO l3;
  INSERT INTO listing (landlord_id,type_id,title,description,address,city,capacity,rooms,bathrooms,area_sqm,rent_zar,deposit_zar,min_lease_months,available_from,status,lat,lng)
  VALUES (ll_id,t_hostel,'Security room, long-term hostel beds','Managed long-term rooms in a secure hostel 5 min from Grand Parade. Shared kitchen, weekly cleaning, water & electricity included.','56 Long St, CBD','Cape Town',2,1,1,16,2800,1400,3,'2026-09-20','live',-33.9248,18.4240) RETURNING id INTO l4;
  INSERT INTO listing (landlord_id,type_id,title,description,address,city,capacity,rooms,bathrooms,area_sqm,rent_zar,deposit_zar,min_lease_months,available_from,status,lat,lng)
  VALUES (ll_id,t_bung,'Freestanding bungalow, Elsburg','Quiet 2-bed bungalow on a big erf, own yard, geyser newly replaced. Month-to-month after 6 months.','119 Kerk Ave, Springs','East Rand',4,2,1,95,6800,6800,6,'2026-10-15','submitted',-26.2325,28.4350) RETURNING id INTO l5;
  INSERT INTO listing (landlord_id,type_id,title,description,address,city,capacity,rooms,bathrooms,area_sqm,rent_zar,deposit_zar,min_lease_months,available_from,status,lat,lng)
  VALUES (ll_id,t_rooming,'Main-room rental, Bellville','Spacious main room with en-suite bathroom in a share-house style home, 2 students max.','14 Rink Street, Bellville','Cape Town',2,1,1,30,4300,4300,6,'2026-10-01','draft',-33.8888,18.6444) RETURNING id INTO l6;

  -- The suburb on its own: `address` keeps the street, which a seeker only learns from the
  -- landlord after the first message, and the card prints "Wynberg, Cape Town".
  UPDATE listing SET suburb='Wynberg'    WHERE id=l1;
  UPDATE listing SET suburb='Claremont'  WHERE id=l2;
  UPDATE listing SET suburb='Century City' WHERE id=l3;
  UPDATE listing SET suburb='CBD'        WHERE id=l4;
  UPDATE listing SET suburb='Springs'    WHERE id=l5;
  UPDATE listing SET suburb='Bellville'  WHERE id=l6;

  INSERT INTO listing_amenity SELECT l1, id FROM amenity WHERE slug IN ('wifi','parking','security','stove','fridge','geyser') ON CONFLICT DO NOTHING;
  INSERT INTO listing_amenity SELECT l2, id FROM amenity WHERE slug IN ('wifi','own_entrance','garden','dsm') ON CONFLICT DO NOTHING;
  INSERT INTO listing_amenity SELECT l3, id FROM amenity WHERE slug IN ('parking','garden','pets','stove','fridge','aircon','security') ON CONFLICT DO NOTHING;
  INSERT INTO listing_amenity SELECT l4, id FROM amenity WHERE slug IN ('wifi','security','water','stove') ON CONFLICT DO NOTHING;
  INSERT INTO listing_amenity SELECT l5, id FROM amenity WHERE slug IN ('garden','parking','geyser','bakkies_share') ON CONFLICT DO NOTHING;

  INSERT INTO status_history (listing_id,from_status,to_status,by_user_id) VALUES
    (l1,'draft','submitted',ll_id),(l1,'submitted','live',NULL),
    (l2,'draft','submitted',ll_id),(l2,'submitted','live',NULL),
    (l3,'draft','submitted',ll_id),(l3,'submitted','live',NULL),
    (l4,'draft','submitted',ll_id),(l4,'submitted','live',NULL),
    (l5,'draft','submitted',ll_id);

  SET search_path TO applications;
  INSERT INTO application (listing_id,applicant_id,status,message,move_in_date,occupants,employment,monthly_income)
  VALUES (l4,sk_id,'pending','Working as a care assistant at Groote Schuur, quiet and clean, can pay deposit in two instalments.','2026-10-01',1,'Care assistant',5400)
  ON CONFLICT (listing_id,applicant_id) DO NOTHING;

  INSERT INTO platform.events (type,actor,payload)
  VALUES ('listing.status.changed','seed','{"to":"live","count":4}');
END $$;

SELECT 'demo listings: '||count(*) FROM listings.listing;
