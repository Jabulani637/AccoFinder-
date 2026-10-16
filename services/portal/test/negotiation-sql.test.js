'use strict';

/**
 * The offer machine's three most fragile facts, checked without touching Postgres:
 *
 * 1. **"Live" is one fact.** It is written down four times — `NegotiationService.LIVE`,
 *    `NegotiationRepository.LIVE`, `NegotiationRepository.LIVE_SQL`, and the predicate of the
 *    partial unique index `negotiation_one_live_per_pair` in `db/schema.sql`. The last two have to
 *    agree literally: `insert()` names the index as its `ON CONFLICT` target, and Postgres only
 *    accepts a conflict target that matches an index's definition character for character in the
 *    eyes of the parser. A status added to the schema and forgotten in one of these three is either
 *    a thread that escapes the cap or an INSERT that raises "there is no unique constraint matching".
 *
 * 2. **A bind list and its placeholders are the same length.** `LIVE_SQL` exists because inlining the
 *    two words, rather than binding them, removed one argument from every read that needs
 *    `turn_over` — and a read whose `$2` is a listing id fails at the database, in production, on the
 *    page a seeker is about to offer on. So every statement this repository can build is run through
 *    here against a recorder, and the numbers have to line up.
 *
 * 3. **A grouped read answers with the keys its model reads.** §9's three counts are `GROUP BY`
 *    statements on two repositories, and a word the fold loses is a `0` that was really a `7` — or an
 *    `undefined` that becomes `NaN%` on a landlord's screen. So their scope, their key sets and their
 *    fixed zeros are checked here too, against the `CHECK` lists the schema declares.
 *
 * The house convention for this service is no Postgres in tests
 * (`test/application-page.test.js` says the same): the SQL is asserted as text, the shapes are
 * asserted against the columns the schema actually declares, and the real numbers are proven by the
 * dev fixture on a running portal.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { NegotiationRepository } = require('../src/repositories/NegotiationRepository');
const { NegotiationService } = require('../src/services/NegotiationService');
const { ApplicationRepository } = require('../src/repositories/ApplicationRepository');
const { PriceInsights } = require('../src/models/PriceInsights');

const REPO_SRC = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'repositories', 'NegotiationRepository.js'), 'utf8');
const SERVICE_SRC = fs.readFileSync(
  path.join(__dirname, '..', 'src', 'services', 'NegotiationService.js'), 'utf8');
const SCHEMA = fs.readFileSync(
  path.join(__dirname, '..', '..', '..', 'db', 'schema.sql'), 'utf8');

/** One `CREATE TABLE … (…)` body, so a column name is only read inside the table it lives in. */
function tableBody(name) {
  const match = SCHEMA.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${name} \\(([\\s\\S]*?)\\n\\);`));
  assert.ok(match, `${name} is declared in db/schema.sql`);
  return match[1];
}

/** The `CHECK (column IN (…))` word list for one column of one table. */
function checkList(body, column) {
  const match = body.match(new RegExp(`CHECK\\s*\\(\\s*${column}\\s+IN\\s*\\(([^)]*)\\)`));
  assert.ok(match, `${column} is constrained by an IN list`);
  return match[1].split(',').map((word) => word.trim().replace(/^'|'$/g, ''));
}

/** A db that keeps every statement it was sent and answers a write with its own id. */
function recorder() {
  const seen = [];
  const rows = { current: [] };
  const db = {
    // A row back, always: `insert()` reads its RETURNING to decide whether it won the race, and a
    // null there takes the method down the `liveForPair` fallback this file is not testing.
    one: async (sql, params = []) => { seen.push({ sql, params }); return { id: 11 }; },
    all: async (sql, params = []) => { seen.push({ sql, params }); return rows.current; },
  };
  return {
    db,
    seen,
    last: () => seen[seen.length - 1],
    /**
     * What the next grouped read answers with, so a fold over a result set can be proven without a
     * database. The default is the empty set on purpose: a listing with no offers is one of the
     * shapes this file cares most about.
     */
    setRows(next) { rows.current = next; return this; },
  };
}

const numbers = (sql) => [...String(sql).matchAll(/\$(\d+)/g)].map((m) => Number(m[1]));

/**
 * The promise every statement in this service keeps: the highest placeholder has a value, and no
 * number in between is skipped. Extracted because §9's three reads are not all on one repository.
 */
function checkBinds(name, statement) {
  assert.ok(statement, `${name} sent nothing`);
  const used = numbers(statement.sql);
  assert.ok(used.length, `${name} has no placeholders to check`);
  const wanted = Math.max(...used);
  assert.equal(wanted, statement.params.length,
    `${name}: $${wanted} is the highest placeholder but ${statement.params.length} value(s) were bound`);
  assert.deepEqual([...new Set(used)].sort((a, b) => a - b),
    Array.from({ length: wanted }, (_, i) => i + 1),
    `${name} skips a placeholder, so one argument is in the wrong column`);
}

// ---------------------------------------------------------------- "live" as one fact

test('a thread is live in exactly two statuses, and all four spellings agree', () => {
  assert.deepEqual(NegotiationService.LIVE, NegotiationRepository.LIVE,
    'the service and the repository must ask the same question');

  const inlined = NegotiationRepository.LIVE_SQL.match(/\{([^}]*)\}/)[1]
    .split(',').map((word) => word.trim());
  assert.deepEqual(inlined, NegotiationRepository.LIVE,
    'LIVE_SQL is the same list written into SQL, not a second copy of it');

  // The partial index is the fourth spelling, and the one Postgres enforces.
  const index = SCHEMA.match(/CREATE UNIQUE INDEX IF NOT EXISTS negotiation_one_live_per_pair[\s\S]*?;/);
  assert.ok(index, 'the one-live-thread index is declared');
  const predicate = index[0].match(/WHERE status IN \(([^)]*)\)/);
  assert.ok(predicate, 'and it is a partial index over the live statuses');
  assert.deepEqual(predicate[1].split(',').map((word) => word.trim().replace(/'/g, '')),
    NegotiationRepository.LIVE,
    'a status added to one of these four without the others breaks the double-press guard');
});

test('the insert names the partial index as its conflict target, exactly as the schema spells it',
  async () => {
    const r = recorder();
    const repo = new NegotiationRepository(r.db);
    await repo.insert({ listingId: 7, applicantId: 4, landlordId: 3, applicationId: 9 });
    const { sql } = r.last();
    assert.match(sql, /ON CONFLICT \(listing_id, applicant_id\)/);
    assert.match(sql, /WHERE status IN \('awaiting_landlord','awaiting_applicant'\)/,
      'a conflict target has to match the index predicate or the statement never reaches the database');
    assert.match(sql, /DO NOTHING/, 'a double press loses the race instead of becoming a second thread');
  });

test('every status the column allows, the machine can reach', () => {
  const allowed = checkList(tableBody('negotiation'), 'status');
  const reachable = new Set([...NegotiationService.LIVE, ...Object.values(NegotiationService.OUTCOME_STATUS)]);
  for (const status of allowed) {
    assert.ok(reachable.has(status), `${status} is allowed by the schema but nothing can write it`);
  }
  for (const status of reachable) {
    assert.ok(allowed.includes(status),
      `${status} is written by the machine and the CHECK would refuse it`);
  }
  assert.match(tableBody('negotiation'),
    /status\s+TEXT NOT NULL DEFAULT 'awaiting_landlord'/,
    'a thread is born on the landlord\u2019s turn, and the column default says so too');
});

test('both automatic rules name a closing status, or a declined offer sits on the desk forever', () => {
  // `auto_accepted` / `auto_rejected` are outcomes, not statuses: each maps to the same closed row a
  // human answer writes. A third rule added without a line here would insert a thread whose status
  // the column does not allow, and the seeker would be blocked from that unit by a row nobody can
  // read back.
  assert.deepEqual(NegotiationService.OUTCOME_STATUS.auto_accepted, 'accepted');
  assert.deepEqual(NegotiationService.OUTCOME_STATUS.auto_rejected, 'rejected');
  const statuses = Object.values(NegotiationService.OUTCOME_STATUS);
  assert.deepEqual([...new Set(statuses)].sort(),
    ['accepted', 'expired', 'rejected', 'withdrawn'],
    'a thread closes as one of four things, and no rule may invent a fifth');
  for (const status of ['accepted', 'rejected', 'withdrawn', 'expired']) {
    assert.equal(NegotiationService.LIVE.includes(status), false,
      `${status} is closed, so it stops counting against the open-offer cap`);
  }
});

test('the outcomes the code writes are the outcomes the offer column allows', () => {
  const allowed = checkList(tableBody('offer'), 'outcome');
  const written = ['open', 'accepted', 'countered', 'rejected', 'withdrawn',
    'auto_accepted', 'auto_rejected', 'expired'];
  for (const outcome of written) {
    assert.ok(allowed.includes(outcome), `${outcome} is written and the schema would refuse it`);
    assert.ok(REPO_SRC.includes(`'${outcome}'`) || SERVICE_SRC.includes(`'${outcome}'`)
      || SERVICE_SRC.includes(`${outcome}:`), `${outcome} is not written by anything`);
  }
  assert.equal(allowed.length, written.length, 'and the schema does not allow a sixth story');
});

// ---------------------------------------------------------------- placeholders and params

test('every statement binds exactly the placeholders it names', async () => {
  const r = recorder();
  const repo = new NegotiationRepository(r.db);
  const calls = [
    ['findOwned', () => repo.findOwned(3, 11)],
    ['findForApplicant', () => repo.findForApplicant(4, 11)],
    ['find', () => repo.find(11)],
    ['liveForPair', () => repo.liveForPair(7, 4)],
    ['agreedForPair', () => repo.agreedForPair(7, 4)],
    ['dueForListing', () => repo.dueForListing(7)],
    ['dueForListing capped', () => repo.dueForListing(7, { limit: 5 })],
    ['agreedForListing', () => repo.agreedForListing(7)],
    ['threadIdForApplication', () => repo.threadIdForApplication(9)],
    ['startTurnAfterCollection', () => repo.startTurnAfterCollection(11, new Date())],
    ['openCountForApplicant', () => repo.openCountForApplicant(4)],
    ['pendingSummary', () => repo.pendingSummary(3)],
    ['listForLandlord', () => repo.listForLandlord(3, {})],
    ['listForLandlord filtered', () => repo.listForLandlord(3, { status: 'accepted', listingId: 7 })],
    ['listForApplicant', () => repo.listForApplicant(4, {})],
    ['listForApplicant filtered', () => repo.listForApplicant(4, { status: 'rejected', limit: 10 })],
    ['findListing', () => repo.findListing(7)],
    ['findListing owned', () => repo.findListing(7, 3)],
    ['insert', () => repo.insert({ listingId: 7, applicantId: 4, landlordId: 3, applicationId: 9 })],
    ['insertOffer', () => repo.insertOffer({
      negotiationId: 11, round: 1, authorRole: 'applicant', authorId: 4, rentZar: 6000,
      depositZar: 500, leaseMonths: 12, moveInDate: '2026-12-01', message: 'hello', outcome: 'open',
    })],
    ['settleOffer', () => repo.settleOffer(5, 'countered')],
    ['openOffer', () => repo.openOffer(11)],
    ['offers', () => repo.offers(11)],
    ['advance', () => repo.advance(11, { to: 'awaiting_applicant', round: 2 })],
    ['advance accepted', () => repo.advance(11, { to: 'accepted', accepted: true })],
    ['advance charge', () => repo.advance(11, { to: 'accepted', from: ['accepted'], chargeId: 88 })],
    ['lockPrice quoted', () => repo.lockPrice(9, { quoted: 6000 })],
    ['lockPrice agreed', () => repo.lockPrice(9, { agreed: 5800 })],
    ['lockPrice both', () => repo.lockPrice(9, { quoted: 6000, agreed: 5800 })],
    ['offerSummary', () => repo.offerSummary(7)],
    ['agreementsOnListing', () => repo.agreementsOnListing(7)],
    ['agreementsOnListing capped', () => repo.agreementsOnListing(7, { limit: 3 })],
    ['responseTimes', () => repo.responseTimes([7, 9])],
  ];
  for (const [name, run] of calls) {
    const before = r.seen.length;
    await run();
    checkBinds(name, r.seen[before]);
  }

  // §9's third read lives on the other repository, and the same trap applies to it: a grouping query
  // whose `$2` is a landlord id when the caller meant the listing is a count of somebody else's unit.
  const app = recorder();
  const applications = new ApplicationRepository(app.db);
  const appCalls = [
    ['summaryForListing', () => applications.summaryForListing(3, 7)],
    ['pendingSummary', () => applications.pendingSummary(3)],
    ['stalePending', () => applications.stalePending(3, 5)],
  ];
  for (const [name, run] of appCalls) {
    const before = app.seen.length;
    await run();
    checkBinds(name, app.seen[before]);
  }
});

/**
 * The specific failure `LIVE_SQL` was introduced to avoid: `turn_over` needs the live list inside
 * every read, and binding it pushed the filter's own arguments one place to the right.
 */
test('the reads that compute turn_over do not also bind the live list', async () => {
  const r = recorder();
  const repo = new NegotiationRepository(r.db);
  await repo.findOwned(3, 11);
  let statement = r.last();
  const inlined = `'{awaiting_landlord,awaiting_applicant}'::text[]`;
  assert.ok(statement.sql.includes(`n.status = ANY(${inlined})`),
    'turn_over is computed from the inlined list, not a bind');
  assert.equal(statement.params.length, 2, 'and the only two binds are the landlord and the thread');
  assert.equal(statement.params[1], 11, '$2 is the negotiation id, not the live list');

  await repo.listForLandlord(3, { status: 'accepted', listingId: 7 });
  statement = r.last();
  assert.deepEqual(statement.params, [3, 'accepted', 7, 200]);
  const order = statement.sql.match(/ORDER BY \(n\.status = ANY\((.*?)\)\) DESC/);
  assert.equal(order[1], inlined,
    'the newest-acting sort is the same inlined list, so no filter argument shifts one place right');
});

test('the cap counts live threads with a bound list, because nothing about it is a constant',
  async () => {
    const r = recorder();
    const repo = new NegotiationRepository(r.db);
    await repo.openCountForApplicant(4);
    const { sql, params } = r.last();
    assert.match(sql, /status = ANY\(\$2\)/);
    assert.deepEqual(params, [4, NegotiationRepository.LIVE],
      'the JS half is bound, so the count and the index answer with the same words');
  });

// ---------------------------------------------------------------- ownership scoping

test('a landlord reaches a thread through their listing and a seeker through their own id', async () => {
  const r = recorder();
  const repo = new NegotiationRepository(r.db);
  await repo.findOwned(3, 11);
  assert.match(r.last().sql, /WHERE n\.landlord_id = \$1 AND n\.id = \$2/);
  await repo.findForApplicant(4, 11);
  assert.match(r.last().sql, /WHERE n\.applicant_id = \$1 AND n\.id = \$2/);
  // `find` is only ever called with an id this service already locked a row for.
  await repo.find(11);
  assert.match(r.last().sql, /WHERE n\.id = \$1$/);
  assert.doesNotMatch(r.last().sql, /applicant_id = \$1/, 'the unscoped read is not a seeker path');

  await repo.findListing(7, 3);
  assert.match(r.last().sql, /AND l\.landlord_id = \$2/,
    'a landlord may only price their own unit; the internal route passes no landlord and the '
    + 'service re-checks the allowlist instead');
});

// ---------------------------------------------------------------- the clock in SQL and JS

test('turn_over is the SQL half of NegotiationService.expired', () => {
  const caseText = NegotiationRepository.SELECT_SQL
    .match(/\(n\.status = ANY\([\s\S]*?\)\)::int AS turn_over/);
  assert.ok(caseText, 'the flag is computed where the row is read');
  assert.match(caseText[0], /n\.status = ANY\(\{?'.*awaiting_landlord/);
  assert.match(caseText[0], /turn_expires_at IS NOT NULL/);
  assert.match(caseText[0], /turn_expires_at <= now\(\)/);

  // The JS half: same three answers, and a missing deadline is never "expired".
  assert.equal(NegotiationService.expired({ turn_over: 1 }), true);
  assert.equal(NegotiationService.expired({ turn_over: 0, turn_expires_at: null }), false);
  assert.equal(NegotiationService.expired({ turn_over: 0, turn_expires_at: new Date(Date.now() - 1) }), true);
  assert.equal(NegotiationService.expired({ turn_over: 0, turn_expires_at: new Date(Date.now() + 3600000) }), false);
});

test('a settled thread has no deadline left to expire', async () => {
  const r = recorder();
  const repo = new NegotiationRepository(r.db);
  await repo.advance(11, { to: 'accepted', from: NegotiationRepository.LIVE, expiresAt: null, accepted: true });
  const { sql } = r.last();
  assert.match(sql, /accepted_at = now\(\), turn_expires_at = NULL/,
    'the statement that stamps the agreement also stops the clock');
  assert.equal((sql.match(/turn_expires_at =/g) || []).length, 1,
    'a second assignment to the same column is an error Postgres refuses, not a last-one-wins');

  // A counter hands the clock to the other chair instead, and that is the only assignment.
  const deadline = new Date(Date.now() + 3600000);
  await repo.advance(11, { to: 'awaiting_applicant', from: NegotiationService.LIVE, round: 2,
    expiresAt: deadline });
  const moved = r.last();
  assert.equal((moved.sql.match(/turn_expires_at =/g) || []).length, 1);
  assert.match(moved.sql, /rounds = \$3/);
  assert.match(moved.sql, /turn_expires_at = \$4/);
  assert.deepEqual(moved.params, [11, 'awaiting_applicant', 2, deadline, NegotiationRepository.LIVE],
    'the order of the binds is what the placeholder numbers claim');
});

test('a move is a compare-and-set, so a double click decides once', async () => {
  const r = recorder();
  const repo = new NegotiationRepository(r.db);
  await repo.advance(11, { to: 'withdrawn' });
  const { sql, params } = r.last();
  assert.match(sql, /WHERE id = \$1 AND status = ANY\(\$/);
  assert.equal(params[params.length - 1], NegotiationRepository.LIVE,
    'the default guard is the live pair, and a caller that read a narrower state passes it');
});

// ---------------------------------------------------------------- the two price columns

test('lockPrice only calls a number agreed when one is agreed', async () => {
  const r = recorder();
  const repo = new NegotiationRepository(r.db);

  await repo.lockPrice(9, { quoted: 6200 });
  assert.match(r.last().sql, /quoted_rent_zar = \$2/);
  assert.doesNotMatch(r.last().sql, /agreed_rent_zar/,
    'what a seeker opened on is recorded even if the thread dies');
  assert.doesNotMatch(r.last().sql, /price_source/,
    'and a lapsed negotiation must not re-price the application it hung off');

  await repo.lockPrice(9, { agreed: 6000 });
  assert.match(r.last().sql, /agreed_rent_zar = \$2/);
  assert.match(r.last().sql, /price_source = 'offer'/,
    'brief §6: the acceptance letter quotes the application, so the source has to say where the '
    + 'number came from');
  assert.deepEqual(r.last().params, [9, 6000]);

  await repo.lockPrice(9, { quoted: 6200, agreed: 6000 });
  assert.equal(r.last().params.length, 3, 'the auto-accept on a first offer writes both in one pass');
  assert.deepEqual(r.last().params, [9, 6000, 6200]);
});

test('the agreed number is read from the application, not from the listing', () => {
  assert.match(NegotiationRepository.SELECT_SQL, /a\.agreed_rent_zar,/);
  assert.match(NegotiationRepository.SELECT_SQL, /a\.quoted_rent_zar,/);
  assert.match(NegotiationRepository.SELECT_SQL, /a\.price_source,/);
  assert.match(NegotiationRepository.SELECT_SQL, /JOIN applications\.application a ON a\.id = n\.application_id/,
    'a thread without its application row is not readable, which is what the schema\u2019s NOT NULL says');
  assert.match(NegotiationRepository.SELECT_SQL, /l\.rent_zar AS listing_rent/,
    'and the unit\u2019s own rent travels under its own name, so a re-priced listing cannot rewrite a '
    + 'thread\u2019s history');
});

/**
 * The read that closes the hole `negotiation_one_live_per_pair` leaves open: the index blocks a
 * second *live* thread, and brief §2 deliberately leaves the application `pending` after an
 * acceptance, so a bid over an agreed rent is legal to the schema and nonsense to the platform.
 */
test('agreedForPair reads only a settled thread, and only for that pair', async () => {
  const r = recorder();
  const repo = new NegotiationRepository(r.db);
  await repo.agreedForPair(7, 4);
  const { sql, params } = r.last();
  assert.match(sql, /WHERE n\.listing_id = \$1 AND n\.applicant_id = \$2 AND n\.status = 'accepted'/);
  assert.deepEqual(params, [7, 4]);
  assert.doesNotMatch(sql, /awaiting_/, 'a live thread is not a settled one');
  assert.match(sql, /JOIN applications\.application a/,
    'the answer carries the locked number, because the page has to show it');
  assert.match(sql, /ORDER BY n\.id DESC LIMIT 1/);
});

// ---------------------------------------------------------------- Phase 4's one due predicate

/** Whitespace, in this file, is layout — so a shared fragment is compared with it collapsed. */
const flat = (sql) => String(sql).replace(/\s+/g, ' ');

/**
 * Phase 4 moved a decision from a row to a unit: one sweep reads every thread on a listing whose
 * window has run out and answers them together. That makes one predicate load-bearing in three
 * places at once — the `collect_due` flag every page renders, the queue the sweep builds its
 * decision from, and the compare-and-set that lets exactly one reader run the rules. Two spellings
 * would mean the sweep being told about a thread the claim then refuses, which is a window that
 * never closes; a spelling that differs from the index-less `WHERE` Postgres evaluates would mean
 * the flag and the write disagreeing about what "owed an answer" is.
 */
test('a window owed an answer is spelled once, and all three readers use that spelling', async () => {
  const due = flat(NegotiationRepository.COLLECT_DUE_SQL);
  assert.match(due, /n\.status = 'awaiting_landlord'/);
  assert.match(due, /n\.collect_until IS NOT NULL/);
  assert.match(due, /n\.collect_until <= now\(\)/, 'the database clock decides, not this process');
  assert.match(due, /n\.turn_expires_at IS NULL/,
    'and a thread that already owns an answer deadline has been evaluated — that is how the '
    + 'flag goes away without a job to clear it');

  // The three readers, against the one text.
  const flag = flat(NegotiationRepository.SELECT_SQL);
  assert.ok(flag.includes(`(${due})::int AS collect_due`),
    'the flag the pages render is the predicate, not a paraphrase of it');

  const r = recorder();
  const repo = new NegotiationRepository(r.db);
  const deadline = new Date(Date.now() + 3600000);
  await repo.dueForListing(7);
  assert.ok(flat(r.last().sql).includes(`AND (${due})`), 'the queue reads the same threads');
  await repo.startTurnAfterCollection(11, deadline);
  assert.ok(flat(r.last().sql).includes(`AND (${due})`), 'and the claim will only take the same ones');

  // What the interpolation is for: a second literal spelling would be a second rule.
  assert.equal((REPO_SRC.match(/collect_until <= now\(\)/g) || []).length, 1,
    'nothing in the repository re-words "this window has run out"');
  assert.equal((REPO_SRC.match(/NegotiationRepository\.COLLECT_DUE_SQL\}/g) || []).length, 3,
    'exactly three interpolations — flag, queue, claim; a fourth would be a fourth reader of the '
    + 'same promise, and a third reader missing would be a rule the pages cannot see');
});

/**
 * The order is the machine's decision, so it is checked as text: a queue the page sorted differently
 * from the sweep would print a winner the rule did not take, and `test/best-offer.test.js` can only
 * catch that against a fake, never against Postgres's own NULL ordering.
 */
test('the due queue is the decision — best rent, then longest wait, then id, and NULL never wins',
  async () => {
    const r = recorder();
    const repo = new NegotiationRepository(r.db);
    await repo.dueForListing(7);
    const { sql, params } = r.last();
    assert.match(sql, /WHERE n\.listing_id = \$1/, 'a unit, not a seeker: this is a cross-thread read');
    assert.doesNotMatch(sql, /n\.applicant_id = /, 'and it must not filter by one, or it is agreedForPair');
    assert.match(sql, /ORDER BY offer_rent_zar DESC NULLS LAST, offer_created_at ASC NULLS LAST, n\.id ASC/,
      'highest first, oldest wins a tie, and the id breaks whatever is left');
    assert.match(sql, /LIMIT \$2/);
    assert.deepEqual(params, [7, 50], 'and the cap is a bind, so a caller can widen it without building SQL');
    assert.match(sql, /LEFT JOIN LATERAL/,
      'it is the ordinary thread read, so a due row carries its own flags and its open offer');

    // A row with no open offer is possible (a counter settled by a race), and `offer_rent_zar` is
    // then NULL — which Postgres puts first on a DESC unless the statement says otherwise.
    await repo.dueForListing(7, { limit: 3 });
    assert.deepEqual(r.last().params, [7, 3]);
  });

test('the claim starts a turn without moving a status', async () => {
  const r = recorder();
  const repo = new NegotiationRepository(r.db);
  const deadline = new Date(Date.now() + 24 * 3600000);
  await repo.startTurnAfterCollection(11, deadline);
  const { sql, params } = r.last();
  assert.match(sql, /UPDATE applications\.negotiation n/, 'a write, not a read');
  assert.match(sql, /SET turn_expires_at = \$2, updated_at = now\(\)\s+WHERE/,
    'the assignment list is exactly those two columns');
  assert.doesNotMatch(sql, /SET\s+status/,
    'the thread was already awaiting this landlord; the sweep only starts its clock, so a lost '
    + 'reader that re-reads sees the same status and the new deadline');
  assert.match(sql, /WHERE n\.id = \$1/, 'the claim is per row — what makes a listing-wide decision '
    + 'safe is that every racing reader names the same row (test 2 above)');
  assert.match(sql, /RETURNING \*/);
  assert.deepEqual(params, [11, deadline]);
});

/**
 * The other half of Phase 4's safety: nothing in the schema stops two accepted threads on one
 * listing, because `negotiation_one_live_per_pair` is per (listing, applicant) and live-only and
 * brief §2 leaves the application undecided. So the sweep's only guard against agreeing a room
 * twice is this read — which means it must be scoped to the *unit* and must survive a thread whose
 * seeker is somebody else entirely.
 */
test('agreedForListing guards a unit, not a pair, and answers with the money already moved',
  async () => {
    const r = recorder();
    const repo = new NegotiationRepository(r.db);
    const row = await repo.agreedForListing(7);
    const { sql, params } = r.last();
    assert.equal(row.id, 11, 'one row, newest first, and a null means "nothing agreed" rather than an error');
    assert.match(sql, /WHERE n\.listing_id = \$1 AND n\.status = 'accepted'/);
    assert.deepEqual(params, [7]);
    assert.doesNotMatch(sql, /applicant_id\s*=\s*\$/,
      'a second seeker is exactly the case it exists for, so nothing may scope it to one');
    assert.match(sql, /ORDER BY n\.id DESC LIMIT 1/);
    assert.match(sql, /n\.holding_fee_charge_id/,
      'and it carries the fee reference, so a sweep that finds an agreement knows a fee was raised');
    assert.match(sql, /JOIN applications\.application a/, 'plus the locked number the page quotes');
    assert.doesNotMatch(sql, /awaiting_/, 'a live thread is not an agreement');
  });

// ---------------------------------------------------------------- Phase 4's §9 reads

/**
 * Brief §9's five measures are three grouped reads: the offers a unit has ever had counted by how
 * they ended, the threads that reached an agreement with the money they ended on, and the
 * applications filed against that unit counted by status. Each is a `GROUP BY` rather than a page
 * that walks rows, so each has the same two ways to be wrong: a scope that is not the unit's (a
 * landlord reading another landlord's counts), and a result set whose shape the model was not
 * written against (a missing key folding into `undefined`, then into a `NaN%` printed as a number).
 *
 * These are the §9 half of what `test/price-insights.test.js` proves about the arithmetic: that file
 * pins what `PriceInsights` does with the rows, this one pins what the rows are.
 */
test('the acceptance count is one grouped read over the unit, with a key for every ending',
  async () => {
    const r = recorder();
    const repo = new NegotiationRepository(r.db);
    const summary = await repo.offerSummary(7);
    const { sql, params } = r.last();
    assert.match(sql, /SELECT o\.outcome, count\(\*\)::int AS n/);
    assert.match(sql, /FROM applications\.offer o/, 'the counts are of offers, not threads');
    assert.match(sql, /JOIN applications\.negotiation n ON n\.id = o\.negotiation_id/,
      'an offer reaches a unit only through its thread');
    assert.match(sql, /WHERE n\.listing_id = \$1/, 'scoped by the unit, which is the measure §9 asks for');
    assert.match(sql, /GROUP BY o\.outcome/);
    assert.deepEqual(params, [7]);
    assert.doesNotMatch(sql, /o\.author_id = /, 'not a seeker\u2019s own offers');
    assert.doesNotMatch(sql, /landlord_id/, 'and not the account-wide count either — that is pendingSummary');
    assert.doesNotMatch(sql, /LIMIT/, 'a rate over a truncated sample is not the unit\u2019s rate');

    // The fold: every word the column allows is a key, always, so `PriceInsights.acceptance` never
    // adds up `undefined`.
    const allowed = checkList(tableBody('offer'), 'outcome');
    for (const outcome of allowed) {
      assert.equal(typeof summary[outcome], 'number', `${outcome} is a number on an empty unit`);
      assert.equal(summary[outcome], 0);
    }
    assert.equal(summary.decided, 0, 'nothing decided');
    assert.equal(summary.agreed, 0, 'nothing agreed');
    assert.equal(summary.listed, 0, 'nothing offered');

    // A real set of rows, including one the CHECK list does not know.
    r.setRows([
      { outcome: 'open', n: 2 }, { outcome: 'accepted', n: 1 }, { outcome: 'countered', n: 1 },
      { outcome: 'rejected', n: 1 }, { outcome: 'auto_accepted', n: 2 }, { outcome: 'expired', n: 1 },
      { outcome: 'arbitrated', n: 3 },
    ]);
    const counts = await repo.offerSummary(7);
    assert.equal(counts.decided, 9, 'seven known endings plus the three the schema did not foresee');
    assert.equal(counts.arbitrated, 3, 'and the unknown word is kept under its own name, not dropped');
    assert.equal(counts.agreed, 3, 'agreed is the human yes and the rule\u2019s yes together');
    assert.equal(counts.listed, counts.decided + counts.open,
      'and the denominator the page prints is every offer, open ones included');
    assert.equal(PriceInsights.acceptance(counts).decided, 9,
      'the model reads the same key names the repository writes');

    // The split that makes a 100% rate honest: the model has to be able to tell a rule's yes from a
    // landlord's yes, so the repository must not fold the two words into one count.
    assert.equal(PriceInsights.acceptance(counts).auto_accepted, 2);
    assert.equal(PriceInsights.acceptance(counts).accepted, 1);
  });

test('the agreements a gap is measured over carry both numbers and neither person', async () => {
  const r = recorder();
  const repo = new NegotiationRepository(r.db);
  await repo.agreementsOnListing(7);
  const { sql, params } = r.last();
  assert.match(sql, /SELECT n\.id, n\.accepted_at, n\.application_id, n\.rounds,/);
  assert.match(sql, /a\.agreed_rent_zar/, 'what the seeker ended up paying');
  assert.match(sql, /a\.quoted_rent_zar/, 'and the figure they were actually shown');
  assert.match(sql, /a\.price_source/,
    'which of §3 and §6 produced it, so the two gaps are never confused for one another');
  assert.match(sql, /WHERE n\.listing_id = \$1 AND n\.status = 'accepted'/);
  assert.match(sql, /JOIN applications\.application a ON a\.id = n\.application_id/);
  assert.match(sql, /ORDER BY n\.accepted_at DESC NULLS LAST, n\.id DESC/,
    'newest first, and a thread with no stamped day cannot head the trail the page reads');
  assert.match(sql, /LIMIT \$2/);
  assert.deepEqual(params, [7, 50], 'and the default is the cap the insight service asks for');
  for (const column of ['applicant_id', 'a\.message', 'a\.monthly_income', 'a\.disclosure_token']) {
    assert.doesNotMatch(sql, new RegExp(column), `§9 measures a unit, so the read never names ${column}`);
  }

  // The cap is a bind, and a bind a caller can widen: clamped rather than trusted, because the
  // service asks for 50 and a page must not be able to ask for the table.
  await repo.agreementsOnListing(7, { limit: 5000 });
  assert.equal(r.last().params[1], 200, 'a widening caller is clamped, not obeyed');
  await repo.agreementsOnListing(7, { limit: -5 });
  assert.equal(r.last().params[1], 1, 'and a negative one still gets a real LIMIT');
  await repo.agreementsOnListing(7, { limit: 0 });
  assert.equal(r.last().params[1], 50, 'zero means "as nobody asked", which is the default');
  await repo.agreementsOnListing(7, { limit: 'seven' });
  assert.equal(r.last().params[1], 50, 'so does a word, rather than reaching Postgres as one');

  // The day the model needs for `listRentOn` is `accepted_at`, and the two rents are what §9's third
  // measure is made of; a row missing any of them is counted as unknown rather than guessed.
  r.setRows([{
    id: 41, accepted_at: new Date('2026-10-02T08:00:00Z'), application_id: 9, rounds: 2,
    agreed_rent_zar: '7100.00', quoted_rent_zar: '7000.00', price_source: 'offer',
  }]);
  const [row] = await repo.agreementsOnListing(7);
  assert.deepEqual(Object.keys(row),
    ['id', 'accepted_at', 'application_id', 'rounds', 'agreed_rent_zar', 'quoted_rent_zar', 'price_source']);
  const gap = PriceInsights.gap([row], [
    { rent_zar: 7000, valid_from: '2026-10-01', valid_until: null },
  ]);
  assert.equal(gap.counted, 1, 'the model finds the price that stood on the agreed day');
  assert.equal(gap.recent[0].diff_zar, 100);
});

/**
 * The third §9 read, on the repository that owns applications. It is grouped in SQL for the reason
 * the doc comment on it gives: the alternative is `forListing()`, which selects a seeker's message,
 * their income, their employment and their disclosure token in order to add up a status.
 */
test('the decision count is grouped in the database and scoped through the landlord', async () => {
  const r = recorder();
  const applications = new ApplicationRepository(r.db);
  const empty = await applications.summaryForListing(3, 7);
  const { sql, params } = r.last();
  assert.match(sql, /SELECT a\.status, count\(\*\)::int AS n/);
  assert.match(sql, /WHERE l\.landlord_id = \$1 AND a\.listing_id = \$2/,
    'both halves: the unit and its owner, so a listing id alone is not a scoping rule');
  assert.match(sql, /JOIN listings\.listing l ON l\.id = a\.listing_id/,
    'the join that makes the landlord predicate possible is the one this repository always uses');
  assert.match(sql, /GROUP BY a\.status/);
  assert.deepEqual(params, [3, 7]);
  for (const column of ['a.message', 'a.monthly_income', 'a.employment', 'a.occupants',
    'a.disclosure_token', 'a.applicant_id', 'a.move_in_date']) {
    assert.ok(!sql.includes(column), `${column} is personal data a count does not need`);
  }
  assert.deepEqual(empty, { pending: 0, accepted: 0, declined: 0, withdrawn: 0, total: 0 },
    'a unit nobody has applied to answers five zeros, never undefined');

  r.setRows([
    { status: 'pending', n: 2 }, { status: 'accepted', n: 1 },
    { status: 'declined', n: 1 }, { status: 'withdrawn', n: 1 },
  ]);
  const counts = await applications.summaryForListing(3, 7);
  assert.equal(counts.total, 5, 'and withdrawn is inside the total: the form was completed');
  assert.equal(PriceInsights.decisions(counts).decided, 2,
    'the model counts the answers the landlord gave, which is not the same number');

  // The account-wide read has to stay the account-wide read: same columns, no listing filter.
  await applications.pendingSummary(3);
  assert.match(r.last().sql, /WHERE l\.landlord_id = \$1 GROUP BY a\.status/);
  assert.doesNotMatch(r.last().sql, /a\.listing_id = /, 'a different question, a different statement');
});

// ---------------------------------------------------------------- Phase 4's §5 reply time

/**
 * §5 asks a seeker to compare places on "landlord reply time", and the only honest source for that is
 * the offer machine's own rows: the instant a seeker's first offer landed, and the instant the
 * landlord made their first own move. Three ways this could be quietly wrong, each of which the
 * statement above closes and this test holds:
 *
 * - measuring from the wrong end (the thread's row rather than the seeker's first offer), so a thread
 *   the landlord countered twice looks slower than it was;
 * - crediting an answer that was not the landlord's — a seeker withdrawing, or a turn lapsing with
 *   nobody at the desk;
 * - letting an unmeasurable row into the median, which pulls "we do not know" into "about 4 hours".
 *
 * The last is the one Postgres makes easy to get wrong, so it is checked both as text (`WHERE hours
 * IS NOT NULL`) and as a shape: `answered` can never exceed `asked`, and the hours are a number out of
 * the database rather than the string a bare `numeric` would arrive as.
 */
test('§5\u2019s reply time starts at the seeker\u2019s first offer and stops at the landlord\u2019s first own move',
  async () => {
    const r = recorder();
    const repo = new NegotiationRepository(r.db);
    const map = await repo.responseTimes([7, '7', 9, -1, 'x', ' ', '11abc']);
    const { sql, params } = r.last();
    assert.deepEqual(params, [[7, 9]],
      'one bound array for the whole batch, deduplicated and cleaned before it reaches the driver');
    assert.equal(map.size, 0, 'a unit with no threads is absent from the answer, not zero-filled');

    const text = flat(sql);
    assert.match(text, /FROM applications\.negotiation n WHERE n\.listing_id = ANY\(\$1::bigint\[\]\)/,
      'the batch is narrowed to the asked-about units before anything is joined, so a page of four does '
      + 'not lateral over the table');
    assert.match(text, /WHERE o\.author_role = 'applicant' AND o\.round = 1/,
      'the clock starts at the seeker\u2019s first number, not at the thread row');
    assert.match(text, /WHERE o\.negotiation_id = t\.id AND o\.author_role = 'landlord'/,
      'a counter of their own is one of the three ways a landlord answers');
    assert.match(text, /LEAST\(landlord\.answered_at, t\.accepted_at, CASE WHEN t\.status = 'rejected' THEN t\.updated_at END\)/,
      'and the answer is whichever of the counter, the agreement or the decline came first — LEAST '
      + 'ignores the ones that never happened');
    assert.doesNotMatch(text, /'withdrawn'|'expired'/,
      'a seeker who walked away and a turn that lapsed are not a landlord\u2019s reply');
    assert.match(text, /WHEN ans\.answered_at IS NOT NULL AND ans\.answered_at >= a\.asked_at/,
      'a row that cannot be measured is not measured, including a clock that ran backwards');
    assert.match(text, /FROM replies WHERE hours IS NOT NULL GROUP BY listing_id/,
      'NULLs never enter the median, so an unanswered thread cannot dilute it');
    assert.match(text, /percentile_cont\(0\.5\) WITHIN GROUP \(ORDER BY hours\)/,
      'the middle of the set is the figure, because one furious reply to one offer is a habit nobody has');
    assert.match(text, /EXTRACT\(EPOCH FROM \(ans\.answered_at - a\.asked_at\)\) \/ 3600\.0\)::float8/,
      'a bare numeric arrives over the wire as a string; the cast is what makes it a number');
    assert.match(text, /count\(\*\) FILTER \(WHERE asked\)::int AS asked/);
    assert.match(text, /count\(\*\) FILTER \(WHERE awaiting\)::int AS awaiting/,
      'and the ones still waiting are counted beside the hours rather than folded into them');
    assert.match(text, /ORDER BY r\.listing_id/, 'a stable order for a batch answer');
    for (const column of ['applicant_id', 'landlord_id', 'rent_zar', 'message', 'income', 'seeker_area']) {
      assert.ok(!sql.includes(column),
        `§5 asks about a landlord\u2019s habit, so ${column} never appears in the read`);
    }

    // The cap: the caller is a comparison page or a deck of cards, and no bind list may grow into the
    // table just because somebody hand-edited a query string.
    await repo.responseTimes(Array.from({ length: 80 }, (_, i) => i + 1));
    assert.equal(r.last().params[0].length, 50, '50 units per read, however many were asked for');

    await repo.responseTimes([]);
    assert.equal(r.seen.length, 2, 'an empty batch is answered without a statement');
    await repo.responseTimes(['nope', null, undefined]);
    assert.equal(r.seen.length, 2, 'and so is a batch that contained nothing usable');
  });

test('the reply-time fold keeps the four counts, the two averages, and no NaN', async () => {
  const r = recorder();
  const repo = new NegotiationRepository(r.db);
  r.setRows([
    {
      listing_id: '7', threads: 6, asked: 4, awaiting: 2, answered: 3,
      median_hours: '6.5', avg_hours: 9.1234,
    },
    // The LEFT JOIN's half-row: threads exist, nothing was measurable, so Postgres sends NULLs.
    { listing_id: '9', threads: 1, asked: 1, awaiting: 1, answered: null, median_hours: null, avg_hours: null },
  ]);
  const map = await repo.responseTimes([7, 9]);
  assert.equal(map.get('7').median_hours, 6.5,
    'a numeric that arrives as a string still leaves as a number');
  assert.equal(map.get('7').avg_hours, 9.12, 'to two decimals — a minute of a 9-hour average is noise');
  assert.deepEqual(map.get('7'), {
    threads: 6, asked: 4, answered: 3, awaiting: 2, median_hours: 6.5, avg_hours: 9.12,
  });
  assert.deepEqual(map.get('9'), {
    threads: 1, asked: 1, answered: 0, awaiting: 1, median_hours: null, avg_hours: null,
  }, 'nothing measurable is zero answers and no hours, never 0 hours and never NaN');
  for (const value of Object.values(map.get('9'))) {
    assert.notEqual(Number.isNaN(value), true, 'and a NaN would print as a number on a seeker\u2019s page');
  }
});

// ---------------------------------------------------------------- the schema's own promises

test('the private floor is a column the listing form can set and no view can print', () => {
  for (const column of ['price_floor_zar', 'auto_accept_zar', 'auto_reject_zar']) {
    assert.match(SCHEMA, new RegExp(`ADD COLUMN IF NOT EXISTS ${column}`));
  }
  // The two rules that make the machine a negotiation rather than a rubber stamp.
  assert.match(SCHEMA, /auto_accept_zar IS NULL OR price_floor_zar IS NULL OR auto_accept_zar >= price_floor_zar/);
  assert.match(SCHEMA, /auto_reject_zar IS NULL OR auto_accept_zar IS NULL OR auto_reject_zar < auto_accept_zar/);
  assert.match(SCHEMA, /max_offer_rounds INT NOT NULL DEFAULT 3\s+CHECK \(max_offer_rounds BETWEEN 1 AND 3\)/);
  assert.match(SCHEMA, /offer_turn_hours INT NOT NULL DEFAULT 24\s+CHECK \(offer_turn_hours BETWEEN 1 AND 168\)/);
});

test('the round cap is a real constraint, so a forgotten check cannot ship a fourth offer', () => {
  assert.match(SCHEMA, /UNIQUE \(negotiation_id, round\)/);
  assert.match(REPO_SRC, /This round has already been offered/,
    'and the code that beats it to the answer gives the seeker a sentence instead of 23505');
});

test('a negotiation always hangs off an application row', () => {
  assert.match(SCHEMA, /application_id BIGINT NOT NULL REFERENCES application\(id\)/);
  assert.match(NegotiationRepository.SELECT_SQL, /JOIN applications\.application a/);
  assert.match(REPO_SRC, /INSERT INTO applications\.negotiation[\s\S]*application_id/,
    'and the insert names it, rather than letting a thread be born unattached');
});

/**
 * `services/web` renders the seeker's page from this repository's rows, and the seeker's shape is
 * the one place the floor must not appear. The columns are read (the landlord's pricing screen needs
 * them) — the contract is that `toApi` gates them, which
 * `test/negotiation-flow.test.js` proves both ways.
 */
test('the floor rides on the thread row so only a landlord-shaped read can use it', () => {
  assert.match(NegotiationRepository.SELECT_SQL, /l\.price_floor_zar/);
  const landlordGate = SERVICE_SRC.match(/\.\.\.\(forRole === 'landlord' \? \{([\s\S]*?)\} : \{\}\)/);
  assert.ok(landlordGate, 'the three private numbers are behind one role check in one place');
  for (const column of ['price_floor_zar', 'auto_accept_zar', 'auto_reject_zar']) {
    assert.match(landlordGate[1], new RegExp(column), `${column} is inside the gate`);
  }
});
