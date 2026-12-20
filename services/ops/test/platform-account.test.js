'use strict';

/**
 * The platform account on the console (Stage 1 §2.2, §3 of the roles brief).
 *
 * ops cannot create, remove or suspend the AccoFinder base account — that is settled inside Postgres. What this
 * file tests is the desk half of the promise, which is a different thing and equally load-bearing:
 *
 * 1. **The flag reaches the page.** `is_system` has to survive `IdentityClient.staffRecord` (which picks fields by
 *    name) and `UserAdminService.decorate`, or the view is hiding controls it has not been told about.
 * 2. **A refusal arrives as a refusal.** account answers `protected_account`, `last_admin` and
 *    `bootstrap_token_missing` with a 403 and a sentence that names the cause. The client used to rewrite every
 *    401/403 into a 500 about *our* token, which turned a designed refusal into a deployment mystery — and put
 *    the wrong words in the audit row for a month afterwards.
 * 3. **The page offers nothing that unmakes it.** Tested on rendered markup, scoped to the Actions section, because
 *    a substring probe over a whole page hits unrelated copy and proves nothing either way.
 *
 * No socket is opened: `http` is a recording fake, exactly as in `user-admin.test.js`.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const ejs = require('ejs');

const { IdentityClient } = require('../src/core/IdentityClient');
const { UserAdminService } = require('../src/services/UserAdminService');
const { HttpError } = require('../src/core/HttpError');
const { ViewHelpers } = require('../src/core/ViewHelpers');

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

/** A client over a fake transport. `reply` is the {status, data} every call answers with. */
function fakeClient(reply, seen) {
  return new IdentityClient({
    config: { internalSecret: 'probe', accountApi: 'http://127.0.0.1:8000', sessionCacheMs: 0, sessionCacheMax: 4 },
    logger: logger(),
    http: {
      get: async (url, headers) => {
        if (seen) seen.push({ method: 'GET', url, headers });
        return typeof reply === 'function' ? reply('GET', url) : reply;
      },
      post: async (url, body, headers) => {
        if (seen) seen.push({ method: 'POST', url, body, headers });
        return typeof reply === 'function' ? reply('POST', url) : reply;
      },
    },
  });
}

const BASE_ROW = {
  id: 1,
  email: 'ops-base@accofinder.com',
  full_name: 'AccoFinder',
  phone: '',
  role: 'admin',
  is_verified: true,
  is_suspended: false,
  can_host: false,
  can_provider: false,
  is_system: true,
  created_at: '2026-12-20 09:00:00',
};

// ------------------------------------------------------- the flag crosses the boundary

test('the platform flag reaches the row the console renders, and nothing infers it from the role word', () => {
  const staff = IdentityClient.staffRecord(BASE_ROW);
  assert.equal(staff.is_system, true, 'staffRecord picks fields by name, so an unlisted one is silently dropped');

  const svc = new UserAdminService({
    identity: {}, adminLog: { async record() {} }, config: {}, logger: logger(),
  });
  const platform = svc.decorate(staff);
  assert.equal(platform.is_platform, true);

  // The trap this key exists to avoid: a second administrator row, same role word, not the company.
  const ordinary = svc.decorate(IdentityClient.staffRecord({ ...BASE_ROW, id: 7, is_system: false }));
  assert.equal(ordinary.role, 'admin', 'same word as the platform account');
  assert.equal(ordinary.is_platform, false, 'and the desk still tells them apart');
  assert.equal(svc.decorate(IdentityClient.staffRecord({ ...BASE_ROW, is_system: undefined })).is_platform, false,
    'a peer that does not publish the flag reads as ordinary rather than as protected');
});

// ------------------------------------------------------------- refusals stay refusals

test('a 403 about the account is passed through with its own code, while a bad credential stays a fault here', async () => {
  const protectedReply = {
    status: 403,
    data: { error: { code: 'protected_account', message: 'The platform account cannot be suspended.' } },
  };
  await assert.rejects(() => fakeClient(protectedReply).admin(1, { action: 'suspend', admin_id: 2 }), (err) => {
    assert.equal(err.status, 403, 'the reviewer did nothing wrong with a credential, so this is not a 500');
    assert.equal(err.code, 'protected_account', 'the peer’s own code, so the audit row can be searched for it');
    assert.match(err.message, /cannot be suspended/, 'and the peer’s own sentence, not ours');
    return true;
  });

  const lastAdmin = { status: 403, data: { error: { code: 'last_admin', message: 'This is the only live administrator.' } } };
  await assert.rejects(() => fakeClient(lastAdmin).admin(4, { action: 'suspend', admin_id: 1 }), (err) => {
    assert.equal(err.code, 'last_admin');
    return true;
  });

  const secretMissing = { status: 403, data: { error: { code: 'bootstrap_token_missing', message: 'Needs X-Ops-Bootstrap-Token.' } } };
  await assert.rejects(() => fakeClient(secretMissing).admin(1, { action: 'set_email', admin_id: 1 }), (err) => {
    assert.equal(err.status, 403, 'an operator action the desk is not allowed to take is still an answer, not an outage');
    assert.equal(err.code, 'bootstrap_token_missing');
    return true;
  });

  // The one 403 that genuinely is this deployment's problem.
  const ours = { status: 403, data: { error: { code: 'bad_internal_token', message: 'Missing or wrong X-Internal-Token.' } } };
  await assert.rejects(() => fakeClient(ours).admin(1, { action: 'suspend', admin_id: 2 }), (err) => {
    assert.equal(err.status, 500);
    assert.equal(err.code, 'internal_token_rejected');
    assert.match(err.message, /our internal token/);
    return true;
  });

  // And a reply with no code at all stays on the credential side: an unexplained refusal is not a sentence to put
  // in front of a reviewer.
  assert.equal(IdentityClient.isCredentialRejection('http_403'), true);
  assert.equal(IdentityClient.isCredentialRejection('protected_account'), false);
  assert.equal(IdentityClient.isCredentialRejection(undefined), true);
});

// ------------------------------------------------------------------ the sheet card

test('the state door is read with one secret, and an unreadable one degrades to a card that says so', async () => {
  const seen = [];
  const state = {
    status: 200,
    data: {
      exists: true,
      user: BASE_ROW,
      recovery: {
        user_id: 1,
        valid: 8,
        spent_last_24h: 2,
        exhausted: false,
        kits: [{ kit_id: 'kit-20261220-090000-abc123', issued_at: '2026-12-20 09:00:00', total: 10, valid: 8, used: 2, voided: 0, expires_at: '2027-12-20 09:00:00' }],
      },
    },
  };
  const out = await fakeClient(state, seen).systemAccount();
  assert.equal(seen[0].url, '/api/internal/system-account');
  assert.equal(seen[0].headers['X-Internal-Token'], 'probe', 'the one secret this door takes');
  assert.equal(seen[0].headers['X-Ops-Bootstrap-Token'], undefined,
    'and deliberately not the setup secret: it is meant to be gone from the environment once the account exists, '
      + 'which is the whole reason this door was built');
  assert.equal(out.exists, true);
  assert.equal(out.user.id, '1');
  assert.equal(out.recovery.valid, 8, 'the count of live codes is the number the operator needs on screen');
  assert.equal(JSON.stringify(out).includes('kit-20261220-090000-abc123'), true);
  assert.equal(JSON.stringify(out).includes('password_hash'), false, 'no credential leaves the door in any shape');

  const absent = await fakeClient({ status: 200, data: { exists: false, next_step: { action: 'bootstrap' } } }).systemAccount();
  assert.deepEqual(absent, { exists: false }, 'an un-bootstrapped estate is an answer, not an error');

  assert.equal(await fakeClient({ status: 503, data: {} }).systemAccount(), null, 'a peer that will not answer degrades');
  assert.equal(await fakeClient(() => { throw new Error('connection refused'); }).systemAccount(), null);
});

test('the account page reads the sheet only for the account that has one', async () => {
  const calls = [];
  const identity = {
    async user(id) { return Number(id) === 1 ? { ...BASE_ROW } : { ...BASE_ROW, id: 9, is_system: false }; },
    async users() { return new Map(); },
    async userApplications() { return null; },
    async systemAccount() { calls.push('state'); return { exists: true, recovery: { valid: 8, kits: [{ kit_id: 'k', total: 10, valid: 8, used: 2, voided: 0 }] } }; },
  };
  const adminLog = { async forTarget() { return []; }, async record() {} };
  const svc = new UserAdminService({ identity, adminLog, config: {}, logger: logger() });

  const platformPage = await svc.profile(1);
  assert.equal(platformPage.user.is_platform, true);
  assert.equal(platformPage.platform.recovery.valid, 8);
  assert.deepEqual(calls, ['state'], 'one read for the account that owes one');

  const memberPage = await svc.profile(9);
  assert.equal(memberPage.user.is_platform, false);
  assert.equal(memberPage.platform, null);
  assert.deepEqual(calls, ['state'], 'a member page never asks how much of the recovery sheet is left');

  const quiet = new UserAdminService({
    identity: { ...identity, async systemAccount() { throw new HttpError(502, 'peer_error', 'account is down'); } },
    adminLog, config: {}, logger: logger(),
  });
  const degraded = await quiet.profile(1);
  assert.equal(degraded.platform, null, 'the page still opens when the state read fails');
});

// ----------------------------------------------------------------------- the audit row

test('a refused write is audited with the peer’s code and sentence, not with this desk’s guess', async () => {
  const rows = [];
  const identity = {
    async user() { return { ...BASE_ROW }; },
    async admin(user_id, payload) {
      throw new HttpError(403, 'protected_account', 'The platform account cannot be suspended.');
    },
  };
  const svc = new UserAdminService({
    identity,
    adminLog: { async record(row) { rows.push(row); return { id: rows.length }; }, async forTarget() { return []; } },
    config: {},
    logger: logger(),
  });

  await assert.rejects(() => svc.act({ admin: { id: 7 }, action: 'suspend', targetId: '1', reason: 'tidy up' }), (err) => {
    assert.equal(err.code, 'protected_account');
    return true;
  });

  assert.equal(rows.length, 1, 'the refusal is a fact about this platform and belongs in the log');
  assert.equal(rows[0].ok, false);
  assert.equal(rows[0].action, 'suspend');
  assert.match(rows[0].detail, /protected_account/, 'searchable by the code account used');
  assert.match(rows[0].detail, /cannot be suspended/, 'and readable as the operator saw it');
});

// ---------------------------------------------------------------------- the rendered page

const VIEW = path.join(__dirname, '..', 'src', 'views', 'admin-user.ejs');

function renderPage(userRow, platform) {
  const svc = new UserAdminService({
    identity: {}, adminLog: { async record() {} }, config: {}, logger: logger(),
  });
  return ejs.render(require('fs').readFileSync(VIEW, 'utf8'), {
    title: 'Member',
    user: { id: 7, full_name: 'Operator', email: 'op@accofinder.test' },
    profile: { user: svc.decorate(userRow), applications: [], history: [], platform },
    roles: UserAdminService.ROLES,
    roleCapability: UserAdminService.ROLE_CAPABILITY,
    canAdmin: true,
    adminId: 7,
    notice: null,
    error: null,
    active: 'users',
    fmt: new ViewHelpers({}),
    config: { accountUrl: 'http://127.0.0.1:8000' },
  }, { filename: VIEW });
}

/** Just the Actions section, because a probe over the whole page would match prose elsewhere. */
function actionsSection(html) {
  const start = html.indexOf('>Actions<');
  assert.notEqual(start, -1, 'the page has an Actions section at all');
  const end = html.indexOf('</section>', start);
  assert.notEqual(end, -1, 'and it closes');
  return html.slice(start, end);
}

test('the platform account’s page carries no control that could unmake it', () => {
  const actions = actionsSection(renderPage(BASE_ROW, {
    exists: true,
    recovery: { valid: 8, spent_last_24h: 0, exhausted: false, kits: [{ kit_id: 'kit-1', issued_at: '2026-12-20 09:00:00', total: 10, valid: 8, used: 2, voided: 0, expires_at: '2027-12-20 09:00:00' }] },
  }));

  for (const forbidden of ['/suspend', '/unsuspend', '/set-role', '/unverify']) {
    assert.equal(actions.includes(forbidden), false, `no form action for ${forbidden}: ${actions.slice(0, 400)}`);
  }
  assert.match(actions, /AccoFinder itself/, 'it says what the account is');
  assert.match(actions, /42501/, 'and names the thing that refuses, so the operator does not look for a checkbox');
  assert.match(actions, /8\s+of\s+10/, 'the sheet count is on the page, read from the door rather than guessed');
  assert.match(actions, /kit-1/, 'beside the kit it belongs to');
});

test('an ordinary administrator’s page still gets every control, and the sheet stays off it', () => {
  const html = renderPage({ ...BASE_ROW, id: 9, is_system: false }, null);
  const actions = actionsSection(html);

  assert.match(actions, /\/admin\/users\/9\/suspend/, 'the register is unchanged for everyone else');
  assert.match(actions, /\/admin\/users\/9\/unverify/);
  assert.match(actions, /\/admin\/users\/9\/set-role/);
  assert.equal(actions.includes('kit-1'), false, 'and no recovery-sheet detail leaks onto a member page');
});

test('a platform account whose mailbox is not proved is said so, with the one action that is allowed', () => {
  // exists:true with no kit: the account is there, the sheet was never printed (or was voided whole).
  const actions = actionsSection(renderPage({ ...BASE_ROW, is_verified: false }, { exists: true, recovery: null }));

  assert.match(actions, /cannot sign in/, 'the consequence is stated, not left for the operator to discover');
  assert.match(actions, /\/admin\/users\/1\/verify/, 'granting verification is offered');
  assert.equal(actions.includes('/unverify'), false, 'revoking it is not, because that would build a lockout');
  assert.match(actions, /no printed sheet/, 'a missing sheet is named as missing');
  assert.equal(/of\s+10/.test(actions), false, 'and never rendered as a count the estate does not have');
});

test('a sheet the desk could not read is reported as unreadable rather than as empty', () => {
  // profile() sets platform to null when the state door is down or refuses, and the page has to keep that
  // distinction: "0 codes left" would send an operator to rotate a sheet that may be perfectly good.
  const actions = actionsSection(renderPage(BASE_ROW, null));

  assert.match(actions, /could not be asked/, 'it says the read failed');
  assert.match(actions, /not saying .none/, 'and says so in the words an operator would act on');
  assert.equal(/codes still work/.test(actions), false, 'no count is invented for a number nobody read');
  assert.equal(actions.includes('/suspend'), false, 'the protected account still offers nothing dangerous');
});
