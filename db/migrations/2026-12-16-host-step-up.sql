-- AccoFinder · the host step-up marker, 2026-12-16
--
-- What this file is: the schema half of brief §4 / task #64. A member with the host grant used to be stopped at
-- the front door — `login()` consulted CF_MFA_REQUIRED_ROLES, whose default is the word `landlord`, so the second
-- factor was asked for at every sign-in by anybody whose legacy mirror still said landlord, and a host approved
-- after sign-up was asked for it at their very first ordinary login. That is the wrong place: the thing being
-- protected is another person's home (a tenant's record, a listing's address, a published price), not the act of
-- reading email.
--
-- So the factor moves to the boundary of the Host Portal, and this column is what makes "already answered this
-- session" a fact the identity service can answer rather than a cookie a desk would have to invent and trust.
--
-- Why on account.sessions and not account.user_mfa:
--   `user_mfa.last_verified_at` is per *member* — it survives logout, a password change and a revocation, so a
--   verification from March would still be paying for access in June. Brief §4 asks for a session-bound
--   mechanism, and the session row is the only place with the right lifetime already: `expires_at` slides, a
--   logout deletes the family, and `deleteAllForUser()` runs on a password reset and a suspension. Every one of
--   those paths now takes the step-up with it for free, which is also what §6 means by "review session and cache
--   invalidation when capabilities change" — a revoked host keeps no remembered verification anywhere, because
--   there is nothing on the member to remember it with.
--
-- Why NULL and not a boolean:
--   "Never verified" and "verified at 14:05" are different answers, and the second one is what the freshness rule
--   for sensitive actions needs (a listing destruction asks for a verification younger than CF_STEP_UP_FRESH_MINUTES,
--   default 15). A boolean would make that rule a second column or an out-of-band cache.
--
-- Nothing is backfilled. An existing session that has not answered the challenge is exactly that: unverified. The
-- default is the safe side, and a rolling deploy of this file leaves every live session able to read its own
-- dashboard while the next host action asks one question.

BEGIN;

ALTER TABLE account.sessions ADD COLUMN IF NOT EXISTS mfa_verified_at TIMESTAMPTZ;

-- No index: nothing searches on it. The write and the read both arrive by token_hash, which is the primary key.
--
-- No GRANT, deliberately, and it is worth spelling out why this file breaks the habit of the ones before it:
-- services/account connects as `acco_owner` (Database.php:14,96), which db-apply.js already gives ALL PRIVILEGES on
-- every table in the schema, so the write needs nothing. The role that must NOT get it is `acco_service` — the one
-- every Node desk connects as, which holds SELECT on this schema and DELETE on sessions for logout. A desk being
-- able to write `mfa_verified_at` is a desk being able to declare that somebody passed a second factor, and no
-- desk has any business doing that. 2026-12-15-role-grants.sql could grant its three columns to acco_service
-- because those are facts a desk may read; this one is a credential.

COMMIT;

-- To undo this on a development database:
--   ALTER TABLE account.sessions DROP COLUMN IF EXISTS mfa_verified_at;
