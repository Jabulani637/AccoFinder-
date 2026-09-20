'use strict';
/**
 * init-db.js — provisions this service's OWN database (CONTRACTS/ARCHITECTURE §3:
 * one database per service; `acco_payments`, schema `payments`).
 *
 * It does not redesign anything: it takes the payments block of the platform schema
 * (db/schema.sql, between the "payments" and "notifications" banners) and applies it
 * verbatim, with exactly one mechanical change — the `REFERENCES account.users(id)`
 * clauses are stripped, because in a per-service database the account schema does not
 * exist and the contract already says so: "user_id/listing_id etc. are stored as plain
 * IDs with no cross-database foreign keys; the owning API validates them"
 * (ARCHITECTURE §3). The plan seed (landlord_basic / landlord_pro / landlord_agency)
 * ships inside that block with ON CONFLICT DO NOTHING, so this is safe to re-run.
 *
 * Usage:  npm run db:init          (uses services/payments/.env)
 *         node scripts/init-db.js --verbose
 */
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const { Config } = require('../src/core/Config');

const START = '-- ============ payments';
const END = '-- ============ notifications';

class DatabaseInitializer {
  constructor({ config = new Config(), verbose = false } = {}) {
    this.config = config;
    this.schemaPath = config.schemaFile;
    this.verbose = verbose;
  }

  /** The payments block of db/schema.sql, cross-database FKs stripped. */
  loadSql() {
    if (!fs.existsSync(this.schemaPath)) {
      throw new Error(`platform schema not found at ${this.schemaPath}`);
    }
    const full = fs.readFileSync(this.schemaPath, 'utf8').replace(/\r\n/g, '\n');
    const start = full.indexOf(START);
    const end = full.indexOf(END, start + START.length);
    if (start < 0 || end < 0) {
      throw new Error(`could not find the payments block (${START} … ${END}) in db/schema.sql`);
    }
    const block = full.slice(start, end);
    const stripped = block.replace(/REFERENCES\s+account\.users\s*\(\s*id\s*\)(\s+ON\s+DELETE\s+CASCADE)?/gi, '');
    const dropped = (block.match(/REFERENCES\s+account\.users/gi) || []).length;
    return { sql: stripped, droppedFks: dropped };
  }

  /** Additive-only operational indexes for the API surfaces we serve. */
  static operationalSql() {
    return `
      -- look-ups the internal APIs filter on (CONTRACTS §8.4 / §4 services/payments)
      CREATE INDEX IF NOT EXISTS charge_request_idx    ON payments.charge (request_id) WHERE request_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS charge_listing_idx    ON payments.charge (listing_id)  WHERE listing_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS charge_created_idx    ON payments.charge (created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS payout_user_idx       ON payments.payout (user_id, status);
      CREATE INDEX IF NOT EXISTS payout_created_idx    ON payments.payout (created_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS sub_user_idx          ON payments.subscription (user_id, status);
      CREATE INDEX IF NOT EXISTS money_history_idx     ON payments.money_history (table_name, row_id, id);
      CREATE INDEX IF NOT EXISTS money_history_at_idx  ON payments.money_history (at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS gateway_event_type_idx ON payments.gateway_event (type, id DESC);
      CREATE INDEX IF NOT EXISTS pay_events_idx        ON payments.events (type, id);
      CREATE INDEX IF NOT EXISTS charge_gateway_ref_idx ON payments.charge (gateway_ref) WHERE gateway_ref IS NOT NULL;
      CREATE INDEX IF NOT EXISTS payout_gateway_ref_idx ON payments.payout (gateway_ref) WHERE gateway_ref IS NOT NULL;
    `;
  }

  /**
   * Least-privilege grant for the deploy role (docs/CONVENTIONS.md "Configuration":
   * service roles get DML on their own schema, never DDL). Skips silently when the
   * role does not exist on this server.
   */
  static grantsSql() {
    return `
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'acco_service') THEN
          GRANT USAGE ON SCHEMA payments TO acco_service;
          GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA payments TO acco_service;
          GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA payments TO acco_service;
          ALTER DEFAULT PRIVILEGES IN SCHEMA payments
            GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO acco_service;
          ALTER DEFAULT PRIVILEGES IN SCHEMA payments
            GRANT USAGE, SELECT ON SEQUENCES TO acco_service;
        END IF;
      END
      $$;
    `;
  }

  async connect(database) {
    const client = new Client({ ...this.config.db, database, ssl: false });
    client.on('error', (err) => this.log(`client error: ${err.message}`));
    await client.connect();
    return client;
  }

  async run() {
    const { sql, droppedFks } = this.loadSql();
    const target = this.config.db.database;

    let admin = null;
    try {
      admin = await this.connect('postgres');
    } catch (err) {
      throw new Error(
        `Cannot reach Postgres at ${this.config.db.host}:${this.config.db.port} as ${this.config.db.user}: ${err.message}\n`
        + '   Fix CF_DB_* in services/payments/.env, or create the database manually:\n'
        + '   psql -h 127.0.0.1 -p 5433 -U postgres -c "CREATE DATABASE acco_payments"'
      );
    }
    try {
      const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [target]);
      if (exists.rowCount === 0) {
        await admin.query(`CREATE DATABASE ${target}`);
        this.log(`created database ${target}`);
      } else {
        this.log(`database ${target} already exists`);
      }
    } finally {
      await admin.end();
    }

    const client = await this.connect(target);
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query(DatabaseInitializer.operationalSql());
      await client.query(DatabaseInitializer.grantsSql());
      await client.query('COMMIT');
      this.log(`applied payments schema (schema "${this.config.dbSchema}", ${droppedFks} cross-database FK reference(s) stripped per ARCHITECTURE §3)`);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw new Error(`schema apply failed: ${err.message}`);
    }

    const report = await this.verify(client);
    await client.end();
    return report;
  }

  async verify(client) {
    const tables = await client.query(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = $1 ORDER BY table_name`,
      [this.config.dbSchema]
    );
    const plans = await client.query(
      'SELECT code, name, amount_zar, period FROM payments.plan ORDER BY amount_zar'
    );
    const uniq = await client.query(
      `SELECT count(*)::int AS n FROM pg_constraint c
         JOIN pg_namespace n ON n.oid = c.connamespace
        WHERE n.nspname = $1 AND c.contype = 'u'
          AND c.conname = 'gateway_event_source_event_id_key'`,
      [this.config.dbSchema]
    );
    return { tables: tables.rows.map((r) => r.table_name), plans: plans.rows, webhookDedupeKey: uniq.rows[0].n === 1 };
  }

  log(msg) {
    if (this.verbose) process.stdout.write(`[payments] INFO db:init ${msg}\n`);
  }

  static async main() {
    const verbose = process.argv.includes('--verbose') || process.argv.includes('-v');
    const init = new DatabaseInitializer({ verbose });
    process.stdout.write(`[payments] INFO db:init target ${init.config.db.host}:${init.config.db.port}/${init.config.db.database}\n`);
    const report = await init.run();
    process.stdout.write(`[payments] INFO tables  ${report.tables.join(', ')}\n`);
    process.stdout.write(`[payments] INFO plans   ${report.plans.map((p) => `${p.code}=R${p.amount_zar}/${p.period}`).join('  ')}\n`);
    process.stdout.write(`[payments] INFO gateway_event UNIQUE(source,event_id) dedupe key present: ${report.webhookDedupeKey ? 'yes' : 'NO'}\n`);
    if (!report.webhookDedupeKey) throw new Error('webhook idempotency key missing — refusing to report success');
  }
}

if (require.main === module) {
  DatabaseInitializer.main().catch((err) => {
    process.stderr.write(`[payments] FATAL db:init ${err.message}\n`);
    process.exit(1);
  });
}

module.exports = { DatabaseInitializer, START, END };
