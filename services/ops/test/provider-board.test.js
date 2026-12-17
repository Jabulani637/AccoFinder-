'use strict';

/**
 * The provider board, as ops runs it (§8's move of staff's `/providers`).
 *
 * Nothing here touches Postgres, a socket or the account schema. `ProviderBoardService` takes its collaborators by
 * constructor — the provider desk, identity, ops' db handle, the notification engine, config, logger — so the whole
 * surface is driven with fakes, which is also the point: the interesting behaviour is what the board says when the
 * two lanes disagree, when the reviewer is not an administrator, and when the desk does not answer.
 *
 * The five cases the brief names are all here: a decision writes the right payload to the desk; a non-admin is
 * refused the decision and allowed the read; an outage is reported as an outage; a row surfaces both the grant and
 * the profile state; and a revoked grant is visible. Around them sit the staff-parity rules (states, filters,
 * `staff.user_admin_log`, attribution, the mail) and the design decision itself — the board must never be able to
 * approve a desk.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { ProviderBoardService } = require('../src/services/ProviderBoardService');
const { ProviderController } = require('../src/controllers/ProviderController');
const { ApplicationQueueService } = require('../src/services/ApplicationQueueService');
const { HttpError } = require('../src/core/HttpError');

const ADMIN = { id: '11', role: 'admin', capabilities: ['staff', 'admin'] };
const STAFF = { id: '5', role: 'staff', capabilities: ['staff'] };
const MANAGER = { id: '7', role: 'manager', capabilities: ['ops'] };

/** A directory row exactly as `GET /internal/providers` returns it (§8.2). */
function profileRow(over = {}) {
  return {
    user_id: 412,
    business_name: 'Sipho Plumbing',
    trades: [3, 7],
    trade_names: ['Plumbing', 'Electrical'],
    service_areas: ['Claremont', 'Newlands'],
    bio: 'Twenty years of geysers and bursts.',
    phone_public: '0821234567',
    available: true,
    verification: 'pending',
    created_at: '2026-11-02T08:00:00Z',
    avg_rating: 4.6,
    rated_jobs: 12,
    confirmed_jobs: 31,
    active_jobs: 2,
    display_name: '',
    ...over,
  };
}

/** The grant lane, as `GET /api/internal/users/:id/applications` answers (`RoleApplicationService::mine`). */
function grantLane(over = {}) {
  return {
    host: { kind: 'host', state: 'not_started', application: null, may_submit: true },
    provider: {
      kind: 'provider',
      state: 'approved',
      application: {
        id: 77,
        status: 'approved',
        decided_at: '2026-11-04T10:00:00Z',
        answers: { business_name: 'Sipho Plumbing', references: 'Naledi, 083 000 0000' },
      },
      may_submit: false,
    },
    ...over,
  };
}

function card(over = {}) {
  return {
    id: '412',
    full_name: 'Sipho Ndlovu',
    email: 'sipho@example.test',
    role: 'provider',
    is_verified: true,
    is_suspended: false,
    capabilities: ['provider'],
    ...over,
  };
}

/**
 * Fakes with the real clients' contracts: a provider desk that answers with a result object and never throws for a
 * peer problem, an identity service that degrades, and a db handle that records every statement it was handed.
 */
function harness(opts = {}) {
  const state = {
    directory: [],
    profileReads: [],
    verifications: [],
    queries: [],
    notifies: [],
    grantReads: [],
    logs: { info: [], warn: [], error: [] },
    rows: opts.rows || [profileRow()],
    deskOk: opts.deskOk !== false,
    deskProblem: opts.deskProblem || null,
    profile: opts.profile === undefined ? profileRow() : opts.profile,
    profileStatus: opts.profileStatus || null,
    grant: opts.grant === undefined ? grantLane() : opts.grant,
    grantThrows: Boolean(opts.grantThrows),
    cards: opts.cards === undefined ? [card()] : opts.cards,
  };

  const provider = {
    async directory(query) {
      state.directory.push(query);
      if (!state.deskOk) return { ok: false, providers: [], totals: null, filters: null, problem: state.deskProblem || 'provider is not answering' };
      const rows = state.rows.map((row) => ({ ...row }));
      return { ok: true, providers: rows, totals: { providers: rows.length }, filters: { grants: 'checked' }, problem: null };
    },
    async verificationProfile(userId) {
      state.profileReads.push(userId);
      if (opts.profileOutage) return { ok: false, status: 0, outage: true, profile: null, problem: 'provider is not answering' };
      if (state.profileStatus === 404) return { ok: false, status: 404, outage: false, profile: null, problem: 'the provider desk has no profile row for this account' };
      if (state.profile === null) return { ok: false, status: 503, outage: true, profile: null, problem: 'provider replied 503' };
      return { ok: true, status: 200, outage: false, profile: { ...state.profile }, problem: null };
    },
    async setVerification(userId, input) {
      state.verifications.push({ userId, ...input });
      if (opts.deskDown) return { ok: false, status: 0, outage: true, provider: null, previous: null, verification: '', problem: 'connect ECONNREFUSED 127.0.0.1:3300' };
      if (opts.refuse) return { ok: false, status: 422, outage: false, provider: null, previous: null, verification: '', problem: 'state must be one of: unverified, pending, verified, suspended' };
      return {
        ok: true, status: 200, outage: false,
        provider: { ...state.profile, user_id: userId, verification: input.state },
        previous: state.profile ? state.profile.verification : null,
        verification: input.state, problem: null,
      };
    },
    // Present so an accidental reach for the *publication* route (which would be a desk approval, not a profile
    // decision) is visible to the "this board never grants a desk" guard below.
    async publishProfile(userId, body, actor) {
      state.published = state.published || [];
      state.published.push({ userId, body, actor });
      return { ok: true, status: 201, created: false, seeded: [], verification: body.verification, problem: null };
    },
    async profile() { return { ok: true, profile: null, problem: null }; },
  };

  const identity = {
    async users(ids) {
      const out = new Map();
      if (opts.cardsDown) return out;
      const wanted = new Set(ids.map(String));
      for (const one of state.cards) {
        if (one && wanted.has(String(one.id))) out.set(String(one.id), { ...one });
      }
      return out;
    },
    async user(id) { return opts.cardsDown ? null : card({ id: String(id) }); },
    async userApplications(userId) {
      state.grantReads.push(String(userId));
      if (state.grantThrows) throw new Error('account did not answer');
      if (state.grant === null) return null;
      return JSON.parse(JSON.stringify(state.grant));
    },
    async applications() { throw new Error('the board must not read the approval queue endpoint'); },
    async decideApplication() { throw new Error('the board must not decide an application'); },
    async admin() { throw new Error('the board must not write an account grant'); },
  };

  const db = {
    async one(sql, params) {
      state.queries.push({ sql, params });
      if (opts.logThrows) throw new Error('acco_service has no INSERT on staff.user_admin_log');
      return { id: 1, at: new Date('2026-12-16T09:00:00Z') };
    },
    async all(sql, params) {
      state.queries.push({ sql, params });
      return opts.history === undefined
        ? [{ id: 4, admin_id: 11, action: 'provider_verified', detail: 'note=checked ID and trades', ok: true, at: new Date('2026-12-01T09:00:00Z') }]
        : opts.history;
    },
  };

  const notify = opts.notify === null ? null : {
    async send(notice) {
      state.notifies.push(notice);
      if (opts.notifyFails) return { ok: false, problem: 'notify replied 503' };
      return { ok: true, notification_id: '99' };
    },
  };

  const config = {
    backOfficeCapabilities: ['staff', 'admin'],
    backOfficeRoles: ['staff', 'admin'],
    adminCapabilities: ['admin'],
    adminRoles: ['admin'],
    portalUrl: 'http://portal.accofinder.test',
    providerUrl: 'http://provider.accofinder.test',
  };
  const logger = {
    info: (m) => state.logs.info.push(String(m)),
    warn: (m) => state.logs.warn.push(String(m)),
    error: (m) => state.logs.error.push(String(m)),
  };

  const board = new ProviderBoardService({ provider, identity, db, logger, config, notify });
  return { board, provider, identity, db, notify, config, logger, state };
}

// ------------------------------------------------------- staff parity on the read

test('the board lists the desk profiles oldest first, with staff\'s state counts', async () => {
  const { board } = harness({
    rows: [
      profileRow({ user_id: 412, verification: 'verified', created_at: '2026-10-01T08:00:00Z' }),
      profileRow({ user_id: 900, business_name: 'Ayanda Gas', verification: 'pending', created_at: '2026-09-01T08:00:00Z' }),
      profileRow({ user_id: 901, business_name: 'Kgotso Tiles', verification: 'unverified', created_at: '2026-11-01T08:00:00Z', available: false }),
    ],
  });
  const page = await board.queue(ADMIN, {});

  assert.deepEqual(page.rows.map((row) => row.user_id), ['900', '412', '901'], 'FIFO, the way staff ordered the queue');
  assert.deepEqual(page.totals, {
    providers: 3, pending: 1, verified: 1, suspended: 0, unverified: 1, available_now: 2,
  }, 'the same totals staff recomputed from the one directory read');
  assert.equal(page.source, 'provider-api');
  assert.equal(page.desk.ok, true);
});

test('the trade, area and text filters travel to the desk; the state filter is applied here', async () => {
  const { board, state } = harness({
    rows: [profileRow({ user_id: 1, verification: 'pending' }), profileRow({ user_id: 2, verification: 'verified' })],
  });
  const page = await board.queue(ADMIN, { verification: 'verified', trade: 'plumbing', area: 'Bellville', q: 'sipho' });

  assert.deepEqual(state.directory[0], { trade: 'plumbing', area: 'Bellville', q: 'sipho' },
    '§8.2 filters on trade/area/q and has no verification parameter');
  assert.deepEqual(page.rows.map((row) => row.user_id), ['2'], 'the states are filtered after one call');
  assert.equal(page.totals.providers, 2, 'and the counts stay for the whole filtered slice, not the tab');
});

test('an unknown filter word is not a filter, and status is accepted as an alias', () => {
  const { board } = harness();
  assert.equal(board.normalise({ verification: 'banana' }).verification, 'all');
  assert.equal(board.normalise({ status: 'suspended' }).verification, 'suspended');
  assert.equal(board.normalise({ verification: 'pending', status: 'verified' }).verification, 'pending',
    'staff\'s parameter name wins over the alias, so an old link cannot change meaning');
  assert.equal(board.normalise({ page: '3x' }).page, 3);
  assert.equal(board.normalise({ page: '-4' }).page, 1);
  assert.equal(board.normalise({ q: 'x'.repeat(300) }).q.length, 120);
});

test('the board pages, and says whether there are older rows', async () => {
  const rows = Array.from({ length: 30 }, (unused, i) => profileRow({
    user_id: 1000 + i,
    created_at: new Date(Date.UTC(2026, 0, i + 1)).toISOString(),
  }));
  const { board } = harness({ rows });
  const first = await board.queue(ADMIN, {});
  assert.equal(first.rows.length, ProviderBoardService.PER_PAGE);
  assert.equal(first.hasOlder, true);
  assert.equal(first.matched, 30);

  const second = await board.queue(ADMIN, { page: 2 });
  assert.equal(second.rows.length, 5);
  assert.equal(second.hasOlder, false);
  assert.equal(second.rows[0].user_id, '1025', 'the same FIFO slice, continued');
});

// ------------------------------------------------------------- the two lanes

test('a row carries its profile state and its desk grant, as two separate answers', async () => {
  const { board } = harness();
  const page = await board.queue(ADMIN, {});
  const row = page.rows[0];

  assert.equal(row.profile.state, 'pending', 'the profile lane is the desk\'s verification column');
  assert.equal(row.profile.word, 'Waiting for a check');
  assert.equal(row.grant.state, 'approved', 'the grant lane is role_application.status, read through identity');
  assert.equal(row.grant.word, ApplicationQueueService.STATUS_WORDS.approved, 'the queue\'s own word, not a second vocabulary');
  assert.equal(row.grant.canProvider, true, 'and account.users.can_provider, from the same identity read');
  assert.equal(row.grant.applicationId, 77, 'traceable to the application that opened the desk');
  assert.equal(row.lane, 'agrees');
  assert.match(row.meaning, /two records in two services/);
  assert.equal(page.grantIssues, 0);
});

test('the grant vocabulary is imported from the approval queue rather than restated', () => {
  assert.equal(ProviderBoardService.GRANT_WORDS, ApplicationQueueService.STATUS_WORDS);
  assert.equal(ProviderBoardService.GRANT_PILL, ApplicationQueueService.STATUS_PILL);
});

test('a revoked grant is visible on the board beside a verified profile', async () => {
  const { board } = harness({
    rows: [profileRow({ verification: 'verified' })],
    grant: grantLane({ provider: { kind: 'provider', state: 'suspended', application: { id: 77, status: 'suspended' }, may_submit: false } }),
    cards: [card({ capabilities: [] })],
  });
  const row = (await board.queue(ADMIN, {})).rows[0];

  assert.equal(row.profile.state, 'verified', 'the profile still says the platform checked it');
  assert.equal(row.grant.state, 'suspended');
  assert.equal(row.grant.open, false);
  assert.equal(row.grant.revoked, true, 'requirement: a desk taken back is visible here, not smoothed over');
  assert.equal(row.grant.canProvider, false);
  assert.equal(row.lane, 'conflict');
  assert.match(row.meaning, /Verification does not open a desk/);
  assert.match(row.meaning, /applications queue/);
});

test('a verified profile with no application at all is a conflict, and says the desk was never granted', async () => {
  const { board } = harness({
    rows: [profileRow({ verification: 'verified' })],
    grant: grantLane({ provider: { kind: 'provider', state: 'not_started', application: null, may_submit: true } }),
    cards: [card({ capabilities: [] })],
  });
  const row = (await board.queue(ADMIN, {})).rows[0];

  assert.equal(row.grant.state, 'not_started');
  assert.equal(row.grant.word, 'Never applied for this desk');
  assert.equal(row.lane, 'conflict');
});

test('a grant the account service cannot answer for is unknown, never "never applied"', async () => {
  const { board, state } = harness({ grant: null });
  const row = (await board.queue(ADMIN, {})).rows[0];

  assert.equal(row.grant.known, false);
  assert.equal(row.grant.state, null);
  assert.match(row.grant.word, /unreadable/);
  assert.equal(row.lane, 'unreadable');
  assert.match(row.meaning, /cannot say whether the desk grant is still open/);
  assert.ok(!/not a statement/.test(row.meaning), 'unknown is not a denial in either direction');

  const thrown = harness({ grantThrows: true });
  const second = (await thrown.board.queue(ADMIN, {})).rows[0];
  assert.equal(second.grant.known, false, 'a throwing identity read degrades the same way');
  assert.equal(second.lane, 'unreadable');
  assert.equal(second.user_id, '412', 'the profile row survives; only its grant is unknown');
  assert.match(thrown.state.logs.warn.join('\n'), /grant read failed user=412/);
});

test('a row keeps the names identity publishes and never a copy of the account', async () => {
  const { board } = harness();
  const row = (await board.queue(ADMIN, {})).rows[0];

  assert.equal(row.display_name, 'Sipho Plumbing', 'staff\'s precedence: business name first');
  assert.equal(row.user_name, 'Sipho Ndlovu');
  assert.equal(row.user_email, 'sipho@example.test');
  assert.deepEqual(row.trade_labels, ['Plumbing', 'Electrical'], 'trade_names, falling back to ids');
  assert.equal(row.account_verified, true);
  assert.equal(row.account_suspended, false);
});

test('a directory row without a name card still renders an account label', async () => {
  const { board } = harness({ rows: [profileRow({ business_name: '' })], cards: [], cardsDown: true });
  const row = (await board.queue(ADMIN, {})).rows[0];

  assert.equal(row.display_name, 'User #412');
  assert.equal(row.user_email, '', 'an unreachable identity costs the email, not the row');
});

// ------------------------------------------------------------- the outage rules

test('a desk that does not answer is reported as an outage, not as an empty queue', async () => {
  const { board, state } = harness({ deskOk: false, deskProblem: 'provider is not answering' });
  const page = await board.queue(ADMIN, { verification: 'pending' });

  assert.equal(page.desk.ok, false);
  assert.equal(page.desk.problem, 'provider is not answering', 'the peer\'s own words reach the page');
  assert.equal(page.outage, true);
  assert.equal(page.rows.length, 0);
  assert.match(page.note, /not a statement that nobody applied/);
  assert.match(page.note, /no verification can be decided/);
  assert.equal(page.source, 'provider-unavailable');
  assert.ok(state.logs.warn.some((l) => l.includes('desk unreadable')));
});

test('the suspended tab says what the desk endpoint cannot show', async () => {
  const { board } = harness({ rows: [] });
  const page = await board.queue(ADMIN, { verification: 'suspended' });

  assert.equal(page.desk.ok, true, 'the desk answered; it just does not list suspended rows');
  assert.equal(page.rows.length, 0);
  assert.match(page.note, /leaves suspended profiles out of its list endpoint/);
});

test('a decision during an outage is refused, logged, and never reads as a change', async () => {
  const { board, state } = harness({ deskDown: true });
  await assert.rejects(
    () => board.decide({ user: ADMIN, userId: '412', decision: 'approve', note: 'checked the deed and the ID' }),
    (err) => {
      assert.ok(err instanceof HttpError);
      assert.equal(err.status, 503);
      assert.equal(err.code, 'provider_unavailable');
      assert.match(err.message, /the profile has not changed/);
      assert.match(err.message, /ECONNREFUSED/);
      return true;
    }
  );

  const logged = state.queries.find((q) => /INSERT/.test(q.sql));
  assert.ok(logged, 'the failed attempt is still in the audit feed');
  assert.equal(logged.params[4], false, 'ok = false is how a refused decision stays readable');
  assert.match(logged.params[3], /ECONNREFUSED/);
  assert.equal(state.notifies.length, 0, 'nobody is told about a decision that did not happen');
  assert.ok(state.logs.error.some((l) => l.includes('FAILED')));
});

test('a desk that refuses a decision answers with its own reason', async () => {
  const { board, state } = harness({ refuse: true });
  await assert.rejects(
    () => board.decide({ user: ADMIN, userId: '412', state: 'verified', note: 'checked everything' }),
    (err) => {
      assert.equal(err.status, 422);
      assert.equal(err.code, 'provider_refused');
      assert.match(err.message, /state must be one of/);
      return true;
    }
  );
  assert.equal(state.queries.filter((q) => /INSERT/.test(q.sql)).length, 1);
});

test('a profile the desk cannot show is an outage, and one it says it has not is a 404', async () => {
  const outage = harness({ profileOutage: true });
  await assert.rejects(() => outage.board.detail(ADMIN, '412'), (err) => err.status === 503 && err.code === 'provider_unavailable');

  const missing = harness({ profileStatus: 404 });
  await assert.rejects(() => missing.board.detail(ADMIN, '412'), (err) => err.status === 404);

  const empty = harness({ profile: null });
  await assert.rejects(() => empty.board.detail(ADMIN, '412'), (err) => err.status === 503,
    'an unreadable payload is not "no such provider"');
});

// --------------------------------------------------------------- the decision

test('verifying a profile posts the state, the note and the reviewer to the desk, and nothing else', async () => {
  const { board, state } = harness();
  const out = await board.decide({ user: ADMIN, userId: '412', decision: 'approve', note: 'Checked ID, qualifications and two references' });

  assert.equal(state.verifications.length, 1);
  const push = state.verifications[0];
  assert.equal(push.userId, '412', 'addressed to the account, not to an application');
  assert.equal(push.state, 'verified');
  assert.equal(push.byStaff, 11, 'every decision is attributable to the reviewing account id');
  assert.equal(push.note, 'Checked ID, qualifications and two references');

  assert.equal(out.state, 'verified');
  assert.equal(out.action, 'provider_verified', 'staff\'s action word, so /audit reads one feed');
  assert.equal(out.previous, 'pending', 'the desk\'s own before-state, for the sentence');
  assert.equal(out.notified, true);
  assert.equal(out.message, 'Sipho Ndlovu marked verified');
  assert.equal(out.source, 'provider-api');
  assert.ok(state.logs.info.some((l) => l === 'provider_decision verified user=412 by=11'));
});

test('the audit line is the statement staff\'s UserAdminRepo wrote, schema-qualified', async () => {
  const { board, state } = harness();
  await board.decide({ user: ADMIN, userId: '412', decision: 'suspend', note: 'Two jobs left unfinished' });

  const insert = state.queries.find((q) => /INSERT/.test(q.sql));
  assert.match(insert.sql, /INSERT INTO staff\.user_admin_log \(admin_id, target_id, action, detail, ok, at\)/);
  assert.match(insert.sql, /VALUES \(\$1, \$2, \$3, \$4, \$5, now\(\)\)/);
  assert.match(insert.sql, /RETURNING id, at/);
  assert.deepEqual(insert.params, [11, '412', 'provider_suspended', 'note=Two jobs left unfinished', true]);
});

test('a broken audit write cannot undo a decision the desk took', async () => {
  const { board, state } = harness({ logThrows: true });
  const out = await board.decide({ user: ADMIN, userId: '412', decision: 'suspend', note: 'Unfinished work' });

  assert.equal(out.ok, true, 'the peer said yes; that is the fact the reviewer needs');
  assert.ok(state.logs.error.some((l) => l.includes('user_admin_log write failed')));
});

test('an approval with nothing recorded is refused before the desk is dialled', async () => {
  const { board, state } = harness();
  await assert.rejects(
    () => board.decide({ user: ADMIN, userId: '412', decision: 'approve', note: '   ' }),
    (err) => err.code === 'note_required' && err.status === 400
  );
  assert.equal(state.verifications.length, 0);
  assert.equal(state.queries.length, 0, 'a refusal of the reviewer\'s own input is not an attempt worth auditing');
});

test('a junk state and a junk account id are both refused, in staff\'s words', async () => {
  const { board, state } = harness();
  await assert.rejects(() => board.decide({ user: ADMIN, userId: '412', state: 'approved' }),
    (err) => err.code === 'bad_state' && /state must be one of pending, verified, unverified, suspended/.test(err.message));
  await assert.rejects(() => board.decide({ user: ADMIN, userId: 'abc', state: 'verified', note: 'x' }),
    (err) => err.code === 'bad_user_id');
  await assert.rejects(() => board.detail(ADMIN, '412;DROP'), (err) => err.code === 'bad_user_id');
  assert.equal(state.verifications.length, 0);
});

test('an ordinary staff member reads the board and cannot decide on it', async () => {
  const { board } = harness();
  const page = await board.queue(STAFF, {});
  assert.equal(page.rows.length, 1, 'the read tier is the whole point of moving it here');
  await (board.detail(STAFF, '412'));

  await assert.rejects(
    () => board.decide({ user: STAFF, userId: '412', decision: 'approve', note: 'looked at it' }),
    (err) => err instanceof HttpError && err.status === 403 && /administrator/i.test(err.message)
  );
  assert.equal(board.mayRead(STAFF), true);
  assert.equal(board.mayDecide(STAFF), false);
});

test('a host session is refused the board entirely, and a role word still counts without capabilities', async () => {
  const { board } = harness();
  await assert.rejects(() => board.queue(MANAGER, {}), (err) => err.status === 403);
  await assert.rejects(() => board.detail(null, '412'), (err) => err.status === 403);
  assert.equal(board.mayRead({ id: '3', role: 'staff' }), true, 'an account service that publishes no list');
  assert.equal(board.mayDecide({ id: '3', role: 'admin' }), true);
  assert.equal(board.mayDecide({ id: '3', role: 'staff' }), false);
});

test('a decision needs a signed-in account id before it can be attributed', async () => {
  const { board, state } = harness();
  await assert.rejects(
    () => board.decide({ user: { role: 'admin', capabilities: ['admin'] }, userId: '412', decision: 'approve', note: 'ok' }),
    (err) => err.status === 403 && /signed-in account/.test(err.message)
  );
  assert.equal(state.verifications.length, 0, 'an unattributable verification is not sent at all');
});

test('the provider hears the verdict on their own desk, and a dropped notice does not fail the decision', async () => {
  const { board, state } = harness();
  await board.decide({ user: ADMIN, userId: '412', decision: 'approve', note: 'checked' });
  assert.deepEqual(state.notifies[0], { recipient: '412', kind: 'provider.verified', link: 'http://provider.accofinder.test/dashboard' });

  state.notifies.length = 0;
  const out = await board.decide({ user: ADMIN, userId: '412', decision: 'suspend', note: 'no-show' });
  assert.equal(state.notifies[0].kind, 'generic');
  assert.equal(state.notifies[0].title, 'Your provider profile is now "suspended"');
  assert.equal(state.notifies[0].body, 'no-show');
  assert.equal(state.notifies[0].link, 'http://provider.accofinder.test/profile');
  assert.equal(out.notified, true);

  const failing = harness({ notifyFails: true });
  const told = await failing.board.decide({ user: ADMIN, userId: '412', decision: 'suspend', note: 'no-show' });
  assert.equal(told.ok, true, 'the profile changed; an undelivered notice is a dropped message');
  assert.equal(told.notified, false);
  assert.match(told.noticeProblem, /notify replied 503/);

  const unwired = harness({ notify: null });
  const quiet = await unwired.board.decide({ user: ADMIN, userId: '412', decision: 'suspend', note: 'no-show' });
  assert.equal(quiet.notified, false);
  assert.match(quiet.noticeProblem, /no notification engine/);
});

test('this board never reaches for a desk grant', async () => {
  const { board, state } = harness();
  await board.queue(ADMIN, {});
  await board.detail(ADMIN, '412');
  await board.decide({ user: ADMIN, userId: '412', decision: 'approve', note: 'checked' });

  assert.equal(state.published, undefined, 'the publication route is a desk approval, not a profile decision');
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'ProviderBoardService.js'), 'utf8');
  for (const forbidden of ['decideApplication', 'identity.admin(', 'setVerified', 'publishProfile', 'INSERT INTO account', 'UPDATE account']) {
    assert.ok(!source.includes(forbidden), `the board reached for ${forbidden}`);
  }
});

// ------------------------------------------------------------------ the detail

test('the detail page carries the profile, the grant and this console\'s own history', async () => {
  const { board, state } = harness();
  const detail = await board.detail(ADMIN, '412');

  assert.equal(detail.provider.user_id, '412');
  assert.equal(detail.provider.profile.state, 'pending');
  assert.equal(detail.grant.state, 'approved');
  assert.equal(detail.application.id, 77, 'the application behind the grant, for its declared references');
  assert.equal(detail.source, 'provider-api');
  assert.deepEqual(state.grantReads, ['412']);
  const history = state.queries.find((q) => /SELECT/.test(q.sql));
  assert.match(history.sql, /FROM staff\.user_admin_log/);
  assert.equal(history.params[1], ProviderBoardService.HISTORY_LIMIT, 'staff showed fifteen lines');
});

test('an unreadable history costs the panel, not the page', async () => {
  const { board, db } = harness();
  db.all = async () => { throw new Error('ops cannot read staff'); };
  const detail = await board.detail(ADMIN, '412');
  assert.deepEqual(detail.history, []);
  assert.equal(detail.provider.user_id, '412');
});

// ----------------------------------------------------------------- the surface

/** A capture-shaped res, because a page renders and a decision redirects. */
function capture() {
  const res = {
    statusCode: 200, rendered: null, redirected: null,
    status(code) { this.statusCode = code; return this; },
    render(view, data) { this.rendered = { view, data }; return this; },
    redirect(code, url) { this.statusCode = code; this.redirected = url; return this; },
    json(body) { this.jsonBody = body; return this; },
    setHeader() { return this; },
    end() { return this; },
  };
  return res;
}

test('the JSON twins report the rows and the desk state together', async () => {
  const { board } = harness();
  const controller = new ProviderController({ providerBoard: board });

  const queue = capture();
  await controller.apiQueue({ user: STAFF, query: {} }, queue);
  assert.equal(queue.jsonBody.ok, true);
  assert.equal(queue.jsonBody.count, 1);
  assert.equal(queue.jsonBody.desk.ok, true);
  assert.equal(queue.jsonBody.providers[0].grant.state, 'approved', 'the grant column is in the payload, not only the HTML');
  assert.equal(queue.jsonBody.providers[0].profile.state, 'pending');
  assert.deepEqual(queue.jsonBody.filters, { verification: 'all', trade: '', area: '', q: '', page: 1 });

  const detail = capture();
  await controller.apiDetail({ user: STAFF, params: { user_id: '412' } }, detail);
  assert.equal(detail.jsonBody.provider.user_id, '412');
  assert.equal(detail.jsonBody.grant.known, true);

  const decided = capture();
  await controller.apiDecide({
    user: ADMIN, params: { user_id: '412' }, body: { decision: 'approve', note: 'checked the ID' }, query: {},
  }, decided);
  assert.equal(decided.jsonBody.ok, true);
  assert.equal(decided.jsonBody.action, 'provider_verified');
  assert.equal(decided.jsonBody.message, 'Sipho Ndlovu marked verified');
});

test('an outage is visible in the JSON payload as an outage, so a client cannot read it as empty', async () => {
  const { board } = harness({ deskOk: false });
  const controller = new ProviderController({ providerBoard: board });
  const res = capture();
  await controller.apiQueue({ user: STAFF, query: {} }, res);

  assert.equal(res.jsonBody.ok, true, 'the request succeeded; the dependency did not');
  assert.equal(res.jsonBody.count, 0);
  assert.equal(res.jsonBody.desk.ok, false);
  assert.match(res.jsonBody.desk.problem, /not answering/);
});

test('a posted decision redirects back to the same filtered board with the desk\'s answer', async () => {
  const { board } = harness();
  const controller = new ProviderController({ providerBoard: board });
  const res = capture();
  await controller.decide({
    user: ADMIN,
    params: { user_id: '412' },
    query: { verification: 'pending', area: 'Bellville' },
    body: { decision: 'approve', note: 'checked the qualifications' },
  }, res);

  assert.equal(res.statusCode, 303, 'a posted decision must survive a refresh');
  assert.ok(res.redirected.startsWith('/admin/providers?verification=pending&area=Bellville&notice='), res.redirected);
  const notice = new URLSearchParams(res.redirected.split('?')[1]).get('notice');
  assert.match(notice, /the provider desk took the profile/);
  assert.match(notice, /The provider has been told/);
});

test('a decision posted from a profile page returns to that profile, still filtered', async () => {
  const { board } = harness();
  const controller = new ProviderController({ providerBoard: board });
  const res = capture();
  await controller.decide({
    user: ADMIN,
    params: { user_id: '412' },
    query: { verification: 'pending' },
    body: { decision: 'suspend', note: 'no-show twice', from: 'detail' },
  }, res);

  assert.ok(res.redirected.startsWith('/admin/providers/412?verification=pending&'), res.redirected);
  const notice = new URLSearchParams(res.redirected.split('?')[1]).get('notice');
  assert.match(notice, /directory no longer lists this profile/, 'a suspension must not read like a publication');
});

test('a refused decision comes back to the page with the reason, and an outage comes back to the board', async () => {
  const refused = harness();
  const controller = new ProviderController({ providerBoard: refused.board });
  const res = capture();
  await controller.decide({ user: STAFF, params: { user_id: '412' }, query: {}, body: { decision: 'approve', note: 'ok' } }, res);
  assert.equal(res.statusCode, 403);
  assert.equal(res.rendered.view, 'forbidden');

  const down = harness({ deskDown: true });
  const downController = new ProviderController({ providerBoard: down.board });
  const second = capture();
  await downController.decide({
    user: ADMIN, params: { user_id: '412' }, query: { verification: 'pending' }, body: { decision: 'approve', note: 'ok' },
  }, second);
  assert.equal(second.statusCode, 503);
  assert.equal(second.rendered.view, 'providers', 'the reviewer stays on the board that says the desk is down');
  assert.match(second.rendered.data.error, /did not take the decision/);
  assert.equal(second.rendered.data.result.rows.length, 1, 'a failed decision must not empty the board');
  assert.equal(second.rendered.data.result.desk.ok, true,
    'the list read still answered here — the outage is the decision, and the error line says so');

  const blind = harness({ deskOk: false, deskDown: true });
  const blindController = new ProviderController({ providerBoard: blind.board });
  const third = capture();
  await blindController.decide({
    user: ADMIN, params: { user_id: '412' }, query: {}, body: { decision: 'approve', note: 'ok' },
  }, third);
  assert.equal(third.rendered.data.result.desk.ok, false, 'a desk that will not answer at all reads as an outage');
  assert.equal(third.rendered.data.result.outage, true);
  assert.match(third.rendered.data.result.note, /not a statement/);
});

test('a note-less approval re-renders the board with the sentence the service used', async () => {
  const { board } = harness();
  const controller = new ProviderController({ providerBoard: board });
  const res = capture();
  await controller.decide({ user: ADMIN, params: { user_id: '412' }, query: {}, body: { decision: 'approve' } }, res);

  assert.equal(res.statusCode, 400);
  assert.equal(res.rendered.view, 'providers');
  assert.match(res.rendered.data.error, /Record what was checked/);
});

// ---------------------------------------------------------------- the template

function view() {
  return fs.readFileSync(path.join(__dirname, '..', 'src', 'views', 'providers.ejs'), 'utf8');
}

test('the template is an ops page: ops partials, ops routes, no staff URLs', () => {
  const ejs = view();
  assert.match(ejs, /include\('partials\/header'\)/);
  assert.match(ejs, /include\('partials\/footer'\)/);
  assert.ok(!ejs.includes("include('partials/tabs'"), 'ops has no tabs partial');
  for (const staffUrl of ['"/providers', "'/providers", '/api/provider-queue', '/api/providers', 'href="/audit"', 'href="/maintenance"']) {
    assert.ok(!ejs.includes(staffUrl), `the view still points at staff's ${staffUrl}`);
  }
  assert.match(ejs, /\/admin\/providers\/<%= row\.user_id %>/);
  assert.match(ejs, /action="<%= verifyUrl\(row\.user_id\) %>"/);
  assert.match(ejs, /function verifyUrl|const verifyUrl = .*\/admin\/providers\//s);
});

test('the template prints both lanes and the filters that produced them', () => {
  const ejs = view();
  assert.match(ejs, /Desk grant \(applications\)/);
  assert.match(ejs, /Profile \(this board\)/);
  assert.match(ejs, /role_application\.status/);
  assert.match(ejs, /provider_profile\.verification/);
  assert.match(ejs, /\/admin\/applications/);
  assert.match(ejs, /provider desk is not answering/, 'the outage banner is part of the page, not an afterthought');
  assert.match(ejs, /name="verification"/, 'the state filter survives a search');
  assert.match(ejs, /name="trade"/);
  assert.match(ejs, /name="area"/);
  assert.match(ejs, /carry\(\)/, 'every link and form re-attaches the live query');
  assert.match(ejs, /only an AccoFinder administrator/i);
});

test('the board template offers no way to grant a desk', () => {
  const ejs = String(view());
  for (const forbidden of ['/decide"', 'action="/admin/applications', 'name="action"', 'name="grant', 'set-role']) {
    assert.ok(!ejs.includes(forbidden), `the board offers ${forbidden}`);
  }
  // Every posted verb on this page is a profile state. `account.users.can_provider` is named on the page — the brief
  // requires the grant column to be *shown* — but nothing on it is ever a field a form submits.
  assert.deepEqual([...ejs.matchAll(/name="decision" value="([a-z_]+)"/g)].map((m) => m[1]).sort(),
    ['approve', 'pending', 'reset', 'suspend'], 'the four staff decisions, and nothing else is postable');
  assert.match(ejs, /name="state" value="<%= state %>"/, 'the profile page posts a profile state, never a grant');
  assert.ok(!/name="[^"]*(can_provider|verified|role)[^"]*"/.test(ejs), 'no input writes an account column');
  assert.match(ejs, /account\.users\.can_provider/, 'the grant column is named, so a reviewer knows the source');
  assert.match(ejs, /It does not grant, approve or close the desk/);
});
