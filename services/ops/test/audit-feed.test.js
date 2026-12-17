'use strict';

/**
 * The audit log on the Operations desk (project task #67).
 *
 * No Postgres, no sockets, no peer HTTP: `AuditFeedService` takes its two repositories and the identity client by
 * constructor, so everything below runs on fakes. What is worth proving about a *move* is not what the SQL does —
 * that is `repositories/ReviewRepo.js` and `repositories/AdminLogRepo.js`, already tested — but that the page shows
 * the same rows it showed on staff's desk, that both halves stay attributable, that one dead feed cannot masquerade
 * as an empty log, and that the read is the only thing this surface can do.
 *
 * The cases: both feeds land on one page (1-3); a refusal is still a row and reads as a refusal (4-5); the page
 * arithmetic (6-9); the filters are either real words or gone (10-14); failure isolation (15-18); names, with the
 * account number as the floor (19-21); the JSON twin (22-23); the dashboard split (24-25); and the door, the view
 * and the SQL-free shape of the surface (26-30).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { AuditFeedService } = require('../src/services/AuditFeedService');
const { AuditController } = require('../src/controllers/AuditController');
const { ViewHelpers } = require('../src/core/ViewHelpers');
const { HttpError } = require('../src/core/HttpError');

// ------------------------------------------------------------------------------ fixtures

/** The account every test is signed in as: back office, and an administrator besides. */
const ADMIN = { id: 11, role: 'admin' };
/** A reviewer on the board tier — reads the log, decides nothing. */
const READER = { id: 12, role: 'staff' };

function decisionRow(over = {}) {
  return {
    id: 1,
    listing_id: 44,
    reviewer_id: 11,
    decision: 'approve',
    reason: 'Approved by staff review',
    at: '2026-12-15T09:00:00.000Z',
    snapshot_title: 'Garden flat in Claremont',
    snapshot_status: 'submitted',
    snapshot_city: 'Cape Town',
    snapshot_rent: '9500',
    snapshot_landlord_id: '77',
    ...over,
  };
}

function actionRow(over = {}) {
  return {
    id: 9,
    admin_id: 11,
    target_id: 12,
    action: 'suspend',
    detail: 'reason=chargeback path=admin',
    ok: true,
    at: '2026-12-15T10:30:00.000Z',
    ...over,
  };
}

function fakeReviews(opts = {}) {
  const state = { feedCalls: [], countCalls: [], rows: opts.rows || [], total: opts.total === undefined ? 0 : opts.total };
  return {
    state,
    async feed(params) {
      state.feedCalls.push(params);
      if (opts.feedThrows) throw new Error('review_log is unreachable');
      return state.rows;
    },
    async feedCount(params) {
      state.countCalls.push(params);
      if (opts.countThrows) throw new Error('review_log count refused');
      return state.total;
    },
  };
}

function fakeAdminLog(opts = {}) {
  const state = {
    feedCalls: [],
    countCalls: [],
    splitCalls: 0,
    rows: opts.rows || [],
    total: opts.total === undefined ? 0 : opts.total,
    split: opts.split || { total: 3, suspensions: 1, reinstatements: 1, verification_changes: 1, refused: 1 },
  };
  return {
    state,
    async feed(params) {
      state.feedCalls.push(params);
      if (opts.feedThrows) throw new Error('user_admin_log is unreachable');
      return state.rows;
    },
    async feedCount(params) {
      state.countCalls.push(params);
      if (opts.countThrows) throw new Error('user_admin_log count refused');
      return state.total;
    },
    async todaySplit() {
      state.splitCalls += 1;
      if (opts.splitThrows) throw new Error('user_admin_log count refused');
      return state.split;
    },
  };
}

function fakeIdentity(opts = {}) {
  const cards = new Map([
    ['11', { id: '11', full_name: 'Admine van Riebeeck', role: 'admin' }],
    ['12', { id: '12', full_name: 'Sipho Ndlovu', role: 'staff' }],
    ['77', { id: '77', full_name: 'Naledi Dlamini', role: 'landlord' }],
    ...(opts.cards || []),
  ]);
  const state = { asked: [] };
  return {
    state,
    async users(ids) {
      state.asked.push((ids || []).map(String));
      if (opts.throws) throw new Error('the account service is not answering');
      const out = new Map();
      for (const id of ids || []) if (cards.has(String(id))) out.set(String(id), cards.get(String(id)));
      return out;
    },
  };
}

function fakeLogger() {
  const logs = { info: [], warn: [], error: [] };
  return {
    logs,
    info: (m) => logs.info.push(String(m)),
    warn: (m) => logs.warn.push(String(m)),
    error: (m) => logs.error.push(String(m)),
    debug: () => {},
  };
}

function harness(opts = {}) {
  const logger = fakeLogger();
  const reviews = opts.reviews || fakeReviews(opts.reviews === null ? {} : {
    rows: opts.decisionRows || [decisionRow()],
    total: opts.decisionTotal === undefined ? 1 : opts.decisionTotal,
  });
  const adminLog = opts.adminLog || fakeAdminLog({
    rows: opts.actionRows || [actionRow()],
    total: opts.actionTotal === undefined ? 1 : opts.actionTotal,
  });
  const identity = opts.identity === null ? null : (opts.identity || fakeIdentity());
  const service = new AuditFeedService({ adminLog, reviews, identity, logger });
  return { service, reviews, adminLog, identity, logger };
}

/** A capture-shaped res, so the view name and every local can be asserted. */
function capture() {
  return {
    statusCode: null,
    rendered: null,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    render(view, data) { this.rendered = { view, data }; return this; },
    json(body) { this.payload = body; return this; },
  };
}

const views = path.join(__dirname, '..', 'src', 'views');
const renderConfig = { accountUrl: 'http://account.accofinder.test' };

// ------------------------------------------------------------------ both feeds, one page

test('one page carries both feeds: a listing decision and a register action', async () => {
  const { service } = harness();
  const page = await service.feed({});

  assert.equal(page.decisions.length, 1, 'staff.review_log is here');
  assert.equal(page.actions.length, 1, 'staff.user_admin_log is here, on the same screen');
  assert.equal(page.decisions[0].listing_id, 44);
  assert.equal(page.actions[0].action, 'suspend');
  assert.equal(page.total, 2, 'the combined entry count is what the footer quotes');
});

test('a decision row keeps the snapshot keys staff\'s table gave it, plus the two names', async () => {
  const { service } = harness();
  const [row] = (await service.feed({})).decisions;

  for (const key of ['id', 'listing_id', 'reviewer_id', 'decision', 'reason', 'at', 'snapshot_title',
    'snapshot_status', 'snapshot_city', 'snapshot_rent', 'snapshot_landlord_id']) {
    assert.ok(key in row, `${key} is what the moved page binds, so it must survive the port`);
  }
  assert.equal(row.snapshot_title, 'Garden flat in Claremont');
  assert.equal(row.snapshot_landlord_id, '77');
  assert.equal(row.reviewer_name, 'Admine van Riebeeck', 'named from identity, not from a join');
  assert.equal(row.landlord_name, 'Naledi Dlamini');
});

test('a register row is attributable to the admin who wrote it and the member it was done to', async () => {
  const { service } = harness();
  const [row] = (await service.feed({})).actions;

  assert.equal(row.admin_name, 'Admine van Riebeeck');
  assert.equal(row.target_name, 'Sipho Ndlovu');
  assert.equal(row.admin_id, 11, 'the number stays under the name — a name can be renamed, an id cannot');
  assert.equal(row.target_id, 12);
});

// ------------------------------------------------------------------------ refused writes

test('a refused register write still appears, and reads as refused', async () => {
  const { service } = harness({
    actionRows: [
      actionRow({ id: 20, ok: false, detail: 'forbidden: only an administrator may suspend' }),
      actionRow({ id: 21, ok: true, action: 'verify' }),
    ],
    actionTotal: 2,
  });
  const page = await service.feed({});

  assert.equal(page.actions.length, 2, 'a refusal is a fact about the platform, so it is not filtered out');
  const refused = page.actions.find((row) => row.action === 'suspend');
  assert.equal(refused.ok, false);
  assert.match(refused.detail, /only an administrator/);
  assert.equal(page.actions.find((row) => row.action === 'verify').ok, true);
});

test('an ok flag that arrives as a string is still read as a refusal', async () => {
  const { service } = harness({ actionRows: [actionRow({ ok: 'false' })] });
  const [row] = (await service.feed({})).actions;
  assert.equal(row.ok, false, 'a truthy string must not turn "refused" into "done" on the page');

  const { service: svc2 } = harness({ actionRows: [actionRow({ ok: 'true' })] });
  assert.equal((await svc2.feed({})).actions[0].ok, true);
});

// ------------------------------------------------------------------------- the arithmetic

test('pages come from the longer feed, so neither half can be turned past its own end', async () => {
  const { service, reviews, adminLog } = harness({ decisionTotal: 60, actionTotal: 5 });
  const page = await service.feed({});
  assert.equal(page.pages, 3, 'ceil(60/25) — the register has one page and the log has three');
  assert.equal(reviews.state.feedCalls[0].limit, 25, 'staff\'s page asked for 25 rows per feed');
  assert.equal(adminLog.state.feedCalls[0].limit, 25, 'both halves, at the same size');
});

test('page 2 offsets both feeds by one page size', async () => {
  const { service, reviews, adminLog } = harness({ decisionTotal: 60, actionTotal: 60 });
  const page = await service.feed({ page: '2' });
  assert.equal(page.page, 2);
  assert.equal(reviews.state.feedCalls[0].offset, 25);
  assert.equal(adminLog.state.feedCalls[0].offset, 25, 'the same window over both tables');
});

test('a page past the end is clamped and re-read, not rendered as two empty tables', async () => {
  const { service, reviews } = harness({ decisionTotal: 30, actionTotal: 2 });
  const page = await service.feed({ page: '9999' });
  assert.equal(page.pages, 2);
  assert.equal(page.page, 2, 'the link a rolled-off page pointed at lands somewhere real');
  assert.equal(reviews.state.feedCalls[0].offset, 25, 'and the rows fetched are the clamped page\'s, not page 9999\'s');
});

test('a nonsense page number is the first page, and an empty log is still one page', async () => {
  const { service, reviews } = harness({ decisionTotal: 0, actionTotal: 0 });
  const page = await service.feed({ page: '-4' });
  assert.equal(page.page, 1);
  assert.equal(page.pages, 1, 'zero rows is page 1 of 1, never page 1 of 0');
  assert.equal(reviews.state.feedCalls[0].offset, 0);

  const { service: s2, reviews: r2 } = harness({ decisionTotal: 10, actionTotal: 10 });
  assert.equal((await s2.feed({ page: 'nonsense' })).page, 1);
  assert.equal(r2.state.feedCalls[0].offset, 0);
});

test('a row count is clamped to what the log will answer, the way staff clamped it', async () => {
  const { service, reviews } = harness();
  await service.feed({ limit: '9999' });
  assert.equal(reviews.state.feedCalls[0].limit, 200, 'the ceiling staff\'s services held to');
  await service.feed({ limit: '0' });
  assert.equal(reviews.state.feedCalls[1].limit, 25, 'a page size that is not a number falls back to the page default');
});

// ---------------------------------------------------------------------------- the filters

test('an unknown decision word is dropped rather than passed to SQL', async () => {
  const { service, reviews } = harness();
  const page = await service.feed({ decision: 'delete-everything' });
  assert.deepEqual(reviews.state.feedCalls[0], { limit: 25, offset: 0, decision: null, reviewerId: null });
  assert.deepEqual(reviews.state.countCalls[0], { decision: null, reviewerId: null });
  assert.equal(page.filter.decision, '', 'the view is told no filter was applied, so it does not claim one was');
});

test('an unknown action word is dropped rather than passed to SQL', async () => {
  const { service, adminLog } = harness();
  const page = await service.feed({ action: 'delete' });
  assert.deepEqual(adminLog.state.feedCalls[0], { limit: 25, offset: 0, action: null, adminId: null });
  assert.equal(page.filter.action, '');
});

test('a real filter reaches the feed and its count alike', async () => {
  const { service, reviews, adminLog } = harness();
  const page = await service.feed({ decision: 'Reject', action: 'SUSPEND' });
  assert.deepEqual(reviews.state.feedCalls[0], { limit: 25, offset: 0, decision: 'reject', reviewerId: null });
  assert.deepEqual(reviews.state.countCalls[0], { decision: 'reject', reviewerId: null },
    'a count without the filter would print a total the rows below it cannot add up to');
  assert.deepEqual(adminLog.state.feedCalls[0], { limit: 25, offset: 0, action: 'suspend', adminId: null });
  assert.equal(page.filter.decision, 'reject');
  assert.equal(page.filter.action, 'suspend');
});

test('"all" means no filter, not a row whose decision is literally called all', async () => {
  const { service, reviews } = harness();
  const page = await service.feed({ decision: 'all', action: 'all' });
  assert.equal(reviews.state.feedCalls[0].decision, null);
  assert.equal(page.filter.decision, '');
});

test('the who filter is an account number or nothing at all', async () => {
  const { service, reviews, adminLog } = harness();
  const page = await service.feed({ who: '11' });
  assert.equal(reviews.state.feedCalls[0].reviewerId, '11', 'reviewer_id in the moderation log');
  assert.equal(adminLog.state.feedCalls[0].adminId, '11', 'admin_id in the register log');
  assert.equal(page.filter.who, '11');

  const junk = await service.feed({ who: '11 OR 1=1' });
  assert.equal(junk.filter.who, '', 'anything that is not digits never gets near a parameter');
  assert.equal(reviews.state.feedCalls[1].reviewerId, null);
});

// ------------------------------------------------------------------ failure isolation

test('a dead decision feed leaves the register feed on the page, and says so', async () => {
  const reviews = fakeReviews({ rows: [decisionRow()], total: 1, countThrows: true, feedThrows: true });
  const { service, logger } = harness({ reviews });
  const page = await service.feed({});

  assert.deepEqual(page.decisions, [], 'the half that is down is empty');
  assert.equal(page.actions.length, 1, 'the half that is up is still shown');
  assert.equal(page.filter.counts.actions, 1);
  assert.equal(page.filter.problems.length, 1, 'one honest note about the one dead read, not two');
  assert.match(page.filter.problems[0], /listing decisions \(count\): review_log count refused/);
  assert.ok(logger.logs.warn.some((l) => /audit listing decisions count read failed/.test(l)), 'and it is in the log');
});

test('a decision feed whose rows fail after a good count still leaves the total visible', async () => {
  const reviews = fakeReviews({ total: 40, feedThrows: true });
  const { service } = harness({ reviews });
  const page = await service.feed({});
  assert.equal(page.filter.counts.decisions, 40);
  assert.deepEqual(page.decisions, []);
  assert.match(page.filter.problems.join(' '), /listing decisions \(rows\)/);
  assert.equal(page.pages, 2, 'the count is real, so the page chrome is too');
});

test('two dead feeds are an error, not an empty audit log', async () => {
  const reviews = fakeReviews({ countThrows: true, feedThrows: true });
  const adminLog = fakeAdminLog({ countThrows: true, feedThrows: true });
  const { service } = harness({ reviews, adminLog });

  await assert.rejects(() => service.feed({}), (err) => err instanceof HttpError
    && err.status === 502 && err.code === 'audit_unavailable'
    && err.details.problems.length === 2,
  'the platform did not do nothing; this desk could not read what it did');
});

test('a surface with no repository wired degrades one feed at a time and names the gap', async () => {
  const service = new AuditFeedService({ adminLog: fakeAdminLog({ rows: [actionRow()], total: 1 }), reviews: null, identity: fakeIdentity(), logger: fakeLogger() });
  const page = await service.feed({});
  assert.equal(page.actions.length, 1);
  assert.deepEqual(page.decisions, []);
  assert.match(page.filter.problems.join(' '), /no repository is wired/);
});

// ---------------------------------------------------------------------------- the names

test('an identity service that is down costs names, never rows', async () => {
  const { service } = harness({ identity: fakeIdentity({ throws: true }) });
  const page = await service.feed({});

  assert.equal(page.decisions.length, 1, 'the page still opens');
  assert.equal(page.actions.length, 1);
  assert.equal(page.decisions[0].reviewer_name, '#11', 'and the row is still attributable, by number');
  assert.equal(page.actions[0].admin_name, '#11');
  assert.equal(page.actions[0].target_name, '#12');
});

test('an account the register no longer has is shown as its number, not as a blank', async () => {
  const { service } = harness({ decisionRows: [decisionRow({ reviewer_id: 900 })] });
  const [row] = (await service.feed({})).decisions;
  assert.equal(row.reviewer_name, '#900');
});

test('the name ask is one batch of unique ids, because the identity client resolves one card per id', async () => {
  const identity = fakeIdentity();
  const { service } = harness({
    identity,
    decisionRows: [decisionRow(), decisionRow({ id: 2, reviewer_id: 11, snapshot_landlord_id: '77' })],
    decisionTotal: 2,
    actionRows: [actionRow(), actionRow({ id: 10, admin_id: 11, target_id: 12 })],
    actionTotal: 2,
  });
  await service.feed({});
  assert.deepEqual(identity.state.asked[0].sort(), ['11', '12', '77'],
    'four rows written by one reviewer over two members ask for three cards');
});

test('an id that is absent in the table reads as a dash rather than as "#undefined"', async () => {
  const { service } = harness({ decisionRows: [decisionRow({ reviewer_id: null })] });
  const [row] = (await service.feed({})).decisions;
  assert.equal(row.reviewer_name, '—');
});

// --------------------------------------------------------------------------- the JSON twin

test('the JSON twin answers with the rows the page renders', async () => {
  const { service } = harness({ decisionTotal: 3, decisionRows: [decisionRow(), decisionRow({ id: 2 }), decisionRow({ id: 3 })] });
  const page = await service.feed({});
  const json = await service.api({});

  assert.deepEqual(json.decisions.map((r) => r.id), page.decisions.map((r) => r.id));
  assert.deepEqual(json.actions.map((r) => r.id), page.actions.map((r) => r.id));
  assert.equal(json.total, page.total);
  assert.deepEqual(Object.keys(json).sort(), Object.keys(page).sort(),
    'one shape for both routes, so a consumer and a reviewer cannot be looking at different answers');
});

test('the JSON twin keeps staff\'s larger default page and the same ceiling', async () => {
  const { service, reviews, adminLog } = harness();
  await service.api({});
  assert.equal(reviews.state.feedCalls[0].limit, 50, 'staff\'s /api/audit asked the service for its 50-row default');
  assert.equal(adminLog.state.feedCalls[0].limit, 50);
  assert.equal((await service.api({ limit: '7' })).filter.perPage, 7, 'an explicit size still wins, both ways');
});

// --------------------------------------------------------------------- the dashboard split

test('today() reuses the register split and adds the decision half, labelled with its scope', async () => {
  const { service, adminLog } = harness({ decisionTotal: 128 });
  const out = await service.today();

  assert.equal(adminLog.state.splitCalls, 1, 'the number since midnight comes from AdminLogRepo, not a new query');
  assert.deepEqual(out.register, { total: 3, suspensions: 1, reinstatements: 1, verification_changes: 1, refused: 1 });
  assert.equal(out.decisions.logged, 128);
  assert.equal(out.decisions.scope, 'all_time',
    'ReviewRepo.feedCount has no day predicate, so the dashboard is told what it is being shown');
});

test('today() cannot be brought down by one dead table', async () => {
  const { service, logger } = harness({ adminLog: fakeAdminLog({ splitThrows: true }), reviews: fakeReviews({ total: 9 }) });
  const out = await service.today();
  assert.equal(out.decisions.logged, 9);
  assert.deepEqual(out.register, {
    total: 0, suspensions: 0, reinstatements: 0, verification_changes: 0, refused: 0,
  });
  assert.equal(out.problems.length, 1);
  assert.ok(logger.logs.warn.length, 'and the failure is in the desk log');
});

// -------------------------------------------------------------------------------- the door

test('the controller renders admin-audit with the two feeds, the user and the board-tier locals', async () => {
  const { service } = harness();
  const controller = new AuditController({ audit: service });
  const res = capture();
  await controller.index({ user: READER, query: { decision: 'reject' } }, res);

  assert.equal(res.rendered.view, 'admin-audit');
  const locals = res.rendered.data;
  assert.equal(locals.title, 'Audit log');
  assert.equal(locals.user, READER);
  assert.equal(locals.active, 'audit');
  assert.equal(locals.adminId, 12, 'the page offers "only my entries", so it needs the signed-in id');
  assert.ok(Array.isArray(locals.decisions) && Array.isArray(locals.actions), 'both feeds are locals');
  assert.equal(locals.filter.decision, 'reject', 'and the filter that was applied comes back with them');
});

test('the JSON route answers ok plus the same body the page got', async () => {
  const { service } = harness();
  const controller = new AuditController({ audit: service });
  const res = capture();
  await controller.api({ user: ADMIN, query: {} }, res);

  assert.equal(res.payload.ok, true);
  assert.deepEqual(res.payload.decisions.map((r) => r.id), [1]);
  assert.deepEqual(res.payload.actions.map((r) => r.id), [9]);
  assert.equal(res.payload.page, 1);
});

test('a missing session id cannot crash the page', async () => {
  const { service } = harness();
  const controller = new AuditController({ audit: service });
  const res = capture();
  await controller.index({ user: null, query: {} }, res);
  assert.equal(res.rendered.data.adminId, null, 'req.user && req.user.id, exactly as the locals spec says');
});

// ---------------------------------------------------------------- the shape of the surface

test('this surface reads the two tables and touches nothing else', async () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'services', 'AuditFeedService.js'), 'utf8');
  assert.doesNotMatch(source, /INSERT|UPDATE\s|DELETE\s|CREATE\s|ALTER\s|DROP\s/i,
    'the audit page writes nothing — no new table, no rename, no migration in this phase');
  assert.doesNotMatch(source, /SET\s+search_path/i);
  assert.match(source, /adminLog\.feed|registerFilter/, 'the register half goes through AdminLogRepo');
  assert.match(source, /reviews\.feed|decisionFilter/, 'the moderation half through ReviewRepo');
  assert.doesNotMatch(source, /staff\.events|eventFeed|X-Internal-Token/i,
    'the §3.4 outbox tail stays on staff — consumers are still dialling that desk for it');
});

test('the register and moderation reads are the repositories\' own, not a copy of their SQL', async () => {
  const { service, reviews, adminLog } = harness();
  await service.feed({});
  assert.deepEqual(reviews.state.countCalls[0], { decision: null, reviewerId: null });
  assert.deepEqual(adminLog.state.countCalls[0], { action: null, adminId: null });
  assert.equal(reviews.state.feedCalls.length, 1, 'one rows read per feed — no N+1 over the page');
  assert.equal(adminLog.state.feedCalls.length, 1);
});

// -------------------------------------------------------------------------------- the view

test('the page is built on ops\'s own partials and vocabulary', () => {
  const view = fs.readFileSync(path.join(views, 'admin-audit.ejs'), 'utf8');
  assert.match(view, /include\('partials\/header', \{ title, user, active: 'audit' \}\)/);
  assert.match(view, /include\('partials\/footer'\)/);
  assert.doesNotMatch(view, /partials\/tabs/, 'ops has no tabs partial to include');
  for (const forbidden of ['cf-tabs', 'cf-search', 'cf-cap-cell', 'cf-admin-actions', 'cf-warn-text',
    'data-confirm', 'data-post', 'data-href', 'is-clickable', 'cf-chip-bad']) {
    assert.ok(!view.includes(forbidden), `${forbidden} is not defined on this host`);
  }
  assert.doesNotMatch(view, /href="\/audit|href="\/review"|href="\/users"/, 'no staff-desk URL survives in the page');
  assert.doesNotMatch(view, /api\/events/, 'the outbox is not this desk\'s business, and the page says nothing about it');
  assert.match(view, /staff\.review_log/, 'the page names the tables it is reading');
  assert.match(view, /staff\.user_admin_log/);
});

test('the page renders, names who acted, and shows a refusal as a refusal', async () => {
  const ejs = require('ejs');
  const { service } = harness({
    decisionRows: [decisionRow({ decision: 'reject', reason: 'Photos show a different flat.' })],
    decisionTotal: 1,
    actionRows: [actionRow({ ok: false, detail: 'forbidden: only an administrator may suspend' })],
    actionTotal: 1,
  });
  const controller = new AuditController({ audit: service });
  const res = capture();
  await controller.index({ user: ADMIN, query: { decision: 'reject' } }, res);
  const html = await ejs.renderFile(path.join(views, 'admin-audit.ejs'),
    { fmt: new ViewHelpers(renderConfig), config: renderConfig, ...res.rendered.data });

  assert.match(html, /Admine van Riebeeck/, 'the reviewer is named');
  assert.match(html, /Sipho Ndlovu/, 'so is the member the register acted on');
  assert.match(html, /cf-status-rejected">refused/, 'and the refused suspension is marked refused');
  assert.match(html, /Photos show a different flat/, 'the reason travels with the decision');
  assert.match(html, /href="\/admin\/review\/44"/, 'a decision links to the queue on this desk');
  assert.match(html, /href="\/admin\/users\/12"/, 'and a register row to the member it changed');
  assert.match(html, /name="decision"[\s\S]*<option value="reject" selected>/, 'the open filter comes back checked');
  assert.doesNotMatch(html, /undefined|NaN/, 'nothing on the page is a local that was never passed');
});

test('a filtered page 2 still links back with the filter that was open', async () => {
  const ejs = require('ejs');
  const { service } = harness({ decisionTotal: 60, actionTotal: 30 });
  const controller = new AuditController({ audit: service });
  const res = capture();
  await controller.index({ user: ADMIN, query: { page: '2', action: 'suspend' } }, res);
  const html = await ejs.renderFile(path.join(views, 'admin-audit.ejs'),
    { fmt: new ViewHelpers(renderConfig), config: renderConfig, ...res.rendered.data });

  assert.match(html, /href="\/admin\/audit\?action=suspend&amp;limit=25">/,
    'previous keeps the open filter, and page 1 needs no page parameter');
  assert.match(html, /href="\/admin\/audit\?action=suspend&amp;limit=25&amp;page=3"/, 'and so does next');
  assert.match(html, /page 2 of 3/);
  assert.doesNotMatch(html, /undefined|NaN/);
});

test('an empty log renders two explanations instead of two blank tables', async () => {
  const ejs = require('ejs');
  const { service } = harness({ decisionRows: [], decisionTotal: 0, actionRows: [], actionTotal: 0 });
  const controller = new AuditController({ audit: service });
  const res = capture();
  await controller.index({ user: ADMIN, query: {} }, res);
  const html = await ejs.renderFile(path.join(views, 'admin-audit.ejs'),
    { fmt: new ViewHelpers(renderConfig), config: renderConfig, ...res.rendered.data });

  assert.match(html, /cf-empty/, 'both tables fall back to their empty state');
  assert.match(html, /No listing decisions logged yet/);
  assert.match(html, /Nothing has been done to an account from the register yet/);
  assert.doesNotMatch(html, /undefined|NaN/);
});

test('a partial failure renders the note and the surviving feed', async () => {
  const ejs = require('ejs');
  const { service } = harness({ reviews: fakeReviews({ countThrows: true, feedThrows: true }) });
  const controller = new AuditController({ audit: service });
  const res = capture();
  await controller.index({ user: ADMIN, query: {} }, res);
  const html = await ejs.renderFile(path.join(views, 'admin-audit.ejs'),
    { fmt: new ViewHelpers(renderConfig), config: renderConfig, ...res.rendered.data });

  assert.match(html, /role="alert"/, 'the page says part of it is missing');
  assert.match(html, /review_log count refused/);
  assert.match(html, /Sipho Ndlovu/, 'while the half that answered stays on screen');
  assert.match(html, /unreadable/);
  assert.doesNotMatch(html, /undefined|NaN/);
});
