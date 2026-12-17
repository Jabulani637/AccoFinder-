'use strict';

/**
 * The staff user boundary (docs/CONTRACTS.md §4).
 *
 * People are members of the account service, not of this portal's database. Every read of
 * a user therefore goes over HTTP to `GET /api/internal/users[/:id]` with X-Internal-Token,
 * and no query in this service may name the `account` schema — the shape below is what the
 * identity service chose to publish, and a staff deployment cannot widen it by asking the
 * database directly. These tests hold that line: one scans the source, the rest drive the
 * gateway against a stub identity service.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Config } = require('../src/core/Config');
const { IdentityClient } = require('../src/core/IdentityClient');
const { UserDirectory } = require('../src/gateways/UserDirectory');

const SRC = path.join(__dirname, '..', 'src');

function jsFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return jsFiles(full);
    return entry.name.endsWith('.js') ? [full] : [];
  });
}

/** The §4 record as account answers it: toStaffRecord(), nothing more. */
function staffJson(id = 7) {
  return {
    id,
    full_name: 'Nomsa Dlamini',
    email: `user${id}@accofinder.test`,
    role: 'landlord',
    // toStaffRecord() merges toSessionArray(), and the session array carries the grant list since roles brief §3.
    // Keeping it here is what makes the next test meaningful: the word and the grant are free to disagree.
    capabilities: ['host'],
    is_verified: true,
    is_suspended: false,
    phone: null,
    avatar_seed: 'abc123',
    created_at: '2026-10-10 18:53:47.159909+00',
    last_login_at: null,
  };
}

function stubIdentity(overrides = {}) {
  const calls = [];
  return {
    calls,
    async search(opts) {
      calls.push({ method: 'search', opts });
      // What the real client hands back: rows already mapped through staffRecord().
      return { users: [IdentityClient.staffRecord(staffJson())], total: 1, source: 'api' };
    },
    async user(id) {
      calls.push({ method: 'user', id });
      return IdentityClient.staffRecord(staffJson(Number(id)));
    },
    ...overrides,
  };
}

test('nothing in services/staff queries the account schema', () => {
  const offenders = jsFiles(SRC).flatMap((file) => {
    const text = fs.readFileSync(file, 'utf8');
    const found = text.match(/\b(?:from|join|update|delete\s+from|insert\s+into)\s+account\.\w+/gi);
    return (found || []).map((sql) => `${path.relative(SRC, file)} → ${sql}`);
  });
  assert.deepEqual(offenders, [], 'a direct read of account.* would bypass the identity service\'s permissions');
});

test('the transitional user bridge is gone, and the gateway takes no database', () => {
  assert.equal(fs.existsSync(path.join(SRC, 'legacy', 'LegacyUserSource.js')), false,
    'LegacyUserSource existed only until account shipped §4 GET /api/internal/users, which it has');
  const directory = new UserDirectory({ identity: stubIdentity() });
  assert.equal(directory.mode, 'api');
  assert.equal(directory.db, undefined, 'a user row cannot have a database behind it');
});

test('a directory page is stamped account-api and its filters reach the identity service', async () => {
  const identity = stubIdentity();
  const out = await new UserDirectory({ identity })
    .search({ q: 'nomsa', role: 'landlord', verified: 'yes', suspended: '', page: 2, perPage: 10 });
  assert.equal(out.source, 'account-api');
  assert.deepEqual(out.users.map((row) => row.source), ['account-api']);
  // `capability` travels with the six filters this gateway knows (#59). It is present and blank here because the
  // caller asked for a label, not a desk; the register skips a blank exactly as it skips a blank `role`.
  assert.deepEqual(identity.calls[0].opts,
    { q: 'nomsa', role: 'landlord', capability: '', verified: 'yes', suspended: '', page: 2, perPage: 10 });
});

test('a desk filter is forwarded rather than applied to the rows that happen to arrive', async () => {
  // The directory has to answer "who may host" for the whole register, not for one page of it — which is why the
  // staff add-form and the sign-up panel ask with `capability` and this gateway does not touch the rows.
  let asked = null;
  const identity = stubIdentity({
    search: async (opts) => {
      asked = opts;
      return {
        users: [{ id: 9, full_name: 'Nomsa', role: 'seeker', capabilities: ['host'] }],
        total: 41,
        source: 'api',
      };
    },
  });
  const directory = new UserDirectory({ identity });
  const out = await directory.search({ capability: 'host', perPage: 100 });
  assert.equal(asked.capability, 'host');
  assert.equal(out.total, 41, 'the count is the register\'s, so a filtered page cannot shrink it');
  assert.equal(out.users.length, 1, 'and the rows are passed through untouched');
});

test('the recent-signups panel asks for a desk or a label, never both by default', async () => {
  const identity = stubIdentity();
  await new UserDirectory({ identity }).recent({ capability: 'host', limit: 5 });
  assert.deepEqual(identity.calls[0].opts,
    { q: '', role: '', capability: 'host', verified: '', suspended: '', page: 1, perPage: 5 },
    'the callers in AccommodationService and DashboardService pass capability, so `role` stays blank');
});

test('an account that has no directory answers 503 — it never answers "no users"', async () => {
  const directory = new UserDirectory({ identity: stubIdentity({ search: async () => null }) });
  await assert.rejects(directory.search({}), (err) => {
    assert.equal(err.status, 503);
    assert.match(err.message, /account service exposes no user directory/);
    return true;
  });
});

test('an unreachable account fails the page instead of falling back to a query', async () => {
  const down = new Error('connect ECONNREFUSED 127.0.0.1:8000');
  down.code = 'identity_unavailable';
  const directory = new UserDirectory({ identity: stubIdentity({ search: async () => { throw down; } }) });
  await assert.rejects(directory.search({}), (err) => {
    assert.equal(err, down, '§9.1: the peer problem is reported as the peer problem');
    return true;
  });
  assert.equal((await new UserDirectory({ identity: stubIdentity({ user: async () => null }) }).find('9')), null);
});

test('CF_USER_SOURCE cannot put a database back on the identity path', () => {
  const bare = new Config({ rootDir: fs.mkdtempSync(path.join(os.tmpdir(), 'acco-staff-boundary-')) });
  assert.equal(bare.userSource, 'api');
  process.env.CF_USER_SOURCE = 'db';
  try {
    assert.equal(new Config({ rootDir: bare.rootDir }).userSource, 'api',
      'one environment line must not be able to reopen a direct read of identities');
  } finally {
    delete process.env.CF_USER_SOURCE;
  }
});

test('the staff record carries exactly the §4 field list', () => {
  const record = IdentityClient.staffRecord({ ...staffJson(), password_hash: 'nope', city: 'Cape Town' });
  assert.deepEqual(Object.keys(record).sort(), [
    'avatar_seed', 'capabilities', 'created_at', 'email', 'full_name', 'id', 'is_suspended', 'is_verified',
    'last_login_at', 'phone', 'role', 'source',
  ]);
  assert.equal(record.id, '7');
  assert.equal(record.phone, '', 'account answers null for "never supplied"');
  assert.equal(record.is_verified, true);
  assert.equal(record.source, 'account-api');
  assert.deepEqual(record.capabilities, ['host'], 'the grants travel with the row, they are not inferred from `role`');
  assert.equal(record.role, 'landlord', 'the mirror is kept for compatibility, and it does not overwrite the grants');
  assert.equal(record.city, undefined, 'a field the identity service does not publish stays absent');
  assert.equal(record.password_hash, undefined);
  assert.equal(IdentityClient.staffRecord(null), null);
});

test('a single lookup and a directory row map the same way', async () => {
  const directory = new UserDirectory({ identity: stubIdentity() });
  const one = await directory.find('7');
  const [page] = (await directory.search({})).users;
  assert.deepEqual({ ...one, created_at: 'x' }, { ...page, created_at: 'x' });
});
