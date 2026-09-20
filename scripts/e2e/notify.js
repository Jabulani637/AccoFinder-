'use strict';
/**
 * notify.js — proves CONTRACTS §6 with observable evidence: a decision taken in
 * one portal appears in another user's notification-engine inbox seconds later.
 *
 *   A staff approves a submitted listing   → the landlord's bell (listing.status)
 *   D landlord accepts an application      → the seeker's bell   (application.decision)
 *   B landlord approves a work order       → the tenant's bell   (request.approved)
 *   B landlord assigns a provider          → the provider's bell (job.assigned)
 *   C provider accepts the job             → the landlord's bell (job.status)
 *   C provider completes the job           → landlord AND tenant bells (job.status)
 *   E staff verifies the provider          → the provider's bell (provider.verified)
 *
 * The steps run in true dependency order (a work order needs an accepted tenancy, which
 * needs a live listing), and each precondition is created here rather than borrowed from
 * whatever the last run left behind — an accepted listing or decided application cannot
 * be moderated twice, so a probe that reads existing rows degrades the moment it passes.
 */
const { request, sendFile, signIn, check, counts } = require('./http');
const { Pool } = require(require('path').join(__dirname, '..', '..', 'services', 'portal', 'node_modules', 'pg'));

const pool = new Pool({
  host: '127.0.0.1', port: 5433, database: 'accofinder',
  user: 'acco_service', password: 'acco_service_dev', max: 2,
});

const MARK = Date.now();

const HOSTS = {
  portal: 'portal.accofinder.localhost',
  staff: 'staff.accofinder.localhost',
  provider: 'provider.accofinder.localhost',
  notify: 'notify.accofinder.localhost',
  web: 'www.accofinder.localhost',
};

const ROLES = {
  seeker: ['seeker@accofinder.local', 'Seeker1234!'],
  landlord: ['landlord@accofinder.local', 'Landlord1234!'],
  staff: ['staff@accofinder.local', 'Staff1234!'],
  provider: ['provider@accofinder.local', 'Provider1234!'],
};

const cookie = {};
/** Rows older than this moment are leftovers from earlier runs, not this probe's evidence. */
const startedAt = new Date(Date.now() - 5000);

function jsonOf(res) {
  try { return JSON.parse(res.text); } catch { return null; }
}

async function get(role, app, path) {
  return request({ host: HOSTS[app], path, cookie: cookie[role] });
}

async function post(role, app, path, body) {
  return request({ host: HOSTS[app], method: 'POST', path, body, cookie: cookie[role], csrf: true });
}

async function put(role, app, path, body) {
  return request({ host: HOSTS[app], method: 'PUT', path, body, cookie: cookie[role], csrf: true });
}

/** A staff browser form post: answers 303 + a flash, not JSON. */
async function postForm(role, app, path, form) {
  return request({ host: HOSTS[app], method: 'POST', path, form, cookie: cookie[role], allowRedirect: true, csrf: true });
}

/** Newest inbox rows of one kind, read from the engine as the recipient. */
async function inboxFor(role, kind) {
  const res = await get(role, 'notify', '/api/mine/inbox?limit=30');
  const json = jsonOf(res);
  if (res.status !== 200 || !json) {
    check(`notify inbox as ${role}`, false, `status ${res.status} ${res.text.slice(0, 120)}`);
    return [];
  }
  const items = json.items || json.notifications || [];
  return kind ? items.filter((row) => String(row.kind || '').indexOf(kind) === 0) : items;
}

async function told(role, label, kind, detail) {
  const rows = await inboxFor(role, kind);
  const fresh = rows.filter((row) => new Date(row.at || row.created_at || 0) >= startedAt);
  check(label, fresh.length > 0, fresh.length
    ? `${fresh[0].kind} · ${fresh[0].title}${fresh[0].body ? ` · ${String(fresh[0].body).slice(0, 70)}` : ''} · ${detail || ''}`
    : `no ${kind} row since this run started (${rows.length} of that kind in total)`);
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** staff: draft a listing for landlord 6, attach a photo, submit it for moderation. */
async function seedSubmittedListing() {
  const title = `Notify probe flat ${MARK}`;
  const typeRow = await pool.query('SELECT id FROM listings.taxonomy_type ORDER BY id LIMIT 1');
  const saved = await postForm('staff', 'staff', '/accommodations', {
    landlord_user_id: '6',
    title,
    description: 'Seeded by the notification probe so staff has something real to moderate.',
    address: '2 Bell Lane, Goodwood',
    city: 'Cape Town',
    type_id: String(typeRow.rows[0].id),
    rooms: '1', bathrooms: '1', capacity: '2', area_sqm: '44',
    rent_zar: '6900', deposit_zar: '6900', period: 'month', min_lease_months: '12',
    available_from: '2026-10-01', lat: '-33.9316', lng: '18.4708',
    amenities: 'wifi',
  });
  const listingId = (/^\/accommodations\/(\d+)\/photos/.exec(saved.headers.location || '') || [])[1];
  if (!listingId) return { listingId: null, title, why: `${saved.status} -> ${saved.headers.location || ''}` };

  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000100000001008060000001ff3ff61'
    + '0000001d49444154789cedc1010d000000c2a0f74f6d0e3fa0f60000000000000000003e0001b8e5aea80000000049454e44ae426082', 'hex');
  const uploaded = await sendFile({ host: HOSTS.staff, path: `/accommodations/${listingId}/photos`, cookie: cookie.staff, filename: `probe-${MARK}.png`, bytes: png });
  const submitted = await postForm('staff', 'staff', `/accommodations/${listingId}/submit`, {});
  const row = (await pool.query('SELECT status FROM listings.listing WHERE id = $1', [listingId])).rows[0] || {};
  return { listingId, title, photoStatus: uploaded.status, submitStatus: submitted.status, status: row.status };
}

/** seeker: apply to a live listing. */
async function seedApplication(listingId) {
  const res = await post('seeker', 'web', `/api/listings/${listingId}/apply`, {
    message: 'Notify probe application — quiet, non-smoker, starting on the 1st.',
    move_in_date: '2026-10-01', occupants: '2', monthly_income: '21000', employment: 'Contract',
  });
  const json = jsonOf(res);
  return { status: res.status, id: json && (json.application && json.application.id || json.id), text: res.text.slice(0, 120) };
}

/** seeker: report a problem on the home they were accepted into. */
async function seedWorkOrder(listingId) {
  const res = await post('seeker', 'web', '/api/issues', {
    title: `Notify probe geyser ${MARK}`,
    description: 'No hot water since Monday morning.',
    urgency: 'standard',
    listing_id: String(listingId),
  });
  const json = jsonOf(res);
  return { status: res.status, id: json && (json.request && json.request.id || json.id), text: res.text.slice(0, 120) };
}

(async () => {
  for (const [role, [email, password]] of Object.entries(ROLES)) {
    try { cookie[role] = await signIn(email, password); } catch (err) { check(`sign-in ${role}`, false, err.message.slice(0, 90)); }
  }
  if (!cookie.staff || !cookie.landlord || !cookie.seeker || !cookie.provider) {
    console.log('\nCANNOT CONTINUE: a sign-in failed.');
    process.exitCode = 1;
    await pool.end();
    return;
  }

  // ---------------------------------------------------------------- A. listing
  console.log('\n--- A  staff approves a submitted listing → the landlord is told');
  const seeded = await seedSubmittedListing();
  check('probe seeds a submitted listing', seeded.status === 'submitted',
    `listing ${seeded.listingId} photo=${seeded.photoStatus} submit=${seeded.submitStatus} db=${seeded.status}${seeded.why ? ' ' + seeded.why : ''}`);
  if (!seeded.listingId) { console.log('\nCANNOT CONTINUE without a listing.'); process.exitCode = 1; await pool.end(); return; }

  const moved = jsonOf(await post('staff', 'staff', `/api/review/${seeded.listingId}`, {
    decision: 'approve', reason: 'Checked against the listing file.',
  }));
  check('staff approve', !!moved && moved.error === undefined, moved
    ? `listing ${seeded.listingId} → ${moved.status} (notified=${moved.notified})` : 'no JSON');
  if (moved) {
    await wait(400);
    await told('landlord', 'landlord bell has listing.status', 'listing.status', `listing ${seeded.listingId}`);
  }

  // ---------------------------------------------------------------- D. application
  console.log('\n--- D  landlord accepts a pending application → the seeker is told');
  const applied = await seedApplication(seeded.listingId);
  check('probe seeds a pending application', applied.status === 201 && !!applied.id, `${applied.status} ${applied.text}`);
  if (applied.id) {
    await wait(400);
    await told('landlord', 'landlord bell has application.new', 'application.new', `application ${applied.id}`);
    const decided = jsonOf(await put('landlord', 'portal', `/api/applications/${applied.id}/decision`, {
      decision: 'accept', note: 'Welcome — keys next week.',
    }));
    check('landlord accept application', !!decided && decided.error === undefined, decided
      ? `application ${applied.id} → ${decided.to || (decided.application && decided.application.status)} (notified=${decided.notified})` : 'no JSON');
    if (decided && decided.error === undefined) {
      await wait(400);
      await told('seeker', 'seeker bell has application.decision', 'application.decision', `application ${applied.id}`);
    }
  }

  // ---------------------------------------------------------- B. approve + assign
  console.log('\n--- B  landlord approves a work order, then assigns a provider');
  const order = await seedWorkOrder(seeded.listingId);
  check('probe seeds a pending work order', order.status === 201 && !!order.id, `${order.status} ${order.text}`);
  if (order.id) {
    const requestId = order.id;
    const providerMe = jsonOf(await get('provider', 'provider', '/api/me'));
    const providerId = providerMe && (providerMe.user ? providerMe.user.id : providerMe.id);

    const approved = jsonOf(await post('landlord', 'portal', `/maintenance/${requestId}/decide`, {
      decision: 'approve', note: 'Booked in.',
    }));
    check('landlord approve', !!approved && approved.ok !== false, approved
      ? `request ${requestId} → ${(approved.request || approved).status}` : 'no JSON');
    await wait(400);
    await told('seeker', 'tenant bell has request.approved', 'request.approved', `request ${requestId}`);

    const withProvider = jsonOf(await post('landlord', 'portal', `/maintenance/${requestId}/assign`, {
      provider_id: providerId, quote_zar: '1200', scheduled_for: '2026-10-05',
    }));
    check('landlord assign', !!withProvider && withProvider.ok !== false, withProvider
      ? `request ${requestId} → ${(withProvider.request || withProvider).status} provider ${providerId}` : 'no JSON');
    if (withProvider && withProvider.ok !== false) {
      await wait(400);
      await told('provider', 'provider bell has job.assigned', 'job.assigned', `request ${requestId}`);

      // ------------------------------------------------------- C. provider accepts
      console.log('\n--- C  provider accepts the job → the landlord is told');
      const accepted = jsonOf(await post('provider', 'provider', `/api/jobs/${requestId}/accept`, {
        note: 'On my way this afternoon.',
      }));
      const job = accepted && (accepted.job || accepted.request || accepted);
      check('provider accept', !!accepted && accepted.error === undefined, accepted
        ? `job ${requestId} → ${job && job.status}` : 'no JSON');
      if (job && job.status === 'in_progress') {
        await wait(400);
        await told('landlord', 'landlord bell has the acceptance (job.status)', 'job.status', `job ${requestId}`);

        console.log('\n--- C2  provider completes the job → landlord AND tenant are told');
        const done = jsonOf(await post('provider', 'provider', `/api/jobs/${requestId}/complete`, {
          completion_notes: 'Replaced the geyser valve and tested for leaks.',
        }));
        const finished = done && (done.job || done.request || done);
        check('provider complete', !!done && done.error === undefined, done
          ? `job ${requestId} → ${finished && finished.status}` : 'no JSON');
        if (finished && finished.status === 'completed') {
          await wait(400);
          await told('landlord', 'landlord bell has the completion (job.status)', 'job.status', `job ${requestId}`);
          await told('seeker', 'tenant bell has the completion (job.status)', 'job.status', `job ${requestId}`);

          console.log('\n--- C3  landlord confirms the finished work → the provider is told');
          const confirmed = jsonOf(await post('landlord', 'portal', `/maintenance/${requestId}/decide`, {
            decision: 'confirm', rating: '5', note: 'Tidy job, thanks.',
          }));
          check('landlord confirm', !!confirmed && confirmed.ok !== false, confirmed
            ? `request ${requestId} → ${(confirmed.request || confirmed).status}` : 'no JSON');
          await wait(400);
          await told('provider', 'provider bell has the confirmation (job.status)', 'job.status', `job ${requestId}`);
        }
      }
    }
  }

  // -------------------------------------------------------------- E. provider verdict
  console.log('\n--- E  staff verifies the provider → the provider is told');
  const providerMe = jsonOf(await get('provider', 'provider', '/api/me'));
  const providerUserId = providerMe && (providerMe.user ? providerMe.user.id : providerMe.id);
  const verdict = jsonOf(await post('staff', 'staff', `/api/providers/${providerUserId}/verify`, {
    decision: 'approve', note: 'Trade certificate and ID checked.',
  }));
  check('staff provider verify', !!verdict && verdict.ok !== false, verdict
    ? `user ${providerUserId} → ${verdict.state} (notified=${verdict.notified})` : 'no JSON');
  if (verdict && verdict.ok !== false) {
    await wait(400);
    await told('provider', 'provider bell has provider.verified', 'provider.verified', `user ${providerUserId}`);
  }

  // --------------------------------------------------------------------- F. totals
  console.log('\n--- F  what the engine now holds for each recipient');
  for (const role of ['landlord', 'seeker', 'provider']) {
    const all = await inboxFor(role, null);
    const fresh = all.filter((row) => new Date(row.at || row.created_at || 0) >= startedAt);
    check(`${role} notify inbox is not empty`, all.length > 0, all.length
      ? `${all.length} rows, ${fresh.length} from this run: ${fresh.slice(0, 6).map((r) => r.kind).join(', ')}` : 'nothing at all');
  }

  await pool.end();
  const { pass, fail } = counts();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exitCode = fail ? 1 : 0;
})().catch((err) => {
  console.error('probe crashed:', err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
