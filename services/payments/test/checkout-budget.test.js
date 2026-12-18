'use strict';

/**
 * The per-member allowance on the doors that dial a gateway (audit PHASE 4).
 *
 * `POST /api/mine/checkout` used to be a cookie away from an unlimited number of Paystack
 * transactions, and `POST /api/mine/rent/pay` was a cookie away from an unlimited number of
 * debit-order asks. Both pass the identity guard, so the only thing between a signed-in member
 * and a metered vendor plus a chargeback exposure was their own good intentions.
 *
 * What this file holds the line on, in the order the failure modes actually matter:
 *
 *   • an allowance is spent, then refused, and the refusal names a wait rather than a fault;
 *   • two members do not share a window — the key is the id, not the address, because a student
 *     house has one address and several people;
 *   • a key cannot be minted by the caller. `byUser` reads what the cookie guard wrote
 *     (`req.userId`), so the only way to buy a fresh window is to sign in as somebody else;
 *   • a window closes: the fourteenth minute of the hour is not the first;
 *   • the routes are the ones the header claims, and the mandate *cancellation* is not among
 *     them — a member ending their own debit authority is the safety valve on that page.
 *
 * As every test in this service, no Postgres and no HTTP: the limiter is driven directly and the
 * route table is read out of `core/Router.js` as text.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { RequestBudget } = require('../src/core/RequestBudget');

const ROUTER = path.join(__dirname, '..', 'src', 'core', 'Router.js');

const clock = (start = 1_700_000_000_000) => {
  const state = { at: start };
  return { now: () => state.at, advance: (ms) => { state.at += ms; } };
};

const moneyRoutes = [
  'POST /api/mine/checkout',
  'POST /api/mine/subscription',
  'POST /api/mine/rent/pay',
];

test('an allowance is spent and then refused, with a wait the page can show', () => {
  const time = clock();
  const notes = [];
  const budget = new RequestBudget({
    requests: 3, windowMs: 60_000, now: time.now, logger: { warn: (line) => notes.push(line) },
  });

  const first = budget.take(41);
  assert.equal(first.allowed, true, 'the first ask goes through');
  assert.equal(first.remaining, 2, 'and the page is told how much of the minute is left');

  budget.take(41);
  budget.take(41);

  const fourth = budget.take(41);
  assert.equal(fourth.allowed, false, 'the fourth in the same window is refused');
  assert.equal(fourth.remaining, 0, 'with nothing left to spend');
  assert.equal(fourth.retry_after_s, 60, 'and a whole window to wait, because the clock never moved');
  assert.deepEqual(budget.stats, { allowed: 3, refused: 1 }, 'the counters describe what happened');
  assert.equal(notes.length, 1, 'a refusal is logged, since an invisible limit reads as a broken button');
});

test('the key is the member, so a shared address is not a shared allowance', () => {
  const time = clock();
  const budget = new RequestBudget({ requests: 2, windowMs: 60_000, now: time.now });

  assert.equal(budget.take(7).allowed, true);
  assert.equal(budget.take(7).allowed, true);
  assert.equal(budget.take(7).allowed, false, 'member 7 has spent their minute');
  assert.equal(budget.take(8).allowed, true, 'and the flatmate on the same fibre line has not spent anything');
  assert.equal(budget.stats.allowed, 3, 'the two windows are counted apart');
});

test('byUser reads the id the cookie guard wrote and nothing the client sent', () => {
  assert.equal(RequestBudget.byUser({ userId: 12 }), 12, 'the guard sets req.userId (§4 identity)');
  assert.equal(RequestBudget.byUser({ user: { id: 13 } }), 13, 'or the identity object, same member');
  assert.equal(RequestBudget.byUser({ userId: 0, user: { id: 14 } }), 14,
    'a zero id is not an identity, so the object decides');
  assert.equal(RequestBudget.byUser({}), 'unknown',
    'and with no member at all one bucket is shared, which is the safe direction: an anonymous '
    + 'script cannot rotate keys, only be refused alongside every other anonymous script');

  const budget = new RequestBudget({ requests: 1, windowMs: 60_000, now: clock().now });
  assert.equal(budget.take(RequestBudget.byUser({ userId: 9, headers: { 'x-user-id': '10' } })).allowed, true);
  assert.equal(budget.take(RequestBudget.byUser({ userId: 9, headers: { 'x-user-id': '11' } })).allowed, false,
    'a header naming another member buys nothing — the key is never read off the request');
});

test('a window closes, so a limit is a rate and not a lifetime quota', () => {
  const time = clock();
  const budget = new RequestBudget({ requests: 2, windowMs: 60_000, now: time.now });

  budget.take(5);
  budget.take(5);
  assert.equal(budget.take(5).allowed, false);

  time.advance(59_000);
  assert.equal(budget.take(5).allowed, false, '59 s is still inside the window');

  time.advance(2_000);
  const later = budget.take(5);
  assert.equal(later.allowed, true, '61 s later the member may ask again');
  assert.equal(later.remaining, 1, 'with a fresh window, not a carried-over remainder');
});

test('the refusal is a 429 carrying a Retry-After and its own code', () => {
  const time = clock();
  const budget = new RequestBudget({ requests: 1, windowMs: 60_000, now: time.now });
  const headers = {};
  const res = { set: (key, value) => { headers[key] = value; } };
  let error = null;
  let passed = false;

  budget.middleware()({ userId: 3 }, res, () => { passed = true; });
  assert.equal(passed, true, 'the first ask continues down the route');
  assert.equal(headers['x-ratelimit-remaining'], '0');

  budget.middleware()({ userId: 3 }, res, (err) => { error = err; });
  assert.ok(error, 'the second ask is refused rather than silently queued');
  assert.equal(error.status, 429, 'the status a gateway rate-limit answers with');
  assert.equal(error.code, 'checkout_budget_exceeded',
    'a code of its own, so the desk can say "slow down" instead of "payments is broken"');
  assert.equal(headers['retry-after'], '60', 'and a header the browser will honour on its own');
  assert.match(error.message, /60s\./, 'the message names the wait, in the sentence the member reads');
});

test('the three doors that dial a gateway carry the allowance, and the valve does not', () => {
  const source = fs.readFileSync(ROUTER, 'utf8');

  for (const line of moneyRoutes) {
    const [method, route] = line.split(' ');
    const pattern = new RegExp(`this\\.http\\.${method.toLowerCase()}\\('${route}'?,?\\s*this\\.moneyGuard\\(\\)`);
    assert.match(source, pattern, `${line} is mounted with the per-member allowance`);
    assert.doesNotMatch(source, new RegExp(`this\\.http\\.${method.toLowerCase()}\\('${route}'?,?\\s*this\\.writeGuard\\(\\)`),
      `${line} has no second, unbudgeted mount`);
  }

  assert.match(source, /moneyGuard\(\)\s*\{\s*return \[\.\.\.this\.writeGuard\(\), this\.budget\.middleware\(\)\]/,
    'the allowance is added on top of the cookie guard and the fetch-header rule, never instead of them');

  assert.match(source, /post\('\/api\/mine\/rent\/mandate\/cancel', this\.writeGuard\(\)/,
    'ending a debit order is deliberately unbudgeted — a member must always be able to stop a rail');
  assert.match(source, /put\('\/api\/mine\/default-card', this\.writeGuard\(\)/,
    'so is naming a card: neither one dials a vendor for money');
});

test('the allowance is a setting, not a hard number nobody can raise', () => {
  const source = fs.readFileSync(ROUTER, 'utf8');
  assert.match(source, /CF_CHECKOUT_BUDGET_PER_MIN['"],\s*10\)/,
    'CF_CHECKOUT_BUDGET_PER_MIN tunes it, with the audited default in the same line');
  assert.match(source, /new RequestBudget\(\{[\s\S]{0,200}logger/,
    'and refusals reach the service logger, because a limit nobody sees is a support ticket');
});
