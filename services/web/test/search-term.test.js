'use strict';

/**
 * The search box promises "places, people, suburbs" — this pins the three answers.
 *
 * Places/suburbs are SQL: the term is matched against title, description, street address and
 * the suburb column, all as bound parameters. People is an id question: names live in account
 * (CONTRACTS §1), so ListingService resolves the landlord ids first and the SQL filters on
 * them. No web test opens a connection; a WHERE clause is a model question, and the fixture
 * loader is the same filter in memory.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const SearchQuery = require('../src/models/SearchQuery');
const ListingRepository = require('../src/repositories/ListingRepository');
const FixtureLoader = require('../src/services/FixtureLoader');
const ListingService = require('../src/services/ListingService');

const repo = new ListingRepository({ db: null, logger: null });

test('a typed term searches places, suburbs and the street, all bound', () => {
  const { sql, params } = repo.buildWhere(new SearchQuery({ q: 'Woodstock' }));
  assert.deepEqual(params[0], ['live'], 'status is still $1');
  assert.equal(params.length, 5, 'one pattern per text column, no landlord list');
  for (const n of [2, 3, 4, 5]) assert.equal(params[n - 1], '%Woodstock%', `$${n} is the pattern`);
  assert.match(sql, /l\.title ILIKE \$2/);
  assert.match(sql, /l\.description ILIKE \$3/);
  assert.match(sql, /ul\.address ILIKE \$4/);
  assert.match(sql, /ul\.suburb ILIKE \$5/, 'the suburb column is its own match, not an address accident');
  assert.ok(!sql.includes('?'), 'every placeholder is a $n before the SQL is assembled');
});

test('a term that matched a landlord name also filters on the resolved ids', () => {
  const query = new SearchQuery({ q: 'Demo Landlord' });
  query.landlordIds = [3];
  const { sql, params } = repo.buildWhere(query);
  assert.equal(params.length, 6);
  assert.deepEqual(params[5], [3], 'the ids are one bound array parameter');
  assert.match(sql, /l\.landlord_id = ANY\(\$6::bigint\[\]\)/);
});

test('a wildcard typed into the box stays a wildcard', () => {
  const { params } = repo.buildWhere(new SearchQuery({ q: '100%' }));
  assert.equal(params[1], '%100\\%%', 'the percent is escaped, not a LIKE operator');
});

test('the fixture filter answers the same three kinds', () => {
  const fixtures = new FixtureLoader({
    fixturesDir: path.join(__dirname, '..', 'fixtures'),
    enabled: true,
  });
  const ids = (q) => fixtures.filter(new SearchQuery({ q })).rows.map((r) => Number(r.id));
  assert.deepEqual(ids('Observatory'), ids('observatory'), 'matching is case-insensitive');
  assert.ok(ids('Nomsa').length > 0, 'a landlord name finds that landlord\'s places in the demo data');
});

test('ListingService asks the directory once and hands the ids to the query', async () => {
  const seen = [];
  let asked = null;
  const service = new ListingService({
    listingRepo: {
      paginate: async (query) => {
        seen.push(query);
        return { rows: [], total: 0, minRent: null, maxRent: null };
      },
    },
    userRepo: {
      findByIds: async () => [],
      searchLandlordIds: async (term) => { asked = term; return [3]; },
    },
    fixtureLoader: { enabled: false },
    logger: null,
  });

  const search = new SearchQuery({ q: 'Demo' });
  await service.paginate(search);
  assert.equal(asked, 'Demo');
  assert.deepEqual(seen[0].landlordIds, [3], 'the repository sees the resolved ids');

  const again = new SearchQuery({ city: 'Cape Town' });
  await service.paginate(again);
  assert.equal(asked, 'Demo', 'no term, no directory hop');
  assert.deepEqual(seen[1].landlordIds, [], 'and no landlord clause');
});

test('a directory outage leaves the text half of the search standing', async () => {
  const service = new ListingService({
    listingRepo: { paginate: async () => ({ rows: [], total: 0, minRent: null, maxRent: null }) },
    userRepo: {
      findByIds: async () => [],
      searchLandlordIds: async () => { throw new Error('identity down'); },
    },
    fixtureLoader: { enabled: false },
    logger: null,
  });
  const search = new SearchQuery({ q: 'Woodstock' });
  await service.paginate(search);
  assert.deepEqual(search.landlordIds, []);
  assert.equal(search.term, 'Woodstock');
});
