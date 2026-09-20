'use strict';
/**
 * Whole-surface page sweep: every HTML route of every AccoFinder UI, loaded as a
 * signed-in member of the role that owns it, with ids taken from live API reads so
 * detail pages are exercised against real rows. A page is broken if it answers 4xx/5xx.
 */
const { request, signIn, check, counts } = require('./http');

const ROLES = {
  seeker: ['seeker@accofinder.local', 'Seeker1234!'],
  landlord: ['landlord@accofinder.local', 'Landlord1234!'],
  staff: ['staff@accofinder.local', 'Staff1234!'],
  provider: ['provider@accofinder.local', 'Provider1234!'],
};

const APPS = {
  web: ['www.accofinder.localhost', 'seeker'],
  chat: ['chat.accofinder.localhost', 'seeker'],
  notify: ['notify.accofinder.localhost', 'seeker'],
  notifyOwner: ['notify.accofinder.localhost', 'landlord'],
  portal: ['portal.accofinder.localhost', 'landlord'],
  payments: ['pay.accofinder.localhost', 'landlord'],
  staff: ['staff.accofinder.localhost', 'staff'],
  provider: ['provider.accofinder.localhost', 'provider'],
};

/** First id a JSON payload exposes under any of these keys (list or single object). */
function firstId(json, keys = ['id']) {
  const seen = [];
  const walk = (node, depth = 0) => {
    if (depth > 4 || node === null || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const item of node) walk(item, depth + 1); return; }
    for (const key of keys) if (keys && /^\d+$/.test(String(node[key] ?? ''))) seen.push(String(node[key]));
    if (seen.length) return;
    for (const value of Object.values(node)) walk(value, depth + 1);
  };
  walk(json);
  return seen[0] || '';
}

(async () => {
  const cookie = {};
  for (const [role, [email, password]] of Object.entries(ROLES)) {
    try { cookie[role] = await signIn(email, password); } catch (err) { check(`sign-in ${role}`, false, err.message.slice(0, 80)); }
  }
  const host = (app) => APPS[app][0];
  const get = async (app, path) => request({ host: host(app), path, cookie: cookie[APPS[app][1]] });
  const json = async (app, path) => {
    try { return JSON.parse((await get(app, path)).text); } catch { return null; }
  };

  // --- ids for the detail routes, from the APIs that own them ----------------
  const live = await json('web', '/api/listings?status=live&limit=5');
  const listingId = firstId(live, ['id']);
  const seekerApps = await json('web', '/api/applications');
  const seekerAppId = firstId(seekerApps, ['application_id', 'id']);
  const mine = await json('portal', '/api/listings/mine');
  const myListingId = firstId(mine, ['id']);
  const convs = await json('chat', '/api/conversations');
  const convId = firstId(convs, ['conversation_id', 'id']);
  const jobs = (await json('provider', '/api/jobs'))
    || (await json('provider', '/api/jobs?state=active'))
    || (await json('provider', '/api/jobs?state=done'));
  const jobId = firstId(jobs, ['id', 'request_id'])
    || firstId(await json('provider', '/api/jobs?state=done'), ['id', 'request_id']);
  const charges = await json('payments', '/api/mine/charges');
  const chargeId = firstId(charges, ['id', 'invoice_id']);
  const queue = await json('staff', '/api/review-queue');
  const reviewId = firstId(queue, ['id', 'listing_id']);
  const users = await json('staff', '/api/users?role=landlord');
  const userId = firstId(users, ['id']);

  const pages = {
    web: ['/', '/search', '/search/latest', '/profile', '/location', '/messages',
      '/applications', `/applications/${seekerAppId}`, `/applications/${seekerAppId}/conversation`,
      `/listing/${listingId}`, `/listing/${listingId}/report`, `/listing/${listingId}/message`],
    chat: ['/', '/messages', `/conversation/${convId}`],
    notify: ['/', ['/settings', 403]],
    notifyOwner: ['/settings', '/usage'],
    portal: ['/', '/listings', '/listings/new', '/applications', '/maintenance', '/providers',
      `/listings/${myListingId}/edit`, `/listings/${myListingId}/photos`],
    payments: ['/', `/invoices/${chargeId}`],
    staff: ['/', '/review', '/listings', '/listings?status=live', '/users', '/users?role=landlord&q=a',
      '/providers', '/providers?verification=pending', '/maintenance', '/audit', '/accommodations/new',
      `/review/${reviewId}`, `/users/${userId}`],
    provider: ['/', '/jobs', '/jobs?state=open', '/profile', '/directory', '/ratings', `/jobs/${jobId}`],
  };

  for (const [app, list] of Object.entries(pages)) {
    for (const entry of list) {
      const [path, wanted] = Array.isArray(entry) ? entry : [entry, 0];
      const label = `${app.padEnd(11)} ${path.padEnd(36)}`;
      if (/undefined|null/.test(path)) { check(label, false, 'no id resolved for this route'); continue; }
      const res = await get(app, path);
      if (wanted) {
        check(label, res.status === wanted, `${res.status}${res.status === wanted ? ' (expected)' : ''}`);
        continue;
      }
      const crashed = res.status >= 500;
      check(label, res.status < 400,
        `${res.status}${crashed ? ' ' + res.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 180) : ''}`);
    }
  }

  // --- the staff maintenance tabs must actually filter (§8.2 ignores unknown statuses)
  const TAB = { open: ['pending', 'approved'], assigned: ['assigned'], in_progress: ['in_progress'], confirmed: ['confirmed'], cancelled: ['cancelled'] };
  for (const [tab, allowed] of Object.entries(TAB)) {
    const out = await json('staff', `/api/maintenance?status=${tab}`);
    const rows = (out && out.maintenance) || (out && out.rows) || [];
    const wrong = rows.filter((row) => !allowed.includes(row.status)).map((row) => row.status);
    check(`staff tab ${tab.padEnd(12)} filters`, !!out && out.ok === true && wrong.length === 0,
      `${rows.length} row(s)${wrong.length ? ' — unexpected ' + wrong.join(',') : ''}`);
  }

  const out = counts();
  console.log(`\n${out.pass} ok, ${out.fail} broken  (ids: listing ${listingId || '-'}, my listing ${myListingId || '-'}, app ${seekerAppId || '-'}, conv ${convId || '-'}, job ${jobId || '-'}, charge ${chargeId || '-'}, review ${reviewId || '-'}, user ${userId || '-'})`);
})().catch((err) => { console.error('crashed:', err.message); process.exitCode = 2; });
