// Does the staff register agree with itself, with the schema, and with the routes its tokens claim to open?
//
//   node tools/verify-staff-register.mjs                    # loopback dev database, every check
//   node tools/verify-staff-register.mjs --only seats,audit
//   node tools/verify-staff-register.mjs --show-ids 10 --strict
//   node tools/verify-staff-register.mjs --skip-routes
//
// The register is the one desk on this console that changes what another desk can *reach*: a word on
// `ops.staff_account.permissions` is the difference between a person opening the approvals inbox and hitting a
// 403 (docs/ops-stage-3-staff-register.md §3). That makes two kinds of mistake possible, and this tool measures
// one of them.
//
//   * **The table says something the code cannot honour.** A seat holding `users:read` — the spelling Stage 1's
//     own harness wrote — reaches nothing, because `core/staffDesks.js` has no such word. The page prints it as
//     residue and the next grant write discards it. Silent, until somebody wonders why a permissioned person is
//     refused.
//   * **The code says something the table cannot honour.** A token whose every path is absent from
//     `core/Router.js` opens no desk either, and yet the register offers it as a checkbox. `members`, `content`
//     and `health` are in that state on purpose (brief Stage 7 has not built those desks); a fourth would be a
//     bug, and §13's live sweep is what found the difference between the two.
//
// Neither mistake is visible from inside the console, because both render as a plausible-looking row. So the
// vocabulary here is imported from `services/ops/src/core/staffDesks.js` — the same file the gate reads, which is
// what makes this a code-vs-data check — while every statement about the rows is hand-written from
// `db/migrations/2026-12-20-staff-register.sql` and the `staff_account` block of `db/schema.sql`. The repository's
// own queries are deliberately not reused: a verifier that runs a desk's SQL against that desk's SQL proves only
// that a program agrees with itself.
//
// Read-only, and enforced rather than promised: every statement is a SELECT, the transaction opens `READ ONLY`,
// and the connection is the ops runtime role (`acco_service`) rather than the owner, so a seat this tool can see
// and the console cannot is a failure it prints instead of hiding. It refuses a non-loopback host unless
// `--allow-remote` is passed, because the default target must be the development database, not the estate.
//
// One deliberate reach across a schema boundary: the standing-tier query reads `account.users`. `src/server.js`
// binds ops to identity over HTTP ("no query against the account schema"), and that rule exists so a page load
// cannot take a lock on an account row. A hand-run diagnostic inside a read-only transaction is not a page load,
// and the question it answers — who holds a platform role the register has never heard of — cannot be asked over
// HTTP at all, because it is precisely about the accounts nobody has invited.
//
// Exit codes, the three the inbox verifier uses, kept distinct because an operator reaches for different work
// depending on which one fired:
//   0  nothing violated (notes may still have printed; `--strict` makes them fail)
//   1  a violation printed
//   2  the tool could not run: no database, missing table, refused host
import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';

const root = path.resolve(process.cwd());
const require = createRequire(path.join(root, 'services/ops/package.json'));
const pg = require('pg');
const { StaffDesks } = require(path.join(root, 'services/ops', 'src', 'core', 'staffDesks.js'));
const { Config } = require(path.join(root, 'services/ops', 'src', 'core', 'Config.js'));

const argv = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : (argv[i + 1] ?? '');
};
const STRICT = argv.includes('--strict');
const QUIET = argv.includes('--quiet');
const showIds = Math.max(0, Number(flag('show-ids', '8')) || 0);
const say = (...lines) => { if (!QUIET) process.stdout.write(lines.join('\n') + '\n'); };

const envFile = path.join(root, 'services/ops/.env');
const env = Object.fromEntries(
  readFileSync(envFile, 'utf8')
    .split(/\r?\n/)
    .filter((line) => /^CF_[A-Z0-9_]+=/.test(line))
    .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1).trim()]),
);

const database = flag('database') || env.CF_DB_NAME || 'accofinder';
const host = env.CF_DB_HOST || '127.0.0.1';
if (!['127.0.0.1', 'localhost', '::1'].includes(host) && !argv.includes('--allow-remote')) {
  process.stderr.write(`[register] REFUSED: ${host} is not loopback. Pass --allow-remote to check a hosted database.\n`);
  process.exit(2);
}
const client = new pg.Client({
  host,
  port: Number(env.CF_DB_PORT || 5433),
  database,
  user: env.CF_DB_USER || 'acco_service',
  password: env.CF_DB_PASSWORD || '',
  application_name: 'accofinder-staff-register-verify',
});

/* ------------------------------------------------------------------- the vocabulary, from the code */

/** Every word the gate can honour, spelled from the module the gate actually reads. */
const KNOWN = StaffDesks.allWords();

/** The seven verbs `StaffRegisterService.#log` writes; it is the only writer, so the list is closed. */
const ACTIONS = ['staff_invite', 'staff_invite_cancel', 'staff_accept', 'set_permissions',
  'staff_pause', 'staff_resume', 'staff_end'];
const ACTIONS_SQL = `'{${ACTIONS.join(',')}}'::text[]`;

/** Every path core/Router.js registers, GET or POST, read off the file so this cannot drift from it. */
function registeredPaths() {
  const src = readFileSync(path.join(root, 'services/ops', 'src', 'core', 'Router.js'), 'utf8');
  return [...src.matchAll(/this\.http\.(?:get|post)\('([^']+)'/g)].map((m) => m[1]);
}

/**
 * Which tokens open no route at all.
 *
 * Both verbs count, because `money.read` lists `/agencies/statements/raise` and that is a POST-only route: a GET
 * there answers 404 and reads exactly like a missing gate, which is the false positive §13 had to learn to skip.
 */
function decorativeTokens(routes) {
  const served = (prefix) => routes.some((route) => route === prefix
    || route.startsWith(`${prefix}/`) || route.startsWith(`${prefix}:`));
  return StaffDesks.TOKENS.filter((token) => {
    const prefixes = (StaffDesks.DESKS[token].paths || []).map((p) => p.prefix);
    return !prefixes.length || !prefixes.some(served);
  });
}

/* ---------------------------------------------------------------------------- the checks */

/**
 * `level` is this tool's judgement, not the desk's: `fail` means a row exists that no correct code path could
 * have written, `note` means a state the register documents and prints. `aggregate: true` marks a statement that
 * answers one summarising row and therefore only offends when the row is present.
 */
const CHECKS = [
  {
    group: 'seats',
    name: 'one seat per account',
    level: 'fail',
    why: 'UNIQUE (user_id) — schema.sql:2815 — makes this unreachable while the index exists, so an `ok` here is a '
      + 'statement about the schema, not the rows. Two seats for one person would let the gate read whichever the '
      + 'planner reached first, so what somebody could touch would depend on a query plan.',
    sql: `SELECT user_id, count(*)::int AS n FROM ops.staff_account GROUP BY user_id HAVING count(*) > 1`,
  },
  {
    group: 'seats',
    name: 'no two live seats share a mailbox',
    level: 'fail',
    why: 'staff_account_work_email_live is partial on `status <> \'ended\'`, so an ended person can be replaced '
      + 'while two live ones cannot share an address. Unreachable while the index exists — a hit means the index is '
      + 'not in this database, which is the migration-never-applied case this tool is for.',
    sql: `SELECT lower(work_email) AS mailbox, count(*)::int AS n
            FROM ops.staff_account WHERE status <> 'ended'
           GROUP BY 1 HAVING count(*) > 1`,
  },
  {
    group: 'seats',
    name: 'ended ⇔ stamped with a reason',
    level: 'fail',
    why: '`end()` sets status, end_date and ended_reason in one statement (StaffAccountRepo.js:205-214) and '
      + 'resume refuses an ended row, so a seat that is ended without a date — or dated and still live — was '
      + 'written by SQL rather than by the register. The page reads end_date as the history marker.',
    sql: `SELECT id, status, end_date, left(ended_reason, 40) AS reason FROM ops.staff_account
           WHERE (status = 'ended') <> (end_date IS NOT NULL)
              OR (status = 'ended' AND ended_reason = '')
              OR (status <> 'ended' AND end_date IS NOT NULL)`,
  },
  {
    group: 'seats',
    name: 'an ended seat holds no tokens',
    level: 'fail',
    why: 'The gate refuses the row whatever it holds — that is §8\'s fix, proven live at 403 — and `end()` also '
      + 'empties the list. Tokens on an ended row therefore came from a write that bypassed the service, and '
      + 'they are the shape that turns a raw-SQL "un-end" into a desk handed back.',
    sql: `SELECT id, user_id, array_to_string(permissions, ',') AS held
            FROM ops.staff_account WHERE status = 'ended' AND cardinality(permissions) > 0`,
  },
  {
    group: 'seats',
    name: 'every word is in the vocabulary',
    level: 'fail',
    why: '`permissions` has no CHECK on purpose (migration §4\'s last bullet, so the vocabulary can change '
      + 'without one), which leaves the register\'s refusal as the only guard. A row carrying an unknown word was '
      + 'written before that guard or around it: the seat looks permissioned and reaches nothing.',
    sql: `SELECT s.id, s.status, w.word
            FROM ops.staff_account s, unnest(s.permissions) AS w(word)
           WHERE w.word <> ALL($1::text[])
           ORDER BY s.id, w.word`,
    params: [KNOWN],
  },
  {
    group: 'seats',
    name: 'the permanent account holds no seat',
    level: 'fail',
    why: 'Approval §3: no employee may promote themselves into the base role, and a seat is the promotion path '
      + 'this console owns. `accept` refuses it and the register page cannot offer it, so a row here means a '
      + 'guard was stepped around — and the account that cannot be deleted now has a desk that can.',
    sql: `SELECT s.id, s.user_id, s.status, u.email
            FROM ops.staff_account s JOIN account.users u ON u.id = s.user_id
           WHERE u.is_system`,
  },
  {
    group: 'seats',
    name: 'an active seat that opens nothing',
    level: 'note',
    why: 'Legal, and the card says so: a person whose list was emptied still reaches their own seat and nothing '
      + 'else. Printed because in `enforce` that is indistinguishable from a grant that failed to land unless '
      + 'somebody looks at the count.',
    sql: `SELECT id, user_id, full_name FROM ops.staff_account
           WHERE status = 'active' AND cardinality(permissions) = 0`,
  },
  {
    group: 'invites',
    name: 'a live offer carries a 48-hex credential',
    level: 'fail',
    why: 'The accept route is mounted `/staff-invite/:token([0-9a-fA-F]{48})`, so a pending row holding anything '
      + 'else is an offer the register lists, mails-shaped and counted, that nobody can ever turn in. Generated by '
      + '`crypto.randomBytes(24)`, so a failure here means the row was written by hand or the generator changed.',
    sql: `SELECT id, work_email, left(token, 8) AS prefix, length(token) AS len FROM ops.staff_invite
           WHERE state = 'pending' AND token !~ '^[0-9a-f]{48}$'
           ORDER BY id`,
  },
  {
    group: 'invites',
    name: 'a spent offer holds no credential that still looks live',
    level: 'fail',
    why: '`ops.staff_invite.token` is NOT NULL and UNIQUE, so the member desk\'s habit of nulling the token on '
      + 'consumption (`OrgRepo.activate`) could not be copied here: nulling could happen exactly once across the '
      + 'whole table. `markAccepted`/`markCancelled` therefore rewrite it to `accepted-<id>`/`cancelled-<id>`, which '
      + 'is outside the route\'s 48-hex shape and still addresses the row by its own id. A settled row that keeps a '
      + 'live-looking token is that guarantee broken — the link still reads as a credential.',
    sql: `SELECT id, state, token FROM ops.staff_invite
           WHERE (state = 'accepted' AND token <> 'accepted-' || id::text)
              OR (state = 'cancelled' AND token <> 'cancelled-' || id::text)
           ORDER BY id`,
  },
  {
    group: 'invites',
    name: 'an offer marked expired is actually past its deadline',
    level: 'fail',
    why: 'Expiry is derived at read time (`StaffInviteRepo.STATE_EXPR` folds `expires_at <= now()` into '
      + '`live_state`) and written only when somebody acts on the row, so `state = \'expired\'` is a claim about a '
      + 'date. A row asserting it while its deadline is still in the future would close an offer early, and the '
      + 'page would have no way to say so.',
    sql: `SELECT id, work_email, expires_at, token FROM ops.staff_invite
           WHERE state = 'expired' AND expires_at > now()
           ORDER BY id`,
  },
  {
    group: 'invites',
    name: 'a deadline that passed is inert whatever the row says',
    level: 'note',
    why: 'An expired row keeps its 48-hex token on purpose — `markExpired` only settles the state — so its '
      + 'inertness rests on the accept guard\'s `expires_at > now()` rather than on a rewritten credential. Printed '
      + 'as a count because it is the one place where a spent-looking link in the table is correct behaviour, and a '
      + 'reader who meets it without this line will go looking for a bug.',
    sql: `SELECT id, state, left(token, 8) AS prefix, expires_at::date AS passed_on
            FROM ops.staff_invite
           WHERE state = 'pending' AND expires_at <= now()
           ORDER BY id`,
  },
  {
    group: 'invites',
    name: 'every offered word is in the vocabulary',
    level: 'fail',
    why: '`invite()` descopes before inserting and refuses by name (`unknown_token`), so residue here is an '
      + 'offer that would expand at accept time into a desk nobody chose.',
    sql: `SELECT i.id, i.work_email, w.word
            FROM ops.staff_invite i, unnest(i.permissions) AS w(word)
           WHERE w.word <> ALL($1::text[])
           ORDER BY i.id, w.word`,
    params: [KNOWN],
  },
  {
    group: 'invites',
    name: 'an open offer is not past its deadline',
    level: 'note',
    aggregate: true,
    why: '`preview()` settles a lapsed link on the read that discovers it, so a pending row past `expires_at` '
      + 'means nobody has opened the register since it lapsed. It is the one number on that page that can be '
      + 'behind the truth, so it is reported rather than corrected from a diagnostic.',
    sql: `SELECT count(*)::int AS lapsed, min(expires_at) AS oldest FROM ops.staff_invite
           WHERE state = 'pending' AND expires_at <= now()
           HAVING count(*) > 0`,
  },
  {
    group: 'invites',
    name: 'an open offer does not duplicate a live seat',
    level: 'fail',
    why: 'The partial unique index covers two live *seats*, not a seat and an offer, so nothing in the schema '
      + 'prevents this: a seat reached by another path while an offer for the same mailbox is still open leaves '
      + 'the accept to lose a race it cannot describe.',
    sql: `SELECT i.id, i.work_email, s.id AS seat, s.status
            FROM ops.staff_invite i
            JOIN ops.staff_account s ON lower(s.work_email) = lower(i.work_email)
           WHERE i.state = 'pending' AND s.status <> 'ended'`,
  },
  {
    group: 'audit',
    name: 'a null target is only ever an invitation',
    level: 'fail',
    why: 'Migration §2 made `target_id` nullable because an offer is about a mailbox that may not be an account '
      + 'yet; every other register verb has a real subject on the end of it. A null target on a pause or an end '
      + 'is an audit row that has forgotten whom it was about.',
    sql: `SELECT id, action, admin_id, left(detail, 60) AS detail
            FROM staff.user_admin_log
           WHERE target_id IS NULL AND action <> ALL(ARRAY['staff_invite','staff_invite_cancel'])
           ORDER BY id DESC LIMIT 20`,
  },
  {
    group: 'audit',
    name: 'a register row says what it touched',
    level: 'fail',
    why: 'The detail column is the only place a grant change is legible months later — the seat holds the current '
      + 'list, not the previous one — so `set_permissions` writes a before→after diff. A blank detail on a '
      + 'register verb is a row that records only that something happened.',
    sql: `SELECT id, action, target_id FROM staff.user_admin_log
           WHERE action = ANY($1::text[]) AND btrim(coalesce(detail, '')) = ''
           ORDER BY id DESC LIMIT 20`,
    params: [ACTIONS],
  },
  {
    group: 'audit',
    name: 'who has been refused lately',
    level: 'note',
    aggregate: true,
    why: 'Approval §5\'s shape: a refusal writes `ok = false` rather than nothing, because the attempt is the '
      + 'fact a reader wants. Printed as a number, never as a verdict — a register with no refusals is likelier '
      + 'a table nobody has used than a console nobody has misused.',
    sql: `SELECT count(*)::int AS rows, count(*) FILTER (WHERE NOT ok)::int AS refused, max(at) AS latest
            FROM staff.user_admin_log WHERE action = ANY($1::text[])
           HAVING count(*) > 0`,
    params: [ACTIONS],
  },
];

/** The group headers, so the run states what the table holds before it states what is wrong with it. */
const GROUPS = {
  seats: `
    SELECT count(*)::int AS rows,
           count(*) FILTER (WHERE status = 'active')::int AS active,
           count(*) FILTER (WHERE status = 'paused')::int AS paused,
           count(*) FILTER (WHERE status = 'invited')::int AS invited,
           count(*) FILTER (WHERE status = 'ended')::int AS ended,
           count(*) FILTER (WHERE status = 'active' AND cardinality(permissions) > 0)::int AS reachable,
           max(updated_at)::date AS last_write
      FROM ops.staff_account`,
  invites: `
    SELECT count(*)::int AS rows,
           count(*) FILTER (WHERE state = 'pending')::int AS pending,
           count(*) FILTER (WHERE state = 'pending' AND expires_at > now())::int AS open,
           count(*) FILTER (WHERE state = 'accepted')::int AS accepted,
           count(*) FILTER (WHERE state = 'expired')::int AS expired,
           count(*) FILTER (WHERE state = 'cancelled')::int AS cancelled
      FROM ops.staff_invite`,
  audit: `
    SELECT count(*)::int AS rows,
           count(*) FILTER (WHERE action = ANY(${ACTIONS_SQL}))::int AS register_rows,
           max(at)::date AS latest
      FROM staff.user_admin_log`,
};

const pad = (s, n) => String(s).padEnd(n);
const TABLES = ['ops.staff_account', 'ops.staff_invite', 'staff.user_admin_log'];

async function main() {
  await client.connect();
  // Two guarantees in one statement: nothing here can write, and every check sees one instant of the database,
  // so a seat edited mid-run cannot be misread as a violation.
  await client.query('BEGIN READ ONLY');

  say(`[register] services/ops/.env · ${database} @ ${host}:${env.CF_DB_PORT || 5433} as ${env.CF_DB_USER || 'acco_service'}`);

  for (const table of TABLES) {
    const exists = await client.query('SELECT to_regclass($1) AS t', [table]);
    if (!exists.rows[0].t) {
      await client.query('ROLLBACK');
      process.stderr.write(`\n[register] ${table} is absent in ${database}.`
        + ' Apply db/migrations/2026-12-20-staff-register.sql — this tool reports, it does not repair.\n');
      process.exit(2);
    }
  }

  // The gate's own configuration. These are a mode name and two numbers, not credentials, so they print as values;
  // the database password is read for the connection and named nowhere in this file's output.
  //
  // Read through `core/Config.js` rather than out of the .env text, and that is not a convenience. An earlier draft
  // of this line fell back to `CF_STAFF_INVITE_DAYS || '7'`; the code's default is 30 (`Config.js:153`), so a host
  // with the variable unset was told a number its own desk contradicts, and an invalid mode would print as typed
  // where the desk silently falls back to `off`. A verifier may print a wrong count, which is a finding; it may not
  // print a wrong *rule*, which is the thing the run was for.
  const deskConfig = new Config();
  say(`mode       CF_STAFF_GATE=${deskConfig.staffGate} · CF_STAFF_SEAT_TTL_MS=${deskConfig.staffSeatTtlMs}`
    + ` · CF_STAFF_INVITE_DAYS=${deskConfig.staffInviteDays}`
    + `   (read through core/Config.js, so these are what the desk answers with)`);
  say('             off      the register is a directory and opens nothing — the shipped default');
  say('             shadow   a refusal is logged and the request runs, which is how the set above gets measured');
  say('             enforce  a board-tier account needs a word on its seat row for each platform desk');

  const decorative = argv.includes('--skip-routes') ? [] : decorativeTokens(registeredPaths());
  say(`vocab      ${StaffDesks.TOKENS.length} tokens · ${KNOWN.length} words · `
    + `${Object.keys(StaffDesks.BUNDLES).length} bundles (${Object.keys(StaffDesks.BUNDLES).join(', ')})`);
  if (decorative.length) {
    say(`             no route consults: ${decorative.map((t) => `${t} [${StaffDesks.DESKS[t].state}]`).join(', ')}`);
    const undocumented = decorative.filter((t) => !['none', 'scoped'].includes(StaffDesks.DESKS[t].state));
    if (undocumented.length) {
      say(`             FLAG: ${undocumented.join(', ')} opens nothing and is not marked as such — the page would`);
      say('                   offer a checkbox that cannot be honoured.');
    }
  }

  const only = (flag('only') || '').split(',').map((s) => s.trim()).filter(Boolean);
  const wanted = only.length ? CHECKS.filter((c) => only.includes(c.group)) : CHECKS;
  if (!wanted.length) {
    process.stderr.write(`[register] --only matched nothing. Groups: ${[...new Set(CHECKS.map((c) => c.group))].join(', ')}\n`);
    process.exit(2);
  }

  let failed = 0;
  let noted = 0;
  let current = '';
  for (const check of wanted) {
    if (check.group !== current) {
      current = check.group;
      const summary = (await client.query(GROUPS[current])).rows[0];
      say(`\n— ${current} — ${Object.entries(summary).filter(([, v]) => v !== null).map(([k, v]) => `${k}=${v}`).join(' · ')}`);
    }
    const res = await client.query(check.sql, check.params || []);
    // Both aggregate statements carry `HAVING count(*) > 0`, so a returned row *is* the finding: one length check
    // serves the id-listing checks and the summarising ones without a per-check branch.
    const rows = res.rows;
    const offending = rows.length;
    if (!offending) {
      say(`  ok   ${pad(check.name, 44)}`);
      continue;
    }
    if (check.level === 'fail') failed += 1; else noted += 1;
    const verdict = check.level === 'fail' ? 'FAIL' : 'note';
    say(`  ${verdict} ${pad(check.name, 44)} ${check.aggregate ? JSON.stringify(rows[0]) : `${offending} row(s)`}`);
    say(`       ${check.why}`);
    if (!check.aggregate) {
      for (const row of rows.slice(0, showIds)) {
        say(`       ${Object.entries(row).map(([k, v]) => `${k}=${v === null ? '—' : v}`).join('  ')}`);
      }
      if (offending > showIds) say(`       … ${offending - showIds} more (--show-ids)`);
    }
  }

  // The exemption, measured rather than described. §6 leaves an account the register has never heard of to the
  // standing doors, so this set is the register's coverage gap: in `enforce` it is the list of people who reach
  // platform desks without ever appearing in the register. Not a defect — the number that says how wide the door
  // that the gate does not guard is, which is the figure an owner needs before switching modes at all.
  const exempt = await client.query(`
    SELECT u.id, u.email, u.role, u.is_verified
      FROM account.users u
     WHERE u.role = ANY(ARRAY['staff','admin']) AND NOT u.is_suspended
       AND NOT u.is_system
       AND NOT EXISTS (SELECT 1 FROM ops.staff_account s WHERE s.user_id = u.id)
     ORDER BY u.id`);
  say(`\n— standing tier with no seat row — ${exempt.rows.length}`);
  say('       §6\'s exemption: in every mode these accounts reach whatever Grants.board / Grants.administrator');
  say('       open for their role word, because the gate has no row to consult. In `off` that is the whole');
  say('       console; in `enforce` it is who can still work without appearing in the register at all.');
  for (const row of exempt.rows.slice(0, showIds)) {
    say(`       #${row.id} ${row.email} · role ${row.role} · verified ${row.is_verified}`);
  }
  if (exempt.rows.length > showIds) say(`       … ${exempt.rows.length - showIds} more (--show-ids)`);

  await client.query('ROLLBACK');
  await client.end();

  say('');
  if (failed || (STRICT && noted)) {
    process.stderr.write(`[register] ${failed} violation(s)`
      + (STRICT && noted ? ` and ${noted} note(s) under --strict` : noted ? `, ${noted} note(s) also printed` : '')
      + ` in ${database}.\n`);
    process.exit(1);
  }
  say(`[register] no violations in ${database}.${noted ? ` ${noted} note(s) printed above.` : ' Every check clean.'}`);
}

main().catch(async (err) => {
  process.stderr.write(`[register] Cannot run: ${err.message}\n`);
  try { await client.end(); } catch { /* the socket is already gone */ }
  process.exit(2);
});
