'use strict';

/**
 * CONTRACTS §8.1: portal serialises each listing photo as {id, path, url, position} and the
 * `url` is absolute. services/web renders an <img src> straight from it, so a value that is
 * already a URL must pass through untouched — joining it onto the media base would corrupt it.
 * The relative `path` stays the fallback for an older or cached payload, and it is resolved
 * against CF_MEDIA_BASE so an operator can front the files with a CDN without a code change.
 *
 * The last test renders the real card partial because the bug this guards against lives in the
 * template: a model that carries the url is no use to a view that asks for the path.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ejs = require('ejs');

const Config = require('../src/core/Config');
const UrlBuilder = require('../src/core/UrlBuilder');
const Template = require('../src/core/Template');
const Listing = require('../src/models/Listing');

const CARD = path.join(__dirname, '..', 'views', 'partials', 'listing-card.ejs');

/** A directory with no .env, so these read the passed values and the code's defaults only. */
const EMPTY_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'acco-web-media-'));

function urls(overrides = {}) {
  const config = new Config({ CF_PORTAL: 'http://portal.accofinder.localhost', ...overrides }, EMPTY_ROOT);
  return new UrlBuilder({ config });
}

const CDN_URL = 'https://cdn.accofinder.com/photos/6f1c.jpg';

/** Just the card: it is the one place the cover reaches an <img src>. */
function renderCard(listing, urlBuilder) {
  return ejs.render(fs.readFileSync(CARD, 'utf8'), { urls: urlBuilder, listing, h: Template.helpers }, { filename: CARD });
}

test('an absolute url from the API loads verbatim, whatever base is configured', () => {
  assert.equal(urls().photo(CDN_URL), CDN_URL);
  assert.equal(urls({ CF_MEDIA_BASE: 'http://media.internal' }).photo(CDN_URL), CDN_URL,
    'prepending a base to a URL is how a photo stops loading');
});

test('a stored relative path resolves against the media base', () => {
  assert.equal(urls({ CF_MEDIA_BASE: 'https://cdn.accofinder.com' }).photo('photos/6f1c.jpg'),
    'https://cdn.accofinder.com/media/photos/6f1c.jpg');
});

test('with no CF_MEDIA_BASE the relative path still falls back to the portal origin', () => {
  assert.equal(urls().photo('photos/6f1c.jpg'), 'http://portal.accofinder.localhost/media/photos/6f1c.jpg');
  assert.equal(urls({ CF_MEDIA_BASE: '' }).photo('photos/6f1c.jpg'),
    'http://portal.accofinder.localhost/media/photos/6f1c.jpg', 'an empty setting is not a base');
});

test('a path that leaves the media folder, and an absent one, render no src', () => {
  assert.equal(urls().photo('../storage/photos/x.jpg'), '');
  assert.equal(urls().photo('photos/../../etc/passwd'), '');
  assert.equal(urls().photo(''), '');
  assert.equal(urls().photo(undefined), '');
});

test('a photo row keeps its url and its path, ordered as portal sent them', () => {
  const listing = new Listing({
    id: 7, title: 'Flat',
    photos: [
      { id: '2', path: 'photos/b.jpg', url: 'https://cdn.accofinder.com/photos/b.jpg', position: 1 },
      { id: '1', path: 'photos/a.jpg', url: CDN_URL, position: 0 },
    ],
  });
  assert.deepEqual(listing.photos.map((p) => p.path), ['photos/a.jpg', 'photos/b.jpg']);
  assert.equal(listing.coverSrc, CDN_URL);
  assert.equal(listing.coverPath, 'photos/a.jpg', 'the stored value is still the DB path');
});

test('a listing whose photo row has no url still renders a src', () => {
  const listing = new Listing({ id: 7, title: 'Flat', photos: [{ path: 'photos/a.jpg', position: 0 }] });
  assert.equal(listing.coverSrc, 'photos/a.jpg');
  const html = renderCard(listing, urls());
  assert.match(html, /src="http:\/\/portal\.accofinder\.localhost\/media\/photos\/a\.jpg"/);
});

test('the public JSON srcs are what an <img> would get, per row or per bare path', () => {
  const withUrl = new Listing({
    id: 7, title: 'Flat',
    photos: [{ path: 'photos/a.jpg', url: CDN_URL, position: 0 }],
  });
  assert.deepEqual(withUrl.photoRefs, [CDN_URL]);
  assert.deepEqual(withUrl.toJSON().photos, [CDN_URL]);

  // A row read from the listings schema has no url at all — that is the case the API resolves.
  const bare = new Listing({ id: 8, title: 'Flat', photos: [{ path: 'photos/b.jpg', position: 0 }] });
  assert.deepEqual(bare.toJSON().photos, ['photos/b.jpg'], 'the model only reports what it was given');
  assert.deepEqual(bare.photoRefs.map((ref) => urls().photo(ref)),
    ['http://portal.accofinder.localhost/media/photos/b.jpg']);
});

test('the card partial renders the absolute url it was given, unmodified', () => {
  const listing = new Listing({ id: 7, title: 'Flat', photos: [{ path: 'photos/a.jpg', url: CDN_URL, position: 0 }] });
  const html = renderCard(listing, urls({ CF_MEDIA_BASE: 'https://cdn.accofinder.com' }));
  assert.match(html, new RegExp(`src="${CDN_URL.replace(/[./]/g, '\\$&')}"`),
    'the CDN URL must not come back prefixed with the media base');
});
