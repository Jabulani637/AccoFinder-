-- The recipient's own channel consent (Phase 5 brief §5).
--
-- services/notify reads and writes `notify.recipient_preference` on GET/PUT
-- /api/mine/preferences, but no migration or schema section ever created it:
-- the first request to that endpoint answered 500. A missing row means
-- "not asked yet" (email/SMS consented), so the table starts empty on purpose.

BEGIN;

CREATE SCHEMA IF NOT EXISTS notify;

CREATE TABLE IF NOT EXISTS notify.recipient_preference (
  recipient_user_id BIGINT PRIMARY KEY,
  email_enabled     BOOLEAN NOT NULL DEFAULT true,
  sms_enabled       BOOLEAN NOT NULL DEFAULT true,
  muted_kinds       TEXT[]  NOT NULL DEFAULT '{}',
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

GRANT USAGE ON SCHEMA notify TO acco_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON notify.recipient_preference TO acco_service;

COMMIT;
