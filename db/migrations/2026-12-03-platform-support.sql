-- AccoFinder · platform customer support, 2026-12-03
--
-- What this file is: the platform's own support desk (master prompt §15) — the place a landlord
-- or agency asks AccoFinder for help with their ACCOUNT, their listing's verification, their
-- bill or subscription, their visibility, a technical fault, or a complaint about the platform.
--
-- Why it is not maintenance: `maintenance.service_request` is a tenant reporting a broken tap to
-- their landlord, and it travels to a trade. A support ticket is a customer of AccoFinder asking
-- AccoFinder, and it travels to platform staff. Sharing one table would make "who owes whom a
-- reply" a question with two answers, so this is its own schema and its own lifecycle.
--
-- Shape decisions:
--   * Customer 360 is a READ of rows that already exist (identity, properties, listings, rent);
--     nothing here copies a person. The requester is an account.user id and the ticket points at
--     a property only as a convenience link (ON DELETE SET NULL).
--   * `ticket.ref` is generated from the row's id (AF-S-000001) exactly like housing.allocation.ref,
--     so a caller quoting a reference can be traced without a counter table that can gap.
--   * `interaction` is the audit trail AND the thread: a customer message, a staff reply, an
--     internal note, a phone call logged, a status move and an assignment all land here, so the
--     timeline a staff member reads is the history that actually happened.
--   * `follow_up` is a dated promise ("call this landlord back on Thursday"), separate from the
--     ticket so one ticket can hold several and an undated ticket still has an honest queue.
--
-- Every statement is IF [NOT] EXISTS-tolerant and the file grants for itself (tools/db-apply.js
-- --file applies nothing else); db/schema.sql carries the identical shape for a fresh install.

BEGIN;

CREATE SCHEMA IF NOT EXISTS support;

CREATE TABLE IF NOT EXISTS support.ticket (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ref            TEXT NOT NULL
                   GENERATED ALWAYS AS ('AF-S-' || lpad(id::text, 6, '0')) STORED,
  created_by     BIGINT NOT NULL REFERENCES account.users(id),
  requester_role TEXT NOT NULL DEFAULT 'landlord',
  property_id    BIGINT REFERENCES listings.property(id) ON DELETE SET NULL,
  category       TEXT NOT NULL DEFAULT 'other'
                 CHECK (category IN ('account','listing_verification','billing',
                                     'marketing','technical','complaint','other')),
  subject        TEXT NOT NULL,
  body           TEXT NOT NULL DEFAULT '',
  priority       TEXT NOT NULL DEFAULT 'normal'
                 CHECK (priority IN ('low','normal','high','urgent')),
  status         TEXT NOT NULL DEFAULT 'open'
                 CHECK (status IN ('open','in_progress','waiting','resolved','closed')),
  assigned_to    BIGINT REFERENCES account.users(id),
  channel        TEXT NOT NULL DEFAULT 'portal'
                 CHECK (channel IN ('portal','email','phone','chat','call')),
  due_at         TIMESTAMPTZ,
  last_reply_at  TIMESTAMPTZ,
  last_reply_by  TEXT CHECK (last_reply_by IS NULL OR last_reply_by IN ('requester','staff')),
  resolved_at    TIMESTAMPTZ,
  closed_at      TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ticket_ref_key ON support.ticket (ref);
CREATE INDEX IF NOT EXISTS ticket_creator_idx ON support.ticket (created_by, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS ticket_queue_idx ON support.ticket (status, priority, updated_at DESC);
CREATE INDEX IF NOT EXISTS ticket_assignee_idx ON support.ticket (assigned_to, status)
  WHERE assigned_to IS NOT NULL;
CREATE INDEX IF NOT EXISTS ticket_property_idx ON support.ticket (property_id)
  WHERE property_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ticket_due_idx ON support.ticket (due_at)
  WHERE status IN ('open','in_progress','waiting');

CREATE TABLE IF NOT EXISTS support.interaction (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ticket_id   BIGINT NOT NULL REFERENCES support.ticket(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL DEFAULT 'message'
              CHECK (kind IN ('message','call','note','status','assignment','follow_up')),
  direction   TEXT NOT NULL DEFAULT 'inbound'
              CHECK (direction IN ('inbound','outbound','internal')),
  author_id   BIGINT REFERENCES account.users(id),
  author_role TEXT NOT NULL DEFAULT 'requester'
              CHECK (author_role IN ('requester','staff','system')),
  body        TEXT NOT NULL DEFAULT '',
  metadata    JSONB NOT NULL DEFAULT '{}'::jsonb,
  visibility  TEXT NOT NULL DEFAULT 'public'
              CHECK (visibility IN ('public','internal')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS interaction_ticket_idx ON support.interaction (ticket_id, created_at, id);
CREATE INDEX IF NOT EXISTS interaction_public_idx ON support.interaction (ticket_id, visibility, created_at);

CREATE TABLE IF NOT EXISTS support.follow_up (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ticket_id   BIGINT NOT NULL REFERENCES support.ticket(id) ON DELETE CASCADE,
  due_on      DATE NOT NULL,
  assigned_to BIGINT REFERENCES account.users(id),
  note        TEXT NOT NULL DEFAULT '',
  done_at     TIMESTAMPTZ,
  created_by  BIGINT REFERENCES account.users(id),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS follow_up_ticket_idx ON support.follow_up (ticket_id, done_at);
CREATE INDEX IF NOT EXISTS follow_up_due_idx ON support.follow_up (due_on) WHERE done_at IS NULL;

-- ── privileges (tools/db-apply.js --file applies nothing else) ──────────────────────────────
GRANT USAGE, CREATE ON SCHEMA support TO acco_owner;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA support TO acco_owner;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA support TO acco_owner;

GRANT USAGE ON SCHEMA support TO acco_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA support TO acco_service;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA support TO acco_service;

COMMIT;
