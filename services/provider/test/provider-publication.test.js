'use strict';

/**
 * Task #50, provider half: an approved service provider must become findable, and a revoked one must stop being
 * findable, without a second profile row and without a reviewer's approval ever being published as anything other
 * than the five directory fields (`docs/roles-applications-contracts-brief.md` §6, requirements 2, 3, 4, 5, 6, 7).
 *
 * `MaintenanceService` takes every collaborator by constructor, so these run the real method against fakes that
 * implement only the calls it makes. Two of them are load-bearing rather than convenient:
 *   - `profiles.seedProfile` mirrors the SQL's CASE guards exactly, because "the provider's own edits win" is a
 *     property of the UPDATE statement and only a fake that keeps that behaviour can show what the service then
 *     reports as `seeded`;
 *   - `identity.grants` answers in the shape `core/IdentityClient.js` actually returns (ok/records/asked), since
 *     requirement 4's second layer is entirely about the difference between "account says no" and "account did not
 *     answer", which a boolean-shaped fake would flatten into the same thing.
 * The SQL itself is proven against the running database in the local walk (task #56), not here.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { MaintenanceService } = require('../src/services/MaintenanceService');
const { Validators } = require('../src/core/Validators');
const { EventRepo } = require('../src/repositories/EventRepo');
const { HttpError } = require('../src/core/HttpError');

const src = (rel) => fs.readFileSync(path.join(__dirname, '..', 'src', rel), 'utf8');

const CATEGORIES = [
  { id: 4, slug: 'plumbing', name: 'Plumbing' },
  { id: 9, slug: 'electrical', name: 'Electrical work' },
];

const BLANK = {
  user_id: 3, business_name: '', trades: [], service_areas: [], bio: '',
  phone_public: false, available: true, verification: null, created_at: '2026-01-01T00:00:00Z',
};

/**
 * A service wired to fakes. `opts.previous` is the profile row that already exists (null = none yet), and the
 * seed fake reproduces `ProviderRepo.seedProfile`'s fill-only-empty-columns rule on top of it.
 */
function harness(opts = {}) {
  const state = {
    previous: opts.previous === undefined ? null : opts.previous,
    seededWith: null,
    txCalls: 0,
    emitted: [],
    row: null,
    throwOnSeed: opts.throwOnSeed || null,
  };
  const tx = { id: 'tx-1' };
  const profiles = {
    // Reads what the last write left behind, so a second publication in the same test sees a row that exists and
    // the empty-column guards do their work — which is the whole retry story.
    find: async () => state.row || state.previous,
    ensure: async () => state.previous,
    async seedProfile(userId, values) {
      if (state.throwOnSeed) throw state.throwOnSeed;
      const before = { ...BLANK, ...(state.row || state.previous || {}) };
      state.seededWith = values;
      const after = {
        user_id: userId,
        business_name: before.business_name === '' ? String(values.business_name || '') : before.business_name,
        trades: (before.trades || []).length === 0 ? (values.trades || []) : before.trades,
        service_areas: (before.service_areas || []).length === 0 ? (values.service_areas || []) : before.service_areas,
        bio: before.bio === '' ? String(values.bio || '') : before.bio,
        available: (values.available === true || values.available === false) ? values.available : before.available,
        verification: values.verification,
        phone_public: before.phone_public,
        created_at: before.created_at,
      };
      state.row = after;
      return after;
    },
    categories: async () => CATEGORIES,
  };
  const events = { insert: async (target, row) => { state.emitted.push(row); return { id: state.emitted.length }; } };
  const identity = {
    users: async (ids) => new Map(ids.map((id) => [String(id), { full_name: `User ${id}` }])),
    grants: async (ids) => ({ ok: true, records: new Map(), asked: new Set(ids.map(String)), problem: null }),
    displayName: (card, id) => (card && card.full_name) || `User #${id}`,
  };
  const service = new MaintenanceService({
    db: { withTransaction: async (work) => { state.txCalls += 1; return work(tx); } },
    requests: {}, contracts: null, profiles,
    directory: { search: async () => opts.rows || [], totals: async () => ({ providers: 3, verified: 1, available_now: 2 }) },
    events, identity, market: null,
    logger: { info() {}, warn() {}, error() {} },
  });
  return { service, state, identity, profiles };
}

/** The publication body as a caller sends it: profile column names, not application answer names. */
const APPROVED_PROFILE = {
  business_name: 'Sipho Plumbing',
  trades: [4, 9],
  service_areas: ['Claremont', 'Newlands'],
  bio: 'Geysers, leaks, bathroom renovations. Ten years in the southern suburbs.',
  available: true,
};

// ------------------------------------------------------------------ requirement 7

test('the publication allowlist is five keys and nothing else', () => {
  const { values, errors } = Validators.publication({
    business_name: 'Sipho Plumbing',
    trades: [4],
    service_areas: ['Claremont'],
    bio: 'pipes',
    available: true,
    // Everything below is on an application a reviewer read. None of it may reach a public profile.
    contact_name: 'Sipho Dlamini',
    mobile: '0821234567',
    whatsapp_name: 'Sipho',
    id_type: 'sa_id',
    id_last4: '4567',
    company_registration: '2019/123456/07',
    tax_reference: '9876543210',
    insurance: true,
    insurance_ref: 'Discovery 5551212',
    references: [{ name: 'Thandi', phone: '0830000000' }],
  }, CATEGORIES);

  assert.deepEqual(Object.keys(errors), [], 'a profile of legal shapes must not be refused');
  assert.deepEqual(
    Object.keys(values).sort(),
    ['available', 'bio', 'business_name', 'service_areas', 'trades', 'trades_dropped'],
    `only the five publishable columns (plus the drop count) may come back, saw ${Object.keys(values).join(', ')}`,
  );
  for (const leak of ['mobile', 'contact_name', 'id_last4', 'tax_reference', 'company_registration', 'insurance_ref', 'references']) {
    assert.ok(!(leak in values), `${leak} must never appear in a publication payload`);
  }
});

test('a publication payload cannot smuggle a personal field into a profile write', async () => {
  const { service, state } = harness();
  await service.publishProfile(3, {
    verification: 'verified',
    by_staff: 11,
    application_id: 77,
    profile: { ...APPROVED_PROFILE, mobile: '0821234567', id_number: '8001015000087', tax_reference: 'TAX' },
  });
  const sent = state.seededWith;
  assert.deepEqual(
    Object.keys(sent).sort(),
    ['available', 'bio', 'business_name', 'service_areas', 'trades', 'verification'],
    `the repository is handed the six writeable columns only, saw ${Object.keys(sent).join(', ')}`,
  );
  assert.equal(sent.business_name, 'Sipho Plumbing', 'and the name it carries is the one that was typed');
  for (const leak of ['mobile', 'id_number', 'tax_reference', 'contact_name']) {
    assert.ok(!(leak in sent), `${leak} reached the profile write`);
  }
});

// ------------------------------------------------------------------ requirements 2, 3, 5

test('an approval publishes the searchable fields and says which ones it filled', async () => {
  const { service, state } = harness();
  const out = await service.publishProfile(3, {
    verification: 'verified',
    by_staff: 11,
    source: 'ops-approval',
    application_id: 77,
    profile: APPROVED_PROFILE,
  });

  assert.equal(out.ok, true);
  assert.equal(out.created, true, 'no row existed, so this publication created it');
  assert.equal(out.verification, 'verified');
  assert.deepEqual(out.seeded.sort(), ['available', 'bio', 'business_name', 'service_areas', 'trades']);
  assert.deepEqual(out.profile.trade_names, ['Plumbing', 'Electrical work'], 'a host filters on words, not ids');
  assert.equal(state.txCalls, 1, 'one transaction: the flag and the fields must not be separable');
  assert.equal(state.emitted.length, 1, 'one outbox event per publication');
  const event = state.emitted[0];
  assert.equal(event.type, 'provider.profile.published');
  assert.equal(event.actor, 'staff:11', 'a directory entry always names the reviewer behind it');
  assert.equal(event.payload.application_id, 77, 'the approval can be traced to the decision that caused it');
  assert.equal(event.payload.from, null);
  assert.equal(event.payload.to, 'verified');
  assert.equal(event.payload.source, 'ops-approval');
});

test('a field the provider already filled in is never overwritten (requirement 5)', async () => {
  const { service, state } = harness({
    previous: { ...BLANK, business_name: 'Sipho and Sons', bio: 'written by the provider', available: false, verification: 'pending' },
  });
  const out = await service.publishProfile(3, {
    verification: 'verified',
    by_staff: 11,
    profile: { ...APPROVED_PROFILE, available: true },
  });

  assert.equal(state.row.business_name, 'Sipho and Sons', 'their own name wins');
  assert.equal(state.row.bio, 'written by the provider', 'their own words win');
  assert.equal(state.row.available, false, 'and their availability switch is not the reviewer\'s to flip');
  assert.equal(state.row.verification, 'verified', 'the one column an approval does set is the desk state');
  assert.deepEqual(out.seeded.sort(), ['service_areas', 'trades'],
    'only the two columns that were still empty are reported as filled');
  assert.deepEqual(state.seededWith.available, null, 'the service asks for no opinion on availability once a row exists');
  assert.equal(out.previous, 'pending', 'the reviewer sees what the flag used to be');
});

test('a second publication of the same approval lands on the same row (retry is safe)', async () => {
  const { service, state } = harness();
  const first = await service.publishProfile(3, { verification: 'verified', by_staff: 11, profile: APPROVED_PROFILE });
  const again = await service.publishProfile(3, { verification: 'verified', by_staff: 11, profile: APPROVED_PROFILE });

  assert.equal(first.created, true, 'the first pass had to create the row');
  assert.equal(again.created, false, 'the retry found it — one profile per account, requirement 5');
  assert.deepEqual(again.seeded, [], 'and it changed nothing it was not allowed to change');
  assert.equal(state.row.business_name, 'Sipho Plumbing');
  assert.equal(state.row.verification, 'verified', 'the desk state is still what the reviewer asked for');
});

test('a trade retired after the application was submitted is dropped, not refused', () => {
  const { values, errors } = Validators.publication({ trades: [4, 999, '4', 'x'] }, CATEGORIES);
  assert.deepEqual(values.trades, [4], 'unknown ids are dropped');
  assert.equal(values.trades_dropped, 1, 'and the drop is counted so the reviewer can be told');
  assert.deepEqual(Object.keys(errors), [], 'a retired category must not cost somebody the nine that survived');
});

// ------------------------------------------------------------------ requirement 6

test('the publication is a type this service owns, so the outbox can actually publish it', () => {
  assert.ok(EventRepo.OWNED_TYPES.includes('provider.profile.published'),
    'GET /api/events refuses types outside OWNED_TYPES — an unlisted type is a silently undelivered approval');
});

test('a publication refuses before writing when the shape is wrong', async () => {
  const { service, state } = harness();
  await assert.rejects(() => service.publishProfile(3, { by_staff: 11, profile: APPROVED_PROFILE }),
    (err) => err instanceof HttpError && err.status === 422, 'verification is required: no default state to fall back to');
  await assert.rejects(() => service.publishProfile(3, { verification: 'verified', profile: APPROVED_PROFILE }),
    (err) => err instanceof HttpError && err.code === 'bad_staff_id', 'an anonymous publish of a person is not allowed');
  await assert.rejects(() => service.publishProfile(3, { verification: 'verified', by_staff: 11, profile: { business_name: 'x'.repeat(200) } }),
    (err) => err.status === 422, 'an over-long business name is refused, not silently cut by the database');
  assert.equal(state.txCalls, 0, 'and nothing was opened when the shape was wrong');
});

test('a member who does not exist gets a 404 out of a foreign-key failure', async () => {
  const { service } = harness({ throwOnSeed: Object.assign(new Error('violates foreign key'), { code: '23503' }) });
  await assert.rejects(() => service.publishProfile(9_999, { verification: 'verified', by_staff: 11, profile: {} }),
    (err) => err.status === 404, 'this service holds no SELECT grant on account, so the FK is the existence check');
});

// ------------------------------------------------------------------ requirement 4

test('the directory hides a provider whose grant account says is gone, and keeps the ones it cannot check', async () => {
  const rows = [
    { ...BLANK, user_id: 11, business_name: 'Kept: no answer', verification: 'verified' },
    { ...BLANK, user_id: 12, business_name: 'Hidden: revoked', verification: 'verified' },
    { ...BLANK, user_id: 13, business_name: 'Hidden: account suspended', verification: 'verified' },
  ];
  const { service, identity } = harness({ rows });
  identity.grants = async (ids) => ({
    ok: true,
    records: new Map([
      ['12', { provider: false, host: false, suspended: false, capabilities: [] }],
      ['13', { provider: true, host: false, suspended: true, capabilities: ['provider'] }],
      // 11 is deliberately absent from the records: an id account did not answer for is an unknown.
    ]),
    asked: new Set(['11', '12', '13']),
    problem: null,
  });

  const out = await service.listProviders({});
  assert.deepEqual(out.providers.map((p) => p.user_id), [11], 'a revoked grant and a suspended account both leave the list');
  assert.equal(out.totals.hidden_by_grant, 2);
  assert.equal(out.filters.grants, 'checked');
});

test('an identity outage costs a filter, not the providers a host was shown', async () => {
  const { service, identity } = harness({ rows: [{ ...BLANK, user_id: 12, verification: 'verified' }] });
  identity.grants = async () => ({ ok: false, records: new Map(), asked: new Set(), problem: 'account is not answering' });

  const out = await service.listProviders({});
  assert.equal(out.providers.length, 1, '§9.1: an unreachable peer is not a denial');
  assert.equal(out.filters.grants, 'unavailable', 'but the page says the check did not happen');
  assert.equal(out.totals.hidden_by_grant, 0);
});

test('a page whose ids were only partly answered is labelled partial', async () => {
  const { service, identity } = harness({
    rows: [{ ...BLANK, user_id: 21, verification: 'verified' }, { ...BLANK, user_id: 22, verification: 'verified' }],
  });
  identity.grants = async () => ({
    ok: true,
    records: new Map([['22', { provider: false, suspended: false, capabilities: [] }]]),
    asked: new Set(['22']),
    problem: null,
  });

  const out = await service.listProviders({});
  assert.deepEqual(out.providers.map((p) => p.user_id), [21, 22].filter((id) => id !== 22), 'answered no → hidden');
  assert.equal(out.filters.grants, 'partial', 'unanswered → kept, and said so');
});

// ------------------------------------------------------------------ the seam

test('the publication route is internal-only and the controller is bound', () => {
  const router = src('core/Router.js');
  const line = router.split(/\n/).find((l) => l.includes('/publication'));
  assert.ok(line, 'the publication route is registered');
  assert.match(line, /i\(\)/, 'it sits behind requireInternalToken: no cookie desk may publish profiles');
  assert.match(line, /internal\.publishProfile/);
  assert.match(line, /user_id\(\\\\d\+\)/, 'the id is digits only, so a bad path cannot reach the service');

  const controller = src('controllers/InternalController.js');
  assert.match(controller, /'publishProfile'/, 'and it is in the constructor bind list, or the router would 500 on it');
});

test('the grant read asks once per page and reads the answer as capabilities', async () => {
  const calls = [];
  const { IdentityClient } = require('../src/core/IdentityClient');
  const client = new IdentityClient({
    config: {
      internalSecret: 'test-secret',
      accountInternalUrl: 'http://127.0.0.1:1',
      sessionCacheMs: 0,
      identityTimeoutMs: 1000,
      breakerThreshold: 3,
      breakerMs: 1000,
    },
    logger: { info() {}, warn() {}, error() {} },
    fetchImpl: async (url) => {
      calls.push(String(url));
      return fakeResponse(200, {
        users: [
          { id: 12, is_suspended: false, can_provider: false, can_host: true, role: 'provider' },
          { id: 13, is_suspended: true, can_provider: true, can_host: false, role: 'provider' },
        ],
      });
    },
  });

  const out = await client.grants([12, '13', 12, '', 'not-a-number']);
  assert.equal(calls.length, 1, 'one call for a whole page, not one per provider');
  assert.match(calls[0], /ids=12%2C13/, 'the ids travel deduplicated, junk dropped, url-encoded');
  assert.match(calls[0], /per_page=100/, 'and the page size is the batch ceiling, or the answer comes back truncated');
  assert.equal(out.ok, true);
  assert.equal(out.records.get('12').provider, false, 'can_provider false is the revoked case');
  assert.equal(out.records.get('12').host, true, 'and the other desk still stands: roles are additive');
  assert.equal(out.records.get('13').suspended, true);
  assert.deepEqual([...out.asked], ['12', '13']);
});

test('a revoked provider stays hidden even while the legacy role mirror still names this desk', async () => {
  const { IdentityClient } = require('../src/core/IdentityClient');
  // A row can read role:'provider' with can_provider:false — UserRepository::setCapabilities() never touches the
  // word, AuthService::adminSetRole() writes the word without the column, and rows minted before revoke() learned
  // to repoint it still carry the closed desk's word. The directory filter is the surface where that matters
  // (requirement 4), and it must answer from the column.
  const client = grantsClient([
    { id: 21, is_suspended: false, can_provider: false, can_host: true, role: 'provider' },
    { id: 22, is_suspended: false, can_provider: 't', can_host: 'f', role: 'seeker' },
    { id: 23, is_suspended: false, role: 'provider' },
  ]);

  const out = await client.grants([21, 22, 23]);
  assert.equal(out.ok, true);
  assert.equal(out.records.get('21').provider, false, 'a reported column outranks a stale mirror');
  assert.equal(out.records.get('21').host, true, 'and says nothing about the desk they kept');
  assert.equal(out.records.get('22').provider, true, "'t' is how Postgres answers a boolean");
  assert.equal(out.records.get('22').host, false);
  assert.equal(out.records.get('23').provider, true, 'with no columns at all the mirror is all there is');
});

/** An IdentityClient whose internal user read returns fixed rows, for driving `grants()` without a socket. */
function grantsClient(users, calls) {
  const { IdentityClient } = require('../src/core/IdentityClient');
  return new IdentityClient({
    config: {
      internalSecret: 'test-secret',
      accountInternalUrl: 'http://127.0.0.1:1',
      sessionCacheMs: 0,
      identityTimeoutMs: 1000,
      breakerThreshold: 9,
      breakerMs: 1000,
    },
    logger: { info() {}, warn() {}, error() {} },
    fetchImpl: async (url) => {
      if (calls) calls.push(String(url));
      return fakeResponse(200, { users });
    },
  });
}

test('a grant read that cannot be made is reported as unknown, never as a denial', async () => {
  const { IdentityClient } = require('../src/core/IdentityClient');
  const build = (status) => new IdentityClient({
    config: {
      internalSecret: 's', accountInternalUrl: 'http://127.0.0.1:1', sessionCacheMs: 0,
      identityTimeoutMs: 500, breakerThreshold: 9, breakerMs: 1000,
    },
    logger: { info() {}, warn() {}, error() {} },
    fetchImpl: status === 'boom'
      ? async () => { throw new Error('ECONNREFUSED'); }
      : async () => fakeResponse(status, { message: 'nope' }),
  });

  for (const [label, client] of [['down', build('boom')], ['404', build(404)], ['500', build(500)]]) {
    const out = await client.grants([1, 2]);
    assert.equal(out.ok, false, `${label}: the caller must be able to tell this from a refusal`);
    assert.equal(out.records.size, 0);
    assert.equal(out.asked.size, 0, `${label}: nothing was answered, so the directory keeps every row`);
    assert.ok(out.problem, `${label} says why`);
  }
});

/** A fetch-shaped Response with a JSON body, for driving a client without a socket. */
function fakeResponse(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => 'application/json' },
    async text() { return JSON.stringify(body); },
    async json() { return body; },
  };
}

test('the desk state column and the searchable fields are written by one statement', () => {
  const sql = src('repositories/ProviderRepo.js');
  const start = sql.indexOf('async seedProfile(');
  assert.ok(start > 0, 'the seed write exists');
  const body = sql.slice(start, sql.indexOf('\n  }', start));

  // Every published field is guarded on being empty, which is what makes an approval unable to talk over the
  // provider's own desk (requirement 5) and a retry unable to change anything (requirement 6).
  assert.match(body, /business_name = '' THEN \$2::text ELSE business_name END/);
  assert.match(body, /cardinality\(trades\) = 0 THEN \$3::int\[\] ELSE trades END/);
  assert.match(body, /cardinality\(service_areas\) = 0 THEN \$4::text\[\] ELSE service_areas END/);
  assert.match(body, /bio = '' THEN \$5::text ELSE bio END/);
  assert.match(body, /COALESCE\(\$6::boolean, available\)/, 'availability says nothing unless the caller has a tick');
  assert.match(body, /verification\s+= \$7/, 'verification is the one unconditional write: it is what the reviewer decided');
  assert.match(body, /WHERE user_id = \$1/, 'and it is keyed by account id, so no second row can appear for a member');
});
