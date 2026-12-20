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
 * 1. Loopback unless told otherwise. This machine runs a second Postgres on :5432 belonging to
 *    another project, and these statements are written against `accofinder`. Pointing them at the
 *    wrong instance is the one mistake here no rollback fixes, so the tool refuses anything but the
 *    local cluster until --allow-remote says you are aimed at a deployed server on purpose.
 * 2. You name the schemas. One file describes nine schemas, and the development database has all of
 *    them created but only some of their tables — so `apply everything` would quietly build another
 *    service's tables around this feature. The tool prints the inventory and applies only the schemas
 *    you ask for.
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
 * A second Postgres now exists that is not this machine: the deployed one. Two flags carry this tool
 * there, and both are opt-in because the guard above is the point of the tool:
 *
 *   --allow-remote  the host is not loopback (or the port is not 5433) and you mean it. It prints
 *                   the exact server, database and login it is about to write to, and TLS is on for
 *                   that target whatever services/portal/.env says about this machine's cluster: only
 *                   a shell CF_DB_SSL=disable turns it off, and the banner then says TLS: OFF. It also
 *                   refuses to send this machine's `postgres`/`postgres` login anywhere, so name the
 *                   deployed admin with CF_MIGRATE_DB_USER and CF_MIGRATE_DB_PASSWORD.
 *   --bootstrap     create the acco_owner and acco_service roles if the server does not have them
 *                   yet, with passwords taken from CF_OWNER_DB_PASSWORD / CF_SERVICE_DB_PASSWORD and
 *                   never from source. Without it, the first GRANT on a new server fails with
 *                   "role does not exist". It creates roles only, not databases.
 *
 *   --create-schemas  create the schemas that are missing, as well as their tables. Off by default
 *                     because holding CREATE on a schema is a different privilege decision from
 *                     applying a migration, and because the first apply onto a new server has nine
 *                     schemas missing at once: without this flag the tool stops and names them. It
 *                     takes the whole list from the sections you asked for, so an accidental typo in
 *                     --schema creates nothing and says so.
 *
 *   node tools/db-apply.js                        print the inventory (writes nothing)
 *   node tools/db-apply.js --check                exit 1 if the schemas named by --schema are absent
 *   node tools/db-apply.js --schema listings      apply that section only
 *   node tools/db-apply.js --schema listings,applications --seed
 *   node tools/db-apply.js --schema maintenance --seed provider
 *   node tools/db-apply.js --file db/migrations/2026-10-26-auth-hardening.sql
 *
 * `--file` is the migration path: one named .sql under db/, played statement by statement on a
 * single connection so the BEGIN/COMMIT the file carries are real, and rolled back on the first
 * failure. It runs nothing else — no schema inventory, no sections, no re-grants — because a
 * migration grants for itself (see the auth-hardening file) and applying a neighbouring section
 * around it is exactly the surprise this tool was written to refuse.
 *   CF_DB_HOST=acco-postgres-xyz.postgres.database.azure.com CF_DB_PORT=5432 \
 *   CF_MIGRATE_DB_USER=acco_admin CF_MIGRATE_DB_PASSWORD=<that admin's password> \
 *   node tools/db-apply.js --allow-remote --bootstrap --schema account
 *
 * The plain alternative, which needs no tool at all and is what the Azure runbook documents:
 *   psql "sslmode=require host=... dbname=accofinder" -v ON_ERROR_STOP=1 -f db/schema.sql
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
/* The two deployment flags: the guard in main() refuses any target that is not this machine's dev
   cluster until --allow-remote is present, and --bootstrap creates the roles and the extra
   databases a brand-new server does not have yet. */
const ALLOW_REMOTE = argv.includes('--allow-remote');
const BOOTSTRAP = argv.includes('--bootstrap');
/* Creating a schema is a privilege decision, not a migration step, so it stays opt-in: without this
   flag the tool refuses and names the missing schemas. A fresh Azure server has nine of them missing,
   which is the case this exists for. */
const CREATE_SCHEMAS = argv.includes('--create-schemas');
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

/**
 * `--file <path>`: one migration file under db/, played as written. Resolved against the repo root
 * and checked to stay inside db/ — a tool that applies DDL should not take a path from a shell
 * history and end up running something outside the directory the runbook points at.
 */
const FILE_ARG = (() => {
  const next = flag('--file');
  if (!next || String(next).startsWith('--')) return '';
  const raw = String(next).replace(/\\/g, '/');
  const abs = path.resolve(ROOT, raw);
  const rel = path.relative(path.join(ROOT, 'db'), abs);
  if (rel.startsWith('..') || path.isAbsolute(rel) || !abs.toLowerCase().endsWith('.sql')) {
    console.error(`Refused: --file takes a .sql path inside db/ (e.g. db/migrations/x.sql). `
      + `Got ${raw}, which resolves to ${abs}.`);
    process.exit(1);
  }
  return abs;
})();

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
    // No committed password, not even this machine's. The literal that stood here was the development
    // superuser login, published in a public repository, and it is the kind of default a scanner reports
    // and a reader stops trusting. A run that does not name its login now says so by setting name before
    // anything connects, which is the same rule the remote guard below has always applied.
    password: process.env.CF_MIGRATE_DB_PASSWORD || '',
    /* Empty means "decide from the host": a loopback cluster has no TLS, an internet-facing one
       must not be reached without it. verify-full checks the server certificate against the system
       roots; no-verify encrypts but does not check who is answering, which is the only option a
       server with a private CA can use.
       The last field is deliberate: services/portal/.env says CF_DB_SSL=false because this machine's
       Postgres has no certificate, and env() reads that file for every other DB key. A mode that came
       from the dev file must not be able to silence TLS on a server across the internet, so the
       origin is carried along and only a shell value counts as an override. */
    sslMode: pick('CF_DB_SSL', ''),
    sslModeFromShell: process.env.CF_DB_SSL !== undefined && process.env.CF_DB_SSL !== '',
  };
}

/** True when this is not the machine's own dev cluster, so the guards above have to be loud. */
const isRemote = (cfg) => !ALLOWED_HOSTS.includes(cfg.host) || cfg.port !== ALLOWED_PORT;

/** pg's `ssl` option for the requested mode; TLS is mandatory on a remote target by default. */
function sslOption(cfg) {
  const remote = isRemote(cfg);
  // A dev file can say CF_DB_SSL=false; on a remote target only the shell may overrule TLS, so the
  // file's answer is treated as "not asked for" there.
  const asked = cfg.sslModeFromShell ? cfg.sslMode : '';
  const mode = (asked || (remote ? 'verify-full' : 'disable')).toLowerCase();
  if (['disable', 'false', 'no'].includes(mode)) return false;
  if (['no-verify', 'insecure'].includes(mode)) return { rejectUnauthorized: false };
  if (['require', 'verify-ca', 'verify-full', 'true'].includes(mode)) return { rejectUnauthorized: true };
  throw new Error(`CF_DB_SSL is "${cfg.sslMode}" — expected disable, require, no-verify or verify-full`);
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

/**
 * The two roles every service expects and a brand-new server does not have.
 *
 * Roles are cluster-wide, so this runs once against any database. Passwords come from the
 * environment and are never echoed: the DDL below interpolates a quoted value, and the line printed
 * afterwards names the role rather than its secret. A role that already exists is left completely
 * alone — rotating a live app role's password from a laptop is not what --bootstrap is for.
 *
 * Databases are deliberately not created here. A server holds its schemas in one database called
 * `accofinder` (that is what `db/schema.sql` describes and what the development cluster runs), and
 * creating it is a portal action or a single `createdb`, not something to do from inside a tool that
 * is already connected to a database.
 */
async function bootstrap(client) {
  const quote = (v) => `'${String(v).replace(/'/g, "''")}'`;
  for (const role of [
    { name: 'acco_owner', passwordEnv: 'CF_OWNER_DB_PASSWORD' },
    { name: 'acco_service', passwordEnv: 'CF_SERVICE_DB_PASSWORD' },
  ]) {
    const exists = await client.query('select 1 from pg_roles where rolname = $1', [role.name]);
    if (exists.rowCount) { console.log(` role   ${role.name} already exists, left untouched`); continue; }
    const password = process.env[role.passwordEnv];
    if (!password) {
      throw new Error(`--bootstrap must create the role ${role.name}, and ${role.passwordEnv} is not set. `
        + `Set it in the shell for this one command; this role cannot be created passwordless because it LOGINS.`);
    }
    await client.query(`CREATE ROLE ${role.name} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD ${quote(password)}`);
    console.log(` role   created ${role.name} (password taken from ${role.passwordEnv}, not printed)`);
  }
}

/**
 * Plays one migration file on an already-connected client.
 *
 * Statements run in order on this single connection, so the file's own BEGIN/COMMIT is the
 * transaction — which is why the guard block can abort a `DROP COLUMN` and mean it. A failure
 * rolls back rather than leaving half a migration and a confused next reader, and the message is
 * the raw Postgres one: `--file` is used by someone who has the file open, so paraphrasing helps
 * nobody.
 */
async function applyFile(client, file, db) {
  if (!fs.existsSync(file)) {
    console.error(`Refused: --file ${path.relative(ROOT, file)} is not on disk.`);
    process.exitCode = 1;
    return;
  }
  const stmts = statements(fs.readFileSync(file, 'utf8'));
  console.log(`\napplying ${stmts.length} statement(s) from ${path.relative(ROOT, file)} `
    + `to ${db.u}@${db.x}`);
  let done = 0;
  for (const s of stmts) {
    try {
      await client.query(s);
      done++;
      console.log(`  ok  ${SHORT(s)}…`);
    } catch (e) {
      console.error(`\nFAILED after ${done}/${stmts.length}: ${SHORT(s)}\n  ${e.message}`);
      try { await client.query('ROLLBACK'); console.error('rolled back — nothing from this file is committed.'); }
      catch { /* already aborted; the connection close will finish it */ }
      process.exitCode = 1;
      return;
    }
  }
  console.log(`applied ${done}/${done} statement(s) from ${path.basename(file)}`);
}

async function main() {
  const cfg = env();
  let ssl;
  try { ssl = sslOption(cfg); } catch (e) { console.error(`Refused: ${e.message}`); process.exitCode = 1; return; }
  const remote = isRemote(cfg);
  if (remote && !ALLOW_REMOTE) {
    console.error(`Refused: the target is ${cfg.host}:${cfg.port}, which is not this machine's `
      + `development cluster (${ALLOWED_HOSTS.join(', ')}:${ALLOWED_PORT}). That is the guard this `
      + `tool exists for — db/schema.sql is written against \`accofinder\` and the wrong instance `
      + `would take it silently. Pass --allow-remote when you mean a deployed server, and read the `
      + `banner it prints before it writes.`);
    process.exitCode = 1; return;
  }
  /* The dev login is this machine's `postgres`/`postgres`, a name no deployed server has. Sending it
     anyway answers "password authentication failed", which reads like a wrong password rather than a
     missing setting — so the login is asked for by name before anything connects. */
  if (remote && (!process.env.CF_MIGRATE_DB_USER || !process.env.CF_MIGRATE_DB_PASSWORD)) {
    console.error('Refused: the target is not this machine, and the migration login was not given. '
      + 'Set CF_MIGRATE_DB_USER and CF_MIGRATE_DB_PASSWORD to that server\'s admin role — in Azure it is '
      + 'the Administrator login you typed when creating the Flexible Server, never `postgres`. This tool '
      + 'will not send the development login to an internet server.');
    process.exitCode = 1; return;
  }
  /* The same rule, for the local case the remote guard above cannot reach: since 2026-12-20 there is no
     committed password here at all, so a run that does not name one would send an empty string and take
     "password authentication failed" for its trouble. One cause, named, with the variable that fixes it. */
  if (!cfg.password) {
    console.error('Refused: CF_MIGRATE_DB_PASSWORD is not set, and this tool no longer falls back to a '
      + 'committed value. For this machine\'s cluster that is the password you gave the `postgres` role '
      + 'when it was initialised; for a deployed server it is the Azure administrator login, which '
      + 'tools/deploy/apply-2026-12-18.sh exports from the secrets file as AZURE_PG_ADMIN_PASSWORD. Set it '
      + 'in the shell — `$env:CF_MIGRATE_DB_PASSWORD="<the password>"` — and run again. The value is never '
      + 'printed, and never needed in a file.');
    process.exitCode = 1; return;
  }
  if (remote && !cfg.sslModeFromShell && cfg.sslMode) {
    console.log(`Note: ${path.relative(ROOT, ENV_FILE)} says CF_DB_SSL=${cfg.sslMode}, which is right for `
      + `this machine's Postgres and wrong for a server on the internet. TLS stays on for this target; `
      + `set CF_DB_SSL=disable in the shell only if the route really is trusted.`);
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

  const client = new Client({
    host: cfg.host,
    port: cfg.port,
    database: cfg.database,
    user: cfg.user,
    password: cfg.password,
    ssl,
  });
  await client.connect();
  const db = (await client.query('select current_database() x, current_user u')).rows[0];

  /* The connection landed somewhere else. A pooler that was started for one database answers every
     request there whatever dbname it was given, and every "accofinder" schema would then be created
     inside `postgres` — which reads as success and breaks every service that asks for its own
     database. Refusing costs one env fix; applying to the wrong database costs a migration. */
  if (db.x.toLowerCase() !== cfg.database.toLowerCase()) {
    console.error(`Refused: asked for database "${cfg.database}" and the server answered `
      + `"${db.x}" from ${cfg.host}:${cfg.port}. Something between this tool and Postgres ignores `
      + `the database name — usually a pooler pinned to one database, sometimes a port that belongs `
      + `to another cluster. Point CF_DB_HOST / CF_DB_PORT at the server that holds ${cfg.database}.`);
    await client.end();
    process.exitCode = 1; return;
  }

  if (remote) {
    console.log('='.repeat(72));
    console.log(`NOT THE DEV BOX -- writing here:  ${db.u}@${cfg.host}:${cfg.port}/${db.x}`);
    console.log(`TLS: ${ssl ? 'on' : 'OFF (CF_DB_SSL=disable)'}   schemas asked for: ${want.join(',') || 'none, inventory only'}`);
    console.log('='.repeat(72));
  }

  if (BOOTSTRAP) await bootstrap(client);

  if (FILE_ARG) {
    await applyFile(client, FILE_ARG, db);
    await client.end();
    return;
  }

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

  // Which of the asked-for schemas exist. Existence has to be asked before privileges, because
  // `has_schema_privilege()` does not answer false for a missing schema — it raises
  // `schema "account" does not exist`. Every schema is missing on a fresh Azure server, so the single
  // combined query used to die on a raw Postgres error before the tool could say anything useful; the
  // privilege question below now only ever runs against schemas that are there.
  const schemaRows = await client.query(
    `select lower(schema_name) as s from information_schema.schemata where schema_name = any($1::text[])`,
    [want]);
  const haveSchemas = new Set(schemaRows.rows.map((r) => r.s));
  const absent = want.filter((w) => !haveSchemas.has(w));

  if (absent.length) {
    const safe = /^[a-z_][a-z0-9_]*$/;
    if (!CREATE_SCHEMAS) {
      console.error(`\nRefused: ${absent.length} schema(s) asked for do not exist in ${cfg.database}: `
        + `${absent.join(', ')}. This tool applies tables, not schemas, because creating a schema is a `
        + `privilege decision rather than a migration step. On a new server that is the thing you are `
        + `actually trying to do, so re-run with --create-schemas (as the server admin — on Azure that is `
        + `acco_admin), or create them another way and re-run.`);
      await client.end(); process.exitCode = 1; return;
    }
    for (const s of absent) {
      if (!safe.test(s)) {
        console.error(`\nRefused: "${s}" is not a plain identifier, so it will not be interpolated into DDL.`);
        await client.end(); process.exitCode = 1; return;
      }
      try {
        await client.query(`CREATE SCHEMA ${s}`);
        console.log(`  schema ${s} created in ${cfg.database} by ${cfg.user}`);
      } catch (e) {
        console.error(`\nRefused: CREATE SCHEMA ${s} failed as ${cfg.user} — ${e.message}. The role needs `
          + `CREATE on the database ${cfg.database}. On Azure that is acco_admin, not acco_owner or `
          + `acco_service; see docs/deploy-azure.md stage 3.4.`);
        await client.end(); process.exitCode = 1; return;
      }
    }
  }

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
      console.error(`\nRefused: schema ${cs[1]} is not in ${cfg.database} and this tool did not create it `
        + `(it only creates the schemas named by --schema, and only with --create-schemas). Add ${cs[1]} to `
        + `--schema with --create-schemas, or create it another way and re-run.`);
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
