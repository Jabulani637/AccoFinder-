-- AccoFinder · commission statements, 2026-12-03
--
-- Phase 3 of the agency model: the money layer. A statement is the operator's share of one
-- property's DESK receipts for one month — the cash/card/eft money the desk took and split.
-- It is computed from ops.payment (never re-keyed by hand) and frozen into this row at the
-- moment the landlord raises the invoice, with the payments.charge id that collects it.
--
-- Online rent collected through payments is shown alongside but is not commissioned here:
-- payments has already applied its own platform fee at settlement
-- (docs/rent-payments-brief.md §5), and charging commission on it again would bill twice.
--
-- There is at most one statement per mandate per month, and one charge per statement.
-- db/schema.sql carries the identical shape for a fresh install.

BEGIN;

CREATE TABLE IF NOT EXISTS ops.commission_statement (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  mandate_id        BIGINT NOT NULL REFERENCES ops.mandate(id) ON DELETE CASCADE,
  property_id       BIGINT NOT NULL REFERENCES listings.property(id) ON DELETE CASCADE,
  agency_id         BIGINT NOT NULL REFERENCES ops.agency(id) ON DELETE CASCADE,
  period_start      DATE NOT NULL,
  period_end        DATE NOT NULL,
  receipts_zar      NUMERIC(12,2) NOT NULL DEFAULT 0,
  refunds_zar       NUMERIC(12,2) NOT NULL DEFAULT 0,
  gross_zar         NUMERIC(12,2) NOT NULL DEFAULT 0,
  fee_pct           NUMERIC(5,2) NOT NULL,
  commission_zar    NUMERIC(12,2) NOT NULL DEFAULT 0,
  platform_pct      NUMERIC(5,2),                    -- null for the platform's own hosting fee
  platform_cut_zar  NUMERIC(12,2) NOT NULL DEFAULT 0,
  agency_net_zar    NUMERIC(12,2) NOT NULL DEFAULT 0,
  landlord_net_zar  NUMERIC(12,2) NOT NULL DEFAULT 0,
  online_zar        NUMERIC(12,2) NOT NULL DEFAULT 0,
  charge_id         BIGINT,                          -- payments.charge (plain id, no FK)
  charge_kind       TEXT,                            -- hosting_fee | invoice
  raised_by         BIGINT REFERENCES account.users(id),
  raised_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (mandate_id, period_start)
);

CREATE INDEX IF NOT EXISTS commission_statement_property_idx
  ON ops.commission_statement (property_id, period_start DESC);
CREATE INDEX IF NOT EXISTS commission_statement_agency_idx
  ON ops.commission_statement (agency_id, period_start DESC);
CREATE UNIQUE INDEX IF NOT EXISTS commission_statement_charge
  ON ops.commission_statement (charge_id) WHERE charge_id IS NOT NULL;

GRANT USAGE, CREATE ON SCHEMA ops TO acco_owner;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA ops TO acco_owner;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA ops TO acco_owner;

GRANT USAGE ON SCHEMA ops TO acco_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ops TO acco_service;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ops TO acco_service;

COMMIT;
