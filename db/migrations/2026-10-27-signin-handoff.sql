-- AccoFinder · one-time sign-in handoff (2026-10-27)
--
-- Two additive shapes, both already in db/schema.sql so a fresh install gets them too:
--
--   1. account.sessions.family_token_hash — groups the session rows that one sign-in produced.
--   2. account.signin_tickets — a single-use, host-bound ticket that carries a session from the
--      account host to another AccoFinder host, for the deployments where no cookie can do it.
--
-- Both exist because of one measured fact about the current deployment. `acco-account` and `acco-web`
-- are separate hosts under *.azurewebsites.net, which is a public suffix: no browser will store a
-- cookie for `Domain=azurewebsites.net`, and it discards one naming `Domain=.accofinder.localhost`
-- outright (RFC 6265 §5.2.3). The session therefore cannot ride from the host that minted it to the
-- host the member lands on, and every sign-in ended as "not signed in". The ticket is what crosses
-- that gap: the browser carries an opaque value it can never reuse, and the destination service
-- redeems it over X-Internal-Token for a session of its own.
--
-- Safe to run while the site is up: no rewrite of a user row, no DROP of anything the running image
-- reads, and the current image never names either new shape, so it keeps working before and after.
-- Do apply it BEFORE the image that writes tickets deploys — a cross-host sign-in INSERTs here, and
-- without the table that sign-in would fail rather than degrade.
--
-- `UPDATE ... WHERE family_token_hash IS NULL` gives every session that predates this file a family
-- of its own, which is exactly its old behaviour: logging out ended one session and nothing more.
-- The column stays nullable, and the code reads it as COALESCE(family_token_hash, token_hash).

BEGIN;

ALTER TABLE account.sessions ADD COLUMN IF NOT EXISTS family_token_hash TEXT;

UPDATE account.sessions SET family_token_hash = token_hash WHERE family_token_hash IS NULL;

CREATE INDEX IF NOT EXISTS sessions_family_idx ON account.sessions (family_token_hash);

CREATE TABLE IF NOT EXISTS account.signin_tickets (
  ticket_hash TEXT PRIMARY KEY,
  session_token_hash TEXT NOT NULL,
  family_token_hash TEXT NOT NULL,
  user_id    BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  audience   TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS signin_tickets_expiry_idx ON account.signin_tickets (expires_at);

-- The same reason the auth-hardening file carries its own grant block: this table is created after
-- tools/db-apply.js has run its grant pass, so without this it would be owned and invisible to the
-- service that writes it. A cross-host sign-in INSERTs here and UPDATEs it on redemption, so
-- acco_owner — the role services/account connects as, locally and on Azure — needs the write
-- privileges, not just SELECT. acco_service reads, matching its neighbouring account grants.
GRANT SELECT, INSERT, UPDATE, DELETE ON account.signin_tickets TO acco_owner;
GRANT SELECT ON account.signin_tickets TO acco_service;

COMMIT;
