#!/usr/bin/env node
'use strict';

/**
 * Applies part of db/schema.sql to the development Postgres and tells you what is there afterwards.
 *
 * It exists because scripts/db-init.ps1 is gone: db/schema.sql is the single source of truth for
 * every service's tables, and the landlord phases add DDL that has to reach a dev box repeatably.
 *
 * Two deliberate constraints:
 *
 * 1. Loopback only. This machine runs a second Postgres on :5432 belonging to another project, and
 *    these statements are written against `accofinder`. Pointing them at the wrong instance is the
 *    one mistake here no rollback fixes, so the tool refuses anything but the local cluster rather
 *    than trusting a value in an env file.
 * 2. You name the schemas. One file describes seven databases' worth of tables and this dev database
 *    has all of those schemas created but only some of their tables — so `apply everything` would
 *    quietly build another service's tables around this feature. The tool prints the inventory and
 *    applies only the schemas you ask for.
 *
 * It connects as the schema owner, the way db-init.ps1 did (`postgres`, overridable with
 * CF_MIGRATE_DB_USER / CF_MIGRATE_DB_PASSWORD), and never as the app role: services run as
 * `acco_service`, which holds SELECT/INSERT/UPDATE/DELETE and deliberately not CREATE, because an
 * app role that can migrate is one injection away from a redesigned database. ALTER TABLE and
 * CREATE INDEX need ownership, which only the original applier has.
 *
 * After applying it re-runs that schema's grants from db-init.ps1 — GRANT ... ON ALL TABLES only
 * covers tables that exist at that moment, so a new table would otherwise be invisible to the very
 * service whose feature it is. The account section keeps its exception: tenant identity tables stay
 * revoked from acco_service, as they were when db-init created them.
 *
 *   node tools/db-apply.js                        print the inventory (writes nothing)
 *   node tools/db-apply.js --check                exit 1 if the schemas named by --schema are absent
 *   node tools/db-apply.js --schema listings      apply that section only
 *   node tools/db-apply.js --schema listings,applications --seed
 *   node tools/db-apply.js --schema maintenance --seed provider
 */
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');

const ROOT = path.join(__dirname, '..');
const SCHEMA = path.join(ROOT, 'db', 'schema.sql');
const SEED_DIR = path.join(ROOT, 'db', 'seeds');
const ENV_FILE = path.join(ROOT, 'services', 'portal', '.env');

// pg is a service dependency, not a root one: resolve it from the portal so this tool cannot drift
// to a different driver version than the code whose schema it applies.
const requireFromPortal = createRequire(path.join(ROOT, 'services', 'portal', 'package.json'));
const { Client } = requireFromPortal('pg');

const ALLOWED_HOSTS = ['127.0.0.1', 'localhost', '::1'];
const ALLOWED_PORT = 5433;

const argv = process.argv.slice(2);
const flag = (name) => argv[argv.indexOf(name) + 1];
const want = (argv.includes('--schema') ? String(flag('--schema') || '') : '')
  .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const CHECK = argv.includes('--check');
const DO_SEED = argv.includes('--seed');
// Bare `--seed` means the dev fixtures in the order they depend on each other: provider.sql reads
// the units landlord.sql creates, so landlord goes first. `--seed provider` takes one file by name.
const SEED_ARG = (() => {
  const next = flag('--seed');
  return next && !String(next).startsWith('--') ? String(next) : '';
})();
const SEEDS = (SEED_ARG ? SEED_ARG.split(',') : ['landlord', 'provider'])
  .map((n) => n.trim().toLowerCase().replace(/\.sql$/, ''))
  .filter(Boolean)
  .map((n) => path.join(SEED_DIR, `${n}.sql`));

/** The portal's own env reader, so a shell override wins over the file exactly as it does in service. */
function env() {
  const file = {};
  try {
    for (const lineRaw of fs.readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
      const line = lineRaw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      let v = line.slice(eq + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      file[line.slice(0, eq).trim()] = v;
    }
  } catch { /* no .env: the defaults below are this project's development values */ }
  const pick = (k, f) => String(process.env[k] ?? file[k] ?? f);
  return {
    host: pick('CF_DB_HOST', '127.0.0.1'),
    port: Number(pick('CF_DB_PORT', 5433)),
    database: pick('CF_DB_NAME', 'accofinder'),
    // Not CF_DB_USER: that is `acco_service`, the runtime role db-init.ps1 gives SELECT, INSERT,
    // UPDATE and DELETE and deliberately not CREATE, because an app role that can migrate is one
    // injection away from a redesigned database. Migrations run as the owner role db-init used.
    user: process.env.CF_MIGRATE_DB_USER || 'postgres',
    password: process.env.CF_MIGRATE_DB_PASSWORD || 'postgres',
  };
}

/**
 * The privilege block from scripts/db-init.ps1, scoped to the schemas just applied.
 *
 * It has to run after every apply, not only once at provisioning: `GRANT ... ON ALL TABLES IN
 * SCHEMA` covers the tables that exist at that instant, so a table added by this phase would be
 * owned and invisible while the service that needs it stays denied. Same order and same exception
 * as the original — the tenant identity tables are readable by services/account and nobody else.
 */
function grants(schemas) {
  const dml = schemas.filter((s) => s !== 'account');
  const out = [];
  for (const s of schemas) {
    out.push(`GRANT USAGE, CREATE ON SCHEMA ${s} TO acco_owner`,
      `GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA ${s} TO acco_owner`,
      `GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA ${s} TO acco_owner`,
      `GRANT USAGE ON SCHEMA ${s} TO acco_service`);
    if (s === 'account') {
      out.push(`GRANT SELECT ON ALL TABLES IN SCHEMA account TO acco_service`,
        `GRANT DELETE ON account.sessions TO acco_service`,
        `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA account TO acco_service`,
        `GRANT ALL PRIVILEGES ON account.tenant_profiles, account.profile_shares TO acco_owner`,
        `REVOKE ALL ON account.tenant_profiles, account.profile_shares FROM acco_service`);
    }
  }
  if (dml.length) {
    out.push(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${dml.join(', ')} TO acco_service`,
      `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ${dml.join(', ')} TO acco_service`);
  }
  return out;
}

/**
 * Statement splitter. A semicolon inside a string literal, a quoted identifier or a dollar-quoted
 * body does not end a statement, and comments are not code: one CHECK constraint with a semicolon in
 * its message would otherwise cut a CREATE TABLE in half.
 */
function statements(sql) {
  const out = [];
  let buf = '';
  let i = 0;
  const n = sql.length;
  const flush = () => { const s = buf.trim(); if (s) out.push(s); buf = ''; };
  while (i < n) {
    const c = sql[i];
    const d = sql[i + 1];
    if (c === '-' && d === '-') { const nl = sql.indexOf('\n', i); i = nl === -1 ? n : nl + 1; continue; }
    if (c === '/' && d === '*') { const e = sql.indexOf('*/', i + 2); i = e === -1 ? n : e + 2; continue; }
    if (c === "'" || c === '"') {
      const q = c; buf += c; i++;
      while (i < n) {
        if (sql[i] === '\\' && q === "'") { buf += sql[i] + (sql[i + 1] ?? ''); i += 2; continue; }
        if (sql[i] === q) { if (sql[i + 1] === q) { buf += q + q; i += 2; continue; } buf += q; i++; break; }
        buf += sql[i++];
      }
      continue;
    }
    if (c === '$') {
      // A dollar tag is `$name$` and the name may be empty: `$$` is the anonymous form every DO
      // block in this project's seeds uses. Requiring a name split those blocks on their own
      // internal semicolons and Postgres then reported an unterminated quote.
      const tag = /^\$[A-Za-z_0-9]*\$/.exec(sql.slice(i, i + 40));
      if (tag) { const e = sql.indexOf(tag[0], i + tag[0].length); buf += sql.slice(i, e === -1 ? n : e + tag[0].length); i = e === -1 ? n : e + tag[0].length; continue; }
    }
    if (c === ';') { flush(); i++; continue; }
    buf += c; i++;
  }
  flush();
  // Drop statements that are nothing but comments.
  return out.filter((s) => s.split('\n').some((l) => l.trim() && !l.trim().startsWith('--')));
}

/**
 * Which schema each statement belongs to, following the file's own SET search_path. A qualified name
 * wins over the path, because the account section writes account.users without setting a path first.
 */
function tag(sqlText) {
  let p = 'public';
  return statements(sqlText).map((s) => {
    const body = s.replace(/^\s*(?:--[^\n]*\n)+/, '');
    const set = /^\s*SET\s+search_path\s+(?:TO|=)\s*([A-Za-z_0-9"]+)/i.exec(body);
    if (set) { p = set[1].replace(/"/g, '').toLowerCase(); return { s, schema: p, infra: true }; }
    if (/^\s*RESET\s+search_path/i.test(body)) { p = 'public'; return { s, schema: p, infra: true }; }
    const createSchema = /CREATE\s+SCHEMA\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_0-9]+)/i.exec(body);
    if (createSchema) return { s, schema: createSchema[1].toLowerCase(), infra: true };
    const obj = /(?:CREATE\s+(?:OR\s+REPLACE\s+)?(?:UNLOGGED\s+)?(?:TABLE|INDEX|VIEW|MATERIALIZED\s+VIEW|FUNCTION)|ALTER\s+TABLE|INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_0-9."]+)/i.exec(body);
    if (obj) {
      const name = obj[1].replace(/"/g, '').toLowerCase();
      return { s, schema: name.includes('.') ? name.split('.')[0] : p };
    }
    return { s, schema: p };
  });
}

const SHORT = (s) => s.replace(/^\s*(?:--[^\n]*\n)+/, '').replace(/\s+/g, ' ').trim().slice(0, 84);

async function main() {
  const cfg = env();
  if (!ALLOWED_HOSTS.includes(cfg.host)) {
    console.error(`Refused: CF_DB_HOST is "${cfg.host}". db/schema.sql is applied to a loopback `
      + `development database only (${ALLOWED_HOSTS.join(', ')}); another host is not this project's dev box.`);
    process.exitCode = 1; return;
  }
  if (cfg.port !== ALLOWED_PORT) {
    console.error(`Refused: CF_DB_PORT is ${cfg.port}. This machine runs a different Postgres on 5432, `
      + `so the tool pins itself to ${ALLOWED_PORT} instead of trusting a value that could belong to it.`);
    process.exitCode = 1; return;
  }

  const items = tag(fs.readFileSync(SCHEMA, 'utf8'));
  const bySchema = new Map();
  for (const it of items) {
    if (!bySchema.has(it.schema)) bySchema.set(it.schema, { ddl: 0, tables: new Set() });
    const g = bySchema.get(it.schema);
    g.ddl++;
    const t = /CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_0-9."]+)/i.exec(it.s);
    if (t) g.tables.add(t[1].replace(/"/g, '').toLowerCase().split('.').pop());
  }

  const client = new Client({ ...cfg, ssl: false });
  await client.connect();
  const db = (await client.query('select current_database() x, current_user u')).rows[0];
  const present = await client.query(
    `select lower(table_schema) s, lower(table_name) t from information_schema.tables
     where table_schema not in ('pg_catalog','information_schema')`);
  const have = new Set(present.rows.map((r) => `${r.s}.${r.t}`));

  console.log(`${db.x}  ${cfg.host}:${cfg.port}  user ${db.u}`);
  console.log('schema            tables in file   applied   missing');
  const missingAll = [];
  for (const [schema, g] of [...bySchema].sort()) {
    if (schema === 'public') continue;
    const names = [...g.tables];
    const done = names.filter((n) => have.has(`${schema}.${n}`)).length;
    const missing = names.filter((n) => !have.has(`${schema}.${n}`));
    if (missing.length) missingAll.push(...missing.map((n) => `${schema}.${n}`));
    console.log(`${schema.padEnd(16)} ${String(names.length).padStart(5)}  ${String(done).padStart(6)}  ${String(missing.length).padStart(6)}`
      + (missing.length ? `   ${missing.join(', ')}` : ''));
  }

  if (!want.length) {
    console.log(`\nnamed nothing to do: pass --schema <name> (e.g. --schema listings) to apply. `
      + `Nothing above was written to the database.`);
    await client.end();
    return;
  }

  const unknown = want.filter((w) => !bySchema.has(w));
  if (unknown.length) {
    console.error(`Refused: db/schema.sql has no section for ${unknown.join(', ')}. `
      + `Sections present: ${[...bySchema.keys()].sort().join(', ')}.`);
    await client.end(); process.exitCode = 1; return;
  }

  const selected = items.filter((it) => want.includes(it.schema));
  const todo = selected.filter((it) => !it.infra);

  // Preflight the right to write, rather than discovering it halfway through a section.
  const canCreate = await client.query(
    `select s, has_schema_privilege(current_user, s, 'CREATE') crt
       from unnest($1::text[]) s`, [want]);
  const blocked = canCreate.rows.filter((r) => !r.crt).map((r) => r.s);
  if (blocked.length && !CHECK) {
    console.error(`\nRefused: ${cfg.user} cannot create tables in ${blocked.join(', ')}. `
      + `That is the app role's boundary, not a bug — services are granted SELECT/INSERT/UPDATE/DELETE `
      + `and never CREATE. Re-run with CF_MIGRATE_DB_USER set to an owner role (db-init.ps1 used `
      + `postgres; acco_owner holds USAGE, CREATE on these schemas).`);
    await client.end(); process.exitCode = 1; return;
  }

  if (CHECK) {
    const notYet = todo.filter((it) => {
      const t = /CREATE\s+(?:UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_0-9."]+)/i.exec(it.s);
      return t && !have.has(`${it.schema}.${t[1].replace(/"/g, '').toLowerCase().split('.').pop()}`);
    });
    console.log(`\n--check ${want.join(',')}: ${notYet.length} statement(s) not yet applied`);
    for (const it of notYet.slice(0, 12)) console.log(`  to apply  ${SHORT(it.s)}…`);
    await client.end();
    process.exitCode = notYet.length ? 1 : 0;
    return;
  }

  console.log(`\napplying ${selected.length} statement(s) for ${want.join(', ')}`);
  let ok = 0, skipped = 0;
  for (const it of selected) {
    // The dev role owns the tables but not the database, so `CREATE SCHEMA IF NOT EXISTS` fails on
    // its permission check even when the schema is there. Re-creating an existing schema is not
    // this tool's job; missing one is a DBA action and says so rather than half-applying a section.
    const cs = /CREATE\s+SCHEMA\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z_0-9]+)/i.exec(it.s);
    if (cs) {
      const exists = await client.query('select 1 from information_schema.schemata where lower(schema_name) = $1',
        [cs[1].toLowerCase()]);
      if (exists.rowCount) { skipped++; console.log(` skip  schema ${cs[1]} already exists`); continue; }
      console.error(`\nRefused: schema ${cs[1]} is not in ${cfg.database}, and creating it needs a `
        + `privilege this connection does not hold. Ask for it to be created, then re-run.`);
      await client.end(); process.exitCode = 1; return;
    }
    try { await client.query(it.s); ok++; console.log(`  ok  ${SHORT(it.s)}…`); }
    catch (e) { console.error(`\nFAILED: ${SHORT(it.s)}\n  ${e.message}`); await client.end(); process.exitCode = 1; return; }
  }
  console.log(`applied ${ok}/${selected.length}${skipped ? `, skipped ${skipped}` : ''}`);

  console.log(`\nre-granting ${want.join(', ')}`);
  for (const g of grants(want)) {
    try { await client.query(g + ';'); console.log(`  grant  ${g}`); }
    catch (e) { console.error(`\nGRANT FAILED: ${g}\n  ${e.message}`); await client.end(); process.exitCode = 1; return; }
  }

  if (DO_SEED) {
    for (const seedFile of SEEDS) {
      if (!fs.existsSync(seedFile)) { console.error(`--seed asked for ${path.relative(ROOT, seedFile)} and it is not there.`); await client.end(); process.exitCode = 1; return; }
      for (const s of statements(fs.readFileSync(seedFile, 'utf8'))) {
        try { await client.query(s); console.log(`  seed  ${SHORT(s)}…`); }
        catch (e) { console.error(`\nSEED FAILED (${path.basename(seedFile)}): ${SHORT(s)}\n  ${e.message}`); await client.end(); process.exitCode = 1; return; }
      }
    }
  }

  const after = await client.query(
    `select lower(table_schema) s, lower(table_name) t from information_schema.tables
     where table_schema = any($1) order by 1,2`, [want]);
  console.log(`\n${want.join(', ')} now holds:`);
  for (const r of after.rows) console.log(`  ${r.s}.${r.t}`);
  await client.end();
}

main().catch((e) => { console.error(`db-apply failed: ${e.message}`); process.exitCode = 1; });
