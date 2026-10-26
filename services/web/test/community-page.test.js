'use strict';

/**
 * 16 · Community — the page is a frame around a feature that has not been built, so the whole
 * test file is about what it refuses to draw.
 *
 * `16-community.png` shows a working social network: a composer, two posts with 18 and 24 likes
 * and 3 and 2 comments, filter pills, "42 posts" beside a suburb name, and a "Browse services"
 * button. The repository has no `post`, `comment` or `like` table — `db/schema.sql` never
 * mentions one — and the provider directory that button would open answers
 * `requireProviderPage()`, so a seeker who clicked it would land on a role wall. Rendering any
 * of that would mean inventing the numbers, the names and the destination: a screenshot of a
 * feature, presented to a real member as if it were theirs.
 *
 * So the page keeps the mock's *frame* — `.cf-columns` at 288/1fr/336 inside
 * `--cf-container-wide`, the rails as `.cf-card`s, the centre as a `.cf-post` — and fills only
 * the panels a reader can answer for:
 *
 *   - "Your areas": the suburb and city off the signed-in member's own tenant profile, each
 *     linking to the search that actually runs (`?city=` is a filter Find has; a suburb is a
 *     keyword, because no column filters on one);
 *   - "Areas with places to find": live listings per city, the same read the home rails use, and
 *     the number means listings rather than the mock's posts.
 *
 * Both rails disappear when their reader answers nothing — a signed-out visitor, a member who
 * has not filled the address in, an identity service that is down, a platform with no live
 * stock — and the centre card then takes the narrow container instead of sitting between two
 * empty tracks.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const Config = require('../src/core/Config');
const Template = require('../src/core/Template');
const UrlBuilder = require('../src/core/UrlBuilder');
const FlashStore = require('../src/core/FlashStore');
const RequestLocals = require('../src/middleware/RequestLocals');
const TenantProfile = require('../src/models/TenantProfile');
const StaticPageController = require('../src/controllers/StaticPageController');

const template = new Template({ viewsDir: path.join(__dirname, '..', 'views') });
const SEEKER = { id: 7, role: 'seeker', isSeeker: true };

const tenant = (over = {}) => TenantProfile.fromBody({
  street: '12 Main Road', suburb: 'Woodstock', city: 'Cape Town',
  province: 'Western Cape', postal_code: '7925', country: 'South Africa',
  employment_status: 'student', ...over,
});

/**
 * The two readers the page asks, each replaceable. `cities` answers the repository's own row
 * shape; `tenant` answers ProfileService's `{ available, tenant }`.
 */
function stack(over = {}) {
  const config = new Config({ CF_ENV: 'development' }, __dirname);
  const urls = new UrlBuilder({ config });
  const locals = new RequestLocals({ config, urls, flashes: new FlashStore() });
  const listingService = { cities: async () => (over.cities === undefined ? [] : over.cities) };
  const profileService = over.identityDown
    ? { tenant: async () => ({ available: false, tenant: null }) }
    : (over.tenant === undefined ? null : { tenant: async () => ({ available: true, tenant: over.tenant }) });
  const controller = new StaticPageController({
    template, config, urls, listingService, profileService, db: { ping: async () => true },
  });

  const req = (opts = {}) => {
    const r = {
      params: {}, query: {}, body: {}, headers: {}, cookies: {},
      user: 'user' in opts ? opts.user : (over.user === undefined ? null : over.user),
      path: '/community', originalUrl: '/community', tokenHash: 'token-hash',
    };
    r.res = {
      locals: {}, statusCode: 200, sent: null,
      status(code) { r.res.statusCode = code; return r.res; },
      type() { return r.res; },
      send(html) { r.res.sent = html; return r.res; },
    };
    locals.middleware()(r, r.res, () => {});
    return r;
  };
  return { config, controller, req, urls };
}

const page = async (over = {}, opts = {}) => {
  const h = stack(over);
  const req = h.req(opts);
  const html = await h.controller.community(req, req.res);
  return { html, status: req.res.statusCode };
};

/** The hrefs a page offers, minus the layout's own navigation. */
const feedLinks = (html) => (html.match(/<a[^>]+href="[^"]*"/g) || [])
  .filter((a) => !/cf-nav|cf-tabbar/.test(a));

/**
 * What a member sees. The view carries its design notes as HTML comments — the house style, and
 * the right place for "we did not draw the composer, here is why" — so a check that the page
 * never prints the word "posts" has to read the page the way a browser does.
 */
const seen = (html) => html.replace(/<!--[\s\S]*?-->/g, '');

// ============================================================ what the mock draws that we cannot

test('the mock\'s feed is not copied: no composer, no post, no counts', async () => {
  const { html } = await page({
    user: SEEKER,
    tenant: tenant(),
    cities: [{ city: 'Cape Town', listings: 42 }],
  });
  const printed = seen(html);

  for (const invented of [
    'Ask the community', 'Looking for a place?', '>Post<', '>Like<', '>Comment<', '>Share<',
    'Naledi', 'Dlamini', 'Landlord ·', 'Browse services', 'Home services', 'Trending areas',
    'Verified landlord', 'per month', '3 comments', '2 comments',
  ]) {
    assert.ok(!printed.includes(invented), `the page must not print the mock's ${JSON.stringify(invented)}`);
  }
  // A "42 posts" figure would be the loudest lie on the page: nothing counts posts.
  assert.ok(!/\b\d[\d,.]*\s*posts\b/i.test(printed), 'no count may claim to be posts');
  // And no listing may be dressed as one: the home feed's post cards carry this attribute.
  assert.ok(!printed.includes('data-listing-id'), 'no listing is rendered as a community post');
});

test('the page says the feed is not open, and names the two doors that are', async () => {
  const { html, status } = await page({ user: SEEKER, tenant: tenant() });
  assert.equal(status, 200);
  assert.match(html, /not open yet/);
  assert.match(html, /nothing to read yet/);
  assert.ok(html.includes('Find a place'), 'the search door is the primary action');
  assert.ok(html.includes('href="/messages"'), 'a signed-in member is offered the inbox');
  assert.equal((html.match(/<h1[ >]/g) || []).length, 1, 'exactly one h1');
});

test('a visitor with no session is offered an account, not an inbox they cannot open', async () => {
  const signedOut = await page({ user: null });
  assert.ok(!signedOut.html.includes('href="/messages"'), 'no dead inbox link for a guest');
  assert.match(signedOut.html, /Create an account/);
  assert.ok(signedOut.html.includes('/register?'), 'and it points at the account service');
});

// ============================================================ the rails, and when they are absent

test('the member\'s own suburb searches as a keyword and their city as a filter', async () => {
  const { html } = await page({ user: SEEKER, tenant: tenant() });
  assert.match(html, /Your areas/);
  const rows = (html.match(/<a href="(\/search\?[^"]*)"[^>]*>\s*<span class="cf-type-icon"/g) || []);
  assert.equal(rows.length, 2, 'one row per area the profile holds');
  assert.ok(rows[0].includes('q=Woodstock'), `a suburb is a keyword search: ${rows[0]}`);
  assert.ok(rows[1].includes('city=Cape'), `a city is the filter Find has: ${rows[1]}`);
});

test('one name twice is one row: a profile whose suburb is its city prints once', async () => {
  const { html } = await page({ user: SEEKER, tenant: tenant({ suburb: 'Durban', city: 'durban' }) });
  const rows = (html.match(/<a href="\/search\?[^"]*"[^>]*>\s*<span class="cf-type-icon"/g) || []);
  assert.equal(rows.length, 1, rows.join(' | '));
});

test('no tenant profile, no "Your areas" card — and no empty frame either', async () => {
  const nothing = await page({ user: SEEKER });
  assert.ok(!nothing.html.includes('Your areas'), 'the card is not drawn around zero rows');
  assert.ok(!nothing.html.includes('cf-columns'), 'nor is a column that holds nothing');
  assert.ok(nothing.html.includes('cf-narrow'), 'the note takes the narrow measure instead');

  const blank = await page({ user: SEEKER, tenant: tenant({ suburb: '   ', city: '' }) });
  assert.ok(!blank.html.includes('Your areas'), 'whitespace is not an area');
});

test('an unreachable identity service costs the rail, not the page', async () => {
  const { html, status } = await page({ user: SEEKER, identityDown: true });
  assert.equal(status, 200);
  assert.ok(!html.includes('Your areas'));
  assert.match(html, /not open yet/);
});

test('the areas rail counts live listings, and hides when there are none', async () => {
  const empty = await page({ cities: [] });
  assert.ok(!empty.html.includes('Areas with places to find'), 'a rail of zeros is not navigation');

  const { html } = await page({
    cities: [{ city: 'Cape Town', listings: 42 }, { city: 'Durban', listings: 1 }],
  });
  assert.match(html, /Areas with places to find/);
  assert.match(html, /<span class="cf-type-count">42 /, 'the number is the count the query answered');
  assert.ok(html.includes('href="/search?city=Cape'), 'and the row opens that city');
  assert.ok(html.includes('>1 <span class="cf-type-unit">place</span>'), 'one listing is a place, not places');
});

test('a city or suburb carrying markup is escaped in both rails', async () => {
  const nasty = '"><script>alert(1)</script>';
  const { html } = await page({ user: SEEKER, tenant: tenant({ suburb: nasty }), cities: [{ city: nasty, listings: 3 }] });
  assert.ok(!html.includes('<script>alert(1)</script>'), 'the payload is not live');
  assert.ok(html.includes('&#34;&gt;&lt;script&gt;'), 'and it is still shown as the text it is');
});

// ============================================================ the frame the mock measures

test('with both rails the page is the mock\'s three columns, wide container', async () => {
  const { html } = await page({
    user: SEEKER,
    tenant: tenant(),
    cities: [{ city: 'Cape Town', listings: 8 }],
  });
  assert.match(html, /class="cf-container cf-container-wide cf-community"/);
  assert.match(html, /<div class="cf-columns">/);
  assert.match(html, /class="cf-side cf-side-left"/);
  assert.match(html, /class="cf-side cf-side-right"/);
  assert.match(html, /<section class="cf-feed"/);
  assert.ok(feedLinks(html).length >= 3, 'the rails and the doors all link somewhere real');
});
