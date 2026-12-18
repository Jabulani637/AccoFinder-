'use strict';

/**
 * What an access log line is allowed to know (privacy brief §4).
 *
 * The operations desk is the one place on the estate where a member of staff types a stranger's email
 * address or phone number into a box and presses enter — `GET /admin/users?q=…` — and the answer to that
 * search used to be written into the access log in full, next to the caller's own id. Log files outlive
 * requests: they are shipped, tailed by whoever holds the deployment slot, and kept after the search
 * itself has been forgotten. A screen that is allowed to know an address is not a screen that is allowed
 * to *record* one everywhere.
 *
 * So the line keeps everything the log is read for — which path, which parameter names, which member,
 * what status — and drops the values. These cases pin both halves of that: the leak is closed, and the
 * route still recognises itself.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { App } = require('../src/core/App');

const url = (path_, query = {}) => App.safeUrl({ path: path_, query });

test('a searched address never reaches the line, but the search itself still reads as a search', () => {
  const line = url('/admin/users', { q: 'clare@holder.co.za', page: '2' });

  assert.equal(line, '/admin/users?q,page');
  assert.equal(line.includes('clare'), false, 'the term is gone, not merely shortened');
  assert.equal(line.includes('holder.co.za'), false, 'and none of it survives as the domain either');
});

test('an invitation token in the path is cut to something that can still be correlated', () => {
  const token = 'a'.repeat(24) + 'b'.repeat(24);
  const line = url(`/invite/${token}`, {});

  assert.match(line, /^\/invite\/aaaaaa\.\.\.$/, 'six characters are enough to tie two lines about the same '
    + 'link together, and not enough to spend it');
  assert.equal(line.includes(token), false);
});

test('an ordinary route comes back unchanged, because a log nobody can read is not a control', () => {
  assert.equal(url('/admin/users/54', {}), '/admin/users/54');
  assert.equal(url('/api/admin/desk-sync', { status: 'failed' }), '/api/admin/desk-sync?status');
  assert.equal(url('/audit', {}), '/audit');
  assert.equal(url(undefined, {}), '/', 'a request with no path still answers with something');
});

test('the two places this desk writes a URL both go through the rule', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'App.js'), 'utf8');

  assert.match(source, /this\.logger\.info\(`\$\{req\.method\} \$\{App\.safeUrl\(req\)\}/,
    'the access line masks');
  assert.match(source, /this\.logger\.error\(`\$\{req\.method\} \$\{App\.safeUrl\(req\)\}/,
    'and so does the unhandled-failure line, which is the one that also writes a stack trace');
  assert.equal(source.includes('${req.originalUrl}'), false,
    'nothing in this file writes the raw URL any more — a half-converted logger is worse than an honest one, '
    + 'because the reader cannot tell which line to trust');
});
