-- AccoFinder · embedded lease signing · ROLLBACK for 2026-12-20-lease-signing.sql
--
-- Drops the whole `signing` schema. Read the two consequences before running it:
--
--   1. The agreement rows are metadata; the PDFs are files under services/ops/storage/agreements.
--      This script does not touch files, and the deployed desk's files live on the app's own disk,
--      so a rollback leaves signed leases with no rows describing them. Move or delete the folder
--      deliberately, or not at all.
--   2. A signed lease is the record of an agreement between two people. Dropping it is the one
--      thing this desk should never do on a deployed database while it has a completed row: the
--      host and the tenant still have their copy of the paper, and the platform would have lost
--      the evidence of how it came to exist. On a deployed server, retire the desk instead of
--      dropping the schema.
--
--   psql -h <host> -U <owner> -d accofinder -f db/migrations/2026-12-20-lease-signing.rollback.sql

SET search_path TO signing;

DROP TABLE IF EXISTS event;
DROP TABLE IF EXISTS field;
DROP TABLE IF EXISTS signer;
DROP TABLE IF EXISTS agreement;

RESET search_path;

DROP SCHEMA IF EXISTS signing CASCADE;
