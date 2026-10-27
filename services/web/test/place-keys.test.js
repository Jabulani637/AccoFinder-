'use strict';

/**
 * The place pins a seeker switches onto a map — the browser half of the feature.
 *
 * `map.js` and `places.js` have no DOM to be unit-tested against, and every failure inside them
 * has historically ended as a quiet panel rather than an error (the catch in `render` swallows
 * whatever the vendor or a typo did). So these checks run the two files the way a page does —
 * evaluate them, read what they export — and then check the three things a browser cannot
 * forgive: a class the script paints but the stylesheet never sizes, a bucket the page offers
 * but the proxy refuses, and a script tag that loads after the file that needs it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const MapsController = require('../src/controllers/MapsController');

const root = path.join(__dirname, '..');
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), 'utf8');

/** Evaluate a browser file with an empty `window`, and hand back what it defined. */
function loadBrowser(file) {
  const window = {};
  const document = { createElement: () => ({ classList: { add() {} }, setAttribute() {}, appendChild() {} }) };
  new Function('window', 'document', read('public', 'js', file))(window, document);
  return window;
}

const browser = loadBrowser('map.js');
const withPlaces = loadBrowser('places.js');

test('the place row and the map agree on the five kinds, in the order a seeker reads them', () => {
  const places = loadBrowser('places.js');
  const CFPlaces = places.CFPlaces;
  const CFMap = browser.CFMap;
  assert.ok(CFPlaces && CFPlaces.keys.length, 'places.js defines the row');
  assert.deepEqual(CFPlaces.keys.map((k) => k.bucket), ['transport', 'shops', 'school', 'health', 'university']);
  assert.deepEqual(CFPlaces.keys.map((k) => k.bucket).sort(), MapsController.KNOWN_BUCKETS.slice().sort(),
    'a kind the page offers has to be one the proxy will ask for');
  assert.deepEqual(CFPlaces.keys.map((k) => k.letter), ['T', 'M', 'S', 'H', 'U'],
    'the letter on a pin is what a seeker reads, so it is not left to chance');
  assert.equal(CFPlaces.keys.every((k) => k.label && k.label.length > 3), true);
  assert.equal(CFPlaces.labelOf('health'), 'Clinics and hospitals');
  assert.equal(CFPlaces.letterOf('university'), 'U');

  // The row cannot paint anything on a map that never loaded, so it has to be told about both.
  assert.equal(typeof CFMap.addPlaces, 'function');
  assert.equal(typeof CFMap.removePlaces, 'function');
  assert.equal(typeof CFMap.centre, 'function');
});

test('a page with no token is not offered switches that switch nothing', () => {
  const CFMap = browser.CFMap;
  assert.equal(CFMap.wants({ dataset: {} }), false);
  assert.equal(CFMap.wants({ dataset: { mapToken: 'pk.public' } }), true);
});

test('the map remembers the centre of both kinds of mount, and nothing at all of a third', () => {
  const CFMap = browser.CFMap;
  // The Find page carries "lat,lng" from the search it came out of…
  assert.deepEqual(CFMap.centre({ dataset: { mapCenter: '-33.9248,18.4241' } }), { lat: -33.9248, lng: 18.4241 });
  // …and a listing carries its own pin in two parts. Both keep the seeker's place on screen when
  // a category widens the view; a mount with neither must not invent one.
  assert.deepEqual(CFMap.centre({ dataset: { lat: '-33.9248', lng: '18.4241' } }), { lat: -33.9248, lng: 18.4241 });
  assert.equal(CFMap.centre({ dataset: {} }), null);
  assert.equal(CFMap.centre({ dataset: { mapCenter: '-33.9248,not-a-number' } }), null);
  assert.equal(CFMap.centre(null), null);
});

test('every class the place pins paint is a class the stylesheet sizes', () => {
  const css = read('public', 'web.css');
  const source = read('public', 'js', 'map.js') + read('public', 'js', 'places.js');
  const classes = [...new Set(source.match(/cf-poi-[a-z]+/g) || [])];
  assert.ok(classes.length >= 7, `the two files paint ${classes.join(', ')}`);
  const missing = classes.filter((c) => !css.includes(`.${c}`));
  assert.deepEqual(missing, [], 'an unstyled pin is an invisible pin');
});

test('the two map pages load the row after the map and before the file that builds on it', () => {
  // Both files are `defer`, so they run in the order the page lists them: places.js needs a
  // CFMap that exists, and listing-map.js / find.js need a CFPlaces to call.
  const pages = [
    ['src/controllers/ListingController.js', 'listing-map.js'],
    ['src/controllers/SearchController.js', 'find.js'],
  ];
  pages.forEach(([file, consumer]) => {
    const source = read(...file.split('/'));
    const list = (source.match(/scripts: \[[^\]]*'map\.js'[^\]]*\]/) || [''])[0];
    const order = [...list.matchAll(/'([^']+\.js)'/g)].map((m) => m[1]);
    assert.ok(order.length > 2, `${file} lists the scripts of its map page`);
    assert.ok(order.indexOf('map.js') < order.indexOf('places.js'), `${file}: places.js loads after the map`);
    assert.ok(order.indexOf('places.js') < order.indexOf(consumer), `${file}: ${consumer} loads after the row`);
  });
});

test('a live map keeps a seeker in the site; only a page with no map sends them somewhere else', () => {
  const listing = read('views', 'listing.ejs');
  const search = read('views', 'search.ejs');
  assert.equal((listing.match(/maps\.google\.com/g) || []).length, 1, 'one outward link, and no second one crept in');
  const outside = listing.indexOf('maps.google.com');
  const guard = listing.lastIndexOf('if (!map.enabled)', outside);
  assert.ok(guard > -1, 'and it is the branch with no in-site map that prints it');
  assert.ok(outside - guard < 200, 'immediately inside that branch');
  assert.ok(listing.includes('data-cf-poi-keys'), 'the listing has a chip row');
  assert.ok(search.includes('data-cf-poi-keys'), 'so has the Find map');
  assert.equal(withPlaces.CFPlaces.keys.length, 5);
});

test('the basemap is named once, and it is the flat one the pins are meant to sit on', () => {
  const map = read('public', 'js', 'map.js');
  const config = read('src', 'core', 'Config.js');
  const css = read('public', 'web.css');
  const named = map.match(/mapbox:\/\/styles\/[^']+/g) || [];
  assert.equal(named.length, 1, `map.js names one style, not two that can drift: ${named.join(' + ')}`);
  const shipped = (config.match(/CF_MAPBOX_STYLE: '([^']+)'/) || [])[1];
  assert.equal(named[0], shipped, 'a page handed no style opens on the same map the server would send');
  assert.match(shipped, /light-v11$/, 'the light basemap: land at the card colour, our pins the only colour left');
  assert.match(css, /\.cf-map-surface canvas \{ filter:/, 'and the flattening is applied to the canvas, not the markers');
});
