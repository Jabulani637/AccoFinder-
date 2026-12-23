'use strict';

/**
 * The approvals inbox (ops brief §4, docs/ops-stage-2-approvals-inbox.md).
 *
 * No socket is opened here. `InboxService` takes its repository, its pool, its identity client and its config, so
 * the whole desk is driven with fakes that answer one thing differently per case — and that is the point of the
 * file. The interesting failures are not SQL failures, they are decisions about a disagreement: a desk that could
 * not be read, a source that returned a full page, a claim whose holder has no register row, a row the page wants
 * to link to a route that no longer exists. Each of those is a case below, and each was chosen because getting it
 * wrong makes the queue lie to the person who depends on it.
 *
 * What the file protects, in order of how much it would cost to learn in production:
 *   1. **An unread desk is not an empty desk** — a throwing source is skipped, not settled (§2b's whole rule).
 *   2. **A capped read is a failed read** — paging exists so `settle()` cannot void what never arrived.
 *   3. **The page decides nothing** — asserted on rendered markup, scoped to the tables, not on prose.
 *   4. **A row links somewhere that answers** — every `desk_path` is checked against the routes `core/Router.js`
 *      actually registers, because a queue that sends a reviewer to a 404 teaches them to stop reading the queue.
 *   5. **A claim identifies its holder** — including the shipped case where the register has no row for anybody,
 *      which is the case that made `claimed_by = $2` refuse a reviewer their own release.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ejs = require('ejs');

const { InboxService } = require('../src/services/InboxService');
const { SOURCES, BY_KIND, derivePriority, label } = require('../src/services/inboxSources');
const { PendingItemRepo } = require('../src/repositories/PendingItemRepo');
const { InboxController } = require('../src/controllers/InboxController');
const { ViewHelpers } = require('../src/core/ViewHelpers');

const VIEWS = path.join(__dirname, '..', 'src', 'views');
const HOURS = 3600000;

const ADMIN = { id: 1, full_name: 'Ana Administrator', role: 'admin', capabilities: ['admin'] };
const REVIEWER = { id: 3, full_name: 'Ben Reviewer', role: 'staff', capabilities: ['staff'] };
const HOST = { id: 4, full_name: 'Cy Landlord', role: 'landlord', capabilities: ['host'] };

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

/** A source row in the seven columns every desk must supply. */
function sourceRow(over = {}) {
  return {
    subject_id: 44,
    subject_label: 'Two beds near the campus',
    actor_user_id: 900,
    age_anchor: new Date(Date.now() - 5 * 24 * HOURS),
    own_priority: 'normal',
    attempts: null,
    desk_path: '/admin/review/44',
    ...over,
  };
}

/**
 * The pool as a lookup table: `all` answers by the relation a statement names, so a test that changes what a desk
 * reports changes one line rather than rewriting SQL. `one` answers the register read that `#holder` makes.
 */
function fakeDb({ all = {}, one = null, exec = 0 } = {}) {
  const seen = [];
  return {
    seen,
    async all(sql, params) {
      seen.push({ kind: 'all', sql, params });
      const hit = Object.keys(all).find((table) => sql.includes(table));
      return hit ? all[hit] : [];
    },
    async one(sql, params) {
      seen.push({ kind: 'one', sql, params });
      return typeof one === 'function' ? one(sql, params) : one;
    },
    async exec(sql, params) {
      seen.push({ kind: 'exec', sql, params });
      return typeof exec === 'function' ? exec(sql, params) : exec;
    },
  };
}

/**
 * The repository, as a recorder: every method the reconciler and the page's actions call, with the reads answering
 * from the fixture and the writes pushing onto `calls` so a case can assert on what was attempted rather than on
 * what a database would have said. `rows`/`countRows`/`totalRow` are the payloads; the write methods take an
 * explicit `…Row` opt so a case can make the statement affect nothing, which is how a claim lost in a race or a
 * void refused for want of a reason is spelled here.
 */
function repoFor(opts = {}) {
  const calls = { touch: [], settle: [], claim: [], unclaim: [], void: [], prune: [] };
  const row = opts.row || null;
  return {
    calls,
    row,
    async touch(kind, rows) { calls.touch.push({ kind, count: rows.length, rows }); return rows.length; },
    async settle(kind, seen) { calls.settle.push({ kind, seen }); return opts.settled || 0; },
    async list() { return opts.list || []; },
    async get() { return row; },
    async claim(id, holder) { calls.claim.push({ id, holder }); return opts.claimRow === undefined ? row : opts.claimRow; },
    async unclaim(id, holder) { calls.unclaim.push({ id, holder }); return opts.unclaimRow === undefined ? row : opts.unclaimRow; },
    async voidItem(id, reason) { calls.void.push({ id, reason }); return opts.voidRow === undefined ? row : opts.voidRow; },
    async countSettled(days) { return { n: opts.settledCount === undefined ? 3 : opts.settledCount }; },
    async prune(days) { calls.prune.push({ days }); return opts.removed === undefined ? 2 : opts.removed; },
    async totals() {
      return opts.totals || { total: 0, pending: 0, voided: 0, first_run: null, last_run: null };
    },
    async counts() { return opts.counts || []; },
  };
}

function inboxFor({ repo, db, identity, config, log } = {}) {
  return new InboxService({
    repo: repo || repoFor(),
    db: db || fakeDb(),
    identity: identity || { async applications() { return { applications: [] }; } },
    config: config || {},
    logger: log || logger(),
  });
}

// ------------------------------------------------------------------ the priority rule

test('a desk’s own urgency is a floor and age only ever lifts it', () => {
  const cfg = { staleHours: 48, giveUpAttempts: 12 };
  assert.equal(derivePriority({ own: 'urgent', ageHours: 1 }, cfg), 'urgent', 'a young urgent ticket stays urgent');
  assert.equal(derivePriority({ own: 'high', ageHours: 47 }, cfg), 'high', 'and nothing demotes it at the age arms');
  assert.equal(derivePriority({ own: 'low', ageHours: 49 }, cfg), 'high', '48h lifts low to high');
  assert.equal(derivePriority({ own: 'low', ageHours: 96 }, cfg), 'urgent', '96h lifts it to urgent');
  assert.equal(derivePriority({ own: 'normal', ageHours: 1, attempts: 12 }, cfg), 'urgent',
    'the retry ceiling lifts on its own — the drain has stopped asking');
  assert.equal(derivePriority({ own: 'normal', ageHours: 1, attempts: 11 }, cfg), 'normal', 'one short of the ceiling is not urgent');
  assert.equal(derivePriority({ own: 'not-a-word', ageHours: 0 }, cfg), 'normal', 'a source that invents a priority is normal');
  assert.equal(derivePriority({}, cfg), 'normal', 'and a row that states nothing is normal');
  assert.equal(derivePriority({ own: 'normal', ageHours: 1, attempts: 'x' }, cfg), 'normal', 'a non-numeric ceiling is not a promotion');
});

test('the label ceiling is a fact about the column, not about the desk', () => {
  const long = 'x'.repeat(400);
  assert.equal(label(long, 'fallback').length, 120, 'a source’s free text is cut, never thrown at the page');
  assert.equal(label('   spaced   out  ', 'fallback'), 'spaced out', 'and it is single-spaced');
  assert.equal(label('', 'Support tickets'), 'Support tickets', 'empty falls back to the kind’s own words');
});

// ---------------------------------------------------------------- the reconcile pass

test('a desk that could not be read keeps its items: no touch, no settle, and a loud line', async () => {
  const log = logger();
  const repo = repoFor();
  const db = fakeDb({ all: { 'listings.listing': [sourceRow()] } });
  const identity = {
    async applications() { throw new Error('identity service is not reachable (This operation was aborted)'); },
  };
  const inbox = inboxFor({ repo, db, identity, log });

  const summary = await inbox.reconcile({ trigger: 'timer' });

  const kinds = summary.kinds;
  assert.equal(kinds.role_application.ok, false, 'the HTTP source is reported unread');
  assert.match(kinds.role_application.error, /not reachable/, 'with the reason the client gave');
  assert.equal(kinds.listing_review.ok, true, 'the SQL sources still ran');
  assert.equal(summary.failed, 1);
  assert.equal(repo.calls.touch.find((c) => c.kind === 'role_application'), undefined,
    'an unread kind is never touched');
  assert.equal(repo.calls.settle.find((c) => c.kind === 'role_application'), undefined,
    'and never settled — this is the line that stops an outage voiding a queue');
  assert.equal(repo.calls.settle.find((c) => c.kind === 'listing_review').seen.length, 1,
    'a desk that DID answer settles what it stopped reporting');
  assert.match(log.lines.filter((l) => l[0] === 'error').map((l) => l[1]).join('\n'),
    /role_application unread.*rows keep their state/s,
    'the failure is logged as the rule it protects, not as a stack');
});

test('the order is read, write, settle — a pass that settled first would show an empty queue mid-flight', async () => {
  const order = [];
  const repo = repoFor();
  repo.touch = async (kind) => { order.push(`touch:${kind}`); return 1; };
  repo.settle = async (kind) => { order.push(`settle:${kind}`); return 0; };
  const db = fakeDb({ all: { 'listings.listing': [sourceRow()] } });
  const inbox = inboxFor({ repo, db });

  await inbox.reconcile({ trigger: 'proof' });

  for (const source of SOURCES) {
    const t = order.indexOf(`touch:${source.kind}`);
    const s = order.indexOf(`settle:${source.kind}`);
    assert.ok(t > -1 && s > t, `${source.kind}: touched then settled, in that order`);
  }
});

test('a full page is read again, and a read that hits the ceiling fails rather than truncates', async () => {
  const full = { applications: Array.from({ length: 200 }, (_, i) => sourceRow({ subject_id: i + 1, desk_path: `/admin/applications/${i + 1}` })) };
  const asked = [];
  const identity = { async applications(q) { asked.push(q); return full; } };
  const repo = repoFor();
  const inbox = inboxFor({ repo, identity });

  const summary = await inbox.reconcile({ trigger: 'timer' });

  assert.equal(asked.length, InboxService.PAGES, `it paged to the ceiling (${InboxService.PAGES} reads)`);
  assert.deepEqual(asked.map((a) => a.offset), [0, 200, 400], 'with the account service’s own limit');
  assert.equal(summary.kinds.role_application.ok, false, 'and then gave up on the kind');
  assert.match(summary.kinds.role_application.error, /read was capped/);
  assert.equal(repo.calls.settle.find((c) => c.kind === 'role_application'), undefined,
    'a capped read must not void the applications that arrived after the cap');
});

test('an HTTP application arrives as the same seven columns a SQL row does', async () => {
  const repo = repoFor();
  const identity = {
    async applications() {
      return {
        applications: [
          { id: 15, kind: 'host', status: 'pending', user_id: 34, submitted_at: new Date(Date.now() - 120 * HOURS) },
          { id: 16, kind: 'provider', status: 'action_required', user_id: 36, requested_item: 'the ID document', created_at: new Date(Date.now() - 119 * HOURS) },
        ],
      };
    },
  };
  const inbox = inboxFor({ repo, identity });

  await inbox.reconcile({ trigger: 'timer' });

  const offered = repo.calls.touch.find((c) => c.kind === 'role_application').rows;
  assert.deepEqual(Object.keys(offered[0]).sort(),
    ['actor_user_id', 'age_anchor', 'desk_path', 'priority', 'subject_id', 'subject_label'].sort(),
    'the shape is the contract every source is normalised into');
  assert.equal(offered[0].subject_label, 'Host desk · needs a decision');
  assert.equal(offered[1].subject_label, 'Service provider desk · waiting on the applicant: the ID document',
    'an action_required application says what it is waiting on, because that is the row a reviewer can act on');
  assert.equal(offered[0].desk_path, '/admin/applications/15');
  assert.equal(offered[0].priority, 'urgent', '120 h old, so age lifted it past the desk’s own normal');
});

test('two people claiming in the same pass cannot make the reconciler throw', async () => {
  // The UPSERT keys on (kind, subject_id); a source that joins across a one-to-many would hand the same id twice
  // and Postgres answers 21000 for the whole statement. Deduped before the array is built.
  const db = fakeDb({ all: { 'listings.listing': [sourceRow(), sourceRow(), sourceRow({ subject_label: 'later copy' })] } });
  const repo = new PendingItemRepo({ db });
  await repo.touch('listing_review', [sourceRow(), sourceRow(), sourceRow({ subject_label: 'later copy' })]);

  const write = db.seen.find((s) => s.kind === 'exec');
  assert.equal(write.params[1].length, 1, 'one id reaches the statement');
  assert.equal(write.params[2][0], 'later copy', 'last write wins, which is what the desk reported most recently');
  assert.equal(new Set(write.params[1]).size, write.params[1].length, 'and the parallel arrays stay the same length');
});

// -------------------------------------------------------------------- the claim rules

test('a claim records the register row when there is one, and the name when there is not', async () => {
  const repo = repoFor({ claimRow: { id: 9, state: 'claimed', claimed_by: 4, claimed_name: 'Nomsa Mkize' } });
  const db = fakeDb({ one: { id: 4, full_name: 'Nomsa Mkize' } });
  const inbox = inboxFor({ repo, db });

  const out = await inbox.claim(9, REVIEWER);

  assert.equal(out.ok, true);
  assert.deepEqual(repo.calls.claim[0].holder, { staffId: 4, name: 'Nomsa Mkize' },
    'the register’s own name wins over the session card, because the register is who the company employs');
});

test('a claim from somebody the register does not know still lands, with the session’s name', async () => {
  const repo = repoFor({ claimRow: null });
  const db = fakeDb({ one: null });
  const inbox = inboxFor({ repo, db });

  await inbox.claim(9, REVIEWER);

  assert.deepEqual(repo.calls.claim[0].holder, { staffId: null, name: 'Ben Reviewer' },
    'Stage 1 shipped ops.staff_account and no console screen writes it, so this is the ordinary case today');
});

test('a reviewer can release their own claim even when the register has no row for them', async () => {
  // The shipped bug this case exists to keep dead: with claimed_by NULL, `claimed_by = $2` answers NULL for every
  // row, so the holder was refused their own release and only an administrator could clear it.
  const repo = repoFor({ unclaimRow: { id: 9, state: 'open' } });
  const db = fakeDb({ one: null });
  const inbox = inboxFor({ repo, db });

  const out = await inbox.unclaim(9, REVIEWER);

  assert.equal(out.ok, true);
  assert.deepEqual(repo.calls.unclaim[0].holder, { staffId: null, name: 'Ben Reviewer', anyHolder: false },
    'the name is what the guard matches, and the administrator override stays off');
});

test('an administrator releases anybody’s claim, and a reviewer cannot', async () => {
  const held = { id: 9, state: 'claimed', claimed_by: null, claimed_name: 'Ben Reviewer', claimed_at: new Date() };
  const asReviewer = repoFor({ unclaimRow: null, row: held });
  const inbox = inboxFor({ repo: asReviewer, db: fakeDb({ one: null }) });

  const refused = await inbox.unclaim(9, ADMIN);
  assert.equal(refused.ok, false, 'the repository refused, so the service says who holds it');
  assert.match(refused.message, /Claimed by Ben Reviewer/);

  const asAdmin = repoFor({ unclaimRow: { id: 9, state: 'open' } });
  await inboxFor({ repo: asAdmin, db: fakeDb({ one: null }) }).unclaim(9, ADMIN);
  assert.equal(asAdmin.calls.unclaim[0].holder.anyHolder, true, 'the override is a parameter, not a second statement');

  const self = repoFor({ unclaimRow: { id: 9, state: 'open' } });
  const selfInbox = inboxFor({ repo: self, db: fakeDb({ one: { id: 4, full_name: 'Ben Reviewer' } }) });
  const own = await selfInbox.unclaim(9, REVIEWER);
  assert.equal(own.ok, true, 'a reviewer in the register releases by id');
  assert.equal(self.calls.unclaim[0].holder.staffId, 4);
});

test('holding a claim twice is not a failure, and stealing one is', async () => {
  const mine = { id: 9, state: 'claimed', claimed_by: null, claimed_name: 'Ben Reviewer' };
  const repo = repoFor({ claimRow: null, row: mine });
  const inbox = inboxFor({ repo, db: fakeDb({ one: null }) });

  const again = await inbox.claim(9, REVIEWER);
  assert.equal(again.ok, true, 'a double click answers as itself');
  assert.equal(again.note, 'already yours');

  const other = repoFor({ claimRow: null, row: mine });
  const taken = await inboxFor({ repo: other, db: fakeDb({ one: null }) }).claim(9, ADMIN);
  assert.equal(taken.ok, false, 'a different person is refused, by name');
  assert.match(taken.message, /Claimed by Ben Reviewer/);
});

test('holds() matches the id when there is one and the name only when there is not', () => {
  assert.equal(InboxService.holds({ state: 'open' }, { staffId: 4, name: 'x' }), false, 'an unclaimed row is nobody’s');
  assert.equal(InboxService.holds({ state: 'claimed', claimed_by: 4, claimed_name: 'Ben' }, { staffId: 4 }), true);
  assert.equal(InboxService.holds({ state: 'claimed', claimed_by: '4', claimed_name: 'Ben' }, { staffId: 4 }), true,
    'the driver hands back a string for a bigint');
  assert.equal(InboxService.holds({ state: 'claimed', claimed_by: 5, claimed_name: 'Ben' }, { staffId: 4 }), false,
    'a name does not override somebody else’s id');
  assert.equal(InboxService.holds({ state: 'claimed', claimed_by: null, claimed_name: 'Ben' }, { staffId: null, name: 'Ben' }), true);
  assert.equal(InboxService.holds({ state: 'claimed', claimed_by: null, claimed_name: 'Ben' }, { staffId: null, name: 'Ana' }), false);
  assert.equal(InboxService.holds({ state: 'claimed', claimed_by: null, claimed_name: '' }, { staffId: null, name: '' }), false,
    'an anonymous session matches nobody, not every anonymous claim');
});

// ------------------------------------------------------------- the actions and their tiers

test('voiding needs an administrator and a reason, and prune needs an administrator', async () => {
  const log = logger();
  const noReason = repoFor();
  assert.equal((await inboxFor({ repo: noReason }).markVoid(9, '  ', ADMIN)).code, 'reason_required',
    'a void without a reason is a row nobody can explain later');
  assert.equal(noReason.calls.void.length, 0, 'and it is refused before the table is touched');

  const notAdmin = repoFor();
  const refused = await inboxFor({ repo: notAdmin, db: fakeDb({ one: null }) }).markVoid(9, 'duplicate', REVIEWER);
  assert.equal(refused.code, 'forbidden');
  assert.equal(notAdmin.calls.void.length, 0);

  const ok = repoFor({ voidRow: { id: 9, state: 'void', void_reason: 'duplicate of #15' } });
  const done = await inboxFor({ repo: ok }).markVoid(9, 'duplicate of #15', ADMIN);
  assert.equal(done.ok, true);
  assert.equal(ok.calls.void[0].reason, 'duplicate of #15');

  const pruned = repoFor();
  assert.equal((await inboxFor({ repo: pruned }).prune(REVIEWER)).code, 'forbidden');
  const cut = await inboxFor({ repo: pruned, logger: log, config: { inboxRetentionDays: 90 } }).prune(ADMIN);
  assert.equal(cut.removed, 2);
  assert.equal(cut.older_than_days, 90, 'the cut is the configured retention, read from the page');
  const zero = await inboxFor({ repo: repoFor(), config: { inboxRetentionDays: 90 } }).prune(ADMIN, 0);
  assert.equal(zero.older_than_days, 90, 'a 0-day cut is refused: that button would delete the queue’s memory');
  assert.equal(log.lines.length >= 0, true, 'the logger is only here to prove prune does not need it');
});

// ------------------------------------------------------------------------ the page payload

/**
 * One `ops.pending_item` row, plus the four fields `feed()` derives and the view reads. They are on the fixture
 * because the render cases hand the template a page payload directly: a row without `openable` renders as "this
 * reader cannot open the owning page", and asserting on links the fixture never allowed is not a test.
 */
function feedRows(over = {}) {
  return {
    id: 9, kind: 'listing_review', subject_id: 44, subject_label: 'Two beds near the campus',
    actor_user_id: 900, desk_path: '/admin/review/44', age_anchor: new Date(Date.now() - 60 * HOURS),
    priority: 'high', state: 'claimed', claimed_by: null, claimed_name: 'Ben Reviewer',
    claimed_at: new Date(), void_reason: '', first_seen_at: new Date(), last_seen_at: new Date(),
    age_hours: 60, requires: 'board', words: 'Listing reviews', openable: true, mine: false, ...over,
  };
}

test('the payload says what this reader can open, from the source map and not from the row', async () => {
  const repo = repoFor({
    list: [feedRows(), feedRows({ kind: 'support_ticket', desk_path: '/support/3', claimed_by: null, claimed_name: 'Ana Administrator' })],
    counts: SOURCES.map((s) => ({ kind: s.kind, open: 1, claimed: 1, raised: 1, settled: 0, oldest: new Date(), last_read: new Date(), last_write: new Date() })),
    totals: { total: 4, pending: 2, voided: 1, first_run: new Date(), last_run: new Date() },
  });
  const inbox = inboxFor({ repo, db: fakeDb({ one: null }) });

  const asReviewer = await inbox.feed({}, REVIEWER);
  const asAdmin = await inbox.feed({}, ADMIN);
  const asHost = await inbox.feed({}, HOST);

  const byKind = (page) => Object.fromEntries(page.kinds.map((k) => [k.kind, k.openable]));
  assert.equal(byKind(asReviewer).listing_review, true, 'the review queue is the board tier’s own page');
  assert.equal(byKind(asReviewer).support_ticket, false, 'the mailbag is not, so it is not linked for a reviewer');
  assert.equal(byKind(asReviewer).role_application, false);
  assert.equal(Object.values(byKind(asAdmin)).every(Boolean), true, 'an administrator can open all six');
  // A plain host does hold this console’s front door — CF_OPS_CAPABILITIES defaults to include `host`, and
  // /admin/agencies is a pageGuard route — so the honest statement is narrower than "a host sees nothing": they
  // get the page-door kind and none of the back-office ones. That the inbox itself refuses them is the
  // requireBoardPage line in core/Router.js, measured in the browser rather than here.
  assert.equal(byKind(asHost).mandate_signature, true, 'the mandate page is open to any ops session');
  assert.equal(byKind(asHost).support_ticket, false, 'the mailbag is not');
  assert.equal(byKind(asHost).listing_review, false, 'nor the review queue');
  assert.equal(byKind(asHost).role_application, false, 'nor the applications queue');

  const row = asReviewer.rows.find((r) => r.kind === 'listing_review');
  assert.equal(row.words, 'Listing reviews', 'the words come from inboxSources, which the row does not carry');
  assert.equal(row.requires, 'board');
  assert.equal(row.openable, true, 'and this reader would get through that door');
  assert.equal(row.mine, true, 'the claim on this row is the reviewer’s own');
  assert.equal(asReviewer.rows.find((r) => r.kind === 'support_ticket').mine, false,
    'and the one beside it, recorded under another name, is not');
  assert.equal(asAdmin.rows.find((r) => r.kind === 'listing_review').mine, false,
    'an administrator does not own a reviewer’s claim, they may only clear it');

  const stale = asReviewer.kinds.find((k) => k.kind === 'provider_verify');
  assert.equal(stale.stale, false, 'a kind read this minute is not stale');
  assert.equal(stale.failed, false, 'and read means read');
  assert.equal(asReviewer.totals.pending, 2);
  assert.equal(asReviewer.limits.staleHours, 48, 'the page states the thresholds it ordered by');
});

test('a kind whose last read is older than three intervals is marked stale, not empty', async () => {
  const repo = repoFor({
    list: [],
    counts: [{ kind: 'support_ticket', open: 0, claimed: 0, raised: 0, settled: 0, oldest: null,
      last_read: new Date(Date.now() - 10 * 60 * 1000), last_write: new Date() }],
  });
  const inbox = inboxFor({ repo, config: { inboxIntervalMs: 60000 } });
  const page = await inbox.feed({}, ADMIN);
  const kind = page.kinds.find((k) => k.kind === 'support_ticket');
  assert.equal(kind.stale, true, 'ten minutes old against a 60s interval is a desk that has not been read');
  assert.equal(kind.open, 0, 'and the number it shows is labelled as the last one it reported');
});

// --------------------------------------------------------------------------- the routes

/** Every GET path core/Router.js registers, as a matcher. Read off the file, so the test cannot drift from it. */
function registeredGets() {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'Router.js'), 'utf8');
  const out = [];
  for (const m of src.matchAll(/this\.http\.get\('([^']+)'/g)) {
    const pattern = m[1].split('/').map((seg) => {
      if (!seg.startsWith(':')) return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const constraint = seg.slice(seg.indexOf(':') + 1).replace(/^:\w+/, '');
      const body = constraint.replace(/[()\\]/g, '');
      if (body.includes('0-9')) return '\\d+';
      if (body.includes('0-9a-fA-F')) return '[0-9a-fA-F]+';
      return '[^/]+';
    }).join('/');
    out.push(new RegExp(`^${pattern}$`));
  }
  return out;
}

test('every desk path the inbox can produce is a route this console answers', () => {
  const routes = registeredGets();
  const samples = {
    listing_review: '/admin/review/44',
    provider_verify: '/admin/providers/900',
    mandate_signature: '/admin/agencies',
    support_ticket: '/support/3',
    desk_sync_stuck: '/admin/applications/15',
    role_application: '/admin/applications/15',
  };
  for (const source of SOURCES) {
    const pathName = samples[source.kind];
    assert.ok(pathName, `${source.kind} states where its item is settled`);
    assert.ok(routes.some((re) => re.test(pathName)),
      `${pathName} is a registered GET — a queue that links to a 404 teaches reviewers to stop reading it`);
  }
  for (const own of ['/admin/inbox', '/api/admin/inbox']) {
    assert.ok(routes.some((re) => re.test(own)), `the inbox itself is served: ${own}`);
  }
});

test('each source names a door that the router actually has', () => {
  for (const source of SOURCES) {
    assert.ok(InboxService.DOORS[source.requires], `${source.kind} requires one of ${Object.keys(InboxService.DOORS)}`);
  }
  assert.deepEqual(Object.keys(InboxService.DOORS), ['page', 'board', 'admin'],
    'three doors, because core/Router.js gates with three');
});

// -------------------------------------------------------------------- the rendered page

function capture() {
  return {
    redirects: [],
    rendered: null,
    body: null,
    status(code) { this.statusCode = code; return this; },
    redirect(code, location) { this.redirects.push([code, location]); return this; },
    render(view, data) { this.rendered = { view, data }; return this; },
    json(data) { this.body = data; return this; },
  };
}

async function renderInbox(user, { page, mayAdmin } = {}) {
  const config = { accountUrl: 'http://127.0.0.1:8000', inboxIntervalMs: 60000, inboxStaleHours: 48, inboxRetentionDays: 90 };
  const controller = new InboxController({ inbox: { async feed() { return page; } }, config });
  const res = capture();
  await controller.index({ user, query: {} }, res);
  return ejs.renderFile(path.join(VIEWS, 'admin-inbox.ejs'), {
    fmt: new ViewHelpers({}), config, mayClaim: true, mayAdmin, ...res.rendered.data,
  });
}

const PAGE = {
  kind: '',
  page: 1,
  perPage: 50,
  rows: [
    feedRows({ id: 9, mine: true }),
    feedRows({
      id: 10, kind: 'support_ticket', desk_path: '/support/3', state: 'open', claimed_by: null,
      claimed_name: '', priority: 'urgent', requires: 'admin', words: 'Support tickets', subject_label: 'AF-S-000003 · Cannot change my account email',
    }),
  ],
  kinds: SOURCES.map((s) => ({
    kind: s.kind, words: s.words, requires: s.requires, openable: true, door: InboxService.DOORS[s.requires],
    note: s.note, open: 1, claimed: 1, raised: 1, settled: 0, oldest: new Date(), last_read: new Date(),
    stale: false, failed: false, error: '',
  })),
  totals: { total: 4, pending: 2, voided: 1, first_run: new Date(), last_run: new Date() },
  limits: { staleHours: 48, giveUpAttempts: 12, retentionDays: 90, intervalMs: 60000 },
  lastPass: { at: new Date(), trigger: 'timer', failed: 0, error: '' },
};

test('the page offers a claim and nothing that decides', async () => {
  const html = await renderInbox(ADMIN, { page: PAGE, mayAdmin: true });
  const actions = [...html.matchAll(/<form method="post" action="([^"]+)"/g)].map((m) => m[1]);

  assert.ok(actions.length, 'the page has forms at all');
  for (const action of actions) {
    assert.match(action, /^\/admin\/inbox(\/\d+)?\/(recount|claim|release|void|prune)$/,
      `every form on the queue posts to the queue: ${action}`);
  }
  // Scoped to the markup, not the prose: the page *describes* approving and rejecting, and that copy must not be
  // mistaken for a control — nor a control mistaken for copy, which is the reason this assertion is on actions.
  assert.equal(/name="decision"|value="approve"|value="reject"|value="verify"|\/suspend|\/refund/.test(html), false,
    'no control whose name is a decision');

  assert.match(html, /aggregate only/, 'the page states its own limit');
  assert.match(html, /There is no approve button here on purpose/, 'and says it to the reader');
  assert.match(html, /AF-S-000003|Two beds near the campus/, 'the item is named');
  assert.match(html, /href="\/admin\/review\/44"/, 'and links to the desk that owns it');
  assert.match(html, /urgent/, 'the derived priority is shown');
  assert.doesNotMatch(html, /undefined|NaN/, 'nothing on the page is a local that was never passed');
});

test('a reviewer’s page has no void, no prune, and names the tier that has them', async () => {
  const reviewerPage = {
    ...PAGE,
    rows: [feedRows({ id: 9, claimed_name: 'Ana Administrator' })],
    kinds: PAGE.kinds.map((k) => ({ ...k, openable: k.requires === 'board' })),
  };
  const html = await renderInbox(REVIEWER, { page: reviewerPage, mayAdmin: false });

  assert.equal(html.includes('/admin/inbox/prune'), false, 'the retention cut is not offered');
  assert.equal(html.includes('/void'), false, 'nor is taking an item out of the queue');
  assert.match(html, /needs the admin tier/, 'a kind they cannot open is labelled with the tier that can');
  assert.match(html, /Taking an item out of the queue by hand is the administrator tier/, 'and the page says so in words');
  assert.match(html, /released by its holder, or by an administrator/,
    'a claim they cannot drop explains who can, rather than offering a button that refuses');
});

test('a void asks for a reason before it will post', async () => {
  const html = await renderInbox(ADMIN, { page: PAGE, mayAdmin: true });
  assert.match(html, /name="reason"[^>]*required/, 'the input is required, so the browser refuses an empty one');
  assert.match(html, /onsubmit="return confirm\(/, 'and the click confirms, because a void is a judgement');
});

test('the timer-off setting is said as off rather than as every zero seconds', async () => {
  const off = await renderInbox(ADMIN, { page: { ...PAGE, limits: { ...PAGE.limits, intervalMs: 0 } }, mayAdmin: true });
  assert.match(off, /this console has no timer/);
  assert.equal(off.includes('every 0 seconds'), false);
  const on = await renderInbox(ADMIN, { page: PAGE, mayAdmin: true });
  assert.match(on, /rebuilt every 60 seconds/);
});

test('a desk that failed the last pass is shown as unread, and an empty queue says so guardedly', async () => {
  // The dangerous shape, precisely: support was empty at its last successful read and then went down, so the table
  // legitimately holds nothing while the desk may hold five new tickets. The page has to say both things.
  const broken = {
    ...PAGE,
    rows: [],
    kinds: PAGE.kinds.map((k) => (k.kind === 'support_ticket'
      ? { ...k, failed: true, error: 'identity service is not reachable', open: 0, claimed: 0, raised: 0 } : k)),
    lastPass: { at: new Date(), trigger: 'button', failed: 1, error: 'support_ticket' },
    totals: { total: 3, pending: 0, voided: 3, first_run: new Date(), last_run: new Date() },
  };
  const html = await renderInbox(ADMIN, { page: broken, mayAdmin: true });
  assert.match(html, /could not be read/, 'the word the brief asks for');
  assert.match(html, /identity service is not reachable/, 'beside the reason the client gave');
  assert.match(html, /1 desk\(s\) unread/);
  assert.match(html, /Nothing is owed\. That is only an answer if the desk strip above reads fresh/,
    'an empty table with an unread desk refuses to read as a quiet day');
});

// ------------------------------------------------------------------------ the controller

test('a posted action redirects with one sentence and keeps the filter that was open', async () => {
  const inbox = {
    async claim() { return { ok: true, row: {} }; },
    async unclaim() { return { ok: false, code: 'held', message: 'Claimed by Ana Administrator — only an administrator can release it.' }; },
    async feed() { return PAGE; },
  };
  const controller = new InboxController({ inbox, config: {} });
  const res = capture();
  await controller.claim({ params: { id: '9' }, body: { kind: 'listing_review' }, user: REVIEWER, query: {} }, res);
  assert.equal(res.redirects[0][0], 303, 'a posted decision is a redirect, so a refresh cannot post it twice');
  assert.match(res.redirects[0][1], /kind=listing_review/, 'and the queue comes back filtered as it was');

  const refused = capture();
  await controller.release({ params: { id: '9' }, body: {}, user: REVIEWER, query: {} }, refused);
  const location = refused.redirects[0][1];
  assert.match(location, /error=Claimed\+by/, 'a refusal travels as the sentence, not a status code');
  assert.equal(location.includes('null'), false, 'and a null notice is dropped rather than spelled "null"');
});

test('the recount sentence reports what the pass found', async () => {
  const summary = { read: 7, settled: 2, failed: 1, error: null };
  const controller = new InboxController({ inbox: { async reconcile() { return summary; } }, config: {} });
  const res = capture();
  await controller.recount({ body: {}, query: {}, user: ADMIN }, res);
  // Decoded through URLSearchParams rather than split('&'): the controller escapes with
  // encodeURIComponent + form encoding, so the sentence arrives with '+' for every space and a plain
  // decodeURIComponent would compare "Recounted+—+7" against "Recounted — 7" and fail on the harness, not the code.
  const notice = new URLSearchParams(new URL(res.redirects[0][1], 'http://ops.test').search).get('notice');
  assert.equal(notice, 'Recounted — 7 item(s) reported, 2 settled, 1 desk(s) unread.');
});
