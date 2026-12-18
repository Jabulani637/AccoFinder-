-- AccoFinder · a tenant's report gets evidence, and the two parties get a thread, 2026-12-18
--
-- What this file is: the two tables behind "report an issue once you have moved in" working the way the
-- sentence promises. A member who photographs a flooded bathroom is describing it in words they did not
-- choose to write twice, and a host who reads "the geyser is not heating" cannot tell a dead element from
-- a tripped breaker. The photograph is the report. And when the host's answer is "that is a tenant
-- responsibility, do not touch it", there is currently nowhere for that sentence to go: the work order has
-- one `description`, written once by whoever raised it.
--
-- Why a new `request_message` rather than chat's `conversation` (services/chat, `chat.conversation`):
--   chat's thread is listing-scoped and its `kind` CHECK admits 'text', 'offer', 'offer_outcome' — it is a
--   negotiation room with an offer machine attached, and `maintenance.*` and `chat.*` are different schemas
--   owned by different services. A provider desk whose thread lived in another service's Postgres rows would
--   break the rule every desk here is built on (CONTRACTS §8, ARCHITECTURE §9.3): no service reads another's
--   schema, and a work order that cannot be answered because a FastAPI container is down is a worse desk than
--   a slow one. The issue thread belongs to the job, and the job belongs to provider.
--
-- Why a new `request_attachment` rather than more columns on `request_photo`:
--   `request_photo` is the service professional's completion evidence, and its two rules are written INTO the
--   SQL (migrations/2026-12-15-role-grants.sql, services/provider/src/repositories/JobPhotoRepo.js): the
--   window is `status IN ('in_progress','completed') AND confirmed_at IS NULL` (R5 — a picture of work not yet
--   done is not evidence), and the delete is `added_by = me` (R6 — only the uploader, inside that window). A
--   tenant's report photos are added while the job is `pending`, by a person who is not the provider, and a
--   host's reply media has a third set of rights again. One table would need `AND source = …` in every
--   statement, which is exactly how a window that was proven by the database becomes a window someone forgot
--   to re-check in the next query.
--
-- Why `request_attachment.message_id` is nullable:
--   The evidence attached to the report itself has no message row. It would either need a fabricated first
--   message duplicating `service_request.description` — two copies of one text, which drift the moment anyone
--   edits the job — or a NOT NULL column that is a permanent lie about where the bytes came from. NULL means
--   "attached to the report"; a value means "attached to this post". The read orders on it so the report's own
--   photos appear above the thread rather than scattered through it.
--
-- Why `author_id` is NOT NULL with no ON DELETE clause:
--   Same decision `request_photo.added_by` already made, for the same reason. An erasure that quietly removes
--   a host's replies leaves the other party holding a thread with holes and no indication that anything was
--   removed; a cascade from `account.users` would let deleting a member destroy a work order they were only
--   one party on. A member deletion therefore has to remove the requests first, which is the runbook's job and
--   is stated here so nobody discovers it during an incident.
--
-- Why there is no `author_role` column:
--   The role is derivable from the row it hangs on — `service_request.tenant_id`, `landlord_id`, `provider_id`
--   are the three parties, and the writer must be one of them (that is the §5 rule `RequestTransition` already
--   applies to state moves). A stored copy would be a second truth, and it goes wrong the day a job is
--   reassigned to a different trade.
--
-- What the `kind` CHECK is for:
--   `path` is a storage key (`issue-media/<uuid>.mp4`), never a URL, so a disk dev box and any future object
--   store write rows of one shape. `kind` says what the bytes ARE, proved from their own header before the row
--   was allowed (services/provider/src/core/Photos.js), and a template picks <img> or <video> from it instead
--   of guessing from a filename ending. `mime` is what the response header says, kept because a phone's
--   QuickTime file and a browser's MP4 share an extension and not a codec.

BEGIN;

SET search_path TO maintenance, public;

CREATE TABLE IF NOT EXISTS request_message (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id  BIGINT NOT NULL REFERENCES service_request(id) ON DELETE CASCADE,
  author_id   BIGINT NOT NULL REFERENCES account.users(id),
  -- Default '' rather than NOT NULL-with-text: a post that is only a photograph is a legitimate answer, and a
  -- nullable column would be an `IS NULL` branch in every template that prints the thread.
  body        TEXT   NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- The thread read is one request, in order, oldest first: a reply above the question it answers reads wrong.
CREATE INDEX IF NOT EXISTS request_message_request_idx ON request_message (request_id, id);
-- Who wrote what, for the abuse case and for the compliance answer "show me everything this member posted".
CREATE INDEX IF NOT EXISTS request_message_author_idx ON request_message (author_id, id DESC);

CREATE TABLE IF NOT EXISTS request_attachment (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id  BIGINT NOT NULL REFERENCES service_request(id) ON DELETE CASCADE,
  message_id  BIGINT REFERENCES request_message(id) ON DELETE CASCADE,
  author_id   BIGINT NOT NULL REFERENCES account.users(id),
  kind        TEXT   NOT NULL CHECK (kind IN ('photo','video')),
  -- Storage key below the media root, the same spelling as request_photo.path.
  path        TEXT   NOT NULL,
  mime        TEXT   NOT NULL,
  -- Proved from the bytes, not the browser's claim, and kept so the cap a page quotes is the cap that was
  -- actually applied to the file on screen.
  bytes       BIGINT NOT NULL CHECK (bytes > 0),
  position    INT    NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- The thread read takes every attachment for a request at once and groups it by post, so one range scan
-- serves the whole page rather than one per message.
CREATE INDEX IF NOT EXISTS request_attachment_request_idx ON request_attachment (request_id, message_id, position, id);
CREATE INDEX IF NOT EXISTS request_attachment_author_idx ON request_attachment (author_id, id DESC);

-- `acco_service` is the role every desk connects as (db/roles.sql). maintenance is provider's schema, so this
-- is the only service that needs the two tables, and the SELECT/INSERT/DELETE set is all the thread ever does:
-- a post is appended, never edited in place.
GRANT USAGE, CREATE ON SCHEMA maintenance TO acco_owner;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA maintenance TO acco_owner;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA maintenance TO acco_owner;

GRANT USAGE ON SCHEMA maintenance TO acco_service;
GRANT SELECT, INSERT, DELETE ON maintenance.request_message TO acco_service;
GRANT SELECT, INSERT, DELETE ON maintenance.request_attachment TO acco_service;
GRANT USAGE, SELECT ON SEQUENCE maintenance.request_message_id_seq TO acco_service;
GRANT USAGE, SELECT ON SEQUENCE maintenance.request_attachment_id_seq TO acco_service;

COMMIT;
