'use strict';
/**
 * The media adapter, end to end over HTTP (task #57).
 *
 * unit tests cover both backends against a fake peer; this proves the disk backend that
 * actually runs here, along the whole line a landlord's browser travels:
 *
 *   1 an upload answers with a storage key and an absolute URL
 *   2 the bytes land under storage/photos, and nowhere in the staging dir
 *   3 that URL is fetchable, byte-identical, and typed
 *   4 the landlord's photo list and portal's internal §8.1 payload both carry the absolute URL
 *   5 www renders the same URL, so a seeker's <img src> needs no knowledge of portal's disk
 *   6 a delete removes the row *and* the object, and the URL stops answering
 *   7 a non-image and an oversized body are refused without leaving an orphan behind
 *
 * Every row and every file it creates it removes again.
 */
const fs = require('fs');
const path = require('path');
const { request, sendFile, signIn, check, counts } = require('./http');
const { Pool } = require(path.join(__dirname, '..', '..', 'services', 'portal', 'node_modules', 'pg'));

const PORTAL_ROOT = path.join(__dirname, '..', '..', 'services', 'portal');
const HOSTS = {
  portal: 'portal.accofinder.localhost',
  web: 'www.accofinder.localhost',
};
const MARK = `media${Date.now()}`;
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000100000001008060000001ff3ff61'
  + '0000001d49444154789cedc1010d000000c2a0f74f6d0e3fa0f60000000000000000003e0001b8e5aea80000000049454e44ae426082', 'hex');

const pool = new Pool({
  host: '127.0.0.1', port: 5433, database: 'accofinder', user: 'acco_service', password: 'acco_service_dev', max: 2,
});

const jsonOf = (res) => { try { return JSON.parse(res.text); } catch { return null; } };
const post = (role, app, p, body) => request({ host: HOSTS[app], method: 'POST', path: p, body, cookie: role, csrf: true });
const get = (role, app, p) => request({ host: HOSTS[app], path: p, cookie: role });

/** Direct GET of a URL that may be absolute, through the port-80 gateway. */
function fetchUrl(url, { cookie } = {}) {
  return new Promise((resolve, reject) => {
    require('http').get(url, { headers: { cookie: cookie || '' } }, (res) => {
      const chunks = [];
      res.on('data', (d) => chunks.push(d));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        bytes: Buffer.concat(chunks),
      }));
    }).on('error', reject);
  });
}

const fields = (title, typeId) => ({
  title,
  description: 'Uploaded through the storage adapter rather than a folder on the app server.',
  address: '7 Adapter Way, Goodwood',
  city: 'Cape Town',
  type_id: String(typeId),
  rooms: 1, bathrooms: 1, capacity: 2, area_sqm: 41,
  rent_zar: 6100, deposit_zar: 6100, period: 'month', min_lease_months: 12,
  available_from: '2026-11-01', lat: -33.9248, lng: 18.4125,
  amenities: ['wifi'],
});

(async () => {
  const cookie = await signIn('landlord@accofinder.local', 'Landlord1234!');
  const staffCookie = await signIn('staff@accofinder.local', 'Staff1234!');
  const typeRow = (await pool.query('SELECT id FROM listings.taxonomy_type ORDER BY id LIMIT 1')).rows[0];
  const internalSecret = (/^CF_INTERNAL_SECRET=(.*)$/m.exec(fs.readFileSync(path.join(PORTAL_ROOT, '.env'), 'utf8')) || [])[1];
  const storageDir = path.join(PORTAL_ROOT, 'storage', 'photos');
  const stagingDir = path.join(PORTAL_ROOT, 'tmp', 'uploads');

  const created = jsonOf(await post(cookie, 'portal', '/api/listings', { ...fields(`Media probe flat ${MARK}`, typeRow.id), action: 'draft' }));
  const listingId = created && created.listing && created.listing.id;
  check('a draft exists to attach photos to', !!listingId, JSON.stringify(created || {}).slice(0, 120));

  // ---- 1 + 2 + 3. upload, land, publish --------------------------------------
  const before = fs.readdirSync(storageDir).length;
  const upload = jsonOf(await sendFile({
    host: HOSTS.portal, path: `/api/listings/${listingId}/photos`, cookie,
    filename: `${MARK}.png`, bytes: PNG,
  }));
  const photo = (upload && upload.created && upload.created[0]) || {};
  check('the upload is accepted', !!photo.id, `${JSON.stringify(upload || {}).slice(0, 160)}`);
  check('the answer carries a storage key, not a host or a directory',
    /^photos\/[0-9a-f-]+\.png$/.test(String(photo.path)), String(photo.path));
  const listed = (jsonOf(await get(cookie, 'portal', `/api/listings/${listingId}/photos`)) || {}).photos || [];
  const apiPhoto = listed.find((p) => String(p.id) === String(photo.id)) || {};
  check('the photo list carries an absolute URL for that key',
    /^http:\/\/portal\.accofinder\.localhost\/media\/photos\/[0-9a-f-]+\.png$/.test(String(apiPhoto.url)),
    String(apiPhoto.url));
  const onDisk = path.join(storageDir, path.basename(String(photo.path)));
  check('the bytes are on disk under storage/photos', fs.existsSync(onDisk)
    && fs.readFileSync(onDisk).equals(PNG), onDisk);
  check('and one file more than before, with nothing left in staging',
    fs.readdirSync(storageDir).length === before + 1
    && (!fs.existsSync(stagingDir) || fs.readdirSync(stagingDir).length === 0),
    `${fs.readdirSync(storageDir).length} stored, ${fs.existsSync(stagingDir) ? fs.readdirSync(stagingDir).length : 0} staged`);
  const served = await fetchUrl(apiPhoto.url);
  check('that URL answers 200 with the right type and the same bytes',
    served.status === 200 && served.headers['content-type'] === 'image/png' && served.bytes.equals(PNG),
    `${served.status} ${served.headers['content-type']}`);

  // ---- 4. the internal §8.1 payload ------------------------------------------
  const internal = jsonOf(await request({
    host: HOSTS.portal, path: `/internal/listings/${listingId}`,
    headers: { 'x-internal-token': internalSecret },
  }));
  const iphoto = (((internal || {}).listing || {}).photos || []).find((p) => String(p.id) === String(photo.id)) || {};
  check('a peer service reading through §8.1 gets the same absolute URL',
    String(iphoto.path) === String(apiPhoto.url), String(iphoto.path));

  // ---- 5. what a seeker's browser is pointed at ------------------------------
  const submit = await post(cookie, 'portal', `/api/listings/${listingId}/submit`, {});
  check('the listing can be posted with its photo',
    submit.status === 200 && (jsonOf(submit) || {}).to === 'live', `${submit.status} ${submit.text.slice(0, 120)}`);
  const www = await get(null, 'web', `/listing/${listingId}`);
  check('www renders the photo from the portal media origin',
    www.status === 200 && www.text.includes(apiPhoto.url),
    (/<img[^>]{0,160}photos\/[0-9a-f-]+\.png/.exec(www.text) || ['(no img tag)'])[0]);
  const staffPage = await request({
    host: 'staff.accofinder.localhost', path: `/accommodations/${listingId}/photos`, cookie: staffCookie,
  });
  check('and staff render the same working URL, not a bare key',
    staffPage.status === 200 && staffPage.text.includes(apiPhoto.url),
    `${staffPage.status} ${(/<img[^>]{0,140}src="[^"]{0,140}/.exec(staffPage.text) || ['(no img tag)'])[0]}`);

  const wwwJson = jsonOf(await get(null, 'web', `/api/listings/${listingId}`)) || {};
  check('and www’s own JSON API gives a consumer the same src',
    ((wwwJson.listing || {}).photos || []).includes(apiPhoto.url),
    JSON.stringify((wwwJson.listing || {}).photos || []));

  // ---- 7. refusals leave nothing behind -------------------------------------
  const notAnImage = await sendFile({
    host: HOSTS.portal, path: `/api/listings/${listingId}/photos`, cookie,
    filename: 'not-an-image.png', bytes: Buffer.from('<html><body>hello</body></html>', 'utf8'),
  });
  check('a file whose bytes are not an image is refused',
    notAnImage.status === 415 || notAnImage.status === 400, `${notAnImage.status} ${notAnImage.text.slice(0, 120)}`);
  const oversized = await sendFile({
    host: HOSTS.portal, path: `/api/listings/${listingId}/photos`, cookie,
    filename: 'too-big.png', bytes: Buffer.concat([PNG, Buffer.alloc(6 * 1024 * 1024, 7)]),
  });
  check('and one over the 5 MB cap is refused', oversized.status === 400 || oversized.status === 413,
    `${oversized.status} ${oversized.text.slice(0, 120)}`);
  check('with no orphan published and staging left empty',
    fs.readdirSync(storageDir).length === before + 1
    && (!fs.existsSync(stagingDir) || fs.readdirSync(stagingDir).length === 0),
    `${fs.readdirSync(storageDir).length} stored, ${fs.existsSync(stagingDir) ? fs.readdirSync(stagingDir).length : 0} staged`);

  // ---- 6. delete removes the row *and* the object ----------------------------
  const del = await request({
    host: HOSTS.portal, method: 'DELETE', path: `/api/photos/${photo.id}`, cookie, csrf: true,
  });
  check('the landlord deletes the photo', del.status === 200 && (jsonOf(del) || {}).deleted === true,
    `${del.status} ${del.text.slice(0, 120)}`);
  check('which takes the stored object with it', !fs.existsSync(onDisk));
  const afterDelete = await fetchUrl(apiPhoto.url);
  check('and the URL stops answering', afterDelete.status === 404, String(afterDelete.status));
})().catch((err) => {
  console.log(`\nERROR ${err.stack || err.message}`);
  process.exitCode = 1;
}).finally(async () => {
  const ids = (await pool.query('SELECT id FROM listings.listing WHERE title LIKE $1', [`Media probe flat ${MARK}%`])).rows;
  for (const { id } of ids) {
    await pool.query('DELETE FROM listings.listing_photo WHERE listing_id = $1', [id]).catch(() => {});
    await pool.query('DELETE FROM applications.application WHERE listing_id = $1', [id]).catch(() => {});
    await pool.query('DELETE FROM staff.review_log WHERE listing_id = $1', [id]).catch(() => {});
    await pool.query('DELETE FROM listings.status_history WHERE listing_id = $1', [id]).catch(() => {});
    await pool.query('DELETE FROM listings.listing_amenity WHERE listing_id = $1', [id]).catch(() => {});
    await pool.query('DELETE FROM listings.listing WHERE id = $1', [id]).catch(() => {});
  }
  await pool.end();
  const { pass, fail } = counts();
  console.log(`\nmedia adapter: ${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
});
