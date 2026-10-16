'use strict';
/**
 * check-demand-capture.js — §6's two marks, written and read back against the real table.
 *
 * `test/demand-capture.test.js` pins the statements and the rules against an in-memory stand-in that
 * honours both partial unique indexes. Four questions can only be answered by Postgres, and they are
 * the reason this script exists:
 *
 *  1. Does `listings.listing_demand_event` exist *in this database*, with both partial unique indexes
 *     and `day DATE DEFAULT CURRENT_DATE`? A schema apply that ran before §6's table was added leaves
 *     every press of a heart failing, and the pages would still render.
 *  2. Does `acco_service` — the role web actually connects as — hold INSERT and DELETE on it? The
 *     blanket re-grant in `tools/db-apply.js` says it should; the check prints what is really there.
 *  3. Does a second view on the same day produce no row, and a second save produce no row? The
 *     repository's `ON CONFLICT` targets name the indexes by their columns *and* their predicate; if a
 *     future index change and those clauses ever drift, Postgres raises 42P10 instead of deduplicating,
 *     and only the server can tell us that.
 *  4. Do the foreign keys do what the demo-row rule claims? `listing_id` points at `listings.listing`
 *     and `user_id` at `account.users`, so a fixture could never be saved even if the code let the
 *     request through — that refusal is proved here as the database's, not only ours.
 *
 * It writes, so it is careful about where: everything hangs off one (listing, seeker) pair chosen for
 * having no rows of its own, and the run deletes that pair at the end — leftovers fail the run. `--keep`
 * leaves the rows behind to look at.
 *
 *     node scripts/check-demand-capture.js [--listing=7] [--user=4] [--keep]
 *
 * With no `--user`, a seeker id is read out of `account.users`. Nothing in services/web does that — and
 * `tools/db-apply.js:178` grants `SELECT ON ALL TABLES IN SCHEMA account TO acco_service` anyway, so the
 * run prints the read as a finding: a boundary kept by discipline rather than by privileges is worth
 * seeing once from the database's side.
 */
const path = require('node:path');

const Config = require('../src/core/Config');
const Db = require('../src/core/Db');
const DemandRepository = require('../src/repositories/DemandRepository');
const DemandService = require('../src/services/DemandService');

const argv = process.argv.slice(2);
const opt = (name) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};
const KEEP = argv.includes('--keep');

/** Errors the database logs while running are printed only when something failed. */
const noise = [];
const logger = {
  error: (msg, meta) => noise.push(['error', msg, meta]),
  warn: (msg, meta) => noise.push(['warn', msg, meta]),
  info: () => {},
  debug: () => {},
  child: () => logger,
};

let failures = 0;
const check = (label, ok, detail = '') => {
  if (!ok) failures += 1;
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}${detail ? ` — ${detail}` : ''}`);
};
const note = (label, detail = '') => console.log(`  ·    ${label}${detail ? ` — ${detail}` : ''}`);

async function main() {
  // `process.env` over `services/web/.env`, exactly as the service's own boot reads it: a check that
  // runs against a different database than the app does is not a check.
  const config = new Config(process.env, path.join(__dirname, '..'));
  const db = new Db({ dbConfig: config.db, logger });
  const repo = new DemandRepository({ db, logger });
  const service = new DemandService({ demandRepo: repo, logger });
  console.log(`\ndemand capture — ${config.db.host}:${config.db.port}/${config.db.database} as ${config.db.user}\n`);

  try {
    // ============================================================ 1. the table and its two rules
    const table = await db.one(
      `SELECT table_schema FROM information_schema.tables WHERE table_name = 'listing_demand_event'`,
    );
    check('the table exists', Boolean(table), table ? `in schema ${table.table_schema}` : 'schema.sql §6 never applied here');
    if (!table) return finish(db);

    const indexes = await db.all(
      `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'listing_demand_event'`,
    );
    const byName = Object.fromEntries(indexes.map((i) => [i.indexname, i.indexdef]));
    check('a view counts once per seeker per day',
      /UNIQUE INDEX/.test(byName.listing_demand_view_once_per_day || '')
      && /listing_id, user_id, day/.test(byName.listing_demand_view_once_per_day || '')
      && /kind = 'view'/.test(byName.listing_demand_view_once_per_day || ''),
      byName.listing_demand_view_once_per_day || 'the partial unique index is missing');
    check('a save is a state, not an event',
      /UNIQUE INDEX/.test(byName.listing_demand_save_once || '')
      && /listing_id, user_id\)/.test(byName.listing_demand_save_once || '')
      && /kind = 'save'/.test(byName.listing_demand_save_once || ''),
      byName.listing_demand_save_once || 'the partial unique index is missing');

    const dayCol = await db.one(
      `SELECT column_default AS d, is_nullable AS n FROM information_schema.columns
        WHERE table_name = 'listing_demand_event' AND column_name = 'day'`,
    );
    check('day is Postgres\'s clock, not the app server\'s',
      /current_date/i.test(String(dayCol && dayCol.d)), `default ${dayCol ? dayCol.d : 'none'}`);

    // ============================================================ 2. what this role may do
    const privs = (await db.all(
      `SELECT privilege_type AS p FROM information_schema.table_privileges
        WHERE grantee = current_user AND table_name = 'listing_demand_event'`,
    )).map((r) => r.p);
    check('the role can write and remove a mark',
      privs.includes('INSERT') && privs.includes('SELECT') && privs.includes('DELETE'),
      `granted: ${privs.sort().join(', ') || 'nothing'}`);
    const canReadAccount = await db.query(`SELECT 1 AS one FROM account.users LIMIT 1`)
      .then(() => true).catch(() => false);
    if (canReadAccount) {
      note('finding: this role can SELECT from `account.*`',
        'web\'s code never does (identity comes over HTTP, CONTRACTS §1), but `tools/db-apply.js:178` '
        + 'grants it, so the boundary is discipline rather than privileges');
    }

    // ============================================================ 3. a pair with nothing on it yet
    const listings = await db.all(
      `SELECT id FROM listings.listing ORDER BY id LIMIT ${KEEP ? 1 : 5}`,
    );
    const wantedUser = opt('user');
    const wantedListing = opt('listing');
    const seekers = wantedUser
      ? [{ id: Number(wantedUser) }]
      : await db.all(`SELECT id FROM account.users WHERE role = 'seeker' ORDER BY id LIMIT 5`);
    let pair = null;
    for (const l of listings) {
      for (const u of seekers) {
        const held = await db.one(
          `SELECT count(*)::int AS n FROM listings.listing_demand_event
            WHERE listing_id = $1 AND user_id = $2`,
          [l.id, u.id],
        );
        if (held && held.n === 0) { pair = { listingId: Number(l.id), userId: Number(u.id) }; break; }
      }
      if (pair) break;
    }
    if (!pair) {
      check('a (listing, seeker) pair with no rows of its own', false,
        'every candidate already has demand rows; pass --listing= and --user= for a quiet pair');
      return finish(db);
    }
    check('a clean pair to write on', true, `listing ${pair.listingId} / seeker ${pair.userId}`);
    const seeker = { id: pair.userId, role: 'seeker', isSeeker: true, canApply: true };

    // ============================================================ 4. the round trip
    const counted = await repo.recordView(pair.listingId, pair.userId);
    check('the first view writes a row', counted === true);
    const asDay = await db.one(
      `SELECT kind = 'view' AS is_view, day = CURRENT_DATE AS today
         FROM listings.listing_demand_event
        WHERE listing_id = $1 AND user_id = $2 AND kind = 'view'`,
      [pair.listingId, pair.userId],
    );
    check('the row is a view stamped with today', Boolean(asDay && asDay.is_view && asDay.today),
      'no `day` was sent from JavaScript');
    const again = await repo.recordView(pair.listingId, pair.userId);
    const viewRows = await db.one(
      `SELECT count(*)::int AS n FROM listings.listing_demand_event
        WHERE listing_id = $1 AND user_id = $2 AND kind = 'view'`,
      [pair.listingId, pair.userId],
    );
    check('a refresh the same evening is not a second seeker',
      again === false && viewRows.n === 1, `${viewRows.n} view row(s) for one person`);
    check('the page-open path agrees with the repository',
      await service.recordView({ id: pair.listingId, isFixture: false }, seeker) === false,
      'the same day, so the seeker counts once');

    const press = await service.toggleSave({ id: pair.listingId, isFixture: false }, seeker);
    check('the heart saves', press.saved === true && press.changed === true, press.message);
    const double = await service.toggleSave({ id: pair.listingId, isFixture: false }, seeker, { on: true });
    const saveRows = await db.one(
      `SELECT count(*)::int AS n FROM listings.listing_demand_event
        WHERE listing_id = $1 AND user_id = $2 AND kind = 'save'`,
      [pair.listingId, pair.userId],
    );
    check('a double-clicked heart is one save',
      double.saved === true && double.changed === false && saveRows.n === 1, double.message);
    check('the detail page reads its own state',
      await service.isSaved({ id: pair.listingId, isFixture: false }, seeker) === true);
    const deckIds = [pair.listingId, ...(await db.all(
      `SELECT id FROM listings.listing WHERE id <> $1 ORDER BY id LIMIT 2`, [pair.listingId],
    )).map((r) => Number(r.id))];
    const held = await repo.savesFor(deckIds, pair.userId);
    check('one query fills a whole deck', held.has(pair.listingId) && held.size === 1,
      `${deckIds.length} ids asked, ${held.size} held`);

    const off = await service.toggleSave({ id: pair.listingId, isFixture: false }, seeker);
    check('the same press takes it back off', off.saved === false && off.changed === true, off.message);
    check('unsaving a place that was never saved says so',
      (await service.toggleSave({ id: pair.listingId, isFixture: false }, seeker, { on: false })).changed === false);

    // ============================================================ 5. the refusals
    const demo = await service.toggleSave({ id: pair.listingId, isFixture: true }, seeker)
      .then(() => null).catch((err) => err);
    check('a demo listing is refused before a row is written',
      Boolean(demo && demo.status === 409 && demo.code === 'fixture_listing'),
      demo && demo.message);
    const strangerListing = await repo.addSave(999999999, pair.userId)
      .then(() => null).catch((err) => err);
    check('a listing that does not exist cannot be saved',
      Boolean(strangerListing && strangerListing.code === '23503'),
      strangerListing ? `${strangerListing.code}: ${String(strangerListing.message).split('\n')[0]}` : 'the insert was accepted');
    const noMember = await repo.addSave(pair.listingId, 999999999).then(() => null, (err) => err);
    check('a member who does not exist cannot hold a save',
      Boolean(noMember && noMember.code === '23503'),
      noMember ? `${noMember.code}: ${String(noMember.message).split('\n')[0]}` : 'the insert was accepted');
    const unsaved = await repo.removeSave(pair.listingId, 999999999)
      .then((v) => ({ value: v }), (err) => ({ error: err }));
    check('taking a save off nothing is a false, not an error',
      !unsaved.error && unsaved.value === false,
      unsaved.error ? String(unsaved.error.code) : 'a DELETE with no matching row raises nothing, and the page says "there was nothing to remove"');

    // ============================================================ 6. leave nothing behind
    const gone = await db.query(
      `DELETE FROM listings.listing_demand_event WHERE listing_id = $1 AND user_id = $2`,
      [pair.listingId, pair.userId],
    );
    const left = await db.one(
      `SELECT count(*)::int AS n FROM listings.listing_demand_event
        WHERE listing_id = $1 AND user_id = $2`,
      [pair.listingId, pair.userId],
    );
    check('the run cleaned up after itself', KEEP || left.n === 0,
      KEEP ? `--keep: ${left.n} row(s) left on listing ${pair.listingId}` : `${gone.rowCount} row(s) deleted`);
  } finally {
    if (failures) for (const line of noise) console.log('  db log:', JSON.stringify(line));
  }
  return finish(db);
}

async function finish(db) {
  await db.close().catch(() => {});
  console.log(`\n${failures ? `FAILED: ${failures} check(s)` : 'all checks passed'}\n`);
  return process.exit(failures ? 1 : 0);
}

main().catch(async (err) => {
  console.log(`\nFAILED to run: ${err.message}`);
  for (const line of noise) console.log('  db log:', JSON.stringify(line));
  process.exit(1);
});
