'use strict';

/**
 * What a desk says when its database password was never configured.
 *
 * `CF_DB_PASSWORD` lost its compiled-in fallback on 2026-12-20, so an unset setting now means an empty
 * password. Empty is not a value Postgres rejects politely: pg's SCRAM client throws
 * `SASL: SCRAM-SERVER-FIRST-MESSAGE: client password must be a string`, which is a sentence about a
 * JavaScript type. A log full of that reads as "the database is broken" and sends an operator to the
 * firewall, the image and the connection string instead of the one blank App Setting.
 *
 * `Db.explain()` names the setting. These cases pin that it does so for the two credential shapes
 * (`client password must be a string` and a real `password authentication failed`), that it stays silent
 * for errors that are not about credentials — a timeout must not be misreported as a configuration fault —
 * that a configured password changes nothing, and that no value is ever printed.
 *
 * The last case is the measurement itself and is opt-in: CI has no cluster, so it runs only under
 * `CF_DB_PROOF=1` against this machine's Postgres. Recorded 2026-12-20 as
 * `.scratch/qa/20-empty-db-password.log`.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const Db = require('../src/core/Db');

/** A Db whose pool never runs, so only the error path is exercised. */
const stubbed = ({ password, thrown }) => {
  const db = new Db({ dbConfig: { user: 'acco_service', password }, logger: null });
  db.pool = { query: async () => { throw thrown; }, on: () => {} };
  return db;
};

const scram = () => new Error('SASL: SCRAM-SERVER-FIRST-MESSAGE: client password must be a string');
const refused = () => Object.assign(new Error('password authentication failed for user "acco_service"'), { code: '28P01' });

test('an unset password is reported as the setting it is', async () => {
  const db = stubbed({ password: '', thrown: scram() });
  await assert.rejects(() => db.query('SELECT 1'), (err) => {
    assert.match(err.message, /^CF_DB_PASSWORD is not set, so the pool cannot authenticate as acco_service — /);
    return true;
  });
});

test('a configured-but-wrong password keeps its own sentence', async () => {
  const db = stubbed({ password: 'something-set', thrown: refused() });
  await assert.rejects(() => db.query('SELECT 1'), (err) => {
    assert.equal(err.message, 'password authentication failed for user "acco_service"',
      'the desk has a password, so naming CF_DB_PASSWORD would be a lie');
    return true;
  });
});

test('a password failure on a desk with no password named is also explained', async () => {
  const db = stubbed({ password: undefined, thrown: refused() });
  await assert.rejects(() => db.query('SELECT 1'), (err) => {
    assert.ok(err.message.startsWith('CF_DB_PASSWORD is not set'), err.message);
    assert.ok(err.message.includes('password authentication failed'));
    return true;
  });
});

test('a failure that is not about credentials is left alone', async () => {
  for (const thrown of [
    Object.assign(new Error('connect ETIMEDOUT 20.80.x.x:5432'), { code: 'ETIMEDOUT' }),
    Object.assign(new Error('connection terminated unexpectedly'), { code: '57P01' }),
  ]) {
    const db = stubbed({ password: '', thrown });
    await assert.rejects(() => db.query('SELECT 1'), (err) => {
      assert.equal(err.message, thrown.message, 'no setting is blamed for a network fault');
      return true;
    });
  }
});

test('the explanation adds a name and nothing else', () => {
  const db = new Db({ dbConfig: { user: 'acco_service', password: '' }, logger: null });
  const original = 'password authentication failed for user "acco_service"';
  const err = db.explain(new Error(original));
  assert.equal(err.message,
    'CF_DB_PASSWORD is not set, so the pool cannot authenticate as acco_service — ' + original,
    'an exact composition is the proof that no credential value is interpolated into what gets logged');
});

test('a real cluster refuses an empty password with the SCRAM sentence', { skip: process.env.CF_DB_PROOF !== '1' }, async () => {
  const { Client } = require('pg');
  const client = new Client({
    host: '127.0.0.1', port: 5433, database: 'accofinder',
    user: 'acco_service', password: '', application_name: 'accofinder-empty-password-proof',
  });
  const message = await client.connect().then(() => 'CONNECTED', (err) => err.message);
  const db = new Db({ dbConfig: { user: 'acco_service', password: '' }, logger: null });
  const explained = db.explain(Object.assign(new Error(message), {}));
  assert.match(explained.message, /^CF_DB_PASSWORD is not set/);
  await client.end().catch(() => {});
});
