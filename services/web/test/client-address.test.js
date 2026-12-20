'use strict';

/**
 * F11 — whose address a per-caller limit charges, in the marketplace service.
 *
 * The table below is the same table `services/account/tests/cases.php` asserts against the PHP
 * original, and that is the point of this file: the identity service throttles logins and the
 * marketplace throttles the metered map proxy, and both have to mean the same thing by "the caller"
 * or one App Setting means two different things on one estate. The prose explaining *why* the rule is
 * shaped like this lives in `src/core/ClientAddress.js` and in the release report of 2026-12-19; what
 * lives here is the measurement, so a regression to right-most-hop reading shows up as a red case
 * rather than as a budget that quietly stops meaning anything.
 *
 * The last two cases are the ones specific to this service: that `RequestBudget` actually lands one
 * caller in one bucket across a burst that rotates the front-end hop (which is exactly what Azure did
 * to the shipped code, and the reason the map budget was defeated alongside the login limit), and
 * that a refusal is diagnosable from its log line without that line naming where anybody is.
 *
 * RFC 5737 documentation ranges stand in for the platform throughout: 203.0.113.0/24 holds callers,
 * 198.51.100.0/24 holds front ends. No address in this file is anybody's.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const ClientAddress = require('../src/core/ClientAddress');
const Config = require('../src/core/Config');
const RequestBudget = require('../src/middleware/RequestBudget');

const FRONT_ENDS = ['198.51.100.0/24'];
const CALLER = '203.0.113.9';
const NEAR = '198.51.100.21';
const FAR = '198.51.100.44';

test('the walk: the caller is the first hop that is not ours to believe', () => {
  assert.equal(ClientAddress.resolve(NEAR, `${CALLER}, ${NEAR}`, FRONT_ENDS), CALLER,
    'one believed hop: the entry to its left is who to charge — the case production is in');
  assert.equal(ClientAddress.resolve(FAR, `${CALLER}, ${FAR}, ${NEAR}`, FRONT_ENDS), CALLER,
    'two believed hops walk past both of them and still land on the caller');
  assert.equal(ClientAddress.resolve(NEAR, '', FRONT_ENDS), NEAR,
    'no header at all means the socket is the whole story');
  assert.equal(ClientAddress.resolve('127.0.0.1', `${CALLER}, 127.0.0.1`), CALLER,
    'loopback is believed without being listed, which is how the dev gateway keeps working');
});

test('the three ways a forwarding header goes wrong, none of which may be read as a caller', () => {
  assert.equal(ClientAddress.resolve('192.0.2.7', `${CALLER}, 192.0.2.7`, FRONT_ENDS), '192.0.2.7',
    'a peer outside the list is not believed, so the header it wrote is not read at all: the spoof '
      + 'defence the 2026-12-19 code already had, and the fix may not cost it');
  assert.equal(ClientAddress.resolve(NEAR, `10.1.2.3, ${CALLER}, ${NEAR}`, FRONT_ENDS), CALLER,
    'a caller who prepends a private address buys itself nothing — the walk never reaches it');
  assert.equal(ClientAddress.resolve(NEAR, `192.0.2.7, ${CALLER}, ${NEAR}`, FRONT_ENDS), CALLER,
    'nor does one who prepends a public one, which is the version that defeats a first-entry reader');
  assert.equal(ClientAddress.resolve(NEAR, `10.1.2.3, ${NEAR}`, FRONT_ENDS), '10.1.2.3',
    'and a chain of nothing but believed addresses ends at the left-most: the furthest thing there is');
});

test('an unset CF_TRUSTED_PROXIES is safe rather than merely different', () => {
  assert.equal(ClientAddress.resolve(NEAR, `${CALLER}, ${NEAR}`), NEAR,
    'with no trust list the walk refuses the header, so adding CF_TRUSTED_PROXIES cannot regress anything');
  assert.equal(ClientAddress.resolve('192.0.2.7', '203.0.113.9'), '192.0.2.7',
    'and a direct request from a caller that forged its own header is charged to the caller it is');
});

test('the two selectable readings exist so the answer is measured, not guessed', () => {
  assert.equal(ClientAddress.resolve(NEAR, `${CALLER}, ${FAR}`, FRONT_ENDS, 'last'), FAR,
    '`last` is the 2026-12-19 reading: it answers with the front-end hop, the address that changed per request');
  assert.equal(ClientAddress.resolve(NEAR, `10.1.2.3, ${CALLER}, ${NEAR}`, FRONT_ENDS, 'first'), '10.1.2.3',
    '`first` hands any caller a fresh counter for every guess, which is why it is a canary and not a default');
  assert.equal(ClientAddress.resolve(NEAR, `${CALLER}, ${FAR}, ${NEAR}`, FRONT_ENDS, 'walk'), CALLER,
    'while the walk answers the same way whatever order the front ends happen to append in');
});

test('the address primitives: normalisation, classes, digests and CIDR membership are decided once', () => {
  assert.deepEqual(ClientAddress.hops(' 203.0.113.9 ,, 198.51.100.21 '), [CALLER, NEAR],
    'blank hops are dropped and the left-to-right order is kept — a proxy that appends an empty entry is common');
  assert.deepEqual(ClientAddress.hops(''), [], 'no header is no hops, not one empty hop');
  assert.equal(ClientAddress.hops('[2001:db8::5%eth0]')[0], '2001:db8::5',
    'a bracketed v6 address with a zone id is one address, and the zone is local to the writer');
  assert.equal(ClientAddress.normalise(' \t203.0.113.9\n'), CALLER, 'and the value is trimmed before it is stored');
  assert.equal(ClientAddress.normalise('UPPER:Case'), 'upper:case', 'lower-cased, because v6 is');
  assert.equal(ClientAddress.normalise('9'.repeat(200)).length, 64,
    'capped, because this string becomes a bucket key: garbage in has to cost a bounded amount of memory');
  assert.equal(ClientAddress.normalise(null), '');

  assert.equal(ClientAddress.classOf(CALLER), 'public', 'a documentation range is still a public address as far as this gets');
  assert.equal(ClientAddress.classOf('127.0.0.1'), 'loopback');
  assert.equal(ClientAddress.classOf('::1'), 'loopback', 'including the v6 one');
  assert.equal(ClientAddress.classOf('127.9.9.9'), 'loopback', 'and the whole /8, not just the address people type');
  assert.equal(ClientAddress.classOf('10.20.30.40'), 'private');
  assert.equal(ClientAddress.classOf('172.16.0.1'), 'private', 'the middle of the three RFC 1918 ranges');
  assert.equal(ClientAddress.classOf('172.32.0.1'), 'public', 'and one above its top octet is not, which is the boundary a hex-drawn range gets wrong');
  assert.equal(ClientAddress.classOf('192.168.85.4'), 'private', 'the home-router range');
  assert.equal(ClientAddress.classOf('fd12::3'), 'private', 'including ULA on v6');
  assert.equal(ClientAddress.classOf('169.254.1.1'), 'link-local',
    'link-local, which is what a container network hands out when it has no route: naming it separately is '
      + 'what stops an operator being sent to the wrong fix');
  assert.equal(ClientAddress.classOf('fe80::42'), 'link-local', 'and its v6 form, zone id stripped upstream');
  assert.equal(ClientAddress.classOf('::ffff:127.0.0.1'), 'loopback',
    'a v4 peer arriving through a dual-stack socket answers as the v4 address it is — PHP reads it that way, '
      + 'and two runtimes that disagree about which machine they are on disagree about who to throttle');
  assert.equal(ClientAddress.classOf('240.0.0.1'), 'reserved', 'everything else non-routable is named as itself');
  assert.equal(ClientAddress.classOf(''), 'invalid', 'an absent address is invalid rather than public, so the warning fires instead of silence');
  assert.equal(ClientAddress.classOf('203.0.113.999'), 'invalid', 'and so is one that is not an address at all');

  const digest = ClientAddress.fingerprint(CALLER);
  assert.equal(digest.length, 12, 'the fingerprint is short enough to read in a log line');
  assert.equal(digest, ClientAddress.fingerprint(CALLER), 'and stable, so two lines about one address agree');
  assert.equal(digest, ClientAddress.fingerprint(' 203.0.113.9 '), 'with the surrounding whitespace ignored');
  assert.ok(!digest.includes('203.0.113.9'), 'and it never carries the address, because an IP is where a person is');
  assert.match(digest, /^[0-9a-f]+$/, 'so what leaves the process is hex, nothing else');
  assert.equal(ClientAddress.fingerprint(''), '', 'nothing in, nothing out');

  /*
   * The parity anchor. Everything above is self-consistent, which is not the same as agreeing with the
   * other runtime: the two files hash through different primitives (PHP's `hash()` and node's
   * `crypto`), and both truncate a lowercase-normalised value by a different route — PHP lowercases
   * inside `fingerprint`, this port lowercases inside `normalise`. So the digest for one address is
   * pinned here as a literal, and `services/account/tests/cases.php` pins the same literal. A change to
   * either implementation then fails a suite with a number in it, instead of quietly giving the estate
   * two fingerprints for one caller — which would split every address bucket in two, F11 arriving as a
   * consequence of the fix rather than of the defect.
   */
  assert.equal(digest, 'd861b7e91033', 'the literal the PHP suite prints for the same address');
  assert.equal(ClientAddress.fingerprint('2001:DB8::5'), ClientAddress.fingerprint('2001:db8::5'),
    'upper-case v6 is the same caller, so a header that capitalises its hex cannot buy a second bucket');

  assert.equal(ClientAddress.inCidr(NEAR, '198.51.100.0/24'), true, 'inside a /24');
  assert.equal(ClientAddress.inCidr('198.51.101.21', '198.51.100.0/24'), false, 'one octet over is outside it');
  assert.equal(ClientAddress.inCidr(NEAR, '198.51.100.21/32'), true, 'a single address matches itself');
  assert.equal(ClientAddress.inCidr(CALLER, '0.0.0.0/0'), true, 'and /0 is everything, which is what "*" is refusing to be');
  assert.equal(ClientAddress.inCidr(NEAR, '198.51.100.0/33'), false, 'a prefix longer than the address is a mistake, not a wildcard');
  assert.equal(ClientAddress.inCidr(NEAR, '2001:db8::/32'), false, 'the two families never match across each other');
  assert.equal(ClientAddress.inCidr('2001:db8:abcd::1', '2001:db8::/32'), true, 'and v6 membership works on the same bit rule');
  assert.equal(ClientAddress.inCidr('not-an-ip', '198.51.100.0/24'), false, 'with junk answered as no match rather than as a crash');

  assert.deepEqual(ClientAddress.parseTrustList('198.51.100.0/24,  20.30.40.50\n'), ['198.51.100.0/24', '20.30.40.50'],
    'one setting accepts commas, spaces and newlines, because it is typed into a portal text box');
  assert.deepEqual(ClientAddress.parseTrustList('  '), [], 'and an empty box is an empty list, not a list with one blank entry');
  assert.equal(ClientAddress.normaliseStrategy('WALK'), ClientAddress.STRATEGY_WALK,
    'the strategy is case-insensitive and an unknown word falls back to the default rather than to no throttling');
  assert.equal(ClientAddress.normaliseStrategy('every'), ClientAddress.STRATEGY_WALK,
    'including a plausible-sounding one that this code has never heard of');
});

test('isProxyPeer: believed because it is not routable, or because an operator named it — never because "*"', () => {
  assert.equal(ClientAddress.isProxyPeer('127.0.0.1', []), true, 'loopback needs no list');
  assert.equal(ClientAddress.isProxyPeer('10.1.2.3', []), true, 'private either, which is the local gateway');
  assert.equal(ClientAddress.isProxyPeer(NEAR, FRONT_ENDS), true, 'a public address only once it is listed');
  assert.equal(ClientAddress.isProxyPeer(CALLER, FRONT_ENDS), false, 'and a caller stays a caller');
  assert.equal(ClientAddress.isProxyPeer(CALLER, ['*']), false,
    '"believe everybody" is "let any script buy a fresh budget", so the wildcard is parsed and then ignored');
  assert.equal(ClientAddress.isProxyPeer('not-an-ip', ['not-an-ip']), false,
    'a value that is not an address is not a peer either, so junk cannot be believed into reading a header');
});

test('the boot-time settings are what the resolver answers with', (t) => {
  assert.equal(ClientAddress.settings.strategy, ClientAddress.STRATEGY_WALK, 'the default, before anyone configures it');
  ClientAddress.configure('last', FRONT_ENDS);
  assert.equal(ClientAddress.resolve(NEAR, `${CALLER}, ${FAR}`), FAR, 'strategy and list from the environment');
  ClientAddress.configure(null, null);
  assert.deepEqual(ClientAddress.settings.trusted, FRONT_ENDS, 'a missing half of a call leaves the other half alone');
  ClientAddress.reset();
  assert.deepEqual(ClientAddress.settings, {
    strategy: 'walk', trusted: [], headers: ['x-forwarded-for', 'x-client-ip'],
  }, 'and reset returns the class to its shipped state, header order included — the pair is a default, not an unset lever');
  t.after(() => ClientAddress.reset());
});

test('fromRequest: the socket peer is the only input a client cannot write', () => {
  ClientAddress.configure('walk', FRONT_ENDS);
  try {
    assert.equal(ClientAddress.fromRequest({
      socket: { remoteAddress: NEAR },
      headers: { 'x-forwarded-for': `10.1.2.3, ${CALLER}, ${NEAR}` },
    }), CALLER, 'the forged private hop is walked past, exactly as the PHP side reads it');
    assert.equal(ClientAddress.fromRequest({ socket: { remoteAddress: '192.0.2.7' }, headers: { 'x-forwarded-for': CALLER } }), '192.0.2.7',
      'an untrusted peer\'s header is not read at all');
    assert.equal(ClientAddress.fromRequest({ socket: { remoteAddress: NEAR }, headers: {} }), NEAR,
      'no header means no chain to interpret');
    assert.equal(ClientAddress.fromRequest({
      socket: { remoteAddress: NEAR }, headers: { 'x-forwarded-for': [CALLER, NEAR] },
    }), CALLER, 'a duplicated header arrives as an array from some servers, and both entries are hops');

    // The stand-in case, kept honest because the existing fakes depend on it.
    assert.equal(ClientAddress.fromRequest({ ip: '41.1.2.3', headers: {} }), '41.1.2.3',
      'a request with no socket — a unit-test stand-in — falls back to req.ip rather than to one shared bucket');
    assert.equal(ClientAddress.fromRequest({}), '', 'and with neither, no answer is better than a invented one');
  } finally {
    ClientAddress.reset();
  }
});

test('one caller, one map budget: the burst Azure rotated under the shipped code', () => {
  ClientAddress.configure('walk', FRONT_ENDS);
  try {
    const budget = new RequestBudget({ name: 'maps', requests: 5, windowMs: 60000 });
    const keys = new Set();
    let refused = 0;
    for (let i = 0; i < 12; i += 1) {
      // What App Service did on 2026-12-19: the peer and the right-most hop move per request.
      const hop = i % 2 === 0 ? NEAR : FAR;
      const key = RequestBudget.byIp({
        ip: hop, socket: { remoteAddress: hop }, headers: { 'x-forwarded-for': `${CALLER}, ${hop}` },
      });
      keys.add(key);
      if (!budget.take(key).allowed) refused += 1;
    }
    assert.deepEqual([...keys], [CALLER], 'twelve requests, one caller: every rotation lands on the same bucket');
    assert.equal(refused, 7, 'and the ceiling means something — five allowed, seven refused');
    assert.equal(budget.windows.size, 1, 'one window in memory, which is the whole defect in one number');
  } finally {
    ClientAddress.reset();
  }
});

test('the shipped reading is the defect, so the comparison has to stay runnable', () => {
  ClientAddress.configure('last', FRONT_ENDS);
  try {
    const budget = new RequestBudget({ name: 'maps', requests: 5, windowMs: 60000 });
    const keys = new Set();
    let refused = 0;
    for (let i = 0; i < 12; i += 1) {
      // The same twelve requests the case above just made, with one setting changed.
      const hop = i % 2 === 0 ? NEAR : FAR;
      const key = RequestBudget.byIp({
        ip: hop, socket: { remoteAddress: hop }, headers: { 'x-forwarded-for': `${CALLER}, ${hop}` },
      });
      keys.add(key);
      if (!budget.take(key).allowed) refused += 1;
    }
    assert.equal(keys.size, 2, 'CF_IP_STRATEGY=last splits the same twelve requests across the front ends, '
      + 'which is F11 in miniature and the reason the setting exists rather than a hard-coded answer');
    assert.equal(budget.windows.size, 2, 'and the budget holds one window per platform address for one caller');
    assert.equal(refused, 2, 'where the walk refused seven of these, the shipped reading refuses two: '
      + 'the ceiling is a function of how many buckets the caller is charged to, which is the whole finding');
  } finally {
    ClientAddress.reset();
  }
});

test('a stranger cannot rotate a header to buy a fresh window', () => {
  ClientAddress.configure('walk', FRONT_ENDS);
  try {
    const budget = new RequestBudget({ name: 'maps', requests: 2, windowMs: 60000 });
    const peer = '192.0.2.7';
    const results = [];
    for (let i = 0; i < 6; i += 1) {
      const key = RequestBudget.byIp({
        ip: peer, socket: { remoteAddress: peer }, headers: { 'x-forwarded-for': `203.0.113.${10 + i}, ${peer}` },
      });
      results.push(budget.take(key).allowed);
    }
    assert.deepEqual(results, [true, true, false, false, false, false],
      'six different forged callers, one peer that was never listed, and the second refusal is the fourth request');
    assert.equal(budget.windows.size, 1, 'charged to the machine that asked, every time');
  } finally {
    ClientAddress.reset();
  }
});

test('a neighbour is not punished for the caller\'s burst, and the log line names nobody', () => {
  const lines = [];
  const logger = { warn: (message, detail) => lines.push({ message, detail }) };
  ClientAddress.configure('walk', FRONT_ENDS);
  try {
    const budget = new RequestBudget({ name: 'maps', requests: 1, windowMs: 60000, logger });
    const middleware = budget.middleware();
    const headers = {};
    const res = { set: (k, v) => { headers[k] = v; } };

    let err = null;
    middleware({ socket: { remoteAddress: NEAR }, headers: { 'x-forwarded-for': `${CALLER}, ${NEAR}` }, ip: NEAR }, res, (e) => { err = e || null; });
    assert.equal(err, null, 'the first caller passes through');
    err = undefined;
    middleware({ socket: { remoteAddress: NEAR }, headers: { 'x-forwarded-for': `${CALLER}, ${NEAR}` }, ip: NEAR }, res, (e) => { err = e || null; });
    assert.equal(err && err.status, 429, 'the second from the same front end is refused on the same bucket');
    assert.equal(err.code, 'map_budget_exceeded');
    assert.equal(headers['retry-after'], '60', 'and it says when to come back');

    err = undefined;
    middleware({ socket: { remoteAddress: NEAR }, headers: { 'x-forwarded-for': `203.0.113.77, ${NEAR}` }, ip: NEAR }, res, (e) => { err = e || null; });
    assert.equal(err, null, 'while a different caller behind the same front end is untouched by it, which is the '
      + 'other half of the finding: one bucket per platform address punishes every member on the same hop');

    assert.equal(lines.length, 1, 'one refusal, logged once');
    assert.match(lines[0].message, /maps budget exhausted/);
    const detail = lines[0].detail;
    assert.equal(detail.caller, ClientAddress.fingerprint(CALLER),
      'the line carries the same digest the throttle key is built from, so a log and a probe can be joined');
    assert.equal(detail.caller_class, 'public', 'and the class, which is the half that says whether it is a caller at all');
    const printed = JSON.stringify(detail);
    for (const address of [CALLER, NEAR, '203.0.113.77']) {
      assert.ok(!printed.includes(address), `no address in the chain appears in the log line — ${address}`);
    }
    assert.ok(detail.retry_after_s > 0, 'with the retry window, which is the actionable part');

    /*
     * A key that is not an address — a user id, from a budget that has one — gets a digest and no class,
     * because `invalid` in a diagnostic reads as a finding rather than as a different kind of key. It is
     * still never the value: an id in a log line is a person, and a digest joins it to the burst.
     */
    const idLines = [];
    const idBudget = new RequestBudget({ name: 'report', requests: 1, windowMs: 60000,
      logger: { warn: (message, d) => idLines.push({ message, detail: d }) } });
    idBudget.take('user:44');
    idBudget.take('user:44');
    assert.equal(idLines.length, 1, 'the report budget refuses once too');
    assert.equal(idLines[0].detail.caller, ClientAddress.fingerprint('user:44'), 'digested');
    assert.equal(idLines[0].detail.caller_class, undefined, 'and no class invented for a key that is not an address');
    assert.ok(!JSON.stringify(idLines[0].detail).includes('user:44'), 'the id itself stays out of the line');
  } finally {
    ClientAddress.reset();
  }
});

test('the two settings web reads are the two portal and account read', () => {
  const bare = new Config({}, __dirname);
  assert.equal(bare.ipStrategy, 'walk', 'the default, so a deployment that sets nothing gets the fix rather than the defect');
  assert.deepEqual(bare.trustedProxies, [], 'and nothing is believed beyond the address classes');

  const configured = new Config({ CF_IP_STRATEGY: 'LAST', CF_TRUSTED_PROXIES: '198.51.100.0/24 20.30.40.50' }, __dirname);
  assert.equal(configured.ipStrategy, 'last', 'case does not matter, because it is typed into a portal');
  assert.deepEqual(configured.trustedProxies, ['198.51.100.0/24', '20.30.40.50'], 'space-separated as readily as comma-separated');

  const typo = new Config({ CF_IP_STRATEGY: 'trusted-first' }, __dirname);
  assert.equal(typo.ipStrategy, 'walk', 'an unknown strategy is the default, not no limit at all');
});
