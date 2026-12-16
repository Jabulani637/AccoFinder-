-- AccoFinder · tenant reputation: host reviews of a resident, 2026-12-08
--
-- What this file is: the store behind "what other hosts say about this person". Before a host
-- accepts an applicant they can read that applicant's past stays at other properties and the
-- reviews previous hosts wrote about them — so a bad resident is visible, not discovered again.
--
-- Deliberate shape decisions:
--   * One review per completed stay, keyed on the allocation. `UNIQUE (allocation_id)` is the whole
--     rule: a stay is reviewed once, by the host whose bed it was, and a double tap cannot write a
--     second opinion. The reviewer is therefore always the allocation's own landlord — the service
--     checks it, the unique key keeps it honest.
--   * `reviewer_id` and `tenant_user_id` are held as user ids, never names. Who a person is stays
--     in account.users; this table only records that one host said a thing about another person's
--     stay. A deleted account leaves the verdict in place (no ON DELETE rule), exactly like the
--     stays it describes.
--   * A rating is the required part (1–5 stars) and the words are optional: a host who has nothing
--     to add should still be able to leave a score. `comment` is capped so one review cannot become
--     an essay.
--   * Only a `completed` stay may be reviewed — enforced in HousingService, because a CHECK cannot
--     read the allocation's status. This is the "after their stay ends" rule the host asked for.
--
-- Every statement is IF [NOT] EXISTS-tolerant and the file grants for itself (tools/db-apply.js
-- --file applies nothing else); db/schema.sql carries the identical shape for a fresh install.

BEGIN;

CREATE TABLE IF NOT EXISTS housing.tenant_review (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  allocation_id  BIGINT NOT NULL REFERENCES housing.allocation(id),
  reviewer_id    BIGINT NOT NULL REFERENCES account.users(id),
  tenant_user_id BIGINT NOT NULL REFERENCES account.users(id),
  rating         SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment        TEXT NOT NULL DEFAULT '' CHECK (char_length(comment) <= 1200),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- One stay, one verdict. Also what makes the write idempotent under a double submit.
  UNIQUE (allocation_id)
);
-- The read every decision page makes: "everything said about this person", newest first.
CREATE INDEX IF NOT EXISTS tenant_review_tenant_idx
  ON housing.tenant_review (tenant_user_id, created_at DESC);
-- "What has this host already reviewed" — the allocation page's own one-row question.
CREATE INDEX IF NOT EXISTS tenant_review_reviewer_idx
  ON housing.tenant_review (reviewer_id, created_at DESC);

-- ── privileges (tools/db-apply.js --file applies nothing else) ──────────────────────────────
GRANT USAGE, CREATE ON SCHEMA housing TO acco_owner;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA housing TO acco_owner;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA housing TO acco_owner;

GRANT USAGE ON SCHEMA housing TO acco_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA housing TO acco_service;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA housing TO acco_service;

COMMIT;

-- Verification after applying (as acco_service, i.e. what the portal sees):
--
--   SELECT count(*) FROM housing.tenant_review;   -- 0, and readable, not 42501
