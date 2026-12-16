-- AccoFinder · accommodation operations portal (ops.accofinder.test), 2026-11-29
--
-- What this file is: the `ops` schema that a guesthouse/hostel owner, their manager and their
-- housekeepers work in — front-desk bookings, the legal guest register, folios and receipts,
-- the housekeeping board, the maintenance log, the compliance document vault and the daily
-- cash-up. It also widens `account.users.role` by the two identities that work here
-- (`manager`, `housekeeper`), which are invitation-only and never offered on the sign-up form.
--
-- Deliberate shape decisions:
--   * A room IS a listing (db/schema.sql:552, "a listing is one rentable unit"). `booking` and
--     `housekeeping` point at `listings.listing`, so the owner creates the rooms once, in the
--     landlord portal he already knows, and the ops desk books them without a second inventory.
--   * Property-scoped staff live in `ops.member`, one row per person per property, created by an
--     invite and activated when the invitee sets a password. `user_id` is NULL until then, so the
--     invite can exist before the account does.
--   * Room charges are NOT rows: they are nights x nightly_rate on the booking. `folio_line`
--     holds the extras, meals and damages a desk adds, and `payment` holds money received, so a
--     balance is always `room + extras - payments` computed in one place.
--   * Every statement is IF [NOT] EXISTS-tolerant; the file grants for itself (tools/db-apply.js
--     --file applies nothing else), and db/schema.sql carries the identical shape for a fresh
--     install.

BEGIN;

-- ── 1 · the two identities that work a property ──────────────────────────────────────────────
-- account.users.role is a CHECK list, not an enum, so widening it is a constraint swap. The
-- default name for an inline CHECK is <table>_<column>_check; the DO block finds it by shape
-- rather than trusting the name, so a hand-named constraint from an older migration still
-- matches.
DO $$
DECLARE
  conname_found TEXT;
BEGIN
  SELECT c.conname INTO conname_found
  FROM pg_constraint c
  JOIN pg_class t ON t.oid = c.conrelid
  JOIN pg_namespace n ON n.oid = t.relnamespace
  WHERE n.nspname = 'account' AND t.relname = 'users' AND c.contype = 'c'
    AND pg_get_constraintdef(c.oid) LIKE '%role%seeker%landlord%';
  IF conname_found IS NOT NULL THEN
    EXECUTE format('ALTER TABLE account.users DROP CONSTRAINT %I', conname_found);
  END IF;
END $$;

ALTER TABLE account.users
  ADD CONSTRAINT users_role_check
  CHECK (role IN ('seeker','landlord','provider','staff','admin','manager','housekeeper'));

-- ── 2 · the ops schema ──────────────────────────────────────────────────────────────────────
CREATE SCHEMA IF NOT EXISTS ops;

-- One person, one property, one role. The owner (landlord) needs no row: he reaches every
-- property he owns by `listings.property.landlord_id`. A member row grants a manager or
-- housekeeper access to exactly one building, which is why the unique key is (property, email).
CREATE TABLE IF NOT EXISTS ops.member (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  landlord_id  BIGINT NOT NULL REFERENCES account.users(id),
  property_id  BIGINT NOT NULL REFERENCES listings.property(id) ON DELETE CASCADE,
  user_id      BIGINT REFERENCES account.users(id),
  email        TEXT NOT NULL,
  full_name    TEXT NOT NULL DEFAULT '',
  role         TEXT NOT NULL CHECK (role IN ('admin','manager','housekeeper')),
  status       TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited','active','revoked')),
  token        TEXT UNIQUE,
  invited_by   BIGINT REFERENCES account.users(id),
  invited_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  accepted_at  TIMESTAMPTZ,
  UNIQUE (property_id, email)
);
CREATE INDEX IF NOT EXISTS member_user_idx ON ops.member (user_id);
CREATE INDEX IF NOT EXISTS member_landlord_idx ON ops.member (landlord_id);

-- The legal guest register: what a check-in form records about the person, kept once per guest
-- so a repeat visitor is one row and their history is the bookings that point here.
CREATE TABLE IF NOT EXISTS ops.guest (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  landlord_id  BIGINT NOT NULL REFERENCES account.users(id),
  property_id  BIGINT NOT NULL REFERENCES listings.property(id) ON DELETE CASCADE,
  full_name    TEXT NOT NULL,
  id_type      TEXT NOT NULL DEFAULT 'sa_id' CHECK (id_type IN ('sa_id','passport','other')),
  id_number    TEXT NOT NULL DEFAULT '',
  phone        TEXT NOT NULL DEFAULT '',
  email        TEXT NOT NULL DEFAULT '',
  vehicle_reg  TEXT NOT NULL DEFAULT '',
  notes        TEXT NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS guest_property_idx ON ops.guest (property_id, lower(full_name));

-- A reservation from enquiry to check-out. `ref` is the number a guest quotes on the phone and
-- the desk writes on the receipt; it is derived from the id so it can never disagree with it.
CREATE TABLE IF NOT EXISTS ops.booking (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ref             TEXT GENERATED ALWAYS AS ('AFB-' || lpad(id::text, 6, '0')) STORED,
  landlord_id     BIGINT NOT NULL REFERENCES account.users(id),
  property_id     BIGINT NOT NULL REFERENCES listings.property(id) ON DELETE CASCADE,
  room_listing_id BIGINT REFERENCES listings.listing(id) ON DELETE SET NULL,
  guest_id        BIGINT NOT NULL REFERENCES ops.guest(id),
  check_in        DATE NOT NULL,
  check_out       DATE NOT NULL,
  guests          INT NOT NULL DEFAULT 1 CHECK (guests > 0),
  nightly_rate    NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (nightly_rate >= 0),
  status          TEXT NOT NULL DEFAULT 'confirmed'
                  CHECK (status IN ('enquiry','confirmed','checked_in','checked_out','cancelled','no_show')),
  source          TEXT NOT NULL DEFAULT 'phone',
  notes           TEXT NOT NULL DEFAULT '',
  created_by      BIGINT REFERENCES account.users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  confirmed_at    TIMESTAMPTZ,
  checked_in_at   TIMESTAMPTZ,
  checked_out_at  TIMESTAMPTZ,
  cancelled_at    TIMESTAMPTZ,
  cancel_reason   TEXT,
  CHECK (check_out > check_in)
);
CREATE INDEX IF NOT EXISTS booking_property_idx ON ops.booking (property_id, check_in);
CREATE INDEX IF NOT EXISTS booking_status_idx ON ops.booking (property_id, status);

-- Extras on a folio. Room nights are computed, never stored; a discount is a negative amount.
CREATE TABLE IF NOT EXISTS ops.folio_line (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  booking_id  BIGINT NOT NULL REFERENCES ops.booking(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('extra','meal','damage','discount')),
  description TEXT NOT NULL,
  amount      NUMERIC(12,2) NOT NULL,
  added_by    BIGINT REFERENCES account.users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS folio_booking_idx ON ops.folio_line (booking_id);

-- Every rand received, with the day it was taken, so the cash-up sheet and the receipt both
-- read the same rows. A refund is its own kind rather than a negative payment.
CREATE TABLE IF NOT EXISTS ops.payment (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  booking_id  BIGINT NOT NULL REFERENCES ops.booking(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL DEFAULT 'deposit' CHECK (kind IN ('deposit','balance','refund')),
  amount      NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  method      TEXT NOT NULL DEFAULT 'cash' CHECK (method IN ('cash','card','eft','other')),
  reference   TEXT NOT NULL DEFAULT '',
  received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  received_by BIGINT REFERENCES account.users(id),
  notes       TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS payment_booking_idx ON ops.payment (booking_id);
CREATE INDEX IF NOT EXISTS payment_received_idx ON ops.payment (received_at);

-- One row per room per day. Absence means "nobody has touched it today", which the board shows
-- as `to_clean`; a row exists once a housekeeper or the manager says anything about that room.
CREATE TABLE IF NOT EXISTS ops.housekeeping (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  property_id BIGINT NOT NULL REFERENCES listings.property(id) ON DELETE CASCADE,
  listing_id BIGINT NOT NULL REFERENCES listings.listing(id) ON DELETE CASCADE,
  on_date    DATE NOT NULL DEFAULT CURRENT_DATE,
  state      TEXT NOT NULL DEFAULT 'to_clean'
             CHECK (state IN ('to_clean','cleaning','inspected','ready')),
  notes      TEXT NOT NULL DEFAULT '',
  updated_by BIGINT REFERENCES account.users(id),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (listing_id, on_date)
);
CREATE INDEX IF NOT EXISTS housekeeping_date_idx ON ops.housekeeping (property_id, on_date);

-- Linen, toiletries, cleaning supplies: a running count with a reorder floor.
CREATE TABLE IF NOT EXISTS ops.supply (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  property_id BIGINT NOT NULL REFERENCES listings.property(id) ON DELETE CASCADE,
  item        TEXT NOT NULL,
  qty         INT NOT NULL DEFAULT 0,
  min_qty     INT NOT NULL DEFAULT 0,
  updated_by  BIGINT REFERENCES account.users(id),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (property_id, item)
);

CREATE TABLE IF NOT EXISTS ops.lost_property (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  property_id     BIGINT NOT NULL REFERENCES listings.property(id) ON DELETE CASCADE,
  room_listing_id BIGINT REFERENCES listings.listing(id) ON DELETE SET NULL,
  found_on        DATE NOT NULL DEFAULT CURRENT_DATE,
  description     TEXT NOT NULL,
  held_by         TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'stored' CHECK (status IN ('stored','returned','disposed')),
  notes           TEXT NOT NULL DEFAULT '',
  created_by      BIGINT REFERENCES account.users(id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The maintenance log: anything the desk or a housekeeper reports, with what it cost to fix.
CREATE TABLE IF NOT EXISTS ops.fault (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  property_id     BIGINT NOT NULL REFERENCES listings.property(id) ON DELETE CASCADE,
  room_listing_id BIGINT REFERENCES listings.listing(id) ON DELETE SET NULL,
  title           TEXT NOT NULL,
  detail          TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','in_progress','fixed')),
  cost            NUMERIC(12,2) NOT NULL DEFAULT 0,
  reported_by     BIGINT REFERENCES account.users(id),
  opened_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at       TIMESTAMPTZ,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS fault_property_idx ON ops.fault (property_id, status);

-- Compliance and staff paperwork: the certificate is a stored file plus the facts that make it
-- findable — what it is, who issued it, and the date it stops protecting anyone.
CREATE TABLE IF NOT EXISTS ops.document (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  landlord_id   BIGINT NOT NULL REFERENCES account.users(id),
  property_id   BIGINT REFERENCES listings.property(id) ON DELETE CASCADE,
  category      TEXT NOT NULL
                CHECK (category IN ('licence','certificate','insurance','staff','supplier','policy','tax','other')),
  title         TEXT NOT NULL,
  issuer        TEXT NOT NULL DEFAULT '',
  reference     TEXT NOT NULL DEFAULT '',
  issued_on     DATE,
  expires_on    DATE,
  storage_key   TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime          TEXT NOT NULL,
  size_bytes    BIGINT NOT NULL DEFAULT 0,
  notes         TEXT NOT NULL DEFAULT '',
  uploaded_by   BIGINT REFERENCES account.users(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS document_property_idx ON ops.document (property_id, category);
CREATE INDEX IF NOT EXISTS document_expiry_idx ON ops.document (expires_on);

-- One cash-up sheet per property per day: what came in, what went to the bank, what was spent.
CREATE TABLE IF NOT EXISTS ops.cashup (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  property_id BIGINT NOT NULL REFERENCES listings.property(id) ON DELETE CASCADE,
  on_date     DATE NOT NULL DEFAULT CURRENT_DATE,
  takings     NUMERIC(12,2) NOT NULL DEFAULT 0,
  cash_banked NUMERIC(12,2) NOT NULL DEFAULT 0,
  expenses    NUMERIC(12,2) NOT NULL DEFAULT 0,
  notes       TEXT NOT NULL DEFAULT '',
  by_user     BIGINT REFERENCES account.users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (property_id, on_date)
);

-- ── 3 · privileges (tools/db-apply.js --file applies nothing else) ──────────────────────────
GRANT USAGE, CREATE ON SCHEMA ops TO acco_owner;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA ops TO acco_owner;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA ops TO acco_owner;

GRANT USAGE ON SCHEMA ops TO acco_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ops TO acco_service;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ops TO acco_service;

COMMIT;
