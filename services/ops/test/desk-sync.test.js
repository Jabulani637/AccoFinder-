'use strict';

/**
 * The provider approval synchronisation, end to end inside ops (roles brief §6, requirements 1–7).
 *
 * Nothing here touches Postgres or a socket. `DeskSyncService` takes its three collaborators by constructor, so
 * the whole lifecycle is driven with a fake outbox, a fake provider desk and a fake identity service — which is
 * also the point of the file: the interesting behaviour is what the service does when each of those three says
 * something different from what the reviewer clicked.
 *
 * The cases are the requirement list. An approval publishes (1, 2, 3); a revocation hides rather than deletes
 * (4); a replay lands on the same debt and sends the same five fields (5); an outage, a refusal, and a ceiling
 * are three different outcomes with three different rows (6); and no personal answer ever leaves this portal
 * (7).
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { DeskSyncService } = require('../src/services/DeskSyncService');
const { DeskSyncRepo } = require('../src/repositories/DeskSyncRepo');
const { ApplicationQueueService } = require('../src/services/ApplicationQueueService');
const { ApplicationQueueController } = require('../src/controllers/ApplicationQueueController');

const ADMIN = { id: 11, role: 'admin' };

/** A provider application as account returns it: status, grant, and the answers a reviewer read. */
function application(over = {}) {
  return {
    id: 77,
    user_id: 412,
    kind: 'provider',
    status: 'approved',
    decided_by: 11,
    applicant: { full_name: 'Sipho Ndlovu', can_provider: true, can_host: false },
    answers: {
      business_name: 'Sipho Plumbing',
      contact_name: 'Sipho',
      mobile: '0821234567',
      whatsapp: '0821234567',
      id_type: 'sa_id',
      id_last4: '0087',
      company_registration: 'R2019/123456/07',
      tax_reference: 'TAX999',
      trades: [3, 7],
      service_areas: ['Claremont', 'Newlands'],
      description: 'Twenty years of geysers and bursts.',
      availability: 'on',
      insurance: 'yes',
      insurance_ref: 'DISCOVERY/1',
      references: 'Naledi, 083 000 0000',
    },
    ...over,
  };
}

/**
 * An in-memory `ops.desk_sync`, a provider desk whose answer is chosen per test, and an identity service that
 * can be made to throw — plus the counters the assertions read.
 */
function harness(opts = {}) {
  const state = {
    declared: [],
    sets: [],
    publishes: [],
    profileLooks: 0,
    rows: new Map(),
    due: opts.due || [],
    publish: opts.publish || (() => ({ ok: true, status: 201, created: true, seeded: ['business_name'], problem: null })),
    profile: opts.profile || (() => ({ ok: true, profile: null, problem: null })),
    application: opts.application === undefined ? application() : opts.application,
    logs: { info: [], warn: [], error: [] },
  };

  const repo = {
    async declare(input) {
      state.declared.push(input);
      const row = {
        application_id: input.applicationId,
        user_id: input.userId,
        kind: input.kind,
        desk: input.desk,
        target_state: input.targetState,
        status: 'pending_decision',
        attempts: 0,
        last_error: '',
        requested_by: input.requestedBy,
        synced_at: null,
        updated_at: new Date(),
      };
      state.rows.set(String(input.applicationId), row);
      return row;
    },
    async setState(applicationId, patch) {
      state.sets.push({ applicationId, ...patch });
      const row = state.rows.get(String(applicationId));
      if (!row) return null;
      if (patch.status) row.status = patch.status;
      if (patch.targetState) row.target_state = patch.targetState;
      if (patch.bumpAttempts) row.attempts = (row.attempts || 0) + 1;
      if (patch.clearError) row.last_error = '';
      else if (patch.lastError) row.last_error = patch.lastError;
      return row;
    },
    async get(applicationId) {
      if (opts.getRowThrows) throw new Error('ops database is down');
      return state.rows.get(String(applicationId)) || null;
    },
    async forApplications(ids) {
      const out = new Map();
      for (const id of ids) {
        const row = state.rows.get(String(id));
        if (row) out.set(String(id), row);
      }
      return out;
    },
    async dueRows(q) { state.dueQuery = q; return state.due; },
    async stats() { return opts.stats === undefined ? { owed_total: 1, failed_total: 0 } : opts.stats; },
  };
  repo.due = repo.dueRows;

  const provider = {
    async publishProfile(userId, body, actor) {
      state.publishes.push({ userId, body, actor });
      return state.publish(userId, body, actor);
    },
    async profile(userId) {
      state.profileLooks += 1;
      return state.profile(userId);
    },
  };

  const identity = {
    async application(id) {
      if (typeof state.application === 'function') {
        const row = state.application(id);
        if (row instanceof Error) throw row;
        return row;
      }
      if (state.application instanceof Error) throw state.application;
      return state.application;
    },
    async decideApplication(id, input) {
      state.decisions.push({ id, ...input });
      return { application: { id, status: input.action === 'approve' ? 'approved' : input.action } };
    },
    async userApplications() { return { applications: [] }; },
    async applications(q) {
      state.queueQuery = q;
      return { applications: [application()], counts: { pending: 1, approved: 1, total: 2 } };
    },
    async user(id) { return { id: String(id), full_name: 'Sipho Ndlovu', email: 'sipho@example.test', role: 'provider' }; },
  };
  state.decisions = [];

  const config = { deskSyncBatch: 10, deskSyncIntervalMs: 60000, deskSyncMaxAttempts: opts.maxAttempts || 12 };
  const logger = {
    info: (m) => state.logs.info.push(String(m)),
    warn: (m) => state.logs.warn.push(String(m)),
    error: (m) => state.logs.error.push(String(m)),
  };
  const deskSync = new DeskSyncService({ repo, provider, identity, logger, config });
  const svc = new ApplicationQueueService({ identity, categories: { async categories() { return [{ id: 3, slug: 'plumbing', name: 'Plumbing' }]; } }, logger, config, deskSync });

  return { deskSync, svc, state, repo, provider, identity, config };
}

// ------------------------------------------------------------------ requirements 1, 2, 3

test('approving a provider records the debt and publishes the searchable fields', async () => {
  const { deskSync, state } = harness();
  const row = await deskSync.open({ application: application(), action: 'approve', requestedBy: 11 });
  assert.equal(row.kind, 'provider');
  assert.equal(row.desk, 'provider');
  assert.equal(row.target_state, 'verified', 'the provisional target of an approve');
  assert.equal(row.status, 'pending_decision', 'recorded before the peer has been asked');
  assert.equal(state.declared[0].applicationId, 77, 'keyed by application, so a replay cannot fork a second row');

  const out = await deskSync.sync(row);
  assert.equal(out.status, 'synced');
  assert.equal(out.target, 'verified');
  assert.equal(state.publishes.length, 1);
  const push = state.publishes[0];
  assert.equal(push.userId, 412, 'the publication is addressed to the member, not the application');
  assert.equal(push.body.verification, 'verified', 'requirement 2: the desk state goes to the directory');
  assert.equal(push.body.by_staff, 11, 'a directory entry names the reviewer behind it');
  assert.equal(push.body.source, 'ops.desk_sync');
  assert.equal(push.body.application_id, 77, 'traceable back to the decision that caused it');
  assert.deepEqual(push.body.profile.trades, [3, 7], 'requirement 3: the trades a host filters on');
  assert.deepEqual(push.body.profile.service_areas, ['Claremont', 'Newlands']);
  assert.equal(push.body.profile.business_name, 'Sipho Plumbing');
  assert.equal(push.body.profile.bio, 'Twenty years of geysers and bursts.');
  assert.equal(push.body.profile.available, true);
  assert.ok(state.sets.some((s) => s.status === 'synced' && s.clearError), 'the row closes only on a yes from the peer');
});

test('the decision page reports a refused push without losing the decision', async () => {
  const { svc, state } = harness({
    publish: () => ({ ok: false, status: 422, created: false, seeded: [], problem: 'verification must be one of: verified, pending' }),
  });
  const out = await svc.decide(ADMIN, 77, { action: 'approve' });

  // account has committed by the time ops pushes, so the reviewer must see a notice and an owed row — never an
  // error that invites them to approve a second time.
  assert.equal(state.decisions.length, 1, 'the decision was sent to account');
  assert.equal(out.application.id, 77, 'and the page still renders the application');
  assert.equal(out.syncAttempt.status, 'failed');
  assert.match(out.syncAttempt.problem, /verification must be one of/);
});

test('a sync that throws cannot fail the decision it follows', async () => {
  const { svc, state } = harness();
  const original = svc.deskSync.sync.bind(svc.deskSync);
  svc.deskSync.sync = async () => { throw new Error('connection reset'); };
  const out = await svc.decide(ADMIN, 77, { action: 'approve' });
  svc.deskSync.sync = original;

  assert.equal(state.decisions.length, 1);
  assert.equal(out.syncAttempt.status, 'owed', 'the timer still holds the row');
  assert.match(out.syncAttempt.problem, /connection reset/);
  assert.ok(state.logs.error.some((l) => l.includes('inline push threw')));
});

// ------------------------------------------------------------------ requirement 7

test('only the five publishable fields ever leave this portal', async () => {
  const { deskSync } = harness();
  const payload = deskSync.publishPayload(application().answers);
  assert.deepEqual(Object.keys(payload).sort(), ['available', 'bio', 'business_name', 'service_areas', 'trades']);
  for (const leak of ['mobile', 'whatsapp', 'contact_name', 'id_type', 'id_last4', 'tax_reference',
    'company_registration', 'insurance', 'insurance_ref', 'references', 'legal_name', 'description']) {
    assert.ok(!(leak in payload), `${leak} reached a public profile write`);
  }
});

test('an answer too long for the column is clipped instead of bouncing the publication', async () => {
  const { deskSync } = harness();
  const payload = deskSync.publishPayload({
    business_name: 'A'.repeat(300),
    description: 'x'.repeat(4000),
    trades: '3, 3, 7, abc, -2, 0, 11',
    service_areas: ['Claremont', 'C', 'newlands', 'Claremont'],
    availability: 'no',
  });
  assert.equal(payload.business_name.length, 120);
  assert.equal(payload.bio.length, 2000);
  assert.deepEqual(payload.trades, [3, 7, 11], 'deduped, junk and non-positive ids dropped');
  assert.deepEqual(payload.service_areas, ['Claremont', 'Newlands'.toLowerCase()], 'one-word areas and duplicates go');
  assert.equal(payload.available, false, "'no' is an answer, not an omission");
});

test('an answer the member left blank publishes nothing rather than an empty overwrite', async () => {
  const { deskSync } = harness();
  const payload = deskSync.publishPayload({ business_name: '   ', trades: [], service_areas: '', description: null });
  assert.deepEqual(payload, {}, 'seedProfile fills empty columns, so silence is the safe send');
});

// ------------------------------------------------------------------ requirement 4

test('a revoked provider is hidden, and no profile fields are republished while doing it', async () => {
  const { deskSync, state } = harness({
    application: application({ status: 'suspended', applicant: { full_name: 'Sipho', can_provider: false, can_host: false } }),
    profile: () => ({ ok: true, profile: { user_id: 412, verification: 'verified' }, problem: null }),
  });
  const out = await deskSync.sync({ application_id: 77, user_id: 412, requested_by: 11, attempts: 0 });

  assert.equal(out.status, 'synced');
  assert.equal(out.target, 'suspended');
  const push = state.publishes[0];
  assert.equal(push.body.verification, 'suspended', 'requirement 4: the desk state is what hides them');
  assert.deepEqual(push.body.profile, {}, 'hiding a provider is not an excuse to write their profile');
});

test('an account that never had a profile row is left without one', async () => {
  const { deskSync, state } = harness({
    application: application({ status: 'declined', applicant: { can_provider: false, can_host: false } }),
    profile: () => ({ ok: true, profile: null, problem: null }),
  });
  const out = await deskSync.sync({ application_id: 77, user_id: 412, requested_by: 11, attempts: 0 });

  assert.equal(out.status, 'void');
  assert.equal(state.publishes.length, 0, 'creating a directory row for a non-provider is the duplicate-profile bug');
  assert.equal(state.profileLooks, 1, 'the question was asked, and the answer was nothing to do');
});

test('a host decision owes nothing to the provider desk', async () => {
  const { deskSync, state } = harness();
  const row = await deskSync.open({ application: application({ kind: 'host' }), action: 'approve', requestedBy: 11 });
  assert.equal(row, null);
  assert.equal(state.declared.length, 0, 'a row nobody could ever drain is noise, not bookkeeping');
});

// ------------------------------------------------------------------ requirement 6

test('an unreachable provider desk leaves the row owed, with the reason and a bumped attempt', async () => {
  const { deskSync, state } = harness({
    publish: () => ({ ok: false, status: 0, created: false, seeded: [], problem: 'connect ECONNREFUSED 127.0.0.1:3300' }),
  });
  const out = await deskSync.sync({ application_id: 77, user_id: 412, requested_by: 11, attempts: 2 });

  assert.equal(out.status, 'owed', 'an outage is not a refusal: keep asking');
  assert.equal(out.target, 'verified');
  const set = state.sets.find((s) => s.status === 'owed');
  assert.ok(set.bumpAttempts, 'the backoff is computed from attempts in SQL');
  assert.match(set.lastError, /ECONNREFUSED/);
  assert.ok(state.logs.warn.some((l) => l.includes('attempts=3')));
});

test('a 4xx is parked for a human rather than dialled every minute', async () => {
  const { deskSync, state } = harness({
    publish: () => ({ ok: false, status: 403, created: false, seeded: [], problem: 'X-Internal-Token rejected' }),
  });
  const out = await deskSync.sync({ application_id: 77, user_id: 412, requested_by: 11, attempts: 0 });
  assert.equal(out.status, 'failed');
  assert.equal(out.problem, 'X-Internal-Token rejected', 'the peer\'s own words survive to the page');
  assert.ok(state.logs.error.some((l) => l.includes('refused app=77')));
  assert.equal(state.sets.filter((s) => s.status === 'failed').length, 1);
});

test('attempts stop at the ceiling and say so instead of looping forever', async () => {
  const { deskSync, state, repo } = harness({
    maxAttempts: 4,
    publish: () => ({ ok: false, status: 503, created: false, seeded: [], problem: 'provider desk restarting' }),
  });
  await repo.declare({ applicationId: 77, userId: 412, kind: 'provider', desk: 'provider', targetState: 'verified', requestedBy: 11 });
  state.rows.get('77').attempts = 3;
  const out = await deskSync.sync({ application_id: 77, user_id: 412, requested_by: 11, attempts: 3 });
  assert.equal(out.status, 'failed', 'the last attempt ends the automatic retries');
  assert.equal(state.sets.at(-1).status, 'failed');
  const shown = deskSync.present(state.rows.get('77'));
  assert.equal(shown.exhausted, true, 'the counter, not the status word, is what says the retries are done');
  assert.equal(shown.attempts, 4);
  assert.equal(shown.maxAttempts, 4);
  assert.equal(shown.canRetry, true, 'a parked row is exactly the row a person has to be able to push');

  const settled = deskSync.present({ application_id: 77, status: 'synced', target_state: 'verified', attempts: 4 });
  assert.equal(settled.exhausted, false, 'a published row has nothing left to retry');
  assert.equal(settled.canRetry, false);
});

test('a reviewer id is required before anything is published', async () => {
  const { deskSync, state } = harness({ application: application({ decided_by: null }) });
  const out = await deskSync.sync({ application_id: 77, user_id: 412, requested_by: null, attempts: 0 });
  assert.equal(out.status, 'owed');
  assert.match(out.problem, /no reviewer id/);
  assert.equal(state.publishes.length, 0, 'a directory entry with no name behind it is not published');
});

test('a grant read that fails keeps the row owed rather than guessing', async () => {
  const { deskSync, state } = harness({
    application: application({ status: 'approved', applicant: {} }),
    profile: () => ({ ok: false, profile: null, problem: 'account did not answer' }),
  });
  const out = await deskSync.sync({ application_id: 77, user_id: 412, requested_by: 11, attempts: 0 });
  assert.equal(out.status, 'owed');
  assert.match(out.problem, /account did not answer/);
  assert.equal(state.publishes.length, 0, 'unknown is not the same as ungranted, so nothing is written either way');
});

test('an application that is granted but not approved is not this queue\'s business', async () => {
  const { deskSync, state } = harness({ application: application({ status: 'pending' }) });
  const out = await deskSync.sync({ application_id: 77, user_id: 412, requested_by: 11, attempts: 0 });
  assert.equal(out.status, 'void');
  assert.equal(state.publishes.length, 0, 'the member is not yet a provider: their own desk state stands');
});

test('a non-provider row voids itself, so the queue converges on the truth', async () => {
  const { deskSync, state } = harness({ application: application({ kind: 'host' }) });
  const out = await deskSync.sync({ application_id: 77, user_id: 412, requested_by: 11, attempts: 0 });
  assert.equal(out.status, 'void');
  assert.equal(state.sets[0].status, 'void');
  assert.equal(state.sets[0].clearError, true);
});

// ------------------------------------------------------------------ the drain

test('one sick row cannot stall the rows behind it', async () => {
  const rows = [77, 78, 79].map((id) => ({ application_id: id, user_id: id + 1, requested_by: 11, attempts: 0 }));
  const { deskSync, state } = harness({
    due: rows,
    application: (id) => (id === 78 ? new Error('account timed out') : application({ id })),
    publish: () => ({ ok: true, status: 201, created: true, seeded: [], problem: null }),
  });
  const summary = await deskSync.drain();

  assert.deepEqual(summary, { scanned: 3, synced: 2, owed: 1, void: 0, failed: 0 });
  assert.equal(state.publishes.length, 2, 'the good rows went out even though the middle one threw');
  assert.equal(deskSync.running, false, 'and the guard is released so the next tick can run');
});

test('the timer does not run two drains over the same rows', async () => {
  const { deskSync, identity } = harness({ due: [{ application_id: 77, user_id: 412, requested_by: 11, attempts: 0 }] });
  let release;
  identity.application = () => new Promise((resolve) => { release = () => resolve(application()); });

  const first = deskSync.drain();
  const second = await deskSync.drain();
  assert.equal(second.skipped, 'already running');
  assert.equal(second.scanned, 0);
  release();
  assert.equal((await first).synced, 1);
});

test('the batch asks for due rows only, sized by the config', async () => {
  const { deskSync, state } = harness({ due: [] });
  await deskSync.drain();
  assert.equal(state.dueQuery.limit, 10);
  assert.equal(state.dueQuery.baseSeconds, 60, 'the backoff base follows the timer, not a magic number');
  assert.deepEqual(state.sets, [], 'an empty queue writes nothing');
});

// ------------------------------------------------------------------ retry and the panel

test('a manual retry re-arms the row and pushes it immediately', async () => {
  const { deskSync, state, repo } = harness({
    publish: () => ({ ok: true, status: 200, created: false, seeded: [], problem: null }),
  });
  await repo.declare({ applicationId: 77, userId: 412, kind: 'provider', desk: 'provider', targetState: 'verified', requestedBy: 11 });
  state.rows.get('77').status = 'failed';
  state.rows.get('77').attempts = 12;
  state.rows.get('77').last_error = 'old';

  const out = await deskSync.retry(ADMIN, 77);
  assert.equal(out.status, 'synced');
  const armed = state.sets[0];
  assert.equal(armed.status, 'owed');
  assert.equal(armed.clearError, true);
  assert.equal(armed.bumpAttempts, false, 'a human fixing the cause resets the clock by hand, not by attempts');
  assert.equal(state.publishes.length, 1, 'and the reviewer gets the answer while they are on the page');
});

test('only platform staff may retry a sync', async () => {
  const { deskSync } = harness();
  await assert.rejects(() => deskSync.retry({ id: 5, role: 'manager' }, 77), /platform staff/);
});

test('a row the outbox cannot read degrades to no panel rather than a broken page', async () => {
  const { deskSync, state } = harness({ getRowThrows: true });
  await assert.rejects(() => deskSync.retry(ADMIN, 77), /ops database is down/);
  assert.equal(deskSync.present(null), null, 'and the template is handed nothing, not an empty shell');
});

test('the panel words the two facts a reviewer can confuse', async () => {
  const { deskSync } = harness();
  const shown = deskSync.present({
    application_id: 77, user_id: 412, desk: 'provider', status: 'owed', target_state: 'verified',
    attempts: 2, last_error: 'ECONNREFUSED', updated_at: new Date(),
  });
  assert.equal(shown.statusWord, 'Waiting for the provider desk');
  assert.equal(shown.targetWord, 'Listed as verified');
  assert.equal(shown.open, true);
  assert.equal(shown.canRetry, true);
  assert.equal(shown.error, 'ECONNREFUSED');

  const done = deskSync.present({ application_id: 78, status: 'void', target_state: 'pending' });
  assert.match(done.voidReason, /no reviewer has approved/i);
  assert.equal(done.canRetry, false);
});

test('a bookkeeping failure never changes the sync outcome', async () => {
  const { deskSync, repo } = harness();
  repo.setState = async () => { throw new Error('ops write refused'); };
  const out = await deskSync.sync({ application_id: 77, user_id: 412, requested_by: 11, attempts: 0 });
  assert.equal(out.status, 'synced', 'the peer said yes; that is the fact the caller needs');
  assert.equal(out.row, null);
});

// ------------------------------------------------------- what the reviewer is shown

/** Read a source file from this service, for the wiring guards below. */
function src(rel) {
  return require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'src', rel), 'utf8');
}

test('a publication that never landed is on the page, not only in the log', async () => {
  const { svc, repo, state } = harness();
  await repo.declare({ applicationId: 77, userId: 412, kind: 'provider', desk: 'provider', targetState: 'verified', requestedBy: 11 });
  state.rows.get('77').status = 'failed';
  state.rows.get('77').last_error = 'X-Internal-Token rejected';

  const page = await svc.detail(ADMIN, 77);
  assert.equal(page.sync.status, 'failed');
  const line = page.warnings.find((w) => /has not taken this publication/.test(w.text));
  assert.ok(line, 'requirement 6: an approval the directory never received must be visible to a human');
  assert.match(line.text, /X-Internal-Token rejected/, 'with the peer\'s reason, so they know what to fix');
  assert.match(line.text, /cannot find them/);
});

test('a row that ran out of attempts gets the stopped-retrying sentence', async () => {
  const { svc, repo, state } = harness();
  await repo.declare({ applicationId: 77, userId: 412, kind: 'provider', desk: 'provider', targetState: 'verified', requestedBy: 11 });
  state.rows.get('77').status = 'failed';
  state.rows.get('77').attempts = 12;

  const page = await svc.detail(ADMIN, 77);
  const line = page.warnings.find((w) => /stopped after/.test(w.text));
  assert.ok(line, 'a ceiling and a refusal are different advice');
  assert.match(line.text, /12 attempts/);
});

test('the queue header counts the decisions still unpublished', async () => {
  const { svc, state } = harness();
  const page = await svc.queue(ADMIN, {});
  assert.deepEqual(page.syncStats, { owed_total: 1, failed_total: 0 });
  assert.equal(state.queueQuery.limit, ApplicationQueueService.PER_PAGE, 'one batched read for the page, and the stat is one GROUP BY');
  assert.equal(state.queueQuery.offset, 0);
});

test('an unreadable outbox costs a stat, not the approval queue', async () => {
  const { svc, deskSync } = harness();
  deskSync.repo.stats = async () => { throw new Error('ops database is down'); };
  const page = await svc.queue(ADMIN, {});
  assert.equal(page.syncStats, null, 'stats() swallows it and the page opens — a queue that cannot name a trade is still a queue');
  assert.equal(page.applications.length, 1);
});

// ----------------------------------------------------------------- the wiring

test('the outbox speaks only schema-qualified SQL and one statement per state change', () => {
  const sql = src('repositories/DeskSyncRepo.js');
  const tables = [...sql.matchAll(/(?:FROM|INTO|UPDATE)\s+([a-z_.]+)/g)].map((m) => m[1]);
  assert.ok(tables.length >= 6, `the repo actually touches the table, saw ${tables.join(', ')}`);
  for (const table of tables) {
    assert.equal(table, 'ops.desk_sync', `${table} is not schema-qualified`);
  }
  assert.match(sql, /ON CONFLICT \(application_id\) DO UPDATE/, 'a re-decision reuses the row: requirement 5');
  assert.match(sql, /attempts\s+= 0/, 'and a fresh decision gets a fresh retry budget');
  assert.match(sql, /status = ANY \(\$4::text\[\]\)/, 'the drain only ever reads the open statuses');
  assert.match(sql, /make_interval\(secs => \(GREATEST\(\$1::int \* LEAST\(attempts, \$2::int\), \$5::int\)\)\)/,
    'the wait grows, then stops growing — and a row just written by a reviewer\u2019s own click is left alone');
  assert.match(sql, /static SETTLE_SECONDS = 10;/, 'the settle floor is named, not buried in the SQL');
  assert.match(sql, /synced_at    = CASE WHEN \$2 = 'synced'/, 'the publish timestamp is set by the same write as the status');
});

test('a row the reviewer\u2019s own click is still pushing is not also due for the timer', async () => {
  const calls = [];
  const repo = new DeskSyncRepo({ db: { all: async (sql, params) => { calls.push({ sql, params }); return []; } } });
  await repo.due({ baseSeconds: 60, limit: 10 });
  const [base, ceiling, limit, statuses, settle] = calls[0].params;
  assert.equal(base, 60);
  assert.equal(ceiling, 6);
  assert.equal(limit, 10);
  assert.deepEqual(statuses, ['pending_decision', 'owed']);
  assert.equal(settle, DeskSyncRepo.SETTLE_SECONDS, 'the floor travels as a parameter, not as a literal in the SQL');
  assert.ok(calls[0].sql.includes('GREATEST($1::int * LEAST(attempts, $2::int), $5::int)'),
    'attempts 0 made a just-written row due at once, which is how one approval became two publications');
  await repo.due({ settleSeconds: 0 });
  assert.equal(calls[1].params[4], 0, 'a caller that has no inline attempt in flight can still ask for no floor');
});

test('the retry route is a POST behind CSRF and the staff guard', () => {
  const router = src('core/Router.js');
  const line = router.split(/\n/).find((l) => l.includes('/sync'));
  assert.ok(line, 'the retry route is registered');
  assert.match(line, /^\s*this\.http\.post\(/, 'a sync is a write, so it is not a GET a prefetch can trigger');
  assert.match(line, /formCsrf\(\)/, 'and it carries a token, like every other decision on this desk');
  assert.match(line, /pageGuard\(\)/);
  assert.match(line, /applications\.sync/);
});

test('the drain is on a timer, unref\u2019d, and can be switched off', () => {
  const server = src('server.js');
  assert.match(server, /this\.startDeskSync\(\);/, 'started with the desk, so owed rows do not wait for a click');
  assert.match(server, /timer\.unref\(\)/, 'a timer must not be what keeps the process alive');
  assert.match(server, /if \(!ms\)/, 'and CF_DESK_SYNC_INTERVAL_MS=0 leaves the rows to the retry button');
  assert.match(server, /\.catch\(\(err\) => this\.logger\.error\(`desk_sync sweep threw/, 'a throwing sweep cannot take the process with it');
});

test('the migration gives ops its own table and grants the app role its DML', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const file = path.join(__dirname, '..', '..', '..', 'db', 'migrations', '2026-12-16-desk-sync.sql');
  assert.ok(fs.existsSync(file), 'the outbox has a migration, not only a repository');
  const sql = fs.readFileSync(file, 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS ops\.desk_sync/);
  assert.match(sql, /application_id\s+BIGINT\s+PRIMARY KEY/i, 'keyed by application, which is what makes a replay land on one row');
  for (const column of ['user_id', 'kind', 'desk', 'target_state', 'status', 'attempts', 'last_error', 'requested_by', 'created_at', 'updated_at', 'synced_at']) {
    const defined = sql.split('\n').some((line) => line.trim().startsWith(`${column} `) && !line.trim().startsWith('--'));
    assert.ok(defined, `${column} is not a declared column`);
  }
  assert.match(sql, /GRANT/, 'acco_service is DML-only, so the grants are part of the migration');
  assert.match(sql, /desk_sync_due_idx/, 'the partial index the due scan needs');
});

// ------------------------------------------------------- the sentence on the redirect

/** A capture-shaped res, because the only output of a decision is a redirect with a notice. */
function capture() {
  const res = {
    redirected: null,
    statusCode: null,
    rendered: null,
    redirect(code, url) { this.statusCode = code; this.redirected = url; return this; },
    status(code) { this.statusCode = code; return this; },
    render(view, data) { this.rendered = { view, data }; return this; },
    setHeader() { return this; },
    end() { return this; },
  };
  return res;
}

async function noticeFor(syncResult) {
  const { svc, deskSync } = harness();
  deskSync.sync = async () => syncResult;
  const controller = new ApplicationQueueController({ applications: svc });
  const res = capture();
  await controller.decide({ user: ADMIN, params: { id: '24' }, body: { action: 'approve' }, query: {} }, res);
  const params = new URLSearchParams(res.redirected.split('?')[1]);
  return params.get('notice');
}

test('the decision sentence matches what the sync actually did', async () => {
  const published = await noticeFor({ status: 'synced', target: 'verified', problem: null });
  assert.match(published, /hosts can find them now/);
  assert.ok(!/no longer/.test(published));

  const hidden = await noticeFor({ status: 'synced', target: 'suspended', problem: null });
  assert.match(hidden, /hosts can no longer find them/, 'a suspension must not read like a publication');

  const queued = await noticeFor({ status: 'owed', target: 'verified', problem: 'provider is not answering' });
  assert.match(queued, /queued and will be retried \(provider is not answering\)/);

  const refused = await noticeFor({ status: 'failed', target: 'verified', problem: 'token rejected' });
  assert.match(refused, /refused the directory push \(token rejected\)/);
  assert.match(refused, /decision itself stands/, 'the reviewer is not invited to decide twice');

  const nothing = await noticeFor({ status: 'void', target: null, problem: null });
  assert.match(nothing, /Nothing needed publishing/);
});

test('the retry sentence distinguishes hiding from publishing', async () => {
  const { svc } = harness();
  svc.retrySync = async () => ({ status: 'synced', target: 'suspended', problem: null });
  const controller = new ApplicationQueueController({ applications: svc });
  const res = capture();
  await controller.sync({ user: ADMIN, params: { id: '24' }, body: {}, query: {} }, res);
  const notice = new URLSearchParams(res.redirected.split('?')[1]).get('notice');
  assert.match(notice, /Hidden — the provider desk closed the profile/);
});
