'use strict';
/**
 * Dev fixture: the answers a landlord reads, entered the way a member enters them.
 *
 * account.tenant_profiles is not grantable to any other process (by design), so this
 * goes through POST /api/tenant-profile with the member's own cookie and services/account
 * seals the account number. Safe to re-run: a blank number means "keep what is stored".
 *
 *   node scripts/e2e/seed-tenant-answers.js [email] [password]
 */
const { request, signIn } = require('./http');

const ACCOUNT = 'account.accofinder.localhost';
const ANSWERS = {
  bank_name: 'Capitec', bank_account: '1572348891', bank_branch_code: '470010',
  likes: 'I work from home two days a week and keep to quiet hours. I would like a place with a small garden — I walk my sister\u2019s dog on Sundays.',
};

(async () => {
  const email = process.argv[2] || 'seeker@accofinder.local';
  const password = process.argv[3] || 'Seeker1234!';
  const cookie = await signIn(email, password);
  const current = JSON.parse((await request({ host: ACCOUNT, path: '/api/tenant-profile', cookie })).text);
  const res = await request({
    host: ACCOUNT, path: '/api/tenant-profile', method: 'POST', cookie, csrf: true,
    body: { ...current.tenant, id_number: '', ...ANSWERS },
  });
  const out = JSON.parse(res.text);
  const t = out.tenant || {};
  console.log(res.status, JSON.stringify(out.readiness || out.error));
  console.log('bank:', t.bank_name, t.bank_account_masked, '| typed again?', JSON.stringify(t.bank_account));
  console.log('likes:', JSON.stringify(t.likes));

  // A second save without the number must not erase it.
  const again = await request({
    host: ACCOUNT, path: '/api/tenant-profile', method: 'POST', cookie, csrf: true,
    body: { ...(out.tenant || {}), id_number: '', bank_account: '' },
  });
  const kept = JSON.parse(again.text).tenant || {};
  console.log('re-saved blank:', again.status, kept.bank_name, kept.bank_account_masked, '| likes kept?', kept.likes === t.likes);
  process.exit(again.status === 200 && kept.bank_account_masked === t.bank_account_masked && kept.likes === t.likes ? 0 : 1);
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
