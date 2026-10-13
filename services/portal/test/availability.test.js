'use strict';

/**
 * The availability calendar (design package 3-states/02-calendar-lanes.md, 2-screens §L4/L5).
 *
 * Like properties.test.js, nothing here touches Postgres: what is under test is the derivation —
 * that `next_free` chains from max(available_from, today), that a write can only ever move the
 * published promise LATER, and that the refusals say one thing each. The rows come from fakes that
 * mirror BlockRepository's and ListingRepository's semantics (a DATE arrives as a local-midnight
 * Date, ownership is checked on the listing's landlord), and the SQL itself is exercised against the
 * real seeded database by the P2 write probe and, for the seeker side, by the filter parity test.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { AvailabilityService } = require('../src/services/AvailabilityService');
const { AvailabilityController } = require('../src/controllers/AvailabilityController');
const { HttpError } = require('../src/core/HttpError');

const LANDLORD = '3';
const OTHER = '9';
const TODAY = '2026-10-12';
const realToday = AvailabilityService.today;
AvailabilityService.today = () => TODAY;
test.after(() => { AvailabilityService.today = realToday; });

/** 'YYYY-MM-DD' -> the Date pg hands back for a DATE column read at local midnight. */
const day = (iso) => new Date(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10)));

/**
 * The seeded fixture: four units of property 1, three blocks, and the move-in dates the calendar
 * paints. Written in ISO, stored as Dates, exactly as the repositories return them.
 */
const SEED = () => ({
  units: [
    { id: '7', landlord_id: LANDLORD, property_id: '1', title: 'Flat 1', status: 'live', available_from: '2026-10-01', applicants_waiting: 1 },
    { id: '8', landlord_id: LANDLORD, property_id: '1', title: 'Flat 2', status: 'live', available_from: '2026-10-01', applicants_waiting: 0 },
    { id: '9', landlord_id: LANDLORD, property_id: '1', title: 'Flat 3', status: 'live', available_from: '2026-12-01', applicants_waiting: 1 },
    { id: '10', landlord_id: LANDLORD, property_id: '1', title: 'Room 4', status: 'draft', available_from: '2026-10-12', applicants_waiting: 0 },
    // A neighbour's unit, to prove a guessed id and somebody else's unit answer identically.
    { id: '11', landlord_id: OTHER, property_id: '2', title: 'Flat across the road', status: 'live', available_from: '2026-10-01', applicants_waiting: 0 },
  ],
  blocks: [
    { id: '1', listing_id: '7', starts_on: '2026-10-01', ends_on: '2027-01-31', reason: 'occupied', note: '' },
    { id: '2', listing_id: '9', starts_on: '2026-11-01', ends_on: '2026-11-30', reason: 'renovation', note: 'Rewiring' },
    { id: '3', listing_id: '8', starts_on: '2026-12-20', ends_on: '2027-01-05', reason: 'owner_use', note: '' },
  ],
  moveIns: [
    { id: '7', listing_id: '7', applicant_id: '4', status: 'pending', move_in_date: '2026-11-15' },
    { id: '6', listing_id: '9', applicant_id: '4', status: 'pending', move_in_date: '2026-12-05' },
    { id: '9', listing_id: '8', applicant_id: '5', status: 'accepted', move_in_date: '2027-02-01' },
  ],
  names: { 4: 'Demo Nkosi', 5: 'Thandi Mokoena' },
});

/** Mutable stand-ins for the two repositories and the identity API, with the same shapes back. */
function world(seed = SEED()) {
  const state = {
    units: seed.units.map((u) => ({ ...u, available_from: day(u.available_from) })),
    blocks: seed.blocks.map((b) => ({ ...b, starts_on: day(b.starts_on), ends_on: day(b.ends_on) })),
    moveIns: seed.moveIns.map((m) => ({ ...m, move_in_date: day(m.move_in_date) })),
    nextBlockId: 100,
    updates: [],
  };
  const ownedBlocks = (landlordId, listingId = null) => state.blocks.filter((b) => {
    const unit = state.units.find((u) => String(u.id) === String(b.listing_id));
    return unit && String(unit.landlord_id) === String(landlordId)
      && (listingId === null || String(b.listing_id) === String(listingId));
  });
  const blocks = {
    async forLandlord(landlordId, { listingIds = null } = {}) {
      return ownedBlocks(landlordId).filter((b) => !listingIds || listingIds.some((id) => String(id) === String(b.listing_id)));
    },
    async forListing(landlordId, listingId) {
      return ownedBlocks(landlordId, listingId).map((b) => ({ ...b }));
    },
    async findOwned(landlordId, blockId) {
      const row = state.blocks.find((b) => String(b.id) === String(blockId));
      if (!row) return null;
      const unit = state.units.find((u) => String(u.id) === String(row.listing_id));
      return unit && String(unit.landlord_id) === String(landlordId) ? { ...row } : null;
    },
    async overlapping(listingId, startsOn, endsOn) {
      const row = state.blocks.find((b) => String(b.listing_id) === String(listingId)
        && AvailabilityService.iso(b.starts_on) <= endsOn && AvailabilityService.iso(b.ends_on) >= startsOn);
      return row ? { ...row } : null;
    },
    async insert(landlordId, values) {
      const row = {
        id: String(state.nextBlockId++), listing_id: String(values.listingId),
        starts_on: day(values.startsOn), ends_on: day(values.endsOn), reason: values.reason, note: values.note,
      };
      state.blocks.push(row);
      return { ...row };
    },
    async remove(landlordId, blockId) {
      const index = state.blocks.findIndex((b) => String(b.id) === String(blockId));
      if (index === -1) return null;
      const [row] = state.blocks.splice(index, 1);
      const unit = state.units.find((u) => String(u.id) === String(row.listing_id));
      if (!unit || String(unit.landlord_id) !== String(landlordId)) {
        state.blocks.splice(index, 0, row);
        return null;
      }
      return { ...row };
    },
    async pendingMoveIns(landlordId, listingId) {
      return state.moveIns.filter((m) => String(m.listing_id) === String(listingId) && m.status === 'pending')
        .filter((m) => owned(m, landlordId)).map((m) => ({ ...m }));
    },
    async moveInsFor(landlordId, listingIds) {
      return state.moveIns.filter((m) => listingIds.some((id) => String(id) === String(m.listing_id))
        && (m.status === 'pending' || m.status === 'accepted') && owned(m, landlordId)).map((m) => ({ ...m }));
    },
  };
  const owned = (moveIn, landlordId) => {
    const unit = state.units.find((u) => String(u.id) === String(moveIn.listing_id));
    return unit && String(unit.landlord_id) === String(landlordId);
  };
  const listings = {
    async findBare(landlordId, listingId) {
      const unit = state.units.find((u) => String(u.id) === String(listingId));
      return unit && String(unit.landlord_id) === String(landlordId) ? { ...unit } : null;
    },
    async update(landlordId, listingId, values) {
      const unit = state.units.find((u) => String(u.id) === String(listingId));
      if (!unit || String(unit.landlord_id) !== String(landlordId)) return null;
      state.updates.push({ listingId: String(listingId), ...values });
      if (values.available_from) unit.available_from = day(String(values.available_from));
      return { ...unit };
    },
  };
  const properties = {
    async bare(landlordId, propertyId) {
      return String(propertyId) === '1' && String(landlordId) === LANDLORD
        ? { id: '1', name: 'Klipfontein Court', city: 'Cape Town' } : null;
    },
    async units(landlordId, propertyId) {
      return String(landlordId) === LANDLORD && String(propertyId) === '1'
        ? state.units.filter((u) => String(u.property_id) === '1').map((u) => ({ ...u })) : [];
    },
    async allUnits(landlordId) {
      return String(landlordId) === LANDLORD ? state.units.map((u) => ({ ...u })) : [];
    },
  };
  const identity = {
    async users(ids) {
      return new Map(ids.map((id) => [String(id), { full_name: seed.names[id] || `Applicant ${id}` }]));
    },
  };
  const svc = new AvailabilityService({ db: { async tx(fn) { return fn(null); } }, blocks, listings, properties, identity });
  return { svc, state };
}

const block = (listingId, startsOn, endsOn, extra = {}) => ({
  listingId, startsOn, endsOn, reason: 'manual', note: '', ...extra,
});

// --------------------------------------------------------------------------- the chain itself

test('next_free chains from max(available_from, today), never from the advertised day alone', () => {
  const cases = [
    { want: TODAY, from: '2026-09-25', blocks: [], why: 'a past promise with nothing in it is free now' },
    { want: '2027-05-05', from: '2027-05-05', blocks: [], why: 'a future promise is kept' },
    { want: TODAY, from: null, blocks: [], why: 'no promise at all still starts at today' },
    { want: '2026-11-06', from: '2026-11-01', blocks: [{ starts_on: '2026-11-01', ends_on: '2026-11-05' }], why: 'inclusive to the 5th, so the 6th is first' },
    { want: TODAY, from: '2026-10-01', blocks: [{ starts_on: '2026-10-20', ends_on: '2026-10-30' }], why: 'a block ahead of today does not touch the answer' },
    { want: '2027-01-06', from: '2026-10-12', blocks: [{ starts_on: '2026-10-12', ends_on: '2026-12-19' }, { starts_on: '2026-12-20', ends_on: '2027-01-05' }], why: 'two adjacent blocks chain as one' },
    { want: '2026-10-13', from: '2026-10-12', blocks: [{ starts_on: '2026-10-12', ends_on: '2026-10-12' }], why: 'a one-day block frees the next day' },
    { want: TODAY, from: '2026-10-12', blocks: [{ starts_on: '2026-11-01', ends_on: '2026-11-30' }], why: 'a whole month ahead is not in the way' },
    { want: TODAY, from: '2026-10-12', blocks: [{ starts_on: '2026-09-01', ends_on: '2026-10-11' }], why: 'yesterday ending at midnight leaves today free' },
    { want: TODAY, from: '2026-10-12', blocks: [{ starts_on: '2026-10-15', ends_on: '2026-10-20' }], why: 'today is free even though the 15th is not' },
    { want: '2027-01-06', from: '2026-10-12', blocks: [{ starts_on: '2026-12-20', ends_on: '2027-01-05' }, { starts_on: '2026-10-12', ends_on: '2026-12-19' }], why: 'the chain does not care what order the rows arrive in' },
    { want: '2026-11-11', from: '2026-10-12', blocks: [{ starts_on: '2026-10-12', ends_on: '2026-11-10' }], why: 'the day after the last block is the answer' },
  ];
  for (const c of cases) {
    assert.equal(AvailabilityService.nextFreeDate(c.from, c.blocks, TODAY), c.want, c.why);
  }
});

test('a chain longer than the guard stops on a date instead of spinning forever', () => {
  const long = [];
  for (let i = 0; i < 120; i++) {
    const start = AvailabilityService.addDays('2026-10-12', i * 7);
    long.push({ starts_on: start, ends_on: AvailabilityService.addDays(start, 6) });
  }
  const out = AvailabilityService.nextFreeDate('2026-10-12', long, TODAY);
  assert.match(out, /^\d{4}-\d{2}-\d{2}$/, 'a well-formed day even when the data is contradictory');
  assert.ok(out > '2026-10-12', 'it moved forward, which is all the guard can promise');
});

test('the invariant holds for every block set: next_free is a free day at or after the promise', () => {
  // A deterministic walk over non-overlapping block sets — the shape the repository refuses to store
  // anything else as. For each, the derived date must be >= max(available_from, today) and uncovered.
  let seed = 20261012;
  const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  for (let trial = 0; trial < 400; trial++) {
    const from = AvailabilityService.addDays(TODAY, Math.floor(rand() * 40) - 20);
    const blocks = [];
    let cursor = AvailabilityService.addDays(TODAY, -30);
    for (let i = 0; i < Math.floor(rand() * 6); i++) {
      cursor = AvailabilityService.addDays(cursor, 1 + Math.floor(rand() * 20));
      const length = 1 + Math.floor(rand() * 25);
      blocks.push({ starts_on: cursor, ends_on: AvailabilityService.addDays(cursor, length - 1) });
      cursor = AvailabilityService.addDays(cursor, length);
    }
    const next = AvailabilityService.nextFreeDate(from, blocks, TODAY);
    const floor = from > TODAY ? from : TODAY;
    assert.ok(next >= from, `next_free ${next} precedes available_from ${from}`);
    assert.ok(next >= TODAY, `next_free ${next} is in the past`);
    assert.equal(AvailabilityService.covering(blocks, next), null, `next_free ${next} is inside a block`);
    // Everything between the floor and the answer is spoken for — it really is the earliest free day.
    for (let d = floor; d < next; d = AvailabilityService.addDays(d, 1)) {
      assert.notEqual(AvailabilityService.covering(blocks, d), null, `${d} was free but the chain skipped it`);
    }
  }
});

// --------------------------------------------------------------------------- window geometry

test('a month window is padded to whole Monday-first weeks and clamped to 92 days', () => {
  const oct = AvailabilityService.window({ month: '2026-10-15', today: TODAY });
  assert.equal(oct.from, '2026-09-28', '1 October 2026 is a Thursday, so the week starts on the Monday');
  assert.equal(oct.to, '2026-11-01', '31 October is a Saturday');
  assert.equal(oct.days.length, 35);
  assert.equal(oct.days[0], oct.from);
  assert.equal(oct.days[oct.days.length - 1], oct.to);
  assert.equal(oct.month, '2026-10-01');
  assert.equal(oct.prev_month, '2026-09-01');
  assert.equal(oct.next_month, '2026-11-01');
  assert.ok(oct.days.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)));

  const wide = AvailabilityService.window({ from: '2026-10-12', to: '2027-10-12', today: TODAY });
  assert.equal(wide.days.length % 7, 0, 'a truncated window drops whole weeks, never half of one');
  assert.equal(wide.days.length, 91, 'the widest window that still fits the 92-day cap');
  assert.equal(wide.from, '2026-10-12', 'Monday');
  assert.equal(wide.to, '2027-01-10');

  const backwards = AvailabilityService.window({ from: '2026-12-01', to: '2026-11-01', today: TODAY });
  assert.equal(backwards.month, TODAY.slice(0, 7) + '-01', 'an impossible range falls back to this month');
  assert.ok(backwards.to > backwards.from);
});

test('weekday() counts Monday as 0 and daySpan() is inclusive', () => {
  assert.equal(AvailabilityService.weekday('2026-10-12'), 0, 'the 12th is a Monday');
  assert.equal(AvailabilityService.weekday('2026-10-18'), 6);
  assert.equal(AvailabilityService.daySpan('2026-10-01', '2026-10-31'), 31);
  assert.equal(AvailabilityService.daySpan('2026-02-01', '2026-02-28'), 28);
  assert.equal(AvailabilityService.daySpan('2026-10-12', '2026-10-12'), 1);
});

// --------------------------------------------------------------------------- what L5 and M4 read

test('lanes gives one lane per unit, blocks removable and application dates painted', async () => {
  const { svc } = world();
  const { grid, lanes } = await svc.lanes(LANDLORD, '1', { month: '2026-12-01' });
  assert.equal(lanes.length, 4);
  assert.deepEqual(lanes.map((l) => l.listing_id), ['7', '8', '9', '10'], 'ids are strings, as every portal API returns them');

  const flat2 = lanes.find((l) => l.listing_id === '8');
  assert.equal(flat2.available_from, '2026-10-01');
  assert.equal(flat2.blocks.length, 2, 'its owner_use block and the accepted move-in');
  const drawn = flat2.blocks.find((b) => b.source === 'application');
  assert.equal(drawn.removable, false, 'an application is not a block: it is decided on L7, not here');
  assert.equal(drawn.id, 'application:9');
  assert.equal(drawn.reason, 'occupied', 'a committed date borrows an existing tint rather than inventing a fifth');
  assert.equal(drawn.label, 'Thandi accepted for 2027-02-01', 'first name only');
  const real = flat2.blocks.find((b) => b.source === 'block');
  assert.equal(real.removable, true);
  assert.equal(real.label, 'owner_use 2026-12-20', 'a block with no note is labelled by its reason and first day');

  const flat1 = lanes.find((l) => l.listing_id === '7');
  assert.equal(flat1.blocks.find((b) => b.source === 'application').reason, 'manual', 'an undecided date is a mark, not a commitment');
  assert.equal(flat1.blocks.find((b) => b.source === 'application').label, 'Demo applied for 2026-11-15');
  assert.equal(flat1.stale_from, '2027-02-01');
  assert.equal(grid.days.length, 35, 'December 2026 is padded to five whole weeks, 30 November to 3 January');

  const api = AvailabilityService.toApiGrid({ property_id: '1', property_name: 'Klipfontein Court' }, grid, lanes);
  assert.equal(api.property_id, '1');
  assert.equal(api.weekday_start, 'monday');
  assert.deepEqual(Object.keys(api).slice(0, 4), ['property_id', 'property_name', 'from', 'to']);
  assert.equal(api.lanes[0].listing_id, '7', 'the same lanes object, not a second shaping of it');
});

test('a single unit read is the same lane the property calendar draws', async () => {
  const { svc } = world();
  const property = (await svc.lanes(LANDLORD, '1', { month: '2026-12-01' })).lanes.find((l) => l.listing_id === '9');
  const single = (await svc.unitLanes(LANDLORD, '9', { month: '2026-12-01' })).lanes[0];
  assert.deepEqual(single, property, 'M4 and L5 must not be two calendars that can disagree');
});

test('an unknown or foreign id is a 404 on every calendar read', async () => {
  const { svc } = world();
  for (const [fn, args] of [
    ['lanes', [OTHER, '1']], ['lanes', [LANDLORD, '77']],
    ['unitLanes', [OTHER, '9']], ['show', [OTHER, '9']], ['show', [LANDLORD, '777']],
  ]) {
    await assert.rejects(() => svc[fn](...args), (err) => err.status === 404 && err.code === 'not_found', `${fn}(${args})`);
  }
});

// --------------------------------------------------------------------------- writing a block

test('a block is refused with one cause each, in the order the calendar explains them', async () => {
  const { svc, state } = world();
  const refusals = [
    ['no range', block('8', '2026-11-05', '2026-11-01'), 400],
    ['already gone', block('8', '2026-01-01', '2026-01-05'), 400],
    ['no dates', { listingId: '8', startsOn: '', endsOn: '', reason: 'manual' }, 400],
    ['an invented reason', block('8', '2026-11-01', '2026-11-02', { reason: 'party' }), 400],
    ['a unit that does not exist', { ...block('8', '2026-11-01', '2026-11-02'), listingId: '99' }, 404],
    ['somebody else’s unit', { ...block('8', '2026-11-01', '2026-11-02'), listingId: '11' }, 404],
  ];
  for (const [why, payload, status] of refusals) {
    await assert.rejects(() => svc.saveBlock(LANDLORD, payload), (err) => {
      assert.equal(err.status, status, why);
      assert.equal(state.blocks.length, 3, `${why} must not leave a row behind`);
      return true;
    }, why);
  }
  // Overlap is checked before applications, so the message names the block the landlord can shorten.
  await assert.rejects(() => svc.saveBlock(LANDLORD, block('9', '2026-11-05', '2026-11-20')), (err) => {
    assert.equal(err.status, 409);
    assert.equal(err.code, 'block_overlaps_existing');
    assert.match(err.message, /renovation from 2026-11-01 to 2026-11-30/);
    assert.deepEqual(err.details, { existing_block_id: '2', starts_on: '2026-11-01', ends_on: '2026-11-30' });
    return true;
  });
  // Flat 1's pending move-in sits inside a range that has no block of its own on those days.
  await assert.rejects(() => svc.saveBlock(LANDLORD, block('9', '2026-12-05', '2026-12-10')), (err) => {
    assert.equal(err.code, 'block_conflicts_application');
    assert.match(err.message, /Demo/, 'first name only, and it says what to do');
    assert.match(err.message, /Decide it first/);
    return true;
  });
  assert.equal(state.blocks.length, 3);
});

test('a legal draw can only move the published promise later, and says so', async () => {
  const { svc, state } = world();
  const saved = await svc.saveBlock(LANDLORD, block('8', '2026-10-12', '2026-10-20', { reason: 'renovation', note: 'Boiler' }));
  assert.equal(saved.advertised_from, '2026-10-01', 'what seekers were reading');
  assert.equal(saved.next_free, '2026-10-21', 'the chain over the new block');
  assert.equal(saved.moved, '2026-10-21');
  assert.equal(state.updates.length, 1, 'the promise was raised once, in the same transaction as the block');
  assert.equal(state.units.find((u) => u.id === '8').available_from.toDateString(), day('2026-10-21').toDateString());

  // A block that sits after the promise changes nothing a seeker sees.
  const later = await svc.saveBlock(LANDLORD, block('8', '2027-03-01', '2027-03-05'));
  assert.equal(later.moved, null, 'free days still exist before it');
  assert.equal(later.next_free, '2026-10-21');
  assert.equal(state.updates.length, 1, 'and the advertised date was not rewritten');
});

test('removing a block never promises a day earlier than seekers are already reading', async () => {
  const { svc, state } = world();
  const saved = await svc.saveBlock(LANDLORD, block('8', '2026-10-12', '2026-10-20'));
  const removed = await svc.removeBlock(LANDLORD, saved.block.id);
  assert.equal(removed.next_free, '2026-10-21', 'the published date stays where the block put it');
  assert.equal(removed.advertised_from, '2026-10-21');
  assert.equal(removed.was_holding_it_back, false);
  assert.equal(removed.date_had_passed, false);
  assert.equal(state.blocks.length, 3, 'the row is gone');

  // The seeded Flat 1 is the other shape: a block the advertised date never caught up with.
  const flat1 = await svc.removeBlock(LANDLORD, '1');
  assert.equal(flat1.was_holding_it_back, true, 'freeing it pulled the derived date down to today');
  assert.equal(flat1.next_free, TODAY);
  assert.equal(flat1.date_had_passed, true, 'and the promise that had gone is what moved, not the block');
  assert.equal(state.updates.at(-1).available_from, TODAY);
});

test('clearing a block that is not yours, or not there, is a 404', async () => {
  const { svc, state } = world();
  await assert.rejects(() => svc.removeBlock(OTHER, '1'), (err) => err.status === 404);
  await assert.rejects(() => svc.removeBlock(LANDLORD, '404'), (err) => err.status === 404);
  assert.equal(state.blocks.length, 3, 'nothing was removed either way');
});

test('publishing pushes the calendar date out and keeps the unit live; with nothing stale it refuses', async () => {
  const { svc, state } = world();
  const published = await svc.publish(LANDLORD, '7');
  assert.equal(published.advertised_from, '2026-10-01');
  assert.equal(published.published, '2027-02-01');
  assert.equal(published.status, 'live', 'raising a promise narrows what seekers see, so it starts no review');
  assert.equal(state.units.find((u) => u.id === '7').available_from.toDateString(), day('2027-02-01').toDateString());

  await assert.rejects(() => svc.publish(LANDLORD, '8'), (err) => {
    assert.equal(err.status, 409);
    assert.equal(err.code, 'nothing_stale');
    return true;
  });
  await assert.rejects(() => svc.publish(OTHER, '7'), (err) => err.status === 404);
});

// --------------------------------------------------------------------------- L4's date field

test('the advertised date field has exactly three outcomes', async () => {
  const { svc } = world();
  assert.deepEqual(await svc.checkAdvertisedDate(LANDLORD, '9', '2026-12-01', { status: 'live' }),
    { ok: true, earlier: false, needs_review: false }, 'the day already promised is not a change');
  assert.deepEqual(await svc.checkAdvertisedDate(LANDLORD, '8', ''), { ok: true },
    'a blank date is the draft path, not this check');
  assert.equal((await svc.checkAdvertisedDate(LANDLORD, '8', '2026-01-01')).code, 'available_from_in_the_past');

  const inside = await svc.checkAdvertisedDate(LANDLORD, '9', '2026-11-15', { status: 'live' });
  assert.equal(inside.ok, false);
  assert.equal(inside.code, 'available_from_conflicts_block');
  assert.equal(inside.block_id, '2');
  assert.match(inside.message, /Clear that block first/);

  const earlierLive = await svc.checkAdvertisedDate(LANDLORD, '9', '2026-10-25', { status: 'live' });
  assert.equal(earlierLive.needs_review, true, 'the one availability edit that goes back for review');
  assert.equal(earlierLive.earlier, true);
  const earlierDraft = await svc.checkAdvertisedDate(LANDLORD, '9', '2026-10-25', { status: 'draft' });
  assert.equal(earlierDraft.needs_review, false, 'a unit nobody has seen yet needs no second look');
  const later = await svc.checkAdvertisedDate(LANDLORD, '9', '2027-01-15', { status: 'live' });
  assert.equal(later.earlier, false);
  assert.equal(later.needs_review, false);
});

test('a neighbour’s unit reads as no data, so the ownership boundary is the write path', async () => {
  const { svc } = world();
  // checkAdvertisedDate is a helper for L4's form, not a gate: it sees no calendar it is not owed.
  assert.equal((await svc.checkAdvertisedDate(OTHER, '9', '2026-11-15')).ok, true);
  // Everything that reads or writes is scoped, and both a guessed id and a real foreign one match.
  for (const [label, run] of [
    ['show of a foreign unit', () => svc.show(OTHER, '9')],
    ['show of no unit', () => svc.show(OTHER, '999999')],
    ['save on a foreign unit', () => svc.saveBlock(LANDLORD, { ...block('8', '2026-11-01', '2026-11-02'), listingId: '11' })],
    ['remove of a foreign block', () => svc.removeBlock(OTHER, '1')],
    ['publish of a foreign unit', () => svc.publish(LANDLORD, '11')],
    ['lanes of a foreign property', () => svc.lanes(OTHER, '2')],
  ]) {
    await assert.rejects(run, (err) => err.status === 404 && err.code === 'not_found', label);
  }
});

test('staleFrom stays quiet about a date that is merely in the past', () => {
  assert.equal(AvailabilityService.staleFrom('2026-09-25', [], TODAY), null, 'free now, so nothing to fix');
  assert.equal(AvailabilityService.staleFrom('2026-10-01', [{ starts_on: '2026-10-01', ends_on: '2027-01-31' }], TODAY), '2027-02-01');
  assert.equal(AvailabilityService.staleFrom('2026-12-01', [{ starts_on: '2026-11-01', ends_on: '2026-11-30' }], TODAY), null,
    'a block that ends before the promise breaks nothing');
  assert.equal(AvailabilityService.staleFrom(null, [], TODAY), null);
});

// ------------------------------------------------------------------ the phone's contract (M4)

/**
 * M4 renders these three JSON bodies verbatim, so each write has to carry the portal's own
 * sentence, not just the raw fields: a phone that retyped "the advertised date stays at …" would
 * be a second implementation of what a block did to a promise.
 */
const apiReq = (over = {}) => {
  const headers = { 'x-requested-with': 'fetch', accept: 'application/json' };
  return {
    user: { id: LANDLORD, role: 'landlord' },
    params: over.params || {},
    query: over.query || {},
    body: over.body || {},
    headers,
    get: (name) => headers[String(name).toLowerCase()] || '',
  };
};

const apiRes = () => {
  const sent = { status: 200, body: null };
  const res = {
    status(code) { sent.status = code; return res; },
    json(payload) { sent.body = payload; return res; },
    render(view, locals) { sent.view = view; Object.assign(sent, locals); return res; },
    redirect(url) { sent.redirect = url; return res; },
  };
  return { sent, res };
};

test('a block write answers with the sentence the landlord needs, in the JSON body the phone reads', async () => {
  const { svc, state } = world();
  const c = new AvailabilityController({ availabilityService: svc });

  // Flat 3 (id 9) promises 2026-12-01 and a February block sits after it, so the promise holds.
  const draw = apiRes();
  await c.saveBlock(apiReq({ params: { id: '9' }, body: { starts_on: '2027-02-01', ends_on: '2027-02-10', reason: 'owner_use', note: '' } }), draw.res);
  assert.equal(draw.sent.status, 201);
  assert.equal(draw.sent.body.moved, null);
  assert.equal(draw.sent.body.advertised_from, '2026-12-01');
  assert.equal(draw.sent.body.message, 'Blocked. The advertised date stays at 2026-12-01.');

  // Room 4 (id 10) is advertised today; a block covering today must move the promise and say so.
  const moved = apiRes();
  await c.saveBlock(apiReq({ params: { id: '10' }, body: { starts_on: TODAY, ends_on: '2026-10-20', reason: 'renovation', note: 'Damp' } }), moved.res);
  assert.equal(moved.sent.body.moved, '2026-10-21');
  assert.equal(moved.sent.body.message, 'Blocked. The unit is now advertised as free from 2026-10-21, not 2026-10-12.');
  assert.equal(state.units.find((u) => u.id === '10').available_from instanceof Date, true, 'the write published through the repository');

  // A refusal keeps the phone honest too: one cause, and the typed values stay put.
  await assert.rejects(
    () => c.saveBlock(apiReq({ params: { id: '10' }, body: { starts_on: TODAY, ends_on: '2026-10-20', reason: 'manual', note: '' } }), apiRes().res),
    (err) => err.status === 409 && err.code === 'block_overlaps_existing',
  );

  const removed = apiRes();
  await c.removeBlock(apiReq({ params: { id: String(moved.sent.body.block.id) } }), removed.res);
  assert.equal(removed.sent.body.next_free, '2026-10-21');
  assert.equal(removed.sent.body.was_holding_it_back, false, 'the promise had already moved, so this delete freed nothing earlier than it');
  assert.equal(removed.sent.body.message, 'Block removed.');

  // Flat 1 (id 7) promises 2026-10-01 while its own occupied block runs to 31 January.
  const published = apiRes();
  await c.publish(apiReq({ params: { id: '7' } }), published.res);
  assert.equal(published.sent.body.published, '2027-02-01');
  assert.equal(published.sent.body.message,
    'Published 2027-02-01. The unit stays live — this narrows what was promised rather than widening it.');
});

test('the unit availability payload is the fields M4 draws: days, one lane, resolved dates', async () => {
  const { svc } = world();
  const c = new AvailabilityController({ availabilityService: svc });
  const { sent, res } = apiRes();
  await c.apiListing(apiReq({ params: { id: '9' }, query: { month: '2026-11' } }), res);
  const body = sent.body;
  assert.equal(body.month, '2026-11-01');
  assert.equal(body.weekday_start, 'monday');
  assert.equal(body.days[0], '2026-10-26', 'the window is padded to whole Monday-first weeks');
  assert.equal(body.days[body.days.length - 1], '2026-12-06', 'and to the last Sunday of the last week');
  assert.equal(body.days.length, 42, '1 November 2026 is a Sunday, so November is a six-week month');
  assert.equal(body.lanes.length, 1);
  const lane = body.lanes[0];
  assert.equal(lane.listing_id, '9');
  assert.equal(lane.next_free, '2026-12-01', 'the November renovation chain is resolved by the service');
  assert.equal(lane.stale_from, null);
  assert.equal(lane.free_now, false);
  assert.equal(lane.blocks.filter((b) => b.source === 'block').every((b) => b.removable), true);
  assert.equal(lane.blocks.filter((b) => b.source === 'application').every((b) => !b.removable), true);
});

test('a block write names the cause when the date that moved is not this block’s doing', async () => {
  const { svc, state } = world();
  const c = new AvailabilityController({ availabilityService: svc });

  // Flat 1 (id 7) advertises 2026-10-01 while its own occupied block reaches 2027-01-31, so the
  // promise is already stale. Any write publishes the resolution that older block made.
  const calendar = apiRes();
  await c.saveBlock(apiReq({
    params: { id: '7' },
    body: { starts_on: '2027-09-01', ends_on: '2027-09-05', reason: 'manual', note: 'Far off' },
  }), calendar.res);
  assert.equal(calendar.sent.status, 201);
  assert.equal(calendar.sent.body.moved, '2027-02-01');
  assert.equal(calendar.sent.body.moved_because, 'calendar', 'the September range is nowhere near February');
  assert.equal(
    calendar.sent.body.message,
    'Blocked. Your calendar already promised 2027-02-01, so the advertised date now says 2027-02-01 instead of 2026-10-01.',
  );

  // Flat 2 (id 8) advertises a day that has simply gone by, with no block covering it. The write
  // refreshes it to today, and neither this range nor an older block is the reason.
  const todayCase = apiRes();
  await c.saveBlock(apiReq({
    params: { id: '8' },
    body: { starts_on: '2027-09-01', ends_on: '2027-09-05', reason: 'manual', note: '' },
  }), todayCase.res);
  assert.equal(todayCase.sent.body.moved, TODAY);
  assert.equal(todayCase.sent.body.moved_because, 'today');
  assert.equal(todayCase.sent.body.message, 'Blocked. 2026-10-01 had already gone by, so seekers now read 2026-10-12 — today.');

  // The branch the landlord expects: this range is what moved the promise (Room 4, id 10, no older blocks).
  const caused = apiRes();
  await c.saveBlock(apiReq({
    params: { id: '10' },
    body: { starts_on: TODAY, ends_on: '2026-10-20', reason: 'renovation', note: '' },
  }), caused.res);
  assert.equal(caused.sent.body.moved_because, 'block');
  assert.equal(caused.sent.body.message, 'Blocked. The unit is now advertised as free from 2026-10-21, not 2026-10-12.');

  // Every cause leaves the same shape on the unit's row: the promise only ever moved later.
  for (const id of ['7', '8', '10']) {
    const unit = state.units.find((u) => u.id === id);
    assert.ok(unit.available_from instanceof Date, `unit ${id} published through the repository`);
  }
});
