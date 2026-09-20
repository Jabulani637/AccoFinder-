'use strict';
/**
 * The apply gate, proven the way a member hits it: an unfilled profile is refused on the
 * listing page, on the JSON endpoint and on the no-JS form; the same apply goes through the
 * moment the missing answers are saved.
 *
 * Every mutation goes through the member's own account APIs — the account schema is not
 * grantable to this process and stays that way — and everything is written back in a finally
 * block, because seeker 7 is a live record the other suites read.
 */
const path = require('path');
const { request, signIn, check, counts } = require('./http');
const { Pool } = require(path.join(__dirname, '..', '..', 'services', 'portal', 'node_modules', 'pg'));

const WEB = 'www.accofinder.localhost';
const ACCOUNT = 'account.accofinder.localhost';
const pool = new Pool({
  host: '127.0.0.1', port: 5433, database: 'accofinder',
  user: 'acco_service', password: 'acco_service_dev', max: 2,
});

const get = (host, p, cookie) => request({ host, path: p, cookie });
const post = (host, p, body, cookie) => request({ host, path: p, method: 'POST', body, cookie, csrf: true, allowRedirect: true });
const postForm = (host, p, form, cookie) => request({ host, path: p, method: 'POST', form, cookie, allowRedirect: true });

/** Set once the probe has read seeker 7's saved answers, so an abort cannot leave them blanked. */
let restoreFn = null;

(async () => {
  const cookie = await signIn('seeker@accofinder.local', 'Seeker1234!');

  const applied = (await pool.query('SELECT listing_id FROM applications.application WHERE applicant_id = 7')).rows.map((r) => r.listing_id);
  const cand = (await pool.query(
    `SELECT id, title FROM listings.listing WHERE status = 'live' AND id <> ALL($1::int[]) ORDER BY id LIMIT 1`, [applied],
  )).rows[0];
  if (!cand) { console.log('NO FRESH LIVE LISTING TO TEST AGAINST'); await pool.end(); process.exit(1); }
  console.log(`listing ${cand.id} — ${cand.title}`);

  const snapshot = async () => {
    const tenant = JSON.parse((await get(ACCOUNT, '/api/tenant-profile', cookie)).text);
    const card = JSON.parse((await get(ACCOUNT, '/api/profile', cookie)).text);
    return { tenant: tenant.tenant, readiness: tenant.readiness, card };
  };
  /** /api/profile answers {user, profile} but takes a flat full_name/city/about body. */
  const cardBody = (card, about) => ({ full_name: card.user.full_name, city: card.profile.city, about });

  const before = await snapshot();
  const restore = async () => {
    await post(ACCOUNT, '/api/tenant-profile', { ...before.tenant, id_number: '' }, cookie).catch(() => {});
    await post(ACCOUNT, '/api/profile', cardBody(before.card, before.card.profile.about), cookie).catch(() => {});
  };
  restoreFn = restore;

  try {
    check('the saved profile passes the gate', before.readiness.percent === 100, JSON.stringify(before.readiness));

    // ---- 1. take two required answers away, through the member's own form
    const emptied = await post(ACCOUNT, '/api/tenant-profile', { ...before.tenant, id_number: '', kin_phone: '' }, cookie);
    check('the profile save accepts a blank next-of-kin phone', emptied.status === 200, `${emptied.status} ${emptied.text.slice(0, 60)}`);
    const cardEmptied = await post(ACCOUNT, '/api/profile', cardBody(before.card, ''), cookie);
    check('the public-card save accepts a blank biography', cardEmptied.status === 200, `${cardEmptied.status} ${cardEmptied.text.slice(0, 120)}`);

    const now = await snapshot();
    check('the meter drops and names both fields', now.readiness.percent < 100
      && now.readiness.missing.includes('kin_phone') && now.readiness.missing.includes('about'),
      JSON.stringify(now.readiness));

  const noLikes = await post(ACCOUNT, '/api/tenant-profile',
    { ...before.tenant, id_number: '', kin_phone: '', bank_branch_code: '', likes: '' }, cookie);
  let noLikesOut = null;
  try { noLikesOut = JSON.parse(noLikes.text); } catch { /* html */ }
  check('an optional answer left blank is not held against you', noLikes.status === 200
    && (noLikesOut.readiness.missing || []).join(',') === now.readiness.missing.join(','),
    JSON.stringify(noLikesOut && noLikesOut.readiness.missing));

    // ---- 2. the listing page refuses before a button is even offered
    const page = await get(WEB, `/listing/${cand.id}`, cookie);
    check('the listing page shows the blocked apply card',
      page.status === 200 && /Finish your profile before you apply/.test(page.text), `${page.status}`);
    const listed = (page.text.match(/<li>([^<]*)<\/li>/g) || []).join(' ');
    check('the card names the gaps in plain words', /Next-of-kin phone/.test(listed) && /a few lines about you/.test(listed), listed.slice(0, 200));
    check('the card links to the profile', /href="\/profile"/.test(page.text));
    check('the apply form is not rendered', !/data-cf-apply/.test(page.text));

    // ---- 3. both apply endpoints refuse, and nothing is filed
    const applyBody = {
      message: 'Working in the area, quiet, non-smoker, and ready to move in on the 1st.',
      move_in_date: '2026-11-01', occupants: '1', monthly_income: '21000', employment: 'Contract',
    };
    const refused = await post(WEB, `/api/listings/${cand.id}/apply`, applyBody, cookie);
    let json = null;
    try { json = JSON.parse(refused.text); } catch { /* html */ }
    const err = json && json.error;
    check('the JSON apply answers 409 profile_incomplete', refused.status === 409 && !!err && err.code === 'profile_incomplete',
      `${refused.status} ${refused.text.slice(0, 150).replace(/\s+/g, ' ')}`);
    check('the refusal carries the missing slugs', !!err && (err.details.missing || []).includes('kin_phone'),
      JSON.stringify(err && err.details && err.details.missing));
    check('the refusal carries labels and a way out', !!err && (err.details.missing_labels || []).join(' ').includes('Next-of-kin phone')
      && err.details.profile_url === '/profile', JSON.stringify(err && err.details && err.details.missing_labels));
    const filed = await pool.query('SELECT id FROM applications.application WHERE listing_id = $1 AND applicant_id = 7', [cand.id]);
    check('no application row was written', filed.rows.length === 0, `${filed.rows.length} rows`);

    const formRefused = await postForm(WEB, `/listing/${cand.id}/apply`, applyBody, cookie);
    const lands = (formRefused.headers.location || '').split('?')[0];
    const landingPage = await get(WEB, lands || '/profile', cookie);
    check('the no-JS fallback redirects to the profile, naming the gaps',
      formRefused.status === 302 && /\/profile/.test(lands) && /Still needed/.test(landingPage.text),
      `${formRefused.status} ${lands} :: ${(landingPage.text.match(/Your profile is not ready[^<]*/) || ['no flash rendered'])[0]}`);

    // ---- 4. fill the answers back in and the same apply goes through
    const restored = await post(ACCOUNT, '/api/tenant-profile', { ...before.tenant, id_number: '' }, cookie);
    check('the phone is saved again', restored.status === 200, `${restored.status} ${restored.text.slice(0, 60)}`);
    await post(ACCOUNT, '/api/profile', cardBody(before.card, before.card.profile.about), cookie);
    const ready = await snapshot();
    check('the meter reads 100 again', ready.readiness.percent === 100 && ready.readiness.missing.length === 0, JSON.stringify(ready.readiness));
    check('the biography survived the round trip', ready.card.profile.about === before.card.profile.about,
      JSON.stringify(ready.card.profile.about));
    check('the ID number survived the blank re-save', ready.tenant.id_number_tail === before.tenant.id_number_tail,
      `${before.tenant.id_number_tail} -> ${ready.tenant.id_number_tail}`);

    const openPage = await get(WEB, `/listing/${cand.id}`, cookie);
    check('the apply form is back', openPage.status === 200 && /data-cf-apply/.test(openPage.text)
      && !/Finish your profile before you apply/.test(openPage.text), `${openPage.status}`);

    const accepted = await post(WEB, `/api/listings/${cand.id}/apply`, applyBody, cookie);
    let ok = null;
    try { ok = JSON.parse(accepted.text); } catch { /* html */ }
    check('the same apply now returns 201', accepted.status === 201 && !!ok.application,
      `${accepted.status} ${accepted.text.slice(0, 130).replace(/\s+/g, ' ')}`);

    const row = (await pool.query(
      'SELECT id, status, disclosure_token IS NOT NULL AS shared FROM applications.application WHERE listing_id = $1 AND applicant_id = 7', [cand.id],
    )).rows[0];
    check('the application is on file and carries only a share token',
      !!row && row.status === 'pending' && row.shared === true, JSON.stringify(row));

    if (row) {
      const withdrawn = await post(WEB, `/api/applications/${row.id}/withdraw`, {}, cookie);
      check('clean-up: the test application is withdrawn', withdrawn.status === 200, `${withdrawn.status} ${withdrawn.text.slice(0, 80)}`);
      const removed = await pool.query('DELETE FROM applications.application WHERE id = $1', [row.id]);
      console.log(`removed this run's application ${row.id} (${removed.rowCount} row) so the next run has a fresh listing`);
    }
  } finally {
    await restore();
    const after = await snapshot().catch(() => null);
    console.log(after ? `restored: ${after.readiness.percent}% ready` : 'restored: could not re-read the profile');
  }

  const c = counts();
  console.log(`\n${c.pass} passed, ${c.fail} failed`);
  await pool.end();
  process.exit(c.fail ? 1 : 0);
})().catch(async (e) => {
  console.error('PROBE ERROR', e);
  if (restoreFn) await restoreFn().catch(() => {});
  try { await pool.end(); } catch { /* already closed */ }
  process.exit(1);
});
