-- AccoFinder · lease signing, part 3 — the unlock and the copy, 2026-12-20
--
-- Two columns that the state machine in `services/ops/src/services/AgreementService.js` turned out to need,
-- and neither of which the first pass could have guessed. Both are about the same thing: a signing ceremony is
-- a *session*, and a session needs server-side memory of what has already been proved.
--
--   * `signer.unlocked_at` — the moment this party passed their second factor. Without it, `sign()` would have
--     to be told by the browser that a code was entered, and a browser will say anything: the factor would be
--     decoration. The grant is one-shot (cleared the moment a signature is stored) and short (the service gives
--     it fifteen minutes), so a person who walks away mid-signature re-enters a code rather than leaving an
--     open door. It is a timestamp and not a token because there is nothing to bearer: the link is already the
--     secret, and this column only says that the second half of the pair was answered recently.
--   * `agreement.copy_token_hash` — a read-only credential for the *executed* document, minted when the last
--     mark is drawn. The reason it exists is the gap part 1 left: every party's signing link is a hash, so once
--     the document is complete the desk cannot reconstruct the URL it sent, and an "your lease is ready" email
--     would have nowhere to point. The parties also need a link that outlives the signing request without being
--     the signing credential — a person should be able to keep their copy link and still be unable to sign
--     anything with it. This one opens the certificate and the signed PDF and nothing else: it cannot reach the
--     unsigned paper, the field layout, or the ceremony.
--
-- Still hashed, never plaintext, for the reason in part 1: a database dump must not be a set of signatures or
-- a bundle of keys to other people's leases. Both columns are read by digest and by nothing else.

ALTER TABLE signing.signer
  ADD COLUMN IF NOT EXISTS unlocked_at TIMESTAMPTZ;

ALTER TABLE signing.agreement
  ADD COLUMN IF NOT EXISTS copy_token_hash TEXT NOT NULL DEFAULT '';

-- The copy page looks a document up by its credential alone, so the digest needs an index rather than a scan.
CREATE UNIQUE INDEX IF NOT EXISTS agreement_copy_idx ON signing.agreement (copy_token_hash)
  WHERE copy_token_hash <> '';

-- Re-asserted because GRANT ON ALL TABLES only covers tables that exist when it runs (part 1, and the estate
-- rule at db/migrations/2026-11-25-inventory-housing.sql:594). Columns need nothing; the tables already have
-- their grants.
GRANT USAGE ON SCHEMA signing TO acco_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA signing TO acco_service;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA signing TO acco_service;
GRANT USAGE, CREATE ON SCHEMA signing TO acco_owner;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA signing TO acco_owner;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA signing TO acco_owner;
