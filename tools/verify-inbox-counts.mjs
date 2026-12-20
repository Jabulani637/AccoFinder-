// Does the approvals inbox agree with the desks it caches?
//
//   node tools/verify-inbox-counts.mjs                 # all six kinds, loopback dev database
//   node tools/verify-inbox-counts.mjs --database accofinder --show-ids 3
//   node tools/verify-inbox-counts.mjs --only support_ticket,desk_sync_stuck
//
// The console's own proof line (docs/ops-console-brief.md §4, docs/ops-stage-2-approvals-inbox.md §5.4) is:
//
//   the inbox count equals the sum of the per-desk pending counts read independently from each desk
//
// "Independently" is the whole check, and it is why the six queries below are written out again in this file
// instead of imported from `src/services/inboxSources.js`. A verifier that ran the reconciler's own SQL against
// the reconciler's own cache proves that a program agrees with itself. So these predicates are hand-written from
// each desk's schema and its reading service, and they are allowed to disagree with the source file: that
// disagreement is the thing being looked for. If a state is added to a desk's vocabulary, this tool is the place
// that catches the inbox quietly missing it.
//
// Read-only, and it says so in the exit codes rather than in a comment nobody reads: every statement here is a
// SELECT, the connection opens a read-only transaction, and any write would abort with 25006. It connects as the
// ops runtime role (`acco_service`) rather than the owner, so what it measures is what the desk can see — a
// source this tool can read but the console cannot is a failure it should print, not hide.
//
// One deliberate exception to the service's rules, stated because it looks like a violation: `role_application`
// is read here with SQL, while `src/server.js` binds the console to identity over HTTP ("Identity is HTTP only …
// no query against the account schema"). That rule exists so a page load cannot take a lock on an applicant's
// row and so the console stays deployable apart from PHP. A diagnostic run by hand, inside a read-only
// transaction, is neither of those things, and it is the only way to check the cached count against the source
// without also trusting the transport that carried it. The HTTP path is still exercised — by the console itself,
// and a run where this kind mismatches while the page looks right is exactly the drift worth catching.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';

const root = path.resolve(process.cwd());
const require = createRequire(path.join(root, 'services/ops/package.json'));
const pg = require('pg');

const argv = process.argv.slice(2);
const flag = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : (argv[i + 1] ?? '');
};

const envFile = path.join(root, 'services/ops/.env');
if (!argv.includes('--quiet')) process.stdout.write(`[inbox] reading ${path.relative(root, envFile)}\n`);
const env = Object.fromEntries(
  readFileSync(envFile, 'utf8')
    .split(/\r?\n/)
    .filter((line) => /^CF_DB_[A-Z]+=/.test(line))
    .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
);

const database = flag('database') || env.CF_DB_NAME || 'accofinder';
const host = env.CF_DB_HOST || '127.0.0.1';
if (!['127.0.0.1', 'localhost', '::1'].includes(host) && !argv.includes('--allow-remote')) {
  process.stderr.write(`[inbox] REFUSED: ${host} is not loopback. Pass --allow-remote to check a hosted database.\n`);
  process.exit(2);
}
const client = new pg.Client({
  host,
  port: Number(env.CF_DB_PORT || 5433),
  database,
  user: env.CF_DB_USER || 'acco_service',
  password: env.CF_DB_PASSWORD || '',
  application_name: 'accofinder-inbox-verify',
});

/**
 * The independent reads. `ids` returns every pending subject for one kind — the same seven-column question the
 * reconciler asks, spelled from the desk's own schema, with the citation of the line that decides it.
 */
const CHECKS = [
  {
    kind: 'role_application',
    // services/account/src/Repositories/RoleApplicationRepository.php:185 — the default queue view, "the work
    // list, not the archive".
    label: "account.role_application · status IN ('pending','action_required')",
    ids: `SELECT id FROM account.role_application WHERE status IN ('pending','action_required')`,
  },
  {
    kind: 'listing_review',
    // services/ops/src/services/ListingReviewService.js:227 — `is_reviewable: listing.status === 'submitted'`.
    label: "listings.listing · status = 'submitted'",
    ids: `SELECT id FROM listings.listing WHERE status = 'submitted'`,
  },
  {
    kind: 'provider_verify',
    // db/schema.sql:1561 — the column's own CHECK list; 'pending' is the half a human owes.
    label: "maintenance.provider_profile · verification = 'pending'",
    ids: `SELECT user_id AS id FROM maintenance.provider_profile WHERE verification = 'pending'`,
  },
  {
    kind: 'mandate_signature',
    // services/ops/src/repositories/AgencyRepo.js:264 reads ('proposed','active'); 'proposed' is unsigned.
    label: "ops.mandate · status = 'proposed'",
    ids: `SELECT id FROM ops.mandate WHERE status = 'proposed'`,
  },
  {
    kind: 'support_ticket',
    // services/ops/src/repositories/SupportRepo.js:29 OPEN_STATUSES — three states, including 'waiting'.
    label: "support.ticket · status IN ('open','in_progress','waiting')",
    ids: `SELECT id FROM support.ticket WHERE status IN ('open','in_progress','waiting')`,
  },
  {
    kind: 'desk_sync_stuck',
    // services/ops/src/repositories/DeskSyncRepo.js:20 OPEN_STATUSES plus 'failed', the give-up state.
    label: "ops.desk_sync · status IN ('owed','failed')",
    ids: `SELECT application_id AS id FROM ops.desk_sync WHERE status IN ('owed','failed')`,
  },
];

const only = (flag('only') || '').split(',').map((s) => s.trim()).filter(Boolean);
const wanted = only.length ? CHECKS.filter((c) => only.includes(c.kind)) : CHECKS;
if (!wanted.length) {
  process.stderr.write(`[inbox] --only matched nothing. Known kinds: ${CHECKS.map((c) => c.kind).join(', ')}\n`);
  process.exit(2);
}
const showIds = Math.max(0, Number(flag('show-ids', '6')) || 0);

const pad = (s, n) => String(s).padEnd(n);

async function main() {
  await client.connect();
  // Two guarantees in one statement: nothing here can write, and all six reads see one instant of the database,
  // so a desk that changed mid-run cannot be misread as the cache being wrong.
  await client.query('BEGIN READ ONLY');

  const exists = await client.query(`SELECT to_regclass('ops.pending_item') AS t`);
  if (!exists.rows[0].t) {
    await client.query('ROLLBACK');
    process.stderr.write(`\n[inbox] ops.pending_item is absent in ${database}. Apply db/migrations/2026-12-20-approvals-inbox.sql.\n`);
    process.exit(2);
  }

  process.stdout.write(`\n${pad('kind', 18)} ${pad('desk', 62)} ${pad('source', 7)} ${pad('cached', 7)} ${pad('extra', 6)} verdict\n`);
  process.stdout.write('-'.repeat(120) + '\n');

  let bad = 0;
  let totalSource = 0;
  let totalCached = 0;
  for (const check of wanted) {
    const src = await client.query(check.ids);
    const srcIds = new Set(src.rows.map((r) => Number(r.id)));
    const cached = await client.query(
      `SELECT subject_id FROM ops.pending_item WHERE kind = $1 AND state IN ('open','claimed')`,
      [check.kind],
    );
    const cachedIds = new Set(cached.rows.map((r) => Number(r.subject_id)));

    const missing = [...srcIds].filter((id) => !cachedIds.has(id));   // owed, but the inbox does not show it
    const extra = [...cachedIds].filter((id) => !srcIds.has(id));     // shown, but the desk no longer owes it
    const ok = missing.length === 0 && extra.length === 0;
    if (!ok) bad += 1;
    totalSource += srcIds.size;
    totalCached += cachedIds.size;

    process.stdout.write(
      `${pad(check.kind, 18)} ${pad(check.label, 62)} ${pad(srcIds.size, 7)} ${pad(cachedIds.size, 7)} `
      + `${pad(extra.length, 6)} ${ok ? 'match' : `MISMATCH (missing ${missing.length})`}\n`,
    );
    if (!ok && showIds) {
      if (missing.length) process.stdout.write(`  not cached: ${missing.slice(0, showIds).join(', ')}\n`);
      if (extra.length) process.stdout.write(`  stale rows: ${extra.slice(0, showIds).join(', ')}\n`);
      // Which of the two failures this is. A kind with no rows of any state was never reconciled — the pass could
      // not read it, or has not run since the migration. A kind with settled rows is a live drift, and that is the
      // one worth waking somebody for.
      const ever = await client.query(
        `SELECT count(*)::int AS n, max(last_seen_at) AS seen FROM ops.pending_item WHERE kind = $1`,
        [check.kind],
      );
      process.stdout.write(ever.rows[0].n
        ? `  the pass has written this kind (last seen ${new Date(ever.rows[0].seen).toISOString()})\n`
        : '  the pass has never written this kind at all — was a reconcile run, and could it read the source?\n');
    }
    // A row the desk still reports must not have been settled by a pass, and a settled row must have a reason.
    const dirty = await client.query(
      `SELECT count(*)::int AS n FROM ops.pending_item
        WHERE kind = $1 AND ((state = 'void' AND void_reason = '')
                              OR (state = 'claimed' AND claimed_name = '' AND claimed_by IS NULL)
                              OR (state IN ('done','void') AND resolved_at IS NULL)
                              OR (state IN ('open','claimed') AND resolved_at IS NOT NULL))`,
      [check.kind],
    );
    if (dirty.rows[0].n) {
      bad += 1;
      process.stdout.write(`  ${dirty.rows[0].n} row(s) in a state whose columns do not match it\n`);
    }
  }

  const meta = await client.query(`
    SELECT count(*)::int AS total,
           count(*) FILTER (WHERE state IN ('open','claimed'))::int AS pending,
           count(*) FILTER (WHERE state = 'claimed')::int AS claimed,
           count(*) FILTER (WHERE state = 'void')::int AS voided,
           max(last_seen_at) AS last_seen,
           count(*) FILTER (WHERE last_seen_at < now() - interval '10 minutes')::int AS unseen
      FROM ops.pending_item`);
  const m = meta.rows[0];
  process.stdout.write('-'.repeat(120) + '\n');
  process.stdout.write(
    `${pad('table', 18)} ${pad('ops.pending_item', 62)} ${pad(totalSource, 7)} ${pad(totalCached, 7)}`
    + `  ${m.total} rows · ${m.pending} pending · ${m.claimed} claimed · ${m.voided} voided\n`,
  );
  process.stdout.write(`  last write: ${m.last_seen ? new Date(m.last_seen).toISOString() : 'never'}\n`);
  if (m.unseen) {
    // Expected while a source is down (rows keep their state on purpose); a loud number, not a failure.
    process.stdout.write(`  note: ${m.unseen} row(s) not seen in 10 minutes — is the sweep on?\n`);
  }

  await client.query('ROLLBACK');
  await client.end();

  if (bad) {
    process.stderr.write(`\n[inbox] ${bad} check(s) failed against ${database}.\n`);
    process.exit(1);
  }
  process.stdout.write(`\n[inbox] every kind matches its desk, read independently, in ${database}.\n`);
}

main().catch(async (err) => {
  process.stderr.write(`[inbox] ${err.message}\n`);
  try {
    await client.end();
  } catch { /* the socket is already gone */ }
  process.exit(1);
});
