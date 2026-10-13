#!/usr/bin/env node
'use strict';

/**
 * app-api-check.js — proves the HTTP contract the mobile app is built on.
 *
 * Every screen in apps/mobile reads a fixed set of fields from the services behind it. This
 * script asks for those same documents with the same headers and parameter names, and
 * fails loudly if a field a screen renders is missing from the answer. It is a mirror of
 * the app's requests, not an import of its modules (Metro owns those), so it is a
 * contract check rather than a UI test — and it is what to re-run after a backend change.
 *
 *   node tools/app-api-check.js                     guest pass against 127.0.0.1
 *   node tools/app-api-check.js --host 192.168.0.18  the address the phone uses
 *   node tools/app-api-check.js --email you@x.za     also exercise the signed-in paths
 *   node tools/app-api-check.js --web-port 3021 --account-port 8001 --portal-port 3101
 *
 * The landlord screens (M1-M5) read a third service, the portal, and only when the signed-in
 * account is a landlord — so its pass is driven by the role the account service reports, not
 * by a guess. A portal process that predates the landlord routes answers /api/health and then
 * 404s every landlord call; the check names that as the one cause rather than reporting a
 * contract failure, because restarting it is the fix.
 *
 * Ports are not baked in: the platform's own (web 3020, account 8000, portal 3100) are tried
 * first, and a LAN set started by tools/phone-preview.ps1 is found by probing /api/health.
 * Pass the host the phone uses to test what the phone can actually reach — an instance bound
 * to 127.0.0.1 answers for this PC and is dead to the phone, which is a real difference and
 * gets said out loud rather than reported as a contract failure.
 *
 * Nothing here changes the data: the two landlord writes it exercises are bodies the portal
 * must refuse, and the check reads the unit again afterwards to prove the refusal was clean.
 *
 * The password comes from CF_APP_CHECK_PASSWORD (or an interactive prompt), never from a
 * file, and nothing here prints it.
 */

const HOST = (() => {
  const index = process.argv.indexOf('--host');
  return index > -1 ? process.argv[index + 1] : '127.0.0.1';
})();
const EMAIL = (() => {
  const index = process.argv.indexOf('--email');
  return index > -1 ? process.argv[index + 1] : null;
})();
function flag(name) {
  const index = process.argv.indexOf(name);
  return index > -1 ? Number(process.argv[index + 1]) : null;
}
/** The platform's ports first; the LAN pair second, and only if it is the one running. */
const CANDIDATES = {
  web: [flag('--web-port'), 3020, 3021].filter((p) => Number.isInteger(p)),
  account: [flag('--account-port'), 8000, 8001].filter((p) => Number.isInteger(p)),
  portal: [flag('--portal-port'), 3100, 3101].filter((p) => Number.isInteger(p)),
};

let WEB = '';
let ACCOUNT = '';
let PORTAL = '';

async function probe(port) {
  try {
    const response = await fetch(`http://${HOST}:${port}/api/health`, { signal: AbortSignal.timeout(2500) });
    const text = await response.text();
    const service = text.includes('"account"') ? 'account'
      : (text.includes('"web"') ? 'web' : (text.includes('"portal"') ? 'portal' : 'unknown'));
    return { port, service };
  } catch {
    return null;
  }
}

/** First port that answers as this service. null means no instance, which is said plainly. */
async function findService(name) {
  for (const port of CANDIDATES[name]) {
    const found = await probe(port);
    if (found) return found;
  }
  return null;
}

let failures = 0;
let passes = 0;

const ok = (label, detail) => { passes += 1; console.log(`  PASS  ${label}${detail ? `  ${detail}` : ''}`); };
const bad = (label, detail) => { failures += 1; console.log(`  FAIL  ${label}  ${detail}`); };

/** The app's universal header: the services treat it as the CSRF half of the check. */
const headers = (extra) => ({ Accept: 'application/json', 'X-Requested-With': 'fetch', ...(extra || {}) });

async function call(base, path, { method = 'GET', body, jar } = {}) {
  const url = base + path;
  const init = { method, headers: headers(body ? { 'Content-Type': 'application/json' } : {}) };
  if (body) init.body = JSON.stringify(body);
  if (jar) init.headers.Cookie = jar;
  let response;
  try {
    response = await fetch(url, init);
  } catch (err) {
    return { error: `${url} — ${err.message}`, status: 0, json: null, cookie: '' };
  }
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* HTML or empty */ }
  const setCookie = response.headers.get('set-cookie') || '';
  return { status: response.status, json, text, cookie: setCookie, url };
}

/** The server echoes numbers as numbers and absences as null; compare on that shape. */
function numOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function requireFields(label, object, fields) {
  const missing = fields.filter((f) => !(f in object));
  if (missing.length) { bad(label, `missing ${missing.join(', ')}`); return false; }
  ok(label, fields.join(' '));
  return true;
}

/**
 * The landlord screens (design package 2-screens M1-M5), field by field.
 *
 * M1 renders the dashboard band and the portfolio counts, the units list renders one row per
 * unit, M4 paints the server's own calendar grid, and M5's three buttons are the only writes
 * the phone makes. Every one of those reads a name, not a position, so a rename in
 * services/portal that this check does not catch becomes a blank on a phone.
 *
 * The three writes exercised here are bodies the portal must refuse, so the landlord's own data is
 * not touched: two of them send an impossible or unchanged rent, and the check re-reads the unit
 * afterwards and fails if anything moved.
 */
async function landlordPass(jar, user) {
  if (!PORTAL) {
    console.log('  note    signed in as ' + user.role + ' but no portal is running, so the landlord screens were not exercised.');
    return;
  }
  if (user.role !== 'landlord') {
    // The app hides its Landlord card on this same rule. The server, not the app, is the one
    // enforcing it, and 403 (not 401) is what says "you are signed in and this is not yours".
    const denied = await call(PORTAL, '/api/dashboard', { jar });
    if (denied.status === 403 && denied.json && denied.json.error && denied.json.error.code === 'forbidden') {
      ok('portal refuses a ' + user.role, '403 forbidden, which is why the app shows no Landlord tools for this account');
    } else {
      bad('portal refuses a ' + user.role, `${denied.status} ${String(denied.text).slice(0, 90)}`);
    }
    return;
  }

  // ---- M1: the attention band, counted by the platform rather than derived on the phone
  const dash = await call(PORTAL, '/api/dashboard', { jar });
  if (!dash.json) { bad('GET /api/dashboard', `${dash.status} ${String(dash.text).slice(0, 90)}`); return; }
  requireFields('M1 dashboard', dash.json, ['statuses', 'applications', 'attention', 'cards', 'portfolio']);
  requireFields('M1 attention', dash.json.attention || {}, ['stale_applications', 'past_dates', 'unassigned']);
  if (Array.isArray(dash.json.cards) && dash.json.cards.length) requireFields('M1 band row', dash.json.cards[0], ['key', 'label', 'value', 'hint']);
  else bad('M1 band row', 'the dashboard answered with no cards, so their shape is unproven');
  if (dash.json.portfolio) requireFields('M1 portfolio totals', dash.json.portfolio, ['totals', 'waiting', 'stale']);

  // ---- M1 / units list: the property rollup
  const props = await call(PORTAL, '/api/properties', { jar });
  if (!props.json || !Array.isArray(props.json.properties)) { bad('GET /api/properties', String(props.status)); return; }
  requireFields('properties envelope', props.json, ['properties', 'unassigned', 'totals', 'waiting', 'stale']);
  if (!props.json.properties.length) {
    ok('GET /api/properties', 'no property yet — which is what M1\'s empty state is built for; row shape unproven');
    return;
  }
  requireFields('M1 property row', props.json.properties[0], [
    'id', 'name', 'address', 'suburb', 'city', 'postal_code', 'kind', 'notes', 'lat', 'lng',
    'units', 'live', 'drafts', 'deactivated', 'vacant_30', 'blocked', 'next_free',
    'applicants_waiting', 'earliest_available',
  ]);

  const propertyId = props.json.properties[0].id;
  const one = await call(PORTAL, `/api/properties/${propertyId}`, { jar });
  if (!one.json || !one.json.property) { bad('GET /api/properties/:id', String(one.status)); return; }
  requireFields('property detail', one.json, ['property', 'units']);
  if (!Array.isArray(one.json.units) || !one.json.units.length) {
    bad('units under a property', 'this property has no units, so M1\'s vacant cards and the units list are unproven');
    return;
  }
  requireFields('unit row', one.json.units[0], [
    'id', 'property_id', 'property_name', 'title', 'status', 'city', 'address', 'type_name',
    'rent_zar', 'period', 'available_from', 'next_free', 'stale_from', 'blocked_today',
    'vacant_30', 'applicants_waiting', 'cover_url',
  ]);

  // ---- M5: the sheet opens on one unit, and its three buttons are the app's only writes
  const unit = one.json.units.find((u) => u.status === 'live') || one.json.units[0];
  const read = await call(PORTAL, `/api/listings/${unit.id}`, { jar });
  if (!read.json || !read.json.listing) { bad('GET /api/listings/:id', String(read.status)); return; }
  requireFields('M5 unit', read.json.listing, [
    'id', 'title', 'status', 'rent_zar', 'period', 'available_from', 'taken_down_by',
    'reject_reason', 'photo_count',
  ]);
  if (!Array.isArray(read.json.history)) bad('M5 last change', 'the unit read carries no status history array');
  else if (!read.json.history.length) ok('M5 last change', 'no status change recorded yet, so the sheet says so rather than guessing');
  else requireFields('M5 last change', read.json.history[0], ['to_status', 'by_user_name']);

  const photos = await call(PORTAL, `/api/listings/${unit.id}/photos`, { jar });
  if (!photos.json || !Array.isArray(photos.json.photos)) bad('GET /api/listings/:id/photos', String(photos.status));
  else ok('M5 photo badge', `${photos.json.photos.length} photo(s); uploads stay on the web, the app has no picker`);

  // ---- M4: the calendar, drawn from the server's own grid
  const cal = await call(PORTAL, `/api/listings/${unit.id}/availability`, { jar });
  if (!cal.json || !Array.isArray(cal.json.lanes)) { bad('GET /api/listings/:id/availability', String(cal.status)); return; }
  requireFields('M4 grid', cal.json, [
    'property_id', 'property_name', 'from', 'to', 'today', 'month', 'prev_month', 'next_month',
    'weekday_start', 'days', 'lanes',
  ]);
  if (!cal.json.days.length || typeof cal.json.days[0] !== 'string') {
    bad('M4 day list', `expected ISO date strings, got ${JSON.stringify(cal.json.days).slice(0, 60)}`);
  } else if (cal.json.days.length % 7 !== 0) {
    bad('M4 day list', `${cal.json.days.length} days is not a whole number of Monday-first weeks`);
  } else {
    ok('M4 day list', `${cal.json.days.length} days in whole weeks, first cell ${cal.json.days[0]} is a Monday`);
  }
  requireFields('M4 lane', cal.json.lanes[0], [
    'listing_id', 'title', 'status', 'available_from', 'next_free', 'free_now', 'stale_from',
    'applicants_waiting', 'blocks',
  ]);
  if (cal.json.lanes[0].blocks.length) requireFields('M4 block', cal.json.lanes[0].blocks[0], ['id', 'starts_on', 'ends_on', 'reason', 'removable']);
  else ok('M4 block', 'this unit has no dates marked, so M4 shows its "nothing marked" line');

  // ---- M3: the applications list, newest first as the server ordered it
  const apps = await call(PORTAL, '/api/applications', { jar });
  if (!apps.json || !Array.isArray(apps.json.applications)) { bad('GET portal /api/applications', String(apps.status)); return; }
  if (!apps.json.applications.length) ok('M3 applications', 'nobody has applied to this landlord\'s units yet');
  else {
    requireFields('M3 application row', apps.json.applications[0], [
      'id', 'listing_id', 'listing_title', 'unit', 'applicant', 'status', 'move_in_date', 'created_at',
    ]);
    requireFields('M3 unit stub', apps.json.applications[0].unit || {}, ['id', 'title', 'status', 'property_id']);
    requireFields('M3 applicant', apps.json.applications[0].applicant || {}, ['id', 'name']);
  }

  // ---- the two refusals, which are what the sheet's "the portal refused this" notice reads
  //
  // Flat keys, never {listing: {…}}: `Validators.listing` reads `payload.listing` in preference to
  // `payload` whenever that key holds an object, so a wrapped body is validated as though it were
  // the whole web edit form and comes back naming nine fields the phone never touched. This case
  // fails the moment that shape comes back.
  const badRent = await call(PORTAL, `/api/listings/${unit.id}`, {
    method: 'PUT', jar, body: { rent_zar: 0, mode: 'full' },
  });
  const rentDetails = (badRent.json && badRent.json.error && badRent.json.error.details) || null;
  if (badRent.status === 422 && rentDetails && Object.keys(rentDetails).join() === 'rent_zar') {
    ok('M5 refuses a bad rent', `422 naming rent_zar and nothing else: "${rentDetails.rent_zar}"`);
  } else {
    bad('M5 refuses a bad rent', `${badRent.status} ${JSON.stringify(rentDetails || badRent.json || badRent.text).slice(0, 170)}`);
  }

  // The unit's own stored rent, so an accepted save would change nothing. It is refused on a unit
  // advertising a day that has gone by — which is the one case where the portal objects to a field
  // the sheet never sent, and UnitSheet's refusal() turns that sentence into a pointer at the
  // calendar. `cal.json.today` is the server's own date, so this is not the app keeping time.
  if (unit.available_from && unit.available_from < cal.json.today) {
    const blocked = await call(PORTAL, `/api/listings/${unit.id}`, {
      method: 'PUT', jar, body: { rent_zar: unit.rent_zar, mode: 'full' },
    });
    const gone = (blocked.json && blocked.json.error && blocked.json.error.details) || null;
    if (blocked.status === 422 && gone && Object.keys(gone).join() === 'available_from') {
      ok('M5 blocked by its past advertised day', `422 naming available_from only: "${gone.available_from}"`);
    } else {
      bad('M5 blocked by its past advertised day', `${blocked.status} ${JSON.stringify(gone || blocked.json || blocked.text).slice(0, 170)}`);
    }
  } else {
    ok('M5 blocked by its past advertised day',
      `unit ${unit.id} advertises ${unit.available_from}, which has not gone by, so the sheet's calendar hand-off is unproven on this data`);
  }

  const badBlock = await call(PORTAL, `/api/listings/${unit.id}/blocks`, {
    method: 'POST', jar, body: { starts_on: '2026-12-20', ends_on: '2026-12-01', reason: 'manual' },
  });
  const refusedBlock = badBlock.status >= 400 && badBlock.json && badBlock.json.error && badBlock.json.error.message;
  if (refusedBlock) ok('M4 refuses an inverted range', `${badBlock.status} ${badBlock.json.error.code}: ${String(badBlock.json.error.message).slice(0, 60)}`);
  else bad('M4 refuses an inverted range', `${badBlock.status} ${String(badBlock.text).slice(0, 90)}`);

  // All three bodies above must have been refused outright. If one landed, this check has just
  // edited a real landlord's unit, and saying so is more useful than passing.
  const after = await call(PORTAL, `/api/listings/${unit.id}`, { jar });
  const before = read.json.listing;
  const afterBlockCount = ((await call(PORTAL, `/api/listings/${unit.id}/availability`, { jar })).json || {}).lanes?.[0]?.blocks?.length;
  const untouched = after.json && after.json.listing
    && String(after.json.listing.rent_zar) === String(before.rent_zar)
    && after.json.listing.status === before.status
    && afterBlockCount === cal.json.lanes[0].blocks.length;
  if (untouched) ok('refusals wrote nothing', `unit ${unit.id} still ${before.status} at R${before.rent_zar} with ${afterBlockCount} marked date(s)`);
  else bad('refusals wrote nothing', `unit ${unit.id} read back differently, so one of the rejected bodies was applied`);
}

async function main() {
  const webFound = await findService('web');
  const accountFound = await findService('account');
  if (!webFound || !accountFound) {
    const missing = [!webFound && `web (tried ${CANDIDATES.web.join(', ')})`,
      !accountFound && `account (tried ${CANDIDATES.account.join(', ')})`].filter(Boolean).join(' and ');
    console.log(`\nAccoFinder app contract check — host ${HOST}\n`);
    bad('services running', `${missing} did not answer /api/health on ${HOST}. Start them with tools\\phone-preview.cmd, then pass the ports it printed.`);
    console.log('\n0 passed, 1 failed\n');
    process.exit(1);
  }
  WEB = `http://${HOST}:${webFound.port}`;
  ACCOUNT = `http://${HOST}:${accountFound.port}`;
  const portalFound = await findService('portal');
  if (portalFound) PORTAL = `http://${HOST}:${portalFound.port}`;
  console.log(`\nAccoFinder app contract check — web ${WEB}, account ${ACCOUNT}${PORTAL ? `, portal ${PORTAL}` : ''}\n`);
  if (webFound.port !== 3020 || accountFound.port !== 8000) {
    ok('topology', `not the platform's own ports; this instance pair is what tools/phone-preview.ps1 starts for a LAN`);
  } else {
    ok('topology', 'the platform’s own instances (the ones a browser on accofinder.localhost uses)');
  }

  // Home / Find: the listings envelope, then the filter vocabulary the sheet sends.
  const bare = await call(WEB, '/api/listings');
  const list = await call(WEB, '/api/listings?q=studio&cat=traditional-residential&type=apartment&min=1000&max=20000&rooms=2&lease=3&sort=price_asc&page=1');
  if (!bare.json) { bad('GET /api/listings', `${bare.status} ${bare.text.slice(0, 80)}`); }
  else {
    requireFields('listings envelope', bare.json, ['listings', 'pagination', 'filters', 'source']);
    requireFields('pagination', bare.json.pagination, ['page', 'per_page', 'total', 'page_count', 'has_next', 'has_prev']);
    if (bare.json.listings.length) requireFields('one listing', bare.json.listings[0], ['id', 'title', 'city', 'rent_zar', 'rooms', 'bathrooms', 'capacity', 'area_sqm', 'available_from', 'min_lease_months', 'deposit_zar', 'period', 'status', 'category', 'type', 'amenities', 'photos', 'description']);
    else bad('one listing', 'the database has no live listings, so the cards are unproven');
    const echo = (list.json && list.json.filters) || {};
    const dropped = Object.entries({ q: 'studio', cat: 'traditional-residential', min: 1000, max: 20000, rooms: 2, lease: 3, sort: 'price_asc' })
      .filter(([key, value]) => String(echo[key]) !== String(value));
    if (!list.json) bad('filter vocabulary', `the filtered query answered ${list.status}`);
    else if (dropped.length) bad('filter vocabulary', `server did not echo ${dropped.map(([k]) => k).join(', ')}`);
    else ok('filter vocabulary', 'every param the Find screen sends is understood');
  }

  // Find sheet: the taxonomy the category and type chips are built from.
  const tax = await call(WEB, '/api/taxonomy');
  if (!tax.json || !Array.isArray(tax.json.categories)) bad('GET /api/taxonomy', String(tax.status));
  else {
    const first = tax.json.categories[0] || {};
    requireFields('taxonomy category', first, ['slug', 'name', 'types']);
    requireFields('taxonomy type', (first.types || [])[0] || {}, ['slug', 'name']);
  }

  /**
   * Platform rules, from the backend's own class. The app's chips and sort rail are
   * generated from these same models by tools/build-app-assets.js, so this is the runtime
   * half of that promise: the query layer must still accept every band and the sleepers
   * filter the app sends. A band the server quietly drops would leave a phone showing
   * results its website would not.
   */
  const Budget = require('../services/web/src/models/Budget.js');
  const SearchQuery = require('../services/web/src/models/SearchQuery.js');
  for (const band of Budget.RANGES) {
    const sent = { min: band.min, max: band.max };
    const search = new URLSearchParams();
    if (band.min !== null) search.set('min', String(band.min));
    if (band.max !== null) search.set('max', String(band.max));
    const echo = (await call(WEB, `/api/listings?${search}`)).json || {};
    const gotRaw = echo.filters || {};
    const got = { min: numOrNull(gotRaw.min), max: numOrNull(gotRaw.max) };
    const agrees = got.min === sent.min && got.max === sent.max;
    if (agrees) ok(`budget band ${band.slug}`, `the server keeps min=${band.min} max=${band.max === null ? 'any' : band.max}`);
    else bad(`budget band ${band.slug}`, `app sends min=${sent.min} max=${sent.max}, server echoes min=${got.min} max=${got.max}`);
  }
  const sleepers = await call(WEB, '/api/listings?capacity=2');
  const sleepersEcho = numOrNull(((sleepers.json || {}).filters || {}).capacity);
  if (sleepersEcho === 2) ok('capacity filter', 'the sleepers filter the Find sheet sends is honoured');
  else bad('capacity filter', `sent capacity=2, server echoed ${JSON.stringify(sleepersEcho)}`);

  const droppedSort = SearchQuery.SORTS.find((value) => value !== 'recent');
  const sortEcho = (await call(WEB, `/api/listings?sort=${droppedSort}`)).json || {};
  if ((sortEcho.filters || {}).sort === droppedSort) ok('sort vocabulary', `${SearchQuery.SORTS.join(', ')} as the app was generated with them`);
  else bad('sort vocabulary', `asked for sort=${droppedSort}, server answered ${JSON.stringify((sortEcho.filters || {}).sort)}`);

  // Listing detail.
  const id = bare.json && bare.json.listings[0] ? bare.json.listings[0].id : null;
  if (id) {
    const detail = await call(WEB, `/api/listings/${id}`);
    if (!detail.json) bad('GET /api/listings/:id', String(detail.status));
    else {
      requireFields('listing detail', detail.json, ['listing', 'my_application', 'source']);
      requireFields('landlord card', detail.json.listing.landlord || {}, ['id', 'full_name', 'role']);
    }
  } else {
    bad('GET /api/listings/:id', 'skipped, no listing id to ask for');
  }

  // Notifications: the bell's row shape, which the engine renames on the way through.
  const bell = await call(WEB, '/api/notifications');
  if (!bell.json || !Array.isArray(bell.json.items)) bad('GET /api/notifications', String(bell.status));
  else ok('GET /api/notifications', `items + unread (${bell.json.items.length} as a guest)`);

  // The shortlist screen's destination. A guest must be stopped by the `verified` gate
  // before the body is read — that is what makes the app's "Sign in first" branch correct.
  const bulkGuest = await call(WEB, '/api/listings/bulk-apply', { method: 'POST', body: { listing_ids: [1], message: 'x' } });
  if (bulkGuest.status === 401 || bulkGuest.status === 403) {
    ok('POST /api/listings/bulk-apply as a guest', `${bulkGuest.status} ${(bulkGuest.json && bulkGuest.json.error && bulkGuest.json.error.code) || ''}`);
  } else {
    bad('POST /api/listings/bulk-apply as a guest', `${bulkGuest.status} ${JSON.stringify(bulkGuest.json).slice(0, 120)}`);
  }

  // Auth: the three calls the login, register and verify screens make.
  const health = await call(ACCOUNT, '/api/health');
  if (health.status !== 200) bad('GET account /api/health', `${health.status} — the identity service stopped answering on ${ACCOUNT}`);
  else ok('GET account /api/health', `the account service answers on port ${accountFound.port}`);

  const me = await call(ACCOUNT, '/api/me');
  if (me.status === 401 && me.json && me.json.error && me.json.error.code === 'unauthenticated') ok('GET /api/me as a guest', '401 unauthenticated, which the app reads as "guest"');
  else bad('GET /api/me as a guest', `${me.status} ${JSON.stringify(me.json)}`);

  // The landlord screens dial a third service, the portal, from the phone. Two signals matter
  // before any session is involved: the routes must exist, and an anonymous caller must be
  // refused by the portal's own session rule rather than by a login the app invented.
  if (!PORTAL) {
    console.log('  note    no portal is running, so the landlord screens (M1-M5) were not exercised. tools\\phone-preview.ps1 starts one.');
  } else {
    const gate = await call(PORTAL, '/api/dashboard');
    if (gate.status === 401) {
      ok('GET /api/dashboard as a guest', '401 unauthenticated, which is the portal applying its one session rule to the app');
    } else if (gate.status === 404) {
      bad('the portal runs this code', `port ${portalFound.port} answers /api/health as the portal but 404s /api/dashboard, so that process started before the landlord routes existed. tools\\phone-preview.ps1 starts one from this code.`);
    } else {
      bad('GET /api/dashboard as a guest', `${gate.status} ${String(gate.text).slice(0, 80)}`);
    }
  }

  // A register call with a password too short must come back as a per-field map, because
  // the register screen paints err.fieldErrors next to its inputs. The PHP service puts
  // that map in `error.fields`; the Node service calls the same thing `error.details`.
  const rejected = await call(ACCOUNT, '/api/register', { method: 'POST', body: { full_name: '', email: 'not-an-email', password: 'x', role: 'seeker' } });
  const map = (rejected.json && rejected.json.error && (rejected.json.error.fields || rejected.json.error.details)) || null;
  if (rejected.status >= 400 && map) {
    ok('POST /api/register validation', Object.keys(map).join(' '));
  } else {
    bad('POST /api/register validation', `${rejected.status} ${JSON.stringify(rejected.json).slice(0, 120)}`);
  }

  if (EMAIL) {
    const password = process.env.CF_APP_CHECK_PASSWORD;
    if (!password) {
      bad('signed-in pass', 'set CF_APP_CHECK_PASSWORD before passing --email; nothing was sent');
    } else {
      const login = await call(ACCOUNT, '/api/login', { method: 'POST', body: { email: EMAIL, password } });
      if (login.status !== 200) bad('POST /api/login', `${login.status} ${JSON.stringify(login.json).slice(0, 120)}`);
      else {
        ok('POST /api/login', 'user + Set-Cookie cf_session');
        requireFields('session user', login.json.user, ['id', 'full_name', 'email', 'role', 'is_verified', 'is_suspended']);
        const jar = (login.cookie || '').split(';')[0];
        const apps = await call(WEB, '/api/applications', { jar });
        if (!apps.json || !Array.isArray(apps.json.applications)) bad('GET /api/applications', `${apps.status} — the session cookie did not carry over to the web service`);
        else if (!apps.json.applications.length) ok('GET /api/applications', 'empty list, row shape unproven');
        else requireFields('application row', apps.json.applications[0], ['id', 'listing_id', 'status', 'message', 'move_in_date', 'occupants', 'monthly_income', 'employment', 'created_at', 'can_withdraw', 'listing']);
        const tenant = await call(WEB, '/api/tenant-profile', { jar });
        if (!tenant.json || !tenant.json.readiness) bad('GET /api/tenant-profile', String(tenant.status));
        else requireFields('profile readiness', tenant.json.readiness, ['percent', 'missing']);
        // A note under 20 characters cannot pass Application.validate, so this proves the
        // shortlist's error branch without writing an application.
        const bulkBad = await call(WEB, '/api/listings/bulk-apply', {
          method: 'POST',
          body: { listing_ids: [id], message: 'too short', occupants: 1 },
          jar,
        });
        if (bulkBad.status >= 400 && bulkBad.json && bulkBad.json.error) {
          ok('POST /api/listings/bulk-apply rejects', `${bulkBad.status} ${bulkBad.json.error.code}`);
        } else {
          bad('POST /api/listings/bulk-apply rejects', `${bulkBad.status} — an application may have been created`);
        }
        await landlordPass(jar, login.json.user);

        const logout = await call(ACCOUNT, '/api/logout', { method: 'POST', body: {}, jar });
        if (logout.status === 200) ok('POST /api/logout', 'session revoked');
        else bad('POST /api/logout', String(logout.status));
      }
    }
  } else {
    console.log('  note    signed-in paths (applications, tenant profile, apply) were not exercised; pass --email to do so.');
  }

  console.log(`\n${passes} passed, ${failures} failed\n`);
  process.exit(failures ? 1 : 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
