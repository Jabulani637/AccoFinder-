'use strict';

/**
 * A deployed CSS or JS fix has to reach the browser that asked for it.
 *
 * `WebApp` serves `/assets` with `max-age=3600` in production (`services/web/src/WebApp.js:110`), and
 * until now the views asked for `/assets/web.css` — a URL that never changes. So the whole story the owner
 * reported on 2026-12-20 ("we push to GitHub and the live site does not change") could be true on both
 * sides at once: the deploy had landed (five sampled live asset digests matched `git show HEAD` byte for
 * byte, `Last-Modified` was the deploy minute) *and* the visitor kept rendering yesterday's stylesheet for
 * up to an hour. A redeploy cannot fix that; the URL has to move.
 *
 * `Template.asset()` answers a path with `?v=<sha256 prefix>`, so the URL is the bytes. A fix is a new URL
 * no cache has ever seen, and an unchanged file keeps a URL a cache may legitimately serve for its hour.
 *
 * Four things are pinned. The tag is derived from the file on disk right now, so a reviewer can reproduce
 * it from HEAD. A path outside `/assets` is left alone — `/static/*` is served with `max-age=0` and is the
 * shared design system, so fingerprinting it would be a claim about bytes this service does not own. An
 * unreadable path is returned unchanged instead of throwing, because a missing asset must still render a
 * page. And the layout a seeker actually receives emits the versioned URLs.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const Template = require('../src/core/Template');

const PUBLIC = path.join(__dirname, '..', 'public');

/** The tag a reviewer would compute from the repository: sha256 of the file, first 12 hex digits. */
const digestOf = (rel) => crypto.createHash('sha256')
  .update(fs.readFileSync(path.join(PUBLIC, rel.slice('/assets/'.length))))
  .digest('hex').slice(0, 12);

test('an /assets path is answered with a version that is the file\'s own bytes', () => {
  const url = Template.asset('/assets/web.css');
  assert.match(url, /^\/assets\/web\.css\?v=[0-9a-f]{12}$/);
  assert.equal(url, `/assets/web.css?v=${digestOf('/assets/web.css')}`);
});

test('the tag is stable for the same bytes, so the hour of caching is still spent', () => {
  const before = Template.asset('/assets/web.css');
  assert.equal(Template.asset('/assets/web.css'), before, 'a repeat read returns the cached string');
  Template.ASSET_URLS.delete('/assets/web.css');
  assert.equal(Template.asset('/assets/web.css'), before, 'and re-reading an unchanged file agrees');
});

test('anything outside /assets is handed back untouched', () => {
  const untouched = ['/static/accofinder.css', '/static/navbar.js', 'https://fonts.test/x.woff2', '/manifest.webmanifest'];
  for (const rel of untouched) assert.equal(Template.asset(rel), rel);
  for (const rel of [undefined, null, '']) {
    assert.equal(Template.asset(rel), '', 'no path is no URL, and it is never an error');
  }
});

test('an asset that is not on disk is not versioned, and does not throw', () => {
  const rel = '/assets/js/definitely-not-here.js';
  assert.equal(Template.asset(rel), rel, 'a missing file must still render the page that referenced it');
});

test('the layout a seeker receives asks for the versioned files, and leaves the design system alone', async () => {
  const template = new Template({ viewsDir: path.join(__dirname, '..', 'views') });
  const urls = {
    portalUrl: 'https://portal.test', providerUrl: 'https://provider.test',
    notifyUrl: 'https://notify.test', staffUrl: 'https://staff.test',
    opsUrl: 'https://ops.test', payUrl: 'https://pay.test',
  };
  const html = await template.renderView('layout', Template.locals({
    body: '<p>hi</p>', title: 'Assets', description: 'A page', canonical: null,
    urls, signinUrl: 'https://account.test/login', scripts: ['composer.js'],
  }));

  assert.ok(html.includes(`<link rel="stylesheet" href="/assets/web.css?v=${digestOf('/assets/web.css')}">`),
    'the stylesheet tag must carry the digest the file has now');
  assert.match(html, /<script src="\/assets\/js\/cf\.js\?v=[0-9a-f]{12}" defer>/);
  assert.match(html, /<script src="\/assets\/js\/composer\.js\?v=[0-9a-f]{12}" defer>/,
    'a page-level script is versioned too, not only the two shared ones');
  assert.ok(html.includes('<link rel="stylesheet" href="/static/accofinder.css">'),
    'the design system keeps its unversioned, un-cached URL');
});
