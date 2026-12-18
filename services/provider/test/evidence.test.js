'use strict';

/**
 * Q2 evidence tests — the rules a job's completion photos rest on, provable without a database.
 *
 * Three kinds of assertion, deliberately:
 *  - the R5 window as a truth table, because every interface reads that one predicate;
 *  - the refusal sentences, because a provider who is blocked has to be told *which* rule stopped
 *    them (and R13 says no config hostname may ride along in the copy);
 *  - the magic-byte check against real bytes on disk, because "this is a jpg" is a claim about the
 *    file's first twelve bytes and nothing else.
 *
 * The live half (a real photo from a phone, a real 422 at the cap, a real 403 across providers)
 * is tools/stage3-proof.js.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const multer = require('multer');

const { Config } = require('../src/core/Config');
const { HttpError } = require('../src/core/HttpError');
const { MediaStore } = require('../src/core/MediaStore');
const { Photos } = require('../src/core/Photos');
const { JobPhotoService } = require('../src/services/JobPhotoService');

const src = (rel) => fs.readFileSync(path.join(__dirname, '..', 'src', rel), 'utf8');
const pub = (rel) => fs.readFileSync(path.join(__dirname, '..', 'public', rel), 'utf8');

const ME = 11;
const OTHER = 12;

const uploads = (over = {}) => ({
  maxPerJob: 6,
  maxBytes: 5 * 1024 * 1024,
  field: 'photos',
  dbPrefix: 'job-photos',
  publicPrefix: '/media',
  publicBase: 'http://desk.test/media',
  ...over,
});

/** A Config-shaped object carrying only what this feature reads, so no test needs an env file. */
const fakeConfig = (over = {}) => ({ uploads: uploads(over) });

/**
 * Timestamps in these tests are bare 'YYYY-MM-DD': ViewHelpers reads one as a calendar day in the
 * machine's own timezone, so the sentence is the same on this PC and on Azure. A UTC instant would
 * print an hour later here and an hour earlier somewhere else, and the assertion would be a lie.
 */
const jobRow = (over = {}) => ({
  id: 8, status: 'in_progress', confirmed_at: null, completed_at: null, ...over,
});

const photoRow = (over = {}) => ({
  id: 1, request_id: 8, path: 'job-photos/a.jpg', position: 0,
  added_by: ME, created_at: '2026-10-12', ...over,
});

const CONFIRMED_ON = '2026-10-13';
const CONFIRMED_LABEL = '2026-10-13 00:00';

/** A stand-in for JobPhotoRepo that keeps the rows a test needs and records the calls it gets. */
function makeRepo(opts = {}) {
  const state = {
    job: 'job' in opts ? opts.job : jobRow(),
    rows: opts.rows || [],
    insertRefuses: Boolean(opts.insertRefuses),
    deleteResult: 'deleteResult' in opts ? opts.deleteResult : 'row',
    found: 'found' in opts ? opts.found : null,
  };
  const calls = [];
  return {
    state,
    calls,
    async jobState({ providerId, jobId }) { calls.push(['jobState', providerId, jobId]); return state.job; },
    async listForJob({ providerId, jobId }) { calls.push(['list', providerId, jobId]); return state.rows.map((r) => ({ ...r })); },
    async countForJob() { return state.rows.length; },
    async insert({ providerId, jobId, path: key, addedBy }) {
      calls.push(['insert', jobId, key, addedBy]);
      if (state.insertRefuses) return null;
      const row = photoRow({
        id: 100 + state.rows.length, request_id: jobId, path: key,
        added_by: addedBy, position: state.rows.length,
      });
      state.rows.push(row);
      return { ...row };
    },
    async findOnMyJob({ photoId }) { calls.push(['find', photoId]); return state.found; },
    async delete({ providerId, photoId }) {
      calls.push(['delete', providerId, photoId]);
      if (state.deleteResult === null) return null;
      const row = state.deleteResult === 'row'
        ? state.rows.find((r) => String(r.id) === String(photoId))
        : state.deleteResult;
      if (!row) return null;
      state.rows = state.rows.filter((r) => String(r.id) !== String(row.id));
      return { id: row.id, request_id: row.request_id, path: row.path, position: row.position, added_by: row.added_by };
    },
  };
}

/** A stand-in for core/Photos that reports what the pipeline was asked to do with the bytes. */
function makePhotos() {
  const done = { accepted: 0, rolledBack: 0, discarded: 0, unlinked: [] };
  return {
    done,
    publicUrl: (key) => `http://desk.test/media/${key}`,
    async accept(files) {
      done.accepted = files.length;
      return files.map((f) => ({ key: `job-photos/${f.filename}`, url: 'http://desk.test/media', size: f.size }));
    },
    async rollback(accepted) { done.rolledBack = accepted.length; },
    async discard(files) { done.discarded += (files || []).length; },
    async remove(key) { done.unlinked.push(key); return true; },
  };
}

const staged = (n) => Array.from({ length: n }, (_, i) => ({
  filename: `f${i}.jpg`, originalname: `f${i}.jpg`, path: `/tmp/stage/f${i}.jpg`, size: 1000,
}));

async function failure(promise) {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new assert.AssertionError({ message: 'expected the call to refuse' });
}

const service = (repo, config = fakeConfig(), identity = null) => new JobPhotoService({
  config, photos: makePhotos(), jobPhotos: repo, identity,
});

// ------------------------------------------------------------------ R5: the window

test('R5: the window is in_progress, or completed and not yet confirmed', () => {
  for (const job of [jobRow({ status: 'in_progress' }), jobRow({ status: 'completed' })]) {
    assert.equal(JobPhotoService.windowOpen(job), true, `${job.status} is inside the window`);
  }
  const closed = [
    jobRow({ status: 'pending_assignment' }),
    jobRow({ status: 'assigned' }),
    jobRow({ status: 'approved' }),
    jobRow({ status: 'completed', confirmed_at: CONFIRMED_ON }),
    jobRow({ status: 'cancelled' }),
    null,
  ];
  for (const job of closed) assert.equal(JobPhotoService.windowOpen(job), false,
    job ? `${job.status}${job.confirmed_at ? '+confirmed' : ''} is outside it` : 'no job is outside it');
});

test('R5: a confirmed job closes the window even while its status still says completed', () => {
  // The state machine leaves status='completed' after confirmation, so confirmed_at is the only
  // thing that tells "still waiting on the landlord" apart from "the landlord has signed".
  assert.equal(JobPhotoService.windowOpen(jobRow({ status: 'completed', confirmed_at: CONFIRMED_ON })), false);
  assert.match(service(makeRepo()).evidenceNote(jobRow({ status: 'completed', confirmed_at: CONFIRMED_ON }), 2),
    new RegExp(`confirmed this job on ${CONFIRMED_LABEL}`));
});

// ------------------------------------------------------------------ the sentences

test('every evidence sentence names the rule, not the plumbing', () => {
  const s = service(makeRepo());
  const notes = [
    s.evidenceNote(jobRow({ status: 'assigned' }), 0),
    s.evidenceNote(jobRow({ status: 'pending_assignment' }), 0),
    s.evidenceNote(jobRow({ status: 'completed', confirmed_at: CONFIRMED_ON }), 0),
    s.evidenceNote(jobRow({ status: 'completed', confirmed_at: CONFIRMED_ON }), 3),
    s.evidenceNote(jobRow(), 0),
    s.evidenceNote(jobRow(), 6),
  ];
  for (const note of notes) {
    assert.ok(note.length > 0, 'a closed or empty window still has to say why');
    assert.ok(!/localhost|http|192\.168/i.test(note), `no hostname in user copy (R13): ${note}`);
    assert.ok(!/try again/i.test(note), `"try again" is not an action here: ${note}`);
    assert.ok(!/undefined|NaN|\[object/.test(note), `no leaked value: ${note}`);
  }
  assert.match(notes[0], /after you accept the job/, 'assigned is too early, and says so');
  assert.match(notes[1], /not in the evidence window/, 'a job that was never mine to work on');
  assert.match(notes[2], /closed with no photos/, 'confirmed with nothing attached still gets the news');
  assert.match(notes[3], /closed with the photos above/);
  assert.match(notes[4], /No photos yet/);
  assert.equal(notes[5], 'All 6 photo slots on this job are used — delete one to replace a photo.');
});

test('an open window with room says nothing (an empty note is not an error)', () => {
  assert.equal(service(makeRepo()).evidenceNote(jobRow(), 3), '');
});

// ------------------------------------------------------------------ the payload

test('the payload carries the cap, the labels and the window — from config, never a template (R7)', async () => {
  const repo = makeRepo({
    rows: [photoRow({ added_by: ME }), photoRow({ id: 2, path: 'job-photos/b.jpg', position: 1, added_by: OTHER })],
  });
  const identity = {
    async users(ids) {
      return new Map(ids.map(String).map((id) => [id, { id, full_name: `Thabo #${id}` }]));
    },
    displayName(card, id) { return card && card.full_name ? card.full_name : `User #${id}`; },
  };
  const out = await service(repo, fakeConfig(), identity).gallery(ME, 8);

  assert.equal(out.job_id, '8');
  assert.equal(out.limit, 6);
  assert.equal(out.remaining, 4);
  assert.equal(out.window_open, true);
  assert.equal(out.status, 'in_progress');
  assert.equal(out.count_label, '2 of 6 · jpg, png or webp · 5 MB each');
  assert.equal(out.add_label, 'Add up to 4 photos');
  assert.equal(out.note, '');
  assert.equal(out.photos.length, 2);
  assert.equal(out.photos[0].url, 'http://desk.test/media/job-photos/a.jpg');
  assert.equal(out.photos[0].added_at_label, '2026-10-12 00:00');
  assert.equal(out.photos[0].added_by_name, 'Thabo #11', 'a name from identity, not a raw id');
  assert.equal(out.photos[0].delete_url, '/api/jobs/8/photos/1');
});

test('with no identity service a photo is still attributed, by id', async () => {
  const out = await service(makeRepo({ rows: [photoRow()] })).gallery(ME, 8);
  assert.equal(out.photos[0].added_by_name, `User #${ME}`);
});

test('R6: only my own photo, only inside the window, gets a delete button', async () => {
  const mine = photoRow({ added_by: ME });
  const theirs = photoRow({ id: 2, path: 'job-photos/b.jpg', position: 1, added_by: OTHER });

  const open = await service(makeRepo({ rows: [mine, theirs] })).gallery(ME, 8);
  assert.equal(open.photos[0].can_delete, true, 'mine, in the window');
  assert.equal(open.photos[1].can_delete, false, 'not mine, in the window');

  const closed = await service(makeRepo({
    job: jobRow({ status: 'completed', confirmed_at: CONFIRMED_ON }),
    rows: [mine],
  })).gallery(ME, 8);
  assert.equal(closed.photos[0].can_delete, false, 'mine, but the window has shut (R5 beats R6)');

  // A string session id must compare equal to the bigint column, or everyone loses their button.
  const asText = await service(makeRepo({ rows: [photoRow({ added_by: String(ME) })] })).gallery(String(ME), 8);
  assert.equal(asText.photos[0].can_delete, true);
});

test('the last slot is offered as "the last photo", and a full strip offers nothing', async () => {
  const five = Array.from({ length: 5 }, (_, i) => photoRow({ id: i + 1, path: `job-photos/${i}.jpg`, position: i }));
  const almost = await service(makeRepo({ rows: five })).gallery(ME, 8);
  assert.equal(almost.remaining, 1);
  assert.equal(almost.add_label, 'Add the last photo');

  const full = await service(makeRepo({
    rows: [...five, photoRow({ id: 6, path: 'job-photos/5.jpg', position: 5 })],
  })).gallery(ME, 8);
  assert.equal(full.remaining, 0);
  assert.equal(full.add_label, '', 'no label means no form');
  assert.match(full.note, /All 6 photo slots/);
});

test('a job that is not on my list answers 404 and never reads the photo table', async () => {
  const repo = makeRepo({ job: null });
  const err = await failure(service(repo).gallery(ME, 999));
  assert.equal(err.status, 404);
  assert.equal(err.message, 'That job is not on your list');
  assert.deepEqual(repo.calls.filter((c) => c[0] === 'list'), [], 'a foreign job is not probed for its photos');
});

test('a job id that is not a number is a 404, not a 500', async () => {
  for (const raw of ['0', '-3', 'abc', '', undefined]) {
    const err = await failure(service(makeRepo()).gallery(ME, raw));
    assert.equal(err.status, 404, `${JSON.stringify(raw)} is not a job`);
  }
});

// ------------------------------------------------------------------ R7: the caps on the way in

test('R7: an over-cap batch is refused with the count and the cap, and the staging is dropped', async () => {
  const photos = makePhotos();
  const repo = makeRepo({ rows: [photoRow(), photoRow({ id: 2, position: 1 })] });
  const s = new JobPhotoService({ config: fakeConfig(), photos, jobPhotos: repo });

  const err = await failure(s.add(ME, 8, staged(5)));
  assert.equal(err.status, 422);
  assert.equal(err.code, 'unprocessable');
  assert.equal(err.message, 'A job holds 6 photos — this one already has 2 and you sent 5.');
  assert.deepEqual(err.details, { limit: 6, existing: 2, sent: 5 });
  assert.equal(photos.done.discarded, 5, 'refused bytes never stay staged');
  assert.equal(photos.done.accepted, 0, 'nothing was published');
  assert.equal(repo.state.rows.length, 2, 'and nothing was written');
});

test('R7: the cap is read from config, so the desk and the app refuse at the same number', async () => {
  const repo = makeRepo({ rows: [photoRow()] });
  const s = new JobPhotoService({ config: fakeConfig({ maxPerJob: 3 }), photos: makePhotos(), jobPhotos: repo });
  const err = await failure(s.add(ME, 8, staged(3)));
  assert.equal(err.status, 422);
  assert.match(err.message, /holds 3 photos — this one already has 1 and you sent 3/);
});

test('R5: photos sent before the job is accepted are refused, and the reason is the sentence', async () => {
  const photos = makePhotos();
  const repo = makeRepo({ job: jobRow({ status: 'assigned' }) });
  const s = new JobPhotoService({ config: fakeConfig(), photos, jobPhotos: repo });

  const err = await failure(s.add(ME, 8, staged(1)));
  assert.equal(err.status, 409);
  assert.equal(err.message, 'You add photos after you accept the job — a picture of work not yet done is not evidence.');
  assert.equal(photos.done.discarded, 1);
  assert.equal(photos.done.accepted, 0, 'a rejected upload must not reach the store');
});

test('R5: a job the landlord has already confirmed takes no more evidence', async () => {
  const repo = makeRepo({ job: jobRow({ status: 'completed', confirmed_at: CONFIRMED_ON }) });
  const err = await failure(service(repo).add(ME, 8, staged(1)));
  assert.equal(err.status, 409);
  assert.match(err.message, new RegExp(`closed with the photos above|closed with no photos`));
});

test('a photo for a job that is not mine is a 404 with the bytes discarded', async () => {
  const photos = makePhotos();
  const s = new JobPhotoService({ config: fakeConfig(), photos, jobPhotos: makeRepo({ job: null }) });
  const err = await failure(s.add(ME, 6, staged(2)));
  assert.equal(err.status, 404);
  assert.equal(photos.done.discarded, 2);
});

test('an empty upload is a 400 that names the missing field', async () => {
  const err = await failure(service(makeRepo()).add(ME, 8, []));
  assert.equal(err.status, 400);
  assert.equal(err.code, 'no_photo_selected', 'badRequest() takes its code first — the message is what a provider reads');
  assert.equal(err.message, 'Select an image to upload');
});

test('a successful add returns the whole refreshed strip, and the offer shrinks', async () => {
  const photos = makePhotos();
  const repo = makeRepo({ rows: [photoRow()] });
  const s = new JobPhotoService({ config: fakeConfig(), photos, jobPhotos: repo });

  const out = await s.add(ME, 8, staged(2));
  assert.equal(out.created, 2);
  assert.equal(photos.done.accepted, 2);
  assert.equal(photos.done.discarded, 0, 'accept() owns the staging once it is given the files');
  assert.equal(out.remaining, 3);
  assert.equal(out.count_label, '3 of 6 · jpg, png or webp · 5 MB each', 'one row already there plus two');
  assert.equal(out.add_label, 'Add up to 3 photos');
  assert.deepEqual(repo.calls.filter((c) => c[0] === 'insert').map((c) => c[3]), [ME, ME],
    'added_by is the session provider, not a form field');
  assert.equal(out.photos.length, 3);
});

test('a landlord who confirms mid-upload costs the provider nothing: 409 and the bytes rolled back', async () => {
  const photos = makePhotos();
  const repo = makeRepo({ insertRefuses: true });
  const s = new JobPhotoService({ config: fakeConfig(), photos, jobPhotos: repo });

  const err = await failure(s.add(ME, 8, staged(1)));
  assert.equal(err.status, 409);
  assert.equal(err.message, 'The landlord closed this job while your photos were uploading — nothing was added.');
  assert.equal(photos.done.rolledBack, 1, 'the INSERT refused, so the published file is removed again');
  assert.equal(repo.state.rows.length, 0, 'no row survived the refusal');
});

// ------------------------------------------------------------------ R6: delete

test('R6: deleting my photo removes the row and the bytes, and re-reads the strip', async () => {
  const photos = makePhotos();
  const repo = makeRepo({ rows: [photoRow({ id: 7, path: 'job-photos/z.jpg' })] });
  const s = new JobPhotoService({ config: fakeConfig(), photos, jobPhotos: repo });

  const out = await s.remove(ME, 7);
  assert.equal(out.deleted, '7');
  assert.equal(out.job_id, '8', 'the row decides the job, not the URL');
  assert.deepEqual(photos.done.unlinked, ['job-photos/z.jpg']);
  assert.equal(out.photos.length, 0);
  assert.equal(out.add_label, 'Add up to 6 photos', 'the strip reopens the moment a slot frees');
});

test("R6: another provider's photo refuses with 403 and says who may delete", async () => {
  const theirs = photoRow({ id: 9, added_by: OTHER });
  const photos = makePhotos();
  const repo = makeRepo({ rows: [theirs], deleteResult: null, found: theirs });
  const s = new JobPhotoService({ config: fakeConfig(), photos, jobPhotos: repo });

  const err = await failure(s.remove(ME, 9));
  assert.equal(err.status, 403);
  assert.equal(err.code, 'not_your_photo');
  assert.equal(err.message, 'Only the provider who added a photo can delete it.');
  assert.deepEqual(photos.done.unlinked, [], 'a refused delete leaves the bytes alone');
});

test('a photo that is not on one of my jobs is a 404 — the same answer as one that does not exist', async () => {
  const err = await failure(service(makeRepo({ deleteResult: null, found: null })).remove(ME, 4242));
  assert.equal(err.status, 404);
  assert.equal(err.message, 'That photo is not on one of your jobs');
});

test('R5: my own photo goes un-deletable once the landlord confirms', async () => {
  const myPhoto = photoRow({ id: 3, added_by: ME });
  const repo = makeRepo({
    job: jobRow({ status: 'completed', confirmed_at: CONFIRMED_ON }),
    rows: [myPhoto],
    deleteResult: null,
    found: myPhoto,
  });
  const err = await failure(service(repo).remove(ME, 3));
  assert.equal(err.status, 409);
  assert.match(err.message, new RegExp(`The landlord confirmed this job on ${CONFIRMED_LABEL}`));
});

test('a photo id that is not a number never reaches the DELETE statement', async () => {
  const repo = makeRepo();
  const err = await failure(service(repo).remove(ME, 'drop-table'));
  assert.equal(err.status, 404);
  assert.deepEqual(repo.calls.filter((c) => c[0] === 'delete'), []);
});

// ------------------------------------------------------------------ R7: magic bytes for real

test("R7: \"is a jpg\" is proved by the first bytes, not the filename or the browser's mime", async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cf-sniff-'));
  const cfg = fakeConfig({ storeRoot: path.join(dir, 'media'), stagingDir: path.join(dir, 'stage') });
  const store = new MediaStore(cfg);
  const photos = new Photos(cfg, store);

  const write = async (name, bytes) => {
    const abs = path.join(dir, name);
    await fsp.writeFile(abs, Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes));
    return abs;
  };
  const jpeg = await write('real.jpg', [0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 3, 4]);
  const png = await write('real.png', [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 9, 9, 9, 9]);
  const webp = await write('real.webp', [...Buffer.from('RIFF'), 0, 0, 0, 0, ...Buffer.from('WEBP'), 1, 2]);
  const text = await write('fake.jpg', 'the landlord owes me money, and this is not a picture of anything');
  const tiny = await write('tiny.jpg', [0xff, 0xd8]);

  assert.equal(await photos.sniff(jpeg), true, 'FF D8 FF is a jpeg whatever the name');
  assert.equal(await photos.sniff(png), true);
  assert.equal(await photos.sniff(webp), true, 'RIFF….WEBP is a webp');
  assert.equal(await photos.sniff(text), false, 'a text file named .jpg is not evidence of work');
  assert.equal(await photos.sniff(tiny), false, 'twelve bytes is the shortest claim worth reading');
  assert.equal(await photos.sniff(path.join(dir, 'missing.jpg')), false, 'a vanished staging file refuses quietly');

  assert.equal(Photos.extensionOf('IMG_2048.JPEG', 'image/jpeg'), 'jpeg');
  assert.equal(Photos.extensionOf('photo', 'image/png'), 'png', 'no extension still gets one from a truthful mime');
  assert.equal(Photos.extensionOf('notes.txt', 'text/plain'), null);
  assert.equal(photos.keyFor('3f1c.jpg'), 'job-photos/3f1c.jpg');
  assert.equal(photos.keyFor('../../etc/passwd'), 'job-photos/passwd', 'a staged name is a basename, always');

  await fsp.rm(dir, { recursive: true, force: true });
});

test('R7: a bad file in a mixed batch un-publishes the good one that went in first', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cf-accept-'));
  const cfg = fakeConfig({
    storeRoot: path.join(dir, 'media'),
    stagingDir: path.join(dir, 'stage'),
    maxBytes: 4096,
  });
  const store = new MediaStore(cfg);
  const photos = new Photos(cfg, store);

  const goodAbs = path.join(dir, 'stage', 'good.jpg');
  const badAbs = path.join(dir, 'stage', 'bad.jpg');
  await fsp.writeFile(goodAbs, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]));
  await fsp.writeFile(badAbs, 'plain text wearing a .jpg name, and long enough to be read');

  const err = await failure(photos.accept([
    { filename: 'good.jpg', originalname: 'good.jpg', path: goodAbs, size: 12 },
    { filename: 'bad.jpg', originalname: 'bad.jpg', path: badAbs, size: 58 },
  ]));
  assert.equal(err.status, 415);
  assert.match(err.message, /“bad.jpg” is not a readable/);

  const shelf = path.join(dir, 'media', 'job-photos');
  assert.equal(fs.readdirSync(shelf).length, 0, 'the rollback leaves an empty shelf, not a half-truth');
  assert.equal(fs.existsSync(goodAbs), false, 'staging is emptied whichever way the call ends');
  assert.equal(fs.existsSync(badAbs), false);

  // The success path in the same temp store: the key is what the row holds, the URL is absolute.
  await fsp.writeFile(goodAbs, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8]));
  const ok = await photos.accept([{ filename: 'good.jpg', originalname: 'good.jpg', path: goodAbs, size: 12 }]);
  assert.equal(ok.length, 1);
  assert.equal(ok[0].key, 'job-photos/good.jpg');
  assert.equal(ok[0].url, 'http://desk.test/media/job-photos/good.jpg');
  assert.equal(ok[0].mime, 'image/jpeg');
  assert.equal(fs.existsSync(path.join(dir, 'media', ok[0].key)), true);
  assert.equal(await photos.storedCount(), 1);

  await fsp.rm(dir, { recursive: true, force: true });
});

test("R7: multer's own refusals become the desk's sentences", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-translate-'));
  const cfg = fakeConfig({ storeRoot: path.join(dir, 'media'), stagingDir: path.join(dir, 'stage') });
  const photos = new Photos(cfg, new MediaStore(cfg));

  const tooBig = photos.translateError(new multer.MulterError('LIMIT_FILE_SIZE'));
  assert.equal(tooBig.status, 413);
  assert.equal(tooBig.message, 'Each photo must be 5 MB or smaller', 'the same megabyte figure the card prints');

  const tooMany = photos.translateError(new multer.MulterError('LIMIT_UNEXPECTED_FILE'));
  assert.equal(tooMany.status, 422);
  assert.equal(tooMany.message, 'A job holds a maximum of 6 photos');

  const other = photos.translateError(new multer.MulterError('LIMIT_FIELD_COUNT'));
  assert.equal(other.status, 400);
  assert.equal(other.code, 'upload_rejected', 'badRequest() is called with its code first');
  assert.match(other.message, /LIMIT_FIELD_COUNT/);

  const passed = HttpError.unsupported('nope');
  assert.equal(photos.translateError(passed), passed, 'an HttpError is already the right answer');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('R8: a storage key cannot walk out of the mounted root', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-store-'));
  const cfg = fakeConfig({ storeRoot: path.join(dir, 'media'), stagingDir: path.join(dir, 'stage') });
  const store = new MediaStore(cfg);

  assert.equal(MediaStore.normalizeKey('job-photos/a.jpg'), 'job-photos/a.jpg');
  assert.equal(MediaStore.normalizeKey('/job-photos//a.jpg'), 'job-photos/a.jpg');
  assert.equal(MediaStore.normalizeKey('job-photos\\a.jpg'), 'job-photos/a.jpg');
  assert.equal(MediaStore.normalizeKey('job-photos/../a.jpg'), '', 'a key that climbs is refused, not re-homed');
  assert.equal(MediaStore.normalizeKey('../../../etc/passwd'), '');
  assert.equal(store.target('job-photos/a.jpg'), path.join(dir, 'media', 'job-photos', 'a.jpg'));
  assert.equal(store.target('../../windows/system32/x'), null);
  assert.equal(store.publicUrl('job-photos/a.jpg'), 'http://desk.test/media/job-photos/a.jpg');
  assert.equal(store.publicUrl('..'), '');
  fs.rmSync(dir, { recursive: true, force: true });
});

test('R8: a backend this portal cannot honour fails at boot rather than losing bytes', () => {
  const before = process.env.CF_MEDIA_BACKEND;
  process.env.CF_MEDIA_BACKEND = 'azure';
  try {
    assert.throws(() => new Config(), /CF_MEDIA_BACKEND "azure"/);
  } finally {
    if (before === undefined) delete process.env.CF_MEDIA_BACKEND;
    else process.env.CF_MEDIA_BACKEND = before;
  }
});

// ------------------------------------------------------------------ the wiring, as source

test('CF_STORAGE_DIR moves the bytes, and the mount and the uploader follow it', () => {
  /* Why this exists: a zip deploy to App Service replaces everything under /home/site/wwwroot, so
     a store left inside the service directory is deleted by the next release. The two settings that
     have to agree are config.storageDir (what express.static serves) and config.uploads.storeRoot
     (what the writer writes), and one env key must move both. */
  const path = require('node:path');
  const before = { store: process.env.CF_STORAGE_DIR, stage: process.env.CF_STAGING_DIR };
  process.env.CF_STORAGE_DIR = 'outside-docroot/media';
  delete process.env.CF_STAGING_DIR;
  try {
    const config = new Config();
    assert.equal(config.storageDir, path.resolve(config.rootDir, 'outside-docroot/media'));
    assert.equal(config.uploads.storeRoot, config.storageDir, 'the uploader writes where the mount reads');
    assert.equal(config.stagingDir, path.resolve(config.rootDir, 'tmp/uploads'), 'staging keeps its default');
    assert.match(config.uploads.publicBase, /\/media$/, 'the URL prefix is unchanged by moving the directory');
  } finally {
    if (before.store === undefined) delete process.env.CF_STORAGE_DIR;
    else process.env.CF_STORAGE_DIR = before.store;
    if (before.stage === undefined) delete process.env.CF_STAGING_DIR;
    else process.env.CF_STAGING_DIR = before.stage;
  }
});

test('the evidence routes are guarded the way every other desk write is', () => {
  const router = src('core/Router.js');
  // `:id(\\d+)` is the path grammar every jobs route uses; the digits-only form is what stops a
  // `GET /api/jobs/../../photos` reaching a controller at all.
  assert.match(router, /get\('\/api\/jobs\/:id\([^)]*\)\/photos', this\.apiGuard\(\)/);
  assert.match(router, /post\('\/api\/jobs\/:id\([^)]*\)\/photos', this\.writeGuard\(\)/,
    'a multipart POST still passes the CSRF/X-Requested-With check before multer opens a file');
  assert.match(router, /delete\('\/api\/jobs\/:id\([^)]*\)\/photos\/:photoId\([^)]*\)', this\.writeGuard\(\)/);
});

test('R8: only the media root is mounted, so a document directory cannot be read as a URL', () => {
  const config = src('core/Config.js');
  const app = src('core/App.js');
  assert.match(config, /this\.storageDir = path\.resolve\(this\.rootDir, this\.str\('CF_STORAGE_DIR', path\.join\('storage', 'media'\)\)\)/,
    'the default is still storage/media, now with an override for a deployment whose docroot is replaced on release');
  assert.match(config, /this\.uploads = \{[\s\S]*?storeRoot: this\.storageDir/, 'the store root is that directory');
  assert.match(app, /express\.static\(config\.storageDir/,
    'App serves exactly storage/media, under /media, and nothing else');
  /**
   * …with one deliberate exception, asserted rather than trusted. A static mount cannot ask who is
   * calling, and `issue-media` holds the inside of a tenant's home, so the mount is now a wrapper that
   * declines that prefix. Both halves are pinned: a handler must still be attached (otherwise the
   * whole /media root silently stops serving job photos), and the decline must reach a route that
   * resolves the session (otherwise a fall-through is just a 404 with better manners).
   */
  assert.match(app, /config\.uploads\.publicPrefix,\s*\(req, res, next\) =>/,
    'the mount wraps the static handler rather than handing it the prefix directly');
  assert.match(app, /startsWith\(threadPrefix\)\)\s*return next\(\)/,
    'a thread file falls through instead of being served anonymously');
  assert.match(src('core/Router.js'), /uploads\.publicPrefix\}\/\$\{this\.config\.uploads\.issuePrefix\}\/:file[\s\S]{0,160}requireAnyUser/,
    'the fall-through lands on a route that reads the cookie before it opens the file');
  const mounted = [...app.matchAll(/express\.static\(([^,)]+),/g)].map((m) => m[1].trim());
  assert.deepEqual(mounted.sort(), ['config.publicDir', 'config.sharedUiDir', 'config.storageDir'],
    'three roots, all of them deliberate — the service directory and the storage parent are not among them');
});

test("the card renders the server's sentence and only offers delete where the server allowed it", () => {
  const ejs = src('views/partials/evidence.ejs');
  assert.match(ejs, /data-evidence-job="<%= job\.id %>"/);
  assert.match(ejs, /<%= evidence\.count_label %>/, 'the cap line is the server’s, not a template guess');
  assert.match(ejs, /<%= evidence\.add_label %>/);
  assert.match(ejs, /data-upload="\/api\/jobs\/<%=\s*job\.id\s*%>\/photos"/);
  assert.ok(!/data-api=/.test(ejs), 'an upload form is not a pfApi JSON call — it must not be routed through it');
  assert.match(ejs, /if \(photo\.can_delete\)[\s\S]*?data-photo-delete/, 'R6 decides in the server, not in the page');
  assert.match(ejs, /evidence\.window_open[\s\S]*?evidence\.remaining > 0/, 'a closed window shows no form at all');
  assert.match(ejs, /accept="image\/jpeg,image\/png,image\/webp"/);
  assert.match(src('views/job-detail.ejs'), /include\('partials\/evidence'\)/);
});

test('the browser uploads one file per request and keeps the header that makes a write legal', () => {
  const js = pub('provider.js');
  assert.match(js, /async function pfUpload\(path, formData/, 'pfUpload is a named helper, not an inline fetch');
  const body = js.slice(js.indexOf('async function pfUpload'), js.indexOf('window.pfUpload'));
  assert.match(body, /'X-Requested-With': 'fetch'/, 'a multipart write sends the CSRF header pfApi sends');
  assert.ok(!body.includes('Content-Type'), 'setting it by hand would drop the boundary the browser adds');
  assert.match(js, /form\.querySelector\('input\[type="file"\]'\)|new FormData\(/, 'the files come from the form');
  assert.match(js, /Uploading \$\{[^}]*\} of \$\{[^}]*\}/, 'a multi-file run says how far it has got');
  assert.match(js, /\$\{added\} of \$\{total\} uploaded/, 'the partial-success line is the empty-states spec');
  assert.match(js, /err\.status === 409 \|\| err\.status === 422/,
    'a state refusal stops the batch instead of hammering a closed window');
  assert.ok(!/maxPerJob|max.*=\s*6\b/i.test(js), 'the cap is not hard-coded in the client either (R7)');
});

test('the desk never re-invents the timestamp or the megabyte figure', () => {
  const serviceSrc = src('services/JobPhotoService.js');
  assert.match(serviceSrc, /this\.fmt\.dateTime\(/, 'added_at_label comes from ViewHelpers');
  assert.match(serviceSrc, /this\.fmt\.megabytes\(/);
  assert.ok(!/toLocaleString|getHours/.test(serviceSrc), 'no ad-hoc formatting in a service');
  const photoSrc = src('core/Photos.js');
  assert.match(photoSrc, /this\.fmt\.megabytes\(uploads\.maxBytes\)/, 'and the 413 quotes the same figure');
});

/**
 * The INSERT's RETURNING clause is the one statement here that names `p.` — and an INSERT's
 * RETURNING can only see the target table, which Postgres calls `request_photo` unless the
 * INSERT aliases it. Without `AS p` the statement dies with 42P01 ("missing FROM-clause entry
 * for table \"p\"") on every upload, before any rule above even runs. The fake db records the
 * SQL so the alias is asserted without a live server.
 */
test('the photo INSERT aliases its target so RETURNING p.* is in scope', async () => {
  const { JobPhotoRepo } = require('../src/repositories/JobPhotoRepo');
  const calls = [];
  const fake = {
    async value() { return 0; },
    async one(sql, params) { calls.push({ sql, params }); return null; },
    async all() { return []; },
  };
  await new JobPhotoRepo(fake).insert({ providerId: ME, jobId: 8, path: 'job-photos/x.png', addedBy: ME });
  const insert = calls.find((c) => /INSERT INTO maintenance\.request_photo/.test(c.sql));
  assert.ok(insert, 'the repo issues the INSERT');
  assert.match(insert.sql, /INSERT INTO maintenance\.request_photo AS p\b/,
    'the target carries the alias the RETURNING list uses');
  assert.match(insert.sql, /RETURNING\s+p\.id/, 'RETURNING still reads the shared PHOTO_COLUMNS');
});
