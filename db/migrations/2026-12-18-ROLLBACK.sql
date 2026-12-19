-- AccoFinder · UNDO of the three 2026-12-18 migrations — this is NOT a forward migration
--
-- Read the name before running it. This file reverses 2026-12-18-acceptance-confirmed.sql,
-- 2026-12-18-community-group.sql and 2026-12-18-issue-thread.sql, and it is the only file in this
-- directory that removes anything. It is written now, before the release is applied, so that the
-- rollback is a reviewed artifact rather than something invented during an incident.
--
-- Apply it with the same tool, which keeps the transaction and the target guard:
--   node tools/db-apply.js --allow-remote --file db/migrations/2026-12-18-ROLLBACK.sql
--
-- WHEN this is the right action:
--   The four desks on `main` that read these objects (chat, provider, portal, web) are currently
--   REVERTED to the pre-release build, so today the database is ahead of the code and this file is
--   unnecessary. A rollback becomes correct only when the code has gone back too — that is, after
--   the four revert commits are re-applied to the running estate. Dropping these objects while a
--   desk still SELECTs `confirmed_at` turns a schema decision into a 500 on every page of that desk.
--   Order, therefore: revert the code, prove the desks are on the old build, then run this.
--
-- WHAT THIS DESTROYS, which is why it needs the owner's approval and not just a clear terminal:
--   `DROP COLUMN` removes the values in it. Every `applications.application.confirmed_at` timestamp
--   written since the migration is a member's "yes, I am moving in", and every row in
--   `maintenance.request_message` and `maintenance.request_attachment` is a maintenance conversation
--   with photographs. None of that is recoverable from this file. The column DEFAULT does not keep
--   history either: dropping `kind` removes the community rooms' identity, and the pairs that were
--   labelled 'direct' simply become unlabelled rows again.
--   Before running this, take the count the release depends on:
--     select (select count(*) from maintenance.request_message) messages,
--            (select count(*) from maintenance.request_attachment) attachments,
--            (select count(*) from applications.application where confirmed_at is not null) confirmations,
--            (select count(*) from chat.conversation where kind = 'community') rooms;
--   If all four are 0, this file costs nothing but the structure. If any is not, decide whether that
--   data is worth more than the rollback, because the objects and the rows go together.
--
-- WHY the order below is tables, then indexes, then columns:
--   `DROP COLUMN` cascades to any index that references it, so the two indexes built on the new
--   columns would vanish without this file saying so. Saying it explicitly means an operator reading
--   the run sees the same object list the forward migrations created, in reverse.
--   The two tables go first because `request_attachment.message_id` references `request_message`: a
--   reverse-order drop would fail on the dependency, and a runbook whose first statement errors is a
--   runbook nobody finishes.
--
-- What is NOT undone: the roles, their schema-level privileges, and any row. Nothing in the three
-- forward files changed a value in an existing table — they are additive, verified statement-for-
-- statement as 12 CREATE, 2 ALTER … ADD COLUMN, 8 GRANT and no UPDATE, DELETE or TRUNCATE — so no
-- data write is reversed here.

BEGIN;

SET search_path TO maintenance, public;

-- provider's thread. Their indexes and identity sequences go with them (a GENERATED ALWAYS AS
-- IDENTITY column owns its sequence; dropping the table drops both).
DROP TABLE IF EXISTS maintenance.request_attachment;
DROP TABLE IF EXISTS maintenance.request_message;

-- chat's community room. The column DROP below would take the index with it; naming it says so.
DROP INDEX IF EXISTS chat.participant_user_idx;
DROP INDEX IF EXISTS chat.conversation_community_listing_idx;
ALTER TABLE chat.conversation DROP COLUMN IF EXISTS kind;
-- The forward file replaced whatever comment was there. NULL returns it to "undocumented", which is
-- the honest state before the release rather than a comment describing a column that no longer exists.
COMMENT ON TABLE chat.conversation IS NULL;

-- portal's and web's confirmation.
DROP INDEX IF EXISTS applications.application_applicant_confirmed_idx;
ALTER TABLE applications.application DROP COLUMN IF EXISTS confirmed_at;

COMMIT;
