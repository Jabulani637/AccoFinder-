'use strict';
/**
 * One bell, three surfaces (task #39, CONTRACTS §9).
 *
 * The rule the user's own words set is that a notice is one notice: it must not be
 * unread on www and read on portal. So this probe writes three rows straight through
 * the engine — one aimed at a tenant, one at a landlord, one at a provider — and then
 * asks every surface for the same feed:
 *
 *   1. each surface's `/api/notifications` answers with the engine's rows, in the
 *      engine's order, with the engine's unread count;
 *   2. one stored path (`/applications`) lands on the host that showed it, so the
 *      bell never sends a landlord to the seeker site;
 *   3. marking read through the portal is a mark read everywhere, in one step;
 *   4. the surfaces hold no notification SQL of their own — asserted by reading the
 *      files, since a bell that queried `platform.events` would pass test 1 anyway.
 *
 * The rows it writes are deleted again at the end.
 */
const fs = require('fs');
const path = require('path');
const { request, signIn, check, counts } = require('./http');
const { Pool } = require(path.join(__dirname, '..', '..', 'services', 'portal', 'node_modules', 'pg'));

const ROOT = path.join(__dirname, '..', '..');
const WWW = 'www.accofinder.localhost';
/** The seeker site's own origin, as services/web/.env CF_PUBLIC_URL publishes it. */
const SITE = 'accofinder.localhost';
const PORTAL = 'portal.accofinder.localhost';
const PROVIDER = 'provider.accofinder.localhost';
const NOTIFY = 'notify.accofinder.localhost';
const SECRET = process.env.CF_INTERNAL_SECRET || 'acco-dev-secret-2026';
const MARK = `bell${Date.now()}`;
const MACHINE = { 'x-internal-token': SECRET, 'x-acting-service': 'bell-probe' };

/**
 * No service login may delete the engine's rows — `acco_service` holds INSERT/SELECT/
 * UPDATE only and `acco_owner` not even USAGE on schema `notify`. Removing this probe's
 * own rows therefore uses the provisioning login scripts/db-init.ps1 created them with.
 */
const pool = new Pool({
  host: '127.0.0.1', port: 5433, database: 'acco_notify', user: 'postgres', password: 'postgres', max: 1,
});

const json = (res) => { try { return JSON.parse(res.text); } catch { return null; } };
/** Prose may name the old table; code may not. Only the code is scanned. */
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const idList = (items) => (items || []).map((i) => String(i.id)).join(',');
const row = (items, id) => (items || []).find((i) => String(i.id) === String(id));

const feed = async (host, cookie, limit = 25) => {
  const res = await request({ host, path: `/api/notifications?limit=${limit}`, cookie });
  return { status: res.status, body: json(res) || {} };
};

/** Ask the engine for a row the way another service would. */
async function trigger(recipientUserId, title, link) {
  const res = await request({
    host: NOTIFY, method: 'POST', path: '/api/notify', headers: MACHINE,
    body: {
      recipient_user_id: recipientUserId, kind: 'bell.probe', title, link,
      body: `Probe row ${MARK} — the same engine row on every surface.`, channels: ['inapp'],
    },
  });
  const body = json(res) || {};
  const id = body.notification_id;
  return { status: res.status, id: id ? Number(id) : null, body };
}

(async () => {
  const [seeker, landlord, provider] = await Promise.all([
    signIn('seeker@accofinder.local', 'Seeker1234!'),
    signIn('landlord@accofinder.local', 'Landlord1234!'),
    signIn('provider@accofinder.local', 'Provider1234!'),
  ]);

  console.log(`\n— the engine takes three rows (${MARK})`);
  const asSeeker = await trigger(7, `${MARK} for the tenant`, '/applications');
  const asLandlord = await trigger(6, `${MARK} for the landlord`, '/applications');
  const asProvider = await trigger(22, `${MARK} for the provider`, '/jobs');
  check('the engine accepted all three triggers', [asSeeker, asLandlord, asProvider].every((r) => r.status === 201 && r.id),
    [asSeeker, asLandlord, asProvider].map((r) => `${r.status}:${r.id || '-'}`).join(' '));
  if (!asLandlord.id) throw new Error('no landlord row to follow — the engine refused the trigger');

  const engine = async (cookie) => {
    const res = await request({ host: NOTIFY, path: '/api/mine/inbox?limit=25', cookie });
    return json(res) || {};
  };

  console.log('\n— www, portal and provider all read that one feed');
  const engineLandlord = await engine(landlord);
  const engineSeeker = await engine(seeker);
  const engineProvider = await engine(provider);
  const webLandlord = await feed(WWW, landlord);
  const webSeeker = await feed(WWW, seeker);
  const portalFeed = await feed(PORTAL, landlord);
  const providerFeed = await feed(PROVIDER, provider);

  check('www shows the engine rows in the engine order',
    idList(webSeeker.body.items) === idList(engineSeeker.items) && idList(webLandlord.body.items) === idList(engineLandlord.items),
    `${(webSeeker.body.items || []).length} seeker + ${(webLandlord.body.items || []).length} landlord rows`);
  check('portal shows the engine rows in the engine order',
    idList(portalFeed.body.items) === idList(engineLandlord.items));
  check('provider shows the engine rows in the engine order',
    idList(providerFeed.body.items) === idList(engineProvider.items));
  check('and every surface counts unread the same way the engine does',
    webLandlord.body.unread === engineLandlord.unread
      && portalFeed.body.unread === engineLandlord.unread
      && webSeeker.body.unread === engineSeeker.unread
      && providerFeed.body.unread === engineProvider.unread,
    `engine ${engineLandlord.unread} · www ${webLandlord.body.unread} · portal ${portalFeed.body.unread} · provider ${providerFeed.body.unread}`);

  console.log('\n— the row itself survives the trip unchanged');
  const fromEngine = row(engineLandlord.items, asLandlord.id);
  const onWeb = row(webLandlord.body.items, asLandlord.id);
  const onPortal = row(portalFeed.body.items, asLandlord.id);
  check('the title, body, kind and unread flag are the engine\'s',
    !!fromEngine && !!onWeb && !!onPortal
      && onWeb.title === fromEngine.title && onPortal.title === fromEngine.title
      && onWeb.body === fromEngine.body && onPortal.body === fromEngine.body
      && onWeb.type === fromEngine.kind && onPortal.type === fromEngine.kind
      && onWeb.unread === true && onPortal.unread === true,
    onPortal && `${onPortal.type} unread=${onPortal.unread}`);

  console.log('\n— one stored path, three honest destinations');
  const webHost = onWeb && new URL(onWeb.href).hostname;
  const portalHost = onPortal && new URL(onPortal.href).hostname;
  const onProvider = row(providerFeed.body.items, asProvider.id);
  check('the same /applications lands on the seeker site for www and on the portal for portal',
    webHost === SITE && portalHost === PORTAL, `${webHost} vs ${portalHost}`);
  check('a provider row with a /jobs link stays on provider.accofinder.localhost',
    onProvider && new URL(onProvider.href).hostname === PROVIDER, onProvider && onProvider.href);
  const absEngine = (engineProvider.items || []).filter((i) => /^https?:/.test(String(i.link || '')));
  check(`an absolute link passes through unchanged (${absEngine.length} of them)`,
    absEngine.every((i) => {
      const shown = row(providerFeed.body.items, i.id);
      return shown && shown.href === i.link;
    }));

  console.log('\n— marking read once is marking read everywhere');
  const before = engineLandlord.unread;
  const marked = await request({
    host: PORTAL, method: 'POST', path: '/api/notifications/read', cookie: landlord, csrf: true, body: { ids: [asLandlord.id] },
  });
  const markedBody = json(marked) || {};
  check('the portal accepted the mark', marked.status === 200 && markedBody.ok === true && Number(markedBody.updated) === 1,
    `${marked.status} ${JSON.stringify(markedBody).slice(0, 90)}`);
  const after = await engine(landlord);
  const webAfter = await feed(WWW, landlord);
  const portalAfter = await feed(PORTAL, landlord);
  check('the engine itself dropped exactly one unread', after.unread === before - 1, `${before} → ${after.unread}`);
  check('www sees the row as read without being told', webAfter.body.unread === after.unread
    && row(webAfter.body.items, asLandlord.id)?.unread === false, `www unread ${webAfter.body.unread}`);
  check('portal agrees with www, to the row', portalAfter.body.unread === webAfter.body.unread
    && idList(portalAfter.body.items) === idList(webAfter.body.items));

  console.log('\n— the guards, and an anonymous bell');
  const anon = await feed(WWW, '');
  check('a visitor gets an empty bell rather than an error', anon.status === 200 && anon.body.unread === 0
    && Array.isArray(anon.body.items) && anon.body.items.length === 0, `${anon.status}`);
  const anonPortal = await feed(PORTAL, '');
  check('the portal refuses to answer for nobody', anonPortal.status === 401, `${anonPortal.status}`);
  const noHeader = await request({ host: PORTAL, method: 'POST', path: '/api/notifications/read', cookie: landlord, body: { ids: [1] } });
  check('and a write without X-Requested-With is refused', noHeader.status >= 400, `${noHeader.status}`);
  const otherUser = await request({
    host: PORTAL, method: 'POST', path: '/api/notifications/read', cookie: landlord, csrf: true, body: { ids: [asSeeker.id] },
  });
  const otherBody = json(otherUser) || {};
  check('a landlord cannot mark a tenant\'s row read', otherBody.ok !== true || Number(otherBody.updated) === 0,
    JSON.stringify(otherBody).slice(0, 90));

  console.log('\n— no surface keeps its own notification table');
  const bellFiles = [
    'services/web/src/services/NotificationService.js',
    'services/web/src/controllers/HomeController.js',
    'services/portal/src/controllers/NotificationController.js',
    'services/provider/src/controllers/NotificationController.js',
  ];
  for (const file of bellFiles) {
    const src = stripComments(fs.readFileSync(path.join(ROOT, file), 'utf8'));
    check(`${file} holds no SQL and no platform.events`, !/\bSELECT\b/i.test(src) && !/platform\.events/.test(src));
  }
  const shared = fs.readFileSync(path.join(ROOT, 'shared', 'ui', 'navbar.js'), 'utf8');
  check('one bell component serves every surface', /BELL_FEED/.test(shared) && /dataset\.bell/.test(shared)
    && !fs.existsSync(path.join(ROOT, 'services', 'web', 'public', 'js', 'bell.js')));
})().catch((err) => {
  console.log(`\nERROR ${err.message}`);
  process.exitCode = 1;
}).finally(async () => {
  try {
    await pool.query('DELETE FROM notify.delivery WHERE notification_id IN (SELECT id FROM notify.notification WHERE kind = $1)', ['bell.probe']);
    const gone = await pool.query('DELETE FROM notify.notification WHERE kind = $1', ['bell.probe']);
    const left = (await pool.query('SELECT count(*)::int AS n FROM notify.notification WHERE kind = $1', ['bell.probe'])).rows[0].n;
    check(`cleanup: ${gone.rowCount} probe rows removed, ${left} left`, left === 0);
  } catch (err) {
    check('cleanup: the probe rows were removed', false, err.message);
  }
  await pool.end();
  const { pass, fail } = counts();
  console.log(`\nbell: ${pass} passed, ${fail} failed`);
  if (fail) process.exitCode = 1;
});
