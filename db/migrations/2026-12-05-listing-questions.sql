-- AccoFinder · public questions and comments on a listing, 2026-12-05
--
-- What this file is: the store behind the "Questions and comments" block on a listing page.
-- A verified seeker asks a public question; the landlord and other seekers reply in the same
-- thread. Every post is kept for the listing's life, because a question answered under a
-- listing is part of what the next seeker reads before applying.
--
-- Deliberate shape decisions:
--   * One table for questions and replies, split by `parent_id`. A reply's parent is always a
--     ROOT post (parent_id IS NULL) — the service enforces the one-level rule, because a CHECK
--     cannot see another row. Threads stay one hop deep on purpose: this is a listing's margin
--     notes, not a forum.
--   * No join to account.users at read time. Portal and web are separate services and the
--     author is a fact at the time of writing, so `author_name` and `author_role` are snapshots
--     taken from the signed-in member. `author_id` stays for "your question" and for notifying
--     the person a landlord answers; a deleted account leaves the words where they were
--     published (ON DELETE SET NULL).
--   * `status` is the landlord's one lever: a hidden post and its thread disappear from the
--     listing page but are never deleted, so hiding a spam question is reversible and does not
--     quietly rewrite a conversation other seekers already read.
--   * No rating, no vote, no "helpful" counter. The brief asks questions and comments go
--     through; a score is a different feature with its own abuse surface.
--
-- Every statement is IF [NOT] EXISTS-tolerant and the file grants for itself (tools/db-apply.js
-- --file applies nothing else); db/schema.sql carries the identical shape for a fresh install.

BEGIN;

CREATE TABLE IF NOT EXISTS listings.listing_post (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  listing_id   BIGINT NOT NULL REFERENCES listings.listing(id) ON DELETE CASCADE,
  parent_id    BIGINT REFERENCES listings.listing_post(id) ON DELETE CASCADE,
  author_id    BIGINT REFERENCES account.users(id) ON DELETE SET NULL,
  author_name  TEXT NOT NULL DEFAULT '',
  author_role  TEXT NOT NULL DEFAULT 'seeker'
               CHECK (author_role IN ('seeker','landlord','staff')),
  body         TEXT NOT NULL
               CHECK (char_length(btrim(body)) BETWEEN 2 AND 1200),
  status       TEXT NOT NULL DEFAULT 'visible'
               CHECK (status IN ('visible','hidden')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- A post cannot answer itself. The one-level rule (a reply's parent is a root) is the service's,
  -- because it needs the parent's own parent_id.
  CHECK (parent_id IS NULL OR parent_id <> id)
);
CREATE INDEX IF NOT EXISTS listing_post_listing_idx
  ON listings.listing_post (listing_id, created_at);
CREATE INDEX IF NOT EXISTS listing_post_parent_idx
  ON listings.listing_post (parent_id, created_at) WHERE parent_id IS NOT NULL;
-- The portal's "unanswered" count asks for roots with no landlord reply; this keeps that read
-- proportional to the landlord's questions rather than to every post in the marketplace.
CREATE INDEX IF NOT EXISTS listing_post_open_idx
  ON listings.listing_post (listing_id) WHERE parent_id IS NULL AND status = 'visible';

-- ── privileges (tools/db-apply.js --file applies nothing else) ──────────────────────────────
GRANT USAGE, CREATE ON SCHEMA listings TO acco_owner;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA listings TO acco_owner;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA listings TO acco_owner;

GRANT USAGE ON SCHEMA listings TO acco_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA listings TO acco_service;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA listings TO acco_service;

COMMIT;
