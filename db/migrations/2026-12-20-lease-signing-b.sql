-- AccoFinder · embedded lease signing, part 2 — the two facts part 1 could not know
--
-- Written the same day as 2026-12-20-lease-signing.sql, before any of it was deployed, because building
-- the ceremony surfaced two things the first pass left out. Both are additive; nothing in part 1 changes.
--
--   1. **A guest signer needs a second factor that is not a code.** notify can only deliver to a member
--      (`notify.notification.recipient_id REFERENCES account.users(id)`, db/schema.sql:2203), so a tenant
--      who has never signed up for AccoFinder cannot be emailed a code. Refusing them would be the wrong
--      answer — plenty of tenants have no account, and the host is the one who decides who signs. What
--      replaces the code is something only that person is expected to have: the identity number the host
--      recorded when they added them. Stored as a digest for matching plus a four-character hint for
--      display, because a 13-digit South African identity number carries a date of birth and POPIA treats
--      it as personal information about a real, identifiable person. The full number is never written to
--      this schema — it belongs on the lease document the parties agreed to, not in a signing log.
--
--   2. **Order is a decision, not an accident.** A lease is normally signed by the incoming party first
--      and countersigned by the landlord, and `signer.position` already records that sequence. Without a
--      switch the desk would have to enforce it always, which breaks the other half of the feature — an
--      agency that uploads a mandate for three co-tenants wants all three signing today, not in a queue
--      where one absent person stalls the document. So the agreement says which rule it is under, and the
--      ceremony reads it. `in_order` defaults to true: the safe rule is the default.

ALTER TABLE signing.signer
  ADD COLUMN IF NOT EXISTS id_number_hash TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS id_number_hint TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS delivery TEXT NOT NULL DEFAULT 'unknown'
    CHECK (delivery IN ('unknown','member','link_only'));

ALTER TABLE signing.agreement
  ADD COLUMN IF NOT EXISTS in_order BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS offer_note TEXT NOT NULL DEFAULT '';

-- The hint is what the desk prints next to a name so a host can tell two "S. Ndlovu" rows apart; it is
-- four characters of a date of birth, which is not enough to identify anybody on its own, and it is
-- never used for matching. Matching goes through the digest, so a lookup is exact and a dump is not a
-- list of identity numbers.
CREATE INDEX IF NOT EXISTS signer_delivery_idx ON signing.signer (agreement_id, delivery);

GRANT USAGE ON SCHEMA signing TO acco_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA signing TO acco_service;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA signing TO acco_service;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA signing TO acco_owner;
