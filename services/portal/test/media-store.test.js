'use strict';

/**
 * CONTRACTS §7 / §8.1 and DEPLOYMENT §1 for services/portal: a listing photo is a storage
 * key in the DB, the bytes live behind an adapter (local disk or Azure Blob), and every
 * consumer is handed an absolute URL for them.
 *
 * The blob cases run against a real socket rather than a mock, because the part worth
 * trusting is what leaves the process: the URL shape, the SAS, the Put Blob headers, and
 * the bytes themselves. A fake fetch would happily pass a request Azure answers 400.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { MediaStore, DiskMediaStore, buildMediaStore } = require('../src/core/MediaStore');
const { Photos } = require('../src/core/Photos');
const { Config } = require('../src/core/Config');
const { HttpError } = require('../src/core/HttpError');

/** Same shape Config gives the adapter, pointed at a throwaway directory. */
function storeConfig(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-media-'));
  return {
    root,
    config: {
      paths: { storage: root },
      uploads: {
        dbPrefix: 'photos',
        publicPrefix: '/media',
        field: 'photos',
        maxBytes: 5 * 1024 * 1024,
        maxPerListing: 8,
        staging: path.join(root, 'tmp', 'uploads'),
      },
      media: {
        backend: 'disk',
        publicBase: 'http://portal.accofinder.test/media',
        endpoint: '',
        container: '',
        sas: '',
        timeoutMs: 15000,
        ...overrides,
      },
    },
  };
}

/** The bytes a real photo starts with — sniffing is one of the things under test. */
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 7)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(16, 1)]);

async function stagedFile(root, name, bytes) {
  const dir = path.join(root, 'tmp', 'uploads');
  await fsp.mkdir(dir, { recursive: true });
  const target = path.join(dir, name);
  await fsp.writeFile(target, bytes);
  return { path: target, filename: name, originalname: name, size: bytes.length, mimetype: 'image/jpeg' };
}

/** A stand-in for the storage endpoint: records every request, answers as told. */
async function blobPeer() {
  const state = { requests: [], failWith: 0, errorBody: '' };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      state.requests.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks),
      });
      if (state.failWith) res.writeHead(state.failWith, { 'content-type': 'text/plain' }).end(state.errorBody);
      else res.writeHead(201).end();
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    state,
    close: () => new Promise((done) => server.close(done)),
  };
}

// ---- the storage key is the contract --------------------------------------------------------

test('a storage key survives every spelling the DB or a caller has used', () => {
  assert.equal(MediaStore.normalizeKey('photos/9f1c.jpg'), 'photos/9f1c.jpg');
  assert.equal(MediaStore.normalizeKey('/photos/9f1c.jpg'), 'photos/9f1c.jpg');
  assert.equal(MediaStore.normalizeKey('photos\\9f1c.jpg'), 'photos/9f1c.jpg');
  assert.equal(MediaStore.normalizeKey('9f1c.jpg'), '9f1c.jpg');
  assert.equal(MediaStore.normalizeKey('photos//nested/deep.png'), 'photos/nested/deep.png');
  assert.equal(MediaStore.normalizeKey(''), '');
  assert.equal(MediaStore.normalizeKey('../escape.jpg'), '');
  assert.equal(MediaStore.normalizeKey('photos/../../escape.jpg'), '');
});

test('a key cannot walk a write out of the store, whichever direction it tries', async (t) => {
  const { root, config } = storeConfig();
  const store = new DiskMediaStore(config);
  const source = await stagedFile(root, 'source.jpg', JPEG);
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  for (const key of ['../../outside.jpg', '..\\..\\outside.jpg']) {
    await assert.rejects(store.put(source.path, key), /refused photo key/);
    assert.equal(await store.remove(key), false);
  }
  assert.deepEqual((await fsp.readdir(root)).sort(), ['photos', 'tmp'], 'nothing was written beside the store root');
});

// ---- backend selection ----------------------------------------------------------------------

test('disk is the default, and blob needs the three values a request is made of', () => {
  assert.equal(buildMediaStore(storeConfig().config).backend, 'disk');

  const { config } = storeConfig({ backend: 'blob', endpoint: 'http://127.0.0.1:1', container: 'accophotos' });
  assert.throws(() => buildMediaStore(config), /CF_AZURE_BLOB_SAS/);
  config.media.container = '';
  assert.throws(() => buildMediaStore(config), /CF_AZURE_BLOB_ENDPOINT/);
  config.media.container = 'accophotos';
  config.media.endpoint = '';
  assert.throws(() => buildMediaStore(config), /CF_AZURE_BLOB_ENDPOINT/);
});

test('a backend name nobody meant is an error at boot, not a quiet fallback to disk', () => {
  assert.throws(() => buildMediaStore(storeConfig({ backend: 's3' }).config), /not disk or blob/);
});

test('CF_MEDIA_PUBLIC_BASE re-points every URL, and blob derives one when it is unset', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-media-cfg-'));
  const keys = ['CF_ENV', 'CF_MEDIA_BACKEND', 'CF_MEDIA_PUBLIC_BASE', 'CF_AZURE_BLOB_ENDPOINT', 'CF_AZURE_CONTAINER', 'CF_AZURE_BLOB_SAS'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    process.env.CF_ENV = 'development';
    const disk = new Config(dir);
    assert.equal(disk.media.backend, 'disk');
    assert.equal(disk.media.publicBase, `${disk.urls.self}/media`);
    assert.equal(disk.uploads.staging, path.join(dir, 'tmp', 'uploads'));

    process.env.CF_MEDIA_BACKEND = 'blob';
    process.env.CF_AZURE_BLOB_ENDPOINT = 'https://accophotosstore.blob.core.windows.net/';
    process.env.CF_AZURE_CONTAINER = 'accophotos';
    process.env.CF_AZURE_BLOB_SAS = 'sv=2021-08-06&sr=c&sp=rcwd&sig=abc';
    assert.equal(new Config(dir).media.publicBase, 'https://accophotosstore.blob.core.windows.net/accophotos');

    process.env.CF_MEDIA_PUBLIC_BASE = 'https://photos.accofinder.com/';
    assert.equal(new Config(dir).media.publicBase, 'https://photos.accofinder.com');
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the disk backend -----------------------------------------------------------------------

test('disk writes the key under the storage root and publishes it absolutely', async (t) => {
  const { root, config } = storeConfig();
  const store = buildMediaStore(config);
  const source = await stagedFile(root, 'aaa.jpg', JPEG);
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const put = await store.put(source.path, 'photos/aaa.jpg');
  assert.equal(put.key, 'photos/aaa.jpg');
  assert.equal(put.url, 'http://portal.accofinder.test/media/photos/aaa.jpg');
  assert.deepEqual(await fsp.readFile(path.join(root, 'photos', 'aaa.jpg')), JPEG);
  assert.equal(await store.count(), 1);
  assert.equal(await store.remove('photos/aaa.jpg'), true);
  assert.equal(await store.remove('photos/aaa.jpg'), false, 'a second delete is not a failure');
  assert.equal(await store.count(), 0);
});

// ---- the blob backend -----------------------------------------------------------------------

test('a blob upload is a Put Blob at the container URL carrying the SAS', async (t) => {
  const peer = await blobPeer();
  const { root, config } = storeConfig({
    backend: 'blob', endpoint: peer.url, container: 'accophotos', sas: '?sv=2021-08-06&sr=c&sp=rcwd&sig=abc',
  });
  const store = buildMediaStore(config);
  const source = await stagedFile(root, 'bbb.jpg', JPEG);
  t.after(async () => { await peer.close(); await fsp.rm(root, { recursive: true, force: true }); });

  const put = await store.put(source.path, 'photos/bbb.jpg');
  assert.equal(put.url, 'http://portal.accofinder.test/media/photos/bbb.jpg');
  assert.equal(put.size, JPEG.length);

  const seen = peer.state.requests[0];
  assert.equal(seen.method, 'PUT');
  assert.equal(seen.url, '/accophotos/photos/bbb.jpg?sv=2021-08-06&sr=c&sp=rcwd&sig=abc');
  assert.equal(seen.headers['x-ms-blob-type'], 'BlockBlob');
  assert.equal(seen.headers['content-type'], 'image/jpeg');
  assert.equal(seen.headers['x-ms-blob-content-type'], 'image/jpeg');
  assert.equal(seen.headers.authorization, undefined, 'a SAS request must not carry a key signature');
  assert.deepEqual(seen.body, JPEG);
});

test('a stored PNG keeps its own content type, and a name with a space is escaped', async (t) => {
  const peer = await blobPeer();
  const { root, config } = storeConfig({ backend: 'blob', endpoint: peer.url, container: 'accophotos', sas: 'sv=2021-08-06&sig=x' });
  const store = buildMediaStore(config);
  const source = await stagedFile(root, 'shot one.png', PNG);
  t.after(async () => { await peer.close(); await fsp.rm(root, { recursive: true, force: true }); });

  await store.put(source.path, 'photos/shot one.png');
  assert.equal(peer.state.requests[0].url, '/accophotos/photos/shot%20one.png?sv=2021-08-06&sig=x');
  assert.equal(peer.state.requests[0].headers['x-ms-blob-content-type'], 'image/png');
});

test('a delete releases the blob, and one that is already gone is not an error', async (t) => {
  const peer = await blobPeer();
  const { config } = storeConfig({ backend: 'blob', endpoint: peer.url, container: 'accophotos', sas: 'sv=1&sig=x' });
  const store = buildMediaStore(config);
  t.after(() => peer.close());

  assert.equal(await store.remove('photos/ccc.jpg'), true);
  assert.equal(peer.state.requests[0].method, 'DELETE');
  assert.equal(peer.state.requests[0].url, '/accophotos/photos/ccc.jpg?sv=1&sig=x');

  peer.state.failWith = 404;
  peer.state.errorBody = 'BlobNotFound';
  assert.equal(await store.remove('photos/gone.jpg'), false);

  peer.state.failWith = 500;
  peer.state.errorBody = 'ServerBusy';
  await assert.rejects(store.remove('photos/busy.jpg'), /blob DELETE answered 500/);
});

// ---- the upload pipeline ----------------------------------------------------------------------

test('accept() publishes verified bytes and leaves nothing staged', async (t) => {
  const { root, config } = storeConfig();
  const photos = new Photos(config, buildMediaStore(config));
  const good = await stagedFile(root, 'good.jpg', JPEG);
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const accepted = await photos.accept([good]);
  assert.equal(accepted.length, 1);
  assert.equal(accepted[0].key, 'photos/good.jpg');
  assert.equal(accepted[0].mime, 'image/jpeg');
  assert.equal(accepted[0].url, 'http://portal.accofinder.test/media/photos/good.jpg');
  assert.deepEqual(await fsp.readFile(path.join(root, 'photos', 'good.jpg')), JPEG);
  assert.equal(fs.existsSync(good.path), false, 'the staged copy belongs to the pipeline, not to the caller');
});

test('bytes that are not an image are refused, and nothing reaches the store', async (t) => {
  const { root, config } = storeConfig();
  const photos = new Photos(config, buildMediaStore(config));
  const fake = await stagedFile(root, 'trojan.jpg', Buffer.from('MZ this is not a picture at all'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  await assert.rejects(photos.accept([fake]), (err) => err instanceof HttpError && err.status === 415);
  assert.equal(fs.existsSync(path.join(root, 'photos', 'trojan.jpg')), false);
  assert.equal(fs.existsSync(fake.path), false);
});

test('when the second file of an upload fails, the first is taken back out of the store', async (t) => {
  const { root, config } = storeConfig();
  const store = buildMediaStore(config);
  const photos = new Photos(config, store);
  const good = await stagedFile(root, 'first.jpg', JPEG);
  const bad = await stagedFile(root, 'second.jpg', Buffer.alloc(20, 0));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  await assert.rejects(photos.accept([good, bad]), HttpError);
  assert.equal(fs.existsSync(path.join(root, 'photos', 'first.jpg')), false, 'a half-accepted upload must not orphan a photo');
  assert.equal(await store.count(), 0);
});

test('a failed DB write rolls the accepted photos back out of the backend', async (t) => {
  const { root, config } = storeConfig();
  const store = buildMediaStore(config);
  const photos = new Photos(config, store);
  const file = await stagedFile(root, 'rolled.jpg', JPEG);
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  const accepted = await photos.accept([file]);
  assert.equal(await store.count(), 1);
  await photos.rollback(accepted);
  assert.equal(await store.count(), 0);
});

test('a photo URL is absolute for every consumer, and an absolute value passes through', async (t) => {
  const { root, config } = storeConfig();
  const photos = new Photos(config, buildMediaStore(config));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));

  assert.equal(photos.publicUrl('photos/eee.jpg'), 'http://portal.accofinder.test/media/photos/eee.jpg');
  assert.equal(photos.publicUrl('https://cdn.accofinder.com/photos/eee.jpg'), 'https://cdn.accofinder.com/photos/eee.jpg');
  assert.equal(photos.publicUrl(''), '');
  assert.equal(await photos.storedCount(), 0);
});
