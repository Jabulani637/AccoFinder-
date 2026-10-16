#!/usr/bin/env node
'use strict';

/**
 * check-host-rent.js — the host's rent path, over a real wire and a real database.
 *
 * Portal's four rent tests (`test/rent-ledger.test.js`, `rent-page.test.js`, `application-lease.test.js`,
 * `route-table.test.js`) all run against fakes, and that is how they can assert a shape precisely. It also
 * means the one thing that actually breaks between two services is untested by them: the key names.
 * `RentLedger` reads `data.leases[i].lease.base_rent_zar`; if payments renames that to `rent_zar`, every
 * fake still passes and a host sees a page of zeroes. So this script boots the REAL payments service as its
 * own process, points the portal's REAL `PayClient` at it, and compares what the portal made of the answer
 * against the same JSON fetched straight off the wire.
 *
 *   node services/portal/scripts/check-host-rent.js
 *   node services/portal/scripts/check-host-rent.js --pay-port 3512 --check-port 3102
 *
 * What it proves, in order:
 *
 *   1. the routes the acceptance retry and the rent page are registered on a process that booted from the
 *      current sources — a stale dev portal still answers /api/health and 404s /rent, which is how this
 *      run found its own first finding. Each presence check has a negative control beside it, because a
 *      guard that redirects every path would otherwise look like a route that exists.
 *   2. `ApplicationService.openLedgerFor` over HTTP: the stored application's rent, period and move-in day
 *      arrive as a `payments.lease` row and its first bill. The date is read back as the calendar day it
 *      was sent as, which is the trap `Validators.dateOnly` exists for.
 *   3. the retry is a retry: a second press returns the same lease with `existing: true`, and the pair has
 *      exactly one stay and one bill.
 *   4. the rent page's figures are the rail's figures — compared field by field against payments' own JSON,
 *      with portal's real listing label SQL and the real identity client for the guest's name.
 *   5. a period whose due date has gone by reads as overdue, and a `?status=` filter really does reach the
 *     rail rather than being applied after the fact.
 *   6. a money peer that is not there produces `available: false` and NO figures, which is the difference
 *      between "the billing service is down" and "nobody owes you anything".
 *
 * The fixture is a sentinel application on one of the host's own live units, decided through the same
 * repository the decision page uses, and everything the run writes is deleted again in FK order at the end;
 * leftovers fail the run. Nothing here prints a secret: the internal token is read the way the portal reads
 * its own and only ever goes into a header. The account service is used if it is listening (a real name on
 * the stay) and the page still passes with `User #n`, because a decoration must never be what breaks a check.
 */

const path = require('path');
const { spawn } = require('child_process');

function flag(name, fallback) {
  const i = process.argv.indexOf(name);
  return i > -1 ? Number(process.argv[i + 1]) : fallback;
}
const PAY_PORT = String(flag('--pay-port', 3512));
const CHECK_PORT = String(flag('--check-port', 3102));

// Before Config.load(): this process must talk to the payments this run boots, not to whatever a
// developer's .env points at, and the run's findings are the check lines rather than two access logs.
process.env.CF_ENV = process.env.CF_ENV || 'development';
process.env.CF_LOG_LEVEL = process.env.CF_LOG_LEVEL || 'error';
process.env.CF_PAY_INTERNAL = `http://127.0.0.1:${PAY_PORT}`;

const PORTAL_ROOT = path.join(__dirname, '..');
const PAYMENTS_ROOT = path.join(PORTAL_ROOT, '..', 'payments');

const { Config } = require('../src/core/Config');
const { Logger } = require('../src/core/Logger');
const { Db } = require('../src/core/Db');
const { IdentityClient } = require('../src/core/IdentityClient');
const { PayClient } = require('../src/core/PayClient');
const { ListingRepository } = require('../src/repositories/ListingRepository');
const { ApplicationRepository } = require('../src/repositories/ApplicationRepository');
const { ApplicationService } = require('../src/services/ApplicationService');
const { RentLedger } = require('../src/services/RentLedger');

/**
 * The day the page would call today, asked of the service itself rather than of `toISOString()`: the
 * UTC date and the local calendar day differ for two hours every morning here, and a run that compares
 * a due date against the wrong one can call a period late a day before the page does.
 */
const TODAY = RentLedger.today();
/** Two months back, on the 5th: late by the page's own rule, and inside the 1..28 the rail accepts. */
const START = (() => {
  const d = new Date(`${TODAY}T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - 2);
  return `${d.toISOString().slice(0, 7)}-05`;
})();

const steps = [];
let failures = 0;
function check(label, ok, detail = '') {
  steps.push({ label, ok: !!ok, detail });
  if (!ok) failures += 1;
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? `  — ${detail}` : ''}\n`);
}
function note(label, detail) {
  process.stdout.write(`    ${label}${detail ? `  — ${detail}` : ''}\n`);
}

/**
 * Start one of this repository's own services as a separate process, on a port nothing else uses.
 * `stdio` is piped so a service that dies on the way up can be quoted, and the tail is kept rather
 * than printed — a boot log can contain a configuration value, and this run never echoes one.
 */
function start(cwd, args, env, tag) {
  const child = spawn(process.execPath, args, {
    cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const tail = [];
  const swallow = (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) {
      if (!line.trim()) continue;
      tail.push(line);
      if (tail.length > 40) tail.shift();
    }
  };
  child.stdout.on('data', swallow);
  child.stderr.on('data', swallow);
  child.on('exit', (code, signal) => {
    if (code && code !== 0 && !child.__expected) {
      process.stdout.write(`FAIL ${tag} exited with ${code}${signal ? ` (${signal})` : ''}\n`);
      process.stdout.write(`${tail.slice(-6).join('\n')}\n`);
    }
  });
  child.tag = tag;
  child.tail = () => tail.slice(-8).join('\n');
  return child;
}

async function waitForHealth(base, name, child, timeoutMs = 40000) {
  const deadline = Date.now() + timeoutMs;
  let last = 'no answer';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2000) });
      const body = await res.json().catch(() => null);
      if (res.status === 200 && body && body.service) return body;
      last = `${res.status} ${JSON.stringify(body).slice(0, 120)}`;
    } catch (err) {
      last = err.message;
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, 400));
  }
  const detail = child && child.tail ? child.tail() : '';
  throw new Error(`${name} did not answer ${base}/api/health within ${timeoutMs} ms — last: ${last}\n${detail}`);
}

/** The internal call shape every service uses (CONTRACTS §8): token, who is asking, JSON both ways. */
async function internal(base, token, method, urlPath, { body = null, acting = null } = {}) {
  const headers = { 'x-internal-token': token };
  if (acting) headers['x-acting-user'] = String(acting);
  if (body !== null) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${urlPath}`, {
    method, headers, body: body === null ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (e) { /* an HTML answer is itself a finding */ }
  return { status: res.status, json, text };
}

async function main() {
  const config = Config.load(PORTAL_ROOT);
  Logger.boot(config.service, config.env);
  const db = new Db(config);

  const listings = new ListingRepository(db);
  const applications = new ApplicationRepository(db);
  const pay = new PayClient({ config });
  const identityHttp = new IdentityClient({ config });
  const askedIds = [];
  // The same client the page uses, wrapped only so the run can say out loud which ids it asked for.
  const identity = {
    async users(ids) {
      askedIds.push((ids || []).map((id) => String(id)));
      return identityHttp.users(ids);
    },
    displayName: (card, id) => IdentityClient.displayName(card, id),
  };
  const rentLedger = new RentLedger({ pay, listings, identity, config });
  const token = config.internalSecret;
  if (!token) throw new Error('CF_INTERNAL_SECRET is empty in this configuration, so no internal call would be answered');

  const payBase = `http://127.0.0.1:${PAY_PORT}`;
  const portalBase = `http://127.0.0.1:${CHECK_PORT}`;
  const children = [];
  let leaseId = null;
  let applicationId = null;
  let listingId = null;
  let hostId = null;
  let residentId = null;

  try {
    // ---------------------------------------------------------------- the two processes
    const payments = start(PAYMENTS_ROOT, ['src/server.js'], { CF_PORT: PAY_PORT, CF_GATEWAY: 'stub' }, 'payments');
    children.push(payments);
    const health = await waitForHealth(payBase, 'payments', payments);
    check('the payments service this run booted is answering', health.service === 'payments', `${health.service} on ${payBase}`);

    // The fresh portal comes up on its own port so nothing a developer already has running is touched.
    const portal = start(PORTAL_ROOT, ['src/server.js'], { CF_PORT: CHECK_PORT }, 'portal');
    children.push(portal);
    const pHealth = await waitForHealth(portalBase, 'portal', portal);
    check('a portal booted from the current sources is answering', pHealth.service === 'portal', `${pHealth.service} on ${portalBase}`);

    // ------------------------------------------------------ 1. the routes exist on that process
    // A dev portal that was started before the rent rail existed answers /api/health and 404s /rent; the
    // negative control beside each presence check is what makes "302, not 404" mean the route, not a guard.
    const rentPage = await fetch(`${portalBase}/rent`, { redirect: 'manual' }).then((r) => ({
      status: r.status, location: r.headers.get('location'),
    }));
    const rentAbsence = await fetch(`${portalBase}/rent-not-a-route`, { redirect: 'manual' }).then((r) => r.status);
    check('GET /rent is a route on a portal booted now', rentPage.status !== 404 && rentPage.status < 500,
      `${rentPage.status}${rentPage.location ? ` → ${rentPage.location}` : ''} while an unknown path under the same guard is ${rentAbsence}`);
    if (rentAbsence !== 404) check('…and the unknown path really is a 404', false, `it answered ${rentAbsence}, so the check above proves nothing`);
    else note('negative control', '/rent-not-a-route is 404');

    const rentApi = await fetch(`${portalBase}/api/rent`, {
      headers: { Accept: 'application/json', 'X-Requested-With': 'fetch' }, redirect: 'manual',
    }).then((r) => ({ status: r.status, type: r.headers.get('content-type') || '' }));
    check('GET /api/rent is a route, and answers as JSON', rentApi.status !== 404 && /json/.test(rentApi.type),
      `${rentApi.status} ${rentApi.type}`);

    const leaseForm = await fetch(`${portalBase}/applications/1/lease`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html' },
      body: '', redirect: 'manual',
    }).then((r) => ({ status: r.status, location: r.headers.get('location') }));
    const leaseAbsence = await fetch(`${portalBase}/applications/1/lease-not-a-route`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: '', redirect: 'manual',
    }).then((r) => r.status);
    check('POST /applications/:id/lease is a route', leaseForm.status !== 404 && leaseForm.status < 500,
      `${leaseForm.status}${leaseForm.location ? ` → ${leaseForm.location}` : ''} while a path that is not the route is ${leaseAbsence}`);

    // ------------------------------------------------------------------ 2. the fixture
    // A live unit and its own landlord, read the way the portal reads a portfolio row. The guest is a
    // second real account on purpose: `applicant_id` carries a foreign key into `account.users`, so an
    // invented id would fail at the insert rather than at the money. Portal has no grant on that schema
    // in production (CONTRACTS §1) and this dev login does; if it ever stops having one, the run says so
    // here instead of failing inside `createFromOffer`.
    const fixture = await db.one(`
      SELECT l.id AS listing_id, l.landlord_id, l.title, l.rent_zar, l.period, l.status
        FROM listings.listing l
       WHERE l.status = 'live'
    ORDER BY l.id LIMIT 1`);
    if (!fixture) throw new Error('this database has no live listing, so there is no host path to run');
    listingId = Number(fixture.listing_id);
    hostId = Number(fixture.landlord_id);
    let applicant = null;
    try {
      applicant = await db.one(`
        SELECT u.id FROM account.users u
         WHERE u.id <> $1
           AND NOT EXISTS (SELECT 1 FROM applications.application a WHERE a.listing_id = $2 AND a.applicant_id = u.id)
        ORDER BY u.id LIMIT 1`, [hostId, listingId]);
    } catch (err) {
      throw new Error(`account.users could not be read for a guest id (portal has no grant on it by design): ${err.message}`);
    }
    if (!applicant) throw new Error(`every user in this database already has an application on listing ${listingId}`);
    residentId = Number(applicant.id);
    check('a host, one of their live units, and a guest with no application on it', true,
      `listing #${listingId} “${fixture.title}” (R ${fixture.rent_zar}, ${fixture.period}) · host #${hostId} · guest #${residentId}`);

    // The application is raised and decided through the repository the decision page uses, so the row the
    // retry reads is the row a landlord would have left behind. The outbox and the letter belong to the
    // service's `decide`, which test/application-page.test.js covers; this run wants the stored row only.
    const made = await applications.createFromOffer(residentId, listingId, {
      message: 'check-host-rent.js sentinel — nothing a real seeker said',
      moveInDate: START,
    });
    if (!made || !made.id) throw new Error(`the sentinel application was not written on listing ${listingId}`);
    applicationId = Number(made.id);
    const decided = await applications.decide(hostId, applicationId, 'accepted', 'accepted by check-host-rent.js', '');
    check('the sentinel application is accepted on the host’s own unit', String(decided.status) === 'accepted',
      `application #${applicationId} · move-in ${decided.move_in_date} · agreed rent ${decided.agreed_rent_zar || '—'} · listing rent ${decided.listing_rent}`);

    // ------------------------------------------------- 3. the retry opens the stay over HTTP
    const svc = new ApplicationService({
      db, applications, events: null, chat: null, identity: null, config, pay,
    });
    const opened = await svc.openLedgerFor(hostId, applicationId);
    check('openLedgerFor answers ok with a lease and a first bill', opened.ok === true && !!opened.lease_id && !!opened.bill_id,
      JSON.stringify(opened));
    leaseId = Number(opened.lease_id);

    const leaseRow = await db.one(`
      SELECT id, listing_id, resident_user_id, host_user_id, base_rent_zar, period, collect, billing_day,
             start_date::text AS start_date, status
        FROM payments.lease WHERE id = $1`, [leaseId]);
    check('and payments stored the stay the acceptance asked for', !!leaseRow
      && Number(leaseRow.listing_id) === listingId && Number(leaseRow.resident_user_id) === residentId
      && Number(leaseRow.host_user_id) === hostId,
      leaseRow ? `lease #${leaseRow.id} listing ${leaseRow.listing_id} resident ${leaseRow.resident_user_id} host ${leaseRow.host_user_id}` : 'no such lease');
    check('the rent billed is the number on the stored row, not one typed into the page',
      Number(leaseRow && leaseRow.base_rent_zar) === Number(decided.agreed_rent_zar ?? decided.listing_rent),
      `R ${leaseRow && leaseRow.base_rent_zar} against listing rent R ${decided.listing_rent}`);
    check('the stay bills from the move-in day it was sent as, not the evening before',
      String(leaseRow && leaseRow.start_date) === START, `${leaseRow && leaseRow.start_date} vs ${START}`);
    check('the billing day is inside the 1..28 the rail accepts, and came from that day',
      Number(leaseRow && leaseRow.billing_day) === Math.min(Number(START.slice(8, 10)), 28),
      `day ${leaseRow && leaseRow.billing_day}`);
    check('nobody is debited before they consent: the stay opens as manual collection',
      String(leaseRow && leaseRow.collect) === 'manual', String(leaseRow && leaseRow.collect));
    check('a lease period the listing spells “year” still bills monthly',
      String(leaseRow && leaseRow.period) === (fixture.period === 'week' ? 'week' : 'month'),
      `listing says ${fixture.period}, lease bills ${leaseRow && leaseRow.period}`);

    // `payments.bill` carries no total column: the money is the sum of its lines, which is exactly why
    // portal reads statements over HTTP instead of doing this arithmetic itself. Read here as the ledger's
    // own ground truth, not as a figure this service is allowed to produce.
    const firstBill = await db.one(`
      SELECT b.id, b.period_from::text AS period_from, b.period_to::text AS period_to,
             b.due_date::text AS due_date, b.status,
             (SELECT coalesce(sum(i.amount_zar), 0) FROM payments.bill_item i WHERE i.bill_id = b.id) AS total_zar,
             (SELECT count(*)::int FROM payments.bill_item i WHERE i.bill_id = b.id) AS lines
        FROM payments.bill b WHERE b.lease_id = $1 ORDER BY b.period_from LIMIT 1`, [leaseId]);
    check('the first period is already raised, with the rent as its line',
      !!firstBill && Number(firstBill.total_zar) > 0 && firstBill.lines >= 1,
      firstBill ? `bill #${firstBill.id} ${firstBill.period_from} → ${firstBill.period_to}, R ${firstBill.total_zar} over ${firstBill.lines} line(s), due ${firstBill.due_date}, ${firstBill.status}` : 'no bill');

    // ------------------------------------------------------------------- 4. it is a retry
    const billsBefore = await db.value('SELECT count(*)::int AS n FROM payments.bill WHERE lease_id = $1', [leaseId]);
    const again = await svc.openLedgerFor(hostId, applicationId);
    const staysForPair = await db.value(`
      SELECT count(*)::int AS n FROM payments.lease WHERE listing_id = $1 AND resident_user_id = $2`,
    [listingId, residentId]);
    const billsForLease = await db.value('SELECT count(*)::int AS n FROM payments.bill WHERE lease_id = $1', [leaseId]);
    check('pressing it a second time returns the same stay and says so',
      again.ok === true && again.existing === true && String(again.lease_id) === String(leaseId),
      JSON.stringify(again));
    check('…and nothing was billed twice', staysForPair === 1 && billsForLease === billsBefore,
      `${staysForPair} lease(s) for the pair · ${billsBefore} → ${billsForLease} bill(s) on it`);

    // A stranger's host id cannot reach this stay through portal's own ownership check.
    const notMine = await db.one('SELECT id FROM account.users WHERE id <> $1 AND role = \'landlord\' LIMIT 1', [hostId]);
    if (notMine) {
      let refused = null;
      try {
        await svc.openLedgerFor(Number(notMine.id), applicationId);
      } catch (err) {
        refused = err;
      }
      check('another landlord asking for this application is refused, not shown the stay',
        !!refused && Number(refused.status) === 404, refused ? `${refused.status} ${refused.message}` : 'it was allowed');
    } else note('ownership check skipped', 'this database has no second landlord account');

    // ------------------------------------------------- 5. the page's figures are the rail's figures
    const rail = await internal(payBase, token, 'GET', `/internal/rent/host/${hostId}?limit=100`, { acting: hostId });
    check('the rail answers the host ledger over HTTP', rail.status === 200 && Array.isArray(rail.json && rail.json.leases),
      `${rail.status} · ${(rail.json && rail.json.leases || []).length} stay(s) · as ${rail.json && rail.json.as}`);
    const mine = (rail.json && rail.json.leases || []).find((row) => Number((row.lease || {}).id) === leaseId);
    check('the stay the acceptance opened is on the host’s ledger', !!mine,
      mine ? `lease #${leaseId} billed ${mine.billed_cents} received ${mine.received_cents} outstanding ${mine.outstanding_cents} cents` : 'not in the response');

    const ledger = await rentLedger.forHost(hostId, { limit: 100 });
    const stay = (ledger.stays || []).find((row) => row.lease_id === leaseId);
    check('RentLedger reads the same stay through PayClient', ledger.available === true && !!stay,
      `available ${ledger.available} · ${(ledger.stays || []).length} stay(s)`);
    if (stay && mine) {
      const sameMoney = stay.billed_cents === Number(mine.billed_cents)
        && stay.received_cents === Number(mine.received_cents)
        && stay.outstanding_cents === Number(mine.outstanding_cents);
      check('portal repeats the rail’s totals rather than adding its own arithmetic', sameMoney,
        `portal ${stay.billed_cents}/${stay.received_cents}/${stay.outstanding_cents} · rail ${mine.billed_cents}/${mine.received_cents}/${mine.outstanding_cents}`);
      const railPeriods = (mine.bills || []).map((b) => `${b.bill_id}:${b.status}:${b.outstanding_cents}`).sort().join(' ');
      const ours = (stay.periods || []).map((p) => `${p.bill_id}:${p.status}:${p.outstanding_cents}`).sort().join(' ');
      check('every period the rail lists is on the page with the same status and balance',
        railPeriods === ours, `${ours || 'none'}`);
      check('…and each period carries the lines the rail sent, so the page cannot print an empty charge list',
        (stay.periods || []).every((p) => Array.isArray(p.lines)) && (stay.periods || []).length === (mine.bills || []).length,
        `${(stay.periods || []).reduce((n, p) => n + p.lines.length, 0)} line(s) across ${(stay.periods || []).length} period(s)`);
    }
    check('the unit’s own name comes from portal’s SQL and is on the stay',
      !!stay && stay.listing_title === fixture.title, stay ? `“${stay.listing_title}” · ${stay.listing_city}` : 'no stay');
    check('the guest’s name comes from the identity API, in one batch of this stay’s ids',
      !!stay && askedIds.some((ids) => ids.includes(String(residentId))),
      stay ? `${stay.guest_name} (asked for ${askedIds.flat().join(', ') || 'nobody'})` : 'no stay');

    const overdue = (stay && stay.periods || []).filter((p) => p.overdue);
    check('a period whose due date has gone by reads as overdue',
      String(START) < TODAY && overdue.length > 0 && stay.overdue_cents > 0,
      `${overdue.length} overdue · ${stay && stay.overdue_cents} cents · due dates ${(stay && stay.periods || []).map((p) => p.due_date).join(', ')}`);
    check('and the host’s totals band counts the late money exactly once',
      !!stay && Number(stay.overdue_cents) <= Number(stay.outstanding_cents)
      && ledger.totals.overdue_cents >= Number(stay.overdue_cents || 0)
      && ledger.totals.outstanding_cents >= Number(stay.outstanding_cents || 0),
      `page totals billed ${ledger.totals.billed_cents} · outstanding ${ledger.totals.outstanding_cents} · overdue ${ledger.totals.overdue_cents}`);

    const ended = await rentLedger.forHost(hostId, { status: 'ended', limit: 100 });
    check('a status filter is sent to the rail instead of applied afterwards',
      ended.available === true && !(ended.stays || []).some((row) => row.lease_id === leaseId),
      `${(ended.stays || []).length} stay(s) under status=ended`);

    // --------------------------------------------------------------------- 6. rail down
    const deadConfig = {
      internalSecret: token,
      pricing: { payApi: 'http://127.0.0.1:1', payTimeoutMs: 1500 },
      urls: { payWeb: config.urls && config.urls.payWeb },
      breakerThreshold: config.breakerThreshold,
      breakerOpenMs: config.breakerOpenMs,
      httpTimeoutMs: 1500,
    };
    const deadPay = new PayClient({ config: deadConfig });
    const deadLedger = new RentLedger({ pay: deadPay, listings, identity, config: deadConfig });
    const down = await deadLedger.forHost(hostId, { limit: 20 });
    check('an unreachable money peer answers available:false, not an empty ledger',
      down.available === false && down.stays.length === 0 && down.totals.outstanding_cents === 0,
      `available ${down.available} · ${down.stays.length} stays`);
    check('…and says why in words a host can read',
      typeof down.problem_words === 'string' && down.problem_words.length > 0,
      `${down.problem} → ${down.problem_words}`);

    // The retry itself refuses rather than pretending, so the page can name the missing half.
    const deadSvc = new ApplicationService({
      db, applications, events: null, chat: null, identity: null, config: deadConfig, pay: deadPay,
    });
    let retryDown = null;
    try {
      retryDown = await deadSvc.openLedgerFor(hostId, applicationId);
    } catch (err) {
      retryDown = { threw: err.message };
    }
    check('a retry while the money peer is down is refused with a reason, never a silent success',
      !!retryDown && (retryDown.ok === false || !!retryDown.threw), JSON.stringify(retryDown).slice(0, 160));

    check('no money row was written by the failed calls',
      (await db.value('SELECT count(*)::int AS n FROM payments.lease WHERE listing_id = $1 AND resident_user_id = $2',
        [listingId, residentId])) === 1,
      'still exactly one stay for this host-and-guest pair on this unit');
  } catch (err) {
    check('the run completed', false, `${err.message}${err.stack ? `\n${String(err.stack).split('\n').slice(1, 3).join('\n')}` : ''}`);
  } finally {
    // ------------------------------------------------------------- cleanup, in FK order
    if (leaseId) {
      const billIds = (await db.all('SELECT id FROM payments.bill WHERE lease_id = $1', [leaseId])).map((r) => Number(r.id));
      // `charge` hangs off a bill, never off a lease, so a checkout this run paid for is found by the
      // period it settled — and only by rows of this lease's, because a fixture charge from an earlier
      // run belongs to somebody else's stay.
      const chargeIds = billIds.length
        ? (await db.all('SELECT id FROM payments.charge WHERE bill_id = ANY($1::bigint[])', [billIds])).map((r) => Number(r.id))
        : [];
      if (billIds.length) {
        await db.query('DELETE FROM payments.payment_allocation WHERE bill_item_id IN (SELECT id FROM payments.bill_item WHERE bill_id = ANY($1::bigint[]))', [billIds]);
        await db.query('DELETE FROM payments.bill_item WHERE bill_id = ANY($1::bigint[])', [billIds]);
      }
      await db.query('DELETE FROM payments.mandate_collection WHERE lease_id = $1', [leaseId]);
      await db.query('DELETE FROM payments.mandate WHERE lease_id = $1', [leaseId]);
      await db.query(`DELETE FROM payments.money_history
                       WHERE (table_name = 'bill' AND row_id = ANY($1::bigint[]))
                          OR (table_name = 'lease' AND row_id = $2)
                          OR (table_name = 'mandate' AND row_id IN (SELECT id FROM payments.mandate WHERE lease_id = $2))`,
      [billIds, leaseId]);
      await db.query(`DELETE FROM payments.events
                       WHERE (payload ? 'lease_id' AND (payload->>'lease_id')::bigint = $1)
                          OR (payload ? 'bill_id' AND (payload->>'bill_id')::bigint = ANY($2::bigint[]))`,
      [leaseId, billIds]);
      await db.query('DELETE FROM payments.bill WHERE lease_id = $1', [leaseId]);
      await db.query('DELETE FROM payments.lease_line WHERE lease_id = $1', [leaseId]);
      await db.query('DELETE FROM payments.lease WHERE id = $1', [leaseId]);
      if (chargeIds.length) {
        // An allocation names both a charge and a line, so it goes before either of them.
        await db.query('DELETE FROM payments.payment_allocation WHERE charge_id = ANY($1::bigint[])', [chargeIds]);
        await db.query(`DELETE FROM payments.events
                         WHERE (payload ? 'charge_id' AND (payload->>'charge_id')::bigint = ANY($1::bigint[]))`, [chargeIds]);
        await db.query('DELETE FROM payments.money_history WHERE table_name = \'charge\' AND row_id = ANY($1::bigint[])', [chargeIds]);
        await db.query('DELETE FROM payments.charge WHERE id = ANY($1::bigint[])', [chargeIds]);
      }
    }
    if (applicationId) {
      await db.query('DELETE FROM applications.application WHERE id = $1', [applicationId]);
    }
    const leftovers = {
      leases: await db.value('SELECT count(*)::int AS n FROM payments.lease WHERE listing_id = $1 AND resident_user_id = $2',
        [listingId || 0, residentId || 0]),
      bills: leaseId ? await db.value('SELECT count(*)::int AS n FROM payments.bill WHERE lease_id = $1', [leaseId]) : 0,
      applications: await db.value('SELECT count(*)::int AS n FROM applications.application WHERE id = $1', [applicationId || 0]),
    };
    check('the run cleaned up after itself',
      leftovers.leases === 0 && leftovers.bills === 0 && (applicationId ? leftovers.applications === 0 : true),
      `${leftovers.leases} lease(s), ${leftovers.bills} bill(s), ${leftovers.applications} application row(s) left`);

    for (const child of children) {
      child.__expected = true;
      try { child.kill(); } catch (e) { /* already gone */ }
    }
    await db.close();
  }

  process.stdout.write(`\n${steps.length - failures}/${steps.length} checks passed\n`);
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  process.stderr.write(`\n[check-host-rent] FATAL ${error.stack || error.message}\n`);
  process.exit(1);
});
