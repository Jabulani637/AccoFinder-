'use strict';

/**
 * The seeker's availability filter (landlord package P2 — the change that makes the landlord's
 * calendar mean something outside the portal).
 *
 * `?available=YYYY-MM-DD` means "this place is free ON that day", which is two facts, not one: the
 * advertised date has arrived, and nothing the landlord blocked covers the day. Both halves are
 * checked in SQL here. What they are checked *against* — the portal's JS chain, the same fixture,
 * the same database — is tools/availability-parity-check.js, because that needs Postgres and this
 * suite does not: no web test has ever opened a connection, and the shape of a WHERE clause is a
 * model question, not a data one.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SearchQuery = require('../src/models/SearchQuery');
const ListingRepository = require('../src/repositories/ListingRepository');

const repo = new ListingRepository({ db: null, logger: null });

test('a day is a day: shaped, real, and nothing else survives', () => {
  const accepted = ['2026-11-15', '2026-01-01', '2027-12-31'];
  for (const value of accepted) {
    assert.equal(new SearchQuery({ available: value }).available, value, value);
  }
  const refused = [
    ['', 'nothing typed is no filter'],
    ['15/11/2026', 'a local spelling is not a calendar key'],
    ['2026-11-5', 'an unpadded day is not one either'],
    ['2026-02-30', 'matches the shape but is not a day'],
    ['2026-13-01', 'there is no month 13'],
    ['1999-01-01', 'before the platform existed'],
    ['2105-01-01', 'or a century ahead'],
    ['2026-11-15T09:00:00', 'a timestamp is not a date'],
    ['2026-11-15 OR 1=1', 'and it never reaches SQL as text'],
    ['%25', 'a percent is just a percent'],
    [null, 'null'],
    [undefined, 'undefined'],
  ];
  for (const [value, why] of refused) {
    assert.equal(new SearchQuery({ available: value }).available, null, why);
  }
  // An array from the query string is the first value, like every other param.
  assert.equal(new SearchQuery({ available: ['2026-11-15', '2026-11-16'] }).available, '2026-11-15');
  assert.equal(SearchQuery.dayLabel('2026-11-15'), '15 Nov 2026');
});

test('the filter becomes one bound parameter, used four times, and keeps $1 for the statuses', () => {
  const { sql, params } = repo.buildWhere(new SearchQuery({ available: '2026-11-15' }));
  assert.equal(params.length, 2, 'statuses and the day');
  assert.deepEqual(params[0], ['live']);
  assert.equal(params[1], '2026-11-15');
  assert.match(sql, /l\.available_from <= \$2::date/);
  assert.match(sql, /l\.available_to IS NULL OR l\.available_to >= \$2::date/, 'a place that stops being let before that day is not free on it');
  assert.match(sql, /NOT EXISTS \(SELECT 1 FROM listings\.listing_block b/);
  assert.match(sql, /b\.starts_on <= \$2::date/);
  assert.match(sql, /b\.ends_on >= \$2::date/);
  assert.ok(!sql.includes('?'), 'every placeholder is a $n before the SQL is assembled');
  assert.equal((sql.match(/\$2::date/g) || []).length, 4, 'one value, four comparisons, no re-binding');
});

test('a search without the day pays nothing for the calendar', () => {
  const { sql, params } = repo.buildWhere(new SearchQuery({ city: 'Cape Town', max: 8000 }));
  assert.doesNotMatch(sql, /listing_block/, 'no EXISTS subquery on a search nobody narrowed by date');
  assert.deepEqual(params, [['live'], 'Cape Town', 8000]);
  assert.match(sql, /lower\(ul\.city\) = lower\(\$2\)/);
  assert.match(sql, /l\.rent_zar <= \$3/);
});

test('the day sits with the other filters without disturbing their numbering', () => {
  const query = new SearchQuery({
    available: '2026-12-01', type: 'flat', city: 'Cape Town', min: 4000, max: 9000, lease: 12, capacity: 2, rooms: 2,
  });
  const { sql, params } = repo.buildWhere(query);
  assert.equal(params.length, 9, 'statuses, types, city, min, max, lease, capacity, rooms, then the day');
  // Every $n in the SQL must exist in the params, or the query throws at bind time.
  for (const match of sql.matchAll(/\$(\d+)/g)) {
    assert.ok(Number(match[1]) <= params.length, `\$${match[1]} has no parameter`);
    assert.ok(Number(match[1]) >= 1, 'placeholders are one-based');
  }
  assert.equal(params.at(-1), '2026-12-01', 'the day is the last push, after the other filters');
  assert.match(sql, /l\.available_from <= \$9::date/);
});

test('a hand-typed date that is not a day is dropped, not refused, and the rest of the search stands', async () => {
  const query = new SearchQuery({ available: 'next friday', city: 'Cape Town' });
  assert.equal(query.available, null);
  assert.equal(query.city, 'Cape Town');
  const { sql, params } = repo.buildWhere(query);
  assert.doesNotMatch(sql, /listing_block/);
  assert.deepEqual(params, [['live'], 'Cape Town']);
});

test('the day survives the round trip through links, the heading, and a recent-search token', () => {
  const query = new SearchQuery({ available: '2026-11-15', city: 'Observatory', max: 7000 });
  assert.equal(query.hasFilters, true);
  assert.deepEqual(query.asParams({ page: 1 }), {
    cat: '', type: '', q: '', city: 'Observatory', min: null, max: 7000, lease: null,
    capacity: null, rooms: null, available: '2026-11-15', taken: '', near: '', radius: '', place: '',
    sort: '', page: 1,
  });
  assert.match(query.heading, /free on 15 Nov 2026/);
  assert.match(query.describe(), /free on 15 Nov 2026/);
  assert.equal(JSON.parse(new SearchQuery(query.asParams()).token()).available, '2026-11-15',
    'the same query comes back out of a saved search');
  const bare = new SearchQuery({});
  assert.equal(bare.hasFilters, false, 'an empty search is not a filtered one');
  assert.equal(bare.available, null);
});

test('clearing the day is a link, not a checkbox, so it has to be able to say "no day"', () => {
  const query = new SearchQuery({ available: '2026-11-15' });
  const cleared = query.asParams({ available: '', page: undefined });
  assert.equal(cleared.available, '', 'the empty string is what SearchQuery.day reads as nothing');
  assert.equal(new SearchQuery(cleared).available, null);
});

test('the Find rail carries the control, so a seeker can set the day without typing a URL', () => {
  const view = fs.readFileSync(path.join(__dirname, '..', 'views', 'search.ejs'), 'utf8');
  assert.match(view, /name="available"/, 'a GET form field named the way the model reads it');
  assert.match(view, /type="date"/);
  assert.match(view, /value="<%= s\.available \|\| '' %>"|value="<%= s\.available \? .*/,
    'the typed day stays on screen, as every other filter does');
  assert.match(view, /cf-hint/, 'and it says what the day means, because "free on" is not obvious');
});
