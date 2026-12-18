'use strict';

/**
 * Who a thread call is written as, and who may open its files.
 *
 * Two rules, both of which this desk used to get wrong in the same direction — trusting the easier
 * caller rather than the stricter one:
 *
 *   1. `X-Acting-User` outranks a `by_user` in the body or query. Web and portal relay the browser's
 *      own multipart form verbatim, so a body field is data the caller forwarded, not a claim the
 *      caller verified. A tenant who typed a landlord's id into it had the post written — and read
 *      back side-aware — as that landlord.
 *   2. A thread read and its photographs require a named party. The party rule was written
 *      `if (actorId && !role)`, so a call that named no actor skipped it entirely, and `/media` was
 *      a plain static mount, so a tenant's pictures needed no session at all — only the uuid, which
 *      the thread hands to any viewer in its payload.
 *
 * The file rules here run against the real service with a stub repository; the precedence rule runs
 * against the real controller helper. Nothing touches the database or the disk.
 */
const test = require('node:test');
const assert = require('node:assert');

const fs = require('node:fs');
const path = require('node:path');

const { IssueThreadService } = require('../src/services/IssueThreadService');
const { InternalController } = require('../src/controllers/InternalController');

const SRC = path.join(__dirname, '..', 'src');

/** The service reads the config only for the media prefix and the multer shape. */
const config = {
  selfUrl: 'http://127.0.0.1:3300',
  uploads: {
    issuePrefix: 'issue-media',
    mediaField: 'media',
    maxPerPost: 8,
    maxPerRequest: 24,
    maxBytes: 5 * 1024 * 1024,
    maxVideoBytes: 25 * 1024 * 1024,
    publicPrefix: '/media',
  },
};

const photos = {
  uploader: () => async (req, res, next) => next(),
  accept: async () => [],
  discard: async () => {},
  publicUrl: (key) => `http://127.0.0.1:3300/media/${key}`,
  capLabel: () => 'up to 6 photos and 2 clips',
  store: { target: (key) => path.posix.join('/srv/media', key) },
};

const PARTIES = { tenant_id: 7, landlord_id: 8, provider_id: 9, status: 'open', confirmed_at: null };

function service({ parties = PARTIES, attachment = { request_id: 41, path: 'issue-media/aa.jpg', mime: 'image/jpeg', bytes: 12 } } = {}) {
  const thread = {
    parties: async () => parties,
    attachmentByPath: async (key) => (key === attachment.path ? attachment : null),
    messagesFor: async () => [],
    attachmentsFor: async () => [],
  };
  return new IssueThreadService({ config, photos, thread });
}

// ---------------------------------------------------------------- the actor

test('the session header outranks an actor named in the payload', () => {
  const req = { actingUser: 7 };
  assert.equal(InternalController.actorFor(req, { by_user: 8 }), 7, 'a body field cannot sign a post as somebody else');
  assert.equal(InternalController.actorFor(req, { actor: 8 }), 7);
  assert.equal(InternalController.staffFor(req, { by_staff: 8 }), 7, 'the same rule for a directory decision');
});

test('a peer that forwards only the payload is still believed', () => {
  // The header is what a desk sets from its own session; a service-to-service call may legitimately
  // name the person in the body instead. Dropping this would break every caller that has no actor.
  assert.equal(InternalController.actorFor({}, { by_user: 12 }), 12);
  assert.equal(InternalController.staffFor({}, { staff_id: 12 }), 12);
});

test('neither of them present answers null, which the service refuses', () => {
  assert.equal(InternalController.actorFor({}, {}), null);
  assert.equal(InternalController.staffFor({}, {}), null);
});

/**
 * A source guard rather than a call test, because the failure it prevents is a route added next
 * month: the precedence has to be a property of this file, not of the six places someone remembered.
 */
test('no internal route reads an actor off the request body first', () => {
  const src = fs.readFileSync(path.join(SRC, 'controllers', 'InternalController.js'), 'utf8');
  const inverted = [...src.matchAll(/req\.body\.(?:by_user|actor|by_staff)\s*\|\|\s*req\.actingUser/g)];
  assert.deepEqual(inverted.map((m) => m[0]), [], 'use InternalController.actorFor / staffFor');
  for (const route of ['createRequest', 'transition', 'verification', 'publishProfile', 'createContract', 'decideContract']) {
    assert.match(src, new RegExp(`async ${route}\\([\\s\\S]{0,700}?InternalController\\.(actorFor|staffFor)\\(`),
      `${route} must take its actor through the one helper`);
  }
});

// ------------------------------------------------------------------ the read

test('a thread read that names nobody is refused rather than answered', async () => {
  const svc = service();
  await assert.rejects(() => svc.read(41, null), (err) => err.status === 400);
  await assert.rejects(() => svc.read(41, ''), (err) => err.status === 400, 'an empty actor is the same call');
});

test('a stranger on the thread is refused, and a party is not', async () => {
  const svc = service();
  await assert.rejects(() => svc.read(41, 999), (err) => err.status === 403 && err.code === 'not_on_this_job');
  // The three who may see it: the tenant who raised it, the host, the provider assigned.
  for (const id of [7, 8, 9]) {
    const out = await svc.read(41, id);
    assert.ok(out, `member #${id} is a party`);
  }
});

// ------------------------------------------------------------------ the file

test('a file on a thread the caller is not on answers 403, not 404', async () => {
  const svc = service();
  await assert.rejects(() => svc.fileFor(999, 'issue-media/aa.jpg'),
    (err) => err.status === 403 && err.code === 'not_on_this_job');
});

test('a party gets the resolved path and the row’s own mime and size', async () => {
  const svc = service();
  const out = await svc.fileFor(7, 'issue-media/aa.jpg');
  assert.equal(out.path, path.posix.join('/srv/media', 'issue-media/aa.jpg'));
  assert.equal(out.mime, 'image/jpeg');
  assert.equal(out.bytes, 12);
});

test('nobody is handed a path outside the thread prefix, whatever their id', async () => {
  const svc = service();
  /**
   * The prefix is not a courtesy. Storage also holds `job-photos`, and a deployment that later points
   * CF_STORAGE_DIR at a parent directory would otherwise turn this one route into a file read for any
   * signed-in member of the platform.
   */
  for (const key of ['job-photos/secret.jpg', 'provider-documents/licence.pdf', '/issue-media/../job-photos/x.jpg', '', null]) {
    await assert.rejects(() => svc.fileFor(7, key), (err) => err.status === 404, `${String(key)} is not a thread file`);
  }
});

test('a key with no attachment row answers 404, so the uuid is not an oracle', async () => {
  const svc = service();
  await assert.rejects(() => svc.fileFor(7, 'issue-media/nope.jpg'), (err) => err.status === 404);
});

test('an anonymous caller cannot open a file at all', async () => {
  const svc = service();
  await assert.rejects(() => svc.fileFor(null, 'issue-media/aa.jpg'), (err) => err.status === 400);
});

// ---------------------------------------------------------------- the mount

/**
 * The route only closes the hole if the static mount actually declines these paths first, and the
 * controller sets the headers that keep a browser from caching a fault photograph into a shared
 * profile. Asserted against the shipped source for the same reason as the precedence guard above.
 */
test('the static mount declines the thread prefix and the route that answers it sends no-store', () => {
  const app = fs.readFileSync(path.join(SRC, 'core', 'App.js'), 'utf8');
  assert.match(app, /startsWith\(threadPrefix\)\)\s*return next\(\)/);
  const controller = fs.readFileSync(path.join(SRC, 'controllers', 'MediaController.js'), 'utf8');
  assert.match(controller, /no-store/, 'a tenant’s photograph must not sit in a shared browser');
  assert.match(controller, /nosniff/, 'the stored mime is the only thing a browser may make of the bytes');
  assert.match(controller, /fileFor/, 'authorisation runs before the stream opens');
});
