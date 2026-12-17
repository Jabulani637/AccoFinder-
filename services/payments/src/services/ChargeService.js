'use strict';
const crypto = require('crypto');
const { Charge } = require('../models/Charge');
const { Money } = require('../core/Money');
const { HttpError } = require('../core/HttpError');
const { IdentityClient } = require('../core/IdentityClient');
const { Validators } = require('../core/Validators');
const { GatewayAdapter } = require('../gateways/GatewayAdapter');

/**
 * ChargeService — money IN: creating a charge and asking the gateway to start collecting
 * it. Nothing here changes a charge's STATUS except by handing a verified gateway event
 * to WebhookService (CONTRACTS §5: "Only webhooks move charge/payout states"), which is
 * why this class has no markPaid().
 *
 * The gateway call is made OUTSIDE any transaction — a 6-second network timeout must
 * never hold a row lock on the ledger. The row is committed first (`pending`), then
 * initiation is recorded; if the gateway is down the row still exists, the response
 * carries `checkout_url: null` + a retry path, and the breaker stops us queueing up
 * behind an outage (ARCHITECTURE §9.1).
 */
class ChargeService {
  constructor({ db, config, logger, gateway, charges, ledger, payers, identity, plans }) {
    this.db = db;
    this.config = config;
    this.logger = logger.child ? logger.child('charge') : logger;
    this.gateway = gateway;
    this.charges = charges;
    this.ledger = ledger;
    this.payers = payers;
    this.identity = identity;
    this.plans = plans;
  }

  /** Stable per charge: an outbound retry re-uses the reference, so it cannot double-charge. */
  static referenceFor(kind, id) {
    const salt = crypto.createHash('sha1').update(`${kind}:${id}`).digest('hex');
    return GatewayAdapter.referenceFor(kind, id, salt);
  }

  static refundReference(id) {
    const salt = crypto.createHash('sha1').update(`refund:${id}`).digest('hex');
    return `CFRF${id}${salt.slice(0, 8).toUpperCase()}`;
  }

  /**
   * Who moved this money, in the shape `payments.money_history.actor` and the audit trail carry.
   *
   * The prefix is the §6 question — was this a person acting on their own account or platform staff acting on
   * somebody else's — and it is answered from the `staff` grant, not from the role mirror (#59). An administrator
   * whose row reads `manager`, or a reviewer promoted to admin by a register write, must not be recorded as an
   * ordinary user, and a member acting for themselves must not be recorded as staff because an old label says so.
   */
  static actorOf(actor) {
    if (!actor) return 'system';
    if (typeof actor === 'string') return actor.slice(0, 60);
    const id = Number(actor.id || actor.user_id);
    if (!Number.isFinite(id)) return 'system';
    return (IdentityClient.holds(actor, 'staff', 'admin') ? 'staff:' : 'user:') + id;
  }

  static toId(value, message = 'Sign in again to continue') {
    const id = Number.parseInt(String(value === undefined ? '' : value), 10);
    if (!Number.isFinite(id) || id <= 0) throw HttpError.unauthenticated(message);
    return id;
  }

  /** pg row → JSON shape, with absolute/relative checkout link made usable. */
  shape(row) {
    const json = Charge.fromRow(row);
    if (json && json.checkout_url) json.checkout_external = /^https?:\/\//i.test(json.checkout_url);
    return json;
  }

  /**
   * The outbox body for one charge row. An instance method over the static `eventPayload` for one reason:
   * the obligation rail settles a confirmed DebiCheck debit by walking this same machine, and it needs the
   * exact payload a gateway delivery writes — while services here are composed by the root and do not require
   * each other's modules. One shape, one owner, no new dependency.
   */
  payloadOf(row, { actor = null } = {}) {
    return ChargeService.eventPayload(row, { actor });
  }

  // --------------------------------------------------------------- creation

  /**
   * The single entry point for "make money exist". Callers: /internal/charges (another
   * service's price) and the browser checkout for a plan charge (OUR price, from the
   * `plan` table). `amountCents` is never taken from a browser for any other kind.
   *
   * `tx` is for the one caller that is already inside a money transaction: a DebiCheck collection the bank
   * has confirmed is money that arrived, whose bill has to move in the SAME commit — otherwise there is a
   * window in which the ledger says the debit succeeded and the guest's statement still says the rent is
   * owing. Passing one changes exactly two things, and both are safety rules rather than conveniences: the
   * rows are written on the caller's transaction instead of a new one, and nothing is ever initiated. A
   * gateway call inside somebody else's transaction would hold that transaction's row locks open for the
   * length of the network (§ the header comment), and a bank debit has no checkout to open anyway — the
   * money was taken at the guest's own bank, under a consent they signed.
   */
  async create({ userId, kind, amountCents, listingId = null, requestId = null, meta = {}, actor = 'system', initiate = true, savedCard = false, tx = null }) {
    if (!Charge.isKind(kind)) throw HttpError.validation('kind must be one of the §8.4 charge kinds', { kind: `Unknown kind "${kind}".` });
    const cents = Money.round(Number(amountCents) || 0);
    if (cents < 1) throw HttpError.validation('amount must be at least R 0.01', { amount_zar: 'Amount must be positive.' });
    if (!Money.withinRange(cents)) throw HttpError.validation(`amount exceeds the NUMERIC(12,2) range (max ${Money.format(Money.MAX_ZAR)})`, { amount_zar: 'Amount too large.' });

    const on = tx || this.db;
    const payer = await this.payers.ensure(on, { userId, gateway: this.gateway.name });
    const receipt = Charge.receiptOf({
      kind,
      amountCents: cents,
      feePct: this.config.platformFeePct,
      meta: { ...meta, listing_id: listingId, request_id: requestId },
    });
    // What the GATEWAY is asked for is not always the face amount the caller named: a surcharge kind adds
    // the platform's fee on top, and the face must stay the face (a host's booking money cannot quietly
    // shrink because we charge for ourselves). `receipt.fee` records both numbers, so the row's
    // `amount_zar` being larger than the obligation is explainable on the receipt, in the API and in the
    // outbox event — and every later comparison (webhook amount, refund amount, payout cap) reads the
    // stored gross, never the caller's face, because that is the number the gateway actually holds.
    const collectCents = Charge.collectCents(kind, cents, this.config.platformFeePct);
    if (!Money.withinRange(collectCents)) {
      throw HttpError.validation(`amount plus the platform fee exceeds the NUMERIC(12,2) range (max ${Money.format(Money.MAX_ZAR)})`, { amount_zar: 'Amount too large.' });
    }

    const write = async (target) => {
      const created = await this.charges.insert(target, {
        userId, kind, listingId, requestId, amountCents: collectCents, receipt,
      });
      await this.ledger.insertHistory(target, {
        table: 'charge', rowId: Number(created.id), fromState: null, toState: 'pending', actor,
      });
      await this.ledger.insertEvent(target, {
        type: 'charge.created',
        actor: String(userId),
        payload: ChargeService.eventPayload(created, { actor }),
      });
      return created;
    };
    const row = tx ? await write(tx) : await this.db.withTransaction(write);

    this.logger.info(`charge #${row.id} ${kind} created user=${userId} by=${actor} payer=${payer ? 'ok' : 'pending'}`);
    if (tx || !initiate) {
      return { charge: this.shape(row), row, checkout_url: null, reference: null, gateway: { ok: true, skipped: true } };
    }

    const attempt = await this.initiate(row, { actor, savedCard });
    return {
      charge: this.shape(attempt.row || row),
      row: attempt.row || row,
      checkout_url: attempt.checkout_url || null,
      reference: attempt.reference || null,
      gateway: { ok: attempt.ok, ...(attempt.problem ? { problem: attempt.problem, code: attempt.code } : {}) },
    };
  }

  /**
   * Ask the gateway to start collecting a charge we already saved. Safe to call again:
   * the reference is deterministic and the row's own status decides what is possible.
   */
  async initiate(row, { actor = 'system', savedCard = false } = {}) {
    const chargeId = Number(row.id);
    const cents = Money.centsOf(row.amount_zar);

    if (!Charge.fromRow(row).can_pay) {
      return { ok: false, row, problem: `charge #${chargeId} is "${row.status}", so there is nothing to initiate`, code: 'not_payable' };
    }

    // A tripped gateway breaker is a fast, honest "no" — no queueing behind an outage.
    if (this.gateway.breaker && !this.gateway.breaker.available) {
      const problem = `gateway breaker is open (${this.gateway.breaker.lastProblem || 'recent failures'})`;
      await this.recordGatewayError(chargeId, problem);
      this.logger.warn(`initiation skipped charge=${chargeId} ${problem}`);
      return { ok: false, row, problem, code: 'gateway_circuit_open' };
    }

    const payer = await this.payers.ensure(this.db, { userId: row.user_id, gateway: this.gateway.name });
    const card = await this.identity.user(row.user_id);
    const email = this.identity.emailFor(card, row.user_id);
    const reference = ChargeService.referenceFor(row.kind, chargeId);

    let authCode = null;
    if (savedCard) {
      authCode = payer && payer.default_auth_id ? payer.default_auth_id : null;
      if (!authCode) {
        return { ok: false, row, problem: 'no saved card on this account — pay once with a new card first', code: 'no_saved_card' };
      }
    }

    const metadata = {
      ...Charge.metaOfJson(row),
      charge_id: chargeId,
      user_id: Number(row.user_id),
      kind: row.kind,
      listing_id: row.listing_id === null || row.listing_id === undefined ? null : Number(row.listing_id),
      request_id: row.request_id === null || row.request_id === undefined ? null : Number(row.request_id),
      amount_zar: Money.sql(cents),
    };
    delete metadata.amount;

    try {
      const initiation = await this.gateway.initiateCharge({
        charge: row,
        amountCents: cents,
        email,
        reference,
        metadata,
        authCode,
        customerRef: payer ? payer.customer_ref : null,
      });
      if (initiation.customer_ref && payer && !payer.customer_ref) {
        await this.payers.setCustomerRef(this.db, { userId: row.user_id, customerRef: initiation.customer_ref });
      }
      const initiationPatch = {
        initiation: {
          at: new Date().toISOString(),
          gateway: initiation.gateway || this.gateway.name,
          reference: initiation.reference || reference,
          checkout_url: initiation.checkout_url || null,
          customer_ref: initiation.customer_ref || null,
        },
      };
      // The sanitised gateway answer (includes a saved-card authorization when there is
      // one) is stored alongside, never merged into `initiation`.
      if (initiation.raw && Object.keys(initiation.raw).length) initiationPatch.gateway = initiation.raw;
      const merged = await this.charges.mergeReceipt(this.db, {
        chargeId,
        receiptPatch: initiationPatch,
        dropReceiptKeys: ['gateway_error'],
      });
      this.logger.info(`charge #${chargeId} initiated via ${this.gateway.name} ref=${reference}`);
      return {
        ok: true,
        row: merged || row,
        checkout_url: initiation.checkout_url || null,
        reference: initiation.reference || reference,
      };
    } catch (err) {
      const problem = `${err.code ? `${err.code}: ` : ''}${err.message || 'gateway refused'}`.slice(0, 300);
      await this.recordGatewayError(chargeId, problem);
      // 424-style degrade: the row is saved, the failure is surfaced, nothing cascades.
      this.logger.error(`charge #${chargeId} initiation failed: ${problem}`);
      return { ok: false, row, problem, code: err.code || 'gateway_unavailable', reference };
    }
  }

  async recordGatewayError(chargeId, problem) {
    try {
      await this.charges.mergeReceipt(this.db, {
        chargeId,
        receiptPatch: { gateway_error: { at: new Date().toISOString(), message: String(problem).slice(0, 300) } },
      });
    } catch (err) {
      this.logger.error(`could not record gateway error on charge #${chargeId}: ${err.message}`);
    }
  }

  // ---------------------------------------------------------- browser checkout

  /**
   * POST /api/mine/checkout (CONTRACTS §4). A browser names a kind and plain ids — it
   * never names an amount:
   *   `plan`        → price read from `payments.plan`, charge created here
   *   anything else → the pending charge another service raised via /internal/charges,
   *                   looked up by (kind, listing_id|request_id) and owned by this user
   */
  async checkoutForUser(user, input = {}) {
    const { values, errors } = Validators.checkout(input || {});
    if (Object.keys(errors).length) throw HttpError.validation('Check the highlighted fields', errors);
    const userId = ChargeService.toId(user.id);

    if (values.charge_id) {
      const row = await this.charges.findOwned({ userId, chargeId: values.charge_id });
      if (!row) throw HttpError.notFound('No such charge on your account');
      const attempt = await this.initiate(row, { actor: ChargeService.actorOf(user), savedCard: values.use_saved_card });
      if (!attempt.ok && attempt.code !== 'gateway_circuit_open' && attempt.code !== 'gateway_unavailable') {
        throw HttpError.conflict('not_payable', attempt.problem || 'This charge cannot be paid right now');
      }
      return {
        charge: this.shape(attempt.row || row),
        checkout_url: attempt.checkout_url || null,
        reference: attempt.reference || ChargeService.referenceFor(row.kind, row.id),
        gateway: { ok: attempt.ok, ...(attempt.problem ? { problem: attempt.problem, code: attempt.code } : {}) },
        reused: true,
      };
    }

    if (!values.kind) throw HttpError.validation('kind is required', { kind: 'Choose what you are paying for.' });

    if (values.kind === 'plan') {
      const plan = await this.plans.byCode(values.plan_code);
      if (!plan) throw HttpError.notFound(`Unknown plan "${values.plan_code}"`);
      const existing = await this.findPendingPlanCharge(userId, plan.code);
      let row = existing;
      if (!row) {
        if (!plan.amount_cents) {
          throw HttpError.conflict(
            'plan_is_free',
            `${plan.name} costs nothing, so there is nothing to charge — switching to it cancels your paid plan instead (POST /api/mine/subscription).`,
            { plan_code: plan.code }
          );
        }
        // Price from `payments.plan`, never from the request body (§8.4 plan charges).
        // create(initiate:false) writes row + money_history + charge.created together.
        const created = await this.create({
          userId,
          kind: 'plan',
          amountCents: plan.amount_cents,
          meta: { plan_code: plan.code, period: plan.period },
          actor: ChargeService.actorOf(user),
          initiate: false,
        });
        row = created.row;
      }
      const attempt = await this.initiate(row, { actor: ChargeService.actorOf(user), savedCard: values.use_saved_card });
      return {
        charge: this.shape(attempt.row || row),
        checkout_url: attempt.checkout_url || null,
        reference: attempt.reference || ChargeService.referenceFor('plan', row.id),
        gateway: { ok: attempt.ok, ...(attempt.problem ? { problem: attempt.problem, code: attempt.code } : {}) },
        plan,
        reused: !!existing,
      };
    }

    const pending = await this.charges.pendingFor({
      userId,
      kind: values.kind,
      listingId: values.listing_id,
      requestId: values.request_id,
    });
    if (!pending) {
      throw HttpError.conflict(
        'charge_required',
        values.kind === 'invoice'
          ? 'There is no open invoice for that job yet — the provider completes the job and the platform raises the invoice.'
          : 'Nothing is owed for that listing yet. The application fee or deposit is raised when you apply; a holding fee is raised when one side accepts a price.',
        { kind: values.kind, listing_id: values.listing_id, request_id: values.request_id }
      );
    }
    const attempt = await this.initiate(pending, { actor: ChargeService.actorOf(user), savedCard: values.use_saved_card });
    return {
      charge: this.shape(attempt.row || pending),
      checkout_url: attempt.checkout_url || null,
      reference: attempt.reference || ChargeService.referenceFor(pending.kind, pending.id),
      gateway: { ok: attempt.ok, ...(attempt.problem ? { problem: attempt.problem, code: attempt.code } : {}) },
      reused: true,
    };
  }

  async findPendingPlanCharge(userId, planCode) {
    const rows = await this.charges.search({ userId, kind: 'plan', statuses: ['pending', 'auth'], limit: 20 });
    return rows.find((r) => Charge.metaOfJson(r).plan_code === planCode) || null;
  }

  // -------------------------------------------------------------------- reads

  async listForUser(userId, { statuses = [], kind = null, limit = 40 } = {}) {
    const rows = await this.charges.listForUser({ userId, statuses, kind, limit });
    return rows.map((r) => this.shape(r));
  }

  async search(query = {}) {
    const { values } = Validators.chargeQuery(query);
    const rows = await this.charges.search({
      userId: values.userId,
      listingId: values.listingId,
      requestId: values.requestId,
      kind: values.kind,
      statuses: values.statuses,
      chargeId: values.chargeId,
      limit: values.limit,
    });
    return rows.map((r) => this.shape(r));
  }

  async forUser(userId, chargeId) {
    const row = await this.charges.findOwned({ userId, chargeId });
    if (!row) throw HttpError.notFound('No such invoice on your account');
    return row;
  }

  /** Raw row by id (internal reads, webhook retries). `null` when it does not exist. */
  async row(chargeId) {
    const id = Validators.positiveId(chargeId);
    if (!id) return null;
    return this.charges.find({ chargeId: id });
  }

  async requireRow(chargeId) {
    const row = await this.row(chargeId);
    if (!row) throw HttpError.notFound('No such charge');
    return row;
  }

  /**
   * Row behind a gateway reference — what `/pay/return?reference=…` resolves. The hosted
   * checkout only ever gives us the reference, so this is the one read that must accept
   * either column (`gateway_ref` once paid, `receipt->initiation->reference` before that).
   */
  async byGatewayRef(reference) {
    const ref = String(reference === null || reference === undefined ? '' : reference).trim();
    if (!ref) return null;
    return this.charges.byGatewayRef(ref);
  }

  // ------------------------------------------------------------- saved card

  /**
   * PUT /api/mine/default-card {charge_id}. The authorization code is read out of OUR
   * receipt of a charge THIS user already paid — a browser cannot post a card token, so
   * there is nothing to forge and no card data to touch (PCI stays with Paystack).
   */
  async setDefaultCard(user, input = {}) {
    const { values, errors } = Validators.defaultCard(input || {});
    if (Object.keys(errors).length) throw HttpError.validation('Check the highlighted fields', errors);
    const userId = ChargeService.toId(user.id);
    if (values.clear) {
      await this.payers.clearDefaultCard(this.db, { userId });
      return { ok: true, cleared: true };
    }
    const row = await this.charges.findOwned({ userId, chargeId: values.charge_id });
    if (!row) throw HttpError.notFound('No such charge on your account');
    if (row.status !== 'paid') {
      throw HttpError.conflict('not_paid', 'Only a charge you actually paid can leave a card on file');
    }
    const auth = Charge.receiptOfJson(row).gateway && Charge.receiptOfJson(row).gateway.authorization;
    const code = auth && auth.authorization_code;
    if (!code) {
      throw HttpError.conflict('no_saved_card', 'That payment did not leave a reusable card (it may have been a bank transfer or an OTP session)');
    }
    await this.payers.setDefaultCard(this.db, { userId, authCode: code });
    this.logger.info(`default card set user=${userId} charge=${row.id} last4=${auth.last4 || '?'}`);
    return { ok: true, card: { last4: auth.last4 || null, brand: auth.brand || null }, charge_id: Number(row.id) };
  }

  // ----------------------------------------------------------------- refunds

  /**
   * Staff/admin refund (Phase 7.1). We ASK the gateway for the money back and record the
   * request; `charge.paid → refunded` still happens on the `refund.processed` webhook,
   * because that is the event that proves the money actually moved.
   */
  async refund(user, chargeId, input = {}) {
    const { values, errors } = Validators.refund(input || {});
    if (Object.keys(errors).length) throw HttpError.validation('A reason is required', errors);
    const row = await this.charges.find({ chargeId: Validators.positiveId(chargeId) || 0 });
    if (!row) throw HttpError.notFound('No such charge');
    if (row.status !== 'paid') {
      throw HttpError.conflict('not_refundable', `A "${row.status}" charge cannot be refunded (CONTRACTS §5)`);
    }
    const receipt = Charge.receiptOfJson(row);
    const txnId = (receipt.gateway && receipt.gateway.id) || row.gateway_ref;
    const cents = Money.centsOf(row.amount_zar);
    const reference = ChargeService.refundReference(row.id);

    let result;
    try {
      result = await this.gateway.refundCharge({
        charge: { ...row, gateway_txn_id: txnId },
        amountCents: cents,
        reference,
        reason: values.reason,
      });
    } catch (err) {
      const problem = `${err.code ? `${err.code}: ` : ''}${err.message}`;
      await this.recordGatewayError(row.id, `refund refused — ${problem}`);
      throw HttpError.dependency('gateway_unavailable', `The gateway refused the refund: ${problem}`, { charge_id: row.id });
    }

    const merged = await this.charges.mergeReceipt(this.db, {
      chargeId: row.id,
      receiptPatch: {
        refund: {
          requested_at: new Date().toISOString(),
          requested_by: ChargeService.actorOf(user),
          reason: values.reason,
          refund_ref: result.refund_ref || reference,
          status: result.status || 'pending',
        },
      },
    });

    if (merged) {
      await this.db.withTransaction(async (tx) => {
        await this.ledger.insertEvent(tx, {
          type: 'charge.refund_requested',
          actor: ChargeService.actorOf(user),
          payload: ChargeService.eventPayload(merged, { actor: ChargeService.actorOf(user) }),
        });
      });
    }
    this.logger.info(`refund requested charge=${row.id} by=${ChargeService.actorOf(user)} ref=${result.refund_ref || reference}`);
    return {
      charge: this.shape(merged || row),
      awaiting: 'refund.processed',
      message: 'Refund requested from the gateway — the charge moves to "refunded" when the gateway confirms it.',
    };
  }

  /** Payload published on every charge event: ids + the fee split, never raw gateway data. */
  static eventPayload(row, { actor = null } = {}) {
    const json = Charge.fromRow(row) || {};
    return {
      charge_id: json.id,
      user_id: json.user_id,
      kind: json.kind,
      amount_zar: json.amount_zar,
      currency: 'ZAR',
      status: json.status,
      listing_id: json.listing_id,
      request_id: json.request_id,
      gateway_ref: json.gateway_ref,
      fee: json.fee || null,
      meta: json.meta || {},
      actor,
      money_state: `charge.${json.status}`,
    };
  }
}

module.exports = { ChargeService };
