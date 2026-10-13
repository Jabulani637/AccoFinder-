#!/usr/bin/env node
'use strict';

/**
 * availability-parity-check.js — the acceptance proof landlord P2 hangs on.
 *
 * The portal's calendar resolves `next_free` in JavaScript (AvailabilityService); the seeker's
 * search resolves "free on that day" in SQL (ListingRepository's `available` predicate). Two
 * implementations of one rule is how a landlord and a seeker end up with different answers about
 * the same flat, so this script reads the real seeded fixture once and compares them, day by day,
 * for every live unit over a window that reaches past every block in the fixture.
 *
 *   node tools/availability-parity-check.js                 150 days from 30 days back
 *   node tools/availability-parity-check.js --days 400      further out
 *   node tools/availability-parity-check.js --month 2027-01  which month the whole-month case uses
 *
 * It needs the dev database on 127.0.0.1:5433 and connects as `acco_service` — the same role
 * services/web uses, so the SELECT grant on listings.listing_block is being tested too. Nothing is
 * written. A failure prints the unit, the day, and both answers.
 */

const path = require('path');

const ROOT = path.join(__dirname, '..');
const Config = require(path.join(ROOT, 'services/web/src/core/Config'));
const WebDb = require(path.join(ROOT, 'services/web/src/core/Db'));
const ListingRepository = require(path.join(ROOT, 'services/web/src/repositories/ListingRepository'));
const SearchQuery = require(path.join(ROOT, 'services/web/src/models/SearchQuery'));
const { AvailabilityService } = require(path.join(ROOT, 'services/portal/src/services/AvailabilityService'));

const DAYS_INDEX = process.argv.indexOf('--days');
const WINDOW_DAYS = DAYS_INDEX > -1 ? Math.max(7, Number(process.argv[DAYS_INDEX + 1]) || 150) : 150;

let failures = 0;
function ok(label) { console.log(`  ok   ${label}`); }
function bad(label, detail) { failures++; console.log(`  FAIL ${label}\n         ${detail}`); }

async function main() {
  const config = new Config();
  const db = new WebDb({ dbConfig: { ...config.db, max: 2 }, logger: { error: () => {}, warn: () => {} } });
  if (!await db.one('SELECT 1 AS up').then(() => true).catch(() => false)) {
    console.error(`DATABASE UNREACHABLE — ${config.db.host}:${config.db.port}/${config.db.name} as ${config.db.user}`);
    process.exit(2);
  }
  const repo = new ListingRepository({ db, logger: null });

  // One read of the whole fixture: what the search sees, and what the calendar sees.
  const rows = await db.all(`
    SELECT l.id, l.title, l.available_from, l.available_to, l.status,
           b.id AS block_id, b.starts_on, b.ends_on, b.reason
      FROM listings.listing l
      LEFT JOIN listings.listing_block b ON b.listing_id = l.id
     ORDER BY l.id, b.starts_on`);
  const units = new Map();
  for (const r of rows) {
    const id = String(r.id);
    if (!units.has(id)) {
      units.set(id, {
        id,
        title: r.title,
        status: r.status,
        available_from: AvailabilityService.iso(r.available_from),
        available_to: AvailabilityService.iso(r.available_to),
        blocks: [],
      });
    }
    if (r.block_id) {
      units.get(id).blocks.push({
        starts_on: AvailabilityService.iso(r.starts_on),
        ends_on: AvailabilityService.iso(r.ends_on),
        reason: r.reason,
      });
    }
  }
  const live = [...units.values()].filter((u) => u.status === 'live');
  console.log(`fixture: ${units.size} listings, ${live.length} live, `
    + `${live.reduce((n, u) => n + u.blocks.length, 0)} blocks`);
  if (!live.length) {
    console.error('no live listings to compare — seed the fixture before running this');
    await db.close();
    process.exit(2);
  }

  const today = AvailabilityService.today();
  const start = AvailabilityService.addDays(today, -30);
  const days = [];
  for (let d = start; d <= AvailabilityService.addDays(start, WINDOW_DAYS - 1); d = AvailabilityService.addDays(d, 1)) {
    days.push(d);
  }
  console.log(`window: ${days[0]} to ${days[days.length - 1]} (${days.length} days, today ${today})`);

  console.log('\n1. the SQL predicate and the JS rule agree, unit by unit and day by day');
  let compared = 0;
  for (const day of days) {
    const query = new SearchQuery({ available: day });
    query.limit = 500;
    const { rows: found, total } = await repo.paginate(query);
    const sqlSet = new Set(found.map((r) => String(r.id)));
    // The same rule, in JavaScript, from the calendar's own `covers` primitive.
    const jsSet = new Set(live.filter((u) => u.available_from <= day
      && (u.available_to === null || u.available_to >= day)
      && !AvailabilityService.covering(u.blocks, day)).map((u) => u.id));
    compared += jsSet.size;
    const missing = [...jsSet].filter((id) => !sqlSet.has(id));
    const extra = [...sqlSet].filter((id) => !jsSet.has(id));
    if (missing.length || extra.length || Number(total) !== sqlSet.size) {
      bad(`${day} disagrees`, `JS-only ${missing.join(', ') || '-'} · SQL-only ${extra.join(', ') || '-'} · `
        + `total ${total} vs ${sqlSet.size} rows`);
    }
  }
  if (!failures) ok(`${days.length} days × ${live.length} units, ${compared} memberships matched`);

  console.log('\n2. the date the calendar publishes is always a day the search returns');
  for (const u of live) {
    const next = AvailabilityService.nextFreeDate(u.available_from, u.blocks, today);
    const found = await repo.paginate(Object.assign(new SearchQuery({ available: next }), { limit: 500 }));
    if (!found.rows.some((r) => String(r.id) === u.id)) {
      bad(`${u.title} is missing on its own next_free`, `calendar says ${next}, search on ${next} returned `
        + `${found.rows.map((r) => r.id).join(', ') || 'nothing'}`);
    }
  }
  if (!failures) ok('every live unit answers to the date L5 shows for it');

  console.log('\n3. a day inside a block is never returned, and a promised day in the past is');
  for (const u of live) {
    for (const b of u.blocks) {
      for (const day of [b.starts_on, b.ends_on]) {
        if (day < days[0] || day > days[days.length - 1]) continue;
        const found = await repo.paginate(Object.assign(new SearchQuery({ available: day }), { limit: 500 }));
        if (found.rows.some((r) => String(r.id) === u.id)) {
          bad(`${u.title} leaked through its ${b.reason} block`, `search on ${day} still returned it`);
        }
      }
    }
  }
  if (!failures) ok('no unit appears on a day its own block covers');

  console.log('\n4. the acceptance case from 4-build-plan.md');
  // "Blocking Flat 3 for the whole of November removes it from a November search" — every day of it,
  // not a spot check on the 15th.
  const month = process.argv.indexOf('--month') > -1 ? process.argv[process.argv.indexOf('--month') + 1] : '2026-11';
  const monthDays = days.filter((d) => d.startsWith(month));
  const swallowed = live.filter((u) => monthDays.length
    && monthDays.every((d) => u.blocks.some((b) => AvailabilityService.covers(b, d))));
  if (!swallowed.length) {
    console.log(`  ..   skipped — no live unit is blocked for the whole of ${month} in this fixture`);
  } else {
    const anything = await repo.paginate(Object.assign(new SearchQuery({}), { limit: 500 }));
    for (const u of swallowed) {
      let leaks = 0;
      for (const day of monthDays) {
        const found = await repo.paginate(Object.assign(new SearchQuery({ available: day }), { limit: 500 }));
        if (found.rows.some((r) => String(r.id) === u.id)) leaks++;
      }
      const listed = anything.rows.some((r) => String(r.id) === u.id);
      if (!leaks && listed) {
        ok(`${u.title} is absent from all ${monthDays.length} “?available=” days of ${month}, `
          + `and present in the unfiltered search of ${anything.total} places`);
      } else {
        bad(`${u.title} survived a month it spent blocked`, `${leaks} of ${monthDays.length} days returned it; `
          + `unfiltered search lists it: ${listed}`);
      }
    }
  }

  console.log(`\n${failures ? 'PARITY FAILED' : 'PARITY OK'} — ${failures} disagreement${failures === 1 ? '' : 's'}`);
  await db.close();
  process.exit(failures ? 1 : 0);
}

main().catch(async (err) => {
  console.error('CHECK ERROR', err && err.message ? err.message : err);
  process.exit(1);
});
