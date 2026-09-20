'use strict';
/**
 * One letter, many landlords (task #37).
 *
 * The user's words were "by click of the apply button he can apply to multiple
 * accomodations listed", so this probe does exactly that over HTTP: it opens two
 * listings that exist only for this run, ticks both on /search, and sends one set
 * of answers to both — then checks the per-listing outcomes, the rows that landed,
 * the refusals, and the plain <form> path a browser without JavaScript takes.
 *
 * Everything it writes, it removes again. The frozen profile shares are left
 * behind on purpose: withdrawing an application does not revoke a share yet
 * (task #29), and the identity probes assert against their own rows anyway.
 */
const path = require('path');
const { request, signIn, check, counts } = require('./http');
const { Pool } = require(path.join(__dirname, '..', '..', 'services', 'portal', 'node_modules', 'pg'));

const WEB = 'www.accofinder.localhost';
const MARK = `bulk${Date.now()}`;
const LETTER = 'Applying through the bulk run on the search page — one letter, two landlords.';

const pool = new Pool({
  host: '127.0.0.1', port: 5433, database: 'accofinder', user: 'acco_service', password: 'acco_service_dev', max: 1,
});

const flatten = (s) => s.replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ');
let listings = [];
let seeker = '';

async function openListing(title) {
  const type = (await pool.query('SELECT id FROM listings.taxonomy_type ORDER BY id LIMIT 1')).rows[0];
  const row = (await pool.query(
    `INSERT INTO listings.listing
       (landlord_id, title, description, address, city, type_id, rooms, bathrooms, capacity,
        rent_zar, deposit_zar, min_lease_months, available_from, status)
     VALUES (6, $1, 'A flat opened for the bulk-apply probe.', '2 Probe Road', 'Cape Town', $2,
             1, 1, 2, 6200, 6200, 12, CURRENT_DATE + 30, 'live')
     RETURNING id`, [title, type.id],
  )).rows[0];
  listings.push(Number(row.id));
  return Number(row.id);
}

const bulk = (body, opts = {}) => request({
  host: WEB, path: '/api/listings/bulk-apply', method: 'POST', cookie: seeker, csrf: true, body, ...opts,
});
const json = (text) => { try { return JSON.parse(text); } catch { return {}; } };

(async () => {
  seeker = await signIn('seeker@accofinder.local', 'Seeker1234!');
  const a = await openListing(`Bulk probe A ${MARK}`);
  const b = await openListing(`Bulk probe B ${MARK}`);
  const c = await openListing(`Bulk probe C ${MARK}`);

  // ---- the results page offers the tick-boxes to a ready member -------------
  const page = flatten((await request({ host: WEB, path: '/search', cookie: seeker })).text);
  const ticks = (page.match(/name="listing_ids" value="(\d+)"/g) || [])
    .map((m) => Number(/value="(\d+)"/.exec(m)[1]));
  check('the results page is one form of tick-boxes', /data-cf-bulk/.test(page)
    && ticks.includes(a) && ticks.includes(b), `${ticks.length} ticks, ours at ${[a, b].join(',')}`);
  check('the panel carries one letter and a live count', /id="bk-message"/.test(page)
    && /Send <span data-cf-bulk-count>0<\/span> application<span data-cf-bulk-plural>s<\/span>/.test(page));
  check('the letter starts written from the profile', /I am Thabo/.test(page)
    && /Our household income is R/.test(page) && /name="occupants"[^>]*value="\d+"/.test(page));
  check('a tick-box replaces the single Apply link on those cards',
    !new RegExp(`data-endpoint="/api/listings/${a}/apply"`).test(page));

  // ---- ... and to nobody else -----------------------------------------------
  const anon = flatten((await request({ host: WEB, path: '/search' })).text);
  check('a visitor browsing gets the plain card, not a bulk form or an apply dialog',
    !/data-cf-bulk/.test(anon) && !/name="listing_ids"/.test(anon) && !/data-cf-quick-apply/.test(anon));

  // ---- the run itself --------------------------------------------------------
  const run = await bulk({ listing_ids: [String(a), String(b)], message: LETTER, occupants: '2', move_in_date: '2026-12-01' });
  const ran = json(run.text);
  check('two listings, one call, two applications', run.status === 201 && ran.applied === 2
    && ran.already_applied === 0 && (ran.results || []).length === 2,
    `${run.status} ${run.text.slice(0, 130).replace(/\s+/g, ' ')}`);
  check('every row reports its own outcome and status page', (ran.results || []).every((r) => r.outcome === 'applied'
    && r.status === 'pending' && /^\/applications\/\d+$/.test(r.status_url || '')), JSON.stringify(ran.results));

  const stored = (await pool.query(
    'SELECT listing_id, occupants, move_in_date, message, disclosure_token IS NOT NULL AS shared FROM applications.application WHERE listing_id = ANY($1::int[]) AND applicant_id = 7',
    [listings],
  )).rows;
  check('both landlords got the same letter, with their own share', stored.length === 2
    && stored.every((r) => r.message === LETTER && Number(r.occupants) === 2 && r.shared === true),
    JSON.stringify(stored.map((r) => [r.listing_id, r.occupants, r.shared])));

  // ---- per-listing outcomes, not an all-or-nothing run -----------------------
  const twice = await bulk({ listing_ids: [String(a), '999999'], message: LETTER, occupants: '2' });
  const again = json(twice.text);
  check('re-applying is that row’s news, a vanished listing is that row’s news',
    twice.status === 200 && again.applied === 0 && again.already_applied === 1
    && (again.results || []).some((r) => r.outcome === 'already_applied')
    && (again.results || []).some((r) => r.outcome === 'not_available'),
    `${twice.status} ${twice.text.slice(0, 150).replace(/\s+/g, ' ')}`);
  check('neither refusal wrote anything', (await pool.query(
    'SELECT count(*)::int AS n FROM applications.application WHERE listing_id = ANY($1::int[])', [listings],
  )).rows[0].n === 2, 'still two rows for three probe listings');

  // ---- refusals that stop the whole run --------------------------------------
  const thin = await bulk({ listing_ids: [String(c)], message: 'too short', occupants: '1' });
  check('a letter too thin to read is refused before anything is filed',
    thin.status === 400 && json(thin.text).error.code === 'validation_failed',
    `${thin.status} ${thin.text.slice(0, 120).replace(/\s+/g, ' ')}`);
  const none = await bulk({ listing_ids: [], message: LETTER, occupants: '1' });
  check('sending nothing but a button is refused', none.status === 400
    && /at least one/i.test(json(none.text).error.message), `${none.status} ${none.text.slice(0, 110)}`);
  const crowded = await bulk({ listing_ids: Array.from({ length: 21 }, (_, i) => String(i + 1)), message: LETTER, occupants: '1' });
  check('a run is capped, and the answer says the cap', crowded.status === 400
    && /20/.test(json(crowded.text).error?.message || ''), `${crowded.status} ${crowded.text.slice(0, 120)}`);
  const signedOut = await request({
    host: WEB, path: '/api/listings/bulk-apply', method: 'POST', csrf: true, body: { listing_ids: [String(c)], message: LETTER },
  });
  check('a signed-out browser cannot bulk-apply', signedOut.status === 401 || signedOut.status === 302, String(signedOut.status));

  // ---- the same page with JavaScript turned off ------------------------------
  const off = await request({
    host: WEB, path: '/bulk-apply', method: 'POST', cookie: seeker, allowRedirect: true,
    form: { listing_ids: String(c), message: LETTER, occupants: '1', next: '/applications' },
  });
  check('the plain form posts to the same answer and lands on the applications page',
    [302, 303].includes(off.status) && (off.headers.location || '') === '/applications',
    `${off.status} -> ${off.headers.location || ''}`);
  const flashed = flatten((await request({ host: WEB, path: '/applications', cookie: seeker })).text);
  check('and says what was sent on the way', /1 application sent/.test(flashed),
    (/cf-flash-success">([^<]{0,90})/.exec(flashed) || [])[1] || '');

  const cRow = (await pool.query('SELECT id FROM applications.application WHERE listing_id = $1', [c])).rows[0];
  check('the no-JavaScript run filed exactly one application', !!cRow
    && (await pool.query('SELECT count(*)::int AS n FROM applications.application WHERE listing_id = ANY($1::int[])', [listings])).rows[0].n === 3);
})().catch((err) => {
  console.log(`\nERROR ${err.message}`);
  process.exitCode = 1;
}).finally(async () => {
  for (const id of listings) {
    await pool.query('DELETE FROM applications.application WHERE listing_id = $1', [id]).catch(() => {});
    await pool.query('DELETE FROM listings.listing WHERE id = $1', [id]).catch(() => {});
  }
  await pool.end();
  const { pass, fail } = counts();
  console.log(`\nbulk apply: ${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
});
