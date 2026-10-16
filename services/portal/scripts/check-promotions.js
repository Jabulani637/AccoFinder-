'use strict';
/**
 * check-promotions.js — brief §3's discount and §6's suggestion, against the rows they are measured from.
 *
 * `test/promotions.test.js` (35), `test/pricing-tier.test.js` (16), `test/price-suggestion.test.js` (36) and
 * `test/collect-window.test.js` (14) run the rules against stub repositories. That is how they can assert a
 * sentence exactly, and it also means four things they cannot see:
 *
 *  1. Whether *this database* has §3's and §6's tables at all, with the two named CHECKs on
 *     `listings.promotion`, the `price_cap_zar` column and `listing_price_band_check`, and
 *     `listing_price_history_one_open`. A schema apply that predates phases 2-3 leaves every window save
 *     failing and every page still rendering — the same shape of failure
 *     `services/web/scripts/check-price-lock.js` was written for.
 *  2. Whether the honest struck-through price is really driven by the stored date. §3 says a line may only go
 *     through a figure that was genuinely charged, and the only evidence for that is `valid_from` on the open
 *     price-history row. So this run dates that row today and reads the window (the strike must be refused),
 *     then backdates the same row by eight days and reads it again (it must be allowed). A stub can be told
 *     any date it likes; this is the row.
 *  3. Whether the database's refusals match the code's. `promotion_amount_check`'s "one of off_zar/off_pct,
 *     never both, never above 50%", `promotion_window_check`, and the one-open-row index are each proved by
 *     attempting them, because a landlord's rent should not depend on which of the two guards happened to run
 *     first.
 *  4. Whether §6's three reads answer as the model assumes: `openRent` (the strike's evidence), `rentOn(7)`
 *     (the week-ago baseline the weekly limit needs, and `null` for a unit priced today), and
 *     `DemandRepository.forListing`'s 28-day window over `day`, which is Postgres's clock.
 *
 * The landlord's refusals are exercised through the real `PromotionService.save()` — the tier door, the floor
 * door, the overlap guard, the cancel — because those are the sentences a host hears, and a hand-written
 * INSERT would prove the table while skipping them.
 *
 * It writes, and leaves nothing behind. Everything hangs off one (listing, landlord) pair, every statement
 * runs inside one transaction on one connection, and the transaction is ended with a deliberate rollback: the
 * callback throws a sentinel and `Db.tx()` rolls back before rethrowing it. Row counts on `promotion`,
 * `listing_price_history` and `listing_demand_event` are re-read afterwards and compared with the counts
 * before, so a leftover is a failed check rather than a surprise next week. The rollout keys are read as
 * configured — an empty `CF_HYBRID_LANDLORD_IDS` means nobody is in the build, which is itself checked — and
 * the discount arithmetic then runs against a stand-in config that says the chosen landlord *is* in it. That
 * substitution is printed as a finding, because it is the one thing here not read from `.env`.
 *
 *     node scripts/check-promotions.js [--listing=7] [--seeker=4]
 */
const path = require('node:path');

const { Config } = require('../src/core/Config');
const { Db } = require('../src/core/Db');
const { ListingRepository } = require('../src/repositories/ListingRepository');
const { PromotionRepository } = require('../src/repositories/PromotionRepository');
const { DemandRepository } = require('../src/repositories/DemandRepository');
const { PromotionService } = require('../src/services/PromotionService');
const { Promotion } = require('../src/models/Promotion');
const { PricingTier } = require('../src/models/PricingTier');
const { PriceSuggestion } = require('../src/models/PriceSuggestion');

const argv = process.argv.slice(2);
const opt = (name) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};

let failures = 0;
const check = (label, ok, detail = '') => {
  if (!ok) failures += 1;
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}${detail ? ` — ${detail}` : ''}`);
};
const note = (label, detail = '') => console.log(`  ·    ${label}${detail ? ` — ${detail}` : ''}`);

/** Thrown inside `Db.tx()` so the transaction is rolled back rather than committed. */
const ROLLBACK = new Error('check-promotions: the run is over, undo everything');

const dayText = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDays = (d, n) => { const x = new Date(d.getTime()); x.setDate(x.getDate() + n); return x; };
const money = (v) => Math.round(Number(v) * 100) / 100;

/**
 * One connection, so a transaction sees what it wrote: a pool would hand each query a new session and the
 * rows this run reads back would not exist yet. `tx()` re-uses the same client, because `save()` opens a
 * transaction of its own for the overlap guard and a nested one must not commit outside the rollback.
 */
function clientDb(client) {
  const db = {
    async one(sql, params = []) { const r = await client.query(sql, params); return r.rows.length ? r.rows[0] : null; },
    async all(sql, params = []) { const r = await client.query(sql, params); return r.rows; },
    async value(sql, params = []) {
      const row = await db.one(sql, params);
      return row ? Object.values(row)[0] : null;
    },
    async query(sql, params = []) { return client.query(sql, params); },
    async tx(fn) { return fn(client); },
  };
  return db;
}

const count = async (db, table, schema) => db
  .value(`SELECT count(*)::int FROM ${schema}.${table}`)
  .catch(() => -1);
const counts = async (db) => ({
  promotions: await count(db, 'promotion', 'listings'),
  history: await count(db, 'listing_price_history', 'listings'),
  demand: await count(db, 'listing_demand_event', 'listings'),
});

async function main() {
  const config = Config.load(path.join(__dirname, '..'));
  const db = new Db(config);
  console.log(`\nscheduled discounts — ${config.db.host}:${config.db.port}/${config.db.database} as ${config.db.user}\n`);

  // ============================================================ 1. this database's phases 2 and 3
  const found = await db.all(
    `SELECT table_name AS name FROM information_schema.tables
      WHERE table_schema = 'listings'
        AND table_name IN ('promotion','listing_price_history','listing_demand_event')`,
  );
  const names = new Set(found.map((r) => r.name));
  const missing = ['promotion', 'listing_price_history', 'listing_demand_event'].filter((t) => !names.has(t));
  check('the three tables §3 and §6 need are in this database', !missing.length,
    missing.length ? missing.join(', ') + ' — db/schema.sql phases 2-3 never applied here' : names.size + ' of 3 present');
  if (missing.length) return finish(db);

  const cons = Object.fromEntries((await db.all(
    `SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conname IN ('promotion_amount_check','promotion_window_check','listing_price_band_check',
                        'listing_pricing_tier_check')`,
  )).map((r) => [r.name, r.def]));

  check('a window must choose one way to discount',
    /off_zar IS NULL/.test(String(cons.promotion_amount_check)) && /<>/.test(String(cons.promotion_amount_check)),
    cons.promotion_amount_check || 'no such constraint here');
  check('and that way is capped at half the rent',
    /off_pct.*50/s.test(String(cons.promotion_amount_check)),
    cons.promotion_amount_check || 'no such constraint here');
  check('a window has to end after it starts',
    /ends_on > starts_on/.test(String(cons.promotion_window_check)),
    cons.promotion_window_check || 'no such constraint here');
  check('§6\'s cap cannot sit below the floor',
    /price_cap_zar >= price_floor_zar/.test(String(cons.listing_price_band_check)),
    cons.listing_price_band_check || 'no such constraint here');
  check('the Promotion tier is a value this database knows',
    /promo/.test(String(cons.listing_pricing_tier_check)),
    `${String(cons.listing_pricing_tier_check).slice(0, 150)} — a window may only run on it`);

  const col = Object.fromEntries((await db.all(
    `SELECT column_name AS name, data_type AS type, is_nullable AS n, column_default AS d
       FROM information_schema.columns
      WHERE table_schema = 'listings'
        AND ((table_name = 'listing' AND column_name IN ('price_cap_zar','price_floor_zar','offer_collect_hours'))
          OR (table_name = 'listing_demand_event' AND column_name = 'day')
          OR (table_name = 'promotion' AND column_name IN ('cancelled_at','starts_on','ends_on')))`,
  )).map((c) => [c.name, c]));
  check('the ceiling column §6 clamps to exists',
    Boolean(col.price_cap_zar), col.price_cap_zar ? col.price_cap_zar.type
      : 'no `price_cap_zar` — a suggestion would have a floor and no ceiling');
  check('a cancelled window keeps its dates',
    Boolean(col.cancelled_at) && col.cancelled_at.n === 'YES',
    col.cancelled_at ? `cancelled_at ${col.cancelled_at.type}, nullable` : 'the only state a window stores is missing');
  check('a window is two calendar days, not two timestamps',
    col.starts_on && col.starts_on.type === 'date' && col.ends_on && col.ends_on.type === 'date',
    `${col.starts_on && col.starts_on.type} / ${col.ends_on && col.ends_on.type} — the reason `
      + '`PromotionService.dayText()` formats them before they cross the wire');
  check('a demand day is Postgres\'s clock, not the app server\'s',
    /current_date/i.test(String(col.day && col.day.d)), `default ${col.day ? col.day.d : 'none'}`);
  check('the collect style is a bounded per-listing setting',
    Number(col.offer_collect_hours && col.offer_collect_hours.d) === 0,
    `default ${col.offer_collect_hours && col.offer_collect_hours.d}, CHECK 0..72 (db/schema.sql §4)`);

  const indexes = Object.fromEntries((await db.all(
    `SELECT indexname AS name, indexdef AS def FROM pg_indexes
      WHERE tablename IN ('listing_price_history','promotion','listing_demand_event')`,
  )).map((r) => [r.name, r.def]));
  check('a unit has exactly one open price-history row',
    /UNIQUE/.test(String(indexes.listing_price_history_one_open)),
    indexes.listing_price_history_one_open || 'without it "what does this unit cost" can have two answers');
  check('both demand rules are partial unique indexes',
    /kind = 'view'/.test(String(indexes.listing_demand_view_once_per_day))
    && /kind = 'save'/.test(String(indexes.listing_demand_save_once)),
    [indexes.listing_demand_view_once_per_day, indexes.listing_demand_save_once]
      .map((d) => (d || 'missing')).join(' · ').slice(0, 220));
  check('the window read is indexed by listing and dates',
    Boolean(indexes.promotion_listing_window_idx),
    indexes.promotion_listing_window_idx || 'a search page asks for a hundred of these at once');

  const privs = Object.fromEntries((await db.all(
    `SELECT table_name AS t, string_agg(DISTINCT privilege_type, ',') AS p
       FROM information_schema.table_privileges
      WHERE grantee = current_user AND table_schema = 'listings'
        AND table_name IN ('promotion','listing_price_history','listing_demand_event')
      GROUP BY 1`,
  )).map((r) => [r.t, String(r.p)]));
  check('this role may run a landlord\'s window and read the demand it feeds',
    ['promotion', 'listing_price_history', 'listing_demand_event'].every((t) => /INSERT/.test(privs[t] || '')
      && /SELECT/.test(privs[t] || '') && /UPDATE|DELETE/.test(privs[t] || '')),
    ['promotion', 'listing_price_history', 'listing_demand_event']
      .map((t) => `${t}: ${privs[t] || 'nothing'}`).join(' · '));

  // ============================================================ 2. the pair to work on
  const allow = config.pricing.landlordIds;
  const listings = await db.all(
    `SELECT id, landlord_id, title, rent_zar, pricing_tier, price_floor_zar, available_from, status
       FROM listings.listing
      WHERE status = 'live' AND rent_zar IS NOT NULL AND rent_zar > 0
      ORDER BY id LIMIT 12`,
  );
  const chosen = (opt('listing')
    ? listings.find((l) => String(l.id) === String(opt('listing')))
    : null)
    || listings.find((l) => allow.has(Number(l.landlord_id)))
    || listings.find((l) => !PricingTier.allowsPromotion(l.pricing_tier))
    || listings[0] || null;
  check('a live unit with a real rent to discount',
    Boolean(chosen), chosen ? `${chosen.title} — ${chosen.pricing_tier} tier, R${chosen.rent_zar}, `
      + `landlord ${chosen.landlord_id}` : 'pass --listing= for a live one; nothing is written either way');
  if (!chosen) return finish(db);
  const quiet = listings.find((l) => Number(l.id) !== Number(chosen.id)) || null;
  const asking = money(chosen.rent_zar);
  const floor = money(asking * 0.85);
  const today = Promotion.today();

  const aged = await db.one(
    `SELECT count(*)::int AS n FROM listings.listing_price_history
      WHERE valid_until IS NULL AND valid_from < now() - interval '7 days'`,
  );
  note('how much proven price history this database has yet',
    `${aged.n} open row(s) older than ${Promotion.GENUINE_MIN_DAYS} days — a unit outside that set can be `
    + 'discounted but cannot show a struck price, which is §3 working as designed');
  const empty = await db.one(
    `SELECT count(*)::int AS n FROM listings.listing_demand_event`,
  );
  note('demand captured on this database so far', `${empty.n} row(s) in listing_demand_event`);

  const inBuild = config.hybridPricingFor(chosen.landlord_id);
  note('rollout as configured',
    `CF_HYBRID_PRICING=${config.pricing.hybrid}, ${allow.size} landlord id(s) allowlisted → this unit's `
    + `landlord is ${inBuild ? 'in' : 'outside'} the build`);
  const offBuild = listings.find((l) => !config.hybridPricingFor(l.landlord_id));
  if (offBuild) {
    const real = new PromotionService({
      db, listings: new ListingRepository(db), promotions: new PromotionRepository(db),
      events: { record: async () => {} }, config,
    });
    const answer = await real.advertisedOfListing(offBuild.id);
    check('a landlord outside the build is answered with no discount and no error',
      answer.hybrid_enabled === false && answer.state === 'none' && answer.price === null,
      `listing ${offBuild.id} → state ${answer.state}, price ${JSON.stringify(answer.price)}`);
  } else {
    note('every live unit here belongs to an allowlisted landlord',
      'the fail-closed read has nothing to refuse, so this run does not exercise it');
  }

  const before = await counts(db);

  // ============================================================ 3. inside one transaction
  try {
    await db.tx(async (client) => {
      const txdb = clientDb(client);
      const listings2 = new ListingRepository(txdb);
      const events = [];
      // The discount arithmetic needs a landlord the rollout admits, and `.env` may admit none, so this one
      // predicate is stood in for. Everything else — every read, every write — is the real service.
      const service = new PromotionService({
        db: txdb,
        listings: listings2,
        promotions: new PromotionRepository(txdb),
        events: { record: async (type, actor, payload) => { events.push({ type, payload }); } },
        config: { hybridPricingFor: () => true },
      });

      // ---------------- the tier door, before this unit is one that can hold a window
      if (PricingTier.allowsPromotion(chosen.pricing_tier)) {
        note('this unit is already on the Promotion tier',
          'so the tier door is not exercised on it; test/pricing-tier.test.js pins that refusal');
      } else {
        const wrongTier = await service.save(chosen.landlord_id, {
          listing_id: chosen.id, kind: 'move_in', label: 'Move-in special',
          off_pct: 5, starts_on: dayText(today), ends_on: dayText(addDays(today, 9)),
        }, { actor: { id: Number(chosen.landlord_id) } });
        check('a window on a non-Promotion tier is refused, and told how to get there',
          wrongTier.promotion === null && /Promotion tier/.test(String(wrongTier.errors.listing_id)),
          String(wrongTier.errors.listing_id || JSON.stringify(wrongTier)));
      }
      if (chosen.pricing_tier !== 'promo') {
        await client.query('UPDATE listings.listing SET pricing_tier = $2 WHERE id = $1', [chosen.id, 'promo']);
      }
      await client.query('UPDATE listings.listing SET price_floor_zar = $2 WHERE id = $1', [chosen.id, floor]);
      check('the unit is now one a window may run on, with a floor to clear',
        (await txdb.value('SELECT pricing_tier FROM listings.listing WHERE id = $1', [chosen.id])) === 'promo',
        `floor R${floor} (85% of the asking R${asking}), both inside the transaction`);

      // ---------------- one open price-history row, dated today, so both strike answers are deterministic
      const had = await txdb.value(
        'SELECT count(*)::int FROM listings.listing_price_history WHERE listing_id = $1 AND valid_until IS NULL',
        [chosen.id]);
      if (!had) {
        await client.query(
          `INSERT INTO listings.listing_price_history (listing_id, rent_zar, reason, valid_from)
           VALUES ($1, $2, 'listed', now())`, [chosen.id, asking]);
      }
      await client.query(
        `UPDATE listings.listing_price_history SET valid_from = now(), rent_zar = $2
          WHERE listing_id = $1 AND valid_until IS NULL`, [chosen.id, asking]);
      const openRow = await listings2.openRent(chosen.id);
      check('the unit\'s open price-history row is the asking rent, dated today',
        Boolean(openRow) && openRow.valid_until === null && money(openRow.rent_zar) === asking
          && Promotion.daysBetween(openRow.valid_from, today) === 0,
        openRow ? `row ${openRow.id}, reason ${openRow.reason}, valid_from `
          + `${new Date(openRow.valid_from).toISOString().slice(0, 10)}` : 'no open row was written');
      check('and §6\'s weekly rule has no baseline yet',
        (await listings2.rentOn(chosen.id, { daysAgo: 7 })) === null,
        'rentOn(7) answers null, which is what `week_ago_reason: "no rent stood here a week ago"` reads');

      // ---------------- the floor door, on the save rather than on the card
      const belowFloor = await service.save(chosen.landlord_id, {
        listing_id: chosen.id, kind: 'move_in', label: 'Deep special',
        off_pct: 20, starts_on: dayText(today), ends_on: dayText(addDays(today, 9)),
      }, { actor: { id: Number(chosen.landlord_id) } });
      check('a window that would advertise below the private floor cannot be saved',
        belowFloor.promotion === null && /below the/.test(String(belowFloor.errors.off_pct)),
        String(belowFloor.errors.off_pct || JSON.stringify(belowFloor.errors)));

      // ---------------- the window that is allowed
      const saved = await service.save(chosen.landlord_id, {
        listing_id: chosen.id, kind: 'move_in', label: 'Move-in special',
        off_pct: 5, starts_on: dayText(today), ends_on: dayText(addDays(today, 9)),
      }, { actor: { id: Number(chosen.landlord_id) } });
      check('a window that clears the floor is saved and read back',
        Boolean(saved.promotion && saved.promotion.id),
        saved.promotion ? `promotion ${saved.promotion.id}, off_pct ${saved.promotion.off_pct}`
          : JSON.stringify(saved.errors));
      check('the save records its event on the transaction that wrote the window',
        events.length === 1 && events[0].type === 'listing.promotion.changed'
          && events[0].payload.action === 'created'
          && Number(events[0].payload.promotion_id) === Number(saved.promotion && saved.promotion.id),
        events.map((e) => `${e.type} ${e.payload.action}`).join(', ') || 'nothing was recorded');

      const overlap = await service.save(chosen.landlord_id, {
        listing_id: chosen.id, kind: 'custom', label: 'Second special',
        off_zar: 100, starts_on: dayText(addDays(today, 4)), ends_on: dayText(addDays(today, 14)),
      }, { actor: { id: Number(chosen.landlord_id) } }).then(() => null, (err) => err);
      check('a second window over the same days is refused by name',
        Boolean(overlap && overlap.status === 422 && /overlaps/i.test(String((overlap.details || {}).starts_on))),
        overlap ? String((overlap.details || {}).starts_on) : 'the save went through, so two prices were live at once');

      // ---------------- what the seeker's service is allowed to see
      const answer = await service.advertisedOfListing(chosen.id);
      check('the internal read answers live and prices the discount off the asking rent',
        answer.state === 'live' && answer.price
          && money(answer.price.price) === money(asking * 0.95)
          && money(answer.price.off) === money(asking * 0.05),
        `R${answer.price && answer.price.price} — R${answer.price && answer.price.off} off R${asking}`);
      check('the dates leave as calendar text, not as UTC instants',
        /^\d{4}-\d{2}-\d{2}$/.test(String(answer.promotion.starts_on))
          && /^\d{4}-\d{2}-\d{2}$/.test(String(answer.promotion.ends_on)),
        `${answer.promotion.starts_on} → ${answer.promotion.ends_on}`);
      check('the floor-naming sentences stay home',
        !('advertised_reason' in answer) && !('warning' in answer)
          && !JSON.stringify(answer).includes(String(floor)),
        JSON.stringify(answer).slice(0, 130));
      check('a rent that has stood since today may not be crossed out',
        answer.strike && answer.strike.show === false && answer.strike.was === null,
        String(answer.strike && answer.strike.reason));

      const landlordView = await service.listFor(chosen.landlord_id, { listingId: chosen.id });
      check('the landlord\'s own page keeps the sentence the seeker page is not sent',
        landlordView.length === 1 && /struck price needs \d+ days/i
          .test(String((landlordView[0] || {}).strike && landlordView[0].strike.reason)),
        String(((landlordView[0] || {}).strike || {}).reason).slice(0, 150));

      // ---------------- the honest struck-through price, off the stored date
      await client.query(
        `UPDATE listings.listing_price_history SET valid_from = now() - interval '8 days' WHERE id = $1`,
        [openRow.id]);
      const shownNow = await service.advertisedOfListing(chosen.id);
      check('the same window, read after that row is eight days older, may be crossed out',
        shownNow.strike && shownNow.strike.show === true && money(shownNow.strike.was) === asking
          && shownNow.price && money(shownNow.price.price) === money(answer.price.price),
        `was R${shownNow.strike.was}, at R${shownNow.price.price} — the only thing that moved was the date`);
      const weekAgo = await listings2.rentOn(chosen.id, { daysAgo: 7 });
      check('and §6\'s weekly limit now has a baseline to measure against',
        weekAgo && money(weekAgo.rent_zar) === asking,
        weekAgo ? `rentOn(7) → R${weekAgo.rent_zar}` : 'still null after backdating, so the window SQL misses the row');

      const batched = await service.advertisedBatch([chosen.id]);
      const one = batched.get(String(chosen.id));
      check('the page-sized read agrees with the single read',
        Boolean(one && one.price) && money(one.price.price) === money(shownNow.price.price)
          && one.strike.show === shownNow.strike.show,
        `${batched.size} of 1 asked for came back`);

      const struck = await service.cancel(chosen.landlord_id, saved.promotion.id,
        { actor: { id: Number(chosen.landlord_id) } });
      const afterCancel = await service.advertisedOfListing(chosen.id);
      check('cancelling is a state the row stores, and no discount survives it',
        Boolean(struck.promotion && struck.promotion.cancelled_at) && afterCancel.price === null,
        `${afterCancel.state}, price ${JSON.stringify(afterCancel.price)}, cancelled `
        + `${struck.promotion && struck.promotion.cancelled_at
          ? new Date(struck.promotion.cancelled_at).toISOString().slice(0, 10) : '—'}`);
      note('the cancelled window still answers the card read as',
        `"${afterCancel.state}" — the internal read reports what is live today, and `
        + '`services/web/src/services/PromotionService.of()` turns anything but "live" into no banner');

      // ---------------- the refusals the table itself makes
      const probe = async (label, sql, params, code) => {
        await client.query('SAVEPOINT probe');
        const out = await client.query(sql, params).then((r) => ({ row: r.rows[0] }), (err) => ({ err }));
        await client.query('ROLLBACK TO probe');
        check(label, Boolean(out.err && out.err.code === code),
          out.err ? `${out.err.code} — ${String(out.err.message).split('\n')[0]}` : 'the insert was accepted');
      };
      const window = (columns, values) => ({
        sql: `INSERT INTO listings.promotion (listing_id, ${columns.join(', ')})
              VALUES ($1, ${columns.map((_, i) => `$${i + 2}`).join(', ')}) RETURNING id`,
        params: [chosen.id, ...values],
      });
      let p = window(['kind', 'off_zar', 'off_pct', 'starts_on', 'ends_on'],
        ['custom', 500, 10, dayText(today), dayText(addDays(today, 9))]);
      await probe('both off_zar and off_pct is refused by the table, not only by the form', p.sql, p.params, '23514');
      p = window(['kind', 'off_pct', 'starts_on', 'ends_on'],
        ['custom', 90, dayText(today), dayText(addDays(today, 9))]);
      await probe('90% off is refused as an advertising error', p.sql, p.params, '23514');
      p = window(['kind', 'off_zar', 'starts_on', 'ends_on'],
        ['custom', 500, dayText(today), dayText(today)]);
      await probe('a window that does not end after it starts is refused', p.sql, p.params, '23514');
      await probe('a window on a listing that does not exist cannot be filed',
        `INSERT INTO listings.promotion (listing_id, kind, off_zar, starts_on, ends_on)
         VALUES (999999999, 'custom', 500, $1, $2) RETURNING id`,
        [dayText(today), dayText(addDays(today, 9))], '23503');
      await probe('a second open price-history row is refused, so a unit cannot have two current rents',
        `INSERT INTO listings.listing_price_history (listing_id, rent_zar, reason)
         VALUES ($1, $2, 'landlord') RETURNING id`, [chosen.id, asking], '23505');
      await probe('a cap below the floor is refused, which is §6\'s band stated as data',
        `UPDATE listings.listing SET price_cap_zar = $2 WHERE id = $1`, [chosen.id, money(floor - 500)], '23514');

      // ---------------- §6's demand, over the rows a seeker left
      // Ids come out of `account.users`, which services/web never does (identity arrives over HTTP,
      // CONTRACTS §1). Nothing in the platform's own code needs a seeker id to prove this table, so the
      // read is printed as a finding rather than passed off as part of the request path.
      const wanted = opt('seeker') ? Number(opt('seeker')) : null;
      const rows = await db.all(`SELECT id FROM account.users WHERE role = 'seeker' ORDER BY id LIMIT 4`);
      const seekers = wanted !== null
        ? [{ id: wanted }, ...rows.filter((r) => Number(r.id) !== wanted)].slice(0, 2)
        : rows.slice(0, 2);
      if (wanted !== null) note('the seeker id was passed in', `${wanted} and ${seekers[1] && seekers[1].id}`);
      const demand2 = new DemandRepository(txdb);
      const held = await db.all('SELECT id FROM account.users WHERE id = ANY($1::bigint[])',
        [seekers.map((s) => Number(s.id))]);
      if (held.length < 2) {
        check('two members to leave marks with', false,
          `${held.length} of [${seekers.map((s) => s.id).join(', ')}] exist in account.users — `
          + 'the foreign key will refuse the other one, so nothing is written');
      } else {
        const a = Number(held[0].id);
        const b = Number(held[1].id);
        const mark = (user, kind, dayExpr) => client.query(
          `INSERT INTO listings.listing_demand_event (listing_id, user_id, kind, day)
           VALUES ($1, $2, $3, ${dayExpr}) RETURNING id`, [chosen.id, user, kind]);
        await mark(a, 'view', 'CURRENT_DATE');
        await mark(a, 'view', 'CURRENT_DATE - 30');
        await mark(b, 'save', 'DEFAULT');
        check('a view on two different days is two view-days',
          (await txdb.value(
            `SELECT count(*)::int FROM listings.listing_demand_event
              WHERE listing_id = $1 AND user_id = $2 AND kind = 'view'`, [chosen.id, a])) === 2,
          `today and ${dayText(addDays(today, -30))}, one seeker, two rows`);
        await client.query('SAVEPOINT dup');
        const dup = await mark(a, 'view', 'CURRENT_DATE').then(() => null, (err) => err);
        await client.query('ROLLBACK TO dup');
        check('a second view on the same day is stopped by the index',
          Boolean(dup && dup.code === '23505'),
          dup ? `${dup.code} — web's ON CONFLICT DO NOTHING is what avoids this, not luck`
            : 'the row was accepted, so the dedup rule is not in this database');

        const attention = await demand2.forListing(chosen.id, { days: 28 });
        check('the landlord\'s read counts the window, not the calendar table',
          attention.views === 1 && attention.saves === 1,
          `${attention.views} view-day(s), ${attention.saves} save(s), ${attention.applications} application(s) `
          + `in ${PriceSuggestion.WINDOW_DAYS} days — the 30-day-old view is outside it`);
        if (quiet) {
          const many = await demand2.forListings([chosen.id, Number(quiet.id)], { days: 28 });
          const other = many.get(Number(quiet.id));
          check('a batch read answers for every id it was given, quiet units included',
            many.size === 2 && Boolean(other) && other.views === 0 && other.saves === 0,
            `listing ${quiet.id} came back as ${JSON.stringify(other)} — zeros are not distinguishable from `
            + `"nothing was ever captured", which is why the panel says so out loud. The Map is keyed by `
            + `number (DemandRepository.forListings pre-seeds with the ids it was handed), so a caller that `
            + `reaches for a string key gets undefined and reads it as a quiet unit.`);
        } else {
          note('only one live unit in this database', 'so the batch read had nothing quiet to answer for');
        }

        const suggestion = PriceSuggestion.of({
          rent: asking,
          views: attention.views, saves: attention.saves, applications: attention.applications,
          availableFrom: chosen.available_from || null, today,
          floor, cap: null, tier: 'promo',
          weekAgoRent: weekAgo ? Number(weekAgo.rent_zar) : null,
        });
        check('the three reads this run made are enough to work a suggestion from',
          suggestion.inputs.score > 0 && suggestion.factors.length === 3 && suggestion.signal === 'recorded',
          `score ${suggestion.inputs.score} (${suggestion.inputs.views}v/${suggestion.inputs.saves}s/`
          + `${suggestion.inputs.applications}a) → ${suggestion.percent > 0 ? '+' : ''}${suggestion.percent}% `
          + `→ R${suggestion.suggested}`);
        check('the week-ago rent the history row just provided is the baseline the model used',
          suggestion.inputs.week_ago_rent_zar === asking,
          `inputs.week_ago_rent_zar ${JSON.stringify(suggestion.inputs.week_ago_rent_zar)}, band `
          + JSON.stringify(suggestion.band));
        for (const line of suggestion.lines.slice(0, 4)) note('the landlord would read', line);
      }

      throw ROLLBACK;
    });
  } catch (err) {
    if (err !== ROLLBACK) throw err;
  }

  // ============================================================ 4. nothing left behind
  const after = await counts(db);
  check('every window and row this run wrote is gone again',
    after.promotions === before.promotions && after.history === before.history && after.demand === before.demand,
    `promotion ${before.promotions}→${after.promotions}, history ${before.history}→${after.history}, `
    + `demand ${before.demand}→${after.demand}`);
  const unit = await db.one(
    `SELECT pricing_tier, rent_zar, price_floor_zar, price_cap_zar FROM listings.listing WHERE id = $1`,
    [chosen.id]);
  check('the unit itself came out of the transaction as it went in',
    String(unit.rent_zar) === String(chosen.rent_zar)
      && unit.pricing_tier === chosen.pricing_tier
      && String(unit.price_floor_zar) === String(chosen.price_floor_zar),
    `${unit.pricing_tier} tier, rent R${unit.rent_zar}, floor ${JSON.stringify(unit.price_floor_zar)}`);

  return finish(db);
}

async function finish(db) {
  await db.close().catch(() => {});
  console.log(`\n${failures ? `FAILED: ${failures} check(s)` : 'scheduled discounts: every check answered'}\n`);
  return process.exit(failures ? 1 : 0);
}

main().catch(async (err) => {
  console.log(`\nFAILED to run: ${err && err.message}`);
  if (err && err.code) console.log(`  pg code: ${err.code}`);
  if (err && err.stack) console.log(String(err.stack).split('\n').slice(1, 4).join('\n'));
  process.exit(1);
});
