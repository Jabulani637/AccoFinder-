'use strict'
/**
 * The other half of the encrypted banking: does the number reach the one landlord the
 * applicant applied to, and nobody else's screen?
 *
 * A share freezes the profile as it read at apply time, so this probe files its own fresh
 * application against a listing landlord 6 owns, reads the reveal the way the portal does
 * (GET /applications?identity=<id>), then removes the row it created.
 */
const path = require('path');
const { request, signIn, check, counts } = require('./http');
const { Pool } = require(path.join(__dirname, '..', '..', 'services', 'portal', 'node_modules', 'pg'));

const WEB = 'www.accofinder.localhost';
const PORTAL = 'portal.accofinder.localhost';
const ACCOUNT = 'account.accofinder.localhost';
const BANK = '1572348891';
const BRANCH = '470010';

const pool = new Pool({
  host: '127.0.0.1', port: 5433, database: 'accofinder', user: 'acco_service', password: 'acco_service_dev', max: 1,
});

let cleanup = null;
const flatten = (s) => s.replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ');

(async () => {
  const seeker = await signIn('seeker@accofinder.local', 'Seeker1234!');
  const applied = (await pool.query('SELECT listing_id FROM applications.application WHERE applicant_id = 7')).rows
    .map((r) => r.listing_id);
  const target = (await pool.query(
    `SELECT id FROM listings.listing
      WHERE status = 'live' AND landlord_id = 6 AND id <> ALL($1::int[]) ORDER BY id LIMIT 1`, [applied],
  )).rows[0];
  if (!target) { console.log('NO FRESH LISTING OF OUR OWN LANDLORD TO APPLY TO'); await pool.end(); process.exit(1); }

  const filed = await request({
    host: WEB, path: `/api/listings/${target.id}/apply`, method: 'POST', cookie: seeker, csrf: true,
    body: {
      message: 'Proof run for the shared banking details.', move_in_date: '2026-11-01',
      occupants: '1', monthly_income: '21000', employment: 'Contract',
    },
  });
  check('the applicant files a fresh application', filed.status === 201, `${filed.status} ${filed.text.slice(0, 110).replace(/\s+/g, ' ')}`);

  const row = (await pool.query(
    'SELECT id, disclosure_token IS NOT NULL AS shared FROM applications.application WHERE listing_id = $1 AND applicant_id = 7',
    [target.id],
  )).rows[0];
  if (!row) { console.log('the application vanished before we could read it'); await pool.end(); process.exit(1); }
  check('the application carries a share token', row.shared === true, JSON.stringify(row));
  cleanup = async () => {
    await request({ host: WEB, path: `/api/applications/${row.id}/withdraw`, method: 'POST', cookie: seeker, csrf: true, body: {} }).catch(() => {});
    await pool.query('DELETE FROM applications.application WHERE id = $1', [row.id]).catch(() => {});
  };

  const ll = await signIn('landlord@accofinder.local', 'Landlord1234!');

  const page = await request({ host: PORTAL, path: `/applications?identity=${row.id}`, cookie: ll });
  const html = flatten(page.text);
  check('the landlord opens the rental details', page.status === 200 && /Rental details/.test(html), `${page.status}`);
  check('the bank is named', /<dt>Bank<\/dt><dd[^>]*>\s*Capitec/.test(html),
    (html.match(/<dt>Bank<\/dt>.{0,40}/) || [''])[0]);
  check('the account number is revealed to the landlord it was sent to', html.includes(BANK),
    html.includes(BANK) ? 'digits present' : 'digits missing');
  check('the branch code is there', html.includes(BRANCH));
  check('the ID number is revealed alongside it', /<dt>ID number<\/dt><dd[^>]*>\s*[0-9]/.test(html),
    (html.match(/<dt>ID number<\/dt>.{0,60}/) || [''])[0]);
  check('the optional lifestyle answer came across too', /<dt>What they like<\/dt><dd[^>]*>\s*I work from home/.test(html),
    (html.match(/<dt>What they like<\/dt>.{0,50}/) || [''])[0]);

  const api = await request({ host: PORTAL, path: `/api/applications/${row.id}/identity`, cookie: ll });
  let payload = null;
  try { payload = JSON.parse(api.text); } catch { /* html */ }
  const t = (payload && payload.tenant) || {};
  check('the identity API carries the same banking', api.status === 200 && t.bank_account === BANK && t.bank_name === 'Capitec'
    && t.bank_branch_code === BRANCH, JSON.stringify({ status: api.status, bank: t.bank_name, acct: t.bank_account }));
  check('the frozen copy keeps only the tail it needs to mask with',
    t.bank_account_tail === BANK.slice(-4) && String(t.id_number || '').length === 13,
    JSON.stringify({ bank_tail: t.bank_account_tail, id_len: String(t.id_number || '').length }));

  const bare = await request({ host: PORTAL, path: '/applications', cookie: ll });
  check('the plain applications list shows no digits', bare.status === 200 && !bare.text.includes(BANK),
    `${bare.status} ${bare.text.includes(BANK) ? 'leaked' : 'clean'}`);

  // ---- the browser's own path: www proxies this form, and a field it forgets would vanish quietly
  const via = (p, opts) => request({ host: WEB, path: p, cookie: seeker, ...opts });
  const stored = JSON.parse((await request({ host: ACCOUNT, path: '/api/tenant-profile', cookie: seeker })).text);
  const before = JSON.parse((await via('/api/tenant-profile')).text);
  check('www replies the same record, minus every secret', before.likes === stored.tenant.likes
    && before.bank_account === '' && before.id_number === '' && before.likes !== undefined,
    JSON.stringify({ likes: typeof before.likes, bank: before.bank_account }));
  const MARK = `${before.likes} [probe]`.slice(-90);
  const saved = await via('/api/tenant-profile', { method: 'POST', csrf: true, body: { ...before, likes: MARK } });
  const savedOut = JSON.parse(saved.text);
  check('www saves the optional answer and the mask survives it',
    saved.status === 200 && savedOut.likes === MARK
    && JSON.parse((await request({ host: ACCOUNT, path: '/api/tenant-profile', cookie: seeker })).text)
      .tenant.bank_account_masked === stored.tenant.bank_account_masked,
    JSON.stringify({ status: saved.status, likes: savedOut.likes }));
  await via('/api/tenant-profile', { method: 'POST', csrf: true, body: { ...savedOut, likes: before.likes } });
  const back = JSON.parse((await via('/api/tenant-profile')).text);
  check('the answer is back where it was', back.likes === before.likes, JSON.stringify(back.likes));

  const own = await request({ host: WEB, path: '/profile', cookie: seeker });
  check('the member sees the banking questions', own.status === 200 && /name="bank_account"/.test(own.text)
    && /name="bank_branch_code"/.test(own.text), `${own.status}`);
  check('the member sees a mask, never the digits', new RegExp('Stored: •+' + BANK.slice(-4)).test(own.text)
    && !own.text.includes(BANK),
    (own.text.match(/placeholder="Stored:[^"]*"/g) || []).join(' '));
  check('the lifestyle question is a textarea holding the answer',
    /<textarea[^>]*name="likes"[^>]*>\s*I work from home/.test(flatten(own.text)),
    (flatten(own.text).match(/<textarea[^>]*name="likes".{0,40}/) || [''])[0]);

  await cleanup();
  cleanup = null;
  console.log("removed this run's application so the next one is fresh again");

  const c = counts();
  console.log(`\n${c.pass} passed, ${c.fail} failed`);
  await pool.end();
  process.exit(c.fail ? 1 : 0);
})().catch(async (e) => {
  console.error('ERR', e.message);
  if (cleanup) await cleanup().catch(() => {});
  try { await pool.end(); } catch { /* already closed */ }
  process.exit(1);
});
