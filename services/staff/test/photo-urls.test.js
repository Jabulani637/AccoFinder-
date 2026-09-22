'use strict';

/**
 * CONTRACTS §8.1 hands staff an absolute photo `url` next to the stored `path`, and the review
 * page renders that url verbatim in an <img src>. Two rules follow, and these hold them:
 * MarketGateway keeps the url instead of collapsing the row to a path, and MediaUrl resolves a
 * path against CF_MEDIA_BASE (default: the portal public origin) while leaving an absolute URL
 * exactly as it arrived.
 *
 * The gateway is fed a portal-shaped reply rather than a socket because what can break here is
 * the mapping, not the transport.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { Config } = require('../src/core/Config');
const { MediaUrl } = require('../src/core/MediaUrl');
const { MarketGateway } = require('../src/gateways/MarketGateway');

const PORTAL = 'http://portal.accofinder.localhost';
const CDN_URL = 'https://cdn.accofinder.com/photos/6f1c.jpg';

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };

function gateway() {
  return new MarketGateway({
    config: { marketApi: 'http://127.0.0.1:3100', internalSecret: 't', marketSource: 'api' },
    logger: silentLogger,
    http: { snapshot: () => ({}) },
  });
}

/** A directory with no .env, so only these settings and the code's defaults are in play. */
function configWith(env) {
  const saved = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    return new Config({ rootDir: fs.mkdtempSync(path.join(os.tmpdir(), 'acco-staff-media-')) });
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

test('MediaUrl passes an absolute url through untouched', () => {
  const media = new MediaUrl(PORTAL);
  assert.equal(media.photo(CDN_URL), CDN_URL);
  assert.equal(media.photo('http://portal.accofinder.localhost/media/photos/6f1c.jpg'),
    'http://portal.accofinder.localhost/media/photos/6f1c.jpg');
});

test('MediaUrl resolves a stored path against the base it was given', () => {
  assert.equal(new MediaUrl('https://cdn.accofinder.com').photo('photos/6f1c.jpg'),
    'https://cdn.accofinder.com/media/photos/6f1c.jpg');
  assert.equal(new MediaUrl(PORTAL).photo('photos/6f1c.jpg'), `${PORTAL}/media/photos/6f1c.jpg`);
  assert.equal(new MediaUrl(`${PORTAL}/`).photo('6f1c.jpg'), `${PORTAL}/media/photos/6f1c.jpg`,
    'a bare filename still belongs in photos/');
});

test('MediaUrl renders no src for a row with nothing in it', () => {
  const media = new MediaUrl(PORTAL);
  assert.equal(media.photo(''), '');
  assert.equal(media.photo(undefined), '');
});

test('CF_MEDIA_BASE re-points every surface; without it the portal origin stands', () => {
  assert.equal(configWith({ CF_PORTAL: PORTAL }).mediaBaseUrl, PORTAL);
  assert.equal(configWith({ CF_PORTAL: PORTAL, CF_MEDIA_BASE: 'https://cdn.accofinder.com' }).mediaBaseUrl,
    'https://cdn.accofinder.com', 'an operator fronts the files with a CDN by env alone');
});

test('the gateway keeps the absolute url beside the stored path', () => {
  const detail = gateway().normaliseDetail({
    id: 12, title: 'Flat', status: 'submitted',
    photos: [{ id: '1', path: 'photos/6f1c.jpg', url: CDN_URL, position: 0 }],
  });
  assert.deepEqual(detail.photos, [{ id: '1', path: 'photos/6f1c.jpg', url: CDN_URL, position: 0 }]);
  assert.equal(detail.cover_url, CDN_URL, 'the cover is the url, not a path re-joined onto an origin');
});

test('a listing whose photo row has no url still reaches the review page as a loadable src', () => {
  const detail = gateway().normaliseDetail({
    id: 12, title: 'Flat', status: 'submitted',
    photos: [{ id: '1', path: 'photos/6f1c.jpg', position: 0 }],
  });
  const photo = detail.photos[0];
  assert.equal(photo.url, '', 'the transitional row carries only the stored path');
  assert.equal(new MediaUrl(PORTAL).photo(photo.url || photo.path), `${PORTAL}/media/photos/6f1c.jpg`);
});
