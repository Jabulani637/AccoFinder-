#!/usr/bin/env node
/**
 * tools/rehearse-base-account.mjs — plays the two 2026-12-20 migrations against a copy of the real
 * database and reports what they do to the rows that were already in there.
 *
 * Why this exists. `services/account/tests/run.php` is green (63 cases, 2026-12-20 19:35Z), and every
 * one of those 63 greens runs on a database whose `account.users` table the harness built a minute
 * earlier and truncates between cases. A migration applied to an empty table proves the DDL parses. It
 * proves nothing about the thing the owner named as the risk — "problems with existing user accounts" —
 * because there are no existing accounts. This tool is that missing half: it fingerprints the rows on the
 * restored copy, plays the migration on top of them, fingerprints again, probes every guard, plays the
 * rollback, and puts the before and after side by side.
 *
 * Four properties, deliberately:
 *
 * 1. IT WILL NOT WRITE TO A LIVE DATABASE. Two independent gates. The connection must be a loopback
 *    session — proved twice, the way run.php does it: once from the config it was handed, once from
 *    `host(inet_server_addr())` the server reports about itself — or the host must be typed by the
 *    operator in `--expect-host` and match it exactly. On top of that, the *database name* may not be one
 *    that any `services/<svc>/.env` already names: a rehearsal box is a copy, and if a desk is configured to
 *    read that database then it is not a copy, it is the thing itself. No flag overrides either gate, and
 *    a refusal prints the outcome, never the values that were compared.
 * 2. NOTHING A PROBE WRITES PERSISTS. Every probe runs inside one explicit transaction that ends in
 *    ROLLBACK, including the ones that delete rows. Several are written as no-op updates
 *    (`SET last_desk = last_desk`) so that even where the trigger lets a statement through, no member's
 *    data moves — the question is whether the trigger fired, not whether the row edited. The fingerprint
 *    taken after the probes re-measures that claim instead of asserting it.
 * 3. NO CREDENTIAL IS EVER PRINTED. Stored passwords come out as an md5 over all of them plus algorithm
 *    prefixes (`$argon2id$`, `$2y$`) and length buckets — the shapes that tell you whether logins will
 *    work, and not secrets. The login password is read from the environment, used in memory, and run
 *    through a redaction filter over the output of every child process.
 * 4. IT APPLIES FILES THE SAME WAY THE DEPLOY DOES. The migration is played by spawning
 *    `tools/db-apply.js --file`, the command docs/ops-stage-1-base-account.md §9 tells the operator to
 *    run, so the rehearsal exercises the real path — same parser, one connection, same re-grant
 *    behaviour — rather than a private imitation that could pass while the deploy fails.
 *
 * Usage — read-only by default; anything that writes needs --yes-write:
 *
 *   node tools/rehearse-base-account.mjs --target            what would this be aimed at? writes nothing
 *   node tools/rehearse-base-account.mjs --local             fingerprint + audit + expectations, read-only
 *   node tools/rehearse-base-account.mjs --local --yes-write  full rehearsal: apply, probe, rollback
 *   node tools/rehearse-base-account.mjs --local --stage-local --yes-write
 *   node tools/rehearse-base-account.mjs --local --db accofinder_authtest --stage-schema --yes-write
 *
 * --stage-local wants a login that can CREATE DATABASE. Where the cluster's DDL login is not in the shell,
 * --stage-schema does the same job inside a database the app role already owns, by dropping and rebuilding
 * the `account` and `ops` schemas — which is what the account test suite does to accofinder_authtest every
 * run anyway, and why that name, and no other, is a sane target for it.
 *   node tools/rehearse-base-account.mjs --yes-write --expect-host <the restored server's FQDN>
 *
 * Credentials come from the environment; this tool stores none and falls back to none:
 *
 *   --local / --stage-local : 127.0.0.1:5433, login from CF_MIGRATE_DB_USER / CF_MIGRATE_DB_PASSWORD,
 *                             the same pair tools/db-apply.js uses on this machine.
 *   a restored copy        : CF_REHEARSAL_DB_HOST / _PORT / _NAME / _USER / _PASSWORD.
 *
 * --stage-local builds the scratch database itself: CREATE DATABASE, load db/schema.sql, play both
 * rollback files so the 2026-12-20 objects are genuinely absent, then seed rows in the shapes a real
 * table has. It is how this tool was proven on 127.0.0.1 before anyone pointed it at a restored server.
 *
 * Exit codes, the same convention as tools/verify-production-schema.mjs:
 *   0 the rehearsal passed   1 a finding (missing object, guard answered wrongly, rows moved)
 *   2 the tool could not run (refused target, no login, connection error) — deliberately not 1, because a
 *     failed read looks exactly like a failed check, and conflating them is how a rehearsal quietly
 *     becomes a green.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const requireFromPortal = createRequire(path.join(ROOT, 'services', 'portal', 'package.json'));
const pg = requireFromPortal('pg');

const MIG_BASE = 'db/migrations/2026-12-20-base-account.sql';
const MIG_INBOX = 'db/migrations/2026-12-20-approvals-inbox.sql';
const RB_BASE = 'db/migrations/2026-12-20-base-account.rollback.sql';
const RB_INBOX = 'db/migrations/2026-12-20-approvals-inbox.rollback.sql';

/* ------------------------------------------------------------------------- arguments */

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
// Both shapes, because an operator typing this at a terminal will not remember which one the file
// preferred: --db name and --db=name.
const opt = (name, dflt) => {
  const eq = argv.find((a) => a.startsWith(`--${name}=`));
  if (eq) return eq.slice(name.length + 3);
  const at = argv.indexOf(`--${name}`);
  if (at >= 0 && argv[at + 1] && !argv[at + 1].startsWith('--')) return argv[at + 1];
  return dflt;
};

const LOCAL = flag('local');
const WRITE = flag('yes-write');
const STAGE = flag('stage-local');
const STAGE_SCHEMA = flag('stage-schema');
const TARGET_ONLY = flag('target');
const DB = opt('db', LOCAL || STAGE ? 'accofinder_rehearse' : (process.env.CF_REHEARSAL_DB_NAME || null));
const EXPECT_HOST = opt('expect-host', null);
const OUT_DIR = opt('out', path.join('.scratch', 'qa'));

/* --------------------------------------------------------------------- config readers */

const parseEnvFile = (file) => {
  if (!fs.existsSync(file)) return {};
  const out = {};
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = /^([A-Za-z0-9_]+)=(.*)$/.exec(line.trim());
    if (m) out[m[1]] = m[2].trim().replace(/^"|"$/g, '');
  }
  return out;
};

/**
 * Every host and database name a service on this estate is configured to read. Held in memory for one
 * comparison and never printed: the refusal says "that is a configured database", it does not repeat a
 * production DSN into an evidence file.
 */
function configuredNames() {
  const hosts = new Set();
  const dbs = new Set();
  const svcDir = path.join(ROOT, 'services');
  for (const svc of fs.readdirSync(svcDir)) {
    for (const f of ['.env', '.env.local', '.env.production']) {
      const env = parseEnvFile(path.join(svcDir, svc, f));
      if (env.CF_DB_HOST) hosts.add(String(env.CF_DB_HOST).toLowerCase());
      if (env.CF_DB_NAME) dbs.add(String(env.CF_DB_NAME).toLowerCase());
    }
  }
  return { hosts, dbs };
}

/**
 * A login for the loopback cluster, found rather than asked for.
 *
 * The order is deliberate, and so is the loopback test inside every candidate: `services/account/.env` is
 * the file the auth suite reads, and on a machine where it has been repointed at the deployed server the
 * same key holds a production credential. A file whose CF_DB_HOST is not 127.x therefore offers nothing
 * here, whatever else it contains. Only the outcome is printed — which file and which key — never a value,
 * so the tool stays runnable from a checkout while the evidence file stays safe to paste into a report.
 */
function resolveLoopbackLogin() {
  if (process.env.CF_MIGRATE_DB_PASSWORD) {
    return { user: process.env.CF_MIGRATE_DB_USER || 'postgres', password: process.env.CF_MIGRATE_DB_PASSWORD, source: 'the shell' };
  }
  const svcDir = path.join(ROOT, 'services');
  const files = ['.env', '.env.local'];
  const candidates = [];
  for (const svc of fs.readdirSync(svcDir)) {
    for (const f of files) candidates.push(path.join(svcDir, svc, f));
  }
  for (const f of [path.join(ROOT, '.env'), path.join(ROOT, '.env.local'), path.join(ROOT, 'tools', '.env')]) {
    candidates.push(f);
  }
  for (const file of candidates) {
    const env = parseEnvFile(file);
    const host = String(env.CF_DB_HOST || '').toLowerCase();
    if (!/^127\.|^localhost$|^::1$/.test(host)) continue;
    if (env.CF_MIGRATE_DB_PASSWORD) {
      return { user: env.CF_MIGRATE_DB_USER || 'postgres', password: env.CF_MIGRATE_DB_PASSWORD, source: path.relative(ROOT, file) };
    }
  }
  // Last resort, named as a last resort: the app login. It can usually read the catalogue and almost
  // never owns account.users, so the DDL stage will say so out loud rather than let the rehearsal report
  // a green it did not earn.
  for (const file of candidates) {
    const env = parseEnvFile(file);
    const host = String(env.CF_DB_HOST || '').toLowerCase();
    if (!/^127\.|^localhost$|^::1$/.test(host)) continue;
    const pw = env.CF_DB_PASS || env.CF_DB_PASSWORD;
    if (pw && env.CF_DB_USER) {
      return { user: env.CF_DB_USER, password: pw, source: path.relative(ROOT, file) + ' (app role, not a DDL role)' };
    }
  }
  fail('Refused: no loopback login found. Set CF_MIGRATE_DB_USER and CF_MIGRATE_DB_PASSWORD in the shell, or '
    + 'put them in a services/<svc>/.env whose CF_DB_HOST is 127.0.0.1. This tool reads no committed value, '
    + 'because a committed fallback is the defect this release removes.');
}

function target() {
  if (LOCAL || STAGE) {
    const cred = resolveLoopbackLogin();
    return { host: '127.0.0.1', port: 5433, database: DB, ...cred, kind: 'loopback' };
  }
  if (!DB) {
    fail('Refused: no database named. Pass --db <name>, or set CF_REHEARSAL_DB_NAME. The tool will not let '
      + 'the driver default, because with no name Postgres opens a database called after the login.');
  }
  const host = process.env.CF_REHEARSAL_DB_HOST;
  const user = process.env.CF_REHEARSAL_DB_USER;
  const password = process.env.CF_REHEARSAL_DB_PASSWORD;
  if (!host || !user || !password) {
    fail('Refused: CF_REHEARSAL_DB_HOST / CF_REHEARSAL_DB_USER / CF_REHEARSAL_DB_PASSWORD are not all set. '
      + 'For this machine\'s cluster pass --local instead.');
  }
  return {
    host,
    port: Number(process.env.CF_REHEARSAL_DB_PORT || 5432),
    database: DB,
    user,
    password,
    source: 'CF_REHEARSAL_DB_*',
    kind: 'restored copy',
  };
}

function fail(message) {
  console.error(message);
  process.exit(2);
}

/** The gates. Returns the reason it would refuse, or null when the target is safe to write. */
function refusal(t) {
  const cfg = configuredNames();
  const loopback = /^127\./.test(t.host) || t.host === 'localhost' || t.host === '::1';
  if (!loopback && !EXPECT_HOST) {
    return 'the target is not a loopback address and no --expect-host was typed. Rehearsing against a '
      + 'restored copy is a deliberate act: name the server you mean.';
  }
  if (!loopback && t.host.toLowerCase() !== String(EXPECT_HOST).toLowerCase()) {
    return 'the target host is not the string passed to --expect-host.';
  }
  if (!loopback && cfg.hosts.has(t.host.toLowerCase())) {
    return 'the target host is one a service config already points at. That is the live server, not a copy.';
  }
  if (!DB) return 'no database named (--db <name> or CF_REHEARSAL_DB_NAME).';
  if (cfg.dbs.has(String(DB).toLowerCase())) {
    return `a service on this estate is configured to read a database named "${DB}". The rehearsal needs a `
      + 'name no desk uses; on the loopback cluster that is accofinder_rehearse.';
  }
  return null;
}

/* ----------------------------------------------------------------------- expectations */

/**
 * The objects the two files must leave behind, each with the migration line that creates it, so a
 * reported absence points at a statement rather than at a guess. The grants belong here because a table
 * the runtime role cannot see is a failure this estate has hit before (the re-grant note in
 * tools/db-apply.js: `GRANT ... ON ALL TABLES` only covers tables that exist at that moment).
 */
const EXPECT = [
  { kind: 'column', name: 'account.users.is_system', line: `${MIG_BASE}:47` },
  { kind: 'index', name: 'account.users_one_system', line: `${MIG_BASE}:50` },
  { kind: 'function', name: 'account.protect_system_user', line: `${MIG_BASE}:53` },
  { kind: 'trigger', name: 'account.users.account_users_protect_system', line: `${MIG_BASE}:97` },
  { kind: 'table', name: 'account.recovery_code', line: `${MIG_BASE}:107` },
  { kind: 'index', name: 'account.recovery_code_user_idx', line: `${MIG_BASE}:125` },
  { kind: 'table', name: 'ops.staff_account', line: `${MIG_BASE}:135` },
  { kind: 'index', name: 'ops.staff_account_work_email_live', line: `${MIG_BASE}:165` },
  { kind: 'index', name: 'ops.staff_account_directory_idx', line: `${MIG_BASE}:167` },
  { kind: 'grant', name: 'acco_service:SELECT:account.recovery_code', line: `${MIG_BASE}:177` },
  { kind: 'grant', name: 'acco_service:INSERT:ops.staff_account', line: `${MIG_BASE}:184` },
  { kind: 'table', name: 'ops.pending_item', line: `${MIG_INBOX}:69` },
  { kind: 'index', name: 'ops.pending_item_open_idx', line: `${MIG_INBOX}:124` },
  { kind: 'grant', name: 'acco_service:SELECT:ops.pending_item', line: `${MIG_INBOX}:138` },
  { kind: 'grant', name: 'acco_service:USAGE:ops.pending_item_id_seq', line: `${MIG_INBOX}:139` },
];

/* --------------------------------------------------------------------------- evidence */

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const lines = [];
const say = (s = '') => { lines.push(s); console.log(s); };
const pad = (s, n) => String(s).padEnd(n);

function writeEvidence() {
  try {
    fs.mkdirSync(path.join(ROOT, OUT_DIR), { recursive: true });
    fs.writeFileSync(path.join(ROOT, OUT_DIR, `21-rehearse-${stamp}.log`), lines.join('\n') + '\n');
  } catch (e) {
    console.error('(evidence file could not be written: ' + e.message + ')');
  }
}

/* ------------------------------------------------------------------------ connection */

async function connect(t, database) {
  const client = new pg.Client({
    host: t.host,
    port: t.port,
    database: database || t.database,
    user: t.user,
    password: t.password,
    ssl: /^127\.|^(localhost|::1)$/.test(t.host) ? false : { rejectUnauthorized: false },
    connectionTimeoutMillis: 20000,
  });
  await client.connect();
  await client.query("SET TIME ZONE 'UTC'");
  return client;
}

/** What the server says about this session — the second half of the loopback gate. */
async function whereAreWe(client) {
  const r = await client.query(
    'SELECT current_database() AS db, coalesce(host(inet_server_addr()), \'(local socket)\') AS addr, '
    + 'inet_server_port() AS port, split_part(version(), \' \', 2) AS version',
  );
  return r.rows[0];
}

/** What the server reports about the login it was handed — printed as capabilities, never as a secret. */
async function capabilities(client) {
  const r = await client.query(
    'SELECT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS super,'
    + " has_database_privilege(current_user, current_database(), 'CREATE') AS createdb,"
    + ' coalesce((SELECT tableowner FROM pg_tables WHERE schemaname = \'account\' AND tablename = \'users\')'
    + ' = current_user, false) AS owns_users',
  );
  return r.rows[0];
}

async function reportCapabilities(client) {
  const c = await capabilities(client);
  say(`login     superuser: ${c.super}  ·  can create a database: ${c.createdb}  ·  owns account.users: ${c.owns_users}`);
  if (!c.super && !c.owns_users) {
    say('          this login cannot ALTER account.users, so the apply stage will be refused by the server.');
    say('          Name the role that created the schema — on this estate db-init.ps1 used the postgres role.');
  }
  return c;
}

/* ------------------------------------------------------------------------ fingerprint */

async function fingerprint(client) {
  const present = new Map();
  const mark = (label, detail) => present.set(label, detail || true);

  const one = (sql) => client.query(sql).then((r) => r.rows);

  for (const r of await one("SELECT table_schema s, table_name n FROM information_schema.tables WHERE table_schema IN ('account','ops')")) {
    mark(`table:${r.s}.${r.n}`);
  }
  for (const r of await one("SELECT table_schema s, table_name t, column_name n, data_type dt, is_nullable nn, column_default df "
    + "FROM information_schema.columns WHERE table_schema='account' AND table_name='users' AND column_name='is_system'")) {
    mark(`column:${r.s}.${r.t}.${r.n}`, `${r.dt} ${r.nn === 'NO' ? 'NOT NULL' : 'nullable'} default=${r.df ?? 'none'}`);
  }
  for (const r of await one("SELECT schemaname s, indexname n, indexdef d FROM pg_indexes WHERE schemaname IN ('account','ops')")) {
    mark(`index:${r.s}.${r.n}`, /unique/i.test(r.d) ? 'unique' : 'plain');
  }
  for (const r of await one("SELECT n.nspname s, p.proname n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace "
    + "WHERE n.nspname IN ('account','ops')")) {
    mark(`function:${r.s}.${r.n}`);
  }
  for (const r of await one("SELECT c.relname tbl, t.tgname n FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid "
    + "WHERE NOT t.tgisinternal AND c.relname IN ('users','recovery_code','staff_account','pending_item')")) {
    mark(`trigger:${r.tbl}.${r.n}`);
  }
  for (const r of await one('SELECT grantee g, privilege_type p, table_schema s, table_name t '
    + 'FROM information_schema.role_table_grants WHERE table_schema IN (\'account\',\'ops\') '
    + 'AND grantee IN (\'acco_service\',\'acco_owner\')')) {
    mark(`grant:${r.g}:${r.p}:${r.s}.${r.t}`);
  }
  for (const r of await one("SELECT n.nspname s, c.relname n, a.privilege_type p, r.rolname g FROM pg_class c "
    + 'JOIN pg_namespace n ON n.oid = c.relnamespace '
    + 'CROSS JOIN LATERAL aclexplode(c.relacl) a JOIN pg_roles r ON r.oid = a.grantee '
    + "WHERE c.relkind = 'S' AND n.nspname IN ('account','ops')")) {
    mark(`grant:${r.g}:${r.p}:${r.s}.${r.n}`);
  }

  const keyOf = (e) => {
    if (e.kind === 'trigger') return [...present.keys()].find((k) => k.startsWith('trigger:') && k.endsWith(`.${e.name.split('.').pop()}`));
    if (e.kind === 'index') return [...present.keys()].find((k) => k.startsWith('index:') && k.endsWith(`.${e.name.split('.').pop()}`));
    return `${e.kind}:${e.name}`;
  };
  const resolve = (e) => present.has(keyOf(e));

  const facts = await one(`
    SELECT
      (SELECT count(*) FROM account.users)::text AS users,
      (SELECT count(*) FROM account.users WHERE role = 'admin')::text AS admins,
      (SELECT count(*) FROM account.users WHERE is_suspended)::text AS suspended,
      (SELECT count(*) FROM account.users WHERE password_hash IS NULL OR length(password_hash) = 0)::text AS empty_hashes,
      (SELECT count(*) FROM (SELECT lower(btrim(email)) e FROM account.users GROUP BY 1 HAVING count(*) > 1) d)::text AS dup_emails,
      (SELECT coalesce(md5(string_agg(password_hash, '|' ORDER BY id)), '(none)') FROM account.users) AS hash_digest,
      (SELECT coalesce(md5(string_agg(lower(btrim(email)), '|' ORDER BY id)), '(none)') FROM account.users) AS email_digest,
      (SELECT coalesce(string_agg(n::text || ' x ' || algo, ',  ' ORDER BY algo), '(none)')
         FROM (SELECT coalesce(left(password_hash, 9), '(null)') algo, count(*) n FROM account.users GROUP BY 1) a) AS algos,
      (SELECT coalesce(string_agg(len || ' chars x ' || n, ',  ' ORDER BY len), '(none)')
         FROM (SELECT length(password_hash) len, count(*) n FROM account.users GROUP BY 1) l) AS lens,
      (SELECT coalesce(string_agg(role || '=' || n, ', ' ORDER BY role), '(none)')
         FROM (SELECT role, count(*) n FROM account.users GROUP BY 1) r) AS roles,
      pg_size_pretty(pg_total_relation_size('account.users')) AS users_size
  `).then((r) => r[0]);

  const optional = {};
  if (present.has('table:account.recovery_code')) optional.recovery_code = (await one('SELECT count(*)::text n FROM account.recovery_code'))[0].n;
  if (present.has('table:ops.staff_account')) optional.staff_account = (await one('SELECT count(*)::text n FROM ops.staff_account'))[0].n;
  if (present.has('table:ops.pending_item')) optional.pending_item = (await one('SELECT count(*)::text n FROM ops.pending_item'))[0].n;
  if (present.has('column:account.users.is_system')) optional.system_rows = (await one('SELECT count(*)::text n FROM account.users WHERE is_system'))[0].n;

  return { facts, optional, objects: EXPECT.map((e) => ({ ...e, present: resolve(e), detail: present.get(keyOf(e)) })) };
}

function reportFingerprint(tag, fp) {
  say(`--- ${tag}`);
  say(`  users ${pad(fp.facts.users, 6)} admins ${pad(fp.facts.admins, 5)} suspended ${pad(fp.facts.suspended, 5)} size ${fp.facts.users_size}`);
  say(`  password-hash digest ${fp.facts.hash_digest}   (moves if any stored credential is rewritten)`);
  say(`  email digest         ${fp.facts.email_digest}`);
  say(`  roles ${fp.facts.roles}`);
  say(`  hash algorithms ${fp.facts.algos}`);
  say(`  hash lengths ${fp.facts.lens}`);
  say(`  empty hashes ${fp.facts.empty_hashes}   duplicate mailboxes ${fp.facts.dup_emails}`);
  if (Object.keys(fp.optional).length) say(`  ${JSON.stringify(fp.optional)}`);
  const there = fp.objects.filter((o) => o.present);
  const gone = fp.objects.filter((o) => !o.present);
  say(`  objects from the two files: ${there.length} present, ${gone.length} absent`);
  for (const o of there) say(`    + ${pad(o.kind, 9)} ${pad(o.name, 48)} ${o.detail || ''}  ${o.line}`);
  for (const o of gone) say(`    - ${pad(o.kind, 9)} ${pad(o.name, 48)} absent  ${o.line}`);
  say('');
  return { there, gone };
}

/* ---------------------------------------------------------------------------- probes */

/**
 * Each probe names the failure it exists to catch, because a probe that only says "expect an error"
 * passes on any error, which is how a guard that refuses everything reads as a guard that works. The ids
 * come from the copy, so the probes bite real rows rather than fixtures. Every statement below is either
 * a no-op update or lives inside the transaction that is rolled back.
 *
 * Values are substituted at run time from the `{tokens}` rather than when the list is built: `{platform}`
 * does not exist until P3 creates it, and a list interpolated up front would send every later probe after
 * `WHERE id = NULL`, which answers nothing and fails as quietly as it passes.
 */
function probeSet() {
  return [
    { id: 'P1', why: 'an ordinary member can still be edited', sql: 'UPDATE account.users SET last_desk = last_desk WHERE id = {ordinary}', want: 'ok' },
    { id: 'P2', why: 'an ordinary member can still be deleted: the guard is one row, not the table', sql: 'DELETE FROM account.users WHERE id = {doomed}', want: 'ok' },
    { id: 'P3', why: 'the base account can be created at all (an INSERT is outside the trigger by design)', sql: 'INSERT INTO account.users (email, password_hash, full_name, role, is_system, is_verified, is_suspended) '
        + "VALUES ({platformEmail}, '$argon2id$rehearsal-placeholder$not-a-credential', 'Rehearsal Base', 'admin', TRUE, TRUE, FALSE) RETURNING id", want: 'row', store: 'platform' },
    { id: 'P4', why: 'a second base account is impossible', sql: 'INSERT INTO account.users (email, password_hash, full_name, role, is_system, is_verified, is_suspended) '
        + "VALUES ({platformEmail2}, '$argon2id$rehearsal-placeholder$not-a-credential', 'Rehearsal Base Two', 'admin', TRUE, TRUE, FALSE)", want: '23505', message: 'users_one_system' },
    { id: 'P5', why: 'the base account cannot be removed by SQL, whoever holds the session', sql: 'DELETE FROM account.users WHERE id = {platform}', want: '42501', message: 'cannot be removed' },
    { id: 'P6', why: 'the base account cannot be suspended', sql: 'UPDATE account.users SET is_suspended = TRUE WHERE id = {platform}', want: '42501', message: 'cannot be suspended' },
    { id: 'P7', why: 'the base account keeps its role', sql: "UPDATE account.users SET role = 'seeker' WHERE id = {platform}", want: '42501', message: 'role of the AccoFinder base account is fixed' },
    { id: 'P8', why: 'the base account cannot be made ordinary', sql: 'UPDATE account.users SET is_system = FALSE WHERE id = {platform}', want: '42501', message: 'cannot be made ordinary' },
    { id: 'P9', why: 'an ordinary row cannot promote itself to the platform account', sql: 'UPDATE account.users SET is_system = TRUE WHERE id = {ordinary}', want: '23505', message: 'only one platform account' },
    { id: 'P10', why: 'a recovery kit can be written', sql: "INSERT INTO account.recovery_code (user_id, code_hash, kit_id) VALUES ({platform}, '" + 'a'.repeat(64) + "', 'rehearse')", want: 'ok' },
    { id: 'P11', why: 'and the same code cannot exist twice', sql: "INSERT INTO account.recovery_code (user_id, code_hash, kit_id) VALUES ({platform}, '" + 'a'.repeat(64) + "', 'rehearse')", want: '23505', message: 'code_hash_key' },
    { id: 'P12', why: 'a staff seat can be opened against an existing account', sql: "INSERT INTO ops.staff_account (user_id, full_name, work_email, status) VALUES ({ordinary}, 'Rehearsal One', 'rehearse+staff@accofinder.example', 'active')", want: 'ok' },
    { id: 'P13', why: 'two live staff may not share a mailbox, whatever the case they typed', sql: "INSERT INTO ops.staff_account (user_id, full_name, work_email, status) VALUES ({ordinary2}, 'Rehearsal Two', 'REHEARSE+STAFF@accofinder.example', 'active')", want: '23505', message: 'staff_account_work_email_live' },
    { id: 'P14', why: 'an ended seat releases the mailbox so the person can be replaced', sql: "UPDATE ops.staff_account SET status = 'ended' WHERE user_id = {ordinary}", want: 'ok' },
    { id: 'P15', why: 'and the mailbox is refilled in the same breath', sql: "INSERT INTO ops.staff_account (user_id, full_name, work_email, status) VALUES ({ordinary2}, 'Rehearsal Three', 'rehearse+staff@accofinder.example', 'active')", want: 'ok' },
    { id: 'P16', why: 'deleting an account takes its staff row with it (cascade, not an orphan)', sql: 'DELETE FROM account.users WHERE id = {ordinary}', want: 'ok' },
  ];
}

async function runProbes(client) {
  const results = [];
  const store = {};
  await client.query('BEGIN');
  try {
    const picks = await client.query('SELECT id FROM account.users WHERE NOT is_system ORDER BY id ASC LIMIT 3');
    if (picks.rows.length < 3) {
      results.push({ id: 'P0', pass: false, expected: 'three ordinary rows to probe', got: `the copy has ${picks.rows.length}` });
      return results;
    }
    const digits = (v) => (/^[0-9]+$/.test(String(v)) ? String(v) : null);
    store.ordinary = digits(picks.rows[0].id);
    store.ordinary2 = digits(picks.rows[1].id);
    store.doomed = digits(picks.rows[2].id);
    // The two probe addresses are generated, not fixed: the copy carries real accounts, and a hard-coded
    // rehearse@ address could collide with users_email_normalized and answer the probe with the wrong error.
    store.platformEmail = "concat('rehearse-base+', md5(random()::text), '@accofinder.example')";
    store.platformEmail2 = "concat('rehearse-base2+', md5(random()::text), '@accofinder.example')";

    for (const p of probeSet()) {
      const wanted = [...p.sql.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
      const absent = wanted.filter((k) => !store[k]);
      if (absent.length) {
        results.push({
          id: p.id, pass: false, why: p.why, expected: p.want,
          got: `no value for {${absent.join(', ')}} — an earlier probe did not produce it`,
        });
        continue;
      }
      const sql = p.sql.replace(/\{(\w+)\}/g, (_, k) => store[k]);
      // One savepoint per probe. Without it the first refused statement aborts the transaction and every
      // later probe answers 25P02 — which the tool would then report as twelve guard failures when the
      // guards never ran. Measured on the dress run of 2026-12-20: P4 refused, P5 through P16 all read
      // "current transaction is aborted".
      await client.query('SAVEPOINT probe');
      let outcome = { ok: true, rows: 0 };
      try {
        const r = await client.query(sql);
        if (p.store && r.rows && r.rows.length) store[p.store] = digits(r.rows[0].id);
        outcome = { ok: true, rows: r.rowCount };
        await client.query('RELEASE SAVEPOINT probe');
      } catch (e) {
        outcome = { ok: false, code: e.code || '', message: String(e.message || '').trim().replace(/\s+/g, ' ') };
        await client.query('ROLLBACK TO SAVEPOINT probe');
      }
      const wantsError = p.want !== 'ok' && p.want !== 'row';
      const pass = wantsError
        ? (!outcome.ok && outcome.code === p.want && (!p.message || outcome.message.includes(p.message)))
        : outcome.ok;
      results.push({
        id: p.id,
        why: p.why,
        pass,
        expected: wantsError ? `${p.want} containing "${p.message}"` : 'accepted',
        got: outcome.ok ? `accepted (${outcome.rows} row)` : `${outcome.code} ${outcome.message}`,
      });
    }
  } finally {
    await client.query('ROLLBACK');
  }
  return results;
}

/* --------------------------------------------------------------------- apply / rollback */

const redact = (text, secret) => (secret ? String(text).split(secret).join('[redacted]') : String(text));

function applyFile(t, file) {
  const started = Date.now();
  const env = {
    ...process.env,
    CF_DB_HOST: t.host,
    CF_DB_PORT: String(t.port),
    CF_DB_NAME: t.database,
    CF_MIGRATE_DB_USER: t.user,
    CF_MIGRATE_DB_PASSWORD: t.password,
  };
  const args = [path.join('tools', 'db-apply.js'), '--file', file];
  if (!/^127\.|^(localhost|::1)$/.test(t.host)) args.push('--allow-remote');
  try {
    const out = execFileSync(process.execPath, args, {
      cwd: ROOT, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 900000,
    });
    return { ok: true, ms: Date.now() - started, tail: redact(out, t.password).trim().split('\n').slice(-5).join('\n') };
  } catch (e) {
    const out = [e.stdout, e.stderr].filter(Boolean).map((s) => redact(s, t.password)).join('\n');
    return { ok: false, ms: Date.now() - started, tail: out.trim().split('\n').slice(-14).join('\n') || e.message };
  }
}

async function playFile(client, file) {
  // Only --stage-local uses this: db/schema.sql is not a migration, and tools/db-apply.js will not play
  // it through --file, so the staging path talks to the server directly.
  await client.query(fs.readFileSync(path.join(ROOT, file), 'utf8'));
}

const pgIdent = (name) => {
  if (!/^[a-z0-9_]+$/i.test(name)) throw new Error(`refusing to name a database ${name}`);
  return `"${name}"`;
};

/**
 * Rows chosen for the shapes a migration can trip over: two addresses that normalise to the same mailbox
 * in different cases, a name outside ASCII, an account both verified and suspended, and stored hashes of
 * two families and three lengths. One row is deliberately broken (an empty password_hash) so the audit's
 * own count is seen to be able to fail — a check that has never gone red is not a check.
 */
async function seedRows(client) {
  const rows = [
    ['rehearse.member@example.com', '$argon2id$v=19$m=65536,t=4,p=1$c2FsdHNhbHRzYWx0cw$ZGVtb2hhc2hZcmVwcmVzZW50czE0Ynl0ZXM', 'Thabo Nkosi', 'seeker', true, false],
    ['Rehearse.Landlord@Example.COM', '$2y$12$C6UzXkLm0pQrStUvWxYzAeBcDfGhIjKlMnOpQrStUvWxYzA1B2C3', 'Grace Mokoena', 'landlord', true, false],
    ['rehearse.landlord@example.com', '$2y$12$C6UzXkLm0pQrStUvWxYzAeBcDfGhIjKlMnOpQrStUvWxYzA1B2C3', 'Same Mailbox', 'landlord', false, false],
    ['rehearse.provider@example.com', '$argon2id$v=19$m=65536,t=4,p=1$YW5vdGhlcnNhbHQ$YW5vdGhlcmRlbW9oYXNob2Zmb3VydGVlbmJ5dGVz', 'Aîsha Petersen', 'provider', true, false],
    ['rehearse.staff@example.com', '$argon2id$v=19$m=65536,t=4,p=1$c2FsdHNhbHRzYWx0cw$ZGVtb2hhc2hZcmVwcmVzZW50czE0Ynl0ZXM', 'Ops Support', 'staff', true, false],
    ['rehearse.admin@example.com', '$2y$12$c3VwZXJhZG1pbmh5c2FsdGExMjM0NTY3ODkwYWJjZGVmZ2hpamtsbQ', 'Old Admin', 'admin', true, false],
    ['rehearse.broken@example.com', '', 'Cannot Sign In', 'seeker', true, false],
    ['rehearse.suspended@example.com', '$argon2id$v=19$m=65536,t=4,p=1$c2FsdHNhbHRzYWx0cw$ZGVtb2hhc2hZcmVwcmVzZW50czE0Ynl0ZXM', 'Paused Member', 'seeker', true, true],
  ];
  for (const [email, hash, name, role, verified, suspended] of rows) {
    await client.query(
      'INSERT INTO account.users (email, password_hash, full_name, role, is_verified, is_suspended, email_verified_at) '
      + 'VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING',
      [email, hash, name, role, verified, suspended, verified ? new Date('2026-11-02T08:00:00Z') : null],
    );
  }
  const n = await client.query('SELECT count(*)::text c FROM account.users');
  say(`  seeded ${n.rows[0].c} accounts: 5 roles, 2 hash families, mixed-case mailboxes, a non-ASCII name, `);
  say('  one verified-and-suspended row and one row with no stored password on purpose.');
}

/* ------------------------------------------------------------------------------ main */

(async () => {
  if (STAGE && !WRITE) fail('--stage-local builds a database, so it needs --yes-write as well.');
  if (STAGE_SCHEMA && !WRITE) fail('--stage-schema drops and rebuilds two schemas, so it needs --yes-write as well.');
  if (STAGE_SCHEMA && !LOCAL) fail('--stage-schema is for the loopback cluster only: it destroys the schemas it rebuilds.');
  const t = target();

  say('G1 REHEARSAL — the two 2026-12-20 migrations, against rows that were already there');
  say(`date      ${new Date().toISOString()}`);
  say(`target    ${t.kind}: ${t.host}:${t.port} database ${t.database} login ${t.user} from ${t.source || 'the rehearsal environment'} (password held, never printed)`);
  say(`writes    ${WRITE ? 'allowed' : 'read-only (--yes-write to enable)'}`);

  const why = refusal(t);
  if (why) {
    say('');
    say(`REFUSED — ${why}`);
    writeEvidence();
    process.exit(2);
  }
  let client;
  try {
    if (STAGE) {
      const admin = await connect(t, 'postgres');
      const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [DB]);
      if (exists.rowCount) {
        await admin.query(`DROP DATABASE ${pgIdent(DB)}`);
        say(`stage     dropped the previous ${DB}`);
      }
      await admin.query(`CREATE DATABASE ${pgIdent(DB)}`);
      await admin.end();
      say(`stage     created ${DB}`);
    }
    if (STAGE_SCHEMA) {
      const c = await connect(t);
      const w = await whereAreWe(c);
      if (!/^127\./.test(w.addr) && w.addr !== '(local socket)') {
        await c.end();
        fail(`Refused: --stage-schema would drop schemas on a server answering from ${w.addr}, which is not loopback.`);
      }
      for (const sch of ['account', 'ops']) {
        const owned = await c.query('SELECT tableowner FROM pg_tables WHERE schemaname = $1 LIMIT 1', [sch]);
        await c.query(`DROP SCHEMA IF EXISTS ${pgIdent(sch)} CASCADE`);
        say(`stage     dropped schema ${sch} (${owned.rowCount ? 'it held tables' : 'it was empty'})`);
      }
      await c.end();
    }
    client = await connect(t);
  } catch (e) {
    say('');
    say(`COULD NOT CONNECT — ${redact(e.message, t.password)}`);
    writeEvidence();
    process.exit(2);
  }

  const where = await whereAreWe(client);
  say(`server    ${where.db} answering from ${where.addr}:${where.port}, Postgres ${where.version}`);
  if (!STAGE && !STAGE_SCHEMA) await reportCapabilities(client);
  if (TARGET_ONLY) {
    say('');
    say('The gates pass: the name is not one any service config reads, and the address is '
      + (LOCAL || STAGE ? 'loopback' : 'the host typed in --expect-host'));
    say('Nothing was written. Drop --target to run the rehearsal.');
    await client.end();
    writeEvidence();
    process.exit(0);
  }

  if ((LOCAL || STAGE) && !/^127\./.test(where.addr) && where.addr !== '(local socket)') {
    say(`REFUSED — the config says 127.0.0.1 and the server reports it answered from ${where.addr}.`);
    await client.end();
    writeEvidence();
    process.exit(2);
  }
  say('');

  if (STAGE || STAGE_SCHEMA) {
    say('stage     loading db/schema.sql, playing both rollback files so the 2026-12-20 objects are');
    say('          genuinely absent, then seeding rows in the shapes a real table has. This is the path by');
    say('          which the tool is proved on 127.0.0.1 before anyone points it at a restored server.');
    await playFile(client, 'db/schema.sql');
    say('          schema.sql loaded');
    for (const f of [RB_BASE, RB_INBOX]) {
      await playFile(client, f);
      say(`          rollback played: ${f}`);
    }
    await seedRows(client);
    say('');
    say('stage     the rebuilt schemas, as the apply will see them:');
    await reportCapabilities(client);
    say('');
  }

  let failed = 0;
  const before = await fingerprint(client);
  reportFingerprint('BEFORE — the copy as it stands', before);

  say('AUDIT of the rows that already exist (the half the account suite cannot see)');
  say(`  accounts with no stored password : ${before.facts.empty_hashes}   any number above 0 is a member who cannot sign in`);
  say(`  two owners for one mailbox       : ${before.facts.dup_emails}   must be 0, else a reset mails whichever row the scan met first`);
  say(`  stored hash families in play     : ${before.facts.algos}`);
  say(`  stored hash lengths              : ${before.facts.lens}`);
  say(`  suspended accounts               : ${before.facts.suspended}`);
  say('');

  if (!WRITE) {
    say('READ-ONLY RUN — nothing was applied. Add --yes-write to play the migrations, the guards and the rollback.');
    await client.end();
    writeEvidence();
    process.exit(0);
  }

  // Stage the pre-migration shape through the rollback files, so the apply that follows is a real apply
  // and not an IF NOT EXISTS no-op. A copy restored from the 2026-12-18 backup already has these objects
  // only if someone applied the file, which is exactly what §G1 of the plan is trying to find out about.
  const pre1 = applyFile(t, RB_INBOX);
  const pre2 = applyFile(t, RB_BASE);
  say(`staged    both rollbacks: ${pre1.ok && pre2.ok ? 'ok' : 'FAILED'} in ${pre1.ms + pre2.ms} ms`);
  if (!pre1.ok || !pre2.ok) say('  ' + [pre1.tail, pre2.tail].join('\n  '));
  const pre = await fingerprint(client);
  const absent = pre.objects.filter((o) => !o.present).length;
  say(`          ${absent} of ${pre.objects.length} objects absent before the apply (0 means the staging did not hold)`);
  say(`          row digest after staging: ${pre.facts.hash_digest} ${pre.facts.hash_digest === before.facts.hash_digest ? '(unchanged — DDL moved no data)' : '(CHANGED — investigate)'}`);
  if (pre.facts.hash_digest !== before.facts.hash_digest) failed += 1;
  say('');

  const ap1 = applyFile(t, MIG_BASE);
  say(`apply     ${MIG_BASE}: ${ap1.ok ? 'ok' : 'FAILED'} in ${ap1.ms} ms`);
  say('  ' + ap1.tail.split('\n').join('\n  '));
  const ap2 = applyFile(t, MIG_INBOX);
  say(`apply     ${MIG_INBOX}: ${ap2.ok ? 'ok' : 'FAILED'} in ${ap2.ms} ms`);
  say('  ' + ap2.tail.split('\n').join('\n  '));
  say(`          the window the account desk is unavailable is those two numbers summed: `);
  say(`          ${ap1.ms + ap2.ms} ms against an account.users of ${pre.facts.users_size}.`);
  say('');
  if (!ap1.ok || !ap2.ok) {
    say('THE MIGRATION FAILED ON THIS SHAPE OF DATA — which is the answer the rehearsal exists to produce.');
    await client.end();
    writeEvidence();
    process.exit(1);
  }

  const after = await fingerprint(client);
  reportFingerprint('AFTER the two files', after);

  for (const o of after.objects.filter((x) => !x.present)) {
    say(`  MISSING ${o.kind} ${o.name}  ${o.line}`);
    failed += 1;
  }
  const stable = [
    ['users', 'the count of accounts'],
    ['admins', 'the count of role=admin'],
    ['suspended', 'the count of suspended accounts'],
    ['roles', 'the role distribution'],
    ['hash_digest', 'a stored credential'],
    ['email_digest', 'a stored address'],
    ['algos', 'the hash families'],
    ['lens', 'the hash lengths'],
    ['empty_hashes', 'the count of unusable hashes'],
    ['dup_emails', 'the count of shared mailboxes'],
  ];
  for (const [key, claim] of stable) {
    if (String(pre.facts[key]) !== String(after.facts[key])) {
      say(`  CHANGED ${claim}: ${pre.facts[key]} -> ${after.facts[key]}`);
      failed += 1;
    }
  }
  say(`  existing rows untouched by the migration: ${failed ? 'see the findings above' : 'yes — counts and digests identical'}\n`);

  say('GUARD PROBES — one transaction, rolled back at the end, so the copy keeps its rows');
  const probes = await runProbes(client);
  for (const p of probes) {
    say(`  ${p.pass ? 'PASS' : 'FAIL'}  ${pad(p.id, 5)} wanted ${pad(p.expected, 44)} got ${p.got}`);
    if (!p.pass) say(`        ${p.why}`);
    if (!p.pass) failed += 1;
  }
  const afterProbes = await fingerprint(client);
  const clean = afterProbes.facts.hash_digest === after.facts.hash_digest && afterProbes.facts.users === after.facts.users;
  say(`  the probes persisted nothing: ${clean ? 'confirmed — digest and row count identical' : 'NO, something escaped the ROLLBACK'}\n`);
  if (!clean) failed += 1;

  say('ROLLBACK');
  const br1 = applyFile(t, RB_INBOX);
  const br2 = applyFile(t, RB_BASE);
  say(`          ${br1.ok && br2.ok ? 'ok' : 'FAILED'} in ${br1.ms + br2.ms} ms`);
  const back = await fingerprint(client);
  reportFingerprint('AFTER the rollback', back);
  for (const o of back.objects.filter((x) => x.present)) {
    say(`  LEFT BEHIND by the rollback: ${o.kind} ${o.name}`);
    failed += 1;
  }
  for (const [key] of stable) {
    if (String(pre.facts[key]) !== String(back.facts[key])) {
      say(`  the rollback moved ${key}: ${pre.facts[key]} -> ${back.facts[key]}`);
      failed += 1;
    }
  }

  say('');
  say('='.repeat(96));
  say(failed
    ? `REHEARSAL FAILED — ${failed} finding(s) above. Do not push the auth set on top of this.`
    : 'REHEARSAL PASSED — both files applied on top of rows that were already there, every guard answered the '
      + 'way the runbook says, the stored credentials came out byte-identical, and the rollback returned the '
      + 'database to its starting shape.');
  say('='.repeat(96));

  await client.end();
  writeEvidence();
  process.exit(failed ? 1 : 0);
})().catch((e) => {
  const secret = process.env.CF_REHEARSAL_DB_PASSWORD || process.env.CF_MIGRATE_DB_PASSWORD || '';
  say('');
  say(`TOOL ERROR — ${redact(e.stack || e.message, secret)}`);
  writeEvidence();
  process.exit(2);
});
