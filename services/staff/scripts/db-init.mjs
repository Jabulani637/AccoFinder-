#!/usr/bin/env node
/**
 * db-init.mjs — provision this service's OWN database (docs/ARCHITECTURE.md §3,
 * CONTRACTS §8.3 "staff writes only acco_staff"): database `acco_staff`, schema
 * `staff`, on the PostgreSQL at 127.0.0.1:5433.
 *
 *   npm run db:init      # create acco_staff if absent, apply the staff DDL + grants
 *
 * It reads the `staff` section out of the canonical db/schema.sql — the schema is not
 * redesigned here, only made portable in the two ways the v2 split requires:
 *
 *   1. `REFERENCES listings.listing(id)` / `REFERENCES account.users(id)` are
 *      stripped. A foreign key cannot cross a database boundary, and §3 prescribes
 *      "plain IDs with no cross-database foreign keys" — the listing and the account
 *      behind an ID are resolved over HTTP instead (§8.1, §1).
 *   2. Two additions the canonical DDL predates are applied as idempotent
 *      CREATE/ALTERs (db/schema.sql is the platform's file and is not edited from
 *      inside a service, so anything new lives here):
 *        staff.user_admin_log.ok  — did the identity service accept the action, so a
 *                                   refused/failed attempt is still on the audit trail
 *        staff.events             — this service's own outbox (§3.4), pulled by
 *                                   GET /api/events?after_id= with X-Internal-Token
 *
 * Everything is CREATE … IF NOT EXISTS / ADD COLUMN IF NOT EXISTS, so re-running is
 * safe, and nothing in this file touches accofinder, account.*, listings.* or
 * maintenance.*.
 */
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import pg from 'pg';

const here = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.join(here, '..');
const repoRoot = path.join(rootDir, '..', '..');
const require = createRequire(import.meta.url);
const { Config } = require('../src/core/Config.js');

const config = new Config({ rootDir });
const ADMIN_DB = process.env.CF_ADMIN_DB || 'postgres';
const SERVICE_USER = process.env.CF_DB_USER || 'acco_service';
const OWNER_USER = 'acco_owner';

const log = (msg) => process.stdout.write(`[staff db:init] ${msg}\n`);
const fail = (msg) => {
  process.stderr.write(`[staff db:init] ERROR ${msg}\n`);
  process.exit(1);
};

function readSchemaFile() {
  const file = path.join(repoRoot, 'db', 'schema.sql');
  if (!existsSync(file)) fail(`canonical schema not found at ${file}`);
  return readFileSync(file, 'utf8');
}

/** The `staff` section, from its banner comment to the banner that follows it. */
function extractStaffSection(sql) {
  const match = /-- =+ staff \(owned by services\/staff\) =+([\s\S]*?)(?=-- =+ platform event outbox)/.exec(sql);
  if (!match) fail('could not find the staff section in db/schema.sql');
  return match[1].replace(/SET search_path TO staff;/, '');
}

/** Cross-database FKs cannot exist; nothing else in this section references a table. */
function stripCrossDbFks(section) {
  return section.replace(/\s+REFERENCES\s+(?:listings\.listing|account\.users)\s*\(\s*id\s*\)/gi, '');
}

/** Line comments stripped, split on ";" — this section has no dollar-quoted bodies. */
function splitStatements(sql) {
  return sql
    .split(/\r?\n/)
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 1);
}

const EXTENSIONS = [
  // The outcome of the identity/provider call this row documents: a refused action
  // is still an action staff took, and /audit must be able to show it (UserController).
  `ALTER TABLE staff.user_admin_log ADD COLUMN IF NOT EXISTS ok BOOLEAN NOT NULL DEFAULT true`,
  `CREATE INDEX IF NOT EXISTS user_admin_log_target_idx ON staff.user_admin_log (target_id, at DESC)`,
  `CREATE INDEX IF NOT EXISTS user_admin_log_at_idx ON staff.user_admin_log (at DESC)`,
  `CREATE INDEX IF NOT EXISTS review_log_listing_idx ON staff.review_log (listing_id, at DESC)`,
  `CREATE INDEX IF NOT EXISTS review_log_reviewer_idx ON staff.review_log (reviewer_id, at DESC)`,
  // This service's outbox (§3.4): consumers tail it through GET /api/events, exactly
  // like platform.events elsewhere, but scoped to staff's own decisions.
  `CREATE TABLE IF NOT EXISTS staff.events (
     id       BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
     type     TEXT NOT NULL,
     actor    TEXT NOT NULL DEFAULT '',
     payload  JSONB NOT NULL DEFAULT '{}'::jsonb,
     at       TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS events_type_idx ON staff.events (type, id)`,
];

const GRANTS = [
  `GRANT USAGE ON SCHEMA staff TO ${SERVICE_USER}`,
  `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA staff TO ${SERVICE_USER}`,
  `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA staff TO ${SERVICE_USER}`,
  `GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA staff TO ${OWNER_USER}`,
  `GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA staff TO ${OWNER_USER}`,
];

async function createDatabase(admin) {
  try {
    await admin.query(`CREATE DATABASE ${config.db.database}`);
    log(`created database ${config.db.database}`);
  } catch (err) {
    if (err.code === '42P04') log(`database ${config.db.database} already exists`);
    else throw err;
  }
  // New databases inherit template1, so the service role needs an explicit CONNECT.
  await admin.query(`GRANT CONNECT ON DATABASE ${config.db.database} TO ${SERVICE_USER}`);
}

async function roleExists(admin, name) {
  const row = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [name]);
  return row.rows.length > 0;
}

async function main() {
  const admin = new pg.Client({ ...config.dbAdmin, database: ADMIN_DB });
  await admin.connect().catch((err) => fail(`cannot reach PostgreSQL as ${config.dbAdmin.user} at ${config.dbAdmin.host}:${config.dbAdmin.port} — ${err.message}`));
  log(`connected to ${config.dbAdmin.host}:${config.dbAdmin.port} (maintenance db ${ADMIN_DB})`);

  let app = null;
  try {
    await createDatabase(admin);

    app = new pg.Client({ ...config.db });
    await app.connect();
    log(`applying the staff section of db/schema.sql to ${config.db.database}`);

    await app.query('CREATE SCHEMA IF NOT EXISTS staff AUTHORIZATION CURRENT_USER');
    await app.query('SET search_path TO staff, public');

    let applied = 0;
    for (const statement of splitStatements(stripCrossDbFks(extractStaffSection(readSchemaFile())))) {
      await app.query(statement);
      applied += 1;
    }
    log(`${applied} DDL statements applied (staff.review_log, staff.user_admin_log)`);

    for (const statement of EXTENSIONS) await app.query(statement);
    log(`${EXTENSIONS.length} statements applied (ok column, indexes, staff.events outbox)`);

    if (await roleExists(admin, SERVICE_USER)) {
      for (const statement of GRANTS.filter((s) => s.endsWith(`TO ${SERVICE_USER}`))) await app.query(statement);
      log(`granted staff privileges to ${SERVICE_USER}`);
    } else {
      log(`role ${SERVICE_USER} does not exist yet — skipping its grants`);
    }
    if (await roleExists(admin, OWNER_USER)) {
      for (const statement of GRANTS.filter((s) => s.endsWith(`TO ${OWNER_USER}`))) await app.query(statement);
      log(`granted staff privileges to ${OWNER_USER}`);
    }

    const tables = await app.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'staff' ORDER BY table_name`
    );
    log(`tables in ${config.db.database}.staff: ${tables.rows.map((r) => r.table_name).join(', ')}`);
  } finally {
    if (app) await app.end();
    await admin.end();
  }
  log(`ready — start the portal with "npm start" (${config.db.database} on :${config.port})`);
}

main().catch((err) => fail(err.stack || err.message));
