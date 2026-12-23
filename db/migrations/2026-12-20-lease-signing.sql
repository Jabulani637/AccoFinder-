-- AccoFinder · embedded lease signing, 2026-12-20
--
-- What this file is: the data half of the lease-signing desk. A host or an agency puts a lease
-- PDF (their own, or the one AccoFinder generates) in front of the parties, marks where each
-- signature and each filled value goes, and the parties sign it in the browser. The four tables
-- below hold the agreement, its signers, its placed fields and the evidence trail. Everything
-- else in the feature reads these four and writes none of the others.
--
-- Why a `signing` schema rather than columns on what exists:
--
--   * `lease` (schema.sql:1952, owned by `services/payments`) is a money contract — the schedule a
--     bill is raised under. A signature is not a schedule. A lease can be signed before the first
--     bill exists and can be signed and then never billed; coupling the two would make an aborted
--     signing hold a row the rent pass reads. `agreement.lease_id` is the seam, nullable, filled
--     when somebody raises the tenancy.
--   * `ops.document` (schema.sql:2572) is a vault of paper that already exists: a certificate, an
--     insurance policy, a signed mandate photographed after the fact. It has no parties, no
--     positions and no state machine. A signed lease ends up in it (the completed PDF is filed
--     there by the desk) but it cannot be where the signing lives.
--   * `maintenance.contract` is host↔provider, not host↔tenant.
--
-- Deliberate shape decisions:
--
--   * Field positions are **fractions of the page** (0..1), not points. The placement screen draws
--     a page at whatever scale fits the browser, and a signature put at `x=312` on a 196pt-scaled
--     render is a different place on the paper than `x=312` on the A4 original. A fraction survives
--     the render size, a phone screen, a zoom, and a page whose media box is not the size you
--     assumed. `PdfDesk.stamp` multiplies by the page it is actually drawing on.
--   * `field.signer_id` is NOT NULL: a field is placed *for a person*, and the desk's UI makes that
--     the only way to place one. An unassigned field would be a blank on somebody's page with no
--     door that can fill it.
--   * Both bearer credentials are stored **hashed** (`token_hash`, `code_hash`), unlike
--     `ops.member.token` and `ops.agency.token`, which are plaintext and predate this. The
--     difference is what the credential buys: an accepted invite lets a person join a building's
--     staff list, this one lets a person bind another person's name to a lease. A database dump
--     must not be a set of signatures. The ceremony hashes what the URL carries and looks the row
--     up by the digest, so nothing needs the raw value to be recoverable.
--   * `event` is append-only, and it is not a log of what the code did — it is the record of what
--     the parties agreed to, and `certificate` is assembled from it at completion. A row that can
--     be UPDATEd is not evidence, which is why the repository in this feature has no update or
--     delete statement against this table, and why the address a signer arrived from is stored as
--     `ip_class` + `ip_fingerprint` (docs/CONVENTIONS.md, "an IP is a person's position on the
--     network") rather than as the address itself.
--   * A completed agreement is never deleted and a voided one is never erased: `void` carries a
--     reason the way `role_application.reason` does, so the question "why is there no lease for
--     this flat" has an answer a year later.
--   * `status` on `signer` has no `canceled` twin of the agreement's `void`: a signer who does not
--     sign is `revoked`, which is what the host actually did to them.
--
-- Privileges follow the estate rule (db/migrations/2026-11-25-inventory-housing.sql:594): GRANT ON
-- ALL TABLES only covers tables that exist at the moment it runs, so they are re-asserted here for
-- the deployed database and by tools/db-apply.js for this machine's.

CREATE SCHEMA IF NOT EXISTS signing;
SET search_path TO signing;

-- ---------------------------------------------------------------------------
-- The document, its parties and their positions
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS agreement (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ref            TEXT NOT NULL
                   GENERATED ALWAYS AS ('AF-L-' || lpad(id::text, 6, '0')) STORED,
  -- Whose desk this sits on. For a host it is the host; for an agency's member it is the agency
  -- principal, resolved by the scope (`scope.landlordId`) rather than by whoever clicked, so a
  -- housekeeper's upload is still the owner's document.
  owner_user_id  BIGINT NOT NULL REFERENCES account.users(id),
  created_by     BIGINT REFERENCES account.users(id),
  property_id    BIGINT REFERENCES listings.property(id) ON DELETE SET NULL,
  listing_id     BIGINT,
  application_id BIGINT,
  title          TEXT NOT NULL,
  kind           TEXT NOT NULL DEFAULT 'lease'
                   CHECK (kind IN ('lease','additional_terms','condition_report','mandate','guarantee','other')),
  origin         TEXT NOT NULL DEFAULT 'upload' CHECK (origin IN ('upload','template')),
  template_code  TEXT NOT NULL DEFAULT '',
  status         TEXT NOT NULL DEFAULT 'draft'
                   CHECK (status IN ('draft','in_review','sent','completed','void','expired')),
  -- The unsigned paper. `source_sha256` is what the first party was shown: if the bytes the host
  -- uploaded are not the bytes the parties signed, the audit trail would be describing a document
  -- nobody saw.
  source_key     TEXT NOT NULL DEFAULT '',
  source_sha256  TEXT NOT NULL DEFAULT '',
  source_name    TEXT NOT NULL DEFAULT '',
  page_count     INT NOT NULL DEFAULT 0 CHECK (page_count >= 0),
  -- [{page,width,height}] in PDF points, read once at intake. Fractions are stored per field; this
  -- is what turns them back into points, and it is kept rather than re-read from the file so a
  -- placement survives a corrupt or replaced byte store.
  pages          JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- The signed paper. Empty until every required field is stamped.
  final_key      TEXT NOT NULL DEFAULT '',
  final_sha256   TEXT NOT NULL DEFAULT '',
  -- The certificate page appended to `final_key`, as data first: a page the parties can read, and
  -- the same facts the desk can query without opening a PDF.
  certificate    JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- The commercial facts, copied from the application where one is attached and editable by the
  -- host where it is not. They are what the generated template fills and what a dispute reads
  -- first, so they belong to the agreement rather than to a field.
  rent_zar       NUMERIC(12,2) CHECK (rent_zar IS NULL OR rent_zar >= 0),
  deposit_zar    NUMERIC(12,2) CHECK (deposit_zar IS NULL OR deposit_zar >= 0),
  starts_on      DATE,
  ends_on        DATE,
  lease_id       BIGINT,
  signed_count   SMALLINT NOT NULL DEFAULT 0,
  signer_count   SMALLINT NOT NULL DEFAULT 0,
  expires_at     TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at        TIMESTAMPTZ,
  completed_at   TIMESTAMPTZ,
  void_at        TIMESTAMPTZ,
  void_note      TEXT NOT NULL DEFAULT '',
  CHECK (ends_on IS NULL OR starts_on IS NULL OR ends_on > starts_on)
);

CREATE INDEX IF NOT EXISTS agreement_owner_idx ON agreement (owner_user_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS agreement_property_idx ON agreement (property_id, status);
CREATE INDEX IF NOT EXISTS agreement_application_idx ON agreement (application_id) WHERE application_id IS NOT NULL;
-- The sweep that expires an unanswered request needs to find open ones by their deadline without
-- walking every agreement a host has ever drafted.
CREATE INDEX IF NOT EXISTS agreement_expiry_idx ON agreement (expires_at, id)
  WHERE status IN ('draft','in_review','sent');

-- ---------------------------------------------------------------------------
-- A party, their credential, and what their signature was
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS signer (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  agreement_id  BIGINT NOT NULL REFERENCES agreement(id) ON DELETE CASCADE,
  -- 1..n. `position` is the order the parties are asked, and the reason it exists: a tenant who
  -- signs first is signing a document the host has not yet bound, and both of them want to know
  -- whose name went on first. A single-signer agreement is position 1 like any other.
  position      SMALLINT NOT NULL DEFAULT 1 CHECK (position >= 1),
  role          TEXT NOT NULL DEFAULT 'tenant'
                  CHECK (role IN ('tenant','co_tenant','host','agency','witness','guarantor','landlord_agent','other')),
  full_name     TEXT NOT NULL,
  email         TEXT NOT NULL DEFAULT '',
  phone         TEXT NOT NULL DEFAULT '',
  -- The member, when the signer holds an account. Identity is read over HTTP (account §1) and never
  -- joined, so this is a plain id and a signer without one is signed for by link and code alone.
  user_id       BIGINT,
  -- sha256 of the 48-hex link credential. Looked up by digest; never printed anywhere after the
  -- link is shown to the host.
  token_hash    TEXT NOT NULL,
  -- sha256 of the current email/SMS code plus the token, so a code is only worth anything inside
  -- one ceremony. NULL until a code is issued; a signer who is already a member and already at
  -- their own desk does not need one.
  code_hash     TEXT,
  code_sent_at  TIMESTAMPTZ,
  code_expires_at TIMESTAMPTZ,
  code_attempts SMALLINT NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','delivered','viewed','signed','declined','revoked')),
  -- How the name was made a mark: a drawn path or a typed name set in the script face. Both are
  -- the signer's own declaration; the difference is only what the page shows.
  signature_kind TEXT CHECK (signature_kind IS NULL OR signature_kind IN ('drawn','typed')),
  signature_key  TEXT,
  -- The sentence they ticked, in the words it had at the time. Consent wording changes; a signature
  -- must be readable against the consent that stood under it.
  consent_text   TEXT NOT NULL DEFAULT '',
  ip_class       TEXT NOT NULL DEFAULT '',
  ip_fingerprint TEXT NOT NULL DEFAULT '',
  user_agent     TEXT NOT NULL DEFAULT '',
  viewed_at      TIMESTAMPTZ,
  signed_at      TIMESTAMPTZ,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (agreement_id, position)
);

CREATE INDEX IF NOT EXISTS signer_agreement_idx ON signer (agreement_id, position);
CREATE UNIQUE INDEX IF NOT EXISTS signer_token_idx ON signer (token_hash);
CREATE INDEX IF NOT EXISTS signer_user_idx ON signer (user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS signer_email_idx ON signer (lower(email)) WHERE email <> '';

-- ---------------------------------------------------------------------------
-- Where each mark goes
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS field (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  agreement_id BIGINT NOT NULL REFERENCES agreement(id) ON DELETE CASCADE,
  signer_id    BIGINT NOT NULL REFERENCES signer(id) ON DELETE CASCADE,
  page         SMALLINT NOT NULL CHECK (page >= 1),
  kind         TEXT NOT NULL CHECK (kind IN ('signature','initials','date','text','checkbox')),
  label        TEXT NOT NULL DEFAULT '',
  -- Left/bottom/top/height as fractions of the page (0..1). `y` is measured from the TOP of the
  -- page, because that is what a person clicking a picture of a page means; the PDF's bottom-left
  -- origin is PdfDesk's problem, not the desk's or the browser's.
  x            NUMERIC(9,6) NOT NULL CHECK (x >= 0 AND x <= 1),
  y            NUMERIC(9,6) NOT NULL CHECK (y >= 0 AND y <= 1),
  w            NUMERIC(9,6) NOT NULL CHECK (w > 0 AND w <= 1),
  h            NUMERIC(9,6) NOT NULL CHECK (h > 0 AND h <= 1),
  required     BOOLEAN NOT NULL DEFAULT true,
  -- The value a text/date/checkbox field carries when it is not the signer's own answer: a name,
  -- an address, a rent copied from the application. Stamped at send, so a party reads a filled
  -- document rather than a form.
  preset       TEXT NOT NULL DEFAULT '',
  value        TEXT NOT NULL DEFAULT '',
  font_size    SMALLINT NOT NULL DEFAULT 12 CHECK (font_size BETWEEN 6 AND 36),
  stamped_at   TIMESTAMPTZ,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS field_agreement_idx ON field (agreement_id, page);
CREATE INDEX IF NOT EXISTS field_signer_idx ON field (signer_id);

-- ---------------------------------------------------------------------------
-- The evidence trail
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS event (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  agreement_id   BIGINT NOT NULL REFERENCES agreement(id) ON DELETE CASCADE,
  signer_id      BIGINT,
  actor_user_id  BIGINT,
  kind           TEXT NOT NULL,
  detail         JSONB NOT NULL DEFAULT '{}'::jsonb,
  ip_class       TEXT NOT NULL DEFAULT '',
  ip_fingerprint TEXT NOT NULL DEFAULT '',
  user_agent     TEXT NOT NULL DEFAULT '',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS event_agreement_idx ON event (agreement_id, id);
CREATE INDEX IF NOT EXISTS event_signer_idx ON event (signer_id, id) WHERE signer_id IS NOT NULL;

RESET search_path;

-- Deployed databases need this explicitly; tools/db-apply.js re-runs it for this machine's cluster.
GRANT USAGE ON SCHEMA signing TO acco_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA signing TO acco_service;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA signing TO acco_service;
GRANT USAGE, CREATE ON SCHEMA signing TO acco_owner;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA signing TO acco_owner;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA signing TO acco_owner;
