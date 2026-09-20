'use strict';
/**
 * The acceptance letter a landlord writes themselves (task #40, CONTRACTS §10).
 *
 * The user's words: "when he accept a tenant, the tenant will get an acceptance letter
 * from the accomodation provider in form of sms or email or as notification from the
 * system. form of acceptance letter etc can be set by landlord in his portal."
 *
 *   1 the landlord saves a listing with their own letter and their own delivery choice
 *   2 the letter travels with the listing and comes back into the edit form unchanged
 *   3 the listing posts, a tenant applies, the landlord clicks Accept with a note
 *   4 the tenant gets the landlord's wording, with the tokens filled from their own
 *     application, and the note joined on the end
 *   5 the engine metered that send against the LANDLORD's plan, not the tenant's, and
 *     reports each hop it took
 *   6 the letter is frozen on the application, so it is still there after the landlord
 *     edits the template — and both sites show it
 *   7 a landlord who wrote no letter sends AccoFinder's standard wording, in-app only
 *
 * Every row it creates it removes again.
 */
const path = require('path');
const { request, sendFile, signIn, check, counts } = require('./http');
const { Pool } = require(path.join(__dirname, '..', '..', 'services', 'portal', 'node_modules', 'pg'));

const HOSTS = {
  portal: 'portal.accofinder.localhost',
  web: 'www.accofinder.localhost',
  notify: 'notify.accofinder.localhost',
};
const MARK = `ltr${Date.now()}`;
const PNG = Buffer.from('89504e470d0a1a0a0000000d494844520000001008060000001ff3ff61'
  + '0000001d49444154789cedc1010d000000c2a0f74f6d0e3fa0f60000000000000000003e0001b8e5aea80000000049454e44ae426082', 'hex');

/** The landlord's own wording: two filled tokens, one the engine does not know, one note hook. */
const LETTER = [
  'Well done {applicant_name} — {listing_title} is yours from {move_in_date}. ({MARK})',
  '',
  'Rent {rent} a month, {occupants} occupant{occupants_plural} in {city}, signed {decided_on} by {landlord_name}.',
  'Your reference is {not_a_token}, which we do not fill and send as typed.',
].join('\n');
const NOTE = 'Bring your ID and proof of income on Saturday at 10:00.';

const pool = new Pool({
  host: '127.0.0.1', port: 5433, database: 'accofinder', user: 'acco_service', password: 'acco_service_dev', max: 2,
});
/** No service may delete the engine's rows, so clean-up uses the provisioning login. */
const notifyPool = new Pool({
  host: '127.0.0.1', port: 5433, database: 'acco_notify', user: 'postgres', password: 'postgres', max: 1,
});

const startedAt = new Date(Date.now() - 5000);
const cookie = {};
const listingIds = [];
const appIds = [];

const jsonOf = (res) => { try { return JSON.parse(res.text); } catch { return null; } };
const postJson = (role, app, p, body) => request({ host: HOSTS[app], method: 'POST', path: p, body, cookie: cookie[role], csrf: true });
/** A browser's own form post: no fetch header, so the portal answers with a redirect and a flash. */
const postForm = (role, app, p, form) => request({
  host: HOSTS[app], method: 'POST', path: p, form, cookie: cookie[role], allowRedirect: true,
});
const get = (role, app, p) => request({ host: HOSTS[app], path: p, cookie: cookie[role] });
const row = async (sql, params) => (await pool.query(sql, params)).rows[0] || {};
const one = async (sql, params) => (await notifyPool.query(sql, params)).rows[0] || null;
const flatten = (s) => String(s).replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ');
const notice = (text) => (/cf-flash-error">[^<]*<[^>]*>([^<]{0,110})/.exec(flatten(text)) || [])[1] || '';
/** Where a save landed: /listings/:id/edit or /photos, both of which mean "it worked". */
const idFrom = (location) => Number((/^\/listings\/(\d+)/.exec(String(location || '')) || [])[1]) || null;

/** Every field a full save wants, plus this run's letter settings. */
const fields = (title, typeId, extra = {}) => ({
  title,
  description: 'A quiet room two minutes from the taxi rank, posted by its own landlord through the portal.',
  address: '12 Letter Close, Goodwood',
  city: 'Cape Town',
  type_id: String(typeId),
  rooms: 1, bathrooms: 1, capacity: 2, area_sqm: 41,
  rent_zar: 6400, deposit_zar: 6400, period: 'month', min_lease_months: 12,
  available_from: '2026-11-01', lat: -33.9278, lng: 18.4158,
  amenities: ['wifi', 'parking'],
  action: 'continue',
  ...extra,
});

/** A live listing straight from the portal form; returns its id. */
async function publish(title, { typeId, form = {} }) {
  const saved = await postForm('landlord', 'portal', '/listings', formPairs(fields(title, typeId, form)));
  const savedJson = jsonOf(saved) || {};
  const listingId = Number(idFrom(saved.headers.location) || (savedJson.listing && savedJson.listing.id));
  if (listingId) listingIds.push(listingId);
  const photo = await sendFile({
    host: HOSTS.portal, path: `/api/listings/${listingId}/photos`, cookie: cookie.landlord,
    filename: `${MARK}.png`, bytes: PNG,
  });
  const posted = await postJson('landlord', 'portal', `/api/listings/${listingId}/submit`, {});
  return { saved, listingId, photo, posted, body: jsonOf(posted) };
}

/** The tenant's side of the journey, over the seeker site's own apply endpoint. */
async function apply(listingId, message) {
  const res = await postJson('seeker', 'web', `/api/listings/${listingId}/apply`, {
    message, move_in_date: '2026-11-01', occupants: '2', monthly_income: '21000', employment: 'Contract work, Goodwood',
  });
  const body = jsonOf(res) || {};
  const applicationId = body.application?.id ?? null;
  if (applicationId) appIds.push(Number(applicationId));
  return { res, body, applicationId };
}

/** Combine a session cookie with whatever a response set, latest value winning per name. */
function withSet(base, res) {
  const pairs = [...String(base || '').split(/;\s*/), ...String(res.cookie || '').split(/;\s*/)].filter(Boolean);
  const byName = new Map(pairs.map((p) => [p.split('=')[0], p]));
  return [...byName.values()].join('; ');
}

/** Accept through the portal form, then follow the 302 to the page carrying the flash. */
async function accept(applicationId, note) {
  const res = await postForm('landlord', 'portal', `/applications/${applicationId}/decision`, formPairs({
    decision: 'accept', note,
  }));
  const to = res.headers.location || '/applications';
  const landed = await request({ host: HOSTS.portal, path: to, cookie: withSet(cookie.landlord, res) });
  return { res, landed: landed.text };
}

/** A browser posts a checkbox group as repeated pairs, never as one comma string. */
function formPairs(obj) {
  const params = new URLSearchParams();
  Object.entries(obj).forEach(([k, v]) => {
    (Array.isArray(v) ? v : [v]).forEach((x) => params.append(k, String(x)));
  });
  return params;
}

(async () => {
  cookie.landlord = await signIn('landlord@accofinder.local', 'Landlord1234!');
  cookie.seeker = await signIn('seeker@accofinder.local', 'Seeker1234!');
  const landlord = await row("SELECT id, full_name FROM account.users WHERE email = 'landlord@accofinder.local'");
  const typeId = (await row('SELECT id FROM listings.taxonomy_type ORDER BY id LIMIT 1')).id;

  // ---- 1 + 2. the landlord writes the letter on the listing form ----------------
  const ownTitle = `Letter probe flat ${MARK}`;
  const own = await publish(ownTitle, {
    typeId,
    form: { approval_letter: LETTER, approval_channels: ['', 'email', 'sms'] },
  });
  check('the landlord saved a listing carrying their own letter', !!own.listingId,
    `${own.saved.status} -> ${own.saved.headers.location || ''} ${notice(own.saved.text)}`);
  check('that same click took it live on www', own.body?.to === 'live',
    `${own.posted.status} ${JSON.stringify({ to: own.body?.to, from: own.body?.from })}`);

  const stored = await row('SELECT approval_letter, approval_channels FROM listings.listing WHERE id = $1', [own.listingId]);
  check('the letter is stored with the listing, exactly as typed',
    String(stored.approval_letter).replace(/\r\n/g, '\n') === LETTER,
    JSON.stringify({ chars: (stored.approval_letter || '').length, channels: stored.approval_channels }));
  check('in-app is there even though the browser only posted email and sms',
    (stored.approval_channels || []).includes('inapp'));

  const editForm = (await get('landlord', 'portal', `/listings/${own.listingId}/edit`)).text;
  check('the edit form gives the landlord their own wording back', editForm.includes('Well done {applicant_name}'),
    `${editForm.length} bytes`);
  check('with the two channels they ticked still ticked',
    checked(editForm, 'email') && checked(editForm, 'sms'), '');
  function checked(html, value) {
    const tag = new RegExp(`<input[^>]*value="${value}"[^>]*>`).exec(html);
    return !!tag && /\bchecked\b/.test(tag[0]);
  }

  // ---- 3. a tenant applies, the landlord accepts with a note ---------------------
  const applied = await apply(own.listingId, 'Available from the first, working in Goodwood.');
  check('the tenant applied through the gate-free profile', applied.res.status === 201 && !!applied.applicationId,
    `${applied.res.status} ${String(applied.res.text).slice(0, 90)}`);

  const decided = await accept(applied.applicationId, NOTE);
  check('the landlord clicked Accept on the application', decided.res.status < 400, `${decided.res.status}`);
  check('and is told which channels carried the letter',
    /acceptance letter went out by/i.test(decided.landed),
    (/letter went out by[^<]*/i.exec(flatten(decided.landed)) || [])[0]
      || notice(decided.landed) || 'no confirmation on the page');

  // ---- 4. the letter the tenant received ----------------------------------------
  const frozen = await row(
    `SELECT a.decision_letter, a.status, a.decided_at, u.full_name AS applicant_name
       FROM applications.application a JOIN account.users u ON u.id = a.applicant_id WHERE a.id = $1`,
    [applied.applicationId],
  );
  const letter = String(frozen.decision_letter).replace(/\r\n/g, '\n');
  check('the application is accepted and carries a frozen letter', frozen.status === 'accepted' && letter.length > 100,
    `${letter.length} characters`);
  check('the greeting is the applicant’s own name, pulled from their application',
    letter.includes(`Well done ${frozen.applicant_name}`), JSON.stringify(String(frozen.applicant_name)));
  check('its tokens are filled from this application, not from the template',
    letter.includes(ownTitle) && letter.includes('2026-11-01') && letter.includes('R6 400')
      && letter.includes('2 occupants') && letter.includes('{landlord_name}') === false
      && /signed \d{4}-\d{2}-\d{2} by \S/.test(letter),
    JSON.stringify(letter.split('\n')[2] || ''));
  check('a token the system does not know is sent exactly as the landlord typed it',
    letter.includes('{not_a_token}'));
  check('the move-in date reads as a date, not as a JS Date or the day before it',
    !/Date \d|Sun Nov|Sat Oct/.test(letter));
  check('the note typed at Accept is joined on the end of the letter', letter.includes(NOTE),
    JSON.stringify(letter.slice(-90)));

  // ---- 5. the engine delivered it, metered against the landlord ------------------
  const noticeRow = await one(
    `SELECT id, owner_user_id, title, body, kind FROM notify.notification
      WHERE recipient_id = 7 AND kind = 'application.decision' AND link LIKE $1 ORDER BY id DESC LIMIT 1`,
    [`%applications/${applied.applicationId}`],
  );
  check('the notification body is the landlord\u2019s letter, word for word',
    !!noticeRow && String(noticeRow.body).startsWith(letter.split('\n')[0]),
    noticeRow ? `${String(noticeRow.body).length} chars` : 'no row');
  check('its bell title names the listing', !!noticeRow && /Application accepted/.test(noticeRow.title)
    && noticeRow.title.includes(ownTitle), (noticeRow || {}).title || '');
  check('and it is metered against the landlord’s plan, not the tenant’s usage',
    !!noticeRow && String(noticeRow.owner_user_id) === String(landlord.id), `owner ${(noticeRow || {}).owner_user_id}`);
  const hops = noticeRow ? (await notifyPool.query(
    'SELECT channel, status, skip_reason FROM notify.delivery WHERE notification_id = $1 ORDER BY channel', [noticeRow.id],
  )).rows : [];
  const summary = hops.map((h) => `${h.channel}:${h.status}${h.skip_reason ? `(${h.skip_reason})` : ''}`).join(' · ');
  check('the landlord’s three channels were all asked for', hops.length === 3, summary || 'no delivery rows');
  check('in-app carried it, and every premium hop reported delivered or a reason',
    hops.some((h) => h.channel === 'inapp' && h.status === 'delivered')
      && hops.filter((h) => h.channel !== 'inapp').every((h) => h.status === 'delivered' || h.status === 'sent' || !!h.skip_reason),
    summary);

  // ---- 6. both sites show the letter that was sent -------------------------------
  const tenantPage = (await get('seeker', 'web', '/applications')).text;
  check('the tenant reads the letter on their applications page',
    /Acceptance letter/.test(tenantPage) && tenantPage.includes(NOTE.slice(0, 30)),
    /Acceptance letter/.test(tenantPage) ? 'shown' : 'missing');
  const detail = (await get('seeker', 'web', `/applications/${applied.applicationId}`)).text;
  check('and on the application detail page', detail.includes('{not_a_token}') && /cf-letter/.test(detail));

  const bell = jsonOf(await get('seeker', 'web', '/api/notifications?limit=10')) || {};
  const item = (bell.items || []).find((i) => String(i.href || i.link || '').includes(`/applications/${applied.applicationId}`));
  check('the bell’s first line is the letter’s headline', !!item
    && flatten(item.body || '').startsWith(flatten(letter.split('\n')[0])),
    (item || {}).body ? flatten(String(item.body)).slice(0, 70) : 'no bell item');

  const landlordPage = (await get('landlord', 'portal', `/applications?listing=${own.listingId}`)).text;
  check('the portal shows the landlord exactly what went out',
    /Letter sent to/.test(landlordPage) && landlordPage.includes(NOTE.slice(0, 30)));
  check('and names the letter setting for that listing up front',
    /your own acceptance letter/i.test(landlordPage) && /Set the letter/.test(landlordPage),
    (/Accepting[^<]{0,120}/.exec(flatten(landlordPage)) || [])[0] || '');

  // ---- 7. no letter written: AccoFinder’s standard wording, in-app only ----------
  const defaultTitle = `Standard probe flat ${MARK}`;
  const plain = await publish(defaultTitle, { typeId, form: {} });
  const plainStored = await row('SELECT approval_letter, approval_channels FROM listings.listing WHERE id = $1', [plain.listingId]);
  check('a listing saved without a letter stores an empty one, and in-app only',
    plainStored.approval_letter === '' && (plainStored.approval_channels || []).join() === 'inapp',
    JSON.stringify({ channels: plainStored.approval_channels }));
  const plainApp = await apply(plain.listingId, 'Second application, for the standard letter.');
  await accept(plainApp.applicationId, '');
  const plainLetter = await row(
    `SELECT a.decision_letter, u.full_name AS applicant_name FROM applications.application a
       JOIN account.users u ON u.id = a.applicant_id WHERE a.id = $1`,
    [plainApp.applicationId],
  );
  const standard = String(plainLetter.decision_letter);
  check('accepting it sends AccoFinder’s standard letter, greeting first',
    standard.startsWith(`Congratulations, ${plainLetter.applicant_name}`) && standard.includes(defaultTitle)
      && standard.includes('R6 400'), JSON.stringify(standard.slice(0, 60)));
  check('with no landlord note hanging off the end when none was typed', !/Landlord note:/.test(standard));
  const plainNotice = await one(
    `SELECT id FROM notify.notification WHERE recipient_id = 7 AND kind = 'application.decision' AND link LIKE $1`,
    [`%applications/${plainApp.applicationId}`],
  );
  const plainHops = plainNotice ? (await notifyPool.query(
    'SELECT channel FROM notify.delivery WHERE notification_id = $1', [plainNotice.id],
  )).rows.map((h) => h.channel) : [];
  check('and only in-app, because that is all the listing asked for', plainHops.join() === 'inapp', plainHops.join(' · '));
})().catch((err) => {
  console.log(`\nERROR ${err.stack || err.message}`);
  process.exitCode = 1;
}).finally(async () => {
  for (const id of appIds) {
    await notifyPool.query(
      `DELETE FROM notify.delivery WHERE notification_id IN (SELECT id FROM notify.notification
        WHERE kind = 'application.decision' AND link LIKE $1)`, [`%applications/${id}`]).catch(() => {});
    await notifyPool.query(`DELETE FROM notify.notification WHERE kind = 'application.decision' AND link LIKE $1`,
      [`%applications/${id}`]).catch(() => {});
  }
  await pool.query('DELETE FROM applications.application WHERE id = ANY($1::int[])', [appIds]).catch(() => {});
  for (const id of listingIds) {
    await pool.query('DELETE FROM listings.listing_photo WHERE listing_id = $1', [id]).catch(() => {});
    await pool.query('DELETE FROM listings.status_history WHERE listing_id = $1', [id]).catch(() => {});
    await pool.query('DELETE FROM listings.listing_amenity WHERE listing_id = $1', [id]).catch(() => {});
    await pool.query('DELETE FROM listings.listing WHERE id = $1', [id]).catch(() => {});
  }
  const left = (await pool.query('SELECT count(*)::int AS n FROM listings.listing WHERE title LIKE $1', [`%${MARK}%`])).rows[0].n;
  console.log(`\ncleaned up ${listingIds.length} listing(s) and ${appIds.length} application(s); ${left} left behind`);
  await pool.end();
  await notifyPool.end();
  const { pass, fail } = counts();
  console.log(`acceptance letter: ${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
});
