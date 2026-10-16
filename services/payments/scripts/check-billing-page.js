'use strict';
/**
 * check-billing-page.js — boots the real payments service and drives the rent half of `pay.…` as a
 * BROWSER drives it: a `cf_session` cookie, `X-Requested-With: fetch`, and HTML in and out.
 *
 * `check-rent-routes.js` proves the internal (machine) surface. Nothing proved the cookie surface: that
 * the composition root hands `RentService` to `BillingService`/`BillingController` too, that the guards
 * attach `req.userId` from the session rather than from the body, that the EJS template renders with the
 * rent locals, and that a form on that page cannot pay someone else's bill. Those are exactly the things
 * a service that "works when tested through /internal" still gets wrong.
 *
 * It runs the whole consent life the page offers: give it (`/api/mine/rent/mandate`), read it back masked,
 * and end it (`/api/mine/rent/mandate/cancel`) — with the two debits that were waiting behind it treated
 * differently, because one is still in our queue and the other is in a file the bank already holds.
 *
 * Identity is the real `IdentityClient` here — pointed at a stand-in account SERVER on 127.0.0.1 that
 * answers `/api/session/validate` and `/api/users/:id` the way CONTRACTS §1 says. So the cookie parsing,
 * the token shape rule, the 60 s cache, the suspension block and the 401/302 split are the production
 * code paths; what is stood in is only the PHP behind them. The role in each card is chosen by this run,
 * which is also production's rule: payments trusts account's card and cannot look it up locally.
 *
 * Seeded off sentinel listing 999004 and deleted again in FK order, leftovers failing the run.
 */
const crypto = require('crypto');
const http = require('http');
const net = require('net');

process.env.CF_GATEWAY = 'stub';
process.env.CF_DEBICHECK_PROVIDER = 'stub';
process.env.CF_ENV = process.env.CF_ENV || 'development';
process.env.CF_LOG_LEVEL = process.env.CF_LOG_LEVEL || 'error';

const { Config } = require('../src/core/Config');
const { Logger } = require('../src/core/Logger');
const { Db } = require('../src/core/Db');
const { Money } = require('../src/core/Money');
const { PaymentsEngine } = require('../src/server');

const LISTING = 999004;
const steps = [];
let failures = 0;

function check(label, ok, detail = '') {
  steps.push({ label, ok: !!ok, detail });
  if (!ok) failures += 1;
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `  — ${detail}` : ''}\n`);
}

// en-ZA money groups with U+00A0, so a page string is compared after swapping it for an ordinary space.
const NBSP = String.fromCharCode(0x00a0);

/** An ephemeral port that is free right now, so this run does not collide with a dev's service. */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * The account service, as payments sees it: two GETs and a shared secret. `cards` is the session store —
 * a token it does not know answers 401, which is what a signed-out visitor looks like.
 */
function startAccountStandIn({ cards, internalSecret, users }) {
  const seen = [];
  const server = http.createServer((req, res) => {
    const url = String(req.url || '');
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.startsWith('/api/session/validate')) {
      seen.push({ path: '/validate', token: req.headers['x-session-token'], secret: req.headers['x-internal-token'] });
      if (req.headers['x-internal-token'] !== internalSecret) return send(403, { error: { code: 'bad_internal_token' } });
      const card = cards.get(String(req.headers['x-session-token'] || ''));
      return card ? send(200, { user: card }) : send(401, { error: { code: 'unauthenticated' } });
    }
    const userMatch = url.match(/^\/api\/users\/(\d+)/);
    if (userMatch) {
      const card = users.get(Number(userMatch[1]));
      return card ? send(200, { user: { id: card.id, ...card } }) : send(404, { error: { code: 'not_found' } });
    }
    return send(404, { error: { code: 'not_found' } });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, seen }));
  });
}

async function main() {
  const logger = new Logger('check-billing-page', 'error');
  const probe = new Config();
  const db = new Db(probe, logger);
  await db.ping();

  const users = await db.all('SELECT id, email, full_name, role FROM account.users ORDER BY id LIMIT 2');
  if (users.length < 2) throw new Error('this database needs at least two account.users rows (guest and host)');
  const residentId = Number(users[0].id);
  const hostId = Number(users[1].id);

  // A session token is 64 hex chars, and IdentityClient refuses anything else before it asks a peer.
  const token = () => crypto.randomBytes(32).toString('hex');
  const guestToken = token();
  const hostToken = token();
  const staffToken = token();
  const suspendedToken = token();
  const cards = new Map([
    [guestToken, { id: String(residentId), email: `guest${residentId}@check.invalid`, full_name: 'Check Guest', role: 'seeker', is_verified: true, is_suspended: false }],
    [hostToken, { id: String(hostId), email: `host${hostId}@check.invalid`, full_name: 'Check Host', role: 'landlord', is_verified: true, is_suspended: false }],
    // The same account id seen as staff: the page's lens follows the card, the data still follows the id.
    [staffToken, { id: String(hostId), email: `host${hostId}@check.invalid`, full_name: 'Check Host', role: 'staff', is_verified: true, is_suspended: false }],
    [suspendedToken, { id: String(residentId), email: `guest${residentId}@check.invalid`, full_name: 'Check Guest', role: 'seeker', is_verified: true, is_suspended: true }],
  ]);
  const byId = new Map([[residentId, cards.get(guestToken)], [hostId, cards.get(hostToken)]]);

  const account = await startAccountStandIn({ cards, internalSecret: probe.internalSecret, users: byId });
  process.env.CF_ACCOUNT_INTERNAL = `http://127.0.0.1:${account.port}`;

  const config = new Config();
  config.port = await freePort();
  config.accountInternalUrl = `http://127.0.0.1:${account.port}`;

  const engine = new PaymentsEngine({ config, logger });
  await engine.start();
  const base = `http://127.0.0.1:${config.port}`;
  // The whole point of the stand-in SERVER rather than a stand-in object: nothing here replaces the code
  // that decides who is looking at the page.
  check('the gate resolves identity through the real HTTP client, not an injected fake',
    engine.identity.constructor.name === 'IdentityClient'
      && engine.auth.identity === engine.identity
      && config.accountInternalUrl === `http://127.0.0.1:${account.port}`,
    `${engine.identity.constructor.name} → ${config.accountInternalUrl}`);

  /** Everything a browser sends: cookie, the CSRF-rule header on writes, JSON both ways. */
  async function browse(method, path, { cookie = null, body = null, xhr = true } = {}) {
    const headers = {};
    if (cookie) headers.cookie = `cf_session=${cookie}`;
    if (body !== null) {
      headers['content-type'] = 'application/json';
      if (xhr) headers['x-requested-with'] = 'fetch';
    }
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body === null ? undefined : JSON.stringify(body),
      redirect: 'manual',
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* HTML is the expected answer on the page routes */ }
    return { status: res.status, json, text, location: res.headers.get('location') };
  }

  async function machine(method, path, { body = null, acting = null, atBase = base, atToken = config.internalSecret } = {}) {
    const headers = { 'x-internal-token': atToken };
    if (acting) headers['x-acting-user'] = String(acting);
    if (body !== null) headers['content-type'] = 'application/json';
    const res = await fetch(`${atBase}${path}`, { method, headers, body: body === null ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch (e) { /* the run's findings are the check lines */ }
    return { status: res.status, json, text };
  }

  let leaseId = null;
  const chargeIds = [];
  const eventIds = [];

  try {
    // ---------------------------------------------------------- 1. seed a stay through the machine door
    const opened = await machine('POST', '/internal/leases', {
      acting: hostId,
      body: {
        listing_id: LISTING, resident_user_id: residentId, host_user_id: hostId,
        base_rent_zar: '5800.00', start_date: '2026-10-05', end_date: '2027-10-04', billing_day: 1,
      },
    });
    leaseId = opened.json && opened.json.lease ? Number(opened.json.lease.id) : null;
    check('a stay exists to be billed', opened.status === 201 && !!leaseId, `${opened.status} lease ${leaseId}`);
    if (!leaseId) throw new Error('seeding failed: ' + opened.text.slice(0, 120));

    await machine('POST', `/internal/leases/${leaseId}/lines`, {
      acting: hostId, body: { kind: 'water', label: 'Water (shared)', amount_zar: '300.00', every: 'month' },
    });
    await machine('POST', '/internal/rent/pass', { body: { today: '2026-12-05', lease_id: leaseId } });

    const view = await machine('GET', `/internal/leases/${leaseId}?as_user=${hostId}`);
    const bills = (view.json && view.json.bills) || [];
    const billIds = bills.map((b) => Number(b.bill_id));
    const leaseOwed = bills.reduce((sum, b) => sum + Number(b.outstanding_cents), 0);
    const december = bills.find((b) => b.period_from === '2026-12-01') || null;
    check('three periods are billed before a browser looks at any of them',
      bills.length === 3 && !!december && Number(december.outstanding_cents) === 610000,
      bills.map((b) => `${b.period_from}:${b.outstanding_cents}`).join(' · '));

    // ---------------------------------------------------------- 2. the gate, before any rent renders
    const anon = await browse('GET', '/');
    check('an anonymous billing page is a redirect to account, not a page of nobody\'s money',
      anon.status === 302 && /\/login\?next=/.test(String(anon.location || '')),
      `${anon.status} → ${String(anon.location).slice(0, 90)}`);

    const anonApi = await browse('GET', '/api/mine/rent');
    check('the same anonymous call to the JSON door is a 401, not a redirect',
      anonApi.status === 401 && anonApi.json && anonApi.json.error.code === 'unauthenticated',
      `${anonApi.status} ${anonApi.json && anonApi.json.error ? anonApi.json.error.code : ''}`);

    const junkCookie = await browse('GET', '/api/mine/rent', { cookie: 'not-a-session-token' });
    check('a cookie that is not 64 hex never reaches the account service',
      junkCookie.status === 401 && account.seen.filter((s) => s.token === 'not-a-session-token').length === 0,
      `${junkCookie.status} · validate calls so far ${account.seen.length}`);

    const suspended = await browse('GET', '/api/mine/rent', { cookie: suspendedToken });
    const suspendedPage = await browse('GET', '/', { cookie: suspendedToken });
    check('a suspended account sees no money in either form (CONTRACTS §2)',
      suspended.status === 401 && suspendedPage.status === 302,
      `api ${suspended.status} · page ${suspendedPage.status}`);

    const noXhr = await browse('POST', '/api/mine/rent/pay', { cookie: guestToken, body: { bill_id: december.bill_id }, xhr: false });
    check('a cross-site form post to the pay door is refused before the service runs',
      noXhr.status === 403 && noXhr.json && noXhr.json.error.code === 'invalid_request',
      `${noXhr.status} ${noXhr.json && noXhr.json.error ? noXhr.json.error.code : noXhr.text.slice(0, 40)}`);

    // ---------------------------------------------------------- 3. the guest's page
    const rent = await browse('GET', '/api/mine/rent', { cookie: guestToken });
    const block = rent.json && rent.json.rent ? rent.json.rent : null;
    // Scoped to the periods this run wrote, because the dev database is shared: another developer's stay on
    // the same two account ids must not be able to turn a real pass into a failure (or hide a real defect).
    const mine = block && block.payables ? block.payables.filter((b) => billIds.includes(Number(b.bill_id))) : [];
    check('the guest\'s own rent comes back from the cookie door, with the rail named',
      rent.status === 200 && !!block && block.wired === true && block.rail === 'stub' && mine.length === 3,
      `${rent.status} · wired ${block && block.wired} · rail ${block && block.rail} · ${mine.length} of ${billIds.length} periods`);
    // The lines a period carries are the thing a guest disputes, so they are read back from the page's own
    // JSON rather than assumed. Note the shape this run gets to: the October period was raised when the stay
    // opened (before the water line existed), so it carries rent alone; November and December, raised by the
    // pass afterwards, carry both. `addLine`'s answer says exactly that — "a bill already issued is not
    // rewritten" — and this is where that sentence is proven or broken.
    const linesOf = (b) => (b.lines || []).map((l) => `${l.kind} ${l.amount_zar}`).join(' + ');
    check('every period carries its lines, and the page total covers this stay in full',
      mine.length === 3
        && mine.every((b) => Number(b.bill_id) > 0 && Array.isArray(b.lines) && b.lines.length >= 1)
        && mine.every((b) => b.lines.filter((l) => l.kind === 'rent').length === 1)
        && mine.every((b) => b.lines.reduce((s, l) => s + Money.centsOf(l.amount_zar), 0) === Number(b.total_cents))
        && Number(block.owing_cents) >= leaseOwed
        && Number(mine.reduce((sum, b) => sum + b.outstanding_cents, 0)) === leaseOwed,
      mine.map((b) => `${b.period_from}: ${linesOf(b)} = ${b.total_cents}`).join(' · '));
    const october = mine.find((b) => b.period_from === '2026-10-05') || null;
    const later = mine.filter((b) => b.period_from !== '2026-10-05');
    check('an extra added after a bill was issued bills the NEXT periods, not the one already out',
      !!october && !october.lines.some((l) => l.kind === 'water')
        && later.length === 2 && later.every((b) => b.lines.some((l) => l.kind === 'water' && Money.centsOf(l.amount_zar) === 30000)),
      `first period ${linesOf(october || { lines: [] })} · later ${later.map((b) => b.period_from).join(', ')}`);

    const page = await browse('GET', '/', { cookie: guestToken });
    const html = page.text || '';
    check('the billing page renders for a guest with a rent section',
      page.status === 200 && /id="rent"/.test(html) && /Rent owing/.test(html),
      `${page.status} · ${html.length} bytes`);
    check('the pay form names a period, never a total',
      html.includes(`name="bill_id" value="${december.bill_id}"`) && /data-api="\/api\/mine\/rent\/pay"/.test(html),
      `bill_id ${december.bill_id} on the page`);
    check('the extras that belong to the period are listed on it',
      /Water \(shared\)/.test(html) && /2026-12-01/.test(html),
      'water + December period rendered');
    check('the debit-order consent form is offered because a provider is named',
      /data-api="\/api\/mine\/rent\/mandate"/.test(html) && /name="account_last4" inputmode="numeric" maxlength="4"/.test(html),
      'consent form with a 4-digit field');
    check('no bank account number can be typed anywhere on a payments page',
      !/name="account_number"/.test(html) && !/name="card_number"/.test(html),
      'the only account fields are last4 and holder name');
    check('the rent kind is a filter on the charges ledger',
      /kind=rent/.test(html),
      'the chips include rent');

    const hostPage = await browse('GET', '/', { cookie: hostToken });
    const hostHtml = hostPage.text || '';
    check('the host sees the same money from the other side, in host words',
      hostPage.status === 200 && /Rent on your places/.test(hostHtml) && hostHtml.includes(`stay #${leaseId}`),
      `${hostPage.status} · ${(hostHtml.match(/stay #\d+/) || ['none'])[0]}`);
    check('a host is owed this rent but cannot pay it: no pay form for the guest\'s period',
      !hostHtml.includes(`name="bill_id" value="${december.bill_id}"`) && /Billed/.test(hostHtml) && /Received/.test(hostHtml),
      'billed/received columns, no pay button for bill ' + december.bill_id);

    const staffPage = await browse('GET', '/', { cookie: staffToken });
    check('staff read the same ledger through the same door (no back door, no second page)',
      staffPage.status === 200 && /Billing ledger/.test(staffPage.text || '') && /id="rent"/.test(staffPage.text || ''),
      `${staffPage.status} · ${(staffPage.text || '').includes('Rent owing') ? 'both directions' : 'one'}`);

    const asGuestHost = await browse('GET', '/api/mine/rent', { cookie: staffToken });
    check('the same id seen as staff still gets only money addressed to that id: the guest\'s periods are not there',
      asGuestHost.status === 200 && asGuestHost.json.rent.problem === null
        && asGuestHost.json.rent.payables.every((b) => !billIds.includes(Number(b.bill_id))),
      `${asGuestHost.status} · ${(asGuestHost.json.rent.payables || []).length} payables on the host account`);

    // ---------------------------------------------------------- 4. paying from the browser
    // The body also carries a `user_id` that belongs to somebody else: every pay route in this service
    // takes the payer from the cookie, so a page (or a person at a keyboard) cannot raise a charge in
    // another account's name by adding a field.
    const payAll = await browse('POST', '/api/mine/rent/pay', { cookie: guestToken, body: { bill_id: december.bill_id, user_id: hostId } });
    if (payAll.json && payAll.json.charge) chargeIds.push(Number(payAll.json.charge.id));
    check('"pay this period" raises a charge for exactly the balance the bill carries',
      payAll.status === 201 && Number(payAll.json.amount_cents) === 610000
        && payAll.json.charge && payAll.json.charge.kind === 'rent' && payAll.json.charge.status === 'pending',
      `${payAll.status} ${payAll.json ? `${payAll.json.amount_cents} cents · ${payAll.json.charge && payAll.json.charge.status}` : payAll.text.slice(0, 60)}`);
    check('decision (4) on the cookie path: the guest is charged the rent, the fee is carved out of the net',
      payAll.json && payAll.json.fee && payAll.json.fee.policy === 'commission'
        && payAll.json.fee.face_zar === '6100.00' && payAll.json.fee.gross_zar === '6100.00'
        && Number(payAll.json.fee.platform_fee_zar) === Money.round((610000 * engine.config.platformFeePct) / 100) / 100
        && Number(payAll.json.fee.net_zar) < 6100,
      JSON.stringify(payAll.json && payAll.json.fee));
    check('the payer is the cookie, never the body: a posted user_id belongs to nobody but the session',
      payAll.json && payAll.json.charge && Number(payAll.json.charge.user_id) === residentId,
      payAll.json && payAll.json.charge ? `charge #${payAll.json.charge.id} user_id ${payAll.json.charge.user_id} (body said ${hostId})` : 'no charge');
    check('the answer sends the browser to a real checkout page',
      payAll.json && typeof payAll.json.redirect === 'string' && payAll.json.redirect.length > 0,
      payAll.json ? `redirect ${payAll.json.redirect}` : 'no body');

    const over = await browse('POST', '/api/mine/rent/pay', {
      cookie: guestToken, body: { bill_id: december.bill_id, amount_cents: 90000000 },
    });
    if (over.json && over.json.charge) chargeIds.push(Number(over.json.charge.id));
    check('a page that asks to pay R 900 000 of a R 6 100 bill is capped by the bill',
      over.status === 201 && Number(over.json.amount_cents) === 610000,
      `${over.status} ${over.json ? `${over.json.amount_cents} asked-for-90000000` : ''}`);

    const less = await browse('POST', '/api/mine/rent/pay', {
      cookie: guestToken, body: { bill_id: december.bill_id, amount_zar: '100.00' },
    });
    if (less.json && less.json.charge) chargeIds.push(Number(less.json.charge.id));
    check('paying LESS than the period costs is allowed, and is the amount charged',
      less.status === 201 && Number(less.json.amount_cents) === 10000,
      `${less.status} ${less.json ? less.json.amount_cents : less.text.slice(0, 60)}`);

    const tiny = await browse('POST', '/api/mine/rent/pay', { cookie: guestToken, body: { bill_id: december.bill_id, amount_cents: 50 } });
    check('an amount below one cent-rand is a 422 that names the field',
      tiny.status === 422 && tiny.json && tiny.json.error.details && tiny.json.error.details.amount_cents,
      `${tiny.status} ${tiny.json && tiny.json.error ? JSON.stringify(tiny.json.error.details) : ''}`);

    const notYours = await browse('POST', '/api/mine/rent/pay', { cookie: hostToken, body: { bill_id: december.bill_id } });
    check('the guest\'s bill id on the host\'s own cookie is a 404, not a payment form for somebody else',
      notYours.status === 404, `${notYours.status} ${notYours.json && notYours.json.error ? notYours.json.error.message : ''}`);

    const noBill = await browse('POST', '/api/mine/rent/pay', { cookie: guestToken, body: {} });
    check('a pay with no period named is refused',
      noBill.status === 422 && noBill.json && noBill.json.error.details && noBill.json.error.details.bill_id,
      `${noBill.status}`);

    // ---------------------------------------------------------- 5. the money actually landing
    // The next block reads that charge out of the database, so a failure here is a hard stop rather than a
    // confusing null dereference three checks later.
    if (!less.json || !less.json.charge) throw new Error(`part-payment did not raise a charge: ${less.status} ${less.text.slice(0, 200)}`);
    const payRow = await db.one('SELECT * FROM payments.charge WHERE id = $1', [Number(less.json.charge.id)]);
    const delivery = engine.gateway.chargeEvent({ charge: payRow });
    eventIds.push(String(delivery.data.id));
    const web = await machine('POST', '/api/webhooks/stub', { body: delivery });
    check('a browser-raised charge settles its bill on the gateway\'s word',
      web.status === 200 && web.json && Array.isArray(web.json.changes)
        && web.json.changes.some((c) => c.table === 'bill' && c.to === 'partial'),
      JSON.stringify(web.json && web.json.changes));

    const afterPay = await browse('GET', '/api/mine/rent', { cookie: guestToken });
    const dec = (afterPay.json.rent.payables || []).find((b) => Number(b.bill_id) === Number(december.bill_id));
    check('the period the page paid now shows the part-payment, and the total owing dropped by R 100',
      afterPay.status === 200 && !!dec && Number(dec.paid_cents) === 10000 && Number(dec.outstanding_cents) === 600000
        && Number(afterPay.json.rent.owing_cents) === Number(block.owing_cents) - 10000,
      dec ? `${dec.paid_cents} paid / ${dec.outstanding_cents} left` : JSON.stringify(afterPay.json && afterPay.json.rent.payables));

    const afterHtml = await browse('GET', '/', { cookie: guestToken });
    // Read the button for THIS period only: the dev database is shared, so another stay's R 100.00 holding
    // fee must not be able to fail (or fake) a claim about what this bill's button says.
    const decAt = (afterHtml.text || '').indexOf(`name="bill_id" value="${december.bill_id}"`);
    // en-ZA groups with U+00A0 and separates decimals with a comma, so the button reads "R 6<nbsp>000,00".
    const decForm = decAt >= 0 ? (afterHtml.text || '').slice(decAt, decAt + 700).split(NBSP).join(' ') : '';
    check('the page offers the reduced balance next time, not the number that was typed',
      afterHtml.status === 200 && decAt >= 0 && /Pay R 6 000,00/.test(decForm) && !/Pay R 6 100,00/.test(decForm),
      `${afterHtml.status} · ${decAt < 0 ? 'December row gone from the page' : (decForm.match(/Pay R [0-9, .]+/) || ['no button'])[0]}`);

    const receiptLink = await browse('GET', `/invoices/${less.json.charge.id}`, { cookie: guestToken });
    check('the receipt for that payment opens for the payer',
      receiptLink.status === 200 && /Receipt/.test(receiptLink.text || '') && /rent/i.test(receiptLink.text || ''),
      `${receiptLink.status}`);
    const receiptForHost = await browse('GET', `/invoices/${less.json.charge.id}`, { cookie: hostToken });
    check('and not for anyone else', receiptForHost.status === 404 || receiptForHost.status === 403,
      String(receiptForHost.status));

    // ---------------------------------------------------------- 6. the consent, from the page
    // What the stub rail actually promises (src/gateways/StubMandateAdapter.js): a consent reference, a
    // mandate reference, `authenticating`, and NO approval link — a real provider hands one back and the
    // guest approves in their own banking app. So the honest answer here names the missing link instead of
    // blaming the host, and the grant comes through the stub-only internal door. The next check proves the
    // link branch of the template by giving the row a provider link, as a real adapter would.
    const consent = await browse('POST', '/api/mine/rent/mandate', {
      cookie: guestToken,
      body: { lease_id: leaseId, bank: 'capitec', account_type: 'cheque', account_last4: '4417', account_holder_name: 'Check Guest' },
    });
    const cm = consent.json && consent.json.mandate ? consent.json.mandate : null;
    check('the guest can start a debit order for their own stay from the page',
      consent.status === 201 && !!cm && cm.status === 'authenticating' && cm.provider === 'stub'
        && Number(cm.authorised_cents) === 580000 && !!cm.mandate_ref
        && consent.json.checkout_url === null && consent.json.redirect === null,
      `${consent.status} ${cm ? `${cm.status} · ${cm.authorised_zar} · ${cm.provider} · ref ${cm.mandate_ref}` : consent.text.slice(0, 120)}`);
    check('and the answer says the link is missing, not that the host never switched it on',
      !!consent.json && /did not hand back an approval link/i.test(consent.json.message || ''),
      String(consent.json && consent.json.message).slice(0, 90));

    const withNumber = await browse('POST', '/api/mine/rent/mandate', {
      cookie: guestToken,
      body: { lease_id: leaseId, bank: 'capitec', account_type: 'cheque', account_last4: '4417', account_number: '6274448877' },
    });
    check('a bank account number posted by a page is refused, and the answer says who holds it',
      withNumber.status === 422 && withNumber.json && withNumber.json.error.details.account_number
        && /provider holds them/i.test(withNumber.json.error.details.account_number),
      `${withNumber.status} ${withNumber.json && withNumber.json.error ? JSON.stringify(withNumber.json.error.details.account_number) : ''}`);

    const strangerLease = await browse('POST', '/api/mine/rent/mandate', {
      cookie: hostToken, body: { lease_id: leaseId, bank: 'capitec', account_type: 'cheque', account_last4: '4417' },
    });
    check('the host cannot authorise a debit order on the guest\'s stay',
      strangerLease.status === 403 && /resident|guest/i.test(strangerLease.json.error.message || ''),
      `${strangerLease.status} ${strangerLease.json && strangerLease.json.error ? strangerLease.json.error.message : ''}`);

    const mandatePage = await browse('GET', '/', { cookie: guestToken });
    const mandateHtml = mandatePage.text || '';
    // The consent form is identified by its own action, with the closing quote, rather than by the hidden
    // `lease_id` input it carries: the Cancel control below it posts to `/mandate/cancel` and names the same
    // stay, so a bare `name="lease_id"` probe would report the consent form as still offered on a page that
    // has correctly replaced it with the way out.
    const consentForm = 'data-api="/api/mine/rent/mandate"';
    check('the page shows that consent as the guest\'s own and masked, with no second form to press',
      mandatePage.status === 200 && /Capitec/.test(mandateHtml) && /••••4417/.test(mandateHtml)
        && /MDSTUB/.test(mandateHtml) && !/6274448877/.test(mandateHtml)
        && !mandateHtml.includes(consentForm)
        && mandateHtml.includes('data-api="/api/mine/rent/mandate/cancel"'),
      `${mandatePage.status} · ${/Capitec/.test(mandateHtml) ? 'bank' : 'no bank'} · ${/••••4417/.test(mandateHtml) ? 'masked' : 'not masked'} · consent ${mandateHtml.includes(consentForm) ? 'still offered' : 'replaced'}, cancel ${mandateHtml.includes('/mandate/cancel') ? 'offered' : 'missing'}`);

    // The branch the stub cannot reach on its own: a provider that DOES hand back an approval link. The row
    // is this run's own, so the link is written the way the adapter would have written it, and the page must
    // offer it — otherwise every guest on a live rail would read "the provider did not hand back a link"
    // while sitting on top of one.
    if (cm && cm.id) {
      const providerLink = 'https://consent.example.test/approve?ref=checkrun';
      await db.exec('UPDATE payments.mandate SET authentication_url = $2 WHERE id = $1', [Number(cm.id), providerLink]);
      const linkedPage = await browse('GET', '/', { cookie: guestToken });
      check('when a provider hands back an approval link, the page gives the guest that link',
        linkedPage.status === 200 && /Approve in your banking app/.test(linkedPage.text || '')
          && (linkedPage.text || '').includes(`href="${providerLink}"`),
        `${linkedPage.status} · link ${(linkedPage.text || '').includes(providerLink) ? 'rendered' : 'missing'}`);
      await db.exec('UPDATE payments.mandate SET authentication_url = NULL WHERE id = $1', [Number(cm.id)]);
    } else {
      check('when a provider hands back an approval link, the page gives the guest that link', false, 'no mandate id to link');
    }

    const rentJson2 = await browse('GET', '/api/mine/rent', { cookie: guestToken });
    check('the rail\'s name is the provider that was named in the environment',
      rentJson2.status === 200 && rentJson2.json.rent.rail === 'stub' && !!rentJson2.json.rent.mandate
        && rentJson2.json.rent.mandate.status === 'authenticating',
      `${rentJson2.json && rentJson2.json.rent.rail} · ${rentJson2.json && rentJson2.json.rent.mandate && rentJson2.json.rent.mandate.status}`);

    const banks = (rentJson2.json && rentJson2.json.rent && rentJson2.json.rent.banks) || [];
    check('the bank list on the page is the model\'s, not a fourth copy',
      Array.isArray(banks) && banks.length >= 6 && banks.every((b) => b.id && b.name)
        && banks.some((b) => b.id === 'capitec' && b.name === 'Capitec'),
      `${banks.length} banks`);

    // ------------------------------------------------------ 6b. ending that consent from the same page
    // A consent the guest can give and cannot take back is a trap: the only way out would be an email to the
    // host. The button is only honest if pressing it leaves the stay payable, so this section checks the
    // promise in both directions — the two debits that were waiting behind the consent split by whether the
    // bank has them yet (a queued one is recalled, a filed one is left for the file to answer for), the stay
    // drops back to self-service checkout, the period stays on the page as a bill, and a second click reports
    // the earlier one instead of doing it twice.
    const onRail = await machine('POST', `/internal/leases/${leaseId}/collect`, {
      acting: hostId, body: { collect: 'mandate' },
    });
    check('the host can put this stay on the debit-order rail, and the stay answers with the new mode',
      onRail.status === 200 && onRail.json && onRail.json.lease && onRail.json.lease.collect === 'mandate',
      `${onRail.status} ${onRail.json && onRail.json.lease ? onRail.json.lease.collect : onRail.text.slice(0, 90)}`);

    const railPage = await browse('GET', '/', { cookie: hostToken });
    check('the host\'s own column says the bank collects it while the stay is on the rail',
      railPage.status === 200 && /the bank collects it/.test(railPage.text || ''),
      `${railPage.status} · ${(railPage.text || '').includes('the bank collects it') ? 'rail words' : 'no rail words'}`);

    // Two attempts on two different periods, because the unique index allows only one live attempt per bill:
    // `scheduled` is still in our queue, `submitted` is in a file the bank already holds.
    const otherBillId = billIds.find((id) => Number(id) !== Number(december.bill_id)) || null;
    if (!cm || !cm.id || !otherBillId) {
      check('a queued debit and a filed debit can be set up to be cancelled', false,
        cm ? 'no second period to put an attempt on' : 'no mandate to attempt with');
    } else {
      await db.exec(
        `INSERT INTO payments.mandate_collection
           (mandate_id, bill_id, lease_id, action_date, amount_zar, status, provider, note)
         VALUES ($1, $2, $3, '2026-12-25', 6100.00, 'scheduled', 'stub', 'check-billing-page queue')`,
        [Number(cm.id), Number(december.bill_id), leaseId]);
      await db.exec(
        `INSERT INTO payments.mandate_collection
           (mandate_id, bill_id, lease_id, action_date, amount_zar, status, provider, note, submitted_at)
         VALUES ($1, $2, $3, '2026-11-25', 6100.00, 'submitted', 'stub', 'check-billing-page file', now())`,
        [Number(cm.id), Number(otherBillId), leaseId]);

      const cancelPage = await browse('GET', '/', { cookie: guestToken });
      const cancelHtml = cancelPage.text || '';
      check('the guest\'s page offers the way out, and asks before taking it',
        cancelPage.status === 200 && cancelHtml.includes('data-api="/api/mine/rent/mandate/cancel"')
          && /data-confirm="Stop /.test(cancelHtml) && /Cancel debit order/.test(cancelHtml),
        `${cancelPage.status} · form ${cancelHtml.includes('/mandate/cancel') ? 'there' : 'missing'}, confirm ${/data-confirm="Stop /.test(cancelHtml) ? 'asked' : 'silent'}`);

      const hostCancel = await browse('POST', '/api/mine/rent/mandate/cancel', {
        cookie: hostToken, body: { lease_id: leaseId },
      });
      check('the host cannot end the guest\'s consent from their own page',
        hostCancel.status === 403 && hostCancel.json && hostCancel.json.error.code === 'forbidden',
        `${hostCancel.status} ${hostCancel.json && hostCancel.json.error ? hostCancel.json.error.code : ''}`);

      const ghostLease = await browse('POST', '/api/mine/rent/mandate/cancel', {
        cookie: guestToken, body: { lease_id: 999999 },
      });
      check('a stay that does not exist is a 404 on this door, not a silent success',
        ghostLease.status === 404, `${ghostLease.status} ${ghostLease.json && ghostLease.json.error ? ghostLease.json.error.code : ''}`);

      const noLease = await browse('POST', '/api/mine/rent/mandate/cancel', { cookie: guestToken, body: {} });
      check('a cancel with no stay named is refused and names the field',
        noLease.status === 422 && noLease.json && noLease.json.error.details && noLease.json.error.details.lease_id,
        `${noLease.status}`);

      // The body blames the bank. The browser door is the guest speaking, so it must answer for `by_guest`
      // whoever wrote the field — the reason is what the next person reads when they wonder who stopped it.
      const cancelled = await browse('POST', '/api/mine/rent/mandate/cancel', {
        cookie: guestToken, body: { lease_id: leaseId, reason: 'at_bank' },
      });
      check('pressing it ends the consent, in the guest\'s own words, and says how many debits went with it',
        cancelled.status === 200 && cancelled.json && cancelled.json.mandate
          && cancelled.json.mandate.status === 'cancelled'
          && cancelled.json.mandate.cancel_reason === 'by_guest'
          && cancelled.json.already === false && cancelled.json.from === 'authenticating'
          && cancelled.json.collect === 'manual' && cancelled.json.cancelled_collections === 1
          && cancelled.json.redirect === '/' && /1 debit/.test(cancelled.json.message || ''),
        `${cancelled.status} ${cancelled.json ? `${cancelled.json.mandate.status}/${cancelled.json.mandate.cancel_reason} · from ${cancelled.json.from} · collect ${cancelled.json.collect} · ${cancelled.json.cancelled_collections} recalled` : cancelled.text.slice(0, 120)}`);

      const mandateRow = await db.one(
        'SELECT status, cancel_reason, cancelled_at FROM payments.mandate WHERE id = $1', [Number(cm.id)]);
      const leaseRow = await db.one('SELECT collect FROM payments.lease WHERE id = $1', [leaseId]);
      const attempts = await db.all(
        'SELECT status, note FROM payments.mandate_collection WHERE mandate_id = $1 ORDER BY status',
        [Number(cm.id)]);
      const byStatus = (want) => attempts.filter((a) => a.status === want);
      check('the database agrees: consent ended, stay off the rail, queued debit recalled, filed one untouched',
        mandateRow && mandateRow.status === 'cancelled' && mandateRow.cancel_reason === 'by_guest'
          && mandateRow.cancelled_at !== null
          && leaseRow && leaseRow.collect === 'manual'
          && byStatus('cancelled').length === 1
          && /cancelled \(by_guest\)/.test(String((byStatus('cancelled')[0] || {}).note))
          && byStatus('submitted').length === 1 && byStatus('scheduled').length === 0,
        `mandate ${mandateRow && mandateRow.status} · lease ${leaseRow && leaseRow.collect} · attempts ${attempts.map((a) => a.status).join(', ') || 'none'}`);

      const endedPage = await browse('GET', '/', { cookie: guestToken });
      const endedHtml = endedPage.text || '';
      check('the page then explains the ended consent in the model\'s words and keeps the period payable',
        endedPage.status === 200
          && endedHtml.includes('Your debit order ended (you cancelled it here)')
          && !endedHtml.includes('data-api="/api/mine/rent/mandate/cancel"')
          && endedHtml.includes(consentForm)
          && endedHtml.includes(`name="bill_id" value="${december.bill_id}"`),
        `${endedPage.status} · ended sentence ${endedHtml.includes('Your debit order ended') ? 'shown' : 'missing'}, consent form ${endedHtml.includes(consentForm) ? 'offered again' : 'still hidden'}, cancel ${endedHtml.includes('/mandate/cancel') ? 'still there' : 'gone'}`);

      // Measured here, after the first cancel has written its trail, because that trail is exactly one row and
      // one event: the number the second click has to leave alone.
      const traces = () => db.one(
        `SELECT (SELECT count(*) FROM payments.money_history WHERE table_name = 'mandate' AND row_id = $1)::int
                  + (SELECT count(*) FROM payments.events WHERE (payload->>'mandate_id')::bigint = $1)::int AS n`,
        [Number(cm.id)]);
      const before = await traces();
      const twice = await browse('POST', '/api/mine/rent/mandate/cancel', {
        cookie: guestToken, body: { lease_id: leaseId },
      });
      const after = await traces();
      check('a second click reports the first one and writes nothing new',
        twice.status === 200 && twice.json && twice.json.already === true
          && twice.json.mandate.status === 'cancelled' && twice.json.cancelled_collections === 0
          && /already cancelled/.test(twice.json.message || '')
          && after.n === before.n,
        `${twice.status} ${twice.json ? `already=${twice.json.already}, ${twice.json.cancelled_collections} recalled, traces ${before.n}→${after.n}` : twice.text.slice(0, 90)}`);

      const manualPage = await browse('GET', '/', { cookie: hostToken });
      check('and the host now reads that the guest pays each period',
        manualPage.status === 200 && /the guest pays each period/.test(manualPage.text || '')
          && !/the bank collects it/.test(manualPage.text || ''),
        `${manualPage.status} · ${(manualPage.text || '').includes('the guest pays each period') ? 'manual words' : 'still rail words'}`);
    }

    // --------------------------------------------- 7. the same page where the rail was never configured
    const offConfig = new Config();
    offConfig.port = await freePort();
    offConfig.mandateMode = '';
    offConfig.accountInternalUrl = `http://127.0.0.1:${account.port}`;
    const off = new PaymentsEngine({ config: offConfig, logger });
    await off.start();
    const offBase = `http://127.0.0.1:${offConfig.port}`;
    try {
      check('with no provider named, that process has no debit-order rail to offer',
        off.mandateGateway === null && offConfig.resolveMandateProvider() === 'none'
          && off.services.billing.rent.mandateGateway === null,
        offConfig.resolveMandateProvider());

      const offRent = await fetch(`${offBase}/api/mine/rent`, { headers: { cookie: `cf_session=${guestToken}` } });
      const offJson = await offRent.json().catch(() => null);
      const offMine = offJson && offJson.rent ? offJson.rent.payables.filter((b) => billIds.includes(Number(b.bill_id))) : [];
      check('a guest still sees every period they owe with the rail off — billing is not the debit order',
        offRent.status === 200 && offJson.rent.rail === 'off' && offMine.length === 3,
        `${offRent.status} · rail ${offJson && offJson.rent.rail} · ${offMine.length} periods`);

      const offPage = await fetch(`${offBase}/`, { headers: { cookie: `cf_session=${guestToken}` } });
      const offHtml = await offPage.text();
      check('and the page says the consent is unavailable for that stay rather than offering a form that cannot work',
        /debit order · off/.test(offHtml) && /Direct debit is not switched on/.test(offHtml)
          && !offHtml.includes(`name="lease_id" value="${leaseId}"`)
          && offHtml.includes(`name="bill_id" value="${december.bill_id}"`),
        `${offPage.status} · consent form ${offHtml.includes(`lease_id" value="${leaseId}`) ? 'offered' : 'hidden'}, pay form kept`);

      const offConsent = await fetch(`${offBase}/api/mine/rent/mandate`, {
        method: 'POST',
        headers: { cookie: `cf_session=${guestToken}`, 'content-type': 'application/json', 'x-requested-with': 'fetch' },
        body: JSON.stringify({ lease_id: leaseId, bank: 'capitec', account_type: 'cheque', account_last4: '4417' }),
      });
      const offConsentJson = await offConsent.json().catch(() => null);
      check('even a hand-made request to that route is refused with the reason, not a half-raised mandate',
        offConsent.status === 409 && offConsentJson && offConsentJson.error.code === 'mandate_rail_not_available',
        `${offConsent.status} ${offConsentJson && offConsentJson.error ? offConsentJson.error.code : ''}`);
    } finally {
      await off.stop();
    }
  } finally {
    // ------------------------------------------------------------------ cleanup
    if (leaseId) {
      const billIds = (await db.all('SELECT id FROM payments.bill WHERE lease_id = $1', [leaseId])).map((r) => Number(r.id));
      await db.exec('DELETE FROM payments.payment_allocation WHERE bill_item_id IN (SELECT id FROM payments.bill_item WHERE bill_id = ANY($1::bigint[]))', [billIds]);
      await db.exec('DELETE FROM payments.mandate_collection WHERE lease_id = $1', [leaseId]);
      await db.exec(
        `DELETE FROM payments.money_history
          WHERE (table_name = 'bill' AND row_id = ANY($1::bigint[]))
             OR (table_name = 'lease' AND row_id = $2)
             OR (table_name = 'mandate' AND row_id IN (SELECT id FROM payments.mandate WHERE lease_id = $2))`,
        [billIds, leaseId],
      );
      await db.exec('DELETE FROM payments.mandate WHERE lease_id = $1', [leaseId]);
      await db.exec('DELETE FROM payments.bill_item WHERE bill_id = ANY($1::bigint[])', [billIds]);
      await db.exec('DELETE FROM payments.events WHERE payload ? \'lease_id\' AND (payload->>\'lease_id\')::bigint = $1', [leaseId]);
      await db.exec('DELETE FROM payments.bill WHERE lease_id = $1', [leaseId]);
      await db.exec('DELETE FROM payments.lease_line WHERE lease_id = $1', [leaseId]);
      await db.exec('DELETE FROM payments.lease WHERE id = $1', [leaseId]);
      if (chargeIds.length) {
        await db.exec(`DELETE FROM payments.gateway_event WHERE (payload->'data'->>'id')::text = ANY($1::text[])`, [eventIds]);
        await db.exec('DELETE FROM payments.money_history WHERE table_name = \'charge\' AND row_id = ANY($1::bigint[])', [chargeIds]);
        await db.exec(`DELETE FROM payments.events
                        WHERE (payload ? 'charge_id' AND (payload->>'charge_id')::bigint = ANY($1::bigint[]))
                           OR (payload ? 'id' AND (payload->>'id')::bigint = ANY($1::bigint[]))`, [chargeIds]);
        await db.exec('DELETE FROM payments.charge WHERE id = ANY($1::bigint[])', [chargeIds]);
      }
      const left = await db.value('SELECT COUNT(*)::int AS n FROM payments.lease WHERE listing_id = $1', [LISTING]);
      check('the run cleaned up after itself', left === 0, `${left} leases left`);
      const leftCharges = await db.value('SELECT COUNT(*)::int AS n FROM payments.charge WHERE id = ANY($1::bigint[])', [chargeIds]);
      check('and every charge it raised', leftCharges === 0, `${leftCharges} charges left`);
    }
    await engine.stop();
    account.server.close();
    await db.close();
  }

  process.stdout.write(`\n${steps.length - failures}/${steps.length} checks passed\n`);
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  process.stderr.write(`\n[check-billing-page] FATAL ${error.stack || error.message}\n`);
  process.exit(1);
});
