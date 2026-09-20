'use strict';
/**
 * Save & Post, and staff can only take it down (task #38).
 *
 * The user's words were "when he click save and post. the accomodation will go live
 * in the system , which means tenants can be able to see it". So this probe is that
 * click, end to end, over HTTP:
 *
 *   1 a landlord's Save & Post on a photoless draft keeps the draft and says what is missing
 *   2 one photo later, the same action puts the row on `live` — no staff queue
 *   3 a seeker finds it on www
 *   4 staff take it down with a reason; the landlord's bell says who and why
 *   5 it is gone from www, the landlord cannot undo it, and the portal says so
 *   6 staff put it back and it is on www again
 *   7 a landlord's own deactivate is still their own to undo
 *   8 a takedown without a reason, a takedown of a draft, and a fifth decision are refused
 *   9 a listing staff add on a member's behalf still lands in the review queue
 *
 * Every row it creates it removes again.
 */
const path = require('path');
const { request, sendFile, signIn, check, counts } = require('./http');
const { Pool } = require(path.join(__dirname, '..', '..', 'services', 'portal', 'node_modules', 'pg'));

const HOSTS = {
  portal: 'portal.accofinder.localhost',
  staff: 'staff.accofinder.localhost',
  notify: 'notify.accofinder.localhost',
  web: 'www.accofinder.localhost',
};
const MARK = `pub${Date.now()}`;
const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452000000100000001008060000001ff3ff61'
  + '0000001d49444154789cedc1010d000000c2a0f74f6d0e3fa0f60000000000000000003e0001b8e5aea80000000049454e44ae426082', 'hex');
const TAKEDOWN_REASON = 'The street address shown is a business park, not the home being rented.';

const pool = new Pool({
  host: '127.0.0.1', port: 5433, database: 'accofinder', user: 'acco_service', password: 'acco_service_dev', max: 2,
});

const cookie = {};
const startedAt = new Date(Date.now() - 5000);
const ids = [];

/** A browser posts a multi-checkbox field as repeated pairs, never as one comma string. */
const formPairs = (fields) => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(fields)) {
    if (Array.isArray(value)) value.forEach((v) => params.append(key, String(v)));
    else params.set(key, String(value));
  }
  return params;
};
const jsonOf = (res) => { try { return JSON.parse(res.text); } catch { return null; } };
const post = (role, app, p, body) => request({ host: HOSTS[app], method: 'POST', path: p, body, cookie: cookie[role], csrf: true });
const postForm = (role, app, p, form) => request({
  host: HOSTS[app], method: 'POST', path: p, form: formPairs(form), cookie: cookie[role], csrf: true, allowRedirect: true,
});
const get = (role, app, p) => request({ host: HOSTS[app], path: p, cookie: cookie[role] });
const row = async (sql, params) => (await pool.query(sql, params)).rows[0] || {};
const flatten = (s) => String(s).replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ');
const notice = (text) => (/cf-flash-error">[^<]*<[^>]*>([^<]{0,110})/.exec(flatten(text)) || [])[1] || '';

/** Every field a `full` save wants, minus the photo only the post gate checks. */
const fields = (title, typeId) => ({
  title,
  description: 'A two-minute walk from the station, posted by its own landlord through the portal.',
  address: '11 Publish Close, Goodwood',
  city: 'Cape Town',
  type_id: String(typeId),
  rooms: 1, bathrooms: 1, capacity: 2, area_sqm: 44,
  rent_zar: 6400, deposit_zar: 6400, period: 'month', min_lease_months: 12,
  available_from: '2026-11-01', lat: -33.9278, lng: 18.4158,
  amenities: ['wifi', 'parking'],
});

async function liveOnWww(title) {
  const res = await get(null, 'web', `/api/listings?q=${encodeURIComponent(title)}`);
  return ((jsonOf(res) || {}).listings || []).map((l) => String(l.id));
}

(async () => {
  cookie.landlord = await signIn('landlord@accofinder.local', 'Landlord1234!');
  cookie.seeker = await signIn('seeker@accofinder.local', 'Seeker1234!');
  cookie.staff = await signIn('staff@accofinder.local', 'Staff1234!');
  const staffId = (await row("SELECT id FROM account.users WHERE email = 'staff@accofinder.local'")).id;
  const typeId = (await row('SELECT id FROM listings.taxonomy_type ORDER BY id LIMIT 1')).id;

  // ---- 1. Save & Post with no photo: the draft survives, the post does not ----
  const title = `Publish probe flat ${MARK}`;
  const first = await post('landlord', 'portal', '/api/listings', { ...fields(title, typeId), action: 'post' });
  const firstJson = jsonOf(first) || {};
  const listingId = firstJson.listing && firstJson.listing.id;
  ids.push(Number(listingId));
  check('a post with no photo is answered, not thrown at', first.status === 201 && !!listingId,
    `${first.status} ${String(first.text).slice(0, 140)}`);
  check('the row stays a draft and the answer names the gap', firstJson.posted === false
    && firstJson.status === 'draft' && (firstJson.missing || []).some((m) => /photo/i.test(m)),
    JSON.stringify({ posted: firstJson.posted, missing: firstJson.missing }));
  const photosPage = (await get('landlord', 'portal', `/listings/${listingId}/photos`)).text;
  check('and the portal page says the same thing to the landlord in words',
    /Still needed before you can post: [^<]*photo/i.test(photosPage),
    (/Still needed[^<]{0,70}/.exec(flatten(photosPage)) || [])[0] || notice(photosPage));
  check('offering no post button until the gap is filled',
    !/data-decision|name="action" value="post"|Save &amp; Post/.test(photosPage));

  // ---- 2. one photo, then the same click goes live ----------------------------
  const uploaded = await sendFile({
    host: HOSTS.portal, path: `/api/listings/${listingId}/photos`, cookie: cookie.landlord,
    filename: `${MARK}.png`, bytes: PNG,
  });
  check('the landlord uploads one photo', uploaded.status === 201, `${uploaded.status} ${uploaded.text.slice(0, 110)}`);
  check('the post button is there now', /Save &amp; Post/.test(
    flatten((await get('landlord', 'portal', `/listings/${listingId}/photos`)).text)));
  const posted = await post('landlord', 'portal', `/api/listings/${listingId}/submit`, {});
  const postedJson = jsonOf(posted) || {};
  check('Save & Post by the landlord lands on live, not on a staff queue',
    posted.status === 200 && postedJson.to === 'live' && postedJson.from === 'draft',
    `${posted.status} ${String(posted.text).slice(0, 140)}`);
  const afterPost = await row('SELECT status, taken_down_by, reject_reason FROM listings.listing WHERE id = $1', [listingId]);
  check('the row itself is live, with no moderation stamped on it',
    afterPost.status === 'live' && afterPost.taken_down_by === null && afterPost.reject_reason === null,
    JSON.stringify(afterPost));
  check('the history line records draft to live', (await row(
    `SELECT count(*)::int AS n FROM listings.status_history WHERE listing_id = $1 AND from_status = 'draft' AND to_status = 'live'`,
    [listingId],
  )).n === 1);
  check('and the platform event carries the publish action', (await row(
    `SELECT payload->>'action' AS action FROM platform.events
      WHERE type = 'listing.status.changed' AND payload->>'listing_id' = $1 ORDER BY id DESC LIMIT 1`,
    [String(listingId)],
  )).action === 'publish');

  // ---- 3. a seeker sees it ----------------------------------------------------
  check('a seeker searching www finds it', (await liveOnWww(title)).includes(String(listingId)));
  const detail = await get('seeker', 'web', `/listing/${listingId}`);
  check('and can open the page', detail.status === 200 && new RegExp(title.slice(0, 20)).test(detail.text),
    String(detail.status));

  // ---- 4. staff take it down --------------------------------------------------
  const down = await post('staff', 'staff', `/api/review/${listingId}`, { decision: 'takedown', reason: TAKEDOWN_REASON });
  const downJson = jsonOf(down) || {};
  check('staff can take a live listing down', down.status === 200 && downJson.status === 'deactivated'
    && downJson.decision === 'takedown', `${down.status} ${String(down.text).slice(0, 150)}`);
  const takedown = await row('SELECT status, taken_down_by, reject_reason FROM listings.listing WHERE id = $1', [listingId]);
  check('and the row records who and why, which the landlord cannot overwrite',
    String(takedown.taken_down_by) === String(staffId) && takedown.reject_reason === TAKEDOWN_REASON,
    JSON.stringify({ by: String(takedown.taken_down_by), reason: takedown.reject_reason }));
  check('the audit row says takedown in staff.review_log', (await row(
    `SELECT count(*)::int AS n FROM staff.review_log WHERE listing_id = $1 AND decision = 'takedown'`, [listingId],
  )).n === 1);
  const bell = jsonOf(await get('landlord', 'notify', '/api/mine/inbox?limit=30')) || {};
  const notices = (bell.items || bell.notifications || []).filter((n) => String(n.kind || '').startsWith('listing.status')
    && new Date(n.at || n.created_at || 0) >= startedAt);
  check('the landlord is told, in their bell, that staff took it down and why',
    notices.some((n) => /took your listing down/i.test(`${n.title} ${n.body}`)
      && new RegExp(TAKEDOWN_REASON.slice(0, 24), 'i').test(`${n.title} ${n.body}`)),
    JSON.stringify(notices.slice(0, 2).map((n) => [n.title, String(n.body).slice(0, 80)])));

  // ---- 5. gone from www, and the landlord cannot undo it ----------------------
  check('it is off the marketplace', !(await liveOnWww(title)).includes(String(listingId)));
  const gone = await get('seeker', 'web', `/listing/${listingId}`);
  check('and its page is gone with it', gone.status === 404 || /not available|no longer/i.test(gone.text), String(gone.status));
  const refused = await post('landlord', 'portal', `/api/listings/${listingId}/reactivate`, {});
  check('the landlord cannot post a taken-down listing again themselves',
    refused.status === 403 && /staff/i.test(((jsonOf(refused) || {}).error || {}).message || ''),
    `${refused.status} ${String(refused.text).slice(0, 140)}`);
  const portalPage = flatten((await get('landlord', 'portal', '/listings')).text);
  const reactivateForm = new RegExp(`action="/listings/${listingId}/reactivate"`);
  check('the portal says staff took it down and offers no Reactivate button',
    /Taken down by staff/.test(portalPage) && reactivateForm.test(portalPage) === false,
    (/Taken down by staff[^<]{0,90}/.exec(portalPage) || [])[0] || '');

  // ---- 6. staff put it back ---------------------------------------------------
  const back = await post('staff', 'staff', `/api/review/${listingId}`, { decision: 'restore', reason: 'Address corrected by the landlord.' });
  check('staff restore it', back.status === 200 && (jsonOf(back) || {}).status === 'live',
    `${back.status} ${String(back.text).slice(0, 140)}`);
  const restored = await row('SELECT status, taken_down_by, reject_reason FROM listings.listing WHERE id = $1', [listingId]);
  check('the take-down stamp is cleared, not left lying about',
    restored.status === 'live' && restored.taken_down_by === null && restored.reject_reason === null,
    JSON.stringify(restored));
  check('and it is on www again', (await liveOnWww(title)).includes(String(listingId)));

  // ---- 7. a landlord's own pause is still their own to undo -------------------
  const selfDown = await post('landlord', 'portal', `/api/listings/${listingId}/deactivate`, {});
  check('the landlord can take their own listing down',
    selfDown.status === 200 && (jsonOf(selfDown) || {}).to === 'deactivated',
    `${selfDown.status} ${String(selfDown.text).slice(0, 120)}`);
  check('which is not recorded as a staff action',
    (await row('SELECT taken_down_by FROM listings.listing WHERE id = $1', [listingId])).taken_down_by === null);
  const selfUp = await post('landlord', 'portal', `/api/listings/${listingId}/reactivate`, {});
  check('and they can put it back themselves', selfUp.status === 200 && (jsonOf(selfUp) || {}).to === 'live',
    `${selfUp.status} ${String(selfUp.text).slice(0, 120)}`);

  // ---- 8. refusals ------------------------------------------------------------
  const thin = await post('staff', 'staff', `/api/review/${listingId}`, { decision: 'takedown', reason: 'oops' });
  check('a takedown with no proper reason is refused', thin.status === 400
    && /^reason_/.test(((jsonOf(thin) || {}).error || {}).code || ''), `${thin.status} ${String(thin.text).slice(0, 130)}`);
  const draftTitle = `Publish probe draft ${MARK}`;
  const draft = jsonOf(await post('landlord', 'portal', '/api/listings', { ...fields(draftTitle, typeId), action: 'draft' })) || {};
  const draftId = draft.listing && draft.listing.id;
  ids.push(Number(draftId));
  const wrongState = await post('staff', 'staff', `/api/review/${draftId}`, { decision: 'takedown', reason: TAKEDOWN_REASON });
  check('a listing that was never posted cannot be taken down', wrongState.status === 409,
    `${wrongState.status} ${String(wrongState.text).slice(0, 140)}`);
  const fifth = await post('staff', 'staff', `/api/review/${listingId}`, { decision: 'delete', reason: TAKEDOWN_REASON });
  check('and staff have no decision beyond the four they are shown', fifth.status === 400
    && /takedown/.test(((jsonOf(fifth) || {}).error || {}).message || ''), `${fifth.status} ${String(fifth.text).slice(0, 130)}`);

  // ---- 9. what staff add for a member still needs a second pair of eyes -------
  const staffTitle = `Publish probe staff ${MARK}`;
  const seeded = await postForm('staff', 'staff', '/accommodations', {
    landlord_user_id: '6', ...fields(staffTitle, typeId),
  });
  const staffListingId = (/^\/accommodations\/(\d+)\/photos/.exec(seeded.headers.location || '') || [])[1];
  ids.push(Number(staffListingId));
  check('staff draft an accommodation on a member’s behalf', !!staffListingId,
    `${seeded.status} -> ${seeded.headers.location || ''}`);
  await sendFile({
    host: HOSTS.staff, path: `/accommodations/${staffListingId}/photos`, cookie: cookie.staff,
    filename: `${MARK}-staff.png`, bytes: PNG,
  });
  const staffSubmit = await postForm('staff', 'staff', `/accommodations/${staffListingId}/submit`, {});
  check('a listing staff prepare enters the review queue, not the marketplace',
    (await row('SELECT status FROM listings.listing WHERE id = $1', [staffListingId])).status === 'submitted',
    `${staffSubmit.status} ${decodeURIComponent((/notice=([^&]*)/.exec(staffSubmit.headers.location || '') || [])[1] || '')}`);
  check('and it is on the staff queue', ((jsonOf(await get('staff', 'staff', '/api/review-queue')) || {}).queue || [])
    .some((r) => String(r.id) === String(staffListingId)));
  const approved = await post('staff', 'staff', `/api/review/${staffListingId}`, { decision: 'approve', reason: '' });
  check('staff still approve it into place', approved.status === 200 && (jsonOf(approved) || {}).status === 'live',
    `${approved.status} ${String(approved.text).slice(0, 130)}`);
})().catch((err) => {
  console.log(`\nERROR ${err.stack || err.message}`);
  process.exitCode = 1;
}).finally(async () => {
  for (const id of ids) {
    if (!id) continue;
    await pool.query('DELETE FROM staff.review_log WHERE listing_id = $1', [id]).catch(() => {});
    await pool.query('DELETE FROM applications.application WHERE listing_id = $1', [id]).catch(() => {});
    await pool.query('DELETE FROM listings.listing_photo WHERE listing_id = $1', [id]).catch(() => {});
    await pool.query('DELETE FROM listings.status_history WHERE listing_id = $1', [id]).catch(() => {});
    await pool.query('DELETE FROM listings.listing_amenity WHERE listing_id = $1', [id]).catch(() => {});
    await pool.query('DELETE FROM listings.listing WHERE id = $1', [id]).catch(() => {});
  }
  await pool.end();
  const { pass, fail } = counts();
  console.log(`\nsave & post: ${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
});
