-- AccoFinder · an accepted applicant says "yes, I am moving in", 2026-12-18
--
-- What this file is: the one column that turns an approval into a household. Today the platform knows a
-- landlord accepted somebody (`applications.application.status='accepted'`, `decided_at`) and nothing more.
-- Two things were waiting behind that gap, and both are in the user's own words:
--
--   "when user is accepted in certain property he can report an issue inside the property to the host"
--   "if a user is accepted AND HAS CONFIRMED THE ACCEPTENCE he will auto be added to the community group"
--
-- An acceptance a member never answered is not a tenancy. The letter may have arrived the week they took a
-- different flat; the unit may have gone. Every surface that says "this person lives here" — a maintenance
-- report's tenancy proof (services/provider/src/services/MaintenanceService.js §5), and the building's
-- community room — needs the second half of the handshake, and nothing in the schema held it. That is this
-- column, and this column is the only new fact.
--
-- Why a timestamp rather than a fifth status:
--   `status` is the landlord's decision and its CHECK is the pair's state machine:
--   'pending' -> 'accepted' | 'declined', plus the seeker's own 'withdrawn' (db/schema.sql,
--   applications section). A member's answer is not another value of the landlord's word; it is a separate
--   axis that outlives it, because a landlord can accept, the member can confirm, and the landlord can then
--   back out — the row must be able to say all three. A `status='confirmed'` would erase the acceptance the
--   moment it was answered and break every existing read that looks for 'accepted': portal's decision guard
--   (`AND a.status = 'pending'`), provider's §5 probe (`?status=accepted`), web's own STATUS_WORDS. Adding a
--   value to that CHECK would also silently mean "the landlord's approval is now somebody's promise", which
--   is the sort of conflation a queue built over years discovers as a bug, not a design note.
--
-- Why the column is nullable and never defaults:
--   `NULL` means the member has not answered, which is a real, permanent state for most rows: applications
--   that were declined, withdrawn, or simply left. DEFAULT now() would retroactively house every applicant in
--   the table, and a backfill of accepted-but-never-answered rows would be inventing a fact nobody stated.
--   Existing rows therefore keep NULL, and the community join and the tenancy proof both read NULL as "not
--   yet" — an honest absence rather than a wrong date.
--
-- Why no CHECK (confirmed_at IS NULL OR status = 'accepted'):
--   Because the reverse move is legitimate. If a landlord declines after an acceptance was confirmed — which
--   is what `ApplicationService.decide` allows today for a row still 'pending', and what a staff override on
--   Operations does for any row — a constraint would make that UPDATE fail inside the transaction that also
--   has to write the history line, and the desk would answer 500 instead of showing the reversal. The pairing
--   rule belongs to the writer that can see both rows and refuse cleanly (web's confirm route guards on
--   `status='accepted'` in its UPDATE), not to a constraint that can only fail the later, rarer case.
--
-- Grants: none. `applications.application` is already granted to both roles by db/roles.sql and
-- tools/db-apply.js re-runs those grants after every apply, and this adds a column, not a table.

BEGIN;

SET search_path TO applications, public;

-- "The member said yes, and when." TIMESTAMPTZ, like every other instant on this row (`created_at`,
-- `decided_at`), because the desk runs in Cape Town and the platform must not disagree with itself about
-- whether a date is a day or a moment.
ALTER TABLE application ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ;

-- The seeker's own list is the only scan this serves: "the homes I am confirmed into", one member at a time,
-- which is what the community page and the report composer both ask for. Not a partial index on
-- `confirmed_at IS NOT NULL`: the same member's full application list is read by /applications too, most of
-- it NULL, and a partial index would leave that read scanning. `confirmed_at` second means the filtered list
-- comes back in order without a sort.
CREATE INDEX IF NOT EXISTS application_applicant_confirmed_idx
  ON application (applicant_id, confirmed_at);

COMMIT;
