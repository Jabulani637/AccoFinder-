'use strict';

/**
 * Brief §6's demand layer, as `services/web` writes and draws it.
 *
 * Phase 3 prices a unit from "views, saves, enquiries", and an enquiry already had a table. Views and
 * saves had none, so this pass invented the capture: `listings.listing_demand_event`, written by web
 * from the seeker's own side of the transaction. Three things are pinned here because each has been
 * wrong in a way no page would have shown:
 *
 *   1. the two `ON CONFLICT` clauses, which are the whole deduplication rule and have to name the
 *      partial indexes' predicates — `WHERE kind = 'view'` / `WHERE kind = 'save'` — or Postgres
 *      declines to infer them and one seeker's six cards become six interested people;
 *   2. one predicate for both directions (`DemandService.canTrack`), so a heart cannot fill on the
 *      listing page and then be missing on the results page the seeker came back to;
 *   3. what the pages are allowed to draw: a real `<form>` that posts, on every surface a seeker meets
 *      a listing on, and nothing at all for an account that cannot hold a save.
 *
 * A view is recorded where the row is already in hand (the detail page), never from a `<script>`
 * beacon: a browser that blocks JavaScript still reads a listing, and a page nobody read should not
 * count as somebody who might rent it.
 *
 * `StubDb` is for the statements — it prints the SQL so the conflict targets can be read. `FakeDb` is
 * for the rules — it is a small in-memory table that honours both unique indexes, so a sequence of
 * presses behaves the way the real deduplication would and the service is not testing its own mock.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const Config = require('../src/core/Config');
const Template = require('../src/core/Template');
const UrlBuilder = require('../src/core/UrlBuilder');
const FlashStore = require('../src/core/FlashStore');
const Pagination = require('../src/core/Pagination');
const RequestLocals = require('../src/middleware/RequestLocals');
const Listing = require('../src/models/Listing');
const DemandRepository = require('../src/repositories/DemandRepository');
const DemandService = require('../src/services/DemandService');
const ListingController = require('../src/controllers/ListingController');
const HomeController = require('../src/controllers/HomeController');
const SearchController = require('../src/controllers/SearchController');

const SEEKER = { id: 7, role: 'seeker', isSeeker: true, canApply: true };
const LANDLORD = { id: 3, role: 'landlord', isSeeker: false, canApply: false };
const viewsDir = path.join(__dirname, '..', 'views');

// ============================================================ the two database stand-ins

/** Records every statement and answers with fixed shapes, for asserting on the SQL itself. */
class StubDb {
  constructor(over = {}) {
    this.calls = [];
    this.rows = over.rows || [];
    this.rowCount = over.rowCount === undefined ? 1 : over.rowCount;
    this.throwOn = over.throwOn || null;
  }

  note(sql, params) {
    this.calls.push({ sql, params });
    if (this.throwOn && this.throwOn.test(sql.replace(/\s+/g, ' '))) throw new Error('the connection dropped');
  }

  async query(sql, params) {
    this.note(sql, params);
    return { rows: this.rows, rowCount: this.rowCount };
  }

  async one(sql, params) {
    this.note(sql, params);
    return this.rows[0] || null;
  }

  async all(sql, params) {
    this.note(sql, params);
    return this.rows;
  }

  /** The text of the nth statement. */
  sqlAt(n = 0) { return this.calls[n] ? this.calls[n].sql : ''; }
}

/** `listing_demand_event` in memory, with both partial unique indexes honoured. */
class FakeDb extends StubDb {
  constructor(over = {}) {
    super(over);
    this.table = (over.saved || []).map((id) => ({ listing_id: Number(id), user_id: 7, kind: 'save' }));
    this.views = (over.viewed || []).map(([l, u]) => ({ listing_id: l, user_id: u, kind: 'view' }));
    this.nextId = 1;
  }

  holds(listingId, userId) {
    return this.table.some((r) => r.kind === 'save'
      && r.listing_id === Number(listingId) && r.user_id === Number(userId));
  }

  async query(sql, params) {
    this.note(sql, params);
    const flat = sql.replace(/\s+/g, ' ');
    const [listingId, userId] = params || [];
    if (/INSERT INTO listings\.listing_demand_event/.test(flat)) {
      const kind = /'view'/.test(flat) ? 'view' : 'save';
      const target = /WHERE kind = 'view'/.test(flat) ? 'view' : 'save';
      if (target !== kind) throw new Error(`conflict target says ${target}, statement inserts ${kind}`);
      const pool = kind === 'view' ? this.views : this.table;
      const seen = pool.some((r) => r.kind === kind
        && r.listing_id === Number(listingId) && r.user_id === Number(userId));
      if (seen) return { rows: [], rowCount: 0 };
      const row = { listing_id: Number(listingId), user_id: Number(userId), kind, id: this.nextId++ };
      pool.push(row);
      return { rows: [{ id: row.id }], rowCount: 1 };
    }
    if (/DELETE FROM listings\.listing_demand_event/.test(flat)) {
      const before = this.table.length;
      this.table = this.table.filter((r) => !(r.kind === 'save'
        && r.listing_id === Number(listingId) && r.user_id === Number(userId)));
      return { rows: [], rowCount: before - this.table.length };
    }
    throw new Error(`the fake table does not implement: ${flat}`);
  }

  async one(sql, params) {
    this.note(sql, params);
    const [listingId, userId] = params || [];
    return this.holds(listingId, userId) ? { held: 1 } : null;
  }

  async all(sql, params) {
    this.note(sql, params);
    const [userId, ids] = params || [];
    return this.table
      .filter((r) => r.kind === 'save' && r.user_id === Number(userId) && ids.includes(r.listing_id))
      // A BIGINT comes back from pg as a string; the repository's Set has to survive that.
      .map((r) => ({ listing_id: String(r.listing_id) }));
  }
}

const loggerStub = () => {
  const lines = [];
  const l = {
    lines,
    debug: (m) => lines.push(['debug', m]),
    info: (m) => lines.push(['info', m]),
    warn: (m) => lines.push(['warn', m]),
    error: (m) => lines.push(['error', m]),
    child: () => l,
  };
  return l;
};

// ============================================================ repository: the SQL is the rule

test('a view is one insert whose conflict target names the partial index, and no day is sent from JavaScript', async () => {
  const db = new StubDb({ rows: [{ id: 1 }] });
  const repo = new DemandRepository({ db });
  const counted = await repo.recordView(7, 3);

  const sql = db.sqlAt(0);
  assert.match(sql, /INSERT INTO listings\.listing_demand_event/);
  assert.match(sql, /VALUES \(\$1, \$2, 'view'\)/);
  // The predicate is not decoration: without `WHERE kind = 'view'` Postgres will not infer the partial
  // unique index, so the same seeker's six cards this evening would be six seekers.
  assert.match(sql, /ON CONFLICT \(listing_id, user_id, day\) WHERE kind = 'view' DO NOTHING/);
  assert.match(sql, /RETURNING id/, 'the row coming back is the only answer to "was this one new?"');
  const columnList = /INSERT INTO listings\.listing_demand_event \(([^)]*)\)/.exec(sql)[1];
  assert.equal(/\bday\b/.test(columnList), false,
    'no day column in the insert: "today" stays Postgres\'s clock, not the app server\'s timezone. '
    + 'The conflict target does name day, which is the index\'s predicate, not a value we sent.');
  assert.deepEqual(db.calls[0].params, [7, 3]);
  assert.equal(counted, true);
});

test('a repeat view the same day is neither an error nor a second seeker', async () => {
  const db = new FakeDb({ viewed: [[7, 3]] });
  const repo = new DemandRepository({ db });
  assert.equal(await repo.recordView(7, 3), false,
    'false means "this view did not add a person", which is what §6\'s count needs to know');
  assert.equal(await repo.recordView(8, 3), true, 'a different unit is a different interest');
  assert.equal(db.views.length, 2);
});

test('a save conflicts on (listing, seeker) alone, because it is a state rather than an event', async () => {
  const db = new StubDb({ rows: [{ id: 9 }] });
  const repo = new DemandRepository({ db });
  assert.equal(await repo.addSave(7, 3), true);
  const sql = db.sqlAt(0);
  assert.match(sql, /VALUES \(\$1, \$2, 'save'\)/);
  assert.match(sql, /ON CONFLICT \(listing_id, user_id\) WHERE kind = 'save' DO NOTHING/);
  assert.equal(/ON CONFLICT[^)]*day/.test(sql), false, 'a save has no day in its key: saving twice is one save');

  const again = new FakeDb({ saved: [7] });
  assert.equal(await new DemandRepository({ db: again }).addSave(7, 7), false);
  assert.equal(again.table.length, 1, 'and the table still holds exactly one row for it');
});

test('un-saving answers whether there was anything to unsave', async () => {
  const held = new FakeDb({ saved: [7] });
  assert.equal(await new DemandRepository({ db: held }).removeSave(7, 7), true);
  assert.equal(held.table.length, 0);
  const gone = new FakeDb();
  assert.equal(await new DemandRepository({ db: gone }).removeSave(7, 7), false,
    '"unsaved" and "there was nothing to remove" are different sentences on a page');
  assert.match(gone.sqlAt(0), /DELETE FROM listings\.listing_demand_event/);
  assert.match(gone.sqlAt(0), /AND kind = 'save'/, 'a DELETE with no kind would remove their views too');
});

test('a deck of cards is one query, with the ids bound as an array', async () => {
  const db = new StubDb({ rows: [{ listing_id: '7' }, { listing_id: '11' }] });
  const repo = new DemandRepository({ db });
  const held = await repo.savesFor([7, 11, 12], 3);
  assert.equal(db.calls.length, 1, 'twenty cards must not cost twenty reads');
  assert.match(db.sqlAt(0), /listing_id = ANY\(\$2::bigint\[\]\)/);
  assert.deepEqual(db.calls[0].params, [3, [7, 11, 12]]);
  assert.deepEqual([...held].sort((a, b) => a - b), [7, 11],
    'a bigint comes back as a string; the Set holds numbers');
});

test('a read with nothing to ask for never reaches the database', async () => {
  const db = new StubDb();
  const repo = new DemandRepository({ db });
  assert.equal((await repo.savesFor([], 3)).size, 0);
  assert.equal((await repo.savesFor([7], null)).size, 0);
  assert.equal(await repo.recordView(7, 0), false);
  assert.equal(await repo.addSave('abc', 3), false);
  assert.equal(await repo.isSaved(7, -1), false);
  assert.equal(db.calls.length, 0, 'a hand-edited query string stays in front of the validation');
});

test('idList takes models, numbers and strings, and drops everything that is not a positive integer', () => {
  assert.deepEqual(DemandRepository.idList([{ id: 7 }, '11', 11, -3, 0, 'x', null, undefined, 1.5]), [7, 11]);
  assert.deepEqual(DemandRepository.idList(7), [7]);
});

// ============================================================ service: who may be counted

test('only a signed-in, unsuspended seeker is recorded, and the same rule reads and writes', () => {
  const ok = [
    SEEKER,
    // The identity path hands over a plain object here and a model there; both spell the same person,
    // and a heart that worked for only one of them would be drawn on a guess.
    { id: '12', role: 'seeker' },
    { id: 12, isSeeker: true },
  ];
  for (const user of ok) assert.equal(DemandService.canTrack(user), true, JSON.stringify(user));

  const no = [
    null, undefined, {},
    LANDLORD,
    { id: 3, role: 'landlord' },
    { id: 4, role: 'provider' },
    { id: 5, isSeeker: true, isSuspended: true },
    { id: 6, isSeeker: true, suspended: true },
    { id: 0, isSeeker: true },
    { id: 'x', isSeeker: true },
    { isSeeker: true },                      // no id means nothing to deduplicate a refresh against
  ];
  for (const user of no) assert.equal(DemandService.canTrack(user), false, JSON.stringify(user));
});

test('a press from somebody who cannot be tracked is refused in the words that name the fix', () => {
  assert.throws(() => DemandService.assertCanTrack(null), (err) => {
    assert.equal(err.status, 401);
    assert.match(err.message, /Log in/);
    return true;
  });
  assert.throws(() => DemandService.assertCanTrack(LANDLORD), (err) => {
    assert.equal(err.status, 403);
    assert.equal(err.code, 'not_a_seeker');
    assert.match(err.message, /seeker account/);
    return true;
  });
});

test('a view never costs a seeker the page: a dead database still leaves the listing readable', async () => {
  const log = loggerStub();
  const db = new StubDb({ throwOn: /INSERT INTO listings\.listing_demand_event/ });
  const service = new DemandService({ demandRepo: new DemandRepository({ db, logger: log }), logger: log });
  assert.equal(await service.recordView({ id: 7, isFixture: false }, SEEKER), false);
  assert.deepEqual(log.lines[0], ['warn', 'view not recorded'], 'and it says so in the log');
});

test('a view is written for a seeker on a real listing, and for nobody else', async () => {
  const db = new FakeDb();
  const service = new DemandService({ demandRepo: new DemandRepository({ db }) });
  const listing = { id: 7, isFixture: false };

  assert.equal(await service.recordView(listing, SEEKER), true);
  assert.equal(db.calls.length, 1);
  await service.recordView(listing, null);
  await service.recordView(listing, LANDLORD);                    // a landlord reading their own market
  await service.recordView({ id: 8, isFixture: true }, SEEKER);   // a demo row has no listing to point at
  await service.recordView(null, SEEKER);
  assert.equal(db.calls.length, 1, 'none of those four wrote anything');
});

test('a demo listing refuses a save out loud instead of forgetting it', async () => {
  const service = new DemandService({ demandRepo: new DemandRepository({ db: new FakeDb() }) });
  await assert.rejects(service.toggleSave({ id: 1, isFixture: true }, SEEKER), (err) => {
    assert.equal(err.status, 409);
    assert.equal(err.code, 'fixture_listing');
    assert.match(err.message, /demo listing/);
    return true;
  });
});

// ============================================================ service: the four states of a press

test('the heart flips what is stored, and says what actually happened', async () => {
  const db = new FakeDb();
  const log = loggerStub();
  const service = new DemandService({ demandRepo: new DemandRepository({ db }), logger: log });
  const listing = { id: 7, isFixture: false };

  const saved = await service.toggleSave(listing, SEEKER);          // nothing stored -> press saves it
  assert.equal(saved.saved, true);
  assert.equal(saved.changed, true);
  assert.equal(saved.message, 'Saved. The heart on this place stays filled until you take it back.');
  assert.equal(db.table.length, 1);

  const off = await service.toggleSave(listing, SEEKER);            // same press again -> it comes off
  assert.equal(off.saved, false);
  assert.equal(off.changed, true);
  assert.equal(off.message, 'Removed from your saved places.');
  assert.equal(db.table.length, 0, 'and the row is deleted, not flagged');

  assert.equal(log.lines.some(([level, m]) => level === 'info' && /save set listing=7/.test(m)), true);
});

test('a press that states the state it wants does not write when the state already holds', async () => {
  const db = new FakeDb({ saved: [7] });
  const service = new DemandService({ demandRepo: new DemandRepository({ db }) });
  const reply = await service.toggleSave({ id: 7, isFixture: false }, SEEKER, { on: true });
  assert.equal(reply.saved, true);
  assert.equal(reply.changed, false);
  assert.equal(reply.message, 'Already saved — nothing else changed.',
    'a double-clicked bookmark is not an error, and not a second row either');
  assert.equal(db.calls.length, 1, 'the read is the only statement: nothing was written');
});

test('unsaving a place that was never saved says there was nothing to remove', async () => {
  const db = new FakeDb();
  const service = new DemandService({ demandRepo: new DemandRepository({ db }) });
  const reply = await service.toggleSave({ id: 7, isFixture: false }, SEEKER, { on: false });
  assert.equal(reply.saved, false);
  assert.equal(reply.changed, false);
  assert.equal(reply.message, 'It was not on your saved places, so there was nothing to remove.');
  assert.equal(db.calls.length, 1, 'and the DELETE the state did not need was not sent');
});

test('a save survives a broken read of the current state, because the seeker asked for a state', async () => {
  /* The read is swallowed to false, so `on: true` still writes and the seeker keeps their bookmark.
     The mirror image is deliberate: `save=off` after a failed read deletes nothing, which is the safe
     direction — losing a save the seeker did ask to keep would be the worse of the two mistakes. */
  const db = new FakeDb({ saved: [7], throwOn: /SELECT 1 AS held/ });
  const service = new DemandService({ demandRepo: new DemandRepository({ db }) });
  const reply = await service.toggleSave({ id: 7, isFixture: false }, SEEKER, { on: false });
  assert.equal(reply.saved, false, 'the page will show it unsaved, which is what was pressed');
  assert.equal(db.table.length, 1, 'and the row survives, because nothing was deleted');
});

test('a listing that is gone is a 404, not a heart that silently fills', async () => {
  const service = new DemandService({ demandRepo: new DemandRepository({ db: new FakeDb() }) });
  await assert.rejects(service.toggleSave(null, SEEKER), (err) => {
    assert.equal(err.status, 404);
    return true;
  });
});

// ============================================================ service: drawing a deck

test('decorate asks once for the whole deck and never lets a fixture look saved', async () => {
  const db = new FakeDb({ saved: [11] });
  const service = new DemandService({ demandRepo: new DemandRepository({ db }) });
  const cards = [{ id: 7 }, { id: 11 }, { id: 12, isFixture: true }];
  await service.decorate(cards, SEEKER);
  assert.equal(db.calls.filter((c) => /SELECT listing_id/.test(c.sql)).length, 1);
  assert.deepEqual([cards[0].saved, cards[1].saved, cards[2].saved], [false, true, false]);
});

test('a dead read leaves every heart empty rather than costing the seeker their results', async () => {
  const log = loggerStub();
  const db = new FakeDb({ saved: [7], throwOn: /SELECT listing_id/ });
  const service = new DemandService({ demandRepo: new DemandRepository({ db, logger: log }), logger: log });
  const cards = [{ id: 7 }, { id: 11 }];
  await service.decorate(cards, SEEKER);
  assert.deepEqual(cards.map((c) => c.saved), [false, false]);
  assert.equal(log.lines[0][1], 'saved state not read');
});

test('a deck read for a landlord or an anonymous visitor writes nothing and fills nothing', async () => {
  const db = new FakeDb({ saved: [7] });
  const service = new DemandService({ demandRepo: new DemandRepository({ db }) });
  const cards = [{ id: 7 }, { id: 11 }];
  await service.decorate(cards, null);
  assert.equal(db.calls.length, 0, 'no id means no read to make');
  assert.deepEqual(cards.map((c) => c.saved), [false, false]);
  await service.decorate(cards, LANDLORD);
  assert.equal(db.calls.length, 0);
  assert.deepEqual(cards.map((c) => c.saved), [false, false],
    'nobody else\'s bookmarks are drawn on their page');
});

test('a single listing reads its own state the same way, and swallows the same failures', async () => {
  const held = new FakeDb({ saved: [7] });
  const service = new DemandService({ demandRepo: new DemandRepository({ db: held }) });
  assert.equal(await service.isSaved({ id: 7, isFixture: false }, SEEKER), true);
  assert.equal(await service.isSaved({ id: 7, isFixture: true }, SEEKER), false);
  assert.equal(await service.isSaved({ id: 7, isFixture: false }, LANDLORD), false);
  const broken = new FakeDb({ throwOn: /SELECT 1 AS held/ });
  assert.equal(await new DemandService({ demandRepo: new DemandRepository({ db: broken }) })
    .isSaved({ id: 7, isFixture: false }, SEEKER), false);
});

test('the coverage sentence that goes beside a demand number says what the number cannot mean', () => {
  assert.match(DemandService.COVERAGE_NOTE, /signed-in seekers/);
  assert.match(DemandService.COVERAGE_NOTE, /once per seeker per day/);
  assert.doesNotMatch(DemandService.COVERAGE_NOTE, /page ?views?|hits?/i,
    'it must not promise a figure the table does not hold');
});

// ============================================================ the page harness

const listingRow = (over = {}) => Listing.fromRow({
  id: 7, title: 'Bright flat in Woodstock', description: 'Two rooms, own entrance.',
  city: 'Cape Town', suburb: 'Woodstock', rent_zar: '6500.00', deposit_zar: '6500.00',
  period: 'month', min_lease_months: 12, available_from: '2026-11-01', type_id: 2,
  landlord_id: 3, ...over,
});

/**
 * A real controller stack over fake services. `Config`, `UrlBuilder`, `FlashStore`, `RequestLocals` and
 * `Template` are the production objects, because the thing under test is what a seeker's browser is
 * sent. `.env` is kept out of it by pointing `Config` at this directory, which has none — on a machine
 * where a developer has already switched hybrid pricing on, every fail-closed assertion below would be
 * measuring that file instead of the rule.
 */
function harness(over = {}) {
  const config = new Config(over.config || {}, __dirname);
  const urls = new UrlBuilder({ config });
  const flashes = new FlashStore();
  const locals = new RequestLocals({ config, urls, flashes });
  const db = over.db || new FakeDb();
  const log = loggerStub();
  const demandService = over.demand === null ? null
    : new DemandService({ demandRepo: new DemandRepository({ db, logger: log }), logger: log });

  const listing = over.listing || listingRow();
  /* A page of cards arrives with the pagination maths and the rent span the real service always sends,
     because `views/search.ejs` reads `pagination.total` on its way to the results heading. A deck of
     stand-in rows with `pagination: null` renders nothing: the crash is the template finding out the
     controller had no page to talk about. */
  const deck = () => {
    const items = over.similar || [];
    return {
      items,
      pagination: new Pagination({ total: items.length, page: 1 }),
      rents: { min: null, max: null },
      fixtures: null,
    };
  };
  const listings = {
    async findViewable() { return { listing, fixtures: over.fixtures || null }; },
    async similar() { return over.similar || []; },
    async feed() { return deck(); },
    async paginate() { return deck(); },
    async cities() { return []; },
    async typeCounts() { return []; },
    async rentBounds() { return null; },
  };
  const applications = {
    async forListing() { return over.myApplication || null; },
    async attachStatuses(items) { return items; },
    async gateFor() {
      return { available: true, ready: true, percent: 100, missing: [], missingLabels: [], defaults: null };
    },
    async listForUser() { return []; },
  };
  const offers = {
    allowedFor: () => Boolean(over.allowOffers),
    async offerFace() {
      if (!over.allowOffers) return null;
      return {
        can_offer: true, agreed: false, mode: 'both', asking_zar: 6500, period: 'month',
        min_lease_months: 12, max_rounds: 3, turn_hours: 24, suggested: { low: 5200, high: 6500 },
        open: { count: 0, cap: 5 }, message: '',
      };
    },
  };

  const buildRes = () => {
    const out = {
      locals: {}, headersSent: false, status: 200, sent: null, redirect: null, jsonBody: null,
      status(code) { out.status = code; return out; },
      type() { return out; },
      send(html) { out.sent = html; return out; },
      json(body) { out.jsonBody = body; return out; },
      redirect(code, url) {
        if (typeof code === 'string') { out.redirect = { status: 302, url: code }; return out; }
        out.redirect = { status: code, url };
        return out;
      },
    };
    return out;
  };

  /**
   * A request *and* the response it will render into. `RequestLocals` writes `urls`, `user`, `canOffer`
   * and `loginUrl` onto `res.locals`, and the pair is what a controller really sees — running the
   * middleware against a discarded response would render a page with nothing in it.
   */
  const req = (opts = {}) => {
    const r = {
      params: { id: String(opts.listingId || listing.id) },
      query: opts.query || {},
      body: opts.body || {},
      user: 'user' in opts ? opts.user : SEEKER,
      path: opts.path || '/listing/7/save',
      originalUrl: opts.originalUrl || '/listing/7',
      headers: opts.headers || {},
      cookies: {},
      tokenHash: 'token-hash',
    };
    r.res = buildRes();
    locals.middleware()(r, r.res, () => {});
    return r;
  };

  const template = new Template({ viewsDir });
  const deps = {
    template, config, urls,
    listingService: listings, applicationService: applications,
    conversationService: {}, offerService: offers, nearbyCache: null,
    taxonomyService: { async decorate() { return undefined; } },
    issueService: { async available() { return { tenancies: [], categories: [], providerOk: true }; } },
    demandService,
  };

  return {
    db, log, config, urls, flashes, listing, req, template,
    controller: new ListingController(deps),
    home: new HomeController(deps),
    search: new SearchController(deps),
  };
}

// ============================================================ controller: both faces of one press

test('the heart\'s three spellings of "what state do I want" all read', () => {
  assert.equal(ListingController.saveWanted({ save: 'on' }), true);
  assert.equal(ListingController.saveWanted({ save: 'off' }), false);
  assert.equal(ListingController.saveWanted({ saved: 'true' }), true);
  assert.equal(ListingController.saveWanted({ save: ' ' }), undefined);
  assert.equal(ListingController.saveWanted({}), undefined, 'no value at all means flip what is stored');
  assert.equal(ListingController.saveWanted(), undefined);
  assert.equal(ListingController.saveWanted({ save: 'maybe' }), undefined,
    'an unrecognised word is a flip, not a 400 the seeker cannot act on');
});

test('the API face answers with the state, the change and the sentence', async () => {
  const h = harness();
  const req = h.req({ body: { save: 'on' } });
  await h.controller.saveApi(req, req.res);
  assert.deepEqual(req.res.jsonBody, {
    listing_id: 7, saved: true, changed: true,
    message: 'Saved. The heart on this place stays filled until you take it back.',
  });
  assert.match(h.db.sqlAt(0), /SELECT 1 AS held/, 'the state is read before it is written');
  assert.match(h.db.sqlAt(1), /VALUES \(\$1, \$2, 'save'\)/);
});

test('the form face redirects to where the seeker was and leaves the sentence behind', async () => {
  const h = harness();
  const req = h.req({ body: { save: 'off', next: '/search?city=Cape%20Town&page=2' } });
  await h.controller.saveForm(req, req.res);
  assert.deepEqual(req.res.redirect, { status: 302, url: '/search?city=Cape%20Town&page=2' });
  const pending = h.flashes.take('token-hash');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].message, 'It was not on your saved places, so there was nothing to remove.');
  assert.equal(pending[0].level, 'info', 'a press that changed nothing is not a green banner');
});

test('a demo listing on the form face is a flash, not an error page', async () => {
  const fixture = Object.assign(listingRow({ id: 88 }), { isFixture: true });
  const h = harness({ listing: fixture });
  const req = h.req({ body: { save: 'on', next: '/listing/88' } });
  await h.controller.saveForm(req, req.res);
  assert.deepEqual(req.res.redirect, { status: 302, url: '/listing/88' }, 'the seeker keeps the page they were on');
  const pending = h.flashes.take('token-hash');
  assert.equal(pending[0].message, 'This is a demo listing, so there is nothing to save it against.');
  assert.equal(pending[0].level, 'error');
  assert.equal(h.db.calls.length, 0, 'and nothing was written against a row that has no id');
});

test('an account that cannot hold a save is answered by the gate, not by a half-written row', async () => {
  const h = harness();
  const nobody = h.req({ user: null, body: { save: 'on' } });
  await assert.rejects(h.controller.saveApi(nobody, nobody.res), (err) => {
    assert.equal(err.status, 401);
    return true;
  });
  const landlord = h.req({ user: LANDLORD, body: { save: 'on' } });
  await assert.rejects(h.controller.saveApi(landlord, landlord.res), (err) => {
    assert.equal(err.status, 403);
    assert.equal(err.code, 'not_a_seeker');
    return true;
  });
  assert.equal(h.db.calls.length, 0, 'neither refusal wrote');
});

// ============================================================ the detail page: view counted, heart drawn

test('opening a listing as a seeker counts the view and reads their own save in the same breath', async () => {
  const h = harness();
  const req = h.req();
  const page = await h.controller.index(req, req.res);
  const statements = h.db.calls.map((c) => c.sql.replace(/\s+/g, ' ')).join('\n');
  assert.match(statements, /VALUES \(\$1, \$2, 'view'\)/);
  assert.equal(h.db.calls.filter((c) => /'view'/.test(c.sql)).length, 1,
    'the page is one view, even though the similar cards below it are read too');
  assert.match(page, /aria-pressed="false"/);
  assert.match(page, /name="save" value="on"/, 'the press will produce a save');
  assert.equal(page.includes('cf-btn-pair-one'), false, 'Save and Share are two buttons side by side');
});

test('a seeker who already saved it sees a filled heart, and the press will take it off', async () => {
  const h = harness({ db: new FakeDb({ saved: [7] }) });
  const req = h.req();
  const page = await h.controller.index(req, req.res);
  assert.match(page, /aria-pressed="true"/);
  assert.match(page, /name="save" value="off"/);
  assert.match(page, /♥/);
  assert.match(page, /Saved/);
  assert.equal(h.db.views.length, 1, 'their own save does not stop the view being counted');
});

test('a landlord and an anonymous visitor are offered no heart at all', async () => {
  const h = harness();
  for (const user of [null, LANDLORD]) {
    const req = h.req({ user });
    const page = await h.controller.index(req, req.res);
    assert.equal(page.includes('cf-save-form'), false, `${user ? user.role : 'anonymous'} got a heart`);
    assert.equal(page.includes('cf-act-save'), false);
    assert.match(page, /cf-btn-pair-one/, 'the price card quietly becomes the single Share button');
  }
  assert.equal(h.db.calls.length, 0, 'and nothing was counted for either of them');
});

test('a Kernel without the demand service still draws a working listing page', async () => {
  const h = harness({ demand: null });
  const req = h.req();
  const page = await h.controller.index(req, req.res);
  assert.match(page, /Bright flat in Woodstock/);
  assert.equal(page.includes('cf-save-form'), false, 'no heart, and no form that would be refused');
  assert.equal(h.db.calls.length, 0);
});

test('the listing page still renders for a visitor who is not logged in, helper and all', async () => {
  /* `RequestLocals` gives every view a `canOffer(listing)` helper, and the listing page calls it in its
     log-in call to action. `detailData` used to send a *boolean* of that same name, which replaced the
     helper for the whole page: every anonymous visit threw `canOffer is not a function` on the way out,
     and every similar card below the fold lost its offer button, because the card asks
     `typeof canOffer === 'function'` before it draws one. Both halves are pinned here, on two renders
     of one harness: the anonymous page proves the helper is a function again, the seeker's proves the
     cards under the listing kept the button that helper decides. */
  const h = harness({
    allowOffers: true,
    config: { CF_HYBRID_PRICING: 'true', CF_HYBRID_LANDLORD_IDS: '3' },
    // `negotiable`, not a mode that does not exist: schema.sql:274 allows fixed | negotiable | both,
    // and Listing falls back to `fixed` for anything else — which would silently take the offer door
    // off this page and make the assertion below pass for the wrong reason.
    listing: listingRow({ pricing_mode: 'negotiable' }),
    similar: [listingRow({ id: 12, title: 'Room in Observatory', pricing_mode: 'negotiable' })],
  });
  const req = h.req({ user: null });
  const page = await h.controller.index(req, req.res);
  assert.match(page, /Log in to apply or make an offer/);
  assert.match(page, /Room in Observatory/);
  assert.equal(/cf-act-offer/.test(page), false,
    'a visitor with no account is offered no way in: the card asks `canApply` before `canOffer`, and '
    + '`/listing/:id/offer` is a seeker-gated page anyway');
  assert.equal(page.includes('cf-save-form'), false, 'and no heart for a visitor with no account');

  /* The other half of the same defect: the helper was replaced for the *whole* page, so a seeker's
     similar cards lost their offer button too and nothing threw to say so. Same harness, logged in. */
  const seekerReq = h.req({ user: SEEKER });
  const seekerPage = await h.controller.index(seekerReq, seekerReq.res);
  assert.match(seekerPage, /class="cf-act cf-act-offer"[^>]*href="\/listing\/12\/offer"/,
    'the card under the listing keeps its own way in');
  assert.match(seekerPage, /Make an offer/, 'and the price card above it has its own');
});

// ============================================================ the surfaces a seeker meets a listing on

test('a Find card draws the heart as a posting form, and only for an account that can hold it', async () => {
  const card = (locals) => new Template({ viewsDir }).renderView('partials/listing-card', locals);
  const urls = new UrlBuilder({ config: new Config({}, __dirname) });

  const html = await card({
    ...Template.locals({}), urls, listing: listingRow(), canSave: true,
    savedReturn: '/search?city=Cape%20Town',
  });
  assert.match(html, /<form class="cf-save-form" method="post" action="\/listing\/7\/save"/);
  assert.match(html, /data-endpoint="\/api\/listings\/7\/save"/);
  assert.match(html, /data-cf-save/, 'which is what public/js/cards.js listens for');
  assert.match(html, /name="save" value="on"/);
  assert.match(html, /name="next" value="\/search\?city=Cape%20Town"/,
    'back to the filtered page they were working through');
  assert.match(html, /aria-pressed="false"/);
  assert.match(html, /♡<\/span><span class="cf-act-label">Save/);

  const savedCard = await card({
    ...Template.locals({}), urls, listing: Object.assign(listingRow(), { saved: true }), canSave: true,
  });
  assert.match(savedCard, /name="save" value="off"/);
  assert.match(savedCard, /aria-pressed="true"/);
  assert.match(savedCard, /♥<\/span><span class="cf-act-label">Saved/);
  assert.match(savedCard, /name="next" value="\/listing\/7"/, 'with no local it returns to the listing');

  // The heart's gate and the apply gate are separate: a row can hold an Apply and no heart.
  const noHeart = await card({
    ...Template.locals({ user: SEEKER }), urls, listing: listingRow(), canSave: false,
  });
  assert.equal(noHeart.includes('cf-save-form'), false);
  assert.match(noHeart, /data-cf-quick-apply/, 'the rest of the row is untouched');
  assert.match(noHeart, /data-cf-share/);

  const fixture = await card({
    ...Template.locals({}), urls, listing: Object.assign(listingRow(), { isFixture: true }), canSave: true,
  });
  assert.equal(fixture.includes('cf-save-form'), false, 'a demo card has nothing to save against');
});

test('the home feed\'s post card holds the same press, not the disabled button it shipped with', async () => {
  const post = (locals) => new Template({ viewsDir }).renderView('partials/feed-post', locals);
  const urls = new UrlBuilder({ config: new Config({}, __dirname) });

  const html = await post({
    ...Template.locals({ user: SEEKER }), urls, listing: listingRow(), canSave: true, savedReturn: '/?page=2',
  });
  assert.match(html, /action="\/listing\/7\/save"/);
  assert.match(html, /name="next" value="\/\?page=2"/);
  assert.match(html, /<button type="submit" class="cf-btn cf-btn-quiet cf-act-save"/,
    'a submit button in a form, so it works before any script runs');
  assert.equal(/Saving listings needs a saved_listings table/.test(html), false,
    'the tooltip promised a table that exists now; a lie left on a page outlives the reason for it');

  const noSave = await post({ ...Template.locals({ user: SEEKER }), urls, listing: listingRow(), canSave: false });
  assert.equal(noSave.includes('cf-act-save'), false);
  assert.match(noSave, /data-cf-rate data-listing-id="7"/, 'the Like button became a five-star rating');
  assert.equal((noSave.match(/data-cf-rate-value="/g) || []).length, 5, 'five stars, one per point');
  assert.equal(/Likes are not recorded yet/.test(noSave), false, 'the inert Like button is gone');
});

test('search and home both hand the card the predicate, so a heart appears where listings are listed', async () => {
  const h = harness({
    db: new FakeDb({ saved: [11] }),
    similar: [listingRow({ id: 7 }), listingRow({ id: 11, title: 'Room in Observatory' })],
  });

  const req = h.req({ user: SEEKER, originalUrl: '/search?city=Cape%20Town&page=2', path: '/search' });
  const html = await h.search.results(req, req.res, { city: 'Cape Town' });
  assert.match(html, /<form class="cf-save-form"/);
  assert.match(html, /name="next" value="\/search\?city=Cape%20Town&amp;page=2"/, 'escaped, and still their own page');
  assert.match(html, /name="save" value="off"/, 'the deck read its saved state in one query');
  assert.equal(h.db.calls.filter((c) => /SELECT listing_id/.test(c.sql)).length, 1);

  const landlordReq = h.req({ user: LANDLORD, originalUrl: '/search', path: '/search' });
  const landlordHtml = await h.search.results(landlordReq, landlordReq.res, {});
  assert.equal(landlordHtml.includes('cf-save-form'), false);

  const homeReq = h.req({ user: SEEKER, originalUrl: '/?page=3', path: '/' });
  const homeHtml = await h.home.index(homeReq, homeReq.res);
  assert.match(homeHtml, /<form class="cf-save-form"/, 'the feed post takes the press too');
  assert.match(homeHtml, /name="next" value="\/\?page=3"/);
});

// ============================================================ routes, and the client that upgrades them

test('both faces of the press are routed, and neither asks for verification', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'WebApp.js'), 'utf8');
  const api = src.match(/app\.post\('\/api\/listings\/:id\/save', (\w+), this\.h\(listing\.saveApi\)\)/);
  const form = src.match(/app\.post\('\/listing\/:id\/save', (\w+), this\.h\(listing\.saveForm\)\)/);
  assert.ok(api, 'the JSON door');
  assert.ok(form, 'the no-JavaScript door');
  for (const gate of [api, form]) {
    assert.equal(gate[1], 'loggedIn',
      'a bookmark is not an application: requiring verification would deny the seeker the reason to sign up');
  }
  assert.equal(/save.*requireVerifiedSeeker/.test(src), false);
});

test('the client script upgrades the form rather than replacing it, and repaints from the server', () => {
  const js = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'cards.js'), 'utf8');
  assert.match(js, /CF\.on\('\[data-cf-save\]', 'submit'/, 'it listens for submit, so a press without it is still a form');
  assert.match(js, /e\.preventDefault\(\)/);
  assert.match(js, /var saved = Boolean\(data && data\.saved\)/);
  assert.match(js, /paintSave\(form, saved\)/, 'the heart shows what the database holds, not what was clicked');
  assert.match(js, /window\.location\.assign\(form\.action\)/, 'a 401 or 403 goes to the page that can say why');
});

test('a save button inside a flex row does not steal the row\'s slot from itself', () => {
  const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'web.css'), 'utf8');
  assert.match(css, /\.cf-save-form\s*\{\s*display:\s*contents/);
  assert.match(css, /\.cf-act-save\[aria-pressed="true"\][^}]*var\(--cf-red\)/s);
});
