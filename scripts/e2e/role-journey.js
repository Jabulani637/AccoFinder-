'use strict';
/**
 * Sign up as each role and work the product from there (task #41).
 *
 * The user's words were: "user must create an account. then log in. when registering
 * the information he entered is identity... now when registering, user will be asked if
 * he is registering as tenant, property owner, service provider. then when he gets in
 * registering as tenant he will see nav home, search, messages, applications, profile
 * then the notification... when he registering as property owner he will see home,
 * search, notifications, portal... service provider: home, search, jobs, market,
 * notifications, portal... the tenant can't apply just like that. the first thing he has
 * to do is go to the profile and fill in information that landlord needs... when he
 * accept a tenant, the tenant will get an acceptance letter."
 *
 * So this is three brand-new members, registered over HTTP the way the sign-up form does
 * it, and followed all the way to a letter in a bell:
 *
 *   1 the form asks with the role words, and each role lands on its own host
 *   2 each member is handed the nav their role was promised
 *   3 a fresh tenant cannot apply: the gate names what a landlord still needs
 *   4 the tenant fills it through their own profile; the meter closes and the form appears
 *   5 the new landlord posts a listing with their own acceptance letter
 *   6 the tenant applies; the landlord reveals the shared identity and accepts
 *   7 the letter reaches the tenant's bell and stays on their application page
 *   8 the provider's portal answers the provider, and not the tenant
 *
 * Every account, listing, application and notification it makes is removed afterwards.
 */
const path = require('path');
const { request, sendFile, check, counts } = require('./http');
const { Pool } = require(path.join(__dirname, '..', '..', 'services', 'portal', 'node_modules', 'pg'));

const ACCOUNT = 'account.accofinder.localhost';
const HOSTS = {
  web: 'www.accofinder.localhost',
  portal: 'portal.accofinder.localhost',
  provider: 'provider.accofinder.localhost',
  notify: 'notify.accofinder.localhost',
};
const MARK = `rj${Date.now()}`;
const PASS = 'Journey1234!';
const PNG = Buffer.from('89504e470d0a1a0a0000000d494844520000001008060000001ff3ff61'
  + '0000001d49444154789cedc1010d000000c2a0f74f6d0e3fa0f60000000000000000003e0001b8e5aea80000000049454e44ae426082', 'hex');
/** A landlord's own wording — {rent} and {move_in_date} must arrive filled. */
const LETTER = [
  'Welcome aboard {applicant_name} — {listing_title} is yours. ({MARK})',
  '',
  'Rental from {move_in_date} at {rent} per month for {occupants} occupant{occupants_plural}.',
  '— {landlord_name}',
].join('\n');
const NOTE = 'Email me a copy of your lease before the 1st.';

const pool = new Pool({
  host: '127.0.0.1', port: 5433, database: 'accofinder', user: 'postgres', password: 'postgres', max: 2,
});
const notifyPool = new Pool({
  host: '127.0.0.1', port: 5433, database: 'acco_notify', user: 'postgres', password: 'postgres', max: 1,
});

const startedAt = new Date(Date.now() - 5000);
const users = [];
const listingIds = [];
const appIds = [];

const jsonOf = (res) => { try { return JSON.parse(res.text); } catch { return null; } };
const api = (app, p, body, cookie) => request({
  host: HOSTS[app] || ACCOUNT, path: p, method: body ? 'POST' : 'GET', body, cookie, csrf: !!body,
});
const page = (app, p, cookie) => request({ host: HOSTS[app], path: p, cookie });
const rows = async (sql, params) => (await pool.query(sql, params)).rows;
const one = async (sql, params) => (await rows(sql, params))[0] || {};
const flatten = (s) => String(s).replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ');
const mountRole = (html) => (/id="cf-nav"[^>]*data-role="([^"]*)"/.exec(html) || [, '(none)'])[1];
const label = (text) => `“${text}”`;

/** The sign-up form's own call, then its own follow-up: verify if asked, then log in. */
async function signUp(fullName, role, email) {
  const res = await request({
    host: ACCOUNT, path: '/api/register', method: 'POST', csrf: true,
    body: { full_name: fullName, email, phone: '', password: PASS, role },
  });
  const body = jsonOf(res) || {};
  if (res.status !== 200 && res.status !== 201) {
    throw new Error(`register ${email} -> ${res.status} ${String(res.text).slice(0, 160)}`);
  }
  const id = Number(body.user_id);
  if (id) users.push(id);
  let cookie = '';
  let route = 'auto-verified';
  if (body.verification && body.verification.required) {
    const code = (body.verification.dev_codes || {}).email;
    const verified = await request({
      host: ACCOUNT, path: '/api/verify', method: 'POST', csrf: true, body: { email, code },
    });
    cookie = /cf_session=[^;]+/.exec(verified.cookie || '')?.[0] || '';
    route = `otp ${code ? '(code given to the test)' : ''} -> /api/verify ${verified.status}`;
  }
  if (!cookie) {
    const login = await request({
      host: ACCOUNT, path: '/api/login', method: 'POST', csrf: true, body: { email, password: PASS },
    });
    cookie = /cf_session=[^;]+/.exec(login.cookie || '')?.[0] || '';
    route += ` + login ${login.status}`;
  }
  return { id, cookie, email, role, route, fullName, body };
}

/** A member's own answer to every question the gate asked. */
const ANSWERS = {
  first_name: 'Nomsa', last_name: 'Dlamini', id_type: 'passport', id_number: 'A02918377',
  nationality: 'South African', date_of_birth: '1996-04-12', gender: 'female',
  country: 'South Africa', city: 'Cape Town', street: '7 Journey Road, Wooden Hill', postal_code: '7460',
  employment_status: 'employed', monthly_income: 23000,
  bank_name: 'Capitec', bank_account: '1572003311', bank_branch_code: '470010',
  kin_name: 'Sipho Dlamini', kin_relation: 'Brother', kin_phone: '+27820001122',
};
const CARD = { full_name: 'Nomsa Dlamini', city: 'Cape Town', about: 'Working in Goodwood, quiet hours, no smoking, and I keep the shared kitchen clean.' };

(async () => {
  // ---- 1. the form asks with the role words, and each role lands on its own host ----
  const form = (await request({ host: ACCOUNT, path: '/register' })).text;
  check('sign-up asks who you are in the member’s own words',
    ['A tenant', 'A property owner', 'A service provider'].every((w) => form.includes(w)),
    ['A tenant', 'A property owner', 'A service provider'].filter((w) => !form.includes(w)).map(label).join(' ') || 'all three offered');

  const landing = JSON.parse((/const ROLE_LANDING = (\{.*?\});/.exec(form) || [, '{}'])[1]);
  const tenant = await signUp('Nomsa Dlamini', 'seeker', `tenant-${MARK}@journey.accofinder.local`);
  const landlord = await signUp('Desmond Piper', 'landlord', `landlord-${MARK}@journey.accofinder.local`);
  const provider = await signUp('Pinkie Nxumalo', 'provider', `provider-${MARK}@journey.accofinder.local`);
  check('all three signed up and got a session', [tenant, landlord, provider].every((m) => !!m.id && /cf_session=/.test(m.cookie)),
    [tenant, landlord, provider].map((m) => `${m.role}#${m.id} ${m.route}`).join(' · '));

  const members = [tenant, landlord, provider];
  const stored = await rows('SELECT id, role, full_name FROM account.users WHERE id = ANY($1::bigint[])', [users]);
  const said = [];
  for (const m of members) said.push(jsonOf(await request({ host: ACCOUNT, path: '/api/me', cookie: m.cookie })) || {});
  check('what they registered with is who the site says they are',
    members.every((m, i) => String((said[i].user || said[i]).role || '') === m.role)
      && members.every((m) => stored.some((r) => r.role === m.role && r.full_name === m.fullName)),
    stored.map((r) => `${r.role}:${r.full_name}`).sort().join(' · '));
  check('the sign-up page sends each role to a different home',
    !/portal\.|provider\.|staff\./.test(String(landing.seeker)) && /portal\./.test(String(landing.landlord))
      && /provider\./.test(String(landing.provider)) && /staff\./.test(String(landing.staff)),
    JSON.stringify(landing));

  // ---- 2. the nav each role was promised ---------------------------------------
  const navbar = (await page('web', '/static/navbar.js')).text;
  const homeFor = async (m, app) => (await page(app, '/', m.cookie)).text;
  const webHome = await homeFor(tenant, 'web');
  const wwwLandlord = await homeFor(landlord, 'web');
  const portalHome = await homeFor(landlord, 'portal');
  const providerHome = await homeFor(provider, 'provider');
  check('the tenant lands on www and the page knows he is a tenant',
    mountRole(webHome) === 'seeker', `data-role=${mountRole(webHome)}`);
  check('a tenant’s nav is Home, Search, Messages, Applications, Profile',
    ['Home', 'Search', 'Messages', 'Applications', 'Profile'].every((w) => navbar.includes(`', '${w}']`)),
    (/"?seeker"?:\s*\[[^\]]*\]/.exec(navbar) || [''])[0].replace(/\s+/g, ' ').slice(0, 150));
  check('and it carries the bell, which is where a letter arrives',
    /data-bell|id="cf-bell"/.test(webHome));
  check('a property owner’s nav is Home, Search, Notifications, Portal',
    /\['\/', 'Home'\], \['\/search', 'Search'\], \['\{notify\}\/', 'Notifications'\], \['\{portal\}\/', 'Portal'\]/.test(navbar)
      && mountRole(wwwLandlord) === 'landlord');
  check('a service provider’s nav is Home, Search, Jobs, Market, Notifications, Portal',
    /'\{provider\}\/jobs', 'Jobs'/.test(navbar) && /'\{provider\}\/directory', 'Market'/.test(navbar)
      && mountRole(await homeFor(provider, 'web')) === 'provider');
  check('the landlord’s portal and the provider’s portal are different products',
    /Dashboard/.test(portalHome) && /Listings/.test(portalHome) && /My jobs/.test(providerHome) && providerHome !== portalHome,
    `portal nav ${(/<a[^>]*data-nav[^>]*>([^<]*)</g.exec(portalHome) || [])[2] || 'seen'}`);
  const wrongDoor = await page('portal', '/applications', tenant.cookie);
  check('and a tenant is not let into the owner’s portal', wrongDoor.status === 403 || wrongDoor.status === 302,
    `${wrongDoor.status}`);

  // ---- 3. a fresh tenant cannot apply -------------------------------------------
  const live = await rows(
    `SELECT id, title FROM listings.listing WHERE status = 'live' ORDER BY id LIMIT 2`,
  );
  if (live.length < 2) throw new Error(`need two live listings to apply to, found ${live.length}`);
  const gatePage = await page('web', `/listing/${live[0].id}`, tenant.cookie);
  check('the listing page stops a brand-new tenant before the button',
    /Finish your profile before you apply/.test(gatePage.text) && !/data-cf-apply/.test(gatePage.text),
    `${gatePage.status}`);
  const refused = await api('web', `/api/listings/${live[0].id}/apply`, {
    message: 'Please consider my application.', move_in_date: '2026-11-01', occupants: '1',
  }, tenant.cookie);
  const gate = (jsonOf(refused) || {}).error || {};
  check('the apply endpoint refuses and says it is the profile, not the listing',
    refused.status === 409 && gate.code === 'profile_incomplete', `${refused.status} ${gate.code}`);
  check('the refusal names what a landlord still needs, in words',
    (gate.details.missing_labels || []).length > 5
      && /ID number|Next-of-kin|Bank|about/i.test((gate.details.missing_labels || []).join(' ')),
    (gate.details.missing_labels || []).slice(0, 6).join(', '));
  check('and links to the profile it wants filled', gate.details.profile_url === '/profile');
  check('nothing was filed', (await rows(
    'SELECT id FROM applications.application WHERE applicant_id = $1', [tenant.id],
  )).length === 0);

  // ---- 4. the tenant fills the profile the landlord reads ------------------------
  const fresh = jsonOf(await request({ host: ACCOUNT, path: '/api/tenant-profile', cookie: tenant.cookie })) || {};
  const filled = await request({
    host: ACCOUNT, path: '/api/tenant-profile', method: 'POST', csrf: true, cookie: tenant.cookie,
    body: { ...(fresh.tenant || {}), ...ANSWERS },
  });
  const afterFill = jsonOf(filled) || {};
  check('the tenant’s answers are accepted', filled.status === 200, `${filled.status} ${String(filled.text).slice(0, 90)}`);
  const cardSaved = await request({
    host: ACCOUNT, path: '/api/profile', method: 'POST', csrf: true, cookie: tenant.cookie, body: CARD,
  });
  const readiness = (jsonOf(cardSaved) || {}).readiness
    || (jsonOf(await request({ host: ACCOUNT, path: '/api/tenant-profile', cookie: tenant.cookie })) || {}).readiness || {};
  check('the last one — the biography — closes the meter', readiness.percent === 100
    && (readiness.missing || []).length === 0, JSON.stringify(readiness));
  const sealed = (jsonOf(await request({ host: ACCOUNT, path: '/api/tenant-profile', cookie: tenant.cookie })) || {}).tenant || {};
  check('the ID and account numbers are sealed, never echoed back',
    !sealed.id_number && !sealed.bank_account && /\d{4}$/.test(String(sealed.id_number_tail))
      && /[•*]/.test(String(sealed.bank_account_masked))
      && !String(sealed.bank_account_masked).includes(ANSWERS.bank_account),
    JSON.stringify({ id: sealed.id_number_tail, bank: sealed.bank_account_masked }));
  const reopened = await page('web', `/listing/${live[0].id}`, tenant.cookie);
  check('the same listing now offers the apply form', /data-cf-apply/.test(reopened.text)
    && !/Finish your profile/.test(reopened.text));

  // ---- 5. the new landlord posts a listing with their own letter ------------------
  const typeId = (await one('SELECT id FROM listings.taxonomy_type ORDER BY id LIMIT 1')).id;
  const ownTitle = `Journey room ${MARK}`;
  const saved = await request({
    host: HOSTS.portal, path: '/api/listings', method: 'POST', csrf: true, cookie: landlord.cookie,
    body: {
      title: ownTitle,
      description: 'A bright room with its own entrance, two minutes from the Goodwood taxi rank.',
      address: '14 Journey Street, Goodwood', city: 'Cape Town', type_id: String(typeId),
      rooms: 1, bathrooms: 1, capacity: 2, area_sqm: 22, rent_zar: 5200, deposit_zar: 5200,
      period: 'month', min_lease_months: 12, available_from: '2026-11-01', lat: -33.9249, lng: 18.4911,
      amenities: ['wifi'], approval_letter: LETTER, approval_channels: ['inapp', 'email'],
    },
  });
  const listingId = Number((jsonOf(saved) || {}).listing?.id);
  if (listingId) listingIds.push(listingId);
  check('the new landlord saves a listing with a letter of their own',
    saved.status === 201 && !!listingId, `${saved.status} ${String(saved.text).slice(0, 80)}`);
  await sendFile({
    host: HOSTS.portal, path: `/api/listings/${listingId}/photos`, cookie: landlord.cookie,
    filename: `${MARK}.png`, bytes: PNG,
  });
  const posted = await api('portal', `/api/listings/${listingId}/submit`, {}, landlord.cookie);
  check('and their Save & Post puts it live for tenants to see',
    (jsonOf(posted) || {}).to === 'live', `${posted.status} ${String(posted.text).slice(0, 70)}`);

  // ---- 6. apply, reveal, accept ---------------------------------------------------
  const applied = await api('web', `/api/listings/${listingId}/apply`, {
    message: 'Working in Goodwood, quiet, and I can pay the deposit on the 1st.',
    move_in_date: '2026-11-01', occupants: '2', monthly_income: '23000', employment: 'Employed, Goodwood',
  }, tenant.cookie);
  const appId = Number((jsonOf(applied) || {}).application?.id);
  if (appId) appIds.push(appId);
  check('the tenant applies to it, and only the share token travels with the application',
    applied.status === 201 && !!appId
      && (await one('SELECT disclosure_token IS NOT NULL AS shared, decision_letter FROM applications.application WHERE id = $1', [appId])).shared === true,
    `${applied.status} app ${appId}`);

  const list = await page('portal', '/applications', landlord.cookie);
  check('the landlord sees the applicant by name in their portal',
    list.status === 200 && /Nomsa Dlamini/.test(list.text), `${list.status}`);
  check('the applications list keeps the plaintext numbers off the page',
    !/A02918377/.test(list.text) && !new RegExp(ANSWERS.bank_account).test(list.text),
    /A02918377/.test(list.text) ? 'ID number printed on the list' : 'ok');
  const revealed = await page('portal', `/applications?identity=${appId}`, landlord.cookie);
  check('one click reveals the rental details the tenant chose to share',
    /Journey Road/.test(revealed.text) && revealed.text.includes(ANSWERS.id_number)
      && revealed.text.includes(ANSWERS.bank_account) && /Sipho Dlamini/.test(revealed.text),
    `${revealed.status} · ${[
      /Journey Road/.test(revealed.text) && 'address',
      revealed.text.includes(ANSWERS.id_number) && 'id',
      revealed.text.includes(ANSWERS.bank_account) && 'bank',
      /Sipho Dlamini/.test(revealed.text) && 'next of kin',
    ].filter(Boolean).join(' + ')}`);
  check('the portal says what an Accept will send before it is clicked',
    /your own acceptance letter/i.test(flatten(list.text)));

  const accepted = await request({
    host: HOSTS.portal, path: `/applications/${appId}/decision`, method: 'POST', cookie: landlord.cookie,
    form: { decision: 'accept', note: NOTE }, allowRedirect: true,
  });
  check('the landlord accepts', accepted.status < 400, `${accepted.status} -> ${accepted.headers.location || ''}`);
  const frozen = await one('SELECT decision_letter, status FROM applications.application WHERE id = $1', [appId]);
  check('the accepted application carries the letter exactly as it was sent',
    frozen.status === 'accepted' && String(frozen.decision_letter).includes(ownTitle)
      && String(frozen.decision_letter).includes('R5 200') && String(frozen.decision_letter).includes('2026-11-01')
      && String(frozen.decision_letter).includes(NOTE),
    JSON.stringify(String(frozen.decision_letter).split('\n')[0] || ''));

  // ---- 7. the tenant gets it ------------------------------------------------------
  const bell = jsonOf(await request({ host: HOSTS.web, path: '/api/notifications?limit=10', cookie: tenant.cookie })) || {};
  const item = (bell.items || []).find((i) => String(i.href || i.link || '').includes(`/applications/${appId}`));
  check('the letter arrives in the tenant’s notification bell', !!item
    && flatten(item.title || '').includes(ownTitle), JSON.stringify({ title: (item || {}).title }));
  const seen = await page('web', '/applications', tenant.cookie);
  check('and the tenant can read the whole thing on their applications page',
    /Acceptance letter/.test(seen.text) && seen.text.includes(NOTE), `${seen.status}`);
  const engine = (await notifyPool.query(
    `SELECT id, owner_user_id FROM notify.notification WHERE link LIKE $1 ORDER BY id DESC LIMIT 1`,
    [`%applications/${appId}`],
  )).rows[0] || {};
  const hops = engine.id ? (await notifyPool.query(
    'SELECT channel, status FROM notify.delivery WHERE notification_id = $1 ORDER BY channel', [engine.id],
  )).rows : [];
  check('it went out on the two channels that landlord set, metered against their plan',
    hops.length === 2 && hops.map((h) => h.channel).join(',') === 'email,inapp'
      && String(engine.owner_user_id) === String(landlord.id),
    `${hops.map((h) => `${h.channel}:${h.status}`).join(' · ')} · owner ${engine.owner_user_id}`);

  // ---- 8. the provider has a door of their own -----------------------------------
  const providerPortal = await page('provider', '/', provider.cookie);
  check('the service provider reaches their own portal', providerPortal.status === 200
    && /Journey|Jobs|profile/i.test(providerPortal.text), `${providerPortal.status}`);
  const providerTurnedAway = await page('provider', '/', tenant.cookie);
  check('and the tenant is turned away from it',
    providerTurnedAway.status === 403 || providerTurnedAway.status === 302, `${providerTurnedAway.status}`);
})().catch((err) => {
  console.log(`\nERROR ${err.stack || err.message}`);
  process.exitCode = 1;
}).finally(async () => {
  for (const id of appIds) {
    await notifyPool.query(
      `DELETE FROM notify.delivery WHERE notification_id IN (SELECT id FROM notify.notification WHERE link LIKE $1)`,
      [`%applications/${id}`]).catch(() => {});
    await notifyPool.query('DELETE FROM notify.notification WHERE link LIKE $1', [`%applications/${id}`]).catch(() => {});
  }
  await pool.query('DELETE FROM applications.application WHERE applicant_id = ANY($1::bigint[]) OR listing_id = ANY($2::int[])',
    [users, listingIds]).catch((e) => console.log(`cleanup applications: ${e.message}`));
  for (const id of listingIds) {
    await pool.query(`DELETE FROM listings.listing_photo WHERE listing_id = $1`, [id]).catch(() => {});
    await pool.query(`DELETE FROM listings.listing_amenity WHERE listing_id = $1`, [id]).catch(() => {});
    await pool.query(`DELETE FROM listings.status_history WHERE listing_id = $1`, [id]).catch(() => {});
    await pool.query(`DELETE FROM staff.review_log WHERE listing_id = $1`, [id]).catch(() => {});
  }
  await pool.query('DELETE FROM listings.listing WHERE landlord_id = ANY($1::bigint[]) OR id = ANY($2::int[])',
    [users, listingIds]).catch((e) => console.log(`cleanup listings: ${e.message}`));
  const gone = await pool.query('DELETE FROM account.users WHERE id = ANY($1::bigint[]) RETURNING id', [users]).catch((e) => {
    console.log(`cleanup accounts: ${e.message.slice(0, 140)} — these three sign-ups are still in the database: ${users.join(', ')}`);
    return { rows: [] };
  });
  const left = {
    users: (await rows('SELECT id FROM account.users WHERE id = ANY($1::bigint[])', [users])).length,
    listings: (await rows('SELECT id FROM listings.listing WHERE id = ANY($1::int[])', [listingIds])).length,
    apps: (await rows('SELECT id FROM applications.application WHERE id = ANY($1::int[])', [appIds])).length,
  };
  console.log(`\ncleaned up ${gone.rows.length} account(s), ${listingIds.length} listing(s), ${appIds.length} application(s)`
    + ` · left behind: ${JSON.stringify(left)}`);
  await pool.end();
  await notifyPool.end();
  const { pass, fail } = counts();
  console.log(`role journey: ${pass} passed, ${fail} failed`);
  if (fail || left.users || left.listings || left.apps) process.exitCode = 1;
});
