'use strict';

/**
 * Phase 4, §5's "landlord reply time" as it leaves the portal — the batch door `services/web` calls.
 *
 * `test/negotiation-sql.test.js` proves what the database is asked to work out. This file proves the
 * three things that decide whether a seeker's comparison page can be honest about it:
 *
 * - **The batch is a list of units, and nothing else.** A hand-edited `?ids=` string must not reach a
 *   statement as anything but positive integers, and it must be capped, because the caller is a
 *   four-unit comparison and not a way to read the table.
 * - **The reply names no person.** Six fields about a unit: threads, offers asked, offers answered,
 *   still waiting, and the middle/average of the hours between. A name, a seeker id, a rent or a
 *   landlord's private floor in that body would be a different product than the one §5 describes —
 *   "rank the places on what a seeker can check", not "publish the account behind them".
 * - **An unanswered unit is present, and an un-offered unit is absent.** Those two look identical in
 *   a map that drops zeros, and they are the two sentences a seeker most needs to tell apart.
 *
 * No Postgres and no HTTP server: the repository is replaced by the answer it would have sent, and the
 * controller is called the way the router would.
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { NegotiationController } = require('../src/controllers/NegotiationController');
const { NegotiationService } = require('../src/services/NegotiationService');
const { HttpError } = require('../src/core/HttpError');

/** A service that only knows how to answer the reply-time question, and remembers what it was asked. */
function stub(answers = new Map()) {
  const asked = [];
  return {
    asked,
    async responseTimes(ids) { asked.push(ids); return answers; },
  };
}

function controller(service) {
  return new NegotiationController({ negotiationService: service });
}

function res() {
  const sent = {};
  return {
    sent,
    status(code) { sent.status = code; return this; },
    json(body) { sent.body = body; return this; },
  };
}

const req = (query) => ({ query, params: {}, headers: {} });

const SEVEN = {
  listing_id: '7', threads: 5, asked: 4, answered: 3, awaiting: 1,
  median_hours: 6.5, avg_hours: 9.12,
};

test('the batch of units is parsed, cleaned and capped before anything is asked for', () => {
  assert.deepEqual(NegotiationController.batchIds('12,13,14'), [12, 13, 14]);
  assert.deepEqual(NegotiationController.batchIds('12, 12 ,13'), [12, 13],
    'a repeated id is asked about once');
  assert.deepEqual(NegotiationController.batchIds('12,zero,,9.5,-3,0,'), [12],
    'and nothing that is not a positive integer survives to the statement');
  assert.deepEqual(NegotiationController.batchIds(['7', 8, 'x']), [7, 8], 'an array is a list too');
  assert.deepEqual(NegotiationController.batchIds(undefined), [], 'no parameter is no units');
  assert.equal(NegotiationController.batchIds(Array.from({ length: 90 }, (_, i) => i + 1)).length,
    NegotiationController.MAX_BATCH,
    `the cap is ${NegotiationController.MAX_BATCH}, however long the list arrives as`);
});

test('GET /internal/response-times answers with counts and hours about units, and nothing else',
  async () => {
    const service = stub(new Map([['7', SEVEN]]));
    const out = res();
    await controller(service).internalResponseTimes(req({ ids: '7,9' }), out);

    assert.equal(out.sent.status, 200);
    assert.deepEqual(service.asked, [[7, 9]], 'the ids asked for are the ids measured');
    const body = out.sent.body;
    assert.deepEqual(body.responses, [{ ...SEVEN }],
      'an id with no threads is simply absent — the page reads that as "nobody has offered here yet"');
    assert.equal(body.requested, 2, 'and the reply says how many were asked about, so "absent" is provable');
    assert.equal(body.count, 1);

    for (const field of Object.keys(body.responses[0])) {
      assert.ok(['listing_id', 'threads', 'asked', 'answered', 'awaiting',
        'median_hours', 'avg_hours'].includes(field),
      `§5 sends counts and hours; ${field} is neither`);
    }
    const wire = JSON.stringify(body);
    for (const secret of ['applicant_id', 'landlord_id', 'price_floor_zar', 'auto_accept_zar',
      'monthly_income', 'disclosure_token', 'seeker_area', 'email']) {
      assert.ok(!wire.includes(secret), `${secret} would name a person or a private number`);
    }
  });

test('a unit whose offers all sit unanswered is in the answer, with its hours still unknown',
  async () => {
    const waiting = {
      listing_id: '9', threads: 2, asked: 2, answered: 0, awaiting: 2,
      median_hours: null, avg_hours: null,
    };
    const service = stub(new Map([['9', waiting]]));
    const out = res();
    await controller(service).internalResponseTimes(req({ ids: '9' }), out);
    const [row] = out.sent.body.responses;
    assert.equal(row.answered, 0, 'zero answers is a fact, not an absence');
    assert.equal(row.awaiting, 2, 'and the two still waiting are counted beside it');
    assert.equal(row.median_hours, null, 'there is no middle of an empty set');
    assert.equal(out.sent.body.count, 1, 'so the unit is present, and the page can say the hard sentence');
  });

test('an empty or unusable ?ids= is refused before a statement is built', async () => {
  const service = stub();
  const out = res();
  await assert.rejects(
    () => controller(service).internalResponseTimes(req({ ids: 'nope,,0' }), out),
    (err) => err instanceof HttpError && err.status === 400 && /ids=12,13,14/.test(err.message),
    'the caller gets the shape of the parameter back in the message',
  );
  assert.deepEqual(service.asked, [], 'and nothing was measured');
});

test('the service is a pass-through, because the ranking that uses these numbers is a seeker page',
  async () => {
    const seen = [];
    const answers = new Map([['7', SEVEN]]);
    const svc = new NegotiationService({
      negotiations: { async responseTimes(ids) { seen.push(ids); return answers; } },
    });
    const map = await svc.responseTimes([7, 9]);
    assert.equal(map, answers, 'the map arrives as the repository made it, keys and absences included');
    assert.deepEqual(seen, [[7, 9]]);
    assert.deepEqual([...map.keys()], ['7'], 'string keys, the same spelling web looks them up by');
  });
