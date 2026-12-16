-- AccoFinder · the desk-sync outbox, 2026-12-16
--
-- What this file is: the second half of docs/roles-applications-contracts-brief.md §6. A reviewer approving a
-- service provider has to cause two things: the desk grant (`account.role_application` + `can_provider`, written
-- by the account service in its own transaction) and the published directory profile
-- (`maintenance.provider_profile.verification` and its four searchable columns, written by the provider service in
-- *its* transaction). Two services, two owners of two schemas, no shared transaction and no distributed commit in
-- this platform — so the only honest shape for "both must happen" is an outbox row that says what is owed.
--
-- Why the row is keyed by application and not an append-only log:
--   A desk is decided more than once — approve, suspend, approve again after the paperwork arrives. An
--   append-only ledger makes the queue's job "replay history in order", which needs a per-row sequence, a
--   consumer checkpoint and a rule for what a replay of a superseded decision means. One row per application,
--   carrying only the state the last decision asked for, makes the whole thing converge on the truth and be
--   idempotent by construction: replaying it is not a risk, it is the retry mechanism (requirement 6).
--
-- Why `pending_decision` exists instead of enqueueing straight into `owed`:
--   The intent is written BEFORE the call to the account service, because losing an approval nobody recorded is
--   the failure this table exists to prevent. Until account answers, pushing `verified` to the provider desk
--   would publish visibility no reviewer granted. `pending_decision` is therefore inert: the drain may only
--   *reconcile* it, by asking account what the row's status actually is now and adopting that as the target.
--   That also closes the crash window between account's commit and this service's acknowledgement — the decision
--   is recovered from the peer that made it, not from a guess.
--
-- What is deliberately NOT stored here: the application's answers. They belong to the account service, which is
-- where a drain re-reads them from, so a profile can never be published from a snapshot the member has since
-- corrected. The fields that may travel are named in `services/ops/src/services/DeskSyncService.js`, and an
-- ID number, a mobile, a company registration, a tax reference, an insurance policy or a reference name is not
-- among them.

BEGIN;

CREATE TABLE IF NOT EXISTS ops.desk_sync (
  application_id  BIGINT       PRIMARY KEY,
  user_id         BIGINT       NOT NULL,
  -- The desk being synced, so a page can say which peer owes what without re-reading the application.
  kind            TEXT         NOT NULL CHECK (kind IN ('host', 'provider')),
  desk            TEXT         NOT NULL CHECK (desk IN ('provider', 'portal')),
  -- The state the last decision asked the peer to hold, mapped from account's own status vocabulary.
  target_state    TEXT         NOT NULL CHECK (target_state IN ('pending', 'verified', 'unverified', 'suspended')),
  status          TEXT         NOT NULL DEFAULT 'pending_decision'
                  CHECK (status IN ('pending_decision', 'owed', 'synced', 'failed', 'void')),
  attempts        INT          NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  -- The last refusal, in the peer's own words: a reviewer needs to read why the desk they approved is not open,
  -- not guess it from a number. Capped because it arrives from another service's error body.
  last_error      TEXT         NOT NULL DEFAULT '',
  requested_by    BIGINT,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT now(),
  synced_at       TIMESTAMPTZ
);

-- The drain's only scan. Partial because the terminal rows are the overwhelming majority of the table after a
-- month of decisions, and a queue that sorts through the settled ones every minute is a queue that gets
-- switched off. `updated_at` is the backoff column: a row that failed five times ago is due again sooner than one
-- that failed five seconds ago, and the drain says so in SQL rather than in a loop that reads every row.
CREATE INDEX IF NOT EXISTS desk_sync_due_idx
  ON ops.desk_sync (updated_at)
  WHERE status IN ('pending_decision', 'owed');

-- The service role gets DML and nothing else, as everywhere else in this database: it cannot alter what it
-- writes, and a drain that could widen its own table could not be trusted to stop at the queue.
GRANT USAGE ON SCHEMA ops TO acco_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON ops.desk_sync TO acco_service;

COMMIT;

-- To undo this on a development database:
--   DROP TABLE IF EXISTS ops.desk_sync;
