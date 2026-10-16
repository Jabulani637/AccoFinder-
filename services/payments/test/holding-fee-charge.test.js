'use strict';

/**
 * A holding fee (docs/hybrid-pricing-brief.md §2) is money the platform takes IN from a
 * seeker when one side accepts a negotiated price, so the agreed unit comes off the
 * market. It is refundable and it is held, not earned — the same revenue policy as a
 * deposit (Charge.isHeld), which is why it is a SEPARATE kind rather than a deposit
 * alias. This test drives the real internal entry point the portal service calls:
 *
 *   POST /internal/charges {user_id, kind:"holding_fee", amount_zar, listing_id,
 *                           metadata:{negotiation_id, application_id, agreed_rent_zar},
 *                           initiate:true}
 *
 * through Validators → ChargeService → (an in-memory stand-in for ChargeRepo) → StubGateway,
 * and asserts the two things the ledger cares about:
 *   1. it is accepted and the negotiation metadata survives onto the charge, and
 *   2. it is not double-charged. There is deliberately NO create-time de-dupe — a portal
 *      retry raises a second pending row, exactly as application_fee / deposit already
 *      behave — so the "pay it once" guarantee lives where every other kind keeps it:
 *      ChargeRepo.pendingFor reuse (checkout never mints a new charge) and the
 *      deterministic reference (an outbound gateway retry re-uses the same reference).
 */
const test = require('node:test');
const assert = require('node:assert/strict');

const { Money } = require('../src/core/Money');
const { Charge } = require('../src/models/Charge');
const { ChargeService } = require('../src/services/ChargeService');
const { InternalController } = require('../src/controllers/InternalController');
const { StubGateway } = require('../src/gateways/StubGateway');

const config = { platformFeePct: 10, currency: 'ZAR', publicUrl: 'http://pay.accofinder.localhost' };

function silentLogger() {
  const noop = () => {};
  const l = { info: noop, warn: noop, error: noop, debug: noop };
  l.child = () => l;
  return l;
}

/** In-memory stand-in for ChargeRepo, plus the pg `tx` handle it is called through. */
function makeStore() {
  const rows = new Map();
  let seq = 0;
  const db = {
    withTransaction: async (fn) => fn(db),
    one: async () => null,
    all: async () => [],
  };
  const charges = {
    async insert(_tx, { userId, kind, listingId, requestId, amountCents, receipt = {} }) {
      seq += 1;
      const row = {
        id: seq,
        user_id: Number(userId),
        kind: String(kind),
        listing_id: listingId === null || listingId === undefined ? null : Number(listingId),
        request_id: requestId === null || requestId === undefined ? null : Number(requestId),
        amount_zar: Money.sql(amountCents),
        status: 'pending',
        gateway_ref: null,
        receipt,
        created_at: new Date(),
        updated_at: new Date(),
      };
      rows.set(row.id, row);
      return { ...row };
    },
    async mergeReceipt(_handle, { chargeId, receiptPatch = {}, dropReceiptKeys = [] }) {
      const row = rows.get(Number(chargeId));
      if (!row) return null;
      row.receipt = { ...(row.receipt || {}), ...receiptPatch };
      for (const key of dropReceiptKeys) delete row.receipt[key];
      row.updated_at = new Date();
      return { ...row };
    },
    async pendingFor({ userId, kind, listingId = null, requestId = null }) {
      let best = null;
      for (const row of rows.values()) {
        if (row.user_id !== Number(userId)) continue;
        if (row.kind !== String(kind)) continue;
        if (!['pending', 'auth'].includes(row.status)) continue;
        if (listingId !== null && listingId !== undefined && row.listing_id !== Number(listingId)) continue;
        if (requestId !== null && requestId !== undefined && row.request_id !== Number(requestId)) continue;
        if (!best || row.id > best.id) best = row;
      }
      return best ? { ...best } : null;
    },
    async find({ chargeId }) {
      const row = rows.get(Number(chargeId));
      return row ? { ...row } : null;
    },
    async search() { return []; },
    async listForUser() { return []; },
    byGatewayRef: async () => null,
  };
  return { db, charges, rows };
}

function makeChargeService(store) {
  const gateway = new StubGateway({ config, logger: silentLogger() });
  return new ChargeService({
    db: store.db,
    config,
    logger: silentLogger(),
    gateway,
    charges: store.charges,
    ledger: { insertHistory: async () => {}, insertEvent: async () => {} },
    payers: { ensure: async () => ({ customer_ref: 'CUS_TEST', default_auth_id: null }) },
    identity: { user: async () => ({}), emailFor: () => 'seeker@accofinder.invalid' },
    plans: { byCode: async () => null },
  });
}

function makeController(charges) {
  return new InternalController({
    config,
    logger: silentLogger(),
    identity: { user: async () => null },
    charges,
    payouts: {},
    subscriptions: { planByCode: async () => null },
    billing: {},
    usage: {},
    ledger: { historyFor: async () => [] },
  });
}

function captureRes() {
  return {
    statusCode: 200,
    jsonBody: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.jsonBody = body; return this; },
  };
}

function internalChargeRequest(overrides = {}) {
  return {
    body: {
      user_id: 42,
      kind: 'holding_fee',
      amount_zar: 500,
      listing_id: 991,
      metadata: { negotiation_id: 1, application_id: 7, agreed_rent_zar: 6100 },
      initiate: true,
      ...overrides,
    },
    internal: { actor: 'service:portal' },
  };
}

async function postInternalCharges(controller, body) {
  const req = { body, internal: { actor: 'service:portal' } };
  const res = captureRes();
  await controller.createCharge(req, res, (err) => { throw err; });
  return res;
}

test('holding_fee is a real kind, held (not earned) like a deposit', () => {
  assert.ok(Charge.isKind('holding_fee'));
  assert.equal(Charge.kindLabel('holding_fee'), 'Holding fee');
  assert.equal(Charge.feePolicy('holding_fee'), 'none');
  assert.equal(Charge.isHeld('holding_fee'), true);
  // 50000 cents booked as a holding: no commission, and nothing recognised as revenue.
  const fee = Charge.feeOf('holding_fee', 50000, 10);
  assert.equal(fee.policy, 'none');
  assert.equal(fee.platform_fee_zar, '0.00');
  assert.equal(fee.net_zar, '500.00');
  assert.equal(fee.platform_revenue_zar, '0.00');
});

test('POST /internal/charges {kind:"holding_fee"} is accepted and carries the negotiation metadata', async () => {
  const store = makeStore();
  const controller = makeController(makeChargeService(store));
  const res = await postInternalCharges(controller, internalChargeRequest().body);

  assert.equal(res.statusCode, 201);
  const { charge, checkout_url: checkoutUrl, reference, gateway, fee } = res.jsonBody;

  assert.equal(charge.kind, 'holding_fee');
  assert.equal(charge.kind_label, 'Holding fee');
  assert.equal(charge.status, 'pending');
  assert.equal(charge.amount_zar, 500);
  assert.equal(charge.listing_id, 991);

  // metadata survives onto the charge, untouched by the money rules.
  assert.equal(charge.meta.negotiation_id, 1);
  assert.equal(charge.meta.application_id, 7);
  assert.equal(charge.meta.agreed_rent_zar, 6100);
  assert.equal(charge.meta.listing_id, 991);

  // refundable holding: held, not earned — the same revenue treatment as a deposit.
  assert.equal(fee.policy, 'none');
  assert.equal(fee.platform_fee_zar, '0.00');
  assert.equal(fee.platform_revenue_zar, '0.00');

  // a holding fee gets its own reference tag (GatewayAdapter.referenceFor), not the fallback.
  assert.match(reference, /^CFHF\d+/);
  assert.ok(checkoutUrl, 'stub checkout_url is returned');
  assert.equal(gateway.ok, true);
  assert.equal(store.rows.size, 1);
});

test('a holding fee is not double-charged: checkout reuses the one pending charge', async () => {
  const store = makeStore();
  const charges = makeChargeService(store);
  const controller = makeController(charges);

  const first = await postInternalCharges(controller, internalChargeRequest().body);
  const firstId = first.jsonBody.charge.id;

  // create() has no de-dupe for ANY kind — a portal retry raises a second pending row,
  // exactly as application_fee / deposit do. That is intentional and left untouched.
  const second = await postInternalCharges(controller, internalChargeRequest().body);
  assert.notEqual(second.jsonBody.charge.id, firstId);
  assert.equal(store.rows.size, 2);
  const newestId = Math.max(firstId, second.jsonBody.charge.id);

  // The "pay it once" guarantee lives in pendingFor: browser checkout reuses the newest
  // pending holding fee for that listing rather than minting a charge of its own.
  const before = store.rows.size;
  const paid = await charges.checkoutForUser({ id: 42 }, { kind: 'holding_fee', listing_id: 991 });
  assert.equal(paid.reused, true);
  assert.equal(paid.charge.id, newestId);
  assert.equal(store.rows.size, before, 'checkout must not create a new charge row');

  // And the reference is deterministic per charge id, so an outbound gateway retry after
  // an outage re-uses the same reference instead of starting a second collection.
  assert.equal(ChargeService.referenceFor('holding_fee', newestId), ChargeService.referenceFor('holding_fee', newestId));
  assert.notEqual(ChargeService.referenceFor('holding_fee', newestId), ChargeService.referenceFor('holding_fee', newestId + 1));
});
