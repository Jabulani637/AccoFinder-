'use strict';

/**
 * The shape Azure App Service was measured sending, and the reading that shape needs.
 *
 * Separate from `client-address.test.js` because that file proves the walk against a front end that
 * behaves — a proxy that puts the caller into `X-Forwarded-For` and lets the walk find it. This one is
 * the finding: production's `X-Forwarded-For` does not hold the caller at all, so the walk alone charged
 * a machine and F11 stayed open after the code shipped. Every literal here came off
 * `GET /api/internal/ip-shape` on `acco-account-588` on 2026-12-20; the samples are in
 * `.scratch/remediation/P3-client-address-2026-12-20.md`.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const ClientAddress = require('../src/core/ClientAddress');
const Config = require('../src/core/Config');
const RequestBudget = require('../src/middleware/RequestBudget');

const CALLER = '203.0.113.9';
const FRONT_END = '20.87.80.141:49162';
const PEER = '169.254.120.9';

/** A production request as measured: believed peer, unusable XFF, the caller in `x-client-ip`. */
function azureRequest(caller = CALLER, over = {}) {
  return {
    ip: caller,
    socket: { remoteAddress: PEER },
    headers: { 'x-forwarded-for': FRONT_END, 'client-ip': FRONT_END, 'x-client-ip': caller, ...over },
  };
}

test('the header that holds the caller is read, and the one that does not is refused', () => {
  ClientAddress.configure('walk', []);
  try {
    const trace = ClientAddress.trace(PEER, {
      'x-forwarded-for': FRONT_END,
      'client-ip': FRONT_END,
      'x-client-ip': CALLER,
    });
    assert.equal(trace.address, CALLER, 'the caller, not the front end');
    assert.equal(trace.source, 'x-client-ip', 'and the door names the header that answered, because that is the fact a deployment has to audit afterwards');
    assert.equal(ClientAddress.classOf(trace.address), 'public', 'which is the pass condition the probe reads back');
    assert.notEqual(ClientAddress.fingerprint(trace.address), ClientAddress.fingerprint(FRONT_END), 'and it is not the address that was rotating');

    // The same request with the candidate list trimmed to the standard header alone: nothing usable, so the
    // peer is charged. Steady, but one bucket shared by every caller of the desk — the reason the default
    // lists two headers rather than only the polite one.
    const alone = ClientAddress.trace(PEER, { 'x-forwarded-for': FRONT_END }, [], 'walk', ['x-forwarded-for']);
    assert.equal(alone.address, PEER, 'the socket peer, which is all that header leaves behind');
    assert.equal(alone.source, 'peer', 'named as the peer instead of pretending to be a caller');
  } finally {
    ClientAddress.reset();
  }
});

test('an unparseable hop rejects its header and never walks left into what the caller wrote', () => {
  ClientAddress.configure('walk', []);
  try {
    // Measured: a forged `X-Forwarded-For: 8.8.8.8` arrives as `8.8.8.8, <front-end:port>` because the
    // platform appends to the right. Stepping left past the invalid hop to find something usable would
    // read 8.8.8.8 as a caller, which is every per-address limit on the estate turned into a suggestion
    // the caller can renew at will. This assertion is the reason the rejection is per header.
    const trace = ClientAddress.trace(PEER, {
      'x-forwarded-for': '8.8.8.8, 20.87.80.141:49163',
      'x-client-ip': '203.0.113.77, ' + CALLER,
    });
    assert.equal(trace.address, CALLER, 'charged to the platform answer, not to either forgery');
    assert.notEqual(trace.address, '8.8.8.8', 'the left-most hop of a rejected header is not an answer');
    assert.notEqual(trace.address, '203.0.113.77', 'nor is a forged entry that sits to the left of the real one');
    assert.equal(trace.source, 'x-client-ip');
  } finally {
    ClientAddress.reset();
  }
});

test('twelve Azure connections are one map budget, which is the finding in one number', () => {
  ClientAddress.configure('walk', []);
  try {
    const budget = new RequestBudget({ name: 'maps', requests: 5, windowMs: 60000 });
    const keys = new Set();
    let refused = 0;
    for (let i = 0; i < 12; i += 1) {
      const key = RequestBudget.byIp(azureRequest(CALLER, { 'x-forwarded-for': '20.87.80.14' + (i % 9) + ':4916' + i }));
      keys.add(key);
      if (!budget.take(key).allowed) refused += 1;
    }
    assert.deepEqual([...keys], [CALLER], 'twelve connections, one caller, one bucket');
    assert.equal(budget.windows.size, 1, 'one window in memory, where the shipped code held twelve');
    assert.equal(refused, 7, 'five allowed, seven refused: the ceiling engages for the first time');
  } finally {
    ClientAddress.reset();
  }
});

test('a second caller on the same desk is still a second bucket', () => {
  ClientAddress.configure('walk', []);
  try {
    const other = '197.234.1.17';
    assert.notEqual(RequestBudget.byIp(azureRequest(CALLER)), RequestBudget.byIp(azureRequest(other)),
      'the fix must not collapse the estate into one shared window, which is what charging a link-local peer would do');
  } finally {
    ClientAddress.reset();
  }
});

test('CF_IP_HEADERS is a deployment list, and a blank one is the default rather than no reading at all', () => {
  assert.deepEqual(ClientAddress.parseHeaderList('X-Client-IP, x-forwarded-for'), ['x-client-ip', 'x-forwarded-for'],
    'case-insensitive, and the order written is the order believed');
  assert.deepEqual(ClientAddress.parseHeaderList('client-ip client-ip'), ['client-ip'],
    'listed twice, read once: a chain is walked in order, so a duplicate would change the answer');
  assert.deepEqual(ClientAddress.parseHeaderList(''), ['x-forwarded-for', 'x-client-ip'],
    'an empty App Setting means the default, because a desk that reads no header is F11 with the panel closed');
  assert.deepEqual(ClientAddress.parseHeaderList('   ,,  '), ['x-forwarded-for', 'x-client-ip'], 'including a box of punctuation');
  assert.deepEqual(ClientAddress.normaliseHeaderList(['a', null, '', undefined, 'A']), ['a'],
    'junk dropped, spelling folded, order kept');

  ClientAddress.configure('walk', [], ClientAddress.parseHeaderList('x-forwarded-for'));
  try {
    assert.deepEqual(ClientAddress.settings.headers, ['x-forwarded-for'], 'configure stores what it was handed');
    assert.equal(ClientAddress.select(PEER, { 'x-forwarded-for': FRONT_END }), PEER,
      'and the reader obeys it, so an operator can retreat to the single-header reading without a deploy');
  } finally {
    ClientAddress.reset();
  }
  assert.deepEqual(ClientAddress.settings.headers, ['x-forwarded-for', 'x-client-ip'], 'reset restores the default order');
});

test('the address is read from the socket and the headers, never from Express', () => {
  ClientAddress.configure('walk', []);
  try {
    assert.equal(ClientAddress.fromRequest(azureRequest()), CALLER,
      'trust proxy = 1 exists on this app for the https scheme; req.ip would be the front end');

    const arrayed = azureRequest();
    arrayed.headers['x-client-ip'] = [CALLER];
    assert.equal(ClientAddress.fromRequest(arrayed), CALLER,
      'a header Node hands back as an array is read as one value, not as a chain joined into nonsense');

    const stranger = azureRequest();
    stranger.socket = { remoteAddress: '192.0.2.7' };
    stranger.ip = '192.0.2.7';
    assert.equal(ClientAddress.fromRequest(stranger), '192.0.2.7',
      'a public peer nobody listed gets its own address back, and every claim in its headers is ignored');
  } finally {
    ClientAddress.reset();
  }
});

test('the third setting reaches Config the way the other two do', () => {
  const bare = new Config({}, __dirname);
  assert.deepEqual(bare.ipHeaders, ['x-forwarded-for', 'x-client-ip'],
    'unset means the pair production needs, so a desk that sets nothing gets the fix rather than the defect');

  const configured = new Config({ CF_IP_HEADERS: 'cf-connecting-ip,x-client-ip' }, __dirname);
  assert.deepEqual(configured.ipHeaders, ['cf-connecting-ip', 'x-client-ip'],
    'a CDN in front of this desk becomes a setting change, not a code change');

  const blank = new Config({ CF_IP_HEADERS: '' }, __dirname);
  assert.deepEqual(blank.ipHeaders, ['x-forwarded-for', 'x-client-ip'], 'and an empty box is the default, never nothing');
});
