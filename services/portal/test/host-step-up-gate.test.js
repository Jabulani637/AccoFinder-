'use strict';

/**
 * `SessionAuth.requireStepUp` — the second factor at the Host Portal's boundary (#64, roles brief §4).
 *
 * The rule being fixed here is where the factor lives. It used to be part of signing in: `/api/login` refused a
 * session to every account the legacy `role` column named, so a member approved to host after sign-up met a code
 * at their very first ordinary login, and a member whose desk had been withdrawn kept meeting one. Brief §4 asks
 * for the opposite shape, and this middleware is the whole of the portal's half of it — the account service
 * decides what a verification is worth and for how long; the portal only asks before it opens a guarded page.
 *
 * Four properties are worth pinning, because each is a way the gate could be quietly wrong:
 *   - nothing required means no redirect, so a member with no host desk is not sent anywhere;
 *   - a required-but-answered session passes on the marker alone, which is what stops the portal↔account bounce;
 *   - `fresh` is the sensitive-action arm: an old verification opens the desk but not the delete button;
 *   - the state is read on every request rather than from the identity cache, because it is the one answer here
 *     that changes between two consecutive requests.
 *
 * No Express, no database, no network: the gate is a function of the answer the account service gives, so the
 * identity client is replaced with exactly that.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { SessionAuth } = require('../src/core/SessionAuth');
const { HttpError } = require('../src/core/HttpError');

const ACCOUNT = 'http://account.accofinder.test';
const SELF = 'http://portal.accofinder.test';

/** The host desk, granted: without it `requireLandlord()` answers first and this gate never runs. */
const host = { id: 41, role: 'seeker', can_host: true, capabilities: ['host'] };

/**
 * @param {object|null|function} state what GET /api/internal/session/step-up answers, or a thrower
 * @param {string[]} reads recorded, one entry per state read, so the caching rule is measurable
 * @param {{fresh?: boolean}} [opts] the arm to build: `{fresh: true}` is the sensitive-action gate
 */
function gate(state, reads = [], opts = {}) {
  const auth = new SessionAuth({
    config: { urls: { account: ACCOUNT, self: SELF }, auth: { role: 'landlord', cacheMs: 60000 } },
    cookies: { session: () => 'tok' },
    identity: {
      validate: async () => host,
      stepUpState: async (token) => {
        reads.push(token);
        if (typeof state === 'function') return state(token);
        return state;
      },
    },
  });

  return auth.requireStepUp(opts);
}

/**
 * Runs one middleware over a request shaped the way `attach()` leaves it, and records what it decided.
 *
 * Two things here are not obvious and both were learned from a hung run. A gate that closes the response does not
 * call `next` — that is what closing means — so the driver must resolve on the response too, not only on the
 * callback, or the open cases pass and every closed one waits forever. And `Http.wrap` resolves the handler, so
 * `next(err)` lands a microtask later: the verdict is read after a tick, otherwise a request that ends up handed
 * to the error middleware reports as passed.
 */
async function drive(middleware, req = {}) {
  const out = { res: null, passed: false, error: null };
  let finish = () => {};
  const settled = new Promise((resolve) => { finish = resolve; });

  /** A response is a decision, but not until the wrapper's chain has drained. */
  const decided = () => setTimeout(finish, 0);

  const res = {
    statusCode: null,
    body: null,
    redirects: [],
    renders: [],
    status(code) { out.res = this; this.statusCode = code; decided(); return this; },
    redirect(codeOrUrl, maybeUrl) {
      out.res = this;
      this.redirects.push(maybeUrl === undefined ? codeOrUrl : [codeOrUrl, maybeUrl]);
      decided();
      return this;
    },
    json(body) { this.body = body; return this; },
    render(view, vars) { out.res = this; this.renders.push([view, vars]); decided(); return this; },
  };

  const headers = Object.assign({ host: 'portal.accofinder.test' }, req.headers);
  const request = Object.assign({
    method: 'GET',
    originalUrl: '/properties',
    user: host,
    token: 'tok',
    headers,
    get(name) { return headers[String(name).toLowerCase()]; },
  }, req, { headers });

  // `next` with no error is the last thing an open gate does, so it ends the run immediately.
  middleware(request, res, (err) => {
    if (err) out.error = err; else out.passed = true;
    out.res = res;
    finish();
  });

  // Nothing decided either way means the gate is waiting on an identity call that never answers: a hung request
  // is a finding, not a test that runs until the runner is killed.
  await Promise.race([settled, new Promise((resolve) => setTimeout(resolve, 2000))]);

  return out;
}

const ANSWERED = { required: true, verified_at: '2026-12-16 09:00:00+00', fresh: false };
const UNANSWERED = { required: true, verified_at: null, fresh: false };

test('nothing required means nothing asked of the member', async () => {
  const reads = [];
  const { passed, res } = await drive(gate({ required: false, verified_at: null, fresh: false }, reads));

  assert.equal(passed, true, 'the guarded route carries on');
  assert.deepEqual(res.redirects, [], 'and nothing is redirected');
  assert.equal(reads.length, 1, 'the desk still asks once, because required is the grant and the grant can vanish');
});

test('a required step-up sends the browser to the account service naming the page it wanted', async () => {
  const { res, passed } = await drive(gate(UNANSWERED), { originalUrl: '/housing/allocations' });

  assert.equal(passed, false, 'the guarded page stays shut');
  assert.deepEqual(res.redirects, [[302,
    `${ACCOUNT}/mfa/step-up?next=${encodeURIComponent(`${SELF}/housing/allocations`)}`]]);
});

test('a verification the session already holds opens the desk without asking again', async () => {
  /* Brief §4's "remember successful verification securely, using an appropriate session-bound mechanism". Only
     the marker's existence is asked on an ordinary page, so a member who answered at ten reads their listings at
     seventeen without a second code. */
  const { passed, res } = await drive(gate(ANSWERED));

  assert.equal(passed, true, 'an answered step is not asked twice in one session');
  assert.deepEqual(res.redirects, []);
});

test('a sensitive action refuses a verification that has aged out of the window', async () => {
  /* The same marker, asked twice: `sensitiveForm` mounts the gate with `{fresh: true}`, which is the whole of the
     difference between reading a register and deleting a building. ANSWERED is the state that opens an ordinary
     page, so it is exactly the state this arm has to reject. */
  const middleware = gate(ANSWERED, [], { fresh: true });
  const { res, passed } = await drive(middleware, {
    method: 'POST',
    originalUrl: '/housing/buildings/7/delete',
    headers: { referer: `${SELF}/housing` },
  });

  assert.equal(passed, false, 'a delete does not run on a factor answered hours ago');
  // 303 rather than 302: the request had a body, and a redirect after a post must be followed with a GET instead
  // of resending it. The member comes back to the screen and presses the button again — which is the point.
  assert.equal(res.redirects[0][0], 303, 'a post is redirected with See Other');
  assert.match(res.redirects[0][1], /again=1$/, 'and the page is told this is the second ask');
  assert.ok(res.redirects[0][1].includes(encodeURIComponent(`${SELF}/housing`)),
    'back to the screen they came from, not at the route that destroys the row');
});

test('a fresh verification answers the sensitive action', async () => {
  const middleware = gate({ required: true, verified_at: '2026-12-16 10:22:00+00', fresh: true }, [], { fresh: true });
  const { passed } = await drive(middleware, { method: 'POST', originalUrl: '/contracts/3/revoke' });

  assert.equal(passed, true);
});

test('a session the account no longer holds is signed out rather than offered a code', async () => {
  /* null is the account's 401. `requireLandlord()` can let a request through on a cached identity for up to 60 s,
     so this is where the portal finds out the credential really ended. A code screen would invite the member to
     answer a factor against no session at all. */
  const { res } = await drive(gate(null));

  assert.equal(res.redirects.length, 1, 'one redirect');
  assert.match(String(res.redirects[0]), new RegExp(`^${ACCOUNT.replace(/\./g, '\\.')}\\/login\\?next=`));
});

test('an API caller gets the same instruction as JSON, never a redirect', async () => {
  const { res, error } = await drive(gate(UNANSWERED), { isApi: true, originalUrl: '/api/rent' });

  assert.equal(error, null, 'it answers rather than throwing');
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.error.code, 'step_up_required');
  assert.equal(res.body.error.details.next_step.action, 'step_up');
  assert.equal(res.body.error.details.next_step.url,
    `${ACCOUNT}/mfa/step-up?next=${encodeURIComponent(`${SELF}/api/rent`)}`);
});

test('the state is read on every guarded request, never from the identity cache', async () => {
  /* `IdentityClient.validate` may answer from a 60 s copy and that is right for identity. It would be wrong here:
     the moment the member types the code the answer changes, and a cached no would bounce them back to a screen
     they have just left while a cached yes would keep the desk open after a logout. */
  const reads = [];
  const middleware = gate(UNANSWERED, reads);
  await drive(middleware);
  await drive(middleware);

  assert.deepEqual(reads, ['tok', 'tok'], 'two requests, two reads of the same session');
});

test('an unreachable identity service fails closed', async () => {
  const middleware = gate(() => {
    throw new HttpError(503, 'identity_unavailable', 'The identity service is not responding — try again in a moment');
  });
  const { passed, error } = await drive(middleware);

  assert.equal(passed, false, 'a step-up that cannot be checked is not a step-up that passed');
  assert.equal(error?.code, 'identity_unavailable');
});

test('a signed-in non-host never reaches this gate', async () => {
  // The order in Portal.js is requireLandlord then requireStepUp: this asserts the pair does not invert into a
  // code screen for somebody who has no host desk to open. The denial comes from the first middleware, and no
  // step-up read happens.
  const reads = [];
  const auth = new SessionAuth({
    config: { urls: { account: ACCOUNT, self: SELF }, auth: { role: 'landlord', cacheMs: 60000 } },
    cookies: { session: () => 'tok' },
    identity: { validate: async () => host, stepUpState: async () => { reads.push('x'); return UNANSWERED; } },
  });
  const denial = auth.denialFor({ id: 42, role: 'seeker', can_host: false, capabilities: [] });

  assert.equal(denial.reason, 'role', 'the desk question is answered by the grant');
  const { passed } = await drive(auth.requireStepUp(), { user: null });
  assert.equal(passed, false, 'and with no user at all the gate sends the browser to sign-in');
  assert.equal(reads.length, 0, 'without spending a read of a session it cannot stamp');
});
