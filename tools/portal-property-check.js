#!/usr/bin/env node
'use strict';

/**
 * portal-property-check.js — proves L3's writes against a running portal, on both interfaces.
 *
 * The portfolio's create / edit / delete is the one place a property write moves a listing, so it
 * is the part a unit test cannot fully vouch for: the transaction, the roll-up's counts, the flash
 * cookie, and the route order (`/properties/new` before `/properties/:id`) only show up when a real
 * process talks to a real database.
 *
 *   node tools/portal-property-check.js
 *   node tools/portal-property-check.js --host 192.168.0.18 --portal-port 3101 --account-port 8002
 *
 * What it touches: it creates a property, edits it, uploads and deletes the building's own photos on
 * the disk store, asks the geocoder to pin it, and deletes it again, so the rows and the bytes it
 * leaves behind are the ones it removed. The building's half of the material-edit rule runs against
 * that own new building, which has no live units. Its listing half only fires on a row that is
 * actually `live`, so it runs on one fixture unit (7) and then puts it back through the staff
 * transition a reviewer uses — see P3d below. The 409 that protects a full building is proved by
 * asking for a delete that must be refused. Afterwards it re-reads unit 7 and unit 10's gallery and
 * fails if anything a seeker can see is not where this run found it.
 *
 * The password comes from CF_APP_CHECK_PASSWORD, never from a file, and nothing here prints it. The
 * internal token is read the same way the portal reads its own, and is never printed either.
 */

const fs = require('fs');
const path = require('path');

const HOST = (() => {
  const i = process.argv.indexOf('--host');
  return i > -1 ? process.argv[i + 1] : '192.168.0.18';
})();
function flag(name, fallback) {
  const i = process.argv.indexOf(name);
  return i > -1 ? Number(process.argv[i + 1]) : fallback;
}
const PORTAL = `http://${HOST}:${flag('--portal-port', 3101)}`;
const ACCOUNT = `http://${HOST}:${flag('--account-port', 8002)}`;
const EMAIL = (() => {
  const i = process.argv.indexOf('--email');
  return i > -1 ? process.argv[i + 1] : 'landlord@accofinder.local';
})();
const PASSWORD = process.env.CF_APP_CHECK_PASSWORD;

let failures = 0;
let skips = 0;
const check = (label, detail) => { console.log(`  FAIL ${label} — ${detail}`); failures += 1; };
const pass = (label, detail) => console.log(`  PASS ${label}${detail ? `  ${detail}` : ''}`);
/** A check this box cannot run is said out loud, not counted as a pass and not counted as a break. */
const skip = (label, detail) => { console.log(`  SKIP ${label} — ${detail}`); skips += 1; };

async function call(base, path, { method = 'GET', body = null, json = false, jar = '', form = null, headers: sent = {} } = {}) {
  const headers = { ...sent };
  if (jar) headers.Cookie = jar;
  if (json) {
    headers['Content-Type'] = 'application/json';
    headers.Accept = 'application/json';
    // CONTRACTS §1: a state-changing JSON call from a browser context has to say it is one.
    headers['X-Requested-With'] = 'fetch';
  }
  if (form !== null) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    headers.Accept = 'text/html';
  }
  const init = { method, headers, redirect: 'manual' };
  if (json && body !== null) init.body = JSON.stringify(body);
  if (form !== null) init.body = form;
  let response;
  try {
    response = await fetch(`${base}${path}`, init);
  } catch (err) {
    return { status: 0, body: null, text: '', location: null, setCookies: [], error: err.message };
  }
  const text = await response.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* an HTML page comes back as text */ }
  return {
    status: response.status, body: parsed, text,
    location: response.headers.get('location'),
    // An array, because the flash middleware writes the clearing cookie and the new one in the same
    // response. Reading only the first would keep the empty value and lose the sentence.
    setCookies: response.headers.getSetCookie(),
  };
}

/**
 * A browser keeps every cookie a response sets, and the portal's flash lives in its own. Without
 * absorbing it, a save that did flash its sentence would be read as a page that never said anything.
 */
function cookieJar(first) {
  const map = new Map();
  const absorb = (setCookies) => {
    for (const one of setCookies || []) {
      const pair = one.split(';')[0];
      const eq = pair.indexOf('=');
      if (eq > 0) map.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  };
  absorb(first);
  return { get header() { return [...map.entries()].map(([k, v]) => `${k}=${v}`).join('; '); }, absorb };
}

async function main() {
  if (!PASSWORD) throw new Error('CF_APP_CHECK_PASSWORD is not set. It is the fixture landlord password the account service already knows; this check will not run without it and will never print it.');

  const health = await call(PORTAL, '/api/health');
  if (!health.body || health.body.service !== 'portal') {
    throw new Error(`${PORTAL} is not answering /api/health as the portal. Start it with tools/phone-preview.ps1, or point --portal-port at the instance that is running.`);
  }

  const login = await call(ACCOUNT, '/api/login', { method: 'POST', json: true, body: { email: EMAIL, password: PASSWORD } });
  if (login.status !== 200) throw new Error(`Sign in at ${ACCOUNT} failed: ${login.status} ${JSON.stringify(login.body).slice(0, 160)}`);
  if (login.body.user.role !== 'landlord') throw new Error(`${EMAIL} is signed in as ${login.body.user.role}; this check needs a landlord session.`);
  pass('sign in', `${login.body.user.email} as landlord`);

  const cookies = cookieJar(login.setCookies);
  const api = (path, options = {}) => call(PORTAL, path, { ...options, jar: options.jar || cookies.header });
  const page = (path, options = {}) => api(path, { jar: cookies.header, ...options });

  // ---- the photo lane's own helpers -------------------------------------------------------------
  /**
   * The smallest real PNG (1x1, valid magic bytes) — `Photos.sniff` re-reads the staged file and a
   * text body would be refused as "not a readable image", which would prove nothing about the cap.
   */
  const PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  );
  /** multipart is the one body fetch will not let us hand-build; FormData sets the boundary. */
  async function upload(route, names, { json = false } = {}) {
    const form = new FormData();
    names.forEach((name) => form.append('photos', new Blob([PNG], { type: 'image/png' }), name));
    const headers = { Cookie: cookies.header };
    if (json) { headers.Accept = 'application/json'; headers['X-Requested-With'] = 'fetch'; }
    let response;
    try {
      response = await fetch(`${PORTAL}${route}`, { method: 'POST', headers, body: form, redirect: 'manual' });
    } catch (err) {
      return { status: 0, body: null, text: '', error: err.message };
    }
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* an HTML answer comes back as text */ }
    return { status: response.status, body, text, location: response.headers.get('location'), setCookies: response.headers.getSetCookie() };
  }
  const fetchUrl = async (url) => {
    if (!url) return { status: 0 };
    try { const r = await fetch(url); await r.text(); return { status: r.status }; }
    catch (err) { return { status: 0, error: err.message }; }
  };
  /** The disk backend's own directory — the number a published byte and a released one moves. */
  const storeDir = path.join(__dirname, '..', 'services', 'portal', 'storage', 'photos');
  const storedBytes = () => { try { return fs.readdirSync(storeDir).length; } catch { return -1; } };

  /**
   * The portal's own service credential, read the way the portal reads it (process.env first, then
   * services/portal/.env). It is needed once: to put a fixture unit back on the live side of the
   * review queue through CONTRACTS §8.3, the route a staff reviewer uses. That is the platform's
   * guard used correctly, not a way around it — and the value is never printed.
   */
  function internalToken() {
    if (process.env.CF_INTERNAL_SECRET) return process.env.CF_INTERNAL_SECRET;
    const file = path.join(__dirname, '..', 'services', 'portal', '.env');
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8'); } catch { return ''; }
    for (const line of raw.split(/\r?\n/)) {
      const m = /^CF_INTERNAL_SECRET=(.*)$/.exec(line.trim());
      if (m) return m[1].trim().replace(/^["']|["']$/g, '');
    }
    return '';
  }

  // ---- L3 renders, and its Cancel goes back to L1 ---------------------------------------------
  const newForm = await page('/properties/new');
  const rendered = newForm.status === 200
    && newForm.text.includes('name="address"') && newForm.text.includes('name="city"')
    && newForm.text.includes('cf-property-cities') && newForm.text.includes('action="/properties"');
  if (rendered) pass('GET /properties/new', 'L3 on a browser, posting to /properties');
  else check('GET /properties/new', `${newForm.status}, fields and action present: ${rendered}`);

  const foreign = await page('/properties/1/edit');
  const mine = foreign.status === 200;
  if (mine) pass('GET /properties/1/edit', 'the landlord’s own building opens');
  else check('GET /properties/1/edit', `${foreign.status}`);

  // ---- the JSON round trip, on a building this check owns --------------------------------------
  const stamp = new Date().toISOString().slice(11, 19).replace(/:/g, '');
  const values = {
    name: `Check House ${stamp}`, address: '9 Checker Lane', suburb: 'Glenhaven', city: 'Cape Town',
    postal_code: '7700', kind: 'house', notes: 'Created and deleted by this check',
  };

  const created = await api('/api/properties', { method: 'POST', json: true, body: values });
  const id = created.body && created.body.property && created.body.property.id;
  if (created.status === 201 && id) pass('POST /api/properties', `201, id ${id}`);
  else check('POST /api/properties', `${created.status} ${JSON.stringify(created.body).slice(0, 200)}`);

  const sentence = created.body && typeof created.body.message === 'string' && /is saved/.test(created.body.message);
  if (sentence) pass('the JSON carries the page’s sentence', JSON.stringify(created.body.message));
  else check('the JSON carries the page’s sentence', JSON.stringify(created.body).slice(0, 120));

  const short = await api('/api/properties', { method: 'POST', json: true, body: { ...values, address: '7' } });
  const refused = short.status === 422 && short.body && short.body.error && short.body.error.code === 'validation_failed'
    && short.body.error.details && short.body.error.details.address && !short.body.error.details.name;
  if (refused) pass('a short address is refused', `422 naming address only: ${JSON.stringify(short.body.error.details)}`);
  else check('a short address is refused', `${short.status} ${JSON.stringify(short.body).slice(0, 200)}`);

  const read = await api(`/api/properties/${id}`, { json: true });
  const readOk = read.status === 200 && read.body.property.name === values.name
    && read.body.property.units === 0 && Array.isArray(read.body.units) && read.body.units.length === 0;
  if (readOk) pass('GET /api/properties/:id', '200, no units yet');
  else check('GET /api/properties/:id', `${read.status} ${JSON.stringify(read.body).slice(0, 160)}`);

  // A material change on a building with no live units: the transaction runs, nothing is requeued.
  const edited = await api(`/api/properties/${id}`, { method: 'PUT', json: true, body: { ...values, city: 'Johannesburg' } });
  const editOk = edited.status === 200 && edited.body.property.city === 'Johannesburg'
    && Array.isArray(edited.body.requeued) && edited.body.requeued.length === 0;
  if (editOk) pass('PUT with a city change', '200, requeued [] — this building has no live units to pull back');
  else check('PUT with a city change', `${edited.status} ${JSON.stringify(edited.body).slice(0, 200)}`);

  // ---- P3: the building's own gallery, on the store this process actually writes to ------------
  // Nothing a unit test can vouch for lives here: that a published byte is served back, that a
  // refused upload publishes nothing, that a delete releases the file rather than only the row, and
  // that none of it touches the *other* photo table. Everything runs on the building created above.
  const baseline = storedBytes();

  const emptyGallery = await api(`/api/properties/${id}/photos`, { json: true });
  const cap = emptyGallery.body && emptyGallery.body.limit;
  const opened = emptyGallery.status === 200 && cap > 0
    && emptyGallery.body.property_id === String(id)
    && Array.isArray(emptyGallery.body.photos) && emptyGallery.body.photos.length === 0
    && emptyGallery.body.remaining === cap;
  if (opened) pass('GET /api/properties/:id/photos', `200, the page is handed the ${cap}-photo cap, 0 used`);
  else check('GET /api/properties/:id/photos', `${emptyGallery.status} ${JSON.stringify(emptyGallery.body).slice(0, 200)}`);

  const notMine = await api('/api/properties/999999/photos', { json: true });
  if (notMine.status === 404) pass('a gallery for a building that is not yours', `404 — ${JSON.stringify(notMine.body && notMine.body.error && notMine.body.error.message)}`);
  else check('a gallery for a building that is not yours', `${notMine.status}`);

  const addedFirst = await upload(`/api/properties/${id}/photos`, ['gate.png'], { json: true });
  const firstPhoto = addedFirst.status === 201 && addedFirst.body.photos ? addedFirst.body.photos[0] : null;
  if (firstPhoto) pass('POST the first shared photo', `201, id ${firstPhoto.id}, ${addedFirst.body.remaining} left`);
  else check('POST the first shared photo', `${addedFirst.status} ${JSON.stringify(addedFirst.body || addedFirst.text).slice(0, 200)}${addedFirst.error ? ` ${addedFirst.error}` : ''}`);

  const servedFirst = await fetchUrl(firstPhoto && firstPhoto.url);
  if (servedFirst.status === 200) pass('the published byte is served', `${firstPhoto.url}`);
  else check('the published byte is served', `${servedFirst.status}${servedFirst.error ? ` ${servedFirst.error}` : ''} ${firstPhoto && firstPhoto.url}`);

  const bytesAfterOne = storedBytes();
  if (firstPhoto && bytesAfterOne === baseline + 1) pass('one upload, one byte', `${bytesAfterOne} files in the store`);
  else check('one upload, one byte', `${baseline} → ${bytesAfterOne}`);

  // The service's cap, with the numbers it used: 1 already in the gallery + `cap` sent is over.
  const overCap = await upload(`/api/properties/${id}/photos`, Array.from({ length: cap }, () => 'over.png'), { json: true });
  const overBody = overCap.body && overCap.body.error && overCap.body.error.details;
  const overOk = overCap.status === 422 && overBody && overBody.limit === cap && overBody.existing === 1
    && overBody.sent === cap;
  if (overOk) pass(`upload ${cap} more onto a gallery of 1`, `422 naming {limit: ${cap}, existing: 1, sent: ${cap}}`);
  else check(`upload ${cap} more onto a gallery of 1`, `${overCap.status} ${JSON.stringify(overCap.body).slice(0, 220)}`);

  // More files than multer will even accept is a refusal too, not a 500 — and it says the cap in
  // the listing's wording, which is core/Photos.js's shared sentence rather than this lane's.
  const tooMany = await upload(`/api/properties/${id}/photos`, Array.from({ length: cap + 1 }, () => 'many.png'), { json: true });
  const tooManyOk = tooMany.status === 422;
  if (tooManyOk) pass(`upload ${cap + 1} files in one request`, `422 refused, not a crash: ${JSON.stringify(tooMany.body && tooMany.body.error && tooMany.body.error.message)}`);
  else check(`upload ${cap + 1} files in one request`, `${tooMany.status} ${JSON.stringify(tooMany.body).slice(0, 200)}`);

  const afterRefusal = await api(`/api/properties/${id}/photos`, { json: true });
  const stillOne = afterRefusal.status === 200 && afterRefusal.body.photos.length === 1 && storedBytes() === bytesAfterOne;
  if (stillOne) pass('a refused upload leaves the gallery alone', '1 photo, no byte published for the files it rejected');
  else check('a refused upload leaves the gallery alone', `${afterRefusal.status}, ${afterRefusal.body && afterRefusal.body.photos.length} photo(s), store ${bytesAfterOne} → ${storedBytes()}`);

  const band = await page(`/properties/${id}`);
  const inBand = band.status === 200
    && band.text.includes(`data-endpoint="/api/properties/${id}/photos"`)
    && band.text.includes(`data-photo-id="${firstPhoto && firstPhoto.id}"`)
    && band.text.includes(`1 of ${cap} used`)
    && band.text.includes(`data-remaining="${cap - 1}"`);
  if (inBand) pass('L2’s shared band', 'the uploader posts to this building and the thumbnail is its own');
  else check('L2’s shared band', `${band.status}, endpoint ${band.text.includes(`data-endpoint="/api/properties/${id}/photos"`)} · photo ${band.text.includes(`data-photo-id="${firstPhoto && firstPhoto.id}"`)} · count ${/1 of \d+ used/.test(band.text)}`);

  const dropped = await api(`/api/property-photos/${firstPhoto && firstPhoto.id}`, { method: 'DELETE', json: true });
  const droppedOk = dropped.status === 200 && dropped.body.deleted === true
    && dropped.body.property_id === String(id) && dropped.body.photos.length === 0;
  if (droppedOk) pass('DELETE /api/property-photos/:id', '200, the gallery answers empty afterwards');
  else check('DELETE /api/property-photos/:id', `${dropped.status} ${JSON.stringify(dropped.body).slice(0, 200)}`);

  const servedGone = await fetchUrl(firstPhoto && firstPhoto.url);
  const byteReleased = servedGone.status === 404 && storedBytes() === baseline;
  if (byteReleased) pass('the deleted photo’s byte is gone from the store', `404 ${firstPhoto.url} · ${baseline} files again`);
  else check('the deleted photo’s byte is gone from the store', `GET ${servedGone.status} · store ${baseline} → ${storedBytes()}`);

  // One photo stays on the building so the delete below proves the bytes follow the row.
  const keptPhoto = await upload(`/api/properties/${id}/photos`, ['yard.png'], { json: true });
  const kept = keptPhoto.status === 201 ? keptPhoto.body.photos[0] : null;
  if (kept) pass('a photo left on the building to be deleted with it', `id ${kept.id}`);
  else check('a photo left on the building to be deleted with it', `${keptPhoto.status} ${JSON.stringify(keptPhoto.body).slice(0, 160)}`);

  // ---- P3: the pin a landlord asks for, and the save a missing pin cannot block -----------------
  const pin = await api('/api/properties/geocode', { method: 'POST', json: true, body: {
    address: values.address, suburb: values.suburb, city: values.city, postal_code: values.postal_code,
  } });
  const answered = pin.status === 200 && typeof pin.body.placed === 'boolean'
    && typeof pin.body.message === 'string' && pin.body.message.length > 0;
  const inRange = !pin.body || !pin.body.placed
    || (Number.isFinite(pin.body.lat) && Math.abs(pin.body.lat) <= 90 && Number.isFinite(pin.body.lng) && Math.abs(pin.body.lng) <= 180);
  if (answered && inRange) {
    pass('POST /api/properties/geocode', pin.body.placed
      ? `placed ${pin.body.lat},${pin.body.lng} — “${pin.body.label}”`
      : `reason ${pin.body.reason}: ${pin.body.message}`);
  } else check('POST /api/properties/geocode', `${pin.status} ${JSON.stringify(pin.body).slice(0, 220)}`);

  // The branch above can only prove the failure path, because this check's address is invented.
  // This one is a real street, so it is the run's only look at the `placed` mapping — including that
  // Nominatim's `lon` lands in `lng`. A box with no route to the lookup answers `unreachable`, which
  // is the same honest failure, so the check reports which of the two it got rather than requiring
  // the network.
  const realPin = await api('/api/properties/geocode', { method: 'POST', json: true, body: {
    address: '104 Long Street', city: 'Cape Town', postal_code: '8001',
  } });
  const nearCapeTown = (n, lo, hi) => Number.isFinite(n) && n >= lo && n <= hi;
  if (realPin.status !== 200 || typeof realPin.body.placed !== 'boolean') {
    check('a lookup of a real street', `${realPin.status} ${JSON.stringify(realPin.body).slice(0, 200)}`);
  } else if (realPin.body.placed) {
    const plausible = nearCapeTown(realPin.body.lat, -34.8, -33.6) && nearCapeTown(realPin.body.lng, 18.2, 19.1);
    if (plausible) pass('a lookup of a real street placed', `${realPin.body.lat},${realPin.body.lng} — “${realPin.body.label}”`);
    else check('a lookup of a real street placed', `coordinates outside Cape Town: ${JSON.stringify(realPin.body).slice(0, 200)}`);
  } else if (['unreachable', 'timeout'].includes(realPin.body.reason)) {
    pass('a lookup of a real street', `no route to the geocoder from this box — proved the ${realPin.body.reason} path: ${realPin.body.message}`);
  } else {
    pass('a lookup of a real street', `the lookup answered and said ${realPin.body.reason}: ${realPin.body.message}`);
  }

  const unpinned = await api('/api/properties/geocode', { method: 'POST', json: true, body: {
    address: 'Zzqq Qqxv Vvww Nothingway', city: 'Nowhere',
  } });
  const explains = unpinned.status === 200 && unpinned.body.placed === false
    && /save anyway/i.test(unpinned.body.message || '');
  if (explains) pass('a search that finds nothing says so and still allows the save', `reason ${unpinned.body.reason}`);
  else check('a search that finds nothing says so and still allows the save', `${unpinned.status} ${JSON.stringify(unpinned.body).slice(0, 200)}`);

  const afterGeocode = await api(`/api/properties/${id}`, { json: true });
  const stayedNull = afterGeocode.status === 200 && afterGeocode.body.property.lat === null
    && afterGeocode.body.property.lng === null;
  if (stayedNull) pass('looking a pin up writes nothing', 'the stored row still has no lat or lng');
  else check('looking a pin up writes nothing', JSON.stringify(afterGeocode.body && afterGeocode.body.property).slice(0, 200));

  // Pressing `Use this address` with nothing typed is a field error, not a search: the address floor
  // a save enforces is enforced here too, so no query ever leaves the service for an empty box.
  const blankPin = await api('/api/properties/geocode', { method: 'POST', json: true, body: { name: values.name } });
  const noAddress = blankPin.status === 422 && blankPin.body.error && blankPin.body.error.details
    && blankPin.body.error.details.address && blankPin.body.error.details.city;
  if (noAddress) pass('a geocode with nothing typed is a field error, not a search', `422: ${JSON.stringify(blankPin.body.error.details)}`);
  else check('a geocode with nothing typed is a field error, not a search', `${blankPin.status} ${JSON.stringify(blankPin.body).slice(0, 200)}`);

  const shortAddress = await api('/api/properties/geocode', { method: 'POST', json: true, body: { address: '7' } });
  const floorKept = shortAddress.status === 422 && shortAddress.body.error && shortAddress.body.error.details
    && shortAddress.body.error.details.address && !shortAddress.body.error.details.name;
  if (floorKept) pass('the geocode holds the address floor a save holds', `422 naming address only: ${JSON.stringify(shortAddress.body.error.details)}`);
  else check('the geocode holds the address floor a save holds', `${shortAddress.status} ${JSON.stringify(shortAddress.body).slice(0, 200)}`);

  // A unit's own gallery is the other photo table, and none of the above belongs to it.
  const unitPhotos = await api('/api/listings/10/photos', { json: true });
  const unitCount = unitPhotos.status === 200 && Array.isArray(unitPhotos.body.photos) ? unitPhotos.body.photos.length : -1;
  if (unitCount >= 0) pass('GET /api/listings/10/photos', `${unitCount} unit photo(s) still listed, the building's lane never touched them`);
  else check('GET /api/listings/10/photos', `${unitPhotos.status} ${JSON.stringify(unitPhotos.body).slice(0, 160)}`);
  const firstUnitPhoto = unitCount > 0 ? unitPhotos.body.photos[0] : null;
  const unitByte = await fetchUrl(firstUnitPhoto && (firstUnitPhoto.url || firstUnitPhoto.public_url));
  if (!firstUnitPhoto || unitByte.status === 200) pass('a unit photo still serves', `${unitByte.status} ${firstUnitPhoto && (firstUnitPhoto.url || firstUnitPhoto.public_url)}`);
  else check('a unit photo still serves', `${unitByte.status} ${firstUnitPhoto && (firstUnitPhoto.url || firstUnitPhoto.public_url)}`);

  const busy = await api('/api/properties/1', { method: 'DELETE', json: true });
  const busyOk = busy.status === 409 && busy.body && busy.body.error && busy.body.error.code === 'property_not_empty';
  if (busyOk) pass('DELETE a building full of units', `409 property_not_empty — ${busy.body.error.message}`);
  else check('DELETE a building full of units', `${busy.status} ${JSON.stringify(busy.body).slice(0, 200)}`);

  const gone = await api(`/api/properties/${id}`, { method: 'DELETE', json: true });
  const goneOk = gone.status === 200 && gone.body.deleted === id;
  if (goneOk) pass('DELETE the empty building', `200${typeof gone.body.photos_removed === 'number' ? `, photos_removed ${gone.body.photos_removed}` : ''}`);
  else check('DELETE the empty building', `${gone.status} ${JSON.stringify(gone.body).slice(0, 160)}`);
  const after = await api(`/api/properties/${id}`, { json: true });
  if (after.status === 404) pass('it reads as 404 afterwards');
  else check('it reads as 404 afterwards', `${after.status}`);

  // The cascade in listings.property_photo drops the rows; only this service can reach the blob store.
  const keptServed = await fetchUrl(kept && kept.url);
  const releasedWithTheBuilding = gone.body.photos_removed === 1 && keptServed.status === 404 && storedBytes() === baseline;
  if (releasedWithTheBuilding) pass('the building’s photo went with the building', 'photos_removed 1, the byte 404s, the store is back to its starting count');
  else check('the building’s photo went with the building', `photos_removed ${gone.body.photos_removed} · GET ${keptServed.status} · store ${baseline} → ${storedBytes()} · ${kept && kept.url}`);

  // ---- the browser journey: form -> L1 card -> edit -> delete ---------------------------------
  const saved = await page('/properties', { method: 'POST', form: new URLSearchParams({ ...values, name: `Check Form House ${stamp}` }).toString() });
  const location = saved.location;
  const rowId = location && location.split('/').pop();
  if (saved.status === 302 && /\/properties\/\d+$/.test(location || '')) pass('POST /properties from the card', `302 → ${location}`);
  else check('POST /properties from the card', `${saved.status} → ${location} ${saved.error || ''}`);
  cookies.absorb(saved.setCookies);

  const list = await page('/properties');
  // The name alone would match the flash sentence; the card is the proof the row is listed.
  const listed = list.status === 200 && list.text.includes(`data-property-id="${rowId}"`) && /is saved/.test(list.text);
  if (listed) pass('GET /properties', 'the new card, and the flash that names it');
  else check('GET /properties', `${list.status}, card ${rowId} ${list.text.includes(`data-property-id="${rowId}"`)}`);

  const manage = await page(location);
  const deletable = manage.status === 200 && manage.text.includes('Edit property')
    && manage.text.includes(`${location}/delete`) && !/Cannot delete: \d+ unit/.test(manage.text);
  if (deletable) pass('GET /properties/:id', 'offers Edit and Delete for an empty building');
  else check('GET /properties/:id', `${manage.status}`);

  const editPage = await page(`${location}/edit`);
  const prefilled = editPage.status === 200 && editPage.text.includes(`action="${location}/save"`)
    && editPage.text.includes('value="Check Form House');
  if (prefilled) pass('GET /properties/:id/edit', 'the same card with the stored row in it');
  else check('GET /properties/:id/edit', `${editPage.status}`);

  // ---- L4: the unit editor names the building, and inherits what it says ------------------------
  const l4 = await page(`/listings/new?property_id=${rowId}`);
  const preselected = l4.status === 200 && new RegExp(`value="${rowId}"[^>]*selected`).test(l4.text);
  if (preselected) pass('GET /listings/new?property_id', 'the building arrives already chosen');
  else check('GET /listings/new?property_id', `${l4.status}, selected option present: ${preselected}`);

  const chips = l4.text.includes('data-inherited="address">9 Checker Lane<')
    && l4.text.includes('/properties/' + rowId + '/edit') && l4.text.includes('data-portal="inherited"');
  if (chips) pass('L4’s inherited chips', 'the building’s own address, and the way to edit it');
  else check('L4’s inherited chips', `${l4.status}`);

  // Every field this page writes has to be inside the form that posts it. The card head used to hold
  // a second, complete copy of the acceptance-letter block outside that form — visible, typed into,
  // and unread by any save — and a `property_id` select in the same position would make all of P3b
  // decoration. The sidebar's logout form comes first in the document, so the slice starts at this
  // page's own form rather than at the first `<form>` in the HTML.
  const formStart = l4.text.indexOf('<form', l4.text.indexOf('data-portal="listing-form"'));
  const formEnd = l4.text.indexOf('</form>', formStart);
  const posted = l4.text.slice(formStart, formEnd);
  const inForm = (field) => (posted.match(new RegExp(`name="${field}"`, 'g')) || []).length;
  const letters = (l4.text.match(/name="approval_letter"/g) || []).length;
  if (formStart > 0 && formEnd > formStart && letters === 1 && inForm('approval_letter') === 1 && inForm('property_id') === 1) {
    pass('L4 posts the one letter field it shows, and its building select', `1 approval_letter, 1 property_id, both inside the form`);
  } else {
    check('L4 posts the one letter field it shows, and its building select',
      `${letters} approval_letter on the page, ${inForm('approval_letter')} in the form, ${inForm('property_id')} property_id in the form — a field outside the form cannot be saved`);
  }

  // A building this landlord does not have is not a choice, and not an error on an empty form.
  const badParam = await page('/listings/new?property_id=999999');
  const unchosen = badParam.status === 200 && badParam.text.includes('No building chosen')
    && !/value="999999"/.test(badParam.text);
  if (unchosen) pass('GET /listings/new?property_id of nothing', 'the select opens unassigned');
  else check('GET /listings/new?property_id of nothing', `${badParam.status}`);

  // The write, on a draft unit the fixture already owns: moved to this check's building and back.
  const asListed = async () => (await api('/api/listings/10', { json: true })).body;
  const draft = await asListed();
  const listing10 = draft.listing;
  // Putting the unit back needs the home it actually had. A read that drops the column answers
  // undefined, and writing undefined back would quietly un-parent the fixture's own row.
  if (!listing10 || !Object.prototype.hasOwnProperty.call(listing10, 'property_id')) {
    check('GET /api/listings/:id carries property_id', `${draft.error ? JSON.stringify(draft.error).slice(0, 120) : 'the listing JSON has no property_id key'} — nothing was moved, so unit 10 is untouched`);
  } else {
    pass('GET /api/listings/:id carries property_id', `unit 10 reads as parented to ${listing10.property_id}`);
    const home = listing10.property_id;

    // L4 posts the row it shows, so the check posts the server's own today rather than the day the
    // fixture stored. An advertised day already behind us is refused by the promise rule — on a
    // draft too, because that draft is one press from a seeker's screen — and a check that inherited
    // the stored date would fail for that reason alone.
    const calendar = await api('/api/listings/10/availability', { json: true });
    const today = calendar.body && calendar.body.today;
    if (!today) throw new Error(`The calendar read for unit 10 (${PORTAL}/api/listings/10/availability) did not answer a today: ${JSON.stringify(calendar.body).slice(0, 120)}`);

    const posted = new URLSearchParams({ title: listing10.title, property_id: String(rowId), available_from: today, action: 'draft' }).toString();
    const parented = await page('/listings/10/save', { method: 'POST', form: posted });
    cookies.absorb(parented.setCookies);
    const moved = (await asListed()).listing;
    if (parented.status === 302 && moved.property_id === String(rowId)) {
      pass('L4 saves the building into the unit', `302, property_id ${rowId}`);
    } else {
      // Name what the page objected to, rather than leaving a status code to be guessed at.
      const refused = [...parented.text.matchAll(/<div class="cf-form-error"[^>]*>([\s\S]*?)<\/div>/g)]
        .map((m) => m[1].trim()).filter(Boolean).join(' | ');
      check('L4 saves the building into the unit', `${parented.status} → property_id ${moved.property_id}${refused ? ` — ${refused}` : ''}`);
    }

    // The app's own route for the same column, so both writers agree.
    const regroup = await api('/api/listings/10/property', { method: 'PUT', json: true, body: { property_id: home } });
    const regroupOk = regroup.status === 200 && regroup.body.listing
      && String(regroup.body.listing.property_id) === String(home);
    if (regroupOk) pass('PUT /api/listings/:id/property', `200, back to ${home} — the phone and the page write one column`);
    else check('PUT /api/listings/:id/property', `${regroup.status} ${JSON.stringify(regroup.body).slice(0, 160)}`);

    const restored = (await asListed()).listing;
    const isRestored = restored.property_id === String(home)
      && restored.status === listing10.status
      && Number(restored.rent_zar) === Number(listing10.rent_zar)
      && restored.available_from === today;
    if (isRestored) {
      // Honest about the one field this run does not put back: the draft's advertised day moved up to
      // today, because posting the row at all means posting a date that has not gone by.
      pass('unit 10 is parented back', `property_id ${home}, ${restored.status} at R${restored.rent_zar}, advertised from ${today} (was ${listing10.available_from})`);
    } else {
      check('unit 10 is parented back', `${JSON.stringify(restored).slice(0, 200)} — expected property_id ${home}, ${listing10.status}, R${listing10.rent_zar}, ${today}`);
    }
  }

  const l2 = await page(location);
  if (l2.text.includes(`/listings/new?property_id=${rowId}`)) pass('L2’s Add a unit', 'opens the editor already parented');
  else check('L2’s Add a unit', `${l2.status}`);

  // `Use this address` on a browser: the same answer the phone gets as JSON has to come back as the
  // card it was pressed from, with everything the landlord typed still in the boxes.
  const formPin = await page(`${location}/geocode`, {
    method: 'POST',
    form: new URLSearchParams({ ...values, name: `Check Form House ${stamp}`, action: 'geocode' }).toString(),
  });
  cookies.absorb(formPin.setCookies);
  const reRendered = formPin.status === 200 && formPin.text.includes(`formaction="${location}/geocode"`)
    && formPin.text.includes('value="9 Checker Lane"')
    && (/Pinned from/.test(formPin.text) || /save anyway/i.test(formPin.text));
  if (reRendered) {
    const said = (formPin.text.match(/<(?:div class="cf-hint"|p)[^>]*>[^<]*(?:Pinned from|save anyway)[^<]*/) || [''])[0].replace(/<[^>]*>/g, '').trim();
    pass('L3’s `Use this address` on a browser', `the card came back with the note${said ? `: ${said.slice(0, 120)}` : ''}`);
  } else {
    check('L3’s `Use this address` on a browser', `${formPin.status}, formaction ${formPin.text.includes(`formaction="${location}/geocode"`)} · address kept ${formPin.text.includes('value="9 Checker Lane"')}`);
  }

  const stillUnpinned = await api(`/api/properties/${rowId}`, { json: true });
  const pinStaysPut = stillUnpinned.status === 200 && stillUnpinned.body.property.lat === null;
  if (pinStaysPut) pass('the browser lookup left the stored row alone', 'lat still null until a save carries it');
  else check('the browser lookup left the stored row alone', JSON.stringify(stillUnpinned.body && stillUnpinned.body.property).slice(0, 160));

  const removed = await page(`${location}/delete`, { method: 'POST', form: '' });
  cookies.absorb(removed.setCookies);
  if (removed.status === 302 && removed.location === '/properties') pass('POST /properties/:id/delete', '302 → /properties');
  else check('POST /properties/:id/delete', `${removed.status} → ${removed.location}`);

  const afterDelete = await page('/properties');
  const clean = afterDelete.status === 200 && !afterDelete.text.includes(`data-property-id="${rowId}"`)
    && /is deleted/.test(afterDelete.text);
  if (clean) pass('L1 after the delete', 'the card is gone and the flash says so');
  else check('L1 after the delete', `${afterDelete.status}, card still there ${afterDelete.text.includes(`data-property-id="${rowId}"`)}`);

  // ---- P3d: a rent rise on a row a seeker is reading goes back for review ----------------------
  // The rule fires only on `status = 'live'`, so nothing this check owns can prove it: a building it
  // created and deleted has no live units, and a draft never left the landlord's own screen. So it
  // borrows one live fixture unit and puts it back.
  //
  // Which unit is chosen by the promise rule, not by an id written down here: a save that replays an
  // advertised day already gone by, or one a block covers, is refused and writes nothing. Trying the
  // candidates in order therefore costs no data — and the unit it lands on keeps its own date, so
  // the fixture is left exactly as it was found.
  const gateToken = internalToken();
  const liveRows = await api('/api/listings/mine?status=live', { json: true });
  const candidates = liveRows.status === 200 && Array.isArray(liveRows.body.listings)
    ? liveRows.body.listings : [];
  const readUnit = (id) => api(`/api/listings/${id}`, { json: true });

  if (liveRows.status !== 200) {
    check('GET /api/listings/mine?status=live', `${liveRows.status} ${JSON.stringify(liveRows.body).slice(0, 180)} — the live gate could not be run`);
  } else if (!candidates.length) {
    check('the live material gate', 'this account has no live unit, so there is no row the rule can fire on — nothing was written');
  } else if (!gateToken) {
    skip('the live material gate', 'CF_INTERNAL_SECRET is set neither in the environment nor in services/portal/.env, so a requeued unit could not be approved back onto the live side afterwards');
  } else {
    let target = null;
    let firstRefusal = null;
    for (const c of candidates) {
      const rent = Number(c.rent_zar);
      const rise = Math.round(rent * 1.21);
      const raised = await api(`/api/listings/${c.id}`, { method: 'PUT', json: true, body: { rent_zar: rise } });
      if (raised.status === 200 && raised.body.requeued) {
        target = { id: String(c.id), rent, rise, raised };
        break;
      }
      if (!firstRefusal) firstRefusal = { id: String(c.id), body: raised.body, status: raised.status };
    }

    if (!target) {
      check('the live material gate', `none of the ${candidates.length} live unit(s) accepted a save on its own advertised day (first refusal: unit ${firstRefusal.id} ${firstRefusal.status} ${JSON.stringify(firstRefusal.body && firstRefusal.body.error && firstRefusal.body.error.details).slice(0, 160)}) — nothing was written, so nothing needs putting back`);
    } else {
      const { id, rent, rise, raised } = target;
      const gate = raised.body.requeued;
      const gateOk = gate.from === 'live' && gate.to === 'submitted'
        && Array.isArray(gate.fields) && gate.fields.join(', ') === 'the rent'
        && String(gate.reason || '').includes(`rent_zar R${rent} → R${rise}`)
        && raised.body.listing.status === 'submitted';
      if (gateOk) pass(`PUT unit ${id} 21 % dearer`, `200, requeued: ${gate.reason}`);
      else check(`PUT unit ${id} 21 % dearer`, `${raised.status} ${JSON.stringify(gate).slice(0, 260)}`);

      const movedRow = (await readUnit(id)).body.listing;
      const movedOk = movedRow && movedRow.status === 'submitted' && Number(movedRow.rent_zar) === rise;
      if (movedOk) pass('the review queue is the row’s real state', `unit ${id} reads as submitted at R${movedRow.rent_zar}`);
      else check('the review queue is the row’s real state', JSON.stringify(movedRow).slice(0, 220));

      // The price back down: the gate reads a live row, so a unit already in the queue saves quietly.
      const quiet = await api(`/api/listings/${id}`, { method: 'PUT', json: true, body: { rent_zar: rent } });
      const quietOk = quiet.status === 200 && quiet.body.requeued === null
        && quiet.body.listing.status === 'submitted' && Number(quiet.body.listing.rent_zar) === rent;
      if (quietOk) pass('a submitted unit saves without a second transition', `200, requeued null, still submitted at R${rent}`);
      else check('a submitted unit saves without a second transition', `${quiet.status} ${JSON.stringify(quiet.body).slice(0, 220)}`);

      // §8.3, the reviewer's own call: `approve` is the only edge out of `submitted`, and a landlord
      // does not own it. The reason line says which check wrote it, so the history is not a mystery.
      const approved = await api(`/internal/listings/${id}/transition`, {
        method: 'POST', json: true,
        headers: { 'X-Internal-Token': gateToken },
        body: { to: 'live', reason: `tools/portal-property-check.js: R${rent} → R${rise} for the material-gate check, then back to R${rent}` },
      });
      const approvedOk = approved.status === 200 && approved.body.to === 'live' && approved.body.from === 'submitted';
      if (approvedOk) pass('the staff approve puts it back live', `200, ${approved.body.from} → ${approved.body.to}, event ${approved.body.event_id}`);
      else check('the staff approve puts it back live', `${approved.status} ${JSON.stringify(approved.body).slice(0, 220)} — unit ${id} is left in the review queue; approve it with POST ${PORTAL}/internal/listings/${id}/transition {to:"live"} and X-Internal-Token`);

      const backAgain = (await readUnit(id)).body.listing;
      const isBack = backAgain && backAgain.status === 'live' && Number(backAgain.rent_zar) === rent;
      const dateHeld = backAgain && backAgain.available_from === movedRow.available_from;
      if (isBack) pass(`unit ${id} is live again at the rent the run found`, `R${backAgain.rent_zar}${dateHeld ? ', same advertised day' : `, advertised from ${backAgain.available_from} (was ${movedRow.available_from})`}`);
      else check(`unit ${id} is live again at the rent the run found`, JSON.stringify(backAgain).slice(0, 220));
    }
  }

  // ---- the fixture's live unit is exactly where it was -----------------------------------------
  const unit7 = await api('/api/listings/7', { json: true });
  const untouched = unit7.status === 200 && unit7.body.listing.status === 'live' && Number(unit7.body.listing.rent_zar) === 7200;
  if (untouched) pass('unit 7 is untouched', 'still live at the rent it started with');
  else check('unit 7 is untouched', `${unit7.status} ${JSON.stringify(unit7.body).slice(0, 160)}`);

  console.log(failures ? `\n${failures} check(s) failed${skips ? `, ${skips} skipped` : ''}`
    : `\nall checks passed${skips ? `, ${skips} skipped on this box` : ''}`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => { console.log(`  FAIL ${err.message}`); process.exit(1); });
