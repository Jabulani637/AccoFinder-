-- AccoFinder · `hosting_fee` charge kind, 2026-12-03
--
-- Phase 3 of the agency model (docs/agency-model-brief.md): the built-in AccoFinder Hosting
-- agency earns its 15% on desk receipts, and that fee is collected from the landlord as a
-- payments invoice. It is the platform's own money, so it must not travel as `invoice`
-- (whose fee is carved out for a provider) or as `usage` (labelled premium email/SMS usage).
-- A dedicated kind keeps the ledger honest and the checkout line readable.
--
-- Fee policy: `none` — the whole amount is platform revenue, no payout is created.
-- db/schema.sql carries the identical CHECK for a fresh install, and models/Charge.js
-- appends the kind to KINDS in the same position.

BEGIN;

ALTER TABLE payments.charge DROP CONSTRAINT IF EXISTS charge_kind_check;
ALTER TABLE payments.charge ADD CONSTRAINT charge_kind_check
  CHECK (kind IN ('application_fee','deposit','holding_fee','plan','invoice','usage','rent','booking_fee','hosting_fee'));

COMMIT;
