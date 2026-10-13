'use strict';

/**
 * The building's shared gallery (design package 2-screens/02 §L2, 4-build-plan.md P3).
 *
 * Same rule as the rest of the portfolio suite: no Postgres. What is under test is what the service
 * does with a cap and a set of staged files, and what it refuses when a building is not the caller's.
 * The SQL itself is proven by the live gate against the dev fixture (tools/portal-property-check.js).
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { PropertyPhotoService } = require('../src/services/PropertyPhotoService');
const { PropertyPhotoController } = require('../src/controllers/PropertyPhotoController');

const LANDLORD = '3';
const OTHER = '9';

/** The one cap the portal already publishes (Config.js:124-126 `CF_MAX_PHOTOS`). */
const config = { uploads: { maxPerListing: 8, maxBytes: 5 * 1024 * 1024, field: 'photos', dbPrefix: 'photos' } };

const staged = (...names) => names.map((n) => ({ originalname: n, filename: n, path: `/tmp/${n}`, size: 1024 }));

/**
 * The media pipeline, recorded rather than run: what a test can assert on a fake `Photos` is the
 * order of ownership — nothing is published before the parent check, nothing is left published when
 * the row fails.
 */
function media(files = staged('gate.jpg')) {
  const calls = { accepted: null, discarded: [], rolledBack: [], removed: [] };
  return {
    calls,
    files,
    uploader() { return async () => files; },
    publicUrl: (key) => `http://portal.test/media/${key}`,
    async accept(list) { calls.accepted = list.map((f) => f.filename); return list.map((f) => ({ key: `photos/${f.filename}`, filename: f.filename })); },
    async discard(list) { calls.discarded.push((list || []).map((f) => f.filename || f)); },
    async rollback(list) { calls.rolledBack.push(list.map((f) => f.key)); },
    async remove(key) { calls.removed.push(key); return true; },
  };
}

function photosRepo({ owned = true, count = 0, rows = [], failInsert = false } = {}) {
  const state = { inserted: [], deleted: null };
  return {
    state,
    async countForProperty(landlordId) { return String(landlordId) === LANDLORD ? count : 0; },
    async listForProperty(landlordId) { return String(landlordId) === LANDLORD ? rows : []; },
    async nextPosition() { return count + state.inserted.length; },
    async insert(landlordId, propertyId, key, position) {
      if (String(landlordId) !== LANDLORD) return null;
      if (failInsert) throw new Error('storage said yes, the database said no');
      const row = { id: String(20 + state.inserted.length), property_id: String(propertyId), path: key, position };
      state.inserted.push(row);
      return row;
    },
    async findOwned(landlordId, photoId) {
      if (!owned || String(landlordId) !== LANDLORD) return null;
      return { id: String(photoId), property_id: '1', path: 'photos/gate.jpg', position: 0 };
    },
    async delete(landlordId, photoId) {
      if (!owned || String(landlordId) !== LANDLORD) return null;
      state.deleted = String(photoId);
      return { id: String(photoId), property_id: '1', path: 'photos/gate.jpg' };
    },
  };
}

function propertiesRepo() {
  return {
    async bare(landlordId, propertyId) {
      if (String(landlordId) !== LANDLORD || String(propertyId) !== '1') return null;
      return { id: '1', name: 'Klipfontein Court', city: 'Cape Town' };
    },
  };
}

function service(opts = {}) {
  const core = opts.core || media(opts.files);
  const repo = opts.repo || photosRepo(opts.repoOpts);
  return {
    core,
    repo,
    svc: new PropertyPhotoService({ config, photos: core, propertyPhotos: repo, properties: propertiesRepo() }),
  };
}

test('the cap is the listing cap: seven stored and two sent breaks it before anything is published', async () => {
  const { core, svc } = service({ repoOpts: { count: 7 }, files: staged('a.jpg', 'b.jpg') });
  await assert.rejects(
    () => svc.upload(LANDLORD, '1', { files: staged('a.jpg', 'b.jpg') }),
    (err) => err.status === 422 && err.details.limit === 8 && err.details.existing === 7 && err.details.sent === 2,
  );
  assert.equal(core.calls.accepted, null, 'nothing reached the store');
  assert.deepEqual(core.calls.discarded[0], ['a.jpg', 'b.jpg'], 'the staged copies were dropped');
});

test('a building that is not yours is a 404, and the files are dropped rather than stored', async () => {
  const { core, repo, svc } = service();
  await assert.rejects(() => svc.upload(OTHER, '1', { files: staged('gate.jpg') }), (err) => err.status === 404);
  assert.equal(core.calls.accepted, null);
  assert.equal(repo.state.inserted.length, 0);
  assert.deepEqual(core.calls.discarded[0], ['gate.jpg']);
});

test('the 404 names the property, not the landlord’s whole portfolio', async () => {
  const { svc } = service();
  await assert.rejects(
    () => svc.upload(LANDLORD, '42', { files: staged('gate.jpg') }),
    (err) => err.status === 404 && /that id/.test(err.message),
  );
});

test('no files is a 400 before the cap is even read', async () => {
  const { svc } = service();
  await assert.rejects(() => svc.upload(LANDLORD, '1', { files: [] }), (err) => err.status === 400);
});

test('a stored photo is handed back as a URL and a filename the page can render', async () => {
  const { svc } = service({
    repoOpts: { rows: [{ id: '11', property_id: '1', path: 'photos/gate.jpg', position: 0, created_at: new Date('2026-10-13T08:00:00Z') }] },
  });
  const rows = await svc.listForProperty(LANDLORD, '1');
  assert.equal(rows[0].url, 'http://portal.test/media/photos/gate.jpg');
  assert.equal(rows[0].filename, 'gate.jpg');
});

test('two files accepted become two rows in the landlord’s own building', async () => {
  const { repo, svc } = service({ repoOpts: { count: 0 }, files: staged('yard.jpg', 'gate.jpg') });
  const out = await svc.upload(LANDLORD, '1', { files: staged('yard.jpg', 'gate.jpg') });
  assert.equal(out.created.length, 2);
  assert.deepEqual(repo.state.inserted.map((r) => r.property_id), ['1', '1']);
  assert.equal(out.remaining, 6, 'the cap is counted from what the write actually stored, not what was sent');
});

test('a row that fails after the bytes landed rolls the bytes back — no orphan in the store', async () => {
  const { core, svc } = service({ repoOpts: { failInsert: true } });
  await assert.rejects(() => svc.upload(LANDLORD, '1', { files: staged('gate.jpg') }));
  assert.deepEqual(core.calls.rolledBack[0], ['photos/gate.jpg']);
});

test('deleting takes the row first and the stored bytes second, and says which building to return to', async () => {
  const { core, repo, svc } = service();
  const gone = await svc.remove(LANDLORD, '11');
  assert.equal(repo.state.deleted, '11');
  assert.deepEqual(core.calls.removed, ['photos/gate.jpg']);
  assert.equal(gone.property_id, '1', 'the page redirect needs the parent, not just the photo');
});

test('a photo of somebody else’s building cannot be deleted, and no byte is touched', async () => {
  const { core, repo, svc } = service({ repoOpts: { owned: false } });
  await assert.rejects(() => svc.remove(OTHER, '11'), (err) => err.status === 404);
  assert.equal(repo.state.deleted, null);
  assert.equal(core.calls.removed.length, 0);
});

// ---- the two interfaces on one handler ---------------------------------------------------------

function controller(deps) {
  const out = { json: null, redirect: null, flash: [], status: null, rendered: null };
  const req = {
    user: { id: LANDLORD, role: 'landlord' }, params: {}, body: {}, method: 'POST',
    headers: { accept: 'text/html' },
    get(name) { return this.headers[String(name).toLowerCase()] || ''; },
    flash: (message, type) => out.flash.push({ message, type }),
  };
  const res = {
    json: (body) => { out.json = body; return res; },
    redirect: (where) => { out.redirect = where; return res; },
    status: (code) => { out.status = code; return res; },
    render: (view, locals) => { out.rendered = { view, locals }; return res; },
  };
  return { req, res, out, controller: new PropertyPhotoController(deps) };
}

test('a phone upload gets the new gallery back and the remaining slots', async () => {
  const core = media();
  const lane = controller({
    config,
    photos: core,
    propertyPhotoService: {
      async upload() {
        return {
          created: [{ id: '11', property_id: '1', path: 'photos/gate.jpg', position: 0 }],
          photos: [{ id: '11', property_id: '1', path: 'photos/gate.jpg', position: 0, url: 'http://portal.test/media/photos/gate.jpg' }],
          remaining: 7,
        };
      },
    },
  });
  lane.req.isApi = true;
  lane.req.params = { id: '1' };
  await lane.controller.upload(lane.req, lane.res);
  assert.equal(lane.out.json.property_id, '1');
  assert.equal(lane.out.json.remaining, 7);
  assert.equal(lane.out.json.photos[0].delete_url, '/api/property-photos/11',
    'a building photo is deleted on its own route, never through a unit photo’s id');
});

test('a browser upload lands back on the building it wrote, with one sentence', async () => {
  const core = media();
  const lane = controller({
    config,
    photos: core,
    propertyPhotoService: { async upload() { return { created: [{ id: '11' }], photos: [], remaining: 7 }; } },
  });
  lane.req.params = { id: '1' };
  await lane.controller.upload(lane.req, lane.res);
  assert.equal(lane.out.redirect, '/properties/1');
  assert.equal(lane.out.flash[0].message, '1 photo added to this property');
});

test('an upload the service refuses is a flash on L2 for a browser and the raw error for a phone', async () => {
  const { HttpError } = require('../src/core/HttpError');
  const refuse = () => controller({
    config,
    photos: media(),
    propertyPhotoService: {
      async upload() { throw new HttpError(422, 'unprocessable', 'A property holds 8 photos — it has 8, you sent 1', { limit: 8, existing: 8, sent: 1 }); },
    },
  });

  const browser = refuse();
  browser.req.params = { id: '1' };
  await browser.controller.upload(browser.req, browser.res);
  assert.equal(browser.out.redirect, '/properties/1');
  assert.equal(browser.out.flash[0].type, 'error');

  const phone = refuse();
  phone.req.isApi = true;
  phone.req.params = { id: '1' };
  await assert.rejects(
    () => phone.controller.upload(phone.req, phone.res),
    (err) => err.status === 422 && err.details.existing === 8,
  );
});

test('the gallery route answers with the cap it enforced, so a page never has to hard-code 8', async () => {
  const lane = controller({
    config,
    photos: media(),
    propertyPhotoService: {
      async gallery() {
        return [{ id: '11', property_id: '1', path: 'photos/gate.jpg', position: 0, url: 'http://x/gate.jpg' }];
      },
    },
  });
  lane.req.params = { id: '1' };
  await lane.controller.list(lane.req, lane.res);
  assert.equal(lane.out.json.limit, 8);
  assert.equal(lane.out.json.remaining, 7);
  assert.equal(lane.out.json.photos[0].id, '11');
});

/**
 * GET /api/properties/:id/photos on a building that is not the caller's has to answer like POST and
 * DELETE do. An empty 200 would read as "this address has no shared photos yet", which is a fact
 * about somebody else's portfolio.
 */
test('a gallery read for a building you do not have is the same 404 an upload gets', async () => {
  const row = { id: '11', property_id: '1', path: 'photos/gate.jpg', position: 0 };
  const { svc } = service({ repoOpts: { rows: [row] } });

  const mine = await svc.gallery(LANDLORD, '1');
  assert.equal(mine.length, 1);
  assert.equal(mine[0].url, 'http://portal.test/media/photos/gate.jpg');
  assert.equal(mine[0].filename, 'gate.jpg');

  await assert.rejects(() => svc.gallery(OTHER, '1'), (err) => err.status === 404);
  await assert.rejects(() => svc.gallery(LANDLORD, '42'), (err) => err.status === 404);
});

test('a delete a browser posted returns to the building, and a wrong id is a flash not a 500', async () => {
  const ok = controller({
    config,
    photos: media(),
    propertyPhotoService: {
      async remove() { return { id: '11', property_id: '1', path: 'photos/gate.jpg', file_removed: true }; },
      async listForProperty() { return []; },
    },
  });
  ok.req.params = { id: '11' };
  await ok.controller.destroy(ok.req, ok.res);
  assert.equal(ok.out.redirect, '/properties/1');
  assert.equal(ok.out.flash[0].message, 'Photo deleted from this property');

  const notYours = controller({
    config,
    photos: media(),
    propertyPhotoService: {
      async remove() { const { HttpError } = require('../src/core/HttpError'); throw HttpError.notFound('That photo is not yours'); },
    },
  });
  notYours.req.params = { id: '99' };
  await notYours.controller.destroy(notYours.req, notYours.res);
  assert.equal(notYours.out.redirect, '/properties', 'with no parent known, L1 is the honest place to land');
});
