'use strict';
/**
 * Tests for the settings-plan auditor (tools/deploy/make-settings-plan.mjs).
 *
 * The fixtures pin the two behaviours that let a deploy go quietly wrong, and that the previous
 * version of the tool got wrong:
 *  - a key mentioned only in a comment is NOT evidence that the code reads it (the retired
 *    CF_MFA_REQUIRED_ROLES class — the map set it, docblocks mentioned it, `includes` agreed), and
 *  - a read whose fallback is a dev-only host MUST be reported when the map is silent (the
 *    CF_OPS / CF_OPS_WEB_URL / CF_PROVIDER_INTERNAL class: no crash on Azure, just a peer
 *    address that points at a machine that does not exist).
 *
 * Run: node --test --test-concurrency=1 tools/deploy/make-settings-plan.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { audit, scanService, WAIVED } from './make-settings-plan.mjs';

function fixtureDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-plan-'));
  for (const [name, text] of Object.entries(files)) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
  return dir;
}
const kinds = (findings) => findings.map((f) => `${f.kind}:${f.key}`).sort();
const forService = (findings, service) => findings.filter((f) => f.service === service);

test('a key that appears only inside comments is not counted as read', () => {
  const dir = fixtureDir({
    'a.js': "// CF_GHOST=1 would fix it\n/* CF_GHOST */\nconst x = 1;\n",
    'b.py': "# CF_GHOST in a python comment\nx = 1\n",
  });
  const { mentioned, commentOnly } = scanService(dir);
  assert.equal(mentioned.has('CF_GHOST'), false);
  assert.equal(commentOnly.has('CF_GHOST'), true);
  const findings = audit({ web: { CF_GHOST: '1' } }, { web: dir });
  assert.deepEqual(kinds(forService(findings, 'web')), ['dead:CF_GHOST']);
  assert.match(findings[0].note, /comment/);
});

test('a commented-out read records nothing; a live read records the key and its default', () => {
  const dir = fixtureDir({
    'c.js': [
      "// this.str('CF_DEAD_ONE', 'http://127.0.0.1:9')",
      "/* this.url('CF_DEAD_TWO') */",
      "const a = this.str('CF_LIVE_HOST', 'http://127.0.0.1:3500');",
      "const b = this.url('CF_LIVE_BARE');",
    ].join('\n'),
  });
  const { reads } = scanService(dir);
  assert.equal(reads.has('CF_DEAD_ONE'), false);
  assert.equal(reads.has('CF_DEAD_TWO'), false);
  assert.equal(reads.get('CF_LIVE_HOST').defaulted, true);
  assert.equal(reads.get('CF_LIVE_BARE').defaulted, false);
  const findings = audit({ web: {} }, { web: dir });
  assert.deepEqual(kinds(forService(findings, 'web')), ['devhost:CF_LIVE_HOST', 'required:CF_LIVE_BARE']);
  assert.match(findings.find((f) => f.kind === 'devhost').value, /127\.0\.0\.1/);
});

test('a URL inside a string or a regex literal is not a comment, and hides no read', () => {
  const dir = fixtureDir({
    'd.js': [
      "const clean = host.replace(/https?:\\/\\//, '');",
      "const note = 'see http://docs.example.test for nothing';",
      "const api = this.str('CF_AFTER_REGEX', 'http://portal.accofinder.test');",
    ].join('\n'),
  });
  const { reads } = scanService(dir);
  assert.equal(reads.has('CF_AFTER_REGEX'), true, 'the read after the regex literal survived');
  const findings = audit({ web: {} }, { web: dir });
  assert.deepEqual(kinds(forService(findings, 'web')), ['devhost:CF_AFTER_REGEX']);
});

test('a DEFAULTS-style table supplies the default; a dev-host table entry is a finding', () => {
  const dir = fixtureDir({
    'e.js': [
      'const DEFAULTS = {',
      "  CF_TABLE_OK: 'real-value',",
      "  CF_TABLE_DEV: 'http://127.0.0.1:3100',",
      '};',
      "const a = this.get('CF_TABLE_OK');",
      'const b = this.get(\'CF_TABLE_DEV\');',
      "const c = this.get('CF_TABLE_MISSING');",
    ].join('\n'),
  });
  const findings = audit({ web: { CF_TABLE_MISSING: 'x' } }, { web: dir });
  assert.deepEqual(kinds(forService(findings, 'web')), ['devhost:CF_TABLE_DEV']);
});

test('a key read with no default anywhere, satisfied by the map, produces no finding', () => {
  const dir = fixtureDir({ 'f.js': "const b = this.url('CF_LIVE_BARE');\n" });
  const findings = audit({ web: { CF_LIVE_BARE: 'https://real.example' } }, { web: dir });
  assert.deepEqual(forService(findings, 'web'), []);
});

test('a manifest file (.json) is not evidence that the code reads a key', () => {
  const dir = fixtureDir({
    'package.json': '{ "scripts": { "dev": "CF_GHOST=1 node ." } }',
    'g.js': 'const x = 1;\n',
  });
  const findings = audit({ web: { CF_GHOST: '1' } }, { web: dir });
  assert.deepEqual(kinds(forService(findings, 'web')), ['dead:CF_GHOST']);
});

test('files under test/ and docs/ are not evidence either', () => {
  const dir = fixtureDir({
    'test/h.test.js': "this.str('CF_IN_TESTS');\n",
    'docs/note.md': 'CF_IN_TESTS\n',
    'h.js': 'const x = 1;\n',
  });
  const findings = audit({ web: { CF_IN_TESTS: '1' } }, { web: dir });
  assert.deepEqual(kinds(forService(findings, 'web')), ['dead:CF_IN_TESTS']);
});

test('the shipped waiver keeps staff CF_MARKET_SOURCE off the required list', () => {
  assert.ok(WAIVED.staff.CF_MARKET_SOURCE.length > 20, 'the waiver must carry a reason');
  const dir = fixtureDir({ 's.js': "this.marketSource = this.sourceMode('CF_MARKET_SOURCE');\n" });
  const findings = audit({ staff: {} }, { staff: dir });
  assert.deepEqual(forService(findings, 'staff'), []);
});
