'use strict';

/**
 * The engine holds one member's address in one table (`notify.recipient_contact`) so it can
 * post an email or an SMS. Everywhere else an address can leak out of that row — a display
 * card for a person who never signed in, a delivery receipt in a log file — it is a copy
 * nobody needed. These tests keep the copies at zero.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { Transport } = require('../src/transports/Transport');
const { IdentityClient } = require('../src/core/IdentityClient');

const config = {
  accountInternalUrl: 'http://127.0.0.1:8000',
  accountUrl: '',
  internalSecret: 'test-secret',
  sessionCacheMs: 60000,
  breaker: { threshold: 5, openMs: 1000 },
};

test('a receipt names the address without repeating it', () => {
  assert.equal(Transport.redact('thandi.dev@example.co.za'), 't******@example.co.za');
  assert.equal(Transport.redact('+27 84 555 1234'), '...1234');
  assert.equal(Transport.redact('a@b.co'), '***@b.co');
  assert.equal(Transport.redact(''), '');
  assert.equal(Transport.redact(null), '');
  const masked = Transport.redact('someone.private@accofinder.example');
  assert.ok(!masked.includes('someone.private'), 'the local part must not survive the receipt');
});

test('a display card carries no contact details, even if account starts sending them', async () => {
  const http = {
    get: async () => ({
      problem: null,
      status: 200,
      body: { user: { id: 9, full_name: 'Thandi Nkosi', role: 'seeker', email: 'thandi.dev@example.co.za', phone: '+27845551234' } },
    }),
  };
  const card = await new IdentityClient({ config, http }).user(9);
  assert.equal(card.full_name, 'Thandi Nkosi');
  assert.equal(Object.hasOwn(card, 'email'), false);
  assert.equal(Object.hasOwn(card, 'phone'), false);
});

test('no transport writes a raw delivery address into the log', () => {
  const dir = path.join(__dirname, '..', 'src', 'transports');
  for (const file of fs.readdirSync(dir).filter((f) => f.endsWith('.js'))) {
    const src = fs.readFileSync(path.join(dir, file), 'utf8');
    src.split('\n').forEach((line, index) => {
      if (!/logger\.(info|warn|error)/.test(line)) return;
      assert.doesNotMatch(line, /=\$\{(message\.)?to\}/,
        `${file}:${index + 1} logs a raw address — wrap it in Transport.redact()`);
    });
  }
});
