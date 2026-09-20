#!/usr/bin/env node
/**
 * db-init.mjs — provision this service's OWN database (docs/ARCHITECTURE.md §3:
 * "each service owns its schema and its database", user mandate for the notify
 * engine: `acco_notify`, schema `notify`, on Postgres at 127.0.0.1:5433).
 *
 *   npm run db:init            # create acco_notify if absent, apply the notify DDL
 *
 * It reads the `notify` section out of the canonical db/schema.sql — the schema is
 * NOT redesigned here, only made portable in two honest ways:
 *
 *   1. `REFERENCES account.users(id)` is stripped. A foreign key cannot cross a
 *      database boundary, and §3 explicitly prescribes "plain IDs with no
 *      cross-database foreign keys"; identity is resolved over HTTP instead.
 *   2. The extensions the contract needs but the original DDL predates are applied as
 *      idempotent ALTERs/CREATEs (db/schema.sql is the platform's canonical file and
 *      is not edited from this service, so anything new lives here):
 *        notification.owner_user_id  — whose entitlement/usage this is
 *        entitlement.plan_code       — which paid tier justified the toggle
 *        notify.recipient_contact    — the address snapshot (see ContactRepo)
 *        notify.recipient_preference — the recipient's own channel opt-out
 *                                      (src/models/Preferences.js)
 *
 * Everything is CREATE … IF NOT EXISTS / ADD COLUMN IF NOT EXISTS, so re-running it
 * is safe.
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

const log = (msg) => process.stdout.write(`[db:init] ${msg}\n`);
const fail = (msg) => {
  process.stderr.write(`[db:init] ERROR ${msg}\n`);
  process.exit(1);
};

function readSchemaFile() {
  const file = path.join(repoRoot, 'db', 'schema.sql');
  if (!existsSync(file)) fail(`canonical schema not found at ${file}`);
  return readFileSync(file, 'utf8');
}

/** The `notify` section, from its banner comment to the RESET that closes it. */
function extractNotifySection(sql) {
  const match = /-- =+ notifications[\s\S]*?RESET search_path;/.exec(sql);
  if (!match) fail('could not find the notify section in db/schema.sql');
  return match[0]
    .replace(/SET search_path TO notify;/, '')
    .replace(/RESET search_path;/, '');
}

/**
 * Cross-database FKs cannot exist; every other REFERENCES stays (delivery →
 * notification is inside acco_notify).
 */
function stripCrossDbFks(section) {
  return section.replace(/\s+REFERENCES\s+account\.users\s*\(\s*id\s*\)/gi, '');
}

/**
 * Statement splitter for the notify section: line comments stripped, split on ";".
 * Precondition (checked by the caller's regex source): that section contains no
 * dollar-quoted bodies and no semicolon inside a string literal.
 */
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
  // Whose entitlement gates this notification and whose usage_log row it grows.
  `ALTER TABLE notify.notification ADD COLUMN IF NOT EXISTS owner_user_id BIGINT`,
  `CREATE INDEX IF NOT EXISTS notification_owner_idx ON notify.notification (owner_user_id)`,
  // Which paid plan justified turning a premium channel on (set from payments §8.6).
  `ALTER TABLE notify.entitlement ADD COLUMN IF NOT EXISTS plan_code TEXT`,
  // How the engine can address email/SMS for a bare recipient_user_id (ContactRepo).
  `CREATE TABLE IF NOT EXISTS notify.recipient_contact (
     recipient_user_id BIGINT PRIMARY KEY,
     email             TEXT,
     phone             TEXT,
     full_name         TEXT,
     source            TEXT NOT NULL DEFAULT 'session',
     updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,

  // The RECIPIENT's own consent (src/models/Preferences.js): "no row" means consented,
  // so a trigger behaves exactly as it did before this table existed. Only that user's
  // own PUT /api/mine/preferences writes it — no other service can mute anyone.
  `CREATE TABLE IF NOT EXISTS notify.recipient_preference (
     recipient_user_id BIGINT PRIMARY KEY,
     email_enabled     BOOLEAN NOT NULL DEFAULT true,
     sms_enabled       BOOLEAN NOT NULL DEFAULT true,
     muted_kinds       TEXT[] NOT NULL DEFAULT '{}',
     updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
];

const GRANTS = [
  `GRANT USAGE ON SCHEMA notify TO acco_service`,
  `GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA notify TO acco_service`,
  `GRANT DELETE ON notify.events TO acco_service`,
  `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA notify TO acco_service`,
  `GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA notify TO acco_owner`,
  `GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA notify TO acco_owner`,
];

async function createDatabase(client) {
  try {
    await client.query(`CREATE DATABASE ${config.db.database}`);
    log(`created database ${config.db.database}`);
  } catch (err) {
    if (err.code === '42P04') log(`database ${config.db.database} already exists`);
    else throw err;
  }
}

async function roleExists(client, name) {
  const row = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [name]);
  return row.rows.length > 0;
}

async function main() {
  const admin = new pg.Client({ ...config.db, database: ADMIN_DB });
  await admin.connect().catch((err) => fail(`cannot reach PostgreSQL at ${config.db.host}:${config.db.port} — ${err.message}`));
  log(`connected to ${config.db.host}:${config.db.port} as ${config.db.user} (maintenance db ${ADMIN_DB})`);

  try {
    await createDatabase(admin);

    const app = new pg.Client({ ...config.db });
    await app.connect();
    log(`applying the notify section of db/schema.sql to ${config.db.database}`);
    await app.query('CREATE SCHEMA IF NOT EXISTS notify');
    // The section writes unqualified names under `SET search_path TO notify`; we hold
    // that path for the whole session instead of shipping a SET inside the DDL.
    await app.query('SET search_path TO notify, public');
    const section = stripCrossDbFks(extractNotifySection(readSchemaFile()));
    let applied = 0;
    for (const statement of splitStatements(section)) {
      await app.query(statement);
      applied += 1;
    }
    log(`${applied} DDL statements applied`);

    for (const statement of EXTENSIONS) {
      await app.query(statement);
    }
    log(`${EXTENSIONS.length} contract extensions applied (owner_user_id, plan_code, recipient_contact, recipient_preference)`);

    for (const role of ['acco_service', 'acco_owner']) {
      if (!(await roleExists(admin, role))) {
        log(`role ${role} does not exist yet — skipping grants (root scripts/db-init.ps1 creates them)`);
        continue;
      }
      for (const statement of GRANTS.filter((s) => s.endsWith(`TO ${role}`))) {
        await app.query(statement);
      }
      log(`granted notify privileges to ${role}`);
    }

    const tables = await app.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'notify' ORDER BY table_name`
    );
    log(`tables in ${config.db.database}.notify: ${tables.rows.map((r) => r.table_name).join(', ')}`);
    await app.end();
  } finally {
    await admin.end();
  }
  log(`ready — start the engine with "npm start" (${config.db.database} @ :${config.db.port})`);
}

main().catch((err) => fail(err.stack || err.message));
