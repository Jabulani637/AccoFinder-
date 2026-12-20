#!/usr/bin/env node
// Read-only structural proof for the three 2026-12-18 migrations.
//
// Why this file exists, in one sentence: `tools/db-apply.js --check` compares TABLE NAMES from
// db/schema.sql against information_schema.tables and nothing else, so it cannot see a missing
// COLUMN or INDEX — and two of the three migrations in this release add exactly those
// (`applications.application.confirmed_at`, `chat.conversation.kind`, plus five indexes). A run
// that ends `check exit=0` therefore says the tables agree; it does not say the four undeployed
// desks can read their columns. This tool closes that gap with SELECT statements only.
//
// Nothing in here writes. There is no DDL, no INSERT/UPDATE/DELETE, no setval, no advisory lock:
// every statement is a SELECT against a catalogue view, so the tool is safe to run as many times
// as wanted, before and after the migration, against a live production server. That is also why it
// asks for the admin login and then never uses it for anything but a read: `acco_service` holds no
// CREATE but it also holds no rights on `chat.participant`'s catalogue rows in some environments,
// and a preflight that reports "missing" because it was not allowed to look is worse than none.
//
//   node tools/deploy/verify-2026-12-18.mjs --pre              local dev cluster, what the migration will find
//   node tools/deploy/verify-2026-12-18.mjs --post             local dev cluster, what it must have produced
//   node tools/deploy/verify-2026-12-18.mjs --azure --pre      the deployed server, via Desktop/accofinder-azure/secrets.txt
//   node tools/deploy/verify-2026-12-18.mjs --azure --post     the release gate for chat, provider, portal, web
//
// Exit code is 0 only when every critical assertion holds. `--azure` is required for any
// non-loopback host, mirroring db-apply.js's `--allow-remote`: a read-only tool should still say
// which server it looked at, and a preflight run against the wrong box reads like a clean bill of
// health for the right one.
//
// No credential value is ever printed. The login is named as a role, the password is only
// length-checked to say "blank in secrets.txt", and the server's own identity comes back as
// current_database() and version().
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';

const REPO = path.resolve(import.meta.dirname, '..', '..');
// Same driver as the services, same reason as tools/db-apply.js: a verifier that resolves `pg` from
// a different package than the code it is checking can pass on a behaviour the service does not have.
const { Client } = createRequire(path.join(REPO, 'services', 'portal', 'package.json'))('pg');

const argv = process.argv.slice(2);
const MODE = argv.includes('--pre') ? 'pre' : 'post';
const AZURE = argv.includes('--azure');
const EXPECT_DB = process.env.CF_DB_NAME || 'accofinder';
const LOOPBACK = ['127.0.0.1', 'localhost', '::1'];

/** Same precedence db-apply.js uses: shell, then the portal's env file, then this machine's dev values. */
function portalEnvFile() {
  const out = {};
  try {
    for (const raw of fs.readFileSync(path.join(REPO, 'services', 'portal', '.env'), 'utf8').split(/\r?\n/)) {
      const m = raw.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/);
      if (!m) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      out[m[1]] = v;
    }
  } catch { /* no .env: the dev defaults below are this project's values */ }
  return out;
}

/** secrets.txt is read only for --azure, and only to fill a Client — no value leaves this function. */
function secretsFile() {
  const p = path.join(process.env.USERPROFILE || process.env.HOME || '', 'Desktop', 'accofinder-azure', 'secrets.txt');
  if (!fs.existsSync(p)) return null;
  const out = {};
  for (const raw of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = raw.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

function target() {
  const file = portalEnvFile();
  const pick = (k, f) => String(process.env[k] ?? file[k] ?? f);
  if (!AZURE) {
    if (!process.env.CF_MIGRATE_DB_PASSWORD) {
      console.error('refused: CF_MIGRATE_DB_PASSWORD is not set, and this tool no longer falls back to a '
        + 'committed value. For this machine\'s cluster export the password of the role named in '
        + 'CF_MIGRATE_DB_USER (default `postgres`); for the deployed database run with --azure, which reads '
        + 'the administrator login from Desktop/accofinder-azure/secrets.txt. The value is never printed.');
      process.exit(2);
    }
    return {
      host: pick('CF_DB_HOST', '127.0.0.1'),
      port: Number(pick('CF_DB_PORT', 5433)),
      database: pick('CF_DB_NAME', EXPECT_DB),
      user: process.env.CF_MIGRATE_DB_USER || 'postgres',
      // No committed password, local branch included: this tool is the one that reads a production
      // schema, and a published default that happens to work on the developer's own machine is how a
      // wrong-target run starts. The Azure branch below has always refused instead.
      password: process.env.CF_MIGRATE_DB_PASSWORD || '',
      ssl: undefined,
      label: 'local',
    };
  }
  const s = secretsFile() ?? {};
  // The file is the normal source. An already-exported environment is accepted too, because
  // apply-2026-12-18.sh sources the same file before it calls this tool — and a verifier that could
  // only read the file would be a second copy of the same secret-handling logic in a failure path.
  const user = s.AZURE_PG_ADMIN || process.env.CF_MIGRATE_DB_USER;
  const pass = s.AZURE_PG_ADMIN_PASSWORD || process.env.CF_MIGRATE_DB_PASSWORD;
  if (!user || !pass) {
    console.error('refused: neither Desktop/accofinder-azure/secrets.txt nor the environment supplies the admin login (values not printed).');
    process.exit(2);
  }
  return {
    host: s.PGHOST_FQDN || process.env.CF_DB_HOST || 'acco-postgres.postgres.database.azure.com',
    port: Number(s.CF_DB_PORT || process.env.CF_DB_PORT || 5432),
    database: s.DB_NAME || process.env.CF_DB_NAME || EXPECT_DB,
    user,
    password: pass,
    // rejectUnauthorized, because an unread of a production schema over an unverified channel proves
    // only that something answered. There is no write here to protect, so there is no reason to relax it.
    ssl: { rejectUnauthorized: true },
    label: 'azure',
  };
}

const cfg = target();
if (!LOOPBACK.includes(cfg.host) && !AZURE) {
  console.error(`refused: ${cfg.host}:${cfg.port} is not this machine's dev cluster. Pass --azure for the deployed server.`);
  process.exit(2);
}

/* ---------------------------------------------------------------- the assertions
 *
 * `critical` drives the exit code. Two things are deliberately not critical: the table COMMENT
 * (it documents, it does not gate a query) and the row counts (a migrated-but-unused thread is a
 * healthy state, not a defect). Everything else is a fact a desk reads on a request.
 */
const COLUMNS = [
  { rel: 'applications.application', col: 'confirmed_at', type: 'timestamp with time zone', null: 'YES', dflt: null, critical: true, why: 'portal and web select it; without it every /applications read throws 42703' },
  { rel: 'chat.conversation', col: 'kind', type: 'text', null: 'NO', dflt: "'direct'::text", critical: true, why: 'chat upserts the community room on it' },
];
const NEW_TABLES = [
  { rel: 'maintenance.request_message', cols: ['id', 'request_id', 'author_id', 'body', 'created_at'], critical: true, why: "provider's reply thread" },
  { rel: 'maintenance.request_attachment', cols: ['id', 'request_id', 'message_id', 'author_id', 'kind', 'path', 'mime', 'bytes', 'position', 'created_at'], critical: true, why: "provider's photo/video posts" },
];
const INDEXES = [
  { rel: 'applications.application', name: 'application_applicant_confirmed_idx', critical: true, why: 'the confirmed-for-me read sorts by it' },
  { rel: 'chat.conversation', name: 'conversation_community_listing_idx', unique: true, critical: true, why: 'ON CONFLICT target of the community upsert; one room per accommodation' },
  { rel: 'chat.participant', name: 'participant_user_idx', critical: true, why: '"which rooms am I in"' },
  { rel: 'maintenance.request_message', name: 'request_message_request_idx', critical: true, why: 'the thread read, oldest first' },
  { rel: 'maintenance.request_message', name: 'request_message_author_idx', critical: true, why: 'the abuse read' },
  { rel: 'maintenance.request_attachment', name: 'request_attachment_request_idx', critical: true, why: 'one range scan for the whole thread' },
  { rel: 'maintenance.request_attachment', name: 'request_attachment_author_idx', critical: true, why: 'the abuse read' },
];
const SEQUENCES = ['maintenance.request_message_id_seq', 'maintenance.request_attachment_id_seq'];
const SERVICE_GRANTS = [
  { kind: 'schema', obj: 'maintenance', priv: 'USAGE', critical: true, why: 'without it acco_service cannot see provider\'s schema at all' },
  { kind: 'table', obj: 'maintenance.request_message', priv: 'SELECT', critical: true },
  { kind: 'table', obj: 'maintenance.request_message', priv: 'INSERT', critical: true },
  { kind: 'table', obj: 'maintenance.request_message', priv: 'DELETE', critical: true },
  { kind: 'table', obj: 'maintenance.request_attachment', priv: 'SELECT', critical: true },
  { kind: 'table', obj: 'maintenance.request_attachment', priv: 'INSERT', critical: true },
  { kind: 'table', obj: 'maintenance.request_attachment', priv: 'DELETE', critical: true },
  { kind: 'sequence', obj: 'maintenance.request_message_id_seq', priv: 'USAGE', critical: true, why: 'identity columns need it or every INSERT is 42501' },
  { kind: 'sequence', obj: 'maintenance.request_attachment_id_seq', priv: 'USAGE', critical: true },
  { kind: 'sequence', obj: 'maintenance.request_message_id_seq', priv: 'SELECT', critical: true },
  { kind: 'sequence', obj: 'maintenance.request_attachment_id_seq', priv: 'SELECT', critical: true },
];
/* What each ALTER TABLE and CREATE INDEX depends on. A migration fails on the first missing one of
   these, and the failure message Postgres gives ("column applicant_id does not exist") arrives
   inside the transaction, which is a worse time to learn it than now. */
const DEPENDENCIES = [
  { kind: 'table', obj: 'applications.application' },
  { kind: 'column', obj: 'applications.application.applicant_id' },
  { kind: 'table', obj: 'chat.conversation' },
  { kind: 'column', obj: 'chat.conversation.listing_id' },
  { kind: 'table', obj: 'chat.participant' },
  { kind: 'column', obj: 'chat.participant.user_id' },
  { kind: 'column', obj: 'chat.participant.conversation_id' },
  { kind: 'table', obj: 'maintenance.service_request' },
  { kind: 'table', obj: 'account.users' },
  { kind: 'role', obj: 'acco_owner', why: 'the issue-thread file grants it the maintenance schema' },
  { kind: 'role', obj: 'acco_service', why: 'the issue-thread file grants it the two new tables' },
  { kind: 'schema', obj: 'maintenance' },
];

const split = (fq) => { const i = fq.lastIndexOf('.'); return { schema: fq.slice(0, i), name: fq.slice(i + 1) }; };

async function main() {
  const client = new Client({ host: cfg.host, port: cfg.port, database: cfg.database, user: cfg.user, password: cfg.password, ssl: cfg.ssl, connectionTimeoutMillis: 15000 });
  let failures = 0;
  let warnings = 0;
  const say = (ok, label, detail, critical = true) => {
    if (!ok) { if (critical) failures += 1; else warnings += 1; }
    console.log(`  ${ok ? 'PRESENT ' : (critical ? 'MISSING ' : 'note    ')} ${label}${detail ? `  ${detail}` : ''}`);
  };

  console.log(`verify-2026-12-18 · mode --${MODE} · target ${cfg.user}@${cfg.host}:${cfg.port}/${cfg.database} · TLS ${cfg.ssl ? 'verified' : 'off (loopback)'}`);
  await client.connect();
  const me = (await client.query('SELECT current_database() AS db, current_user AS who, version() AS v, current_setting(\'server_version\') AS ver')).rows[0];
  console.log(`  connected as ${me.who} to ${me.db} on PostgreSQL ${me.ver}${me.db !== EXPECT_DB ? `\n  STOP: current_database() is ${me.db}, not ${EXPECT_DB}. This is not the portal\'s database.` : ''}`);
  if (me.db !== EXPECT_DB) { await client.end(); process.exit(2); }

  if (MODE === 'pre') return preflight(client, say, () => failures, finish);

  // ---- one catalogue read per shape, then compare locally: fewer round trips, and a read that
  //      cannot itself change state mid-check.
  // Four relations, written out rather than pattern-matched: a LIKE 'request_%' would also match a
  // future request_priority table and report it as part of this release.
  const cols = (await client.query(`
    select table_schema||'.'||table_name as rel, column_name as col, data_type, is_nullable,
           coalesce(column_default,'') as dflt, is_identity
    from information_schema.columns
    where (table_schema = 'applications' and table_name = 'application')
       or (table_schema = 'chat' and table_name = 'conversation')
       or (table_schema = 'maintenance' and table_name in ('request_message','request_attachment'))`)).rows;

  // pg_indexes has the definition but not indisunique, and a partial UNIQUE index is the one object
  // here whose uniqueness is load-bearing (it is the ON CONFLICT target), so read the catalog.
  const idx = (await client.query(`
    select n.nspname||'.'||t.relname as rel, c.relname as name, i.indisunique as uniq,
           pg_get_indexdef(c.oid) as indexdef
    from pg_index i
    join pg_class c on c.oid = i.indexrelid
    join pg_class t on t.oid = i.indrelid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname in ('applications','chat','maintenance')`)).rows;

  const cons = (await client.query(`
    select n.nspname||'.'||c.relname as rel, con.conname, con.contype,
           pg_get_constraintdef(con.oid) as def
    from pg_constraint con join pg_class c on c.oid=con.conrelid join pg_namespace n on n.oid=c.relnamespace
    where n.nspname in ('applications','chat','maintenance')`)).rows;

  // information_schema.sequences proved useless here on the dev box: it returned no rows even for
  // sequences that exist (pg_class shows request_message_id_seq with relkind 'S'), so reading it
  // would report every identity sequence as missing. pg_class is the catalog the server itself uses.
  const seqs = (await client.query(`
    select n.nspname||'.'||c.relname as s
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind = 'S' and n.nspname = 'maintenance'`)).rows.map((r) => r.s);

  // ---- columns
  console.log('\ncolumns added by the release:');
  for (const want of COLUMNS) {
    const { schema, name } = split(want.rel);
    const got = cols.find((c) => c.rel === `${schema}.${name}` && c.col === want.col);
    if (!got) { say(false, `${want.rel}.${want.col}`, want.why); continue; }
    const drift = [];
    if (got.data_type !== want.type) drift.push(`type ${got.data_type}, expected ${want.type}`);
    if (got.is_nullable !== want.null) drift.push(`nullable ${got.is_nullable}, expected ${want.null}`);
    if ((got.dflt || null) !== want.dflt && !(want.dflt === null && !got.dflt)) drift.push(`default "${got.dflt}", expected ${want.dflt}`);
    say(drift.length === 0, `${want.rel}.${want.col}`, `${got.data_type}, ${got.is_nullable === 'YES' ? 'nullable' : 'not null'}, default ${got.dflt || 'none'}${drift.length ? ' — DRIFT: ' + drift.join('; ') : ''}`);
  }

  // ---- tables and their columns
  console.log('\ntables created by the release:');
  for (const want of NEW_TABLES) {
    const mine = cols.filter((c) => c.rel === want.rel).sort((a, b) => want.cols.indexOf(a.col) - want.cols.indexOf(b.col));
    const missing = want.cols.filter((n) => !mine.some((c) => c.col === n));
    say(mine.length === want.cols.length, want.rel,
      mine.length ? `${mine.length} columns${missing.length ? ', missing ' + missing.join(',') : ''}` : 'the table is not there', want.critical);
    const idc = mine.find((c) => c.col === 'id');
    if (idc) say(idc.is_identity === 'YES', `${want.rel}.id identity`, idc.is_identity === 'YES' ? 'GENERATED ... AS IDENTITY' : 'not an identity column, so the sequence grant below is the wrong fix');
  }

  // ---- indexes
  console.log('\nindexes:');
  for (const want of INDEXES) {
    const got = idx.find((i) => i.rel === want.rel && i.name === want.name);
    if (!got) { say(false, `${want.rel} :: ${want.name}`, want.why); continue; }
    const isPartial = /WHERE/i.test(got.indexdef);
    if (want.unique && !got.uniq) { say(false, `${want.name}`, 'declares ' + got.indexdef.replace(/\s+/g, ' ')); continue; }
    say(true, `${want.rel} :: ${want.name}`, `${got.uniq ? 'unique ' : ''}${isPartial ? 'partial ' : ''}${got.indexdef.replace(/^CREATE (UNIQUE )?INDEX \S+ ON /, '').replace(/\s+/g, ' ')}`);
  }

  // ---- constraints the migration promised
  console.log('\nconstraints and defaults:');
  const kindCheck = cons.find((c) => c.rel === 'chat.conversation' && c.contype === 'c' && /kind/i.test(c.def));
  say(!!kindCheck, 'chat.conversation kind CHECK', kindCheck ? kindCheck.def : "the column would accept any text, so 'community' is not enforceable");
  const bytesCheck = cons.find((c) => c.rel === 'maintenance.request_attachment' && c.contype === 'c' && /bytes/i.test(c.def));
  say(!!bytesCheck, 'request_attachment bytes CHECK', bytesCheck ? bytesCheck.def : 'a zero-byte row would be storable');
  const attachKind = cons.find((c) => c.rel === 'maintenance.request_attachment' && c.contype === 'c' && /kind/i.test(c.def));
  say(!!attachKind, 'request_attachment kind CHECK', attachKind ? attachKind.def : 'kind is unvalidated, so a template cannot pick <img> or <video> from it');
  for (const [rel, col, ref] of [
    ['maintenance.request_message', 'request_id', 'service_request'],
    ['maintenance.request_message', 'author_id', 'users'],
    ['maintenance.request_attachment', 'request_id', 'service_request'],
    ['maintenance.request_attachment', 'message_id', 'request_message'],
    ['maintenance.request_attachment', 'author_id', 'users'],
  ]) {
    const got = cons.find((c) => c.rel === rel && c.contype === 'f' && c.def.includes(col));
    say(!!got, `${rel}.${col} FK`, got ? got.def.replace(/\s+/g, ' ') : `nothing references ${ref}, so a deleted request leaves orphan rows`);
  }

  // ---- sequences (identity columns need their grant as much as their table)
  console.log('\nsequences:');
  for (const s of SEQUENCES) say(seqs.includes(s), s, seqs.includes(s) ? 'present' : 'an identity column without its sequence means the table was not created the way the migration writes it');

  // ---- grants, role-gated so a missing role reports as missing instead of throwing
  console.log('\nprivileges for the role the desks connect as:');
  const roleExists = async (r) => (await client.query('select to_regrole($1) is not null as ok', [r])).rows[0].ok;
  const svcOk = await roleExists('acco_service');
  say(svcOk, 'role acco_service', svcOk ? '' : 'the grants in issue-thread.sql would have failed: role does not exist');
  if (svcOk) {
    for (const g of SERVICE_GRANTS) {
      const [sch, obj] = g.obj.includes('.') ? [g.obj.split('.')[0], g.obj.split('.')[1]] : [g.obj, null];
      let sql, args;
      if (g.kind === 'schema') { sql = `select has_schema_privilege('acco_service',$1,'USAGE') as ok`; args = [sch]; }
      else if (g.kind === 'table') {
        if (!(await client.query('select to_regclass($1) is not null as ok', [g.obj])).rows[0].ok) { say(false, `acco_service ${g.priv} on ${g.obj}`, g.why ?? ''); continue; }
        sql = `select has_table_privilege('acco_service',$1,$2) as ok`; args = [g.obj, g.priv];
      } else {
        if (!(await client.query('select to_regclass($1) is not null as ok', [g.obj])).rows[0].ok) { say(false, `acco_service ${g.priv} on ${g.obj}`, g.why ?? ''); continue; }
        sql = `select has_sequence_privilege('acco_service',$1,$2) as ok`; args = [g.obj, g.priv];
      }
      const ok = (await client.query(sql, args)).rows[0].ok;
      say(ok, `acco_service ${g.priv} on ${g.obj}`, ok ? '' : (g.why ?? 'the desk gets permission denied on the first write'));
    }
  }

  // ---- the comment the community-group migration leaves behind
  const comment = (await client.query(`select obj_description('chat.conversation'::regclass) as c`)).rows[0].c;
  say(/kind=community/.test(comment || ''), 'chat.conversation COMMENT', comment ? 'documents the two kinds' : 'the table says nothing about kind', false);

  // ---- the new tables are empty on a fresh migration; a count is a fact, not a failure
  console.log('\nrows in the objects this release introduces:');
  for (const rel of ['maintenance.request_message', 'maintenance.request_attachment']) {
    if (!(await client.query('select to_regclass($1) is not null as ok', [rel])).rows[0].ok) continue;
    const n = (await client.query(`select count(*)::text n from ${rel}`)).rows[0].n;
    console.log(`  ${n.padStart(6)}  ${rel}`);
  }
  const kinds = [];
  try {
    // Guarded because --post is also what you run after a failed apply: on a database where the ALTER
    // rolled back, this SELECT would throw 42703 and the tool would exit 2 before it printed the list
    // of what is missing, which is the only reason anyone runs it.
    const r = await client.query('select kind, count(*)::text n from chat.conversation group by kind order by kind');
    kinds.push(...r.rows);
  } catch { console.log('  (chat.conversation.kind is not there, so no breakdown by kind)'); }
  for (const k of kinds) console.log(`  ${k.n.padStart(6)}  chat.conversation kind=${k.kind}`);

  finish();

  async function finish() {
    await client.end().catch(() => {});
    console.log(`\n--${MODE} result: ${failures === 0 ? 'PASS' : `${failures} MISSING`} (advisory notes: ${warnings})`);
    if (MODE === 'post') {
      console.log(failures === 0
        ? 'The four desks can be pushed: chat, provider, portal, web, one push each.'
        : 'Do not push the four desks. Their code reads what is listed above.');
    }
    process.exit(failures === 0 ? 0 : 1);
  }
}

/** What the migration is about to meet. Every line here is a reason the apply could fail. */
async function preflight(client, say, _f, finish) {
  console.log('\nobjects the three files build on:');
  for (const d of DEPENDENCIES) {
    let ok = false, detail = '';
    if (d.kind === 'table') {
      const r = await client.query('select to_regclass($1) as reg', [d.obj]);
      ok = r.rows[0].reg !== null;
    } else if (d.kind === 'column') {
      const { schema, name } = split(d.obj.slice(0, d.obj.lastIndexOf('.')));
      const col = d.obj.slice(d.obj.lastIndexOf('.') + 1);
      const r = await client.query(`select 1 from information_schema.columns where table_schema=$1 and table_name=$2 and column_name=$3`, [schema, name, col]);
      ok = r.rows.length > 0;
    } else if (d.kind === 'role') {
      const r = await client.query('select to_regrole($1) as reg', [d.obj]);
      ok = r.rows[0].reg !== null;
      detail = ok ? '' : (d.why ?? '');
    } else if (d.kind === 'schema') {
      const r = await client.query('select 1 from information_schema.schemata where schema_name=$1', [d.obj]);
      ok = r.rows.length > 0;
      detail = ok ? '' : (d.why ?? 'the file sets search_path to it and CREATE TABLE would fail');
    }
    say(ok, `${d.kind} ${d.obj}`, detail);
  }

  console.log('\nalready present from a previous partial run (re-applying is harmless: every statement is IF [NOT] EXISTS):');
  const already = [];
  for (const c of [{ obj: 'applications.application.confirmed_at', t: 'column' }, { obj: 'chat.conversation.kind', t: 'column' },
    { obj: 'maintenance.request_message', t: 'table' }, { obj: 'maintenance.request_attachment', t: 'table' }]) {
    if (c.t === 'column') {
      const { schema, name } = split(c.obj.slice(0, c.obj.lastIndexOf('.')));
      const col = c.obj.slice(c.obj.lastIndexOf('.') + 1);
      const r = await client.query(`select 1 from information_schema.columns where table_schema=$1 and table_name=$2 and column_name=$3`, [schema, name, col]);
      if (r.rows.length) already.push(c.obj);
    } else if ((await client.query('select to_regclass($1) as reg', [c.obj])).rows[0].reg !== null) already.push(c.obj);
    }
  console.log(already.length ? `  ${already.join('\n  ')}` : '  none — this is a clean apply');

  console.log('\nsizes and locks, because ALTER TABLE and CREATE INDEX take a lock on the parent:');
  for (const rel of ['applications.application', 'chat.conversation', 'chat.participant']) {
    const sz = (await client.query('select pg_size_pretty(pg_total_relation_size($1::regclass)) s', [rel])).rows[0].s;
    console.log(`  ${rel.padEnd(26)} ${sz}`);
  }
  try {
    const blocked = (await client.query(`
      select pid, state, coalesce(now()-xact_start,interval '0') as xact, left(regexp_replace(query,'\\s+',' ','g'),90) as q
      from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid()
        and (query ~* 'application|conversation|participant|request_message|request_attachment')
        and state <> 'idle'
      order by xact_start nulls last limit 10`)).rows;
    say(blocked.length === 0, 'no long-running writer on the parent tables',
      blocked.length ? `${blocked.length} active: ` + blocked.map((b) => `${b.pid} ${b.state} ${b.xact} "${b.q}"`).join(' | ') : '');
    console.log('  an ALTER TABLE takes ACCESS EXCLUSIVE: it waits behind any open writer, and every read of that\n  table then queues behind it. A busy desk is the only real risk in these three files.');
  } catch (e) {
    console.log(`  note     pg_stat_activity not readable by ${cfg.user}: ${e.message.split('\n')[0]}`);
  }

  console.log('\nsettings that change how this apply behaves:');
  const sets = (await client.query(`select name, setting from pg_settings where name in ('server_version','lock_timeout','statement_timeout','idle_in_transaction_session_timeout','max_connections') order by name`)).rows;
  for (const s of sets) console.log(`  ${s.name.padEnd(38)} ${s.setting}`);
  console.log('  lock_timeout 0 means an ALTER waits indefinitely for a long transaction — which is the one way a\n  two-column migration takes a production desk down. On a busy server, set it for the session first.');

  finish();
}

main().catch((error) => {
  console.error(`stopped: ${error.message.split('\n')[0]}`);
  process.exit(2);
});
