'use strict';

/**
 * Q1 Stage-2 lane tests — the invariants the "Handed back" lane and the suspension rules rest on,
 * provable without a database. The live half (a real 409, a real banner) is stage2-proof.js.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const { Validators } = require('../src/core/Validators');
const { JobService } = require('../src/services/JobService');

const src = (rel) => fs.readFileSync(path.join(__dirname, '..', 'src', rel), 'utf8');

test('R15: "returned" is a legal ?state= but never a row-owner bucket', () => {
  assert.equal(Validators.jobState('returned'), 'returned');
  assert.equal(Validators.jobState('RETURNED'), 'returned');
  assert.equal(Validators.jobState('nonsense'), 'open', 'an unknown lane falls back to open, never to all');
  assert.ok(!('returned' in JobService.STATES),
    'STATES is the provider_id-owned read; a handed-back job has no provider_id left to match');
});

test('R15: the lane is read from the hand-back edge in history', () => {
  const repo = src('repositories/JobRepo.js');
  const body = repo.slice(repo.indexOf('async returned('), repo.indexOf('/** The tab number'));
  assert.match(body, /h\.by_user_id = \$1/, 'the lane is mine because I moved the row');
  assert.match(body, /h\.from_status = 'assigned' AND h\.to_status = 'approved'/, 'the hand-back edge, exactly');
  assert.doesNotMatch(body, /r\.provider_id = \$1/, 'and not by ownership — that column is already cleared');
  const count = repo.slice(repo.indexOf('async returnedCount('));
  assert.match(count, /by_user_id = \$1 AND from_status = 'assigned' AND to_status = 'approved'/,
    'the tab number must be the same predicate as the list, or the number lies');
});

test('R1: the 403 a suspended provider gets is the sentence the banner shows', () => {
  const service = src('services/JobService.js');
  const banner = src('views/partials/suspension-banner.ejs').replace(/<[^>]+>/g, '').split(/\s+/).join(' ');
  const [, sentence] = /throw new HttpError\(403, 'provider_suspended',\s*\n?\s*'([^']+)'/.exec(service) || [];
  assert.ok(sentence, 'accept() must refuse with a literal sentence, not a built one');
  assert.ok(banner.includes(sentence), `the banner and the API must not drift apart: ${banner.slice(0, 160)}`);
  assert.match(service, /if \(profile && profile\.verification === 'suspended'\)\s*\{?\s*\n?\s*throw new HttpError\(403/,
    'and the refusal belongs to accept(), before any row is touched');
});

test('R1: only accepting reads the suspension — completing and handing back do not', () => {
  const service = src('services/JobService.js');
  const slice = (name) => {
    const start = service.indexOf(`async ${name}(`);
    const next = service.indexOf('\n  async ', start + 1);
    return service.slice(start, next === -1 ? service.length : next);
  };
  assert.match(slice('accept'), /provider_suspended/);
  assert.doesNotMatch(slice('complete'), /suspended/, 'a repair in someone\'s house is never stopped by a flag');
  assert.doesNotMatch(slice('declineAssignment'), /suspended/);
  assert.doesNotMatch(slice('list'), /suspended/, 'reading is never blocked');
  assert.doesNotMatch(slice('detail'), /suspended/);
});

test('R3: the availability switch is guarded at the assign edge and nowhere else', () => {
  const requests = src('services/MaintenanceService.js');
  const guard = requests.slice(requests.indexOf("values.to === 'assigned'"), requests.indexOf("values.to === 'assigned'") + 1400);
  assert.match(guard, /if \(!assignee\.available\)/);
  assert.match(guard, /409, 'provider_unavailable'/);
  assert.match(guard, /assignee\.verification === 'suspended'/, 'suspension and availability are two separate refusals');
  const provider = src('repositories/ProviderRepo.js');
  assert.match(provider.slice(provider.indexOf('async setAvailability'), provider.indexOf('async categories')),
    /SET available = \$2/, 'the switch writes one column');
  assert.doesNotMatch(provider, /UPDATE maintenance\.service_request/, 'and never touches a job row');
});

test('R14: the done lane publishes both waits from one count query', () => {
  const repo = src('repositories/ProviderRepo.js');
  const counts = repo.slice(repo.indexOf('async stateCounts'), repo.indexOf('/** Next appointment'));
  assert.match(counts, /status IN \('completed','confirmed'\)\s*\)*?\s*AS done/s);
  assert.match(counts, /status = 'completed'\)\s*\n?\s*AS waiting/);
  assert.match(counts, /status = 'confirmed'\)\s*\n?\s*AS closed/);
  assert.doesNotMatch(counts, /ALTER|INSERT|UPDATE/, 'two labels, no new column');
});

/**
 * R4's client half, asserted where it lives. The live half — three real stale tabs — is in the Q1
 * execution record in `PROJECT-DESIGN/.../4-build-plan.md`; this is the half a later edit can undo
 * without anyone noticing, because the button looks enabled again and the second press is refused
 * by the server anyway.
 */
test('R4: a refusal locks the job, and the round trip ending cannot unlock it', () => {
  const client = fs.readFileSync(path.join(__dirname, '..', 'public', 'provider.js'), 'utf8');
  const r4 = client.slice(client.indexOf('async function r4('), client.indexOf('/** Collect a form'));
  assert.match(r4, /b\.disabled = true; b\.dataset\.stale = '1';/,
    'every control for this job is locked and marked, not just the pressed one');
  assert.match(r4, /catch \(reRead\)[\s\S]*reRead\.status === 404[\s\S]*R4_COPY\.approved/,
    'a re-read that 404s is the hand-back case, not an unknown error');

  const fin = client.slice(client.indexOf('} finally {'), client.indexOf('/** .pf-chips picker'));
  assert.match(fin, /if \(button\.dataset\.stale !== '1'\) button\.disabled = false;/,
    'the finally restores the label, but a stale lock stays locked');
  assert.doesNotMatch(fin, /button\.disabled = false;\s*button\.innerHTML = label;/,
    'the unconditional re-enable is the defect this test exists for');
});

test('R4: every state a job can move to has words, and none of them promises a resend', () => {
  const client = fs.readFileSync(path.join(__dirname, '..', 'public', 'provider.js'), 'utf8');
  const table = client.slice(client.indexOf('const R4_COPY'), client.indexOf('async function r4('));
  for (const status of ['in_progress', 'completed', 'confirmed', 'approved', 'declined', 'cancelled', 'assigned']) {
    assert.ok(table.includes(`${status}:`), `no sentence for a job that reached ${status}`);
  }
  assert.doesNotMatch(table, /Try again|click again|press again/i,
    'the buttons are locked by then; copy must not tell a provider to press them');
  for (const sentence of table.match(/text: '[^']+'/g) || []) {
    assert.match(sentence, /not sent|Nothing was changed|left your list|waiting for you/i,
      `a refusal must say what happened, not just that it failed: ${sentence}`);
  }
});
