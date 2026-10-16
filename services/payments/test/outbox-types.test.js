'use strict';

/**
 * The outbox filter has to answer for the events the rent rail writes (§7, §8's "not built" list).
 *
 * `GET /api/events?type=…` is a whitelist, and the way it fails is the reason this file exists.
 * `Validators.eventQuery` silently DROPS a requested type that is not in `EventRepo.TYPES`, and a request
 * whose every term was dropped is left with an empty filter — which `EventRepo.tail` reads as "no filter".
 * So a consumer that asked for the mandate-cancellation feed gets the entire event stream back and has no
 * way to know it asked for something the service would not name. Not an error, a wrong answer.
 *
 * That means the list can drift in two directions and both matter: a type some service writes but the list
 * does not carry is unfilterable, and a type the list carries but nothing writes any more is a checkpoint a
 * consumer can wait on forever. So the list is not asserted against a hand-copied expectation — it is
 * derived from the source, the way `holding-fee-kind-consistency.test.js` and
 * `money-notice-kinds.test.js` derive notify's catalog: read the file, do not import another service's
 * module graph (everything scanned here is inside this service, so `Lease.machine` and `EventRepo` can be
 * required directly).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { EventRepo } = require('../src/repositories/EventRepo');
const { Validators } = require('../src/core/Validators');
const { Lease } = require('../src/models/Lease');
const { Charge } = require('../src/models/Charge');

const SERVICES_DIR = path.join(__dirname, '..', 'src', 'services');
const SOURCES = fs.readdirSync(SERVICES_DIR)
  .filter((file) => file.endsWith('.js'))
  .map((file) => ({ file: path.join(SERVICES_DIR, file), name: file, source: fs.readFileSync(path.join(SERVICES_DIR, file), 'utf8') }));

/** Every `insertEvent(…, { type: <expr>` expression in the service, as written. */
function typeExpressions(source) {
  return [...source.matchAll(/insertEvent\([\s\S]{0,80}?type:\s*([^,\n]+),/g)].map((m) => m[1].trim());
}

/** The quoted values inside one `static <name>(` block — how a `*EventType` helper names its states. */
function helperValues(source, methodName) {
  const at = source.indexOf(`static ${methodName}(`);
  assert.ok(at > -1, `WebhookService no longer declares static ${methodName}(`);
  const rest = source.slice(at + `static ${methodName}(`.length);
  const end = rest.search(/\n {2}static |\n\}/);
  const body = end < 0 ? rest : rest.slice(0, end);
  return [...body.matchAll(/'([a-z][a-z0-9_]*\.[a-z][a-z0-9_]*)'/g)].map((m) => m[1]);
}

/**
 * @returns {{written:Set<string>, sites:Array<{file:string, expr:string, names:string[]}>}} every event
 * name a call site can produce, and the sites it came from.
 */
function writtenEventNames() {
  const written = new Set();
  const sites = [];
  for (const { name, source } of SOURCES) {
    for (const expr of typeExpressions(source)) {
      const found = new Set();
      // `type: 'bill.issued'` and `type: x === 'paid' ? 'bill.paid' : 'bill.partial'` — every quoted slug
      // in the expression, dotted or not, is a name this site can write.
      for (const m of expr.matchAll(/'([a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+)'/g)) found.add(m[1]);
      // `type: \`lease.${to}\`` — one name per state the model's own machine can move to.
      const family = expr.match(/`([a-z]+)\.\$\{/);
      if (family) {
        const states = family[1] === 'lease' ? Lease.machine.states
          : family[1] === 'charge' ? Charge.machine.states : null;
        assert.ok(states, `test/outbox-types: nothing here knows the "${family[1]}" state list — add it`);
        for (const state of states) found.add(`${family[1]}.${state}`);
      }
      // `type: WebhookService.chargeEventType(hop.to)` — the helper is a table; read its values.
      const helper = expr.match(/WebhookService\.([a-zA-Z]+EventType)\(/);
      if (helper) for (const value of helperValues(source, helper[1])) found.add(value);
      for (const value of found) written.add(value);
      sites.push({ file: name, expr, names: [...found].sort() });
    }
  }
  return { written, sites };
}

const { written, sites } = writtenEventNames();

test('the scan sees the call sites that exist', () => {
  // A regex that silently matched nothing would make every assertion below vacuously true, so the count is
  // pinned against the file it is meant to be reading: twenty `insertEvent` call sites across five services.
  // Moving a `type:` line further than 80 characters from its `insertEvent(` — or hiding the literal behind a
  // variable — drops the site out of the scan, which is how a written event could become unfilterable again.
  assert.equal(sites.length, 20, JSON.stringify(sites.map((s) => `${s.file}:${s.expr}`)));
  assert.ok(sites.every((s) => s.names.length > 0), 'every site names at least one event it can write');
});

test('every event a service writes is in the outbox filter whitelist', () => {
  const missing = [...written].filter((type) => !EventRepo.TYPES.includes(type)).sort();
  assert.deepEqual(missing, [], `written but unfilterable: ${missing.join(', ')}`);
});

test('and every name in the whitelist is still written by something', () => {
  const stale = EventRepo.TYPES.filter((type) => !written.has(type)).sort();
  assert.deepEqual(stale, [], `whitelisted but never produced: ${stale.join(', ')}`);
});

test('the rent rail is in there, by name, because that is what was missing', () => {
  for (const type of [
    'lease.opened', 'lease.paused', 'lease.active', 'lease.ended', 'lease.canceled',
    'bill.issued', 'bill.paid', 'bill.partial',
    'mandate.granted', 'mandate.cancelled',
    'collection.scheduled', 'collection.succeeded', 'collection.failed',
  ]) {
    assert.ok(EventRepo.TYPES.includes(type), `${type} is filterable`);
    assert.ok(written.has(type), `${type} is actually written`);
  }
  // The `lease.${to}` site is a template, so the four states come from the machine rather than from prose:
  // a state added to `Lease.machine` without an event name is a stale list this test catches.
  assert.deepEqual(
    Lease.machine.states.map((state) => `lease.${state}`).filter((type) => !EventRepo.TYPES.includes(type)),
    [], 'every lease state has an event name consumers can ask for');
});

test('the bank\'s answer is filterable, and something actually writes it', () => {
  // This is #55's own pin, in the direction that matters. `collection.failed` used to be asserted ABSENT:
  // the kind was catalogued in notify with nothing able to produce it, and a whitelist entry no code writes
  // is a checkpoint a consumer waits on forever. Now a result has a door, so the pairing has to hold both
  // ways — named in the list, and reachable from a real `insertEvent` call site.
  for (const type of ['collection.succeeded', 'collection.failed']) {
    assert.ok(EventRepo.TYPES.includes(type), `${type} is filterable`);
    assert.ok(written.has(type), `${type} is written by a call site this scan can see`);
  }
  // The two are different facts, and the scan proves both are reachable: a debit that arrived moves the
  // guest's bill, while a debit that was refused moves only their inbox.
  assert.ok(written.has('collection.succeeded') && written.has('collection.failed'));
});

test('a requested type the list does not carry is dropped, which is why the list matters', () => {
  const kept = Validators.eventQuery({ type: 'mandate.cancelled' }, EventRepo.TYPES);
  assert.deepEqual(kept.values.types, ['mandate.cancelled']);

  // Another service's name: the outbox carries what payments itself decided, and nothing in this file is
  // going to start accepting somebody else's vocabulary.
  const dropped = Validators.eventQuery({ type: 'user.signed_up' }, EventRepo.TYPES);
  assert.deepEqual(dropped.values.types, [], 'the term is filtered out…');
  // …and `tail()` adds no WHERE clause for an empty filter, so the consumer's wrong question is answered
  // with the whole stream. Nothing in the HTTP layer reports the drop; this is the only place that says it.
  const tail = fs.readFileSync(path.join(__dirname, '..', 'src', 'repositories', 'EventRepo.js'), 'utf8');
  assert.match(tail, /if \(types\.length\)/);

  const mixed = Validators.eventQuery({ type: ['charge.paid', 'mandate.granted'] }, EventRepo.TYPES);
  assert.deepEqual(mixed.values.types, ['charge.paid', 'mandate.granted']);
});

test('the list the controller advertises is the list the filter uses', () => {
  // `GET /api/events` answers with `types: EventRepo.TYPES`, so a consumer discovers the feed from the
  // service rather than from a document nobody keeps current. That only holds while the controller reads
  // the same array — so this pins that it does, and that it never grew its own copy.
  const controller = fs.readFileSync(path.join(__dirname, '..', 'src', 'controllers', 'EventController.js'), 'utf8');
  const advertised = [...controller.matchAll(/types:\s*([A-Za-z_.]+)/g)].map((m) => m[1]);
  assert.ok(advertised.length >= 2, 'the tail and /latest both advertise the list');
  assert.deepEqual([...new Set(advertised)], ['EventRepo.TYPES']);
  assert.equal(new Set(EventRepo.TYPES).size, EventRepo.TYPES.length, 'no duplicated name');
});
