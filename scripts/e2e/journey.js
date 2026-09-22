'use strict';
/**
 * The whole AccoFinder journey, driven the way a person drives it: through the gateway on
 * port 80, with real cookies and real form posts, and with the database read back afterwards
 * as evidence. Every check prints what it actually saw.
 *
 *   admin adds an accommodation -> photos -> submit -> staff approve -> live on www
 *   -> tenant applies (identity shared) -> landlord sees + reveals + accepts
 *   -> tenant reports a maintenance issue -> provider works it
 *   -> chat conversation -> notifications -> billing
 */
const { request, sendFile, signIn, check, counts } = require('./http');
const { Pool } = require(require('path').join(__dirname, '..', '..', 'services', 'portal', 'node_modules', 'pg'));

const MARK = Date.now();
const pool = new Pool({
  host: '127.0.0.1', port: 5433, database: 'accofinder',
  user: 'acco_service', password: 'acco_service_dev', max: 2,
});
/** One database per service, exactly as deployed — money lives in acco_payments. */
const payPool = new Pool({
  host: '127.0.0.1', port: 5433, database: 'acco_payments',
  user: 'acco_service', password: 'acco_service_dev', max: 2,
});

const WEB = 'www.accofinder.localhost';
const PORTAL = 'portal.accofinder.localhost';
const STAFF = 'staff.accofinder.localhost';
const PROVIDER = 'provider.accofinder.localhost';
const CHAT = 'chat.accofinder.localhost';
const NOTIFY = 'notify.accofinder.localhost';
const PAY = 'pay.accofinder.localhost';
const ACCOUNT = 'account.accofinder.localhost';

const get = (host, path, cookie) => request({ host, path, cookie });
const post = (host, path, body, cookie) => request({ host, path, method: 'POST', body, cookie, csrf: true, allowRedirect: true });
const postForm = (host, path, form, cookie) => request({ host, path, method: 'POST', form, cookie, allowRedirect: true });
const title = (text) => (/<title>([^<]*)<\/title>/.exec(text) || [, '(no title)'])[1].trim();
const heading = (text) => (/<h1[^>]*>([\s\S]*?)<\/h1>/.exec(text) || [, ''])[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

async function section(name) {
  console.log(`\n── ${name}`);
}

(async () => {
  // ================================================================ 1. every service answers
  await section('1. All eight services answer their health endpoint through the gateway');
  for (const [host, port] of [[WEB, 3020], [ACCOUNT, 8000], [PORTAL, 3100], [STAFF, 3200], [PROVIDER, 3300], [NOTIFY, 3400], [PAY, 3500], [CHAT, 4000]]) {
    const res = await get(host, '/api/health');
    let json = null;
    try { json = JSON.parse(res.text); } catch { /* not json */ }
    check(`${host.padEnd(32)} /api/health`, res.status === 200 && !!json,
      `${res.status} ${res.text.slice(0, 70).replace(/\s+/g, ' ')}`);
  }

  // DEPLOYMENT §6: /api/health is liveness, /api/ready is what an operator reads to see
  // whether the instance can actually do its job — so it must exist and answer JSON here.
  await section('1b. All eight services report readiness');
  for (const [host] of [[WEB], [ACCOUNT], [PORTAL], [STAFF], [PROVIDER], [NOTIFY], [PAY], [CHAT]]) {
    const res = await get(host, '/api/ready');
    let json = null;
    try { json = JSON.parse(res.text); } catch { /* not json */ }
    check(`${host.padEnd(32)} /api/ready`, res.status === 200 && json && ['ready', 'degraded'].includes(json.status),
      `${res.status} ${res.text.slice(0, 70).replace(/\s+/g, ' ')}`);
  }

  // ================================================================ 2. sign in every role
  await section('2. Staff, landlord, seeker and provider all sign in');
  const staffCookie = await signIn('staff@accofinder.local', 'Staff1234!');
  const llCookie = await signIn('landlord@accofinder.local', 'Landlord1234!');
  const skCookie = await signIn('seeker@accofinder.local', 'Seeker1234!');
  let pvCookie = '';
  try { pvCookie = await signIn('provider@accofinder.local', 'Provider1234!'); } catch (err) { console.log(`  provider sign-in: ${err.message.slice(0, 90)}`); }
  check('staff session cookie', /cf_session=/.test(staffCookie));
  check('landlord session cookie', /cf_session=/.test(llCookie));
  check('seeker session cookie', /cf_session=/.test(skCookie));
  check('provider session cookie', /cf_session=/.test(pvCookie));

  // ================================================================ 3. admin adds an accommodation
  await section('3. Admin adds an accommodation (staff.accofinder.com, on behalf of a member)');
  const form = await get(STAFF, '/accommodations/new', staffCookie);
  check('the form renders', form.status === 200 && /Add an accommodation/.test(form.text), `${form.status} "${title(form.text)}"`);
  check('member picker is filled from the identity service', /name="landlord_user_id"/.test(form.text) && /#6 ·/.test(form.text),
    `${(form.text.match(/<option value="\d+"/g) || []).length} options`);
  check('taxonomy comes from portal', /<optgroup label=/.test(form.text) && /name="amenities"/.test(form.text),
    `${(form.text.match(/<optgroup/g) || []).length} categories`);

  const accommodationName = `E2E garden flat ${MARK}`;
  const saved = await postForm(STAFF, '/accommodations', {
    landlord_user_id: '6',
    title: accommodationName,
    description: 'A quiet garden flat two minutes from the taxi rank, entered by staff through the internal listing API.',
    address: '8 Journey Street, Goodwood',
    city: 'Cape Town',
    type_id: String((await pool.query('SELECT id FROM listings.taxonomy_type ORDER BY id LIMIT 1')).rows[0].id),
    rooms: '1', bathrooms: '1', capacity: '2', area_sqm: '48',
    rent_zar: '7400', deposit_zar: '7400', period: 'month', min_lease_months: '12',
    available_from: '2026-10-01', lat: '-33.9316', lng: '18.4708',
    amenities: 'wifi',
  }, staffCookie);
  const photosHref = (/^\/accommodations\/(\d+)\/photos/.exec(saved.headers.location || '') || [])[0];
  const newId = (/(\d+)/.exec(photosHref || '') || [])[1];
  check('saving lands on the photos step', saved.status === 303 && !!newId,
    `${saved.status} -> ${saved.headers.location || title(saved.text)}`);
  if (!newId) throw new Error('no listing id from the staff form');

  const draftRow = (await pool.query('SELECT id, status, landlord_id, created_at FROM listings.listing WHERE id = $1', [newId])).rows[0];
  check('a real listings.listing row exists, owned by the member', draftRow && draftRow.status === 'draft' && String(draftRow.landlord_id) === '6',
    JSON.stringify(draftRow));

  const draftPage = await get(STAFF, `/accommodations/${newId}/photos`, staffCookie);
  check('the draft page shows what was entered', draftPage.status === 200 && new RegExp(accommodationName).test(draftPage.text),
    `${draftPage.status} photos=${(draftPage.text.match(/cf-photo-grid/g) || []).length}`);

  const submittedWithoutPhoto = await postForm(STAFF, `/accommodations/${newId}/submit`, {}, staffCookie);
  const backWithout = decodeURIComponent((/notice=([^&]*)/.exec(submittedWithoutPhoto.headers.location || '') || [])[1] || '');
  check('portal refuses to submit a photoless draft and says why', /missing at least one photo/.test(backWithout), backWithout);

  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000100000001008060000001ff3ff61'
    + '0000001d49444154789cedc1010d000000c2a0f74f6d0e3fa0f60000000000000000003e0001b8e5aea80000000049454e44ae426082', 'hex');
  const uploaded = await sendFile({
    host: STAFF, path: `/accommodations/${newId}/photos`, cookie: staffCookie,
    filename: `journey-${MARK}.png`, bytes: png,
  });
  check('the photo posts through staff to portal', uploaded.status < 400,
    `${uploaded.status} ${uploaded.text.slice(0, 90).replace(/\s+/g, ' ')}`);
  const photoRow = (await pool.query('SELECT path FROM listings.listing_photo WHERE listing_id = $1', [newId])).rows[0];
  const photoFile = require('fs').existsSync(require('path').join(__dirname, '..', '..', 'services', 'portal', 'storage', 'photos', (photoRow ? photoRow.path : '').split('/').pop()));
  check('photo row + file both exist in portal storage', !!photoRow && photoFile, photoRow && photoRow.path);

  const submitNow = await postForm(STAFF, `/accommodations/${newId}/submit`, {}, staffCookie);
  const submitNotice = decodeURIComponent((/notice=([^&]*)/.exec(submitNow.headers.location || '') || [])[1] || '');
  const nowSubmitted = (await pool.query('SELECT status FROM listings.listing WHERE id = $1', [newId])).rows[0].status;
  check('staff submit moves it draft -> submitted', nowSubmitted === 'submitted', `${submitNotice} (db: ${nowSubmitted})`);

  // ================================================================ 4. moderation
  await section('4. Staff approves it in the review queue');
  const queue = await get(STAFF, '/review', staffCookie);
  check('the queue lists it', queue.status === 200 && new RegExp(accommodationName).test(queue.text), `${queue.status} ${title(queue.text)}`);
  const approved = await post(STAFF, `/api/review/${newId}`, { decision: 'approve', reason: 'Verified by the journey test' }, staffCookie);
  check('approve answers with the new status', approved.status === 200 && /"live"/.test(approved.text),
    `${approved.status} ${approved.text.slice(0, 140).replace(/\s+/g, ' ')}`);
  const liveRow = (await pool.query('SELECT status FROM listings.listing WHERE id = $1', [newId])).rows[0];
  const history = (await pool.query('SELECT from_status, to_status, by_user_id FROM listings.status_history WHERE listing_id = $1 ORDER BY id', [newId])).rows;
  check('the row is live with a full history trail', liveRow.status === 'live'
    && history.map((h) => `${h.from_status}>${h.to_status}`).join(' ') === 'draft>submitted submitted>live',
    `${liveRow.status} · ${history.map((h) => `${h.from_status}>${h.to_status} by ${h.by_user_id}`).join(', ')}`);
  const reviewLog = (await pool.query('SELECT decision FROM staff.review_log WHERE listing_id = $1 ORDER BY id DESC LIMIT 1', [newId])).rows[0];
  check('staff kept its own audit row', !!reviewLog && reviewLog.decision === 'approve', JSON.stringify(reviewLog));

  // ================================================================ 5. public site
  await section('5. The accommodation is public on www.accofinder.com');
  const anon = await get(WEB, `/listing/${newId}`);
  check('an anonymous visitor can open it', anon.status === 200 && new RegExp(accommodationName).test(anon.text),
    `${anon.status} "${heading(anon.text).slice(0, 46)}"`);
  const browse = await get(WEB, `/search?city=${encodeURIComponent('Cape Town')}`);
  check('it appears in browse', browse.status === 200 && new RegExp(accommodationName).test(browse.text), `${browse.status}`);
  const apiList = await get(WEB, '/api/listings?status=live&limit=200');
  check('the public API lists it', apiList.status === 200 && apiList.text.includes(accommodationName), `${apiList.status}`);
  const mediaUrl = `http://127.0.0.1:80/media/photos/${(photoRow.path || '').split('/').pop()}`;
  const media = await request({ host: PORTAL, path: `/${(photoRow.path || '').replace('photos/', 'media/photos/')}` });
  check('the photo is served over HTTP', media.status === 200 && media.headers['content-type'].startsWith('image'),
    `${media.status} ${media.headers['content-type']} (${mediaUrl})`);

  // ================================================================ 6. a tenant applies
  await section('6. A tenant applies (identity shared with the landlord)');
  const apply = await post(WEB, `/api/listings/${newId}/apply`, {
    message: 'Working nearby, quiet, non-smoker. Happy to start on the 1st.',
    move_in_date: '2026-10-01', occupants: '2', monthly_income: '21000', employment: 'Contract',
  }, skCookie);
  let applyJson = null;
  try { applyJson = JSON.parse(apply.text); } catch { /* html */ }
  const applicationId = applyJson && (applyJson.application && applyJson.application.id || applyJson.id);
  check('the apply posts and returns 201', apply.status === 201 && !!applicationId,
    `${apply.status} ${apply.text.slice(0, 120).replace(/\s+/g, ' ')}`);
  const appRow = (await pool.query(
    `SELECT id, status, disclosure_token IS NOT NULL AS shared FROM applications.application WHERE listing_id = $1 AND applicant_id = 7`,
    [newId])).rows[0];
  check('the application row is pending and carries only a share token', !!appRow && appRow.status === 'pending' && appRow.shared === true,
    JSON.stringify(appRow));
  const dup = await post(WEB, `/api/listings/${newId}/apply`, {
    message: 'Working nearby, quiet, non-smoker. Happy to start on the 1st.',
    move_in_date: '2026-10-01', occupants: '2', monthly_income: '21000', employment: 'Contract',
  }, skCookie);
  check('applying twice is refused', dup.status === 409, `${dup.status} ${dup.text.slice(0, 80).replace(/\s+/g, ' ')}`);

  // ================================================================ 7. the landlord decides
  await section('7. The landlord sees the application and reveals the tenant identity');
  const appsPage = await get(PORTAL, '/applications', llCookie);
  check('it shows on the landlord portal', appsPage.status === 200 && /E2E garden flat|Journey Street|Seeker/i.test(appsPage.text),
    `${appsPage.status} "${title(appsPage.text)}"`);
  const identity = await get(PORTAL, `/api/applications/${appRow.id}/identity`, llCookie);
  let idJson = null;
  try { idJson = JSON.parse(identity.text); } catch { /* html */ }
  check('the shared profile is readable by the landlord', identity.status === 200 && idJson && idJson.available === true
    && !!(idJson.tenant && (idJson.tenant.id_number || idJson.tenant.names)),
    `${identity.status} ${identity.text.slice(0, 150).replace(/\s+/g, ' ')}`);
  const stranger = await get(PORTAL, `/api/applications/${appRow.id}/identity`, pvCookie || skCookie);
  check('another member cannot read it', stranger.status === 404 || stranger.status === 403, `${stranger.status}`);

  const decide = await post(PORTAL, `/applications/${appRow.id}/decision`, { decision: 'accept', note: 'Welcome' }, llCookie);
  const afterDecide = (await pool.query('SELECT status FROM applications.application WHERE id = $1', [appRow.id])).rows[0].status;
  check('the landlord accepts', afterDecide === 'accepted', `${decide.status} -> db ${afterDecide}`);

  // ================================================================ 8. maintenance
  await section('8. The tenant reports a maintenance problem');
  const home = await get(WEB, '/', skCookie);
  check('the report composer is on the tenant home page', home.status === 200 && /cf-composer/.test(home.text),
    `${home.status} ${title(home.text)}`);
  const issue = await post(WEB, '/api/issues', {
    title: `Geyser is cold ${MARK}`,
    description: 'No hot water since Monday morning.',
    urgency: 'emergency',
    listing_id: String(newId),
  }, skCookie);
  let issueJson = null;
  try { issueJson = JSON.parse(issue.text); } catch { /* html */ }
  const requestId = issueJson && (issueJson.request && issueJson.request.id || issueJson.id);
  check('the request reaches the maintenance service', issue.status === 201 && !!requestId,
    `${issue.status} ${issue.text.slice(0, 130).replace(/\s+/g, ' ')}`);
  const reqRow = (await pool.query(
    `SELECT id, status, tenant_id, listing_id, provider_id FROM maintenance.service_request WHERE id = $1`,
    [requestId])).rows[0];
  check('a service_request row exists with tenant + listing', !!reqRow && String(reqRow.tenant_id) === '7'
    && String(reqRow.listing_id) === String(newId) && reqRow.status === 'pending', JSON.stringify(reqRow));

  const strangerAssign = await post(PORTAL, `/maintenance/${reqRow.id}/assign`, { provider_id: '22' }, skCookie);
  check('a tenant cannot assign their own repair', strangerAssign.status >= 400 && strangerAssign.status !== 500,
    `${strangerAssign.status}`);

  const llApprove = await post(PORTAL, `/maintenance/${reqRow.id}/decide`, { decision: 'approve' }, llCookie);
  const afterApprove = (await pool.query('SELECT status FROM maintenance.service_request WHERE id = $1', [reqRow.id])).rows[0];
  check('the landlord approves the request', llApprove.status < 400 && afterApprove.status === 'approved',
    `${llApprove.status} db: ${afterApprove && afterApprove.status}`);

  const assignee = (await pool.query(
    `SELECT p.user_id, u.email FROM maintenance.provider_profile p
       JOIN account.users u ON u.id = p.user_id
      WHERE u.email = 'provider@accofinder.local' LIMIT 1`)).rows[0];
  const llAssign = await post(PORTAL, `/maintenance/${reqRow.id}/assign`, { provider_id: String(assignee.user_id) }, llCookie);
  const afterAssign = (await pool.query(
    `SELECT status, provider_id FROM maintenance.service_request WHERE id = $1`, [reqRow.id])).rows[0];
  check('the landlord assigns a provider from the portal', llAssign.status < 400
    && afterAssign.status === 'assigned' && String(afterAssign.provider_id) === String(assignee.user_id),
    `${llAssign.status} db: ${JSON.stringify(afterAssign)} (provider ${assignee.user_id})`);

  const desk = await get(PORTAL, '/maintenance', llCookie);
  check('the landlord desk shows the assigned job', desk.status === 200 && new RegExp(`request-id="${reqRow.id}"`).test(desk.text),
    `${desk.status}`);

  // ================================================================ 9. provider works it
  await section('9. The provider portal shows and works the job');
  const jobs = await get(PROVIDER, '/jobs', pvCookie);
  check('the provider sees the job list', jobs.status === 200, `${jobs.status} "${title(jobs.text)}"`);
  const jobJson = await get(PROVIDER, '/api/jobs?state=open', pvCookie);
  check('the jobs API answers', jobJson.status === 200 && jobJson.text.includes(String(reqRow.id)),
    `${jobJson.status} ${jobJson.text.slice(0, 90).replace(/\s+/g, ' ')}`);
  const start = await post(PROVIDER, `/api/jobs/${reqRow.id}/accept`, { quote_zar: '850' }, pvCookie);
  const afterStart = (await pool.query('SELECT status FROM maintenance.service_request WHERE id = $1', [reqRow.id])).rows[0];
  check('the provider accepts the assignment', start.status < 400 && afterStart.status === 'in_progress',
    `${start.status} db: ${afterStart && afterStart.status}`);
  const done = await post(PROVIDER, `/api/jobs/${reqRow.id}/complete`, {
    completion_notes: 'Replaced the geyser element and tested the hot water at the tap.',
  }, pvCookie);
  check('the provider completes it', done.status < 400, `${done.status} ${done.text.slice(0, 110).replace(/\s+/g, ' ')}`);
  const reqAfter = (await pool.query('SELECT status FROM maintenance.service_request WHERE id = $1', [reqRow.id])).rows[0].status;
  check('the request moved on the state machine', reqAfter === 'completed', `db status: ${reqAfter}`);

  const closed = await post(PORTAL, `/maintenance/${reqRow.id}/decide`, { decision: 'confirm', rating: '5' }, llCookie);
  const afterConfirm = (await pool.query('SELECT status, rating FROM maintenance.service_request WHERE id = $1', [reqRow.id])).rows[0];
  check('the landlord confirms and rates the work', closed.status < 400 && afterConfirm.status === 'confirmed'
    && String(afterConfirm.rating) === '5', `${closed.status} db: ${JSON.stringify(afterConfirm)}`);

  // ================================================================ 10. chat
  await section('10. Chat opens between landlord and tenant');
  const chatStart = await post(PORTAL, `/applications/${appRow.id}/chat`, { message: 'Hi — when can you collect the keys?' }, llCookie);
  const chatLocation = chatStart.headers.location || '';
  check('the portal opens a conversation', chatStart.status < 400 && /conversation|messages|chat/.test(chatLocation + chatStart.text),
    `${chatStart.status} -> ${chatLocation.slice(0, 80)}`);
  const convRow = (await pool.query(
    `SELECT id, listing_id FROM chat.conversation ORDER BY id DESC LIMIT 1`)).rows[0];
  check('the conversation exists in chat storage', !!convRow, JSON.stringify(convRow));
  const chatPage = await get(CHAT, convRow ? `/conversation/${convRow.id}` : '/', skCookie);
  check('chat serves that conversation page', chatPage.status === 200, `${chatPage.status} "${title(chatPage.text)}"`);
  const convList = await get(CHAT, '/api/conversations', skCookie);
  check('the seeker sees it in their list', convList.status === 200 && String(convRow ? convRow.id : 'x').length > 0
    && convList.text.includes(String(convRow.id)), `${convList.status}`);

  // ================================================================ 11. notifications
  await section('11. Notifications are recorded for the people involved');
  const bell = await get(WEB, '/api/notifications', llCookie);
  check('the bell endpoint answers for the landlord', bell.status === 200, `${bell.status} ${bell.text.slice(0, 90).replace(/\s+/g, ' ')}`);
  const outbox = (await pool.query(
    `SELECT type, count(*)::int AS n FROM platform.events WHERE id > (SELECT max(id) - 60 FROM platform.events) GROUP BY type ORDER BY n DESC`)).rows;
  check('domain events were published', outbox.length > 0, outbox.map((r) => `${r.type}×${r.n}`).join(', '));
  const notifyInbox = await get(NOTIFY, '/api/mine/inbox', llCookie);
  check('the notification engine has an inbox for the landlord', notifyInbox.status === 200,
    `${notifyInbox.status} ${notifyInbox.text.slice(0, 90).replace(/\s+/g, ' ')}`);

  // ================================================================ 12. billing
  await section('12. Billing works for the landlord');
  const billing = await get(PAY, '/', llCookie);
  check('the billing page renders', billing.status === 200, `${billing.status} "${title(billing.text)}"`);
  const plans = await get(PAY, '/api/plans', llCookie);
  check('plans are listed', plans.status === 200 && /"code"/.test(plans.text), `${plans.status} ${plans.text.slice(0, 80).replace(/\s+/g, ' ')}`);
  const planList = JSON.parse(plans.text).plans || [];
  const paid = planList.filter((row) => Number(row.amount_zar) > 0).sort((a, b) => a.amount_zar - b.amount_zar)[0];
  const free = planList.filter((row) => !Number(row.amount_zar))[0];
  if (free) {
    const zero = await post(PAY, '/api/mine/checkout', { kind: 'plan', plan_code: free.code }, llCookie);
    check('a zero-priced plan is refused rather than charged', zero.status === 409, `${zero.status} ${zero.text.slice(0, 100).replace(/\s+/g, ' ')}`);
  }
  const charge = await post(PAY, '/api/mine/checkout', { kind: 'plan', plan_code: paid.code }, llCookie);
  let chargeJson = null;
  try { chargeJson = JSON.parse(charge.text); } catch { /* html */ }
  check('a charge can be started', charge.status === 201 && !!chargeJson && !!chargeJson.charge.id,
    `${charge.status} ${charge.text.slice(0, 140).replace(/\s+/g, ' ')}`);
  const payRow = (await payPool.query('SELECT id, status, amount_zar, kind FROM payments.charge ORDER BY id DESC LIMIT 1')).rows[0];
  check('the charge is in the payments database', !!payRow && String(payRow.id) === String(chargeJson.charge.id),
    JSON.stringify(payRow));
  const paidPage = await get(PAY, `/invoices/${payRow.id}`, llCookie);
  check('the landlord can open the invoice', paidPage.status === 200, `${paidPage.status} "${title(paidPage.text)}"`);

  // ================================================================ 13. housekeeping + guards
  await section('13. Access rules hold on the way out');
  const anonStaff = await get(STAFF, '/accommodations/new');
  check('an anonymous visitor cannot reach the staff form', anonStaff.status === 302, `${anonStaff.status} -> ${anonStaff.headers.location}`);
  const llOnStaff = await get(STAFF, '/api/dashboard', llCookie);
  check('a landlord cannot use the staff API', llOnStaff.status === 401 || llOnStaff.status === 403, `${llOnStaff.status}`);
  const skOnPortal = await get(PORTAL, '/applications', skCookie);
  check('a seeker cannot use the landlord portal', skOnPortal.status === 302 || skOnPortal.status === 403 || skOnPortal.status === 401,
    `${skOnPortal.status}`);
  const noToken = await request({ host: PORTAL, path: '/internal/listings' });
  check('portal internal API still needs the token', noToken.status === 403, `${noToken.status}`);

  const { pass, fail } = counts();
  console.log(`\n════════ ${pass} passed, ${fail} failed ════════`);
  console.log(`artefacts of this run: listing ${newId}, application ${appRow && appRow.id}, request ${reqRow && reqRow.id}, conversation ${convRow && convRow.id}`);
  await Promise.all([pool.end(), payPool.end()]);
  process.exit(fail ? 1 : 0);
})().catch(async (err) => {
  console.error(`\nJOURNEY STOPPED: ${err.message}`);
  const { pass, fail } = counts();
  console.log(`${pass} passed before the stop, ${fail} failed`);
  await Promise.all([pool.end(), payPool.end()]);
  process.exit(1);
});
