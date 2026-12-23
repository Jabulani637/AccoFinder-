'use strict';

/**
 * The staff register and its per-desk gate (ops brief §3, docs/ops-stage-3-staff-register.md).
 *
 * No socket and no database: `StaffRegisterService` takes its two repositories, its identity client, its config and
 * its logger, so the whole desk — including the question every route asks — is driven with fakes. That is the point.
 * The gate is a *decision function*, and the interesting cases are not SQL failures, they are the five places where
 * an obviously reasonable rule is wrong:
 *
 *   1. **`off` asks nothing.** The shipped default must cost zero reads and change zero answers.
 *   2. **Owner-tier never consults the register**, so the permanent account cannot be locked out by a table it is
 *      not in — and a seat cannot buy a verb the tier owns.
 *   3. **"No seat row" is an exemption, not a refusal** (§6), which is exactly why the gate must not read the
 *      *live-seat* query: an `ended` row filtered out of that read looks identical to an account that was never
 *      hired, and the exemption would hand a departed employee back every desk their identity role opens. The case
 *      below named "an ended seat is not the no-seat exemption" is the one that regression; it was found driving
 *      the live console, and `gate()` reads `byUserId` rather than `seatFor` because of it.
 *   4. **A seat may read its own card and nothing else** in the `people` desk — the one page that tells a person
 *      what they were granted, and why the desk they expected is closed.
 *   5. **Nothing here promotes anybody**: an owner-only verb refuses before a token is compared, an administrator
 *      cannot invite their own mailbox, the permanent account cannot hold a seat, and every one of those refusals
 *      is audited with `ok = false` so the attempt survives the page that showed it.
 *
 * The write methods are tested on what they *attempt* against the repository and what they hand the audit table,
 * because that pair is the record an operator reads afterwards. The rendered sentences are asserted on markup for
 * the same reason `inbox.test.js` does it: prose that drifts from the verdict is how a refusal becomes a support
 * ticket.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');

const { StaffDesks } = require('../src/core/staffDesks');
const { StaffRegisterService } = require('../src/services/StaffRegisterService');
const { StaffRegisterController } = require('../src/controllers/StaffRegisterController');
const { ViewHelpers } = require('../src/core/ViewHelpers');

const VIEWS = path.join(__dirname, '..', 'src', 'views');

const OWNER = { id: 2, email: 'owner@accofinder.test', full_name: 'Ada Owner', role: 'admin', capabilities: ['admin'] };
const SEATED = { id: 18, email: 'staff@accofinder.local', full_name: 'Review Staff', role: 'staff', capabilities: ['staff'] };
const LANDLORD = { id: 40, email: 'cy@example.test', full_name: 'Cy Landlord', role: 'landlord', capabilities: ['host'] };

const TOKEN = 'a'.repeat(48);

/* ------------------------------------------------------------------------ fakes */

/**
 * The seat table as two reads, because the difference between them is the security rule.
 *
 * `seatFor` is the *current seat* read (`status <> 'ended'`); `byUserId` is every row the account ever held. A case
 * that wants a departed employee sets `live: null, every: endedRow` — the exact shape that used to fall into the §6
 * exemption. Writes return `writeRow` so a lost race (`0 rows affected`) is one option away.
 */
function seatsFake({ live = null, every = live, get = null, writeRow = null, throws = null } = {}) {
  const calls = { seatFor: [], byUserId: [], get: [], attach: [], setStatus: [], setPermissions: [], end: [] };
  return {
    calls,
    async seatFor(userId) { calls.seatFor.push(userId); if (throws) throw throws; return live; },
    async byUserId(userId) { calls.byUserId.push(userId); if (throws) throw throws; return every; },
    async get(id) { calls.get.push(id); return get; },
    async attach(args) { calls.attach.push(args); return args.seat || { id: 77, user_id: args.userId, ...args }; },
    async setStatus(id, status) { calls.setStatus.push({ id, status }); return writeRow; },
    async setPermissions(id, tokens) { calls.setPermissions.push({ id, tokens }); return writeRow; },
    async end(id, reason) { calls.end.push({ id, reason }); return writeRow; },
    async list() { return []; },
    async counts() { return { total: 0, active: 0, paused: 0, invited: 0, ended: 0, open_seats_without_tokens: 0 }; },
  };
}

function invitesFake({ byToken = null, get = null, insertRow = {}, cancelRow = null, markRow = null } = {}) {
  const calls = { byToken: [], get: [], insert: [], cancel: [], markAccepted: [], markExpired: [] };
  /*
    The withdraw statement is a conditional UPDATE (`… WHERE live_state = 'pending'`), so the second click affects
    nothing. A fake that answered `cancelRow` every time would hide the `already` branch the register's notice
    depends on, and the row the page re-reads after a withdraw is a cancelled one, so `get` tracks the write.
  */
  let row = get;
  return {
    calls,
    async byToken(token) { calls.byToken.push(token); return byToken; },
    async get(id) { calls.get.push(id); return row; },
    async insert(args) { calls.insert.push(args); return insertRow; },
    async cancel(id, reason) {
      calls.cancel.push({ id, reason });
      if (!row || row.live_state !== 'pending') return null;
      row = cancelRow || { ...row, live_state: 'cancelled', cancel_reason: reason };
      return row;
    },
    async markAccepted(id, userId) { calls.markAccepted.push({ id, userId }); return markRow; },
    async markExpired(id) { calls.markExpired.push(id); return markRow; },
    async list() { return []; },
    async counts() { return { total: 0, pending: 0, expired: 0 }; },
  };
}

/** The audit table: `record` is the write under test, `forTarget` the history box on the seat page. */
function auditFake({ rows = [], throwOnRecord = false } = {}) {
  const written = [];
  return {
    written,
    async record(args) {
      if (throwOnRecord) throw new Error('audit table unavailable');
      written.push(args);
      return args;
    },
    async forTarget() { return rows; },
  };
}

/**
 * The identity service, as the two calls the register makes.
 *
 * `search` answers the shape `IdentityClient` actually returns — `{ users: […], total, page }` — and
 * `#accountHoldingMailbox` reads `.users` off it. An empty result means "nobody holds this mailbox"; a `null`
 * return means identity could not be asked, which the invitation path treats as *no conflict checked* rather than
 * as a clean address, so both cases are one option apart here.
 */
function identityFake(user = { id: 18, email: 'staff@accofinder.local', full_name: 'Review Staff', role: 'staff' },
  { search = [], searchOut } = {}) {
  return {
    async user() { return user; },
    async search() { return searchOut === undefined ? { users: search, total: search.length, page: 1 } : searchOut; },
  };
}

/** The `res` the controller writes to, as `inbox.test.js` spells it: the render payload is the fact under test. */
function capture() {
  return {
    statusCode: 200,
    redirects: [],
    rendered: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    redirect(code, location) { this.redirects.push([code, location]); return this; },
    render(view, data) { this.rendered = { view, data }; return this; },
    json(data) { this.body = data; return this; },
  };
}

/**
 * The register page as the browser receives it.
 *
 * Rendered through the controller rather than with hand-written locals: `admin-staff.ejs` reads around twenty-five
 * of them, and a test that supplied its own set would drift the day the page grows one — which is exactly how a
 * sentence that stopped being true keeps passing. `staffGate` is what `SessionAuth.#deskGate` leaves on the request,
 * and the list's column heading quotes it.
 */
async function renderRegister(user, { svc, config, staffGate = { token: 'people', want: 'read' }, view = 'index',
  params = {} } = {}) {
  const controller = new StaffRegisterController({ register: svc, config });
  const res = capture();
  await controller[view]({ user, query: {}, params, staffGate }, res);
  return ejs.renderFile(path.join(VIEWS, `${res.rendered.view}.ejs`), {
    fmt: new ViewHelpers({}), config, partials: path.join(VIEWS, 'partials'), ...res.rendered.data,
  });
}

function logger() {
  const lines = [];
  return {
    lines,
    info: (m) => lines.push(['info', m]),
    warn: (m) => lines.push(['warn', m]),
    error: (m) => lines.push(['error', m]),
    debug: () => {},
  };
}

function seatRow(over = {}) {
  return {
    id: 70, user_id: 18, full_name: 'Review Staff', work_email: 'staff@accofinder.local',
    title: 'Support desk', department: 'Support', role_bundle: 'support', status: 'active',
    permissions: ['inbox.read'], start_date: new Date('2026-12-01'), end_date: null, ended_reason: null,
    ...over,
  };
}

function serviceFor({ seats, invites, adminLog, identity, config, pendingItems } = {}) {
  const log = logger();
  const svc = new StaffRegisterService({
    seats: seats || seatsFake(),
    invites: invites || invitesFake(),
    adminLog: adminLog || auditFake(),
    identity: identity || identityFake(),
    logger: log,
    pendingItems: pendingItems || null,
    config: { staffGate: 'enforce', staffSeatTtlMs: 0, staffInviteDays: 6, ...config },
  });
  return { svc, log };
}

/** Assert the HttpError a guard is supposed to throw, with the status *and* the code the page keys on. */
async function throws(fn, { status, code, message }) {
  const err = await fn().then(() => null, (e) => e);
  assert.ok(err, `expected a throw (${code || status})`);
  assert.equal(err.status, status, `status for "${err.message}"`);
  if (code) assert.equal(err.code, code);
  if (message) assert.match(err.message, message);
  return err;
}

/* ------------------------------------------------------------- the vocabulary table */

test('the vocabulary is a fixed set of desk words in two tiers', () => {
  assert.equal(StaffDesks.TOKENS.length, 12);
  assert.equal(StaffDesks.allWords().length, 24);
  for (const token of StaffDesks.TOKENS) {
    assert.ok(StaffDesks.isKnownToken(`${token}.read`), `${token}.read`);
    assert.ok(StaffDesks.isKnownToken(`${token}.act`), `${token}.act`);
  }
  assert.ok(!StaffDesks.isKnownToken('users:read'), 'the Stage 1 spelling must not be a word');
});

test('only three bundles exist, and no bundle is called owner', () => {
  assert.deepEqual(Object.keys(StaffDesks.BUNDLES).sort(), ['accounts', 'moderator', 'support']);
  assert.ok(!StaffDesks.BUNDLES.owner, '§3: no hiring preset may grant the owner tier');
  for (const [key, list] of Object.entries(StaffDesks.BUNDLES)) {
    for (const word of list) assert.ok(StaffDesks.isKnownToken(word), `${key} grants unknown ${word}`);
  }
});

test('descope keeps known words, dedupes them, and names the ones it cannot honour', () => {
  const clean = StaffDesks.descope(['people.read', 'people.read', 'money.act', 'users:read', 'nope', ' ']);
  assert.deepEqual(clean.tokens.sort(), ['money.act', 'people.read']);
  assert.ok(clean.unknown.length, 'a typo must be reported, not stored as an empty desk');
  assert.ok(clean.unknown.includes('users:read'));
  assert.ok(clean.unknown.includes('nope'));
  // A legacy row can hold a bare word rather than a tiered one, and `permissions` has no CHECK, so the only place
  // anybody learns that is this list.
  assert.deepEqual(StaffDesks.descope(['users:read']).tokens, [], 'an unrecognised word buys no desk');
  assert.deepEqual(StaffDesks.descope('people.read, money.act').tokens, ['money.act', 'people.read'],
    'a comma- or space-separated string is the same input, because the API accepts both');
});

test('tokensFor reads the stored list and folds the bundle only when asked', () => {
  const seat = seatRow({ role_bundle: 'support', permissions: ['inbox.read'] });
  assert.deepEqual(StaffDesks.tokensFor(seat), ['inbox.read']);
  const folded = StaffDesks.tokensFor(seat, { withBundle: true });
  assert.ok(folded.length > 1 && folded.includes('support.read'), 'the bundle is what the page shows as "would have"');
});

test('dormantTokens names the words no route consults, so the register can mark them', () => {
  const dormant = StaffDesks.dormantTokens().map((r) => r.token);
  assert.deepEqual(dormant.sort(), ['content', 'health', 'members'].sort());
  assert.ok(!dormant.includes('money'), 'money has a route, even though it is a POST the sweep cannot open');
});

/* ------------------------------------------------------------------- route lookup */

test('a platform path resolves to its desk by the longest prefix, and the method picks the tier', () => {
  assert.equal(StaffDesks.deskForRequest('/admin/users', 'GET').token, 'people');
  assert.equal(StaffDesks.deskForRequest('/admin/users/18', 'GET').want, 'read');
  assert.equal(StaffDesks.deskForRequest('/admin/users/18', 'POST').want, 'act');
  assert.equal(StaffDesks.deskForRequest('/agencies/statements/raise', 'POST').token, 'money',
    'the raise route must not read as the statements desk');
  assert.equal(StaffDesks.deskForRequest('/agencies/statements', 'GET').token, 'agencies');
  assert.equal(StaffDesks.deskForRequest('/agencies/statements/download', 'POST').token, 'agencies',
    'the download sits under the statements prefix, so it is that desk and not a word of its own');
  assert.equal(StaffDesks.deskForRequest('/support/1/messages', 'GET').token, 'support');
  assert.equal(StaffDesks.deskForRequest('/admin/inbox/recount', 'POST').want, 'read',
    'a POST that reads is the one case the method cannot answer');
});

test('a path that is not a platform desk answers null, which is what keeps landlords untouched', () => {
  for (const p of ['/', '/properties', '/bookings', '/staff', '/admin/nope', '/api/whatever', '/healthz']) {
    assert.equal(StaffDesks.deskForRequest(p, 'GET'), null, p);
  }
});

test('the four owner verbs are recognised by path, and narrowing writes are not among them', () => {
  assert.equal(StaffDesks.deskForRequest('/admin/staff/70/tokens', 'POST').ownerOnly, true);
  assert.equal(StaffDesks.deskForRequest('/admin/staff/70/resume', 'POST').ownerOnly, true);
  assert.equal(StaffDesks.deskForRequest('/admin/staff/70/end', 'POST').ownerOnly, true);
  assert.equal(StaffDesks.deskForRequest('/admin/users/70/set-role', 'POST').ownerOnly, true);
  assert.equal(StaffDesks.deskForRequest('/admin/staff/70/pause', 'POST').ownerOnly, false,
    'pause narrows, so people.act may buy it');
  assert.equal(StaffDesks.deskForRequest('/admin/staff/70/end', 'POST').verb, 'revoke another staff account');
});

test('ownSeatPathId answers exactly one shape, and it is the seat id not the account id', () => {
  assert.equal(StaffDesks.ownSeatPathId('/admin/staff/70'), 70);
  assert.equal(StaffDesks.ownSeatPathId('/admin/staff/70/'), 70);
  assert.equal(StaffDesks.ownSeatPathId('/admin/staff/70?notice=x'), 70);
  assert.equal(StaffDesks.ownSeatPathId('/admin/staff'), null, 'the list of everyone is never "own card"');
  assert.equal(StaffDesks.ownSeatPathId('/admin/staff/70/tokens'), null);
  assert.equal(StaffDesks.ownSeatPathId('/api/admin/staff/70'), null);
  assert.equal(StaffDesks.ownSeatPathId('/admin/staff/abc'), null);
});

test('seatAllows requires an active row and the exact word', () => {
  const seat = seatRow({ permissions: ['inbox.read'] });
  assert.equal(StaffDesks.seatAllows(seat, 'inbox', 'read'), true);
  assert.equal(StaffDesks.seatAllows(seat, 'inbox', 'act'), false);
  assert.equal(StaffDesks.seatAllows(seat, 'people', 'read'), false);
  for (const status of ['paused', 'ended', 'invited']) {
    assert.equal(StaffDesks.seatAllows(seatRow({ status, permissions: ['inbox.read'] }), 'inbox', 'read'), false,
      `a ${status} seat grants nothing whatever its list says`);
  }
  assert.equal(StaffDesks.seatAllows(null, 'inbox', 'read'), false);
});

/* ---------------------------------------------------------------------------- gate */

test('off: the gate answers before it reads anything, so the default costs nothing', async () => {
  const seats = seatsFake({ live: seatRow(), every: seatRow() });
  const { svc } = serviceFor({ seats, config: { staffGate: 'off' } });
  const verdict = await svc.gate({ user: SEATED, path: '/admin/users', method: 'GET' });
  assert.equal(verdict.allow, true);
  assert.equal(verdict.mode, 'off');
  assert.deepEqual(seats.calls.byUserId, [], 'a disabled gate must not touch the database');
  assert.deepEqual(seats.calls.seatFor, []);
});

test('a landlord on a property path is not a platform desk and is not consulted', async () => {
  const seats = seatsFake({ throws: new Error('unreachable') });
  const { svc } = serviceFor({ seats });
  const verdict = await svc.gate({ user: LANDLORD, path: '/properties', method: 'GET' });
  assert.equal(verdict.allow, true, 'the gate narrows platform desks and nothing else');
});

test('owner-tier passes without consulting the register, so the base account cannot lock itself out', async () => {
  const seats = seatsFake({ live: seatRow({ status: 'paused' }), every: seatRow({ status: 'paused' }) });
  const { svc } = serviceFor({ seats });
  const verdict = await svc.gate({ user: OWNER, path: '/admin/staff/70/tokens', method: 'POST' });
  assert.equal(verdict.allow, true);
  assert.deepEqual(seats.calls.byUserId, []);
});

test('an account the register has never heard of keeps the answer its door already gave', async () => {
  const seats = seatsFake({ live: null, every: null });
  const { svc } = serviceFor({ seats });
  const verdict = await svc.gate({ user: SEATED, path: '/admin/users', method: 'GET' });
  assert.equal(verdict.allow, true, '§6: no row is an exemption, not a refusal');
  assert.deepEqual(seats.calls.byUserId, [18], 'the gate reads the any-status row, not the live-seat projection');
});

test('an ended seat is NOT the no-seat exemption: end closes the desk exactly as pause does', async () => {
  // `seatFor` filters `status <> 'ended'`, so a live-seat read answers null here and the gate would fall into the
  // exemption above — handing a departed employee back every desk `Grants.board` opens. Reading `byUserId` instead
  // makes `seatAllows` see the row and refuse. This is the case the live console found and the fix is for.
  const ended = seatRow({ status: 'ended', permissions: [] });
  const seats = seatsFake({ live: null, every: ended });
  const { svc } = serviceFor({ seats });
  const verdict = await svc.gate({ user: SEATED, path: '/admin/inbox', method: 'GET' });
  assert.equal(verdict.allow, false);
  assert.equal(verdict.seatStatus, 'ended');
  assert.match(verdict.reason, /is ended, which reaches no desk/);
  assert.ok(!verdict.missing.includes('holds'), 'the sentence for a closed seat is not "you lack a token"');
});

test('a paused seat refuses by status, and the verdict carries it so the page can say so', async () => {
  const seats = seatsFake({ every: seatRow({ status: 'paused', permissions: ['people.read', 'inbox.read'] }) });
  const { svc } = serviceFor({ seats });
  const verdict = await svc.gate({ user: SEATED, path: '/admin/inbox', method: 'GET' });
  assert.equal(verdict.allow, false);
  assert.equal(verdict.seatStatus, 'paused');
  assert.match(verdict.reason, /paused/);
});

test('a seat holding the word passes, and the verdict names the seat that admitted it', async () => {
  const seats = seatsFake({ every: seatRow({ permissions: ['inbox.read', 'inbox.act'] }) });
  const { svc } = serviceFor({ seats });
  const read = await svc.gate({ user: SEATED, path: '/admin/inbox', method: 'GET' });
  const act = await svc.gate({ user: SEATED, path: '/admin/inbox/void', method: 'POST' });
  assert.equal(read.allow, true);
  assert.equal(read.seatId, 70);
  assert.equal(act.allow, true, 'inbox.act is on the row');
});

test('a seat without the word is refused, and the refusal names the word it lacks', async () => {
  const seats = seatsFake({ every: seatRow({ permissions: ['inbox.read'] }) });
  const { svc, log } = serviceFor({ seats });
  const verdict = await svc.gate({ user: SEATED, path: '/admin/users', method: 'GET' });
  assert.equal(verdict.allow, false);
  assert.equal(verdict.missing, 'people.read');
  assert.match(verdict.reason, /does not hold people\.read/);
  assert.equal(verdict.seatStatus, 'active');
  const shadow = serviceFor({ seats, config: { staffGate: 'shadow' } });
  const second = await shadow.svc.gate({ user: SEATED, path: '/admin/users', method: 'GET' });
  assert.equal(second.allow, false, 'the verdict is the same in shadow; the *door* is what declines to enforce it');
  assert.equal(second.mode, 'shadow');
  assert.ok(log.lines.length >= 0);
});

test('no token buys an owner verb: the refusal is the table speaking, before any comparison', async () => {
  const seats = seatsFake({ every: seatRow({ permissions: ['people.read', 'people.act', 'money.act', 'audit.act'] }) });
  const { svc } = serviceFor({ seats });
  for (const [p, m, verb] of [
    ['/admin/staff/invite', 'POST', 'change a role or grant'],
    ['/admin/staff/70/tokens', 'POST', 'change a role or grant'],
    ['/admin/staff/70/resume', 'POST', 'change a role or grant'],
    ['/admin/staff/70/end', 'POST', 'revoke another staff account'],
    ['/admin/users/9/set-role', 'POST', 'change a role or grant'],
  ]) {
    const verdict = await svc.gate({ user: SEATED, path: p, method: m });
    assert.equal(verdict.allow, false, p);
    assert.equal(verdict.verb, verb, p);
    assert.match(verdict.reason, /is an owner action/, p);
  }
});

test('a seat reads its own card without people.read, and nothing else in that desk', async () => {
  const seats = seatsFake({ every: seatRow({ permissions: ['inbox.read'] }) });
  const { svc } = serviceFor({ seats });
  const own = await svc.gate({ user: SEATED, path: '/admin/staff/70', method: 'GET' });
  assert.equal(own.allow, true);
  assert.equal(own.selfSeen, true, 'the page has to say *why* it opened, and it was not a token');
  const list = await svc.gate({ user: SEATED, path: '/admin/staff', method: 'GET' });
  assert.equal(list.allow, false, 'the register list of everyone stays behind people.read');
  const other = await svc.gate({ user: SEATED, path: '/admin/staff/71', method: 'GET' });
  assert.equal(other.allow, false);
  const json = await svc.gate({ user: SEATED, path: '/api/admin/staff', method: 'GET' });
  assert.equal(json.allow, false, 'no side door through the JSON desk');
  const write = await svc.gate({ user: SEATED, path: '/admin/staff/70', method: 'POST' });
  assert.equal(write.allow, false, 'the exception is a read, not the prefix');
});

test('an unreadable seat row fails closed and says the register could not be read', async () => {
  const seats = seatsFake({ throws: new Error('connection pool exhausted') });
  const { svc, log } = serviceFor({ seats });
  const verdict = await svc.gate({ user: SEATED, path: '/admin/inbox', method: 'GET' });
  assert.equal(verdict.allow, false);
  assert.equal(verdict.unreadable, true);
  assert.match(verdict.reason, /could not be read/);
  assert.ok(log.lines.some(([k, m]) => k === 'error' && /seat read failed/.test(m)), 'and it is shouted about');
});

test('an unsigned or malformed identity payload is not a seat, and is not widened either', async () => {
  const seats = seatsFake({ every: seatRow() });
  const { svc } = serviceFor({ seats });
  const verdict = await svc.gate({ user: { id: 0, role: 'staff' }, path: '/admin/users', method: 'GET' });
  assert.equal(verdict.allow, true, 'the door already refused this account; the gate adds no answer');
  assert.deepEqual(seats.calls.byUserId, []);
});

/* ------------------------------------------------------------------- seat caching */

test('a cached seat is re-read the moment the row is written, whatever the TTL', async () => {
  const row = seatRow({ permissions: ['inbox.read'] });
  const seats = seatsFake({ every: row, get: row, writeRow: seatRow({ permissions: ['inbox.read', 'people.read'] }) });
  const adminLog = auditFake();
  const { svc } = serviceFor({ seats, adminLog, config: { staffSeatTtlMs: 30000 } });
  await svc.gate({ user: SEATED, path: '/admin/inbox', method: 'GET' });
  await svc.gate({ user: SEATED, path: '/admin/inbox', method: 'GET' });
  assert.equal(seats.calls.byUserId.length, 1, 'the second click is served from the cache');
  await svc.setTokens({ actor: OWNER, id: 70, tokens: ['inbox.read', 'people.read'] });
  await svc.gate({ user: SEATED, path: '/admin/inbox', method: 'GET' });
  assert.equal(seats.calls.byUserId.length, 2, 'the grant write cleared the entry it invalidated');
});

test('pause, resume, end and accept each drop the cached seat for their own account', async () => {
  const active = seatRow();
  const paused = seatRow({ status: 'paused' });
  const adminLog = auditFake();
  for (const [name, run] of [
    ['pause', (svc) => svc.pause({ actor: SEATED, id: 70, reason: 'gone for now' })],
    // `resume` on an open seat is a notice and writes nothing, so the cache-clearing case needs a paused row —
    // the same row the operator is looking at when they click Resume.
    ['resume', (svc) => svc.resume({ actor: OWNER, id: 70 })],
    ['end', (svc) => svc.end({ actor: OWNER, id: 70, reason: 'left the platform' })],
  ]) {
    const seat = name === 'resume' ? paused : active;
    const seats = seatsFake({
      every: seat, get: seat, writeRow: seatRow({ status: name === 'resume' ? 'active' : name }),
    });
    const { svc } = serviceFor({ seats, adminLog, config: { staffSeatTtlMs: 30000 } });
    await svc.gate({ user: SEATED, path: '/admin/inbox', method: 'GET' });
    assert.equal(svc.seatCache.size, 1, `${name}: warm`);
    await run(svc);
    assert.equal(svc.seatCache.size, 0, `${name}: the write cleared it`);
  }
  const invites = invitesFake({
    byToken: { id: 5, live_state: 'pending', expires_at: new Date(Date.now() + 86400000), work_email: 'staff@accofinder.local',
      full_name: 'Review Staff', role_bundle: 'support', permissions: ['inbox.read'], title: '', department: '' },
  });
  const fresh = seatsFake({ every: null, live: null, get: null });
  fresh.attach = async () => seatRow();
  const accepted = serviceFor({ seats: fresh, invites, adminLog, config: { staffSeatTtlMs: 30000 } });
  await accepted.svc.gate({ user: SEATED, path: '/admin/users', method: 'GET' });
  assert.equal(accepted.svc.seatCache.size, 1, 'a null read is cached too');
  await accepted.svc.accept({ user: SEATED, token: TOKEN });
  assert.equal(accepted.svc.seatCache.size, 0, 'and the write that gives them a seat clears it');
});

/* ---------------------------------------------------------------------- invites */

test('an invitation needs a mailbox, a name, a known bundle, and somebody who is not oneself', async () => {
  const { svc, log } = serviceFor({ adminLog: auditFake() });
  await throws(() => svc.invite({ actor: OWNER, email: 'nope', fullName: 'X Y', roleBundle: 'support' }),
    { status: 400, code: 'bad_email' });
  await throws(() => svc.invite({ actor: OWNER, email: 'a@b.test', fullName: 'X', roleBundle: 'support' }),
    { status: 400, code: 'bad_name' });
  await throws(() => svc.invite({ actor: OWNER, email: 'a@b.test', fullName: 'Ann', roleBundle: 'owner' }),
    { status: 400, code: 'bad_bundle' });
  await throws(() => svc.invite({ actor: SEATED, email: 'a@b.test', fullName: 'Ann', roleBundle: 'support' }),
    { status: 403, message: /owner tier/ }, 'a non-owner may not hire into the register');

  const self = auditFake();
  const mine = serviceFor({ adminLog: self });
  await throws(() => mine.svc.invite({ actor: OWNER, email: 'owner@accofinder.test', fullName: 'Ada Owner',
    roleBundle: 'support' }), { status: 403, message: /cannot invite your own account/i });
  assert.deepEqual(self.written.map((r) => [r.action, r.ok, r.targetId]), [['staff_invite', false, 2]],
    'the attempt is audited against the account it named, so §3 is one query away');
  assert.ok(!mine.log.lines.some(([k]) => k === 'error'));
});

test('an unknown token on an invitation is refused by name rather than stored as an empty desk', async () => {
  const { svc } = serviceFor({ invites: invitesFake() });
  const err = await throws(() => svc.invite({ actor: OWNER, email: 'a@b.test', fullName: 'Ann',
    roleBundle: 'support', tokens: ['people.rea'] }), { status: 400, code: 'unknown_token' });
  assert.match(err.message, /people\.rea/);
  assert.match(err.message, /The vocabulary is/, 'and it recites the words, because a typo in a grant list is invisible');
});

test('an absent selection expands to the bundle and the link is returned, not mailed', async () => {
  const invites = invitesFake({ insertRow: { id: 9, token: TOKEN } });
  const { svc } = serviceFor({ invites });
  const out = await svc.invite({ actor: OWNER, email: 'new@accofinder.test', fullName: 'New Person',
    roleBundle: 'support', reason: 'coverage' });
  assert.deepEqual(out.tokens.sort(), [...StaffDesks.BUNDLES.support].sort());
  assert.equal(out.invite.token, TOKEN);
  assert.equal(out.link, `/staff-invite/${TOKEN}`, 'the page prints the link once; nothing sends it');
  assert.deepEqual(invites.calls.cancel, [], 'withdrawing the credential is not part of creating it');
});

test('an explicitly emptied list is refused, while an absent one expands to the bundle', async () => {
  // `tokens=` with the grid open and nothing ticked arrives as one empty word; nothing at all arrives as an absent
  // param. The first is a seat that opens nothing and has to be said no to; the second is "hire them as Support".
  const { svc } = serviceFor({ invites: invitesFake() });
  await throws(() => svc.invite({ actor: OWNER, email: 'a@b.test', fullName: 'Ann', roleBundle: 'support',
    tokens: [''] }), { status: 400, code: 'no_tokens' });
});

test('a mailbox that already holds a seat is a conflict that names the seat', async () => {
  const holder = seatRow({ id: 71, work_email: 'a@b.test' });
  const seats = seatsFake({ every: holder, live: holder });
  const identity = identityFake({ id: 44, email: 'a@b.test', full_name: 'Ann', role: 'staff' },
    { search: [{ id: 44, email: 'a@b.test', full_name: 'Ann', role: 'staff' }] });
  const { svc } = serviceFor({ seats, identity });
  await throws(() => svc.invite({ actor: OWNER, email: 'a@b.test', fullName: 'Ann', roleBundle: 'support' }),
    { status: 409, code: 'seat_exists', message: /#71/ });
});

test('a mailbox identity cannot be checked is not a mailbox that holds nobody', async () => {
  // The refusal above protects the register; this one protects the *sentence under the offer*. §3's promise is
  // "waiting: no account holds this mailbox", and it can only be printed by asking identity, which ops may not
  // join. Both ways of not asking — a throw, and the `null` IdentityClient returns for a service with no directory
  // route — must come back as `checked: false`, because a fake negative on a privileged invite is the mistake that
  // is invisible until the second seat is accepted.
  const rows = { id: 9, token: TOKEN };
  const boom = serviceFor({ invites: invitesFake({ insertRow: rows }),
    identity: { async user() { return OWNER; }, async search() { throw new Error('account service down'); } } });
  const offline = await boom.svc.invite({ actor: OWNER, email: 'new@accofinder.test', fullName: 'New Person',
    roleBundle: 'support' });
  assert.equal(offline.account.checked, false);
  assert.ok(offline.invite, 'the offer is still written — the register does not depend on identity being up');
  assert.ok(boom.log.lines.some(([k, m]) => k === 'warn' && /mailbox lookup failed/), 'and the blind spot is logged');

  const remembered = serviceFor({ invites: invitesFake({ insertRow: rows }),
    identity: identityFake(undefined, { searchOut: null }) });
  const quiet = await remembered.svc.invite({ actor: OWNER, email: 'new@accofinder.test', fullName: 'New Person',
    roleBundle: 'support' });
  assert.equal(quiet.account.checked, false, 'a remembered "no directory" is not an empty result');
});

test('withdraw settles the row, audits the mailbox, and is allowed for a people.act seat', async () => {
  const invites = invitesFake({ get: { id: 9, work_email: 'new@accofinder.test', live_state: 'pending',
    cancel_reason: null }, cancelRow: { id: 9, work_email: 'new@accofinder.test', live_state: 'cancelled',
    cancel_reason: 'wrong person' } });
  const adminLog = auditFake();
  const { svc } = serviceFor({ invites, adminLog });
  const out = await svc.cancelInvite({ actor: SEATED, id: 9, reason: 'wrong person' });
  assert.equal(out.ok, true);
  assert.deepEqual(invites.calls.cancel, [{ id: 9, reason: 'wrong person' }]);
  assert.equal(adminLog.written[0].action, 'staff_invite_cancel');
  const again = await svc.cancelInvite({ actor: SEATED, id: 9 });
  assert.equal(again.already, true, 'a second withdraw is a notice, not a failure');
});

/* ----------------------------------------------------------------------- accept */

test('a link that is not open answers the same 404 whatever the reason it is closed', async () => {
  for (const state of ['accepted', 'cancelled', 'expired']) {
    const invites = invitesFake({ byToken: { id: 3, live_state: state, expires_at: new Date(Date.now() + 86400000) } });
    const { svc } = serviceFor({ invites });
    await throws(() => svc.accept({ user: SEATED, token: TOKEN }), { status: 404, code: 'not_found' });
    assert.equal(await svc.preview(TOKEN), null, `${state} offers must be indistinguishable on the page too`);
  }
  const unknown = serviceFor({ invites: invitesFake({ byToken: null }) });
  await throws(() => unknown.svc.accept({ user: SEATED, token: TOKEN }), { status: 404 });
  assert.equal(await unknown.svc.preview('not-a-token'), null, 'a malformed link is not a database round trip');
});

test('accepting from the wrong mailbox is refused and the audit row names both addresses', async () => {
  const invites = invitesFake({ byToken: { id: 3, live_state: 'pending', expires_at: new Date(Date.now() + 86400000),
    work_email: 'someone@else.test', role_bundle: 'support', permissions: ['inbox.read'], full_name: 'X', title: '', department: '' } });
  const adminLog = auditFake();
  const seats = seatsFake({ every: null, live: null });
  const { svc } = serviceFor({ invites, seats, adminLog });
  await throws(() => svc.accept({ user: SEATED, token: TOKEN }), { status: 403, message: /sent to someone@else\.test/ });
  assert.equal(adminLog.written[0].ok, false);
  assert.match(adminLog.written[0].detail, /mailbox mismatch: invite=someone@else\.test account=staff@accofinder\.local/);
  assert.deepEqual(seats.calls.attach, [], 'and no seat was written');
});

test('the permanent account cannot buy a seat with an invitation', async () => {
  const invites = invitesFake({ byToken: { id: 3, live_state: 'pending', expires_at: new Date(Date.now() + 86400000),
    work_email: 'base@accofinder.test', role_bundle: 'moderator', permissions: ['people.read'], full_name: 'Base',
    title: '', department: '' } });
  const adminLog = auditFake();
  const identity = identityFake({ id: 1, email: 'base@accofinder.test', full_name: 'AccoFinder', role: 'admin',
    is_system: true });
  const { svc } = serviceFor({ invites, adminLog, identity, seats: seatsFake() });
  await throws(() => svc.accept({ user: { id: 1, email: 'base@accofinder.test' }, token: TOKEN }),
    { status: 403, message: /not a register seat/ });
  assert.match(adminLog.written[0].detail, /permanent account holds no seat/);
});

test('a former seat is not a second chance: accepting after an end asks for an owner', async () => {
  const invites = invitesFake({ byToken: { id: 3, live_state: 'pending', expires_at: new Date(Date.now() + 86400000),
    work_email: 'staff@accofinder.local', role_bundle: 'support', permissions: ['inbox.read'], full_name: 'R',
    title: '', department: '' } });
  const ended = seatRow({ status: 'ended' });
  const seats = seatsFake({ live: null, every: ended });
  const { svc } = serviceFor({ invites, seats });
  await throws(() => svc.accept({ user: SEATED, token: TOKEN }),
    { status: 409, code: 'seat_ended', message: /must reopen it rather than accept/ });
});

test('accept writes the seat from the account, spends the token, and clears the cached no-seat answer', async () => {
  const invites = invitesFake({ byToken: { id: 3, live_state: 'pending', expires_at: new Date(Date.now() + 86400000),
    work_email: 'staff@accofinder.local', role_bundle: 'support', permissions: ['support.read'], full_name: 'R',
    title: 'Support desk', department: 'Support' }, markRow: { id: 3, state: 'accepted' } });
  const seats = seatsFake({ live: null, every: null });
  const adminLog = auditFake();
  const { svc } = serviceFor({ invites, seats, adminLog, config: { staffSeatTtlMs: 30000 } });
  await svc.gate({ user: SEATED, path: '/admin/users', method: 'GET' });
  const out = await svc.accept({ user: SEATED, token: TOKEN });
  assert.equal(out.seat.user_id, 18);
  const args = seats.calls.attach[0];
  assert.equal(args.workEmail, 'staff@accofinder.local', 'the mailbox comes from the account, never from the form');
  assert.deepEqual(args.permissions, ['support.read']);
  assert.deepEqual(invites.calls.markAccepted, [{ id: 3, userId: 18 }]);
  assert.equal(adminLog.written[0].action, 'staff_accept');
  assert.equal(adminLog.written[0].ok, true);
  assert.equal(svc.seatCache.size, 0);
});

/* --------------------------------------------------------------- seat writes */

test('the grant write is owner-tier, replaces the whole list, and reports its own diff', async () => {
  const seat = seatRow({ permissions: ['inbox.read'] });
  const seats = seatsFake({ get: seat, every: seat, writeRow: seatRow({ permissions: ['inbox.read', 'people.read'] }) });
  const adminLog = auditFake();
  const { svc } = serviceFor({ seats, adminLog });
  await throws(() => svc.setTokens({ actor: SEATED, id: 70, tokens: ['people.read'] }),
    { status: 403, message: /owner tier/ });
  const out = await svc.setTokens({ actor: OWNER, id: 70, tokens: ['inbox.read', 'people.read'] });
  assert.deepEqual(out.added, ['people.read']);
  assert.deepEqual(out.removed, []);
  assert.deepEqual(seats.calls.setPermissions, [{ id: 70, tokens: ['inbox.read', 'people.read'] }],
    'a replacement, not an addition: what the box shows is all the seat stores');
  assert.match(adminLog.written[0].detail, /1→2: \+people\.read/);
});

test('a legacy word already on the row is discarded out loud, not silently', async () => {
  const seat = seatRow({ permissions: ['inbox.read', 'users:read'] });
  const seats = seatsFake({ get: seat, every: seat, writeRow: seatRow({ permissions: ['inbox.read'] }) });
  const adminLog = auditFake();
  const { svc } = serviceFor({ seats, adminLog });
  const out = await svc.setTokens({ actor: OWNER, id: 70, tokens: ['inbox.read'] });
  assert.deepEqual(out.discarded, ['users:read']);
  assert.match(adminLog.written[0].detail, /discarded unrecognised users:read/,
    'the audit trail is the only place anybody can learn what the seat used to hold');
});

test('an ended seat holds no tokens: the grant write refuses it instead of resurrecting it', async () => {
  const ended = seatRow({ status: 'ended', permissions: [] });
  const seats = seatsFake({ get: ended, every: ended });
  const { svc } = serviceFor({ seats });
  await throws(() => svc.setTokens({ actor: OWNER, id: 70, tokens: ['inbox.read'] }),
    { status: 400, code: 'seat_ended' });
  assert.deepEqual(seats.calls.setPermissions, []);
});

test('pause needs no owner tier because it narrows, and it keeps the tokens on the row', async () => {
  const seat = seatRow();
  const seats = seatsFake({ get: seat, every: seat, writeRow: seatRow({ status: 'paused' }) });
  const adminLog = auditFake();
  const { svc } = serviceFor({ seats, adminLog });
  const out = await svc.pause({ actor: SEATED, id: 70, reason: 'holiday' });
  assert.equal(out.seat.status, 'paused');
  assert.deepEqual(seats.calls.setStatus, [{ id: 70, status: 'paused' }]);
  assert.equal(adminLog.written[0].action, 'staff_pause');
  assert.match(adminLog.written[0].detail, /holiday/);
});

test('resume is an owner act, and an already-active seat says so rather than rewriting', async () => {
  const paused = seatRow({ status: 'paused' });
  const seats = seatsFake({ get: paused, every: paused, writeRow: seatRow({ status: 'active' }) });
  const adminLog = auditFake();
  const { svc } = serviceFor({ seats, adminLog });
  await throws(() => svc.resume({ actor: SEATED, id: 70 }), { status: 403, message: /owner tier/ });
  const out = await svc.resume({ actor: OWNER, id: 70 });
  assert.equal(out.already, undefined);
  assert.deepEqual(seats.calls.setStatus, [{ id: 70, status: 'active' }]);
  assert.equal(adminLog.written[0].action, 'staff_resume');

  const active = serviceFor({ seats: seatsFake({ get: seatRow(), every: seatRow() }) });
  const noop = await active.svc.resume({ actor: OWNER, id: 70 });
  assert.equal(noop.already, true, 'a resume on an open seat is a notice, not a write');
});

test('pause and resume both refuse an ended row, because that row is history', async () => {
  const ended = seatRow({ status: 'ended', permissions: [] });
  const seats = seatsFake({ get: ended, every: ended });
  const { svc } = serviceFor({ seats });
  await throws(() => svc.pause({ actor: OWNER, id: 70, reason: 'x' }), { status: 400, code: 'seat_ended',
    message: /was ended and stays ended/ });
  await throws(() => svc.resume({ actor: OWNER, id: 70 }), { status: 400, code: 'seat_ended' });
  assert.deepEqual(seats.calls.setStatus, []);
});

test('end requires a reason, stamps the row, releases the claims it held, and leaves sessions alone', async () => {
  const seat = seatRow();
  const seats = seatsFake({ get: seat, every: seat, writeRow: seatRow({ status: 'ended', end_date: new Date(),
    ended_reason: 'contract closed', permissions: [] }) });
  const released = [];
  const pendingItems = { async releaseClaimsHeldBy(args) { released.push(args); return 3; } };
  const adminLog = auditFake();
  const { svc } = serviceFor({ seats, pendingItems, adminLog });
  await throws(() => svc.end({ actor: OWNER, id: 70, reason: '   ' }), { status: 400, code: 'reason_required' });
  assert.deepEqual(seats.calls.end, [], 'a refused end writes nothing at all');
  const out = await svc.end({ actor: OWNER, id: 70, reason: 'contract closed' });
  assert.equal(out.released, 3);
  assert.deepEqual(released, [{ staffId: 70, name: 'Review Staff' }]);
  assert.match(adminLog.written[0].detail, /released 3 claim\(s\)/);
  assert.equal(seats.calls.setStatus.length, 0, 'ending is its own write, not a pause with extra steps');
});

test('an inbox that could not be reached does not half-end a person, and it is logged', async () => {
  const seat = seatRow();
  const seats = seatsFake({ get: seat, every: seat, writeRow: seatRow({ status: 'ended' }) });
  const pendingItems = { async releaseClaimsHeldBy() { throw new Error('queue unavailable'); } };
  const { svc, log } = serviceFor({ seats, pendingItems });
  const out = await svc.end({ actor: OWNER, id: 70, reason: 'left' });
  assert.equal(out.released, 0, 'the seat is ended either way — a stranded claim is the smaller fault');
  assert.ok(log.lines.some(([k, m]) => k === 'error' && /claim release failed/.test(m)));
});

test('a write that cannot be audited still decides, and shouts about the missing row', async () => {
  const row = seatRow({ permissions: ['inbox.read'] });
  const seats = seatsFake({ every: row, get: row, writeRow: seatRow({ status: 'paused' }) });
  const adminLog = auditFake({ throwOnRecord: true });
  const { svc, log } = serviceFor({ seats, adminLog });
  const out = await svc.pause({ actor: SEATED, id: 70, reason: 'x' });
  assert.equal(out.seat.status, 'paused', 'the register does not fail because the audit table did');
  assert.ok(log.lines.some(([k, m]) => k === 'error' && /audit write failed/.test(m)));
});

/* ------------------------------------------------------------------ the register's own numbers */

test('shape() is the four numbers the verify tool compares, and nothing else', async () => {
  const { svc } = serviceFor({});
  const out = await svc.shape();
  assert.deepEqual(Object.keys(out).sort(), ['inviteDays', 'invites', 'mode', 'seats']);
  assert.equal(out.mode, 'enforce');
  assert.equal(out.inviteDays, 6);
  assert.equal(out.seats.total, 0);
});

/* ------------------------------------------------------------------------ the pages */

test('a closed seat is refused in the seat\'s own words, not as a missing token', async () => {
  const render = (locals) => ejs.renderFile(path.join(VIEWS, 'forbidden.ejs'), {
    config: { martUrl: 'http://mart.test', accountUrl: 'http://account.test' },
    partials: path.join(VIEWS, 'partials'),
    ...locals,
  });
  const paused = await render({ title: 'No', user: SEATED, reason: 'desk',
    gate: { desk: { label: 'Approvals inbox' }, missing: 'inbox.read', seatId: 70, seatStatus: 'paused',
      mode: 'enforce', unreadable: false } });
  assert.match(paused, /<strong>paused<\/strong>, which opens no desk at all/);
  assert.match(paused, /This is not a missing token\./);
  assert.ok(!/It needs <code>inbox\.read<\/code>/.test(paused),
    'telling a paused operator to add a token sends them to widen a list that is already correct');

  const ended = await render({ title: 'No', user: SEATED, reason: 'desk',
    gate: { desk: { label: 'Approvals inbox' }, missing: 'inbox.read', seatId: 70, seatStatus: 'ended',
      mode: 'enforce', unreadable: false } });
  assert.match(ended, /An ended seat keeps its history and stays ended/);

  const lacking = await render({ title: 'No', user: SEATED, reason: 'desk',
    gate: { desk: { label: 'Member register' }, missing: 'people.read', seatId: 70, seatStatus: 'active',
      mode: 'enforce', unreadable: false } });
  assert.match(lacking, /It needs <code>people\.read<\/code>/);
  assert.match(lacking, /Your seat is\s*<strong>#70<\/strong>/);
  assert.match(lacking, /the staff register/);

  const unreadable = await render({ title: 'No', user: SEATED, reason: 'desk',
    gate: { desk: { label: 'Audit log' }, seatId: null, mode: 'enforce', unreadable: true,
      reason: 'the register could not be read, so the desk is closed' } });
  assert.match(unreadable, /a desk that\s*cannot be checked is a desk kept closed/);
});

test('both register pages state that a write clears the seat cache, whatever the TTL says', async () => {
  const config = { staffSeatTtlMs: 30000, staffGate: 'enforce', staffInviteDays: 6, accountUrl: 'http://a.test',
    martUrl: 'http://m.test', selfUrl: 'http://ops.test', adminCapabilities: ['admin'], backOfficeCapabilities: ['staff', 'admin'] };
  const seat = seatRow({ permissions: ['inbox.read', 'people.read'] });
  const seats = seatsFake({ every: seat, live: seat, get: seat });
  const { svc } = serviceFor({ seats, config });

  const list = await renderRegister(OWNER, { svc, config });
  assert.match(list, /Every write to a seat clears its cached read/);
  assert.match(list, /CF_STAFF_SEAT_TTL_MS=30000/, 'the page prints the TTL it is talking about');
  assert.ok(!/A seat read is not cached/.test(list),
    'the sentence the cache made false must not come back: it is the reason a stale desk reads as a working one');

  const card = await renderRegister(SEATED, { svc, config, view: 'show', params: { id: 70 },
    staffGate: { token: 'people', want: 'read', seatId: 70 } });
  assert.match(card, /Every write to a seat clears its cached read/);
  assert.match(card, /CF_STAFF_SEAT_TTL_MS=30000/);
});

test('the register offers a control only where the gate and the tier admit it', async () => {
  const config = { staffSeatTtlMs: 0, staffGate: 'enforce', staffInviteDays: 6, accountUrl: 'http://a.test',
    martUrl: 'http://m.test', selfUrl: 'http://ops.test' };
  const row = seatRow({ permissions: ['inbox.read'] });
  const seats = seatsFake({ every: row, live: row, get: row });
  const { svc } = serviceFor({ seats, config });

  // A `people.read` holder at the board door: the list is readable, the four owner verbs are not offered, and the
  // narrowing ones are gated by `people.act` this seat does not hold — which is §3.1's split, asserted on the markup
  // the operator sees rather than on a doc table nobody checks.
  const reader = { id: 21, email: 'rea@example.test', full_name: 'Rea Reader', role: 'staff', capabilities: ['staff'] };
  const asReader = await renderRegister(reader, { svc, config, staffGate: { token: 'people', want: 'read', seatId: 70 } });
  const forms = [...asReader.matchAll(/<form[^>]*action="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(!forms.some((a) => /\/(tokens|resume|end)$/.test(a)),
    `an owner verb is not offered to a reader: ${forms.filter((a) => /\/(tokens|resume|end)$/.test(a)).join(' ')}`);
  assert.match(asReader, /owner tier only/, 'and the column says so instead of sitting empty');

  const asOwner = await renderRegister(OWNER, { svc, config });
  const ownerForms = [...asOwner.matchAll(/<form[^>]*action="([^"]+)"/g)].map((m) => m[1]);
  assert.ok(ownerForms.some((a) => /\/admin\/staff\/invite$/.test(a)), 'an owner is offered the invite form');
});
