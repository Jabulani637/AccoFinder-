-- AccoFinder · a building gets a room its residents share, 2026-12-18
--
-- What this file is: the smallest change that lets `chat.conversation` hold a group as well as a pair, so
-- "accepted, then confirmed, then automatically in the community group of that accommodation" has somewhere
-- to live. Nothing new is invented: the group IS a conversation, its posts ARE messages, its members ARE
-- participants. One column says which kind of room a row is.
--
-- Why `kind` on `conversation` rather than a separate `chat.community` table:
--   A second table would need its own message rows, its own read-state, its own sequence numbers, and a copy
--   of everything in services/chat/app/repositories/message_repo.py that already does seq, client_ref
--   idempotency, presence and the WebSocket fan-out (chat_hub.py). Community questions are messages in a room
--   with more than one reader; that is what `conversation` already is. One table with a discriminator means a
--   group post arrives over the same /ws socket, marks itself read the same way, and appears in the same
--   thread list — three things a parallel table would each have to re-implement and keep in step by hand.
--
-- Why DEFAULT 'direct':
--   Every conversation row that exists today is a listing-scoped pair — seeker and landlord, with the offer
--   machine attached (services/chat/app/services/chat_service.py). Those rows must keep behaving exactly as
--   they do, and an unversioned table cannot be re-labelled retrospectively: 'direct' is a statement about
--   what the row already was, not about what it becomes.
--
-- Why a partial UNIQUE index instead of a column constraint:
--   "One community room per accommodation" is a rule about community rows only. A plain UNIQUE (listing_id)
--   would mean a listing could hold one conversation in total — impossible, since every applicant opens their
--   own. Postgres allows a WHERE clause on an index, so the uniqueness applies to precisely the rows that
--   carry the rule. It also makes the join idempotent: `INSERT … ON CONFLICT` against this index turns a
--   member confirming twice into a no-op instead of a second room for the same building.
--
-- Why `participant (user_id, …)` gets an index:
--   The community page asks "which rooms am I in". `participant`'s primary key is (conversation_id, user_id),
--   which answers "who is in this room" and cannot answer the reverse without a sequential scan of every
--   participant of every thread on the platform. This is the same index the messages tab needs for the same
--   question; it was never added because that surface reads through services/web/src/repositories/ChatRepository.js
--   by listing, which is small enough to scan. A group read has no listing to start from.
--
-- What is deliberately NOT here: no `archived_at`, no membership expiry, no host flag.
--   Standing in a building's room is derived from the fact that already decides everything else — an accepted
--   application whose `confirmed_at` is set (migrations/2026-12-18-acceptance-confirmed.sql). Storing a second
--   "still lives here" bit on the participant row creates two truths that drift the first time a landlord
--   changes their mind, and the writer that would have to keep them together does not exist.

BEGIN;

SET search_path TO chat, public;

ALTER TABLE conversation
  ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'direct'
    CHECK (kind IN ('direct','community'));

-- One community room per accommodation, and no constraint on the pairs.
CREATE UNIQUE INDEX IF NOT EXISTS conversation_community_listing_idx
  ON conversation (listing_id) WHERE kind = 'community';

-- "Which rooms am I in", the read the community page is built on.
CREATE INDEX IF NOT EXISTS participant_user_idx ON participant (user_id, conversation_id);

-- `acco_service` is the login chat runs as (db/roles.sql). No table was created, so no new object needs a
-- grant; the column and the two indexes inherit the table's existing privileges. This line exists to say so
-- out loud, because every other migration in this directory that adds a table grants it explicitly, and the
-- absence of a GRANT here reads like an oversight to whoever audits the release.
COMMENT ON TABLE conversation IS 'chat rooms. kind=direct is a listing-scoped pair of seeker and landlord. kind=community holds the residents of one building, unique per listing_id, with membership written by services/web when a member confirms an acceptance.';

COMMIT;
