'use strict';

/**
 * Listing moderation on the ops console (migration task #68a).
 *
 * Nothing here touches Postgres, the portal desk or a socket. `ListingReviewService` takes its collaborators by
 * constructor — `new ListingReviewService({ reviews, portal, identity, notify, config, logger })` — so the whole
 * surface is driven with fakes, which is also the point of the file: what matters about a move from staff's desk
 * onto this one is that the write, the actor and the notice come out exactly as they did before.
 *
 * The cases are the owner's list. The queue read passes its filters (1); a decision is attributable to the
 * reviewing administrator and never to the property owner (2); the query survives onto the page (3); a decline
 * without a reason is refused before anything moves (4); a double decision writes one audit row (5); and the
 * mail carries the provider-facing text (6). The shape checks (schema-qualified SQL, the JSON twin's keys, the
 * media rule, the internal contract headers) guard what a fake cannot otherwise prove.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { ListingReviewService } = require('../src/services/ListingReviewService');
const { ReviewController } = require('../src/controllers/ReviewController');
const { ReviewRepo } = require('../src/repositories/ReviewRepo');
const { PortalClient } = require('../src/core/PortalClient');
const { HttpError } = require('../src/core/HttpError');

/** The administrator stub every admin-surface test on this desk uses (desk-sync.test.js:24). */
const ADMIN = { id: 11, role: 'admin' };
/** Back-office read tier: staff may open the queue, and must not be able to take somebody's listing down. */
const STAFF_READER = { id: 12, role: 'staff' };
const HOST = { id: 13, role: 'landlord' };

const REASON = 'The photos show a different flat than the address given.';

function config(over = {}) {
  return {
    backOfficeCapabilities: ['staff', 'admin'],
    backOfficeRoles: ['staff', 'admin'],
    adminCapabilities: ['admin'],
    adminRoles: ['admin'],
    portalUrl: 'http://portal.accofinder.test',
    notifyApi: 'http://127.0.0.1:3400',
    internalSecret: 'dev-secret',
    peerTimeoutMs: 2000,
    breakerThreshold: 3,
    breakerOpenMs: 15000,
    ...over,
  };
}

/** One listing, in the shape core/PortalClient.js hands the service. */
function listing(over = {}) {
  return {
    id: '44',
    title: 'Garden flat in Claremont',
    description: 'Quiet street, two minutes from the station.',
    address: '12 Forest Road',
    city: 'Cape Town',
    status: 'submitted',
    reject_reason: '',
    rent_zar: 9500,
    deposit_zar: 9500,
    period: 'month',
    capacity: 2,
    rooms: 1,
    bathrooms: 1,
    area_sqm: 34,
    min_lease_months: 12,
    available_from: '2026-01-01',
    available_to: null,
    lat: -33.98,
    lng: 18.47,
    photo_count: 1,
    type_name: 'Whole flat',
    type_description: 'A self-contained flat.',
    category_name: 'Flats',
    landlord_id: '77',
    cover_url: 'http://portal.accofinder.test/media/photos/cover.jpg',
    photos: [{ id: 3, path: 'photos/cover.jpg', url: '', position: 0 }],
    amenities: [{ id: 8, slug: 'wifi', name: 'Wi-Fi' }],
    history: [{ id: 5, from_status: 'draft', to_status: 'submitted', reason: '', by_user_id: '77', at: '2026-12-14T08:00:00.000Z' }],
    created_at: '2026-12-12T08:00:00.000Z',
    updated_at: '2026-12-14T08:00:00.000Z',
    source: 'portal-api',
    ...over,
  };
}

/** A transition reply, shaped like services/portal's InternalController.transition(). */
function moved(over = {}) {
  return {
    ok: true,
    from: 'submitted',
    status: 'rejected',
    history: { id: 91 },
    event: { id: 71 },
    snapshot: listing({ status: 'rejected', reject_reason: REASON }),
    source: 'portal-api',
    ...over,
  };
}

/**
 * A fake `staff.review_log` that enforces `review_log_once_idx` — (listing_id, reviewer_id, decision, at) — the
 * way Postgres does, so a replayed write lands on the stored row instead of forking a second verdict.
 */
function fakeReviews(opts = {}) {
  const state = {
    rows: [],
    events: [],
    calls: [],
    past: opts.past || [],
    lostReply: Boolean(opts.lostReply),
    alwaysFails: Boolean(opts.recordThrows),
    nextLogId: 1,
    nextEventId: 1,
  };

  return {
    state,
    async pastDecisions(listingId) {
      state.pastRead = listingId;
      return state.past;
    },
    async recordDecision(input) {
      state.calls.push(input);
      const key = `${input.listingId}|${input.reviewerId}|${input.decision}|${input.at}`;
      const clash = state.rows.find((row) => row.key === key);
      if (clash) return { log: clash.log, event: null, replay: true };
      if (state.alwaysFails) throw new Error('connection terminated unexpectedly');

      const log = { id: state.nextLogId++, at: input.at };
      const event = { id: state.nextEventId++, at: input.at };
      state.rows.push({ key, log, ...input });
      state.events.push({ ...input.event, review_log_id: log.id });
      if (state.lostReply && state.calls.length === 1) {
        // The transaction committed — audit row and event both landed — and only the reply was lost.
        throw new Error('socket hang up');
      }
      return { log, event, replay: false };
    },
  };
}

function fakeIdentity(opts = {}) {
  const cards = new Map([
    ['77', { id: '77', full_name: 'Naledi Dlamini', email: 'naledi@example.test', role: 'landlord', created_at: '2026-01-04T00:00:00.000Z', is_verified: true }],
    ['11', { id: '11', full_name: 'Admine van Riebeeck', email: 'admin@accofinder.test', role: 'admin' }],
    ...(opts.cards || []),
  ]);
  const state = { looked: [] };
  return {
    state,
    async users(ids) {
      state.looked.push(...(ids || []).filter(Boolean).map(String));
      const out = new Map();
      for (const id of ids || []) if (id && cards.has(String(id))) out.set(String(id), cards.get(String(id)));
      return out;
    },
    async user(id) { return id ? cards.get(String(id)) || null : null; },
  };
}

function fakePortal(opts = {}) {
  const state = {
    lists: [],
    details: [],
    transitions: [],
    rows: opts.rows || [listing()],
    total: opts.total === undefined ? 1 : opts.total,
    detailRow: opts.detailRow === undefined ? listing() : opts.detailRow,
    transition: opts.transition || null,
    transitionError: opts.transitionError || null,
    listError: opts.listError || null,
  };

  return {
    state,
    async list(filters) {
      state.lists.push(filters);
      if (state.listError) throw state.listError;
      return {
        listings: state.rows,
        total: state.total,
        page: filters.page,
        offset: (filters.page - 1) * filters.limit,
        source: 'portal-api',
      };
    },
    async detail(id) {
      state.details.push(id);
      if (!state.detailRow) return null;
      return { ...listing(), ...state.detailRow };
    },
    async transition(id, body) {
      state.transitions.push({ id, ...body });
      if (state.transitionError) throw state.transitionError;
      return state.transition || moved();
    },
    photo(value) {
      const raw = String(value || '').trim();
      if (!raw) return '';
      if (/^https?:\/\//i.test(raw)) return raw;
      const cleaned = raw.replace(/^\/+/, '');
      const relative = /^photos\//i.test(cleaned) ? cleaned : `photos/${cleaned}`;
      return `http://portal.accofinder.test/media/${relative}`;
    },
  };
}

function fakeNotify(opts = {}) {
  const state = { sends: [], result: opts.result || { ok: true, notification_id: 'n-1' } };
  return {
    state,
    async send(notice) {
      state.sends.push(notice);
      return state.result;
    },
  };
}

function fakeLogger() {
  const logs = { info: [], warn: [], error: [] };
  return {
    logs,
    info: (m) => logs.info.push(String(m)),
    warn: (m) => logs.warn.push(String(m)),
    error: (m) => logs.error.push(String(m)),
    debug: () => {},
  };
}

function harness(opts = {}) {
  const cfg = config(opts.config);
  const logger = fakeLogger();
  const reviews = opts.reviews || fakeReviews(opts);
  const portal = fakePortal(opts.portal || {});
  const identity = fakeIdentity(opts);
  const notify = opts.notify === null ? null : fakeNotify(opts.notify || {});
  const service = new ListingReviewService({ reviews, portal, identity, notify, config: cfg, logger });
  return { service, reviews, portal, identity, notify, config: cfg, logger };
}

/** A capture-shaped res, so a route's whole output (status, view, redirect, JSON body) can be asserted. */
function capture() {
  return {
    statusCode: null,
    redirected: null,
    rendered: null,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    redirect(code, url) { this.statusCode = code; this.redirected = url; return this; },
    render(view, data) { this.rendered = { view, data }; return this; },
    json(body) { this.payload = body; return this; },
    send(body) { this.payload = body; return this; },
    setHeader() { return this; },
    end() { return this; },
  };
}

// ------------------------------------------------------------------ the queue read

test('the queue passes its filters down to the listing desk and echoes them back for the view', async () => {
  const { service, portal } = harness({ portal: { total: 60 } });
  const result = await service.queue(ADMIN, { status: 'live', q: '  claremont  ', page: '3', limit: '25' });

  assert.deepEqual(portal.state.lists, [{ status: 'live', q: 'claremont', page: 3, limit: 25 }],
    'status, q, page and limit all reach GET /internal/listings, as one object');
  assert.equal(result.status, 'live');
  assert.equal(result.q, 'claremont');
  assert.equal(result.page, 3);
  assert.equal(result.limit, 25, 'the applied page size is what the view links with');
  assert.equal(result.pages, 3);
  assert.equal(result.hasOlder, false);
  assert.equal(result.source, 'portal-api', 'the queue still says where its rows came from');
});

test('an unfiltered queue is still staff\'s submitted page, 200 deep', async () => {
  const { service, portal } = harness();
  const result = await service.queue(ADMIN, {});
  assert.deepEqual(portal.state.lists[0], { status: 'submitted', q: '', page: 1, limit: 200 });
  assert.equal(result.status, 'submitted');
  assert.equal(result.page, 1);
  assert.equal(result.total, 1);
  assert.equal(result.rows[0].landlord_name, 'Naledi Dlamini', 'the provider is named from identity, not joined');
  assert.equal(result.rows[0].landlord_id, '77');
  assert.equal(result.rows[0].submitted_at, '2026-12-14T08:00:00.000Z');
});

test('a page size is clamped to what the listing desk will answer', async () => {
  const { service, portal } = harness();
  await service.queue(ADMIN, { limit: '9999' });
  assert.equal(portal.state.lists[0].limit, 500);
  await service.queue(ADMIN, { limit: '0', page: '-4', status: 'nonsense' });
  assert.equal(portal.state.lists[1].limit, 200, 'a nonsense page size falls back to the queue default');
  assert.equal(portal.state.lists[1].page, 1, 'a nonsense page to the first one');
  assert.equal(portal.state.lists[1].status, 'submitted', 'and a status the queue cannot hold to the queue');
});

test('reading the queue needs the back-office tier, not merely an ops session', async () => {
  const { service } = harness();
  await assert.rejects(() => service.queue(HOST, {}), (err) => err.status === 403 && err.code === 'forbidden');
  await assert.rejects(() => service.detail(HOST, '44'), (err) => err.status === 403);
  // A staff member who cannot decide may still read, which is the split §8 asked to keep rather than flatten.
  const result = await service.queue(STAFF_READER, {});
  assert.equal(result.rows.length, 1);
});

test('the JSON twin keeps staff\'s reply: count, total, source and the queue array', async () => {
  const { service } = harness();
  const controller = new ReviewController({ review: service });
  const res = capture();
  await controller.apiQueue({ user: ADMIN, query: {}, params: {} }, res);

  assert.deepEqual(Object.keys(res.payload), ['count', 'total', 'page', 'pages', 'status', 'q', 'source', 'queue']);
  assert.equal(res.payload.count, 1);
  assert.equal(res.payload.total, 1);
  assert.equal(res.payload.source, 'portal-api');
  assert.deepEqual(Object.keys(res.payload.queue[0]), [
    'id', 'title', 'status', 'type', 'category', 'city', 'rent_zar', 'period',
    'landlord', 'landlord_id', 'photos', 'submitted_at',
  ], 'a consumer of staff\'s /api/review-queue reads the same fields here');
});

test('the JSON queue read defaults to staff\'s 50 rows and clamps what it is given', async () => {
  const { service, portal } = harness();
  const controller = new ReviewController({ review: service });
  await controller.apiQueue({ user: ADMIN, query: {}, params: {} }, capture());
  assert.equal(portal.state.lists[0].limit, 50, 'the page asks for 200, the API for 50 — as staff did');
  await controller.apiQueue({ user: ADMIN, query: { limit: '900' }, params: {} }, capture());
  assert.equal(portal.state.lists[1].limit, 500);
});

test('a detail snapshot is the moderation view: listing, provider, history, past decisions, legal actions', async () => {
  const { service } = harness({ past: [{ id: 4, decision: 'reject', reason: REASON, at: '2026-12-13T09:00:00.000Z', reviewer_id: 11 }] });
  const snapshot = await service.detail(ADMIN, '44');

  assert.equal(snapshot.listing.status, 'submitted');
  assert.equal(snapshot.landlord.full_name, 'Naledi Dlamini');
  assert.equal(snapshot.source, 'portal-api');
  assert.equal(snapshot.photos[0].url, 'http://portal.accofinder.test/media/photos/cover.jpg');
  assert.equal(snapshot.history[0].by_user_name, 'Naledi Dlamini', 'the owner is named on their own transition');
  assert.equal(snapshot.decisions[0].reviewer_name, 'Admine van Riebeeck', 'and the reviewer on ours');
  assert.deepEqual(snapshot.past_rejections.map((d) => d.decision), ['reject']);
  assert.deepEqual(snapshot.actions.map((a) => a.decision), ['approve', 'reject'], 'what is legal from submitted');
  assert.equal(snapshot.actions[1].reason, 'required');
  assert.equal(snapshot.actions[1].min_reason, 10);
  assert.equal(snapshot.actions[1].target, 'rejected');
  assert.equal(snapshot.is_reviewable, true);
  assert.equal(snapshot.moderable, true);

  const live = fakePortal({ detailRow: listing({ status: 'live' }) });
  const svc2 = new ListingReviewService({ ...harness(), portal: live, reviews: fakeReviews(), identity: fakeIdentity(), notify: fakeNotify(), config: config(), logger: fakeLogger() });
  assert.equal(svc2.constructor.actionsFor('live').map((a) => a.decision).join(','), 'takedown');
  assert.equal(svc2.constructor.actionsFor('deactivated').map((a) => a.decision).join(','), 'restore');
  assert.deepEqual(svc2.constructor.actionsFor('rejected'), [], 'a rejected row is the provider\'s to edit, not ours');
});

test('a listing the desk does not have is a 404, and a made-up id never reaches it', async () => {
  const missing = harness({ portal: { detailRow: null } });
  await assert.rejects(() => missing.service.detail(ADMIN, '999'), (err) => err.status === 404 && err.code === 'not_found');
  assert.deepEqual(missing.portal.state.details, ['999'], 'a well-formed id is asked of portal, which says no');

  const junk = harness();
  await assert.rejects(() => junk.service.detail(ADMIN, '44; DROP'), (err) => err.status === 404);
  assert.equal(junk.portal.state.details.length, 0, 'an id that is not digits costs no call at all');
});

// ---------------------------------------------------------------- a decision writes

test('the audit row names the reviewing administrator, and so does the transition', async () => {
  const { service, reviews, portal } = harness();
  const out = await service.decide(ADMIN, '44', { decision: 'reject', reason: REASON });

  assert.deepEqual(portal.state.transitions[0], { id: '44', to: 'rejected', reason: REASON, by: 11 },
    'portal is told who decided, so listings.status_history carries the same account');

  assert.equal(reviews.state.calls.length, 1);
  const write = reviews.state.calls[0];
  assert.equal(write.reviewerId, 11, 'reviewer_id is the administrator, never the property owner');
  assert.equal(write.snapshot.decided_by, 11);
  assert.equal(write.snapshot.landlord_id, '77', 'the owner is recorded separately, as the row being acted on');
  assert.equal(write.snapshot.status, 'submitted', 'the snapshot is the pre-change state, not the target');
  assert.equal(write.snapshot.title, 'Garden flat in Claremont');
  assert.equal(write.decision, 'reject');
  assert.equal(write.reason, REASON);
  assert.ok(!Number.isNaN(new Date(write.at).getTime()), 'one timestamp per decision');

  const event = reviews.state.events[0];
  assert.equal(event.type, 'listing.status.changed');
  assert.equal(event.actor, 'staff:11', 'the outbox actor prefix consumers already parse, with the admin id after it');
  assert.deepEqual(event.payload, {
    listing_id: 44, from: 'submitted', to: 'rejected', by: 11, reason: REASON, title: 'Garden flat in Claremont',
  });

  assert.equal(out.decision, 'reject');
  assert.equal(out.status, 'rejected');
  assert.equal(out.from_status, 'submitted');
  assert.equal(out.review_log_id, '1');
  assert.equal(out.staff_event_id, '1');
  assert.equal(out.status_history_id, '91');
  assert.equal(out.market_event_id, '71');
  assert.equal(out.decision_source, 'portal-api');
  assert.equal(out.decided_by, 11);
  assert.equal(out.notified, true);
});

test('a decline without a reason is refused before the listing moves', async () => {
  const { service, portal, reviews } = harness();
  await assert.rejects(() => service.decide(ADMIN, '44', { decision: 'reject' }),
    (err) => err.status === 400 && err.code === 'reason_required' && /reason is required/.test(err.message));
  assert.equal(portal.state.transitions.length, 0, 'a refused decline cannot move a row');
  assert.equal(reviews.state.calls.length, 0, 'and cannot leave an audit trail behind');

  await assert.rejects(() => service.decide(ADMIN, '44', { decision: 'reject', reason: '   ' }),
    (err) => err.code === 'reason_required', 'whitespace is not a reason the provider can act on');
  await assert.rejects(() => service.decide(ADMIN, '44', { decision: 'reject', reason: 'too short' }),
    (err) => err.status === 400 && err.code === 'reason_too_short', 'and ten characters is the floor the form promises');
  await assert.rejects(() => service.decide(ADMIN, '44', { decision: 'takedown', reason: '' }),
    (err) => err.code === 'reason_required', 'a take-down needs its reason too');
});

test('the decision vocabulary is staff\'s, including the two notes the service fills in', async () => {
  const { service, reviews } = harness();
  await service.decide(ADMIN, '44', { decision: 'approve' });
  await service.decide(ADMIN, '44', { decision: 'restore' });
  assert.equal(reviews.state.calls[0].reason, 'Approved by staff review', 'the words the provider reads, unchanged');
  assert.equal(reviews.state.calls[1].reason, 'Restored by staff');
  assert.equal(reviews.state.calls[1].decision, 'restore');

  await assert.rejects(() => service.decide(ADMIN, '44', { decision: 'delete' }),
    (err) => err.status === 400 && err.code === 'invalid_decision');
  await assert.rejects(() => service.decide(ADMIN, '44', { decision: 'reject', reason: 'x'.repeat(2001) }),
    (err) => err.status === 400 && err.code === 'reason_too_long');
});

test('deciding is the administrator tier: a staff reader is refused before the desk is dialled', async () => {
  const { service, portal, reviews } = harness();
  await assert.rejects(() => service.decide(STAFF_READER, '44', { decision: 'reject', reason: REASON }),
    (err) => err.status === 403 && /administrator/.test(err.message));
  await assert.rejects(() => service.decide(null, '44', { decision: 'approve' }),
    (err) => err.status === 401, 'no session at all is the 401 core/SessionAuth.js would have answered with');
  assert.equal(portal.state.transitions.length, 0);
  assert.equal(reviews.state.calls.length, 0);
});

// ------------------------------------------------- one decision, one audit row

test('a lost reply is replayed onto the same row instead of writing a second verdict', async () => {
  const reviews = fakeReviews({ lostReply: true });
  const { service, logger } = harness({ reviews });
  const out = await service.decide(ADMIN, '44', { decision: 'reject', reason: REASON });

  assert.equal(reviews.state.calls.length, 2, 'the retry is a second attempt at the same write');
  assert.equal(reviews.state.calls[0].at, reviews.state.calls[1].at,
    'the timestamp is fixed once, which is what makes review_log_once_idx catch the replay');
  assert.equal(reviews.state.rows.length, 1, 'one verdict, one audit row');
  assert.equal(reviews.state.events.length, 1, 'and one outbox event');
  assert.equal(out.review_log_id, '1', 'the original row is what is reported back');
  assert.equal(out.staff_event_id, null, 'a replay committed no second event, and claiming one would be a lie');
  assert.equal(out.replay, true);
  assert.equal(out.notified, true, 'the notice still goes out: the decision itself succeeded');
  assert.ok(logger.logs.info.some((l) => /staff_event=replay:1/.test(l)), 'the log says it was a replay');
});

test('an audit write that never lands is a 502 naming the moved listing, not a silent success', async () => {
  const reviews = fakeReviews({ recordThrows: true });
  const { service, logger } = harness({ reviews });
  await assert.rejects(() => service.decide(ADMIN, '44', { decision: 'reject', reason: REASON }),
    (err) => err.status === 502 && err.details && err.details.code === 'audit_write_failed');
  assert.equal(reviews.state.calls.length, 3, 'three attempts, then the honest failure');
  assert.equal(reviews.state.rows.length, 0);
  assert.ok(logger.logs.error.some((l) => /review_log write FAILED/.test(l)));
});

test('a transition portal refuses costs no audit row', async () => {
  const { service, reviews } = harness({
    portal: { transitionError: new HttpError(409, 'illegal_transition', 'that listing has already been approved') },
  });
  await assert.rejects(() => service.decide(ADMIN, '44', { decision: 'approve' }), (err) => err.status === 409);
  assert.equal(reviews.state.calls.length, 0, 'a listing that did not move gets no verdict written for it');
});

test('a transition reply with no landlord_id is completed by one detail read before the row is written', async () => {
  const { service, reviews, portal } = harness({
    portal: { transition: moved({ snapshot: { id: '44', title: 'Garden flat in Claremont' } }) },
  });
  const out = await service.decide(ADMIN, '44', { decision: 'reject', reason: REASON });
  assert.deepEqual(portal.state.details, ['44'], 'exactly one follow-up read, then the write');
  assert.equal(reviews.state.calls[0].snapshot.landlord_id, '77', 'the owner is never left out of the audit row');
  assert.equal(out.notified, true);
});

test('a row that still names no landlord is reported, not quietly un-noticed', async () => {
  const { service, portal, reviews, logger } = harness({
    portal: {
      transition: moved({ snapshot: { id: '44', title: 'x' } }),
      detailRow: listing({ landlord_id: null }),
    },
  });
  await assert.rejects(() => service.decide(ADMIN, '44', { decision: 'reject', reason: REASON }),
    (err) => err.status === 502 && err.details.code === 'audit_snapshot_incomplete');
  assert.equal(reviews.state.rows.length, 1, 'the decision stands: the listing did move');
  assert.equal(portal.state.details.length, 1);
  assert.ok(logger.logs.error.some((l) => /was not notified/.test(l)));
});

// ------------------------------------------------------------------------- the mail

test('the notice is sent to the listing\'s owner with the text the provider will read', async () => {
  const { service, notify } = harness();
  const out = await service.decide(ADMIN, '44', { decision: 'reject', reason: REASON });

  assert.equal(notify.state.sends.length, 1);
  const sent = notify.state.sends[0];
  assert.equal(sent.recipient, '77', 'the owner is told, not the reviewer');
  assert.equal(sent.kind, 'listing.status');
  assert.deepEqual(sent.vars, {
    listing_title: 'Garden flat in Claremont', status: 'rejected', reason: REASON,
  }, 'the three values the engine composes the member-facing sentence from');
  assert.equal(sent.link, 'http://portal.accofinder.test/listings');
  assert.equal(out.notified, true);

  // Those keys are what services/notify renders its sentence from. If either side renames one, the mail silently
  // loses the reason the provider was promised, so the contract is checked here rather than trusted.
  const file = path.join(__dirname, '..', '..', 'notify', 'src', 'models', 'Templates.js');
  const template = fs.readFileSync(file, 'utf8');
  const block = template.slice(template.indexOf("'listing.status':")).slice(0, 700);
  assert.match(block, /v\.listing_title/, 'the body names the listing');
  assert.match(block, /v\.status/, 'the status picks the sentence');
  assert.match(block, /v\.reason/, 'and the moderator\'s reason is the part the provider acts on');
});

test('a dead notification engine cannot fail a decision that already happened', async () => {
  const { service, reviews } = harness();
  service.notify = { async send() { return { ok: false, problem: 'notify is not answering' }; } };
  const out = await service.decide(ADMIN, '44', { decision: 'approve' });
  assert.equal(reviews.state.rows.length, 1, 'the verdict and its audit row stand');
  assert.equal(out.status, 'live');
  assert.equal(out.notified, false, 'and the page can say the notice did not go');
});

// ----------------------------------------------------------------------- the pages

test('the queue page gets the applied filters so its links can carry them', async () => {
  const { service } = harness({ portal: { total: 400 } });
  const controller = new ReviewController({ review: service });
  const res = capture();
  await controller.board({ user: ADMIN, query: { status: 'live', q: 'claremont', page: '2' }, params: {} }, res);

  assert.equal(res.rendered.view, 'review_queue');
  assert.equal(res.rendered.data.result.status, 'live');
  assert.equal(res.rendered.data.result.q, 'claremont');
  assert.equal(res.rendered.data.result.page, 2);
  assert.equal(res.rendered.data.result.pages, 2);
  assert.equal(res.rendered.data.rows, res.rendered.data.result.rows);
  // views/review_queue.ejs builds every chip, row and page link from `query`, so a render without it would 500
  // the page rather than lose a filter: the raw query is a local, not an afterthought.
  assert.deepEqual(res.rendered.data.query, { status: 'live', q: 'claremont', page: '2' });
  const view = fs.readFileSync(path.join(__dirname, '..', 'src', 'views', 'review_queue.ejs'), 'utf8');
  assert.match(view, /fmt\.queryWithout\(\['page'\], query\)/, 'page links keep the open filters');
  assert.match(view, /`\/admin\/review\/\$\{id\}/, 'rows link to the ops detail route');
  assert.doesNotMatch(view, /partials\/tabs/, 'ops has no tabs partial to include');
  assert.doesNotMatch(view, /href="\/review|href="\/listing/, 'no staff-desk URL survives in the page');
});

test('a decision posted from the page redirects with the sentence, so a refresh cannot decide twice', async () => {
  const { service } = harness();
  const controller = new ReviewController({ review: service });
  const res = capture();
  await controller.decide(
    { user: ADMIN, params: { id: '44' }, body: { decision: 'reject', reason: REASON }, query: {} },
    res
  );
  assert.equal(res.statusCode, 303);
  const url = new URL(res.redirected, 'http://ops.accofinder.test');
  assert.equal(url.pathname, '/admin/review/44');
  assert.match(url.searchParams.get('notice'), /Rejected, with the reason sent/);
});

test('a decline refused for want of a reason re-renders the page with the sentence, not an error page', async () => {
  const { service } = harness();
  const controller = new ReviewController({ review: service });
  const res = capture();
  await controller.decide(
    { user: ADMIN, params: { id: '44' }, body: { decision: 'reject', reason: '' }, query: {} },
    res
  );
  assert.equal(res.statusCode, 400);
  assert.equal(res.rendered.view, 'review_detail');
  assert.match(res.rendered.data.error, /reason is required/);
});

test('the detail page is offered the buttons only to the tier that may use them', async () => {
  const { service } = harness();
  const controller = new ReviewController({ review: service });

  const adminRes = capture();
  await controller.detail({ user: ADMIN, params: { id: '44' }, isAdmin: true, query: {} }, adminRes);
  assert.equal(adminRes.rendered.data.canDecide, true);

  const readerRes = capture();
  await controller.detail({ user: STAFF_READER, params: { id: '44' }, isAdmin: false, query: {} }, readerRes);
  assert.equal(readerRes.rendered.data.canDecide, false,
    'the view hides the forms rather than leaving buttons that would 403');

  const view = fs.readFileSync(path.join(__dirname, '..', 'src', 'views', 'review_detail.ejs'), 'utf8');
  assert.match(view, /action="\/admin\/review\/<%=\s*l\.id\s*%>"/,
    'the form posts to the ops write route, which is the one registered behind formCsrf + adminPage');
  assert.match(view, /<form[^>]*method="post"/, 'a server-side post, because ops ships no staff.js fetch client');
  assert.match(view, /name="reason"/, 'the reason travels in the form the tier can submit');
  assert.doesNotMatch(view, /partials\/tabs|\/api\/review\//, 'no staff tabs partial and no client-side decide here');
});

test('both pages render under ops\'s own partials, with the moderation content in them', async () => {
  const ejs = require('ejs');
  const { ViewHelpers } = require('../src/core/ViewHelpers');
  const { service } = harness({
    past: [{ id: 4, decision: 'reject', reason: REASON, at: '2026-12-13T09:00:00.000Z', reviewer_id: 11 }],
  });
  const controller = new ReviewController({ review: service });
  const fmt = new ViewHelpers(config());
  const views = path.join(__dirname, '..', 'src', 'views');

  const queueRes = capture();
  await controller.board({ user: ADMIN, query: { status: 'live', q: 'claremont' }, params: {} }, queueRes);
  const queueHtml = await ejs.renderFile(path.join(views, 'review_queue.ejs'),
    { fmt, config: config(), user: ADMIN, ...queueRes.rendered.data });
  assert.match(queueHtml, /href="\/admin\/review\/44\?status=live&amp;q=claremont"/,
    'the row link is the ops detail route and carries the open filters');
  assert.match(queueHtml, /Garden flat in Claremont/);
  assert.match(queueHtml, /portal-api/, 'the page says where the rows came from');

  const detailRes = capture();
  await controller.detail({ user: ADMIN, params: { id: '44' }, isAdmin: true, query: {} }, detailRes);
  const detailHtml = await ejs.renderFile(path.join(views, 'review_detail.ejs'),
    { fmt, config: config(), user: ADMIN, ...detailRes.rendered.data });
  assert.match(detailHtml, /action="\/admin\/review\/44"/);
  assert.match(detailHtml, /name="decision" value="reject"/, 'rejecting is offered from submitted');
  assert.match(detailHtml, /Admine van Riebeeck/, 'the past decision names the administrator who made it');
  assert.match(detailHtml, /Naledi Dlamini/, 'and the listing names its owner, as the subject not the author');
});

test('the JSON decision reply is the proof of the two-phase write', async () => {
  const { service } = harness();
  const controller = new ReviewController({ review: service });
  const res = capture();
  await controller.apiDecide(
    { user: ADMIN, params: { listing_id: '44' }, body: { decision: 'reject', reason: REASON } },
    res
  );
  assert.equal(res.payload.ok, true);
  for (const key of ['listing_id', 'from_status', 'status', 'decision', 'reason', 'reviewed_at',
    'review_log_id', 'staff_event_id', 'status_history_id', 'market_event_id', 'decision_source', 'notified']) {
    assert.ok(key in res.payload, `${key} is part of staff's reply and consumers read it`);
  }
});

// ---------------------------------------------------------------- what these write

test('the moderation queries name the schema they belong to, and collide on the unique index', () => {
  const sql = fs.readFileSync(path.join(__dirname, '..', 'src', 'repositories', 'ReviewRepo.js'), 'utf8');
  assert.match(sql, /INSERT INTO staff\.review_log/, 'the audit table stays staff\'s — no new table in this phase');
  assert.match(sql, /INSERT INTO staff\.events/, 'and so does the outbox consumers already tail');
  assert.match(sql, /ON CONFLICT \(listing_id, reviewer_id, decision, at\) DO NOTHING/);
  assert.match(sql, /FROM staff\.review_log/i, 'the reads are qualified too: ops\' pool serves two schemas');
  assert.match(sql, /withTransaction/, 'audit row and event commit together or not at all');
  assert.doesNotMatch(sql, /SET\s+search_path/i, 'this service does not reconfigure the connection');
});

test('the listing reads go to portal\'s internal contract, with the reviewer named', async () => {
  const calls = [];
  const http = {
    async get(p, headers, opts) { calls.push({ method: 'GET', p, headers, opts }); return { status: 200, data: { listings: [listing()], total: 1 } }; },
    async post(p, body, headers) { calls.push({ method: 'POST', p, body, headers }); return { status: 200, data: moved() }; },
  };
  const portal = new PortalClient({ config: config(), logger: fakeLogger(), http });

  const out = await portal.list({ status: 'submitted', q: 'claremont', page: 2, limit: 25 });
  assert.equal(calls[0].p, '/internal/listings');
  assert.deepEqual(calls[0].opts.query, { status: 'submitted', q: 'claremont', page: 2, limit: 25 });
  assert.equal(calls[0].headers['X-Internal-Token'], 'dev-secret');
  assert.equal(out.listings[0].landlord_id, '77');
  assert.equal(out.total, 1);
  assert.equal(out.source, 'portal-api');

  const back = await portal.transition('44', { to: 'rejected', reason: REASON, by: 11 });
  assert.equal(calls[1].p, '/internal/listings/44/transition');
  assert.deepEqual(calls[1].body, { to: 'rejected', reason: REASON, by: 11 });
  assert.equal(calls[1].headers['X-Acting-User'], '11', '§8: a transition names the account that asked');
  assert.equal(back.from, 'submitted');
  assert.equal(back.history.id, 91, 'the reply carries portal\'s status_history row so the JSON can prove it');

  assert.equal(portal.photo('photos/a.jpg'), 'http://portal.accofinder.test/media/photos/a.jpg');
  assert.equal(portal.photo('a.jpg'), 'http://portal.accofinder.test/media/photos/a.jpg', 'the photos/ prefix is not doubled');
  assert.equal(portal.photo('http://cdn.test/x.jpg'), 'http://cdn.test/x.jpg', 'an absolute url from §8.1 loads as-is');
  assert.equal(portal.photo(''), '');
});

test('a portal without the internal endpoints fails as unavailable instead of reading a second source', async () => {
  const missing = new PortalClient({
    config: config(),
    logger: fakeLogger(),
    http: { async get() { return { status: 404, data: { error: { code: 'not_found', message: 'No listing with that id' } } }; } },
  });
  assert.equal(await missing.detail('44'), null, 'portal\'s own not_found is a missing row, not a broken desk');

  const absent = new PortalClient({ config: config(), logger: fakeLogger(), http: { async get() { return { status: 405, data: null }; } } });
  await assert.rejects(() => absent.list({}), (err) => err.status === 503 && /serves no/.test(err.message));

  const refusing = new PortalClient({
    config: config(),
    logger: fakeLogger(),
    http: { async get() { return { status: 422, data: { error: { code: 'invalid_status', message: 'unknown status', details: { status: 'nope' } } } }; } },
  });
  await assert.rejects(() => refusing.list({}), (err) => err.status === 422 && err.details.status === 'nope',
    'a 422 keeps its field messages, the way staff surfaced them');
});

test('the repository is built the way ops builds one, from the pool only', async () => {
  const seen = [];
  // ops' core/Db.js hands a transaction as an object with the same all/one methods, so the fake answers
  // `work(this)`: the repo must qualify every table itself rather than rely on a search_path.
  const db = {
    async all(text, params) { seen.push({ text, params }); return []; },
    async one(text, params) {
      seen.push({ text, params });
      if (/INSERT INTO staff\.review_log/i.test(text)) return { id: 501, at: params[5] };
      if (/INSERT INTO staff\.events/i.test(text)) return { id: 601, at: '2026-12-16T00:00:00.000Z' };
      return null;
    },
    async withTransaction(work) { return work(this); },
  };
  const reviews = new ReviewRepo({ db });
  await reviews.pastDecisions('44');
  assert.equal(seen[0].params[0], '44');
  assert.match(seen[0].text, /ORDER BY at DESC, id DESC/, 'newest decision first, as staff read it');

  const input = {
    listingId: '44', reviewerId: 11, decision: 'reject', reason: REASON,
    snapshot: { title: 'x' }, event: { type: 'listing.status.changed', actor: 'staff:11', payload: {} },
    at: '2026-12-16T00:00:00.000Z',
  };
  const written = await reviews.recordDecision(input);
  assert.equal(written.replay, false, 'an insert that returns a row is a new verdict');
  assert.equal(written.log.id, 501);
  assert.equal(written.event.id, 601, 'the audit row and its outbox event are one transaction');
  const insert = seen[seen.length - 2].text;
  assert.match(insert, /INSERT INTO staff\.review_log[\s\S]*\$5::jsonb[\s\S]*\$6::timestamptz/);
  assert.equal(seen[seen.length - 2].params[4], JSON.stringify({ title: 'x' }), 'the snapshot is stored as jsonb');
  assert.equal(seen[seen.length - 2].params[1], 11, 'the row is attributed to the reviewing administrator');

  // The clash branch: the unique index refused the row, so the stored one is read back and no event is written.
  const clash = [];
  const replayDb = {
    async all(text, params) { clash.push({ text, params }); return []; },
    async one(text, params) {
      clash.push({ text, params });
      return /SELECT id, at FROM staff\.review_log/i.test(text) ? { id: 501, at: params[3] } : null;
    },
    async withTransaction(work) { return work(this); },
  };
  const again = await new ReviewRepo({ db: replayDb }).recordDecision(input);
  assert.equal(again.replay, true);
  assert.equal(again.log.id, 501, 'the original row is what comes back');
  assert.equal(again.event, null, 'a replayed decision writes no second event');
  assert.equal(clash.filter((q) => /INSERT INTO staff\.events/i.test(q.text)).length, 0);
});
