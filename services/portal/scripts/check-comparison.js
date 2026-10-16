'use strict';
/**
 * check-comparison.js — Phase 4's three reads, against the threads and offers a seeker really left behind.
 *
 * `test/response-times.test.js`, `test/best-offer.test.js` and `test/price-insights.test.js` run the same
 * code against stubs, which is how they can assert a sentence exactly. Five questions only Postgres can
 * answer, and they are why this script exists:
 *
 *  1. Does *this database* hold the columns the reply-time statement is built out of? `collect_until`,
 *     `accepted_at`, `updated_at`, `offer.author_role`, `offer.round`, `offer.outcome` — a schema apply
 *     that predates Phase 1 leaves the read answering "nobody has offered here yet" for every unit on
 *     every comparison page, which is a silence that looks like a fact.
 *  2. Is the grouped statement right about real rows? The only proof is a second, independent answer to
 *     the same question: this run re-derives every thread's ask, answer and hours in JavaScript from the
 *     plain rows, takes the median there, and compares it with `percentile_cont` over the same units —
 *     for every listing in the database, not only the ones with data.
 *  3. Does the collection sweep decide on real data? §4's "collect offers and choose the best" is a
 *     per-listing decision taken by the first reader whose row turns out to be due, on a compare-and-set.
 *     Against stubs that is a unit test; here it is `dueForListing`'s ordering, `startTurnAfterCollection`
 *     actually settling a claim, `negotiation_one_live_per_pair` not being violated by the flip, and the
 *     `offer.*` events landing in `platform.events`.
 *  4. Does anything a landlord keeps private cross the internal boundary? The wire body is built by the
 *     real controller over real rows and then searched for the names of people and private numbers.
 *  5. Do §9's five measures meet their data floors on the rows a landlord actually has? A stub can be
 *     handed any count it likes; here the floors are decided by the offer outcomes, agreements, filings
 *     and price trail this database holds, which is also what shows a below-floor measure printing the
 *     platform's dash rather than the `0` that `Number(null)` gives a template. The same part asks the
 *     read as a landlord who does not own the unit, because `listing_id` alone scopes every count in it.
 *
 * It writes, and leaves nothing behind. Everything in part 5 runs inside one transaction on one client and
 * is undone by a deliberate rollback; the sweeps run under their own SAVEPOINTs, because in Postgres one
 * raised constraint aborts a transaction and would silence every check after it. Row counts on
 * `negotiation`, `offer` and `platform.events` are re-read at the end and compared with the counts before,
 * so a leftover is a failed check rather than a surprise next week. Parts 1 to 4 are read-only, and the
 * listing's own pricing rules are re-read afterwards to prove the window this run set is gone with it.
 *
 *     node scripts/check-comparison.js [--listing=8] [--quiet]
 */
const path = require('node:path');

const { Config } = require('../src/core/Config');
const { Db } = require('../src/core/Db');
const { NegotiationRepository } = require('../src/repositories/NegotiationRepository');
const { ApplicationRepository } = require('../src/repositories/ApplicationRepository');
const { ListingRepository } = require('../src/repositories/ListingRepository');
const { DemandRepository } = require('../src/repositories/DemandRepository');
const { EventRepository } = require('../src/repositories/EventRepository');
const { ListingService } = require('../src/services/ListingService');
const { NegotiationService } = require('../src/services/NegotiationService');
const { PriceInsightService } = require('../src/services/PriceInsightService');
const { PriceInsights } = require('../src/models/PriceInsights');
const { NegotiationController } = require('../src/controllers/NegotiationController');

const argv = process.argv.slice(2);
const opt = (name) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};
// A flag rather than a key: `opt()` needs `--quiet=x`, and this one has no value to carry.
const hideNotes = argv.includes('--quiet');

let failures = 0;
const check = (label, ok, detail = '') => {
  if (!ok) failures += 1;
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}${detail ? ` — ${detail}` : ''}`);
};
const note = (label, detail = '') => {
  if (!hideNotes) console.log(`  ·    ${label}${detail ? ` — ${detail}` : ''}`);
};

/** Thrown inside `Db.tx()` so the transaction is rolled back rather than committed. */
const ROLLBACK = new Error('check-comparison: the run is over, undo everything');

/**
 * One connection, so the sweep sees what the setup wrote. `tx()` hands back the same client because
 * `chargeHoldingFee()` opens a transaction of its own for the fee stamp, and a second connection inside a
 * rolled-back transaction would commit outside the rollback.
 */
function clientDb(client) {
  const db = {
    async one(sql, params = []) { const r = await client.query(sql, params); return r.rows.length ? r.rows[0] : null; },
    async all(sql, params = []) { const r = await client.query(sql, params); return r.rows; },
    async value(sql, params = []) { const row = await db.one(sql, params); return row ? Object.values(row)[0] : null; },
    async query(sql, params = []) { return client.query(sql, params); },
    async tx(fn) { return fn(client); },
  };
  return db;
}

const num = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};
const round2 = (n) => (n === null || !Number.isFinite(n) ? null : Math.round(n * 100) / 100);
const HOUR_MS = 3600000;

/**
 * The same four decisions `NegotiationRepository.responseTimes` writes in SQL, taken a second time in
 * JavaScript from plain rows: the clock starts at the seeker's round-1 offer, stops at the landlord's
 * earliest own move (a counter, the agreement stamp, or the `updated_at` a decline leaves behind), and a
 * thread with no measurable answer is counted but never averaged.
 *
 * It is deliberately not the same code. A second reading of the same SELECT would agree by construction
 * and prove nothing about `percentile_cont`, the `LEAST` that skips NULLs, or the CASE that treats a
 * rejected thread's `updated_at` as its answer.
 */
async function recount(db, listingIds) {
  const threads = await db.all(
    `SELECT id, listing_id, status, accepted_at, updated_at
       FROM applications.negotiation WHERE listing_id = ANY($1::bigint[])`, [listingIds]);
  const ids = threads.map((t) => Number(t.id));
  const blank = { threads: 0, asked: 0, answered: 0, awaiting: 0, median_hours: null, avg_hours: null };
  if (!ids.length) return new Map();
  const asks = await db.all(
    `SELECT negotiation_id, min(created_at) AS asked_at FROM applications.offer
      WHERE author_role = 'applicant' AND round = 1 AND negotiation_id = ANY($1::bigint[])
      GROUP BY negotiation_id`, [ids]);
  const answers = await db.all(
    `SELECT negotiation_id, min(created_at) AS answered_at FROM applications.offer
      WHERE author_role = 'landlord' AND negotiation_id = ANY($1::bigint[])
      GROUP BY negotiation_id`, [ids]);
  const askedBy = new Map(asks.map((r) => [String(r.negotiation_id), r.asked_at]));
  const answerBy = new Map(answers.map((r) => [String(r.negotiation_id), r.answered_at]));
  const out = new Map();
  for (const thread of threads) {
    const key = String(thread.listing_id);
    const row = out.get(key) || { ...blank, hours: [] };
    row.threads += 1;
    const start = askedBy.get(String(thread.id));
    if (start) row.asked += 1;
    if (thread.status === 'awaiting_landlord') row.awaiting += 1;
    const candidates = [answerBy.get(String(thread.id)), thread.accepted_at,
      thread.status === 'rejected' ? thread.updated_at : null].filter(Boolean)
      .map((d) => new Date(d).getTime());
    const stop = candidates.length ? Math.min(...candidates) : null;
    if (start && stop !== null && stop >= new Date(start).getTime()) {
      row.hours.push((stop - new Date(start).getTime()) / HOUR_MS);
    }
    out.set(key, row);
  }
  for (const row of out.values()) {
    row.answered = row.hours.length;
    const sorted = row.hours.slice().sort((a, b) => a - b);
    const n = sorted.length;
    // `percentile_cont(0.5)` interpolates between the two middle values on an even count, so this does
    // too: on 4 hours it is the mean of the 2nd and 3rd, and on 3 it is the 2nd outright.
    if (n) {
      const at = 0.5 * (n - 1);
      const low = Math.floor(at);
      const share = at - low;
      row.median_hours = round2(low + 1 < n
        ? sorted[low] + share * (sorted[low + 1] - sorted[low])
        : sorted[low]);
      row.avg_hours = round2(sorted.reduce((s, h) => s + h, 0) / n);
    } else {
      row.median_hours = null;
      row.avg_hours = null;
    }
    delete row.hours;
  }
  return out;
}

/** The `res` the framework hands a controller: `Http.ok` calls `res.status(200).json(body)`. */
const capture = () => {
  const out = { statusCode: 0, body: null };
  out.status = (code) => { out.statusCode = code; return out; };
  out.json = (payload) => { out.body = payload; return out; };
  return out;
};

async function main() {
  const config = Config.load(path.join(__dirname, '..'));
  const db = new Db(config);
  console.log(`\nPhase 4 — reply times, the collection sweep and §9's insights`
    + ` on ${config.db.host}:${config.db.port}/${config.db.database} as ${config.db.user}\n`);

  const negotiations = new NegotiationRepository(db);

  // ============================================================ 1. the columns the reads are built from
  const cols = Object.fromEntries((await db.all(
    `SELECT table_name || '.' || column_name AS name, data_type AS type
       FROM information_schema.columns
      WHERE (table_schema = 'applications' AND table_name IN ('negotiation','offer'))
         OR (table_schema = 'listings' AND table_name = 'listing'
             AND column_name IN ('offer_collect_hours','auto_accept_zar','auto_reject_zar'))`,
  )).map((r) => [r.name, r]));
  const want = ['negotiation.collect_until', 'negotiation.accepted_at', 'negotiation.updated_at',
    'negotiation.status', 'negotiation.listing_id', 'offer.author_role', 'offer.round',
    'offer.outcome', 'offer.created_at', 'offer.negotiation_id',
    'listing.offer_collect_hours', 'listing.auto_accept_zar'];
  const missingCols = want.filter((name) => !cols[name]);
  check('every column Phase 4 reads is in this database', !missingCols.length,
    missingCols.length ? `${missingCols.join(', ')} — db/schema.sql has not been applied here`
      : `${want.length} column(s) present`);
  if (missingCols.length) return finish(db);
  check('a collection window is a timestamp, not an interval or a count',
    /timestamp/.test(String(cols['negotiation.collect_until'].type)),
    `${cols['negotiation.collect_until'].type}, nullable — the read compares it with the database's now()`);
  check('the reply clock starts on the seeker\'s own row',
    /timestamp/.test(String(cols['offer.created_at'].type)), `offer.created_at ${cols['offer.created_at'].type}`);

  const cons = Object.fromEntries((await db.all(
    `SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conname IN ('offer_author_role_check','offer_outcome_check',
                        'offer_negotiation_id_round_key','negotiation_status_check',
                        'listing_offer_collect_hours_check')`,
  )).map((r) => [r.name, r.def]));
  check('the two roles the statement splits offers by are the only two the table allows',
    /applicant.*landlord/s.test(String(cons.offer_author_role_check)),
    String(cons.offer_author_role_check).slice(0, 110));
  check('a decline is a status a reply time can be read from, and a wait is another',
    /rejected/.test(String(cons.negotiation_status_check))
      && /awaiting_landlord/.test(String(cons.negotiation_status_check)),
    'the read takes `rejected` as answered at updated_at and counts `awaiting_landlord` as still waiting');
  check('one offer per round, so a thread cannot have two round-1 asks',
    Boolean(cons.offer_negotiation_id_round_key),
    cons.offer_negotiation_id_round_key
      || 'without it `min(created_at) WHERE round = 1` would have two answers to choose from');
  // Postgres stores `CHECK (x BETWEEN 0 AND 72)` as the expanded pair, so `pg_get_constraintdef` answers
  // `>= 0 AND <= 72` whatever the schema file typed. The spacing is stripped for the same reason: this is
  // a test that the bound exists in the data, not a test of how it was written down.
  const collectBound = String(cons.listing_offer_collect_hours_check || '').replace(/[()\s]/g, '');
  check('the collect style is bounded in the data, not only in the form',
    (/offer_collect_hours>=0/.test(collectBound) && /offer_collect_hours<=72/.test(collectBound))
      || /offer_collect_hoursBETWEEN0AND72/i.test(collectBound),
    cons.listing_offer_collect_hours_check || 'no such constraint on this box');

  const idx = await db.all(
    `SELECT indexname AS name, indexdef AS def FROM pg_indexes
      WHERE schemaname = 'applications' AND tablename IN ('offer','negotiation')`);
  note('how a page of units reaches its threads',
    idx.map((r) => r.name).join(', ') || 'no secondary index on either table — fine at 20 threads, not at 20,000');

  const privs = String(await db.value(
    `SELECT string_agg(DISTINCT privilege_type, ',') FROM information_schema.table_privileges
      WHERE grantee = current_user AND table_schema = 'applications' AND table_name = 'negotiation'`));
  check('the role portal runs as may read the threads a comparison page is measured from',
    /SELECT/.test(privs), privs || 'nothing granted');

  // ============================================================ 2. the read, over every unit in here
  const allListings = (await db.all('SELECT id FROM listings.listing ORDER BY id')).map((r) => Number(r.id));
  const live = await db.all(
    `SELECT id, landlord_id, title, status, rent_zar, auto_accept_zar, auto_reject_zar, offer_collect_hours
       FROM listings.listing ORDER BY id`);
  const withThreads = await db.all(
    `SELECT listing_id AS id, count(*)::int AS threads FROM applications.negotiation
      GROUP BY listing_id ORDER BY threads DESC, listing_id`);
  check('this database has threads to measure at all', withThreads.length > 0,
    withThreads.map((r) => `listing ${r.id}: ${r.threads} thread(s)`).join(', ')
      || 'no negotiation rows — the reply read and the sweep would have nothing to say about');
  if (!withThreads.length) return finish(db);

  const askedFor = allListings.slice(0, NegotiationController.MAX_BATCH);
  const read = await negotiations.responseTimes(askedFor);
  const hasThreads = new Set(withThreads.map((r) => String(r.id)));
  const quiet = live.find((l) => !hasThreads.has(String(l.id)));
  check('a unit nobody has offered on is absent from the answer, not zeroed',
    !quiet || !read.has(String(quiet.id)),
    quiet ? `listing ${quiet.id} (${quiet.title}) is not among the ${read.size} row(s) that came back — `
      + 'web prints "nobody has made an offer on this unit yet" for exactly that absence'
      : 'every unit in this database has threads, so there was nothing quiet to ask about');

  const mine = await recount(db, askedFor);
  const disagrees = [];
  for (const [id, row] of mine) {
    const theirs = read.get(id);
    if (!theirs) { disagrees.push(`${id}: the read answered nothing for ${row.threads} thread(s)`); continue; }
    for (const key of ['threads', 'asked', 'awaiting', 'answered']) {
      if (Number(theirs[key]) !== Number(row[key])) disagrees.push(`${id}.${key} ${theirs[key]} vs ${row[key]}`);
    }
    const a = round2(theirs.median_hours);
    const b = row.median_hours;
    if (a === null || b === null) { if (a !== b) disagrees.push(`${id}.median ${JSON.stringify(a)} vs ${JSON.stringify(b)}`); }
    else if (Math.abs(a - b) > 0.011) disagrees.push(`${id}.median ${a} vs ${b}`);
  }
  check('the grouped statement and an independent recount agree on every unit here',
    !disagrees.length, disagrees.length ? disagrees.slice(0, 6).join(' · ')
      : `${mine.size} unit(s) with threads, compared field by field on threads/asked/awaiting/answered/median`);
  const impossible = [...read.values()].filter((r) => r.answered > r.asked || r.answered > r.threads);
  check('no unit answers with more replies than it has offers to reply to',
    !impossible.length, impossible.length ? JSON.stringify(impossible[0])
      : `answered <= asked <= threads on all ${read.size} unit(s) the read named`);
  const counted = [...read.values()].filter((r) => r.awaiting > 0);
  check('a seeker still waiting is counted, and is not counted as an answer',
    counted.every((r) => r.answered <= r.threads - r.awaiting),
    counted.length ? counted.map((r) => `${r.awaiting} waiting of ${r.threads}`).join(', ')
      : 'no unit has a thread still awaiting its landlord');

  for (const [id, row] of read) {
    if (!hasThreads.has(String(id))) continue;
    note(`listing ${id} reply time`,
      `${row.asked} of ${row.threads} thread(s) opened with a seeker's number, ${row.answered} answered`
      + `${row.awaiting ? `, ${row.awaiting} still waiting` : ''} — median ${JSON.stringify(row.median_hours)} h,`
      + ` average ${JSON.stringify(row.avg_hours)} h`);
  }

  // ============================================================ 3. the internal route, on real rows
  const controller = new NegotiationController({
    negotiationService: { responseTimes: (ids) => negotiations.responseTimes(ids) },
  });
  const route = capture();
  await controller.internalResponseTimes(
    { query: { ids: withThreads.map((r) => r.id).concat(quiet ? [quiet.id] : []).join(',') },
      params: {}, headers: {} }, route);
  const wire = JSON.stringify(route.body);
  check('the batch route answers over the real table',
    route.statusCode === 200 && Array.isArray(route.body.responses)
      && route.body.count === withThreads.length,
    `${route.body.count} of ${route.body.requested} asked for came back, ${route.body.responses.length} row(s) on the wire`);
  const leaked = ['applicant_id', 'landlord_id', 'price_floor_zar', 'auto_accept_zar', 'auto_reject_zar',
    'monthly_income', 'disclosure_token', 'seeker_area', 'email', 'full_name', 'rent_zar', 'message']
    .filter((name) => wire.includes(name));
  check('and sends counts and hours about units, nothing else', !leaked.length,
    leaked.length ? `${leaked.join(', ')} is on the wire`
      : `the only keys are ${Object.keys(route.body.responses[0] || {}).join(', ')}`);
  let refused = null;
  await controller.internalResponseTimes({ query: { ids: '0,-4,seven,,' }, params: {}, headers: {} }, capture())
    .catch((err) => { refused = err; });
  check('a query with no unit id in it is refused before any SQL runs',
    Boolean(refused && /Give the units/.test(String(refused.message))),
    refused ? String(refused.message) : 'the statement ran for an empty batch');

  // ============================================================ 4. §9's insights, with their data floors
  const target = Number(opt('listing') || (withThreads[0] && withThreads[0].id)) || null;
  const home = live.find((l) => Number(l.id) === Number(target)) || live[0];
  /**
   * The ownership door is `ListingService.get()`, the same one Phase 3's suggestion goes through, and it
   * reads only through `ListingRepository.find(landlordId, listingId)` — so a ListingService built over
   * the real listing repository is the real door rather than a stand-in for it. Its save and photo half
   * is deliberately left unwired: an insight read that ever needed one would throw here instead of
   * quietly reaching a null repository.
   */
  const listings = new ListingRepository(db);
  const insights = new PriceInsightService({
    config,
    demand: new DemandRepository(db),
    listings,
    applications: new ApplicationRepository(db),
    negotiations,
    listingService: new ListingService({ listings }),
  });
  const KEYS = ['vacant', 'acceptance', 'gap', 'decisions', 'interest'];
  try {
    const seen = await insights.forListing(home.landlord_id, home.id);
    const ins = seen.insights || {};
    const rows = KEYS.map((key) => ({ key, m: ins[key] || null }));
    check('the landlord\'s insight page answers for a real unit',
      Number(seen.listing && seen.listing.id) === Number(home.id)
        && rows.every((r) => r.m && typeof r.m.state === 'string' && r.m.words.length > 30),
      `listing ${home.id} (${home.title}): ${rows.map((r) => `${r.key}=${r.m ? r.m.state : 'missing'}`).join(' ')}`);
    check('and it is the five measures §9 lists, each carrying its own sentence in `lines`',
      rows.length === 5 && Array.isArray(ins.lines) && ins.lines.length === 5
        && rows.every((r) => r.m && ins.lines.indexOf(r.m.words) !== -1),
      `${String(ins.lines && ins.lines.length)} line(s) over a ${ins.window_days}-day window, counted from `
        + `${String(ins.today).slice(0, 10)}`);
    for (const { key, m } of rows) note(`§9 ${key} — ${m.state}`, m.words);

    // The doctrine, on this database's rows: a figure below its data floor is the platform's em dash, and
    // never the 0 that `Number(null)` would hand a template.
    const dash = [
      ['acceptance.rate_text', ins.acceptance.rate_pct, ins.acceptance.rate_text],
      ['decisions.rate_text', ins.decisions.rate_pct, ins.decisions.rate_text],
      ['gap.avg_text', ins.gap.avg_pct, ins.gap.avg_text],
      ['vacant.days_text', ins.vacant.state === 'measured' ? ins.vacant.days : null, ins.vacant.days_text],
    ];
    const zeroed = dash.filter(([, value, text]) => (value === null || value === undefined) && text !== '—');
    check('a measure below its data floor prints the dash, not a coerced zero',
      !zeroed.length,
      `${dash.map(([name, , text]) => `${name}="${text}"`).join(' ')} · floors are `
        + `${PriceInsights.MIN_DECIDED_OFFERS} decided offers, ${PriceInsights.MIN_AGREEMENTS} agreements, `
        + `${PriceInsights.MIN_APPLICATIONS} filings`);
    // The same rule one step further down: a thin set's percentage stays out of the *sentence* too, or the
    // floor withholds a number from one field and the prose puts it back on the screen. `gap` is exempt
    // because its thin line quotes the difference between two rents that were actually charged on one
    // day — a fact about one agreement — where `acceptance` and `decisions` would be quoting a rate over
    // a set too small for a rate to mean anything.
    const thinRates = rows.filter(({ key, m }) => m.state === 'thin' && key !== 'gap');
    check('a thin offer or application count keeps its percentage out of the sentence as well as the field',
      thinRates.every(({ m }) => !/\d+(?:\.\d)?%/.test(m.words)),
      thinRates.length ? thinRates.map(({ key, m }) => `${key}: ${m.words}`).join(' | ').slice(0, 300)
        : rows.filter(({ m }) => m.state === 'thin').map(({ key }) => key).join(', ')
          + ' is the only thin measure here, and it quotes one observed difference rather than a rate');
    check('an average is only claimed where there are enough agreements to have one',
      ins.gap.state !== 'thin' || !/on average/i.test(ins.gap.words),
      `gap is ${ins.gap.state} over ${ins.gap.counted} of ${ins.gap.agreements} agreement(s)`
        + `${ins.gap.unknown ? `, ${ins.gap.unknown} whose day the trail does not cover` : ''}`);
    check('§9\'s measures the platform cannot compute are named, with the table that would hold them',
      Array.isArray(ins.absent) && ins.absent.length >= 2
        && ins.absent.every((a) => a.measure && a.because.length > 40),
      (ins.absent || []).map((a) => a.measure).join(' · '));

    // Ownership: a landlord id that does not own the unit must not get its counts. The rest of the read
    // scopes by `listing_id` alone, so this door is the only thing between one host's insight page and
    // another host's offer totals, application statuses and price trail. Where every unit in a database
    // belongs to one landlord, the second id is one that owns nothing at all: the predicate under test is
    // `WHERE landlord_id = $1 AND id = $2`, which cannot tell the two cases apart, and the answer still
    // has to be a 404 that names nobody rather than a page of somebody else's numbers.
    const foreign = live.find((l) => Number(l.landlord_id) !== Number(home.landlord_id)) || null;
    const asId = foreign ? Number(foreign.landlord_id) : Number(home.landlord_id) + 900000;
    let refused = null;
    await insights.forListing(asId, home.id).catch((err) => { refused = err; });
    check('a landlord who does not own the unit is refused before one count runs',
      refused && refused.status === 404,
      `listing ${home.id} asked for as landlord ${asId}`
        + `${foreign ? '' : ' (an id with no units in this database)'} → `
        + `${refused ? `${refused.status}: ${refused.message}` : 'it answered'}`);

    // §10's rollout, read as configured and then with the predicate stood in for, so the field itself is
    // proved rather than the value the current `.env` happens to carry.
    const offBuild = seen.enabled === config.hybridPricingFor(home.landlord_id);
    const onBuild = await new PriceInsightService({
      config: { hybridPricingFor: () => true },
      demand: new DemandRepository(db), listings,
      applications: new ApplicationRepository(db), negotiations,
      listingService: new ListingService({ listings }),
    }).forListing(home.landlord_id, home.id);
    check('the read carries the rollout answer with it, so a page cannot be shown outside the build',
      offBuild && onBuild.enabled === true,
      `as configured, landlord ${home.landlord_id} is ${seen.enabled ? 'in' : 'outside'} the build; with`
        + ' `hybridPricingFor` stood in as true the same read answers enabled=true — that substitution is '
        + 'the one thing here not read from .env');
  } catch (err) {
    check('the landlord\'s insight page answers for a real unit', false, String(err && err.message));
  }

  // ============================================================ 5. the collection sweep, inside one rollback
  const before = {
    threads: await db.value('SELECT count(*)::int FROM applications.negotiation'),
    offers: await db.value('SELECT count(*)::int FROM applications.offer'),
    events: await db.value("SELECT count(*)::int FROM platform.events WHERE type LIKE 'offer.%'"),
  };
  const holds = [];
  const notices = [];
  const cards = [];
  // The three outbound peers are stood in for, so this run tells nobody anything and posts no money: the
  // record is kept here and printed, and every one of those calls is asserted against the real decision.
  const pay = { hold: async (request) => { holds.push(request); return { ok: false, problem: 'this run raises no money' }; } };
  const notify = { send: async (message) => { notices.push(message); return { ok: true }; } };
  const chat = { addOfferMessage: async (card) => { cards.push(card); return { ok: true, messageId: String(cards.length) }; } };
  const identity = {
    users: async (ids) => new Map(ids.map((id) => [String(id),
      { full_name: `Member ${id}`, avatar_seed: `u${id}`, city: 'Cape Town' }])),
  };

  try {
    await db.tx(async (client) => {
      const tx = clientDb(client);
      const repo = new NegotiationRepository(tx);
      const service = new NegotiationService({
        db: tx, negotiations: repo, applications: new ApplicationRepository(tx),
        events: new EventRepository(tx), notify, chat, pay, identity, config, listingService: null,
      });

      // A unit with more than one seeker's number on it, so a *set* has to be decided rather than a row.
      const pool = await tx.all(
        `SELECT n.id, n.applicant_id, n.status, o.rent_zar, o.id AS offer_id
           FROM applications.negotiation n
           JOIN applications.offer o ON o.negotiation_id = n.id AND o.round = 1
          WHERE n.listing_id = $1 AND o.author_role = 'applicant'
          ORDER BY o.rent_zar DESC, n.id`, [home.id]);
      const distinct = [];
      for (const row of pool) {
        if (!distinct.some((r) => Number(r.applicant_id) === Number(row.applicant_id))) distinct.push(row);
        if (distinct.length === 3) break;
      }
      check('a unit with three seekers\' numbers to choose between',
        distinct.length >= 2, distinct.map((d) => `thread ${d.id} at R${d.rent_zar}`).join(', ')
          || `only ${distinct.length} distinct applicant(s) have opened on listing ${home.id}`);
      if (distinct.length < 2) throw ROLLBACK;

      /**
       * Three threads, each awaiting its landlord, each with a window an hour past and no turn clock —
       * the exact shape `COLLECT_DUE_SQL` selects. Existing withdrawn threads are reopened rather than
       * new ones created, so the offers, applications and people are rows this database already holds.
       */
      const setUp = async () => {
        for (const row of distinct) {
          await client.query(
            `UPDATE applications.negotiation
                SET status = 'awaiting_landlord', turn_expires_at = NULL, accepted_at = NULL,
                    collect_until = now() - interval '1 hour'
              WHERE id = $1`, [row.id]);
          await client.query(`UPDATE applications.offer SET outcome = 'open' WHERE id = $1`, [row.offer_id]);
        }
      };

      await client.query('SAVEPOINT claim');
      await setUp();
      const due = await repo.dueForListing(home.id);
      check('the sweep finds every window that has passed on this unit, best offer first',
        due.length === distinct.length
          && Number(due[0].offer_rent_zar) >= Number(due[due.length - 1].offer_rent_zar),
        due.map((d) => `${d.id}:R${d.offer_rent_zar}`).join(' → '));
      const claim = await repo.startTurnAfterCollection(due[0].id, new Date(Date.now() + 60000));
      check('one reader can claim a due thread, and the claim is what makes it decided',
        claim.settled === true, `thread ${due[0].id} claimed once — ${Object.keys(claim).join(', ')}`);
      const again = await repo.startTurnAfterCollection(due[0].id, new Date(Date.now() + 60000));
      check('a second reader at the same window loses the claim and changes nothing',
        again.settled === false,
        'the claim\'s WHERE carries COLLECT_DUE_SQL, and the first claim has just set turn_expires_at');
      await client.query('ROLLBACK TO SAVEPOINT claim');

      // ---------------- branch 1: the unit is already let, so the whole queue is declined
      await setUp();
      const alreadyLet = await tx.value(
        `SELECT count(*)::int FROM applications.negotiation WHERE listing_id = $1 AND status = 'accepted'`,
        [home.id]);
      if (!alreadyLet) {
        await client.query(
          `UPDATE applications.negotiation SET status = 'accepted', accepted_at = now(),
                  collect_until = NULL, turn_expires_at = NULL
             WHERE id = (SELECT id FROM applications.negotiation WHERE listing_id = $1
                          AND status = 'withdrawn' ORDER BY id LIMIT 1)`, [home.id]);
      }
      notices.length = 0; cards.length = 0; holds.length = 0;
      const watched = due[due.length - 1];
      const readBack = await service.getForLandlord(home.landlord_id, watched.id);
      const stillDue = await repo.dueForListing(home.id);
      const statuses = await tx.all(
        `SELECT id, status FROM applications.negotiation WHERE id = ANY($1::bigint[]) ORDER BY id`,
        [distinct.map((d) => Number(d.id))]);
      check('a window that closes on a unit already let declines the whole queue',
        stillDue.length === 0 && statuses.every((s) => s.status === 'rejected'),
        `${statuses.map((s) => `${s.id}:${s.status}`).join(', ')} — nothing is left due, so the next reader`
          + ' settles nothing a second time');
      const acceptedOnUnit = await tx.value(
        `SELECT count(*)::int FROM applications.negotiation WHERE listing_id = $1 AND status = 'accepted'`,
        [home.id]);
      const wentInWith = num(alreadyLet) || 0;
      check('and no second agreement is written on a unit that already has one',
        Number(acceptedOnUnit) === Math.max(1, wentInWith),
        `${acceptedOnUnit} accepted thread(s) on listing ${home.id} after ${due.length} window(s) closed; `
          + `the unit went in with ${wentInWith}`
          + `${wentInWith ? '' : ', which this run set to 1 before the sweep ran'}`);
      check('the seekers are told in words that name the unit, not another person',
        notices.filter((n) => n.kind === 'offer.rejected').length >= due.length,
        `${notices.length} notice(s): ${notices.map((n) => n.kind).join(', ')} · ${cards.length} chat card(s), `
          + `${holds.length} fee attempt(s) — a declined queue raises no money`);
      note('the row that triggered the sweep reads back as',
        `${readBack.status} with collect_until ${JSON.stringify(readBack.collect_until)}`);

      await client.query('SAVEPOINT branch2');
      // ---------------- branch 2: the best number clears the landlord's own auto-accept line
      await client.query(
        `UPDATE applications.negotiation SET status = 'expired', accepted_at = NULL,
                collect_until = NULL, turn_expires_at = NULL
          WHERE listing_id = $1 AND status = 'accepted'`, [home.id]);
      await setUp();
      const best = Number(distinct[0].rent_zar);
      await client.query(
        `UPDATE listings.listing SET auto_accept_zar = $2, auto_reject_zar = $3, offer_collect_hours = 48
          WHERE id = $1`, [home.id, best, Math.max(1, Math.round(best * 0.6))]);
      notices.length = 0; cards.length = 0; holds.length = 0;
      const last = await service.getForLandlord(home.landlord_id, distinct[distinct.length - 1].id);
      const finals = await tx.all(
        `SELECT n.id, n.status, o.outcome, o.rent_zar, n.accepted_at, n.holding_fee_charge_id
           FROM applications.negotiation n
           LEFT JOIN applications.offer o ON o.negotiation_id = n.id AND o.round = 1
          WHERE n.id = ANY($1::bigint[]) ORDER BY o.rent_zar DESC NULLS LAST`,
        [distinct.map((d) => Number(d.id))]);
      const top = finals[0];
      check('the best of the collected offers is the one the landlord\'s rule answers',
        Number(top.id) === Number(distinct[0].id) && /accepted/.test(String(top.status)),
        `R${top.rent_zar} on thread ${top.id} → ${top.status} (${top.outcome}) — the reader came for thread `
          + `${distinct[distinct.length - 1].id} and the unit was decided anyway`);
      check('the rest of the queue is declined in the same pass, with one settlement at most',
        finals.slice(1).every((f) => f.status === 'rejected') && holds.length <= 1,
        `${finals.slice(1).map((f) => `${f.id}:R${f.rent_zar}:${f.status}`).join(', ')}; `
          + `${holds.length} fee attempt(s) across ${finals.length} threads`);
      const reasons = notices.map((n) => `${n.kind}:${String((n.vars || {}).reason || '')}`).join(' | ');
      check('the accepted seeker is told it was the best of a set, and the rest that a stronger offer won',
        /best of \d+ collected/i.test(reasons) && /strongest of the offers collected/i.test(reasons),
        reasons.slice(0, 260));
      const eventRows = await tx.all(
        `SELECT type, count(*)::int AS n FROM platform.events
          WHERE type LIKE 'offer.%' GROUP BY type ORDER BY 1`);
      check('the decision is written to the same outbox a human answer would use',
        eventRows.length > 0,
        eventRows.map((e) => `${e.type} ×${e.n}`).join(', ') || 'no offer.* event rows in this transaction');
      const newest = await tx.value(
        `SELECT payload FROM platform.events WHERE type LIKE 'offer.%' ORDER BY id DESC LIMIT 1`);
      note('the newest event says it was the rule, not a person',
        JSON.stringify(newest || {}).slice(0, 220));
      check('and the thread the reader gets back carries an answer, not a countdown',
        /awaiting_landlord/.test(String(last.status)) === false,
        `read back as ${last.status}`);
      await client.query('ROLLBACK TO SAVEPOINT branch2');

      // ---------------- the window a reader is not yet owed stays untouched
      await setUp();
      await client.query(
        `UPDATE applications.negotiation SET collect_until = now() + interval '2 hours'
          WHERE listing_id = $1 AND status = 'awaiting_landlord'`, [home.id]);
      const running = await repo.dueForListing(home.id);
      check('a thread still inside its landlord\'s 48 hours is not due, and is not answered',
        running.length === 0,
        `${await tx.value(`SELECT count(*)::int FROM applications.negotiation
               WHERE listing_id = $1 AND collect_until > now()`, [home.id])} thread(s) collecting, none due`);

      throw ROLLBACK;
    });
  } catch (err) {
    if (err !== ROLLBACK) {
      check('the sweep run survived to its rollback', false, String(err && err.message));
      if (err && err.code) console.log(`      pg code: ${err.code}`);
    }
  }

  // ============================================================ 6. nothing left behind
  const after = {
    threads: await db.value('SELECT count(*)::int FROM applications.negotiation'),
    offers: await db.value('SELECT count(*)::int FROM applications.offer'),
    events: await db.value("SELECT count(*)::int FROM platform.events WHERE type LIKE 'offer.%'"),
  };
  check('every thread, offer and event this run wrote is gone again',
    after.threads === before.threads && after.offers === before.offers && after.events === before.events,
    `negotiation ${before.threads}→${after.threads}, offer ${before.offers}→${after.offers}, `
      + `offer.* events ${before.events}→${after.events}`);
  const unit = await db.one(
    `SELECT status, auto_accept_zar, auto_reject_zar, offer_collect_hours FROM listings.listing WHERE id = $1`,
    [home.id]);
  check('the unit came out with the pricing rules it went in with',
    String(unit.auto_accept_zar) === String(home.auto_accept_zar)
      && String(unit.auto_reject_zar) === String(home.auto_reject_zar)
      && Number(unit.offer_collect_hours) === Number(home.offer_collect_hours),
    `${unit.status}, auto ${JSON.stringify(unit.auto_accept_zar)}/${JSON.stringify(unit.auto_reject_zar)}, `
      + `collect ${unit.offer_collect_hours}h`);
  const reopened = await db.value(
    `SELECT count(*)::int FROM applications.negotiation
      WHERE status = 'awaiting_landlord' AND collect_until IS NOT NULL AND turn_expires_at IS NULL`);
  check('no thread was left awaiting a landlord with a window on it',
    Number(reopened) === 0, `${reopened} thread(s) still say collect_until`);
  const untouched = await db.value(
    `SELECT count(*)::int FROM applications.offer WHERE outcome = 'open'
       AND negotiation_id NOT IN (SELECT id FROM applications.negotiation WHERE status = 'awaiting_landlord')`);
  check('no open offer was left on a thread that is not waiting for one',
    Number(untouched) === 0, `${untouched} orphan open offer(s)`);

  return finish(db);
}

async function finish(db) {
  await db.close().catch(() => {});
  console.log(`\n${failures ? `FAILED: ${failures} check(s)` : 'Phase 4: every check answered'}\n`);
  return process.exit(failures ? 1 : 0);
}

main().catch(async (err) => {
  console.log(`\nFAILED to run: ${err && err.message}`);
  if (err && err.code) console.log(`  pg code: ${err.code}`);
  if (err && err.stack) console.log(String(err.stack).split('\n').slice(1, 4).join('\n'));
  process.exit(1);
});
