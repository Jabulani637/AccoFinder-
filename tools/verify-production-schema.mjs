#!/usr/bin/env node
/**
 * tools/verify-production-schema.mjs — read-only proof that every committed migration is in the database.
 *
 * Why this exists. `db/migrations/` has no ledger table: applying a file is something a person does with
 * tools/db-apply.js, and nothing in the database records that it happened. So "did the migrations land?"
 * has only one honest answer, which is to read the catalogue and compare it with the DDL the repository
 * says should be there. That is what this does, and it does nothing else — it opens one read-only
 * transaction and issues no statement that can write.
 *
 * It also covers the half a table list cannot: the 2026-12-15/16 grants, the 2026-12-18 trio, and the
 * notify tables that exist only in db/schema.sql because notify was provisioned from the schema file
 * rather than from a migration.
 *
 * Usage — the credential comes from the environment and is never printed, not even as a prefix:
 *
 *   $env:CF_DB_HOST      = "<the flexible server's FQDN>"
 *   $env:CF_DB_PORT      = "5432"
 *   $env:CF_DB_NAME      = "accofinder"
 *   $env:CF_MIGRATE_DB_USER     = "acco_admin"        # not acco_service: see the note below
 *   $env:CF_MIGRATE_DB_PASSWORD = "<typed, never stored in a file>"
 *   node tools/verify-production-schema.mjs
 *   node tools/verify-production-schema.mjs --local   # 127.0.0.1:5433, same two checks
 *
 * Why acco_admin and not acco_owner: measured on 2026-12-19, `ops.desk_sync` is invisible to a session
 * connected as acco_owner on this estate, so a verifier that ran as that role would report a missing
 * table that is really there. acco_service is the runtime role and has no DDL visibility to offer.
 *
 * Exit 0 = every expected object is present. Exit 1 = at least one is absent; the list is printed.
 * Exit 2 = the tool could not run (no login, no database, refused connection) — which is deliberately
 * not the same answer as "the migration is missing", because a failed read reads like an absent table.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

// tools/ has no node_modules of its own — the repository keeps dependencies per service. This is the
// same resolution tools/db-apply.js uses (createRequire pointed at a service that carries pg), so the
// verifier runs from a checkout without installing anything, which matters because it is the thing an
// operator reaches for during an incident.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const requireFromPortal = createRequire(path.join(ROOT, 'services', 'portal', 'package.json'));
const pg = requireFromPortal('pg');
const MIGRATIONS = path.join(ROOT, 'db', 'migrations');
const SCHEMA_FILE = path.join(ROOT, 'db', 'schema.sql');
const argv = process.argv.slice(2);
const LOCAL = argv.includes('--local');
const SHOW_SQL = argv.includes('--show-sql');
// Proves the parser without a database: prints what each file is expected to have created and stops.
const PARSE_ONLY = argv.includes('--parse-only');

// A rollback file describes the database the migration *removed*, so including one would invert its
// expectations and report present objects as absent.
const isForward = (f) => f.endsWith('.sql') && !/rollback/i.test(f);

/* ------------------------------------------------------------------ expectations */

const unquote = (s) => String(s || '').replace(/"/g, '').trim();

/**
 * Postgres folds an unquoted identifier to lower case and preserves a quoted one. The catalogue read
 * below lowercases every name it returns, so an expectation has to be folded the same way or a table
 * called `Listing` matches nothing while `listing` matches everything. Nothing on this estate quotes a
 * DDL identifier, so the quoted branch is here to keep the folding honest rather than in use.
 */
const fold = (s) => {
  const v = String(s || '').trim();
  return v.startsWith('"') ? v.replace(/"/g, '') : v.toLowerCase();
};

/** Split a schema-qualified-or-not object name into {schema, name, from_path}, defaulting the schema. */
function qualify(raw, pathSchema) {
  const parts = fold(raw).split('.').map((p) => unquote(p));
  if (parts.length === 1) return { schema: unquote(pathSchema).toLowerCase(), name: parts[0], from_path: true };
  return { schema: parts[0], name: parts[1], from_path: false };
}

/** Split a script into statements on semicolons that are not inside a dollar-quoted body or a string. */
function statements(sql) {
  const out = [];
  let buf = '';
  let inString = null;
  let dollar = null;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (dollar) {
      if (sql.startsWith(dollar, i)) { buf += dollar; i += dollar.length - 1; dollar = null; }
      else buf += ch;
      continue;
    }
    if (inString) {
      if (ch === inString) { if (sql[i + 1] === inString) { buf += ch; i += 1; } else inString = null; }
      buf += ch;
      continue;
    }
    if (ch === "'" || ch === '"') { inString = ch; buf += ch; continue; }
    if (ch === '-' && sql[i + 1] === '-') { while (i < sql.length && sql[i] !== '\n') i += 1; continue; }
    const tag = /^\$\$|^<[A-Za-z_][A-Za-z0-9_]*\$>/.exec(sql.slice(i, i + 12));
    if (ch === '$' && tag) { dollar = tag[0]; buf += dollar; i += dollar.length - 1; continue; }
    if (ch === ';') { out.push(buf); buf = ''; continue; }
    buf += ch;
  }
  if (buf.trim()) out.push(buf);
  return out.map((s) => s.trim()).filter(Boolean);
}

/**
 * One expectation per DDL statement that leaves a named, queryable object behind.
 *
 * `ALTER TABLE ... ADD COLUMN` is read with its IF NOT EXISTS because the guard is the migration's own
 * idempotence note, not a hint: a column added without the guard after a partial run is the case this
 * tool exists to catch.
 *
 * The schema is a *walking* value, not one guess per file, and that is the whole reason this function
 * carries a loop over `statements()` instead of a regex sweep over the text. `db/schema.sql` is eleven
 * schemas in one file: `SET search_path TO listings;` at :438, `TO applications;` at :1056, `RESET
 * search_path;` at :1465, `TO chat;` at :1468, and so on to :2886. A single default per file therefore
 * attributes `table taxonomy_category`, `table application`, `table conversation` and 83 others to the
 * wrong namespace, and every one of them is then reported absent from a production database that
 * contains them. This walk mirrors `tag()` in tools/db-apply.js — the tool that actually played these
 * files — statement for statement: `SET search_path` moves the default, `RESET` returns it to `public`,
 * and a schema-qualified name always wins over the path, because the account section writes
 * `account.users` without ever setting a path. `from_path` records which reading was the guess, so an
 * audit of the attribution is one filter away.
 */
function expectations(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const out = [];
  let pathSchema = 'public';
  for (const stmt of statements(raw)) {
    const one = stmt.replace(/^\s*(?:--[^\n]*\n)+/, '').replace(/\s+/g, ' ').trim();
    if (!one) continue;

    const moved = /^SET\s+search_path\s+(?:TO|=)\s*([A-Za-z0-9_"]+)/i.exec(one);
    if (moved) { pathSchema = unquote(moved[1]).toLowerCase(); continue; }
    // RESET puts the session back on the server default, which on this estate is "$user", public —
    // the same place db-apply.js starts, and the section boundary that makes `chat` below reachable.
    if (/^RESET\s+search_path/i.test(one)) { pathSchema = 'public'; continue; }

    let m = /^CREATE\s+(?:TEMP\s+|UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."]+)/i.exec(one);
    if (m) { const t = qualify(m[1], pathSchema); out.push({ kind: 'table', ...t }); continue; }

    // An index does not live in search_path, it lives with its table — PostgreSQL creates it in the
    // schema of the relation named after ON. So the schema here comes from the target, not the path:
    // `CREATE INDEX users_email_normalized_key ON account.users (…)` issued at the top of a file whose
    // path is still `public` produces an index in `account`, and reading it as `public.*` is what made
    // 78 present objects look relocated.
    m = /^CREATE\s+(?:UNIQUE\s+|FULL\s+)?INDEX(?:\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+))?([A-Za-z0-9_."]+)([\s\S]*)$/i.exec(one);
    if (m) {
      const t = qualify(m[1], pathSchema);
      // `CREATE INDEX ON tbl (…)` with no name gets one Postgres generates from the table and column,
      // which this parser cannot reproduce. Skipped rather than guessed — a guessed name would read as a
      // missing object, and silently expecting nothing would read as a pass.
      if (/^on$/i.test(t.name)) continue;
      const on = /\bON\s+(?:ONLY\s+)?([A-Za-z0-9_."]+)/i.exec(m[2]);
      const host = on ? qualify(on[1], pathSchema) : null;
      out.push({ kind: 'index', schema: host ? host.schema : t.schema, name: t.name, from_path: host ? host.from_path : t.from_path });
      continue;
    }

    m = /^CREATE\s+(?:OR\s+REPLACE\s+)?(?:MATERIALIZED\s+)?VIEW\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."]+)/i.exec(one);
    if (m) { const t = qualify(m[1], pathSchema); out.push({ kind: 'view', ...t }); continue; }

    m = /^CREATE\s+SEQUENCE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."]+)/i.exec(one);
    if (m) { const t = qualify(m[1], pathSchema); out.push({ kind: 'sequence', ...t }); continue; }

    // A schema declaration is an object in its own right, and it is not a change of path: `CREATE SCHEMA
    // listings` does not move search_path, the `SET` on the following line does. Conflating the two is
    // how an unqualified name two statements later lands in a namespace it was never written into.
    m = /^CREATE\s+SCHEMA\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_."]+)/i.exec(one);
    if (m) { out.push({ kind: 'schema', schema: null, name: unquote(m[1]).toLowerCase(), from_path: false }); continue; }

    m = /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?([A-Za-z0-9_."]+)\s+ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_"]+)/i.exec(one);
    if (m) { const t = qualify(m[1], pathSchema); out.push({ kind: 'column', schema: t.schema, table: t.name, name: unquote(m[2]).toLowerCase(), from_path: t.from_path }); continue; }

    // `ADD COLUMN (a, b)` — a grouped add, which db/schema.sql uses.
    m = /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?([A-Za-z0-9_."]+)\s+ADD\s+\(([A-Za-z0-9_,"'\s]+)\)/i.exec(one);
    if (m) {
      const t = qualify(m[1], pathSchema);
      for (const piece of m[2].split(',')) {
        const col = unquote(piece.split(/\s+/)[0]).toLowerCase();
        if (col) out.push({ kind: 'column', schema: t.schema, table: t.name, name: col, from_path: t.from_path });
      }
      continue;
    }

    m = /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?([A-Za-z0-9_."]+)\s+ADD\s+CONSTRAINT\s+([A-Za-z0-9_"]+)/i.exec(one);
    if (m) { const t = qualify(m[1], pathSchema); out.push({ kind: 'constraint', schema: t.schema, table: t.name, name: unquote(m[2]).toLowerCase(), from_path: t.from_path }); continue; }

    m = /^CREATE\s+(?:OR\s+REPLACE\s+)?TRIGGER\s+([A-Za-z0-9_"]+)\s+(?:BEFORE|AFTER|INSTEAD\s+OF)\s+.+?\s+ON\s+(?:TABLE\s+)?([A-Za-z0-9_."]+)/i.exec(one);
    if (m) { const t = qualify(m[2], pathSchema); out.push({ kind: 'trigger', schema: t.schema, table: t.name, name: unquote(m[1]).toLowerCase(), from_path: t.from_path }); continue; }

    // A removal is part of the shape too. `db/schema.sql:2154` creates `payout_charge_idx` and :2164
    // drops it two lines later in favour of `payout_one_per_charge`, because a charge may fund only one
    // payout; a verifier that read only the CREATE reported a deliberately-absent index as a failed
    // migration. Statements are walked in order, so the drop retracts the earlier create and a
    // create-after-drop would stand again.
    const drop = dropTargets(one, pathSchema);
    if (drop) { retract(out, drop); continue; }
  }
  return out;
}

/**
 * What a DROP removes, in the same vocabulary `expectations()` pushes.
 *
 * Returns null for a statement that is not a removal, so the caller can leave it alone. A drop list
 * (`DROP INDEX a, b`) is honoured because the ledger-less migrations use one to retire several indexes
 * at once; `CASCADE`/`RESTRICT` is a modifier, not a name, and is cut off.
 */
function dropTargets(one, pathSchema) {
  const list = (tail) => tail
    .replace(/\b(CASCADE|RESTRICT)\b.*$/i, '')
    .split(',')
    .map((p) => qualify(p, pathSchema))
    .filter((q) => q.name);

  let m = /^DROP\s+INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+EXISTS\s+)?([\s\S]+)/i.exec(one);
  if (m) return list(m[1]).map((q) => ({ kind: 'index', name: q.name }));

  m = /^DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([\s\S]+)/i.exec(one);
  if (m) return list(m[1]).map((q) => ({ kind: 'table', name: q.name }));

  m = /^DROP\s+(?:MATERIALIZED\s+)?VIEW\s+(?:IF\s+EXISTS\s+)?([\s\S]+)/i.exec(one);
  if (m) return list(m[1]).map((q) => ({ kind: 'view', name: q.name }));

  m = /^DROP\s+SEQUENCE\s+(?:IF\s+EXISTS\s+)?([\s\S]+)/i.exec(one);
  if (m) return list(m[1]).map((q) => ({ kind: 'sequence', name: q.name }));

  m = /^DROP\s+SCHEMA\s+(?:IF\s+EXISTS\s+)?([\s\S]+)/i.exec(one);
  if (m) return list(m[1]).map((q) => ({ kind: 'schema', name: q.name }));

  m = /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?([A-Za-z0-9_."]+)\s+DROP\s+COLUMN\s+(?:IF\s+EXISTS\s+)?([A-Za-z0-9_"]+)/i.exec(one);
  if (m) return [{ kind: 'column', table: qualify(m[1], pathSchema).name, name: fold(m[2]) }];

  m = /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?([A-Za-z0-9_."]+)\s+DROP\s+CONSTRAINT\s+(?:IF\s+EXISTS\s+)?([A-Za-z0-9_"]+)/i.exec(one);
  if (m) return [{ kind: 'constraint', table: qualify(m[1], pathSchema).name, name: fold(m[2]) }];

  // `ALTER TABLE x DROP y` with the COLUMN keyword left out is not read: the word after DROP is too easy
  // to mistake for PRIMARY KEY / NOT NULL / PARTITION and guess wrong, and nothing on this estate writes
  // it that way. A column dropped by an unrecognised form simply stays expected, which shows up as a
  // false MISSING rather than a silent pass.
  return null;
}

/** Remove the expectations a drop retires; dropping a table takes its columns, constraints and indexes. */
function retract(out, dropped) {
  for (const d of dropped) {
    for (let i = out.length - 1; i >= 0; i -= 1) {
      const e = out[i];
      if (e.kind === d.kind && e.name === d.name && (!d.table || e.table === d.table)) { out.splice(i, 1); continue; }
      if (d.kind === 'table' && e.table === d.name) out.splice(i, 1);
      if (d.kind === 'schema' && e.schema === d.name) out.splice(i, 1);
    }
  }
}

/* --------------------------------------------------------------------- live read */

const QUERIES = {
  tables: `select lower(schemaname) s, lower(tablename) n from pg_tables`,
  views: `select lower(schemaname) s, lower(viewname) n from pg_views`,
  indexes: `select lower(schemaname) s, lower(indexname) n from pg_indexes`,
  sequences: `select lower(schemaname) s, lower(sequencename) n from pg_sequences`,
  schemas: `select lower(nspname) s, lower(nspname) n from pg_namespace
             where nspname not in ('pg_catalog','information_schema') and nspname not like 'pg_%'`,
  columns: `select lower(table_schema) s, lower(table_name) t, lower(column_name) n
              from information_schema.columns`,
  constraints: `select lower(n.nspname) s, lower(c.relname) t, lower(con.conname) n
                  from pg_constraint con join pg_class c on c.oid = con.conrelid
                  join pg_namespace n on n.oid = c.relnamespace`,
  triggers: `select lower(ns.nspname) s, lower(cl.relname) t, lower(tr.tgname) n
               from pg_trigger tr join pg_class cl on cl.oid = tr.tgrelid
               join pg_namespace ns on ns.oid = cl.relnamespace
              where not tr.tgisinternal`,
};

async function readCatalogue(client) {
  const cat = {};
  for (const [key, sql] of Object.entries(QUERIES)) {
    const { rows } = await client.query(sql);
    cat[key] = rows;
  }
  return cat;
}

/**
 * Is the object there? Three answers, not two.
 *
 * `ok` — schema and name both match. `elsewhere` — the name exists but in a schema other than the one the
 * walk attributed, which is a real finding rather than a pass: it means either the file was played with a
 * different search_path than it says, or this parser guessed wrong. Only a schema-qualified name in the
 * DDL produces `ok` with certainty, so an `elsewhere` is printed with the name it matched and left for a
 * human to judge rather than being folded into either bucket silently. `absent` — nothing by that name.
 */
function present(cat, e) {
  const rows = (key) => cat[key];
  const hit = (key, match) => rows(key).find(match);
  switch (e.kind) {
    case 'table':
      return hit('tables', (r) => r.s === e.schema && r.n === e.name) ? 'ok'
        : hit('tables', (r) => r.n === e.name) ? 'elsewhere' : 'absent';
    case 'view':
      return hit('views', (r) => r.s === e.schema && r.n === e.name) ? 'ok'
        : hit('views', (r) => r.n === e.name) ? 'elsewhere' : 'absent';
    case 'index':
      return hit('indexes', (r) => r.s === e.schema && r.n === e.name) ? 'ok'
        : hit('indexes', (r) => r.n === e.name) ? 'elsewhere' : 'absent';
    case 'sequence':
      return hit('sequences', (r) => r.s === e.schema && r.n === e.name) ? 'ok'
        : hit('sequences', (r) => r.n === e.name) ? 'elsewhere' : 'absent';
    case 'schema':
      return hit('schemas', (r) => r.n === e.name) ? 'ok' : 'absent';
    case 'column':
      return hit('columns', (r) => r.s === e.schema && r.t === e.table && r.n === e.name) ? 'ok'
        : hit('columns', (r) => r.t === e.table && r.n === e.name) ? 'elsewhere' : 'absent';
    case 'constraint':
      return hit('constraints', (r) => r.s === e.schema && r.t === e.table && r.n === e.name) ? 'ok'
        : hit('constraints', (r) => r.t === e.table && r.n === e.name) ? 'elsewhere' : 'absent';
    case 'trigger':
      return hit('triggers', (r) => r.s === e.schema && r.t === e.table && r.n === e.name) ? 'ok'
        : hit('triggers', (r) => r.t === e.table && r.n === e.name) ? 'elsewhere' : 'absent';
    default: return 'absent';
  }
}

/** The schema an `elsewhere` actually landed in, so the printed line explains itself. */
function foundIn(cat, e) {
  const key = { table: 'tables', view: 'views', index: 'indexes', sequence: 'sequences',
    column: 'columns', constraint: 'constraints', trigger: 'triggers' }[e.kind];
  if (!key) return null;
  const col = e.kind === 'column' || e.kind === 'constraint' || e.kind === 'trigger' ? 't' : 'n';
  const row = cat[key].find((r) => (col === 't' ? r.t === e.table && r.n === e.name : r.n === e.name));
  return row ? row.s : null;
}

const label = (e) => (e.kind === 'column' || e.kind === 'constraint' || e.kind === 'trigger')
  ? `${e.kind} ${e.schema ? `${e.schema}.` : ''}${e.table}.${e.name}`
  : `${e.kind} ${e.schema ? `${e.schema}.` : ''}${e.name}`;

/* -------------------------------------------------------------------------- main */

function login() {
  const host = process.env.CF_DB_HOST || (LOCAL ? '127.0.0.1' : '');
  const port = Number(process.env.CF_DB_PORT || (LOCAL ? 5433 : 5432));
  const database = process.env.CF_DB_NAME || 'accofinder';
  const user = process.env.CF_MIGRATE_DB_USER || process.env.CF_DB_USER || '';
  const password = process.env.CF_MIGRATE_DB_PASSWORD || '';
  const missing = [];
  if (!host) missing.push('CF_DB_HOST');
  if (!user) missing.push('CF_MIGRATE_DB_USER');
  if (!password) missing.push('CF_MIGRATE_DB_PASSWORD');
  if (missing.length) {
    console.error(`Cannot run: ${missing.join(', ')} ${missing.length > 1 ? 'are' : 'is'} not set. Values are never`
      + ' read from a file and never printed. Export them in the shell for one run; this tool has no fallback'
      + ' of its own, because a verifier that guesses a target can report a clean database it never touched.');
    process.exit(2);
  }
  return { host, port, database, user, password };
}

async function main() {
  // Tracked files only. `db/migrations/2026-12-20-base-account.sql` is written but not committed, and a
  // verifier that counted it would report its objects as missing from production when the honest answer is
  // that nobody has proposed applying it yet. An untracked file is listed as excluded, never silently.
  let tracked = null;
  try {
    tracked = new Set(execSync('git ls-files db/migrations', { cwd: ROOT, encoding: 'utf8' })
      .split(/\r?\n/).map((p) => path.basename(p.trim())).filter(Boolean));
  } catch { tracked = null; /* no git: fall back to everything on disk and say so below */ }
  const files = fs.existsSync(MIGRATIONS)
    ? fs.readdirSync(MIGRATIONS).filter(isForward).filter((f) => !tracked || tracked.has(f)).sort()
    : [];
  const untracked = tracked
    ? fs.readdirSync(MIGRATIONS).filter(isForward).filter((f) => !tracked.has(f)).sort()
    : [];
  if (untracked.length) {
    console.log(`excluded, not committed: ${untracked.join(', ')}`);
  }
  if (!files.length) {
    console.error(`Cannot run: no forward migration files under ${path.relative(ROOT, MIGRATIONS)}.`);
    process.exit(2);
  }

  // No per-file schema guess. `db/schema.sql` moves the search path eleven times inside one file, so the
  // only reading that matches what tools/db-apply.js actually did is the walk in `expectations()`, which
  // starts at `public` the same way `tag()` does and follows each file's own SET/RESET.
  const all = [];
  for (const f of files) {
    const expected = expectations(path.join(MIGRATIONS, f));
    for (const e of expected) e.file = f;
    all.push(...expected);
  }
  const schemaExpected = expectations(SCHEMA_FILE);
  for (const e of schemaExpected) e.file = 'db/schema.sql';

  if (PARSE_ONLY) {
    const byFile = new Map();
    for (const e of [...all, ...schemaExpected]) {
      if (!byFile.has(e.file)) byFile.set(e.file, []);
      byFile.get(e.file).push(e);
    }
    for (const f of [...byFile.keys()].sort()) {
      const kinds = {};
      for (const e of byFile.get(f)) kinds[e.kind] = (kinds[e.kind] || 0) + 1;
      const guessed = byFile.get(f).filter((e) => e.from_path).length;
      console.log(`${String(f).padEnd(44)} ${String(byFile.get(f).length).padStart(4)}  `
        + `${Object.entries(kinds).map(([k, n]) => `${k} ${n}`).join(', ')}`
        + `${guessed ? `  |  ${guessed} attributed by search_path, ${byFile.get(f).length - guessed} written qualified` : ''}`);
    }
    console.log(`\nparsed ${byFile.size} file(s), ${all.length + schemaExpected.length} expected object(s). No connection was made.`);
    return;
  }

  const cfg = login();
  const ssl = ['127.0.0.1', 'localhost', '::1'].includes(cfg.host) ? undefined : { rejectUnauthorized: true };
  const client = new pg.Client({ ...cfg, ssl, application_name: 'accofinder-schema-verify', statement_timeout: 20000 });
  try {
    await client.connect();
  } catch (err) {
    console.error(`Cannot run: the connection was refused (${err.code || err.name}: ${err.message}).`
      + ' This is a failed read, not a missing migration. Values are not printed.');
    process.exit(2);
  }

  const current = await client.query('select current_database() d, current_user u, version() v');
  console.log(`target   ${current.rows[0].d} as ${current.rows[0].u}`
    + `  (${cfg.host}:${cfg.port}${ssl ? ', TLS verified' : ', local'})`);
  console.log(`server   ${current.rows[0].v.split(',')[0]}`);
  await client.query('BEGIN READ ONLY');
  const cat = await readCatalogue(client);
  await client.query('ROLLBACK');
  await client.end();

  const check = (list, title) => {
    const byFile = new Map();
    for (const e of list) {
      if (!byFile.has(e.file)) byFile.set(e.file, { ok: [], miss: [], moved: [] });
      const status = present(cat, e);
      byFile.get(e.file)[status === 'ok' ? 'ok' : status === 'elsewhere' ? 'moved' : 'miss'].push(e);
    }
    console.log(`\n${title}`);
    const missing = [];
    const moved = [];
    for (const f of [...byFile.keys()].sort()) {
      const { ok, miss, moved: m } = byFile.get(f);
      missing.push(...miss);
      moved.push(...m);
      const verdict = miss.length ? 'MISSING' : m.length ? 'CHECK SCHEMA' : 'complete';
      console.log(`  ${verdict.padEnd(12)} ${f.padEnd(42)} ${ok.length}/${ok.length + miss.length + m.length} in the attributed schema`
        + `${m.length ? `  (${m.length} present under a different schema)` : ''}`);
      if ((miss.length || m.length) && SHOW_SQL) {
        for (const e of miss) console.log(`      - absent   ${label(e)}`);
        for (const e of m) console.log(`      - relocated ${label(e)}  -> found in ${foundIn(cat, e)}`);
      }
    }
    return { missing, moved };
  };

  const mA = check(all, `db/migrations — ${files.length} forward files, ${all.length} objects expected`);
  const mB = check(schemaExpected, `db/schema.sql — ${schemaExpected.length} objects expected`);

  // Role privileges, reported rather than asserted: information_schema.role_table_grants only returns
  // rows the connected role is entitled to see, so an absent row here cannot distinguish "the grant is
  // missing" from "this login may not read that grantee's privileges".
  const grants = await (async () => {
    const { rows } = await client2privileges();
    return rows;
  })().catch(() => []);
  if (grants.length) {
    console.log('\nrole privileges actually visible to this login (reported, not asserted)');
    const tally = new Map();
    for (const g of grants) {
      const k = `${g.grantee}@${g.table_schema}`;
      tally.set(k, (tally.get(k) || 0) + 1);
    }
    for (const [k, n] of [...tally.entries()].sort()) console.log(`  ${k.padEnd(28)} ${n} table grant row(s)`);
  }

  const absent = [...mA.missing, ...mB.missing];
  const relocated = [...mA.moved, ...mB.moved];
  if (absent.length) {
    console.log(`\nRESULT: ${absent.length} expected object(s) are absent — ${mA.missing.length} from db/migrations, `
      + `${mB.missing.length} from db/schema.sql.`);
    for (const e of absent) console.log(`  - ${e.file}: ${label(e)}${e.from_path ? '  [name was unqualified in the DDL, schema taken from SET search_path]' : ''}`);
    process.exitCode = 1;
  } else {
    console.log(`\nRESULT: all ${all.length + schemaExpected.length} expected object(s) are present.`);
  }
  // Deliberately not part of the exit code. A relocated object is a real shape to know about, but it is
  // more often this parser attributing an unqualified name to the path than the file having been played
  // into the wrong schema, so it is reported and left for a person to settle.
  if (relocated.length) {
    console.log(`NOTE: ${relocated.length} object(s) exist under a schema other than the one this walk `
      + 'attributed — see the "relocated" lines above. Nothing was concluded from them.');
  }
}

async function client2privileges() {
  // Separate short connection so a failure here cannot leave the main one open.
  const cfg = login();
  const ssl = ['127.0.0.1', 'localhost', '::1'].includes(cfg.host) ? undefined : { rejectUnauthorized: true };
  const c = new pg.Client({ ...cfg, ssl, application_name: 'accofinder-schema-verify', statement_timeout: 20000 });
  await c.connect();
  const r = await c.query(`select lower(grantee) grantee, lower(table_schema) table_schema, count(*) n
      from information_schema.role_table_grants group by 1,2`);
  await c.end();
  return r;
}

main().catch((err) => {
  console.error(`Cannot run: ${err.message}`);
  process.exitCode = 2;
});
