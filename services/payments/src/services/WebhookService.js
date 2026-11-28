'use strict';
const { Charge } = require('../models/Charge');
const { Payout } = require('../models/Payout');
const { Subscription } = require('../models/Subscription');
const { Money } = require('../core/Money');
const { HttpError } = require('../core/HttpError');
const { LedgerRepo } = require('../repositories/LedgerRepo');

/**
 * WebhookService — THE money state machine executor. CONTRACTS §5:
 * "Only webhooks move charge/payout states (never a UI click); every move writes
 * `money_history` + an outbox event."
 *
 * One `ingest()` serves the real Paystack delivery, the `/api/webhooks/stub` delivery and
 * the simulated "Pay" button on the dev checkout page, because all three produce the same
 * `{event, data}` envelope and all three end up here. Inside one transaction, in this
 * order:
 *
 *   1. INSERT INTO gateway_event … ON CONFLICT DO NOTHING   ← idempotency: a duplicate
 *      delivery stops here, before anything can move
 *   2. SELECT … FOR UPDATE on the money row                  ← concurrent deliveries queue
 *   3. walk StateMachine.path(current → target), one guarded UPDATE + one money_history
 *      row PER HOP, so a missing intermediate webhook (we never saw `auth`) is survivable
 *      while an illegal move (paid → pending, canceled → active) is still refused
 *   4. outbox rows for every hop (`charge.paid`, `payout.completed`, `subscription.*`)
 *   5. the three things a paid charge BUYS: a `plan` charge activates a subscription, a `rent` charge
 *      settles onto its bill's lines, and a paid `invoice` queues the payout of the provider it names —
 *      all three in this transaction, each by the service that owns that rule
 *
 * Anything the gateway could not explain (unknown event type, a reference that is not
 * ours) is ANSWERED 200 and logged, never 500: Paystack retries non-2xx, and a delivery
 * about someone else's transaction is not going to get less unknown by being retried.
 */
const CHARGE_TARGETS = {
  'charge.success': 'paid',
  'charge.failed': 'failed',
  'charge.reversed': 'refunded',
  'charge.refunded': 'refunded',
  'refund.processed': 'refunded',
  'refund.settled': 'refunded',
};

const PAYOUT_TARGETS = {
  'transfer.initiate': 'in_transit',
  'transfer.success': 'paid',
  'transfer.mismatches': 'reversed',
  'transfer.failed': 'reversed',
  'transfer.reversed': 'reversed',
};

const SUBSCRIPTION_TARGETS = {
  'invoice.payment_failed': 'past_due',
  'subscription.renew': 'active',
  'subscription resumed': 'active',
  'subscription.cancel': 'canceled',
  'subscription.canceled': 'canceled',
};

/** Events we understand but that move no money — acked, logged, never acted on. */
const IGNORED_TYPES = ['subscription.new_invoice', 'invoice.create', 'invoice.update', 'optional_action_required'];

/**
 * Which notice a money move becomes, as a catalogued `notify` kind — a table, never
 * `payments.${kind}.${target}` interpolation (§53). An interpolated slug cannot exist in the engine's
 * catalog, so it fell through to `generic`: no channel policy, no consent rules, no transactional
 * bypass, and copy this service had to keep writing by hand for a sentence the same recipient reads in
 * an email, a bell and an SMS. Every value here is a key of
 * `services/notify/src/models/Templates.CATALOG`, and `test/money-notice-kinds.test.js` calls these
 * builders and proves it — a kind that drifts is a notice the engine cannot name.
 *
 * The payer is told with `payment.*`; the provider whose transfer lands is told with `payout.*`; a
 * plan's billing state is told with `subscription.*`. Three different facts about one debit, which is
 * why they are three kinds and why nobody receives the same fact twice.
 */
const CHARGE_NOTICE_BY_TARGET = {
  paid: 'payment.received',
  failed: 'payment.failed',
  refunded: 'payment.refunded',
};

/** A kind whose money is its own promise gets its own receipt rather than a generic payment line. */
const CHARGE_NOTICE_BY_KIND = {
  // docs/hybrid-pricing-brief.md §7: the seeker's holding fee is named on the page that charges it,
  // and services/portal's `chargeHoldingFee` documents this same slug as the receipt for it.
  holding_fee: { paid: 'payment.holding.paid' },
};

const PAYOUT_NOTICE_BY_TARGET = {
  paid: 'payout.received',
  reversed: 'payout.reversed',
};

const SUBSCRIPTION_NOTICE_BY_TARGET = {
  past_due: 'subscription.past_due',
  active: 'subscription.renewed',
};

class WebhookService {
  constructor({ db, config, logger, gateway, charges, payouts, subscriptions, ledger, subscriptionsSvc, payoutSvc, notify, rent }) {
    this.db = db;
    this.config = config;
    this.logger = logger.child ? logger.child('webhook') : logger;
    this.gateway = gateway;
    this.charges = charges;
    this.payouts = payouts;
    this.subscriptions = subscriptions;
    this.ledger = ledger;
    this.subscriptionsSvc = subscriptionsSvc;
    // The other thing a paid charge BUYS: a settled invoice pays the provider it names, out of the amount
    // that invoice recorded as the platform's share. Same transaction for the same reason as `rent`.
    this.payoutSvc = payoutSvc || null;
    this.notify = notify || null;
    // The obligation rail is the one service this delivery may call to write: a paid rent charge has to
    // land on a bill in the SAME transaction as the status hop, or the money and the debt would disagree
    // for as long as the gap between them.
    this.rentSvc = rent || null;
  }

  static intentFor(type) {
    const key = String(type || '').toLowerCase();
    if (CHARGE_TARGETS[key]) return 'charge';
    if (PAYOUT_TARGETS[key]) return 'payout';
    if (SUBSCRIPTION_TARGETS[key]) return 'subscription';
    if (IGNORED_TYPES.includes(key)) return 'ignored';
    return null;
  }

  /**
   * @param {object} p
   * @param {object} p.body                    delivery envelope ({event, data})
   * @param {Buffer|string} p.rawBody          exact bytes (Paystack HMAC runs over these)
   * @param {string} p.signature               X-Paystack-Signature
   * @param {boolean} p.internalTokenMatches   the stub adapter's authenticity question
   * @param {string} p.actor                   money_history.by_actor base
   * @returns {Promise<object>} what the delivery did
   */
  async ingest({ body, rawBody = null, signature = '', internalTokenMatches = false, actor = 'webhook' } = {}) {
    const verified = this.gateway.verifyWebhook({
      rawBody: rawBody || (body ? JSON.stringify(body) : ''),
      signature,
      internalTokenMatches,
    });
    if (!verified || !verified.valid) {
      const reason = (verified && verified.reason) || 'delivery could not be authenticated';
      this.logger.warn(`rejected webhook delivery: ${reason}`);
      throw new HttpError(400, 'signature_invalid', `Webhook rejected: ${reason}`);
    }

    const event = this.gateway.normalizeEvent(body || {});
    if (!event || !event.type || event.type === 'unknown') {
      throw HttpError.validation('The delivery has no recognisable event name', { event: 'missing or empty' });
    }

    const intent = WebhookService.intentFor(event.type);
    if (intent === 'ignored') {
      this.logger.info(`ignored ${event.type} (${event.event_id}) — it moves no money`);
      return { ok: true, processed: false, ignored: 'not_a_money_event', event_type: event.type };
    }
    if (!intent) {
      this.logger.warn(`unhandled gateway event "${event.type}" — acked so the gateway stops retrying`);
      return { ok: true, processed: false, ignored: 'unknown_event_type', event_type: event.type };
    }

    const result = await this.db.withTransaction(async (tx) => this.#process(tx, { event, intent, actor }));

    if (!result.duplicate) {
      this.logger.info(`${event.type} → ${result.summary || 'no state change'} (event ${event.source}/${event.event_id})`);
      this.#announce(result);
    } else {
      this.logger.info(`duplicate delivery of ${event.type} (${event.event_id}) — already processed, nothing moved`);
    }
    return {
      ok: true,
      processed: !result.duplicate,
      duplicate: !!result.duplicate,
      event_type: event.type,
      event_id: event.event_id,
      source: event.source,
      changes: result.changes || [],
      ...(result.ignored ? { ignored: result.ignored } : {}),
      ...(result.refused ? { refused: result.refused } : {}),
      ...(result.skipped ? { skipped: result.skipped } : {}),
    };
  }

  // ------------------------------------------------------------- one delivery

  /** Everything money-moving happens here, inside the caller's transaction. */
  async #process(tx, { event, intent, actor }) {
    // 1. dedupe FIRST: ON CONFLICT DO NOTHING returning no row means "already done".
    const recorded = await this.ledger.recordEvent(tx, {
      source: event.source,
      eventId: event.event_id,
      type: event.type,
      payload: event.data,
    });
    if (recorded.duplicate) return { duplicate: true, changes: [] };

    const data = event.data || {};
    const who = WebhookService.actorFor(actor, event);
    const receiptPatch = {
      gateway: LedgerRepo.sanitisePayload(data),
      gateway_event: { id: recorded.id, type: event.type, source: event.source, event_id: event.event_id, at: new Date().toISOString() },
    };
    if (data.paid_at) receiptPatch.paid_at = data.paid_at;

    if (intent === 'charge') {
      return this.#applyCharge(tx, { event, data, who, target: CHARGE_TARGETS[event.type], receiptPatch });
    }
    if (intent === 'payout') {
      return this.#applyPayout(tx, { event, data, who, target: PAYOUT_TARGETS[event.type] });
    }
    return this.#applySubscription(tx, { event, data, who, target: SUBSCRIPTION_TARGETS[event.type] });
  }

  // ------------------------------------------------------------------- charge

  /**
   * The amount/currency the gateway says it captured, checked against the row the reference found.
   * A signed delivery is proof the gateway sent it, not proof it is about the amount we asked for:
   * a partial capture or a different currency would otherwise mark a charge `paid` and queue a payout
   * for money that never arrived. Missing fields are not a mismatch — only a stated difference is.
   */
  moneyMismatch(row, data) {
    const expected = Money.centsOf(row.amount_zar);
    if (data.amount !== undefined && data.amount !== null) {
      const stated = Number(data.amount);
      if (Number.isFinite(stated) && Money.round(stated) !== expected) {
        return `amount ${stated} does not match the ${expected} cents charged`;
      }
    }
    if (data.currency && String(data.currency).toUpperCase() !== 'ZAR') {
      return `currency ${data.currency} is not the ZAR the charge was raised in`;
    }
    return null;
  }

  async #applyCharge(tx, { event, data, who, target, receiptPatch }) {
    const row = await this.#findCharge(tx, data);
    if (!row) {
      // Recorded in gateway_event and nothing else: this delivery is not about our ledger.
      return { duplicate: false, changes: [], ignored: 'unresolved_charge_reference', event_type: event.type };
    }
    // Only a move to `paid` is checked: a refund may legitimately be partial, so its amount
    // cannot be compared with the charge's full face value.
    const mismatch = target === 'paid' ? this.moneyMismatch(row, data) : null;
    if (mismatch) {
      await this.charges.mergeReceipt(tx, {
        chargeId: row.id,
        receiptPatch: { ...receiptPatch, refused_event: { type: event.type, reason: mismatch, at: new Date().toISOString() } },
      });
      this.logger.warn(`charge #${row.id}: "${event.type}" refused — ${mismatch}`);
      return { duplicate: false, changes: [], refused: { charge_id: Number(row.id), reason: mismatch, event_type: event.type } };
    }
    const from = String(row.status);
    const hops = Charge.machine.path(from, target);
    if (hops === null) {
      // §5 forbids it (e.g. charge.failed for a charge that already refunded). Keep the
      // evidence, refuse the move — the gateway never gets to rewrite history.
      await this.charges.mergeReceipt(tx, {
        chargeId: row.id,
        receiptPatch: { ...receiptPatch, refused_event: { type: event.type, wanted: target, at: new Date().toISOString() } },
      });
      this.logger.warn(`charge #${row.id}: "${event.type}" cannot move "${from}" to "${target}" — logged, status untouched`);
      return { duplicate: false, changes: [], refused: { charge_id: Number(row.id), from, to: target, event_type: event.type } };
    }
    // paid → paid via a redelivered charge.success: `path` returns [], so make sure a
    // same-state delivery still leaves its evidence in the receipt.
    if (!hops.length) {
      await this.charges.mergeReceipt(tx, { chargeId: row.id, receiptPatch });
      return { duplicate: false, changes: [], skipped: `already ${from}`, summary: `charge #${row.id} already ${from}` };
    }

    let current = row;
    const changes = [];
    for (let i = 0; i < hops.length; i += 1) {
      const hop = hops[i];
      const last = i === hops.length - 1;
      const moved = await this.charges.transition(tx, {
        chargeId: current.id,
        from: hop.from,
        to: hop.to,
        gatewayRef: last ? WebhookService.chargeReferenceOf(data) : null,
        receiptPatch: last ? receiptPatch : null,
        dropReceiptKeys: last ? ['gateway_error'] : [],
      });
      if (!moved) throw HttpError.conflict('stale_state', `charge #${current.id} moved while this delivery was being processed`);
      await this.ledger.insertHistory(tx, { table: 'charge', rowId: Number(moved.id), fromState: hop.from, toState: hop.to, actor: who });
      await this.ledger.insertEvent(tx, {
        type: WebhookService.chargeEventType(hop.to),
        actor: String(moved.user_id),
        payload: {
          ...this.#chargePayload(moved),
          from: hop.from,
          event_type: event.type,
          event_id: `${event.source}:${event.event_id}`,
        },
      });
      changes.push({ table: 'charge', id: Number(moved.id), from: hop.from, to: hop.to });
      current = moved;
    }

    // A paid `plan` charge is the ONLY thing that buys a subscription (§5, §8.4).
    let subscription = null;
    if (current.status === 'paid' && current.kind === 'plan') {
      subscription = await this.subscriptionsSvc.applyPaidPlanCharge(tx, { chargeRow: current, actor: who });
      if (subscription && subscription.row) {
        changes.push({ table: 'subscription', id: Number(subscription.row.id), from: subscription.from, to: subscription.to });
        await this.ledger.insertEvent(tx, {
          type: subscription.created ? 'subscription.created' : 'subscription.renewed',
          actor: String(subscription.row.user_id),
          payload: { ...this.#subscriptionPayload(subscription.row), charge_id: Number(current.id), from: subscription.from },
        });
      } else if (subscription && subscription.skipped) {
        this.logger.warn(`paid plan charge #${current.id} created no subscription: ${subscription.skipped}`);
      }
    }

    // A paid `rent` charge is a bill being paid. The allocation onto its lines happens HERE, inside the
    // delivery's transaction, because the alternative is a window in which the gateway says the money
    // arrived and the guest's bill still says it is owing — and a bill that disagrees with the money is
    // the one thing this service may never show anybody. If it throws, the delivery rolls back and the
    // gateway retries it; that is the correct outcome, not a lost payment.
    let bill = null;
    if (current.status === 'paid' && current.kind === 'rent') {
      if (!this.rentSvc) {
        this.logger.error(`paid rent charge #${current.id} has no obligation rail wired — money arrived, nothing was allocated`);
      } else {
        bill = await this.rentSvc.settleCharge(tx, { chargeRow: current, actor: who });
        if (bill && bill.bill_id) {
          changes.push({ table: 'bill', id: Number(bill.bill_id), from: bill.from, to: bill.to });
          // The bank was about to take this money as well; the scheduled attempt is cancelled by
          // settleCharge, and it belongs in the delivery report because an operator reading the log
          // needs to see that a debit order did not go out.
          if (bill.cancelled_collection_id) {
            changes.push({ table: 'mandate_collection', id: Number(bill.cancelled_collection_id), from: 'scheduled', to: 'cancelled' });
          }
        } else if (bill && bill.skipped) {
          // Not a defect: a rent charge with no bill on it is money taken outside a lease. Logged so a
          // reconciliation run can find it, and reported so the delivery says what it did not do.
          this.logger.warn(`paid rent charge #${current.id} settled no bill: ${bill.skipped}`);
        }
      }
    }

    // A paid `invoice` is a host's job payment, and the provider's payout is funded by it. Queued here, in
    // the same transaction, because the alternative is a service that has taken the platform's commission
    // and not yet owed the provider anything — and the payout's numbers have to be the ones this charge
    // recorded, which only exist in this row.
    //
    // The transfer itself is NOT initiated here: `PayoutService.createFromCharge` queues the row and
    // `POST /internal/payouts/:id/initiate` (or the queue a worker reads) hands it to the gateway. A
    // gateway call would hold this transaction's row locks open for the length of the network.
    let payout = null;
    if (current.status === 'paid' && current.kind === 'invoice') {
      if (!this.payoutSvc) {
        this.logger.error(`paid invoice charge #${current.id} has no payout rail wired — the platform kept its fee and nobody was paid`);
      } else {
        payout = await this.payoutSvc.createFromCharge(tx, { chargeRow: current, actor: who });
        if (payout && payout.row) {
          changes.push({
            table: 'payout',
            id: Number(payout.row.id),
            from: payout.created ? null : payout.row.status,
            to: payout.row.status,
          });
        } else if (payout && payout.skipped) {
          // createFromCharge already logged this at error level — it is a provider going unpaid, not a
          // charge that legitimately had nobody to pay — and the delivery report says so too.
          this.logger.warn(`paid invoice charge #${current.id} funded no payout: ${payout.skipped}`);
        }
      }
    }

    return {
      duplicate: false,
      changes,
      summary: `charge #${current.id} ${from}→${current.status}`,
      charge: current,
      subscription: subscription && subscription.row ? subscription.row : null,
      bill: bill && bill.bill_id ? bill : null,
      payout: payout && payout.row
        ? { id: Number(payout.row.id), user_id: Number(payout.row.user_id), status: payout.row.status, created: !!payout.created, already: !!payout.already }
        : null,
      notify: WebhookService.chargeNotice(current, target, { reason: WebhookService.gatewayReasonOf(data) }),
      // The other side of the same money: a settled rent bill is the host's fact to be told, and
      // `RentService.settleCharge` built that notice inside this transaction precisely so it could not be
      // sent until here (§54). Two recipients, two kinds, one debit — nobody hears it twice.
      notices: bill && bill.notice ? [bill.notice] : [],
    };
  }

  async #findCharge(tx, data) {
    const meta = data.metadata || {};
    const direct = Number(meta.charge_id) || null;
    if (direct) {
      const row = await this.charges.find({ chargeId: direct, target: tx });
      if (row) return row;
    }
    const reference = WebhookService.chargeReferenceOf(data);
    if (reference) {
      const row = await this.charges.byGatewayRef(reference, { target: tx });
      if (row) return row;
    }
    if (data.id !== undefined && data.id !== null) {
      const row = await this.charges.byGatewayTxn(data.id, { target: tx });
      if (row) return row;
    }
    return null;
  }

  // ------------------------------------------------------------------- payout

  async #applyPayout(tx, { event, data, who, target }) {
    const row = await this.#findPayout(tx, data);
    if (!row) {
      return { duplicate: false, changes: [], ignored: 'unresolved_payout_reference', event_type: event.type };
    }
    const from = String(row.status);
    const hops = Payout.machine.path(from, target);
    if (hops === null) {
      this.logger.warn(`payout #${row.id}: "${event.type}" cannot move "${from}" to "${target}" — status untouched`);
      return { duplicate: false, changes: [], refused: { payout_id: Number(row.id), from, to: target, event_type: event.type } };
    }
    if (!hops.length) {
      return { duplicate: false, changes: [], skipped: `already ${from}`, summary: `payout #${row.id} already ${from}` };
    }
    const gatewayRef = WebhookService.transferReferenceOf(data);
    let current = row;
    const changes = [];
    for (const hop of hops) {
      const moved = await this.payouts.transition(tx, {
        payoutId: current.id,
        from: hop.from,
        to: hop.to,
        gatewayRef: gatewayRef || current.gateway_ref,
      });
      if (!moved) throw HttpError.conflict('stale_state', `payout #${current.id} moved while this delivery was being processed`);
      await this.ledger.insertHistory(tx, { table: 'payout', rowId: Number(moved.id), fromState: hop.from, toState: hop.to, actor: who });
      await this.ledger.insertEvent(tx, {
        type: WebhookService.payoutEventType(hop.to),
        actor: String(moved.user_id),
        payload: {
          ...this.#payoutPayload(moved),
          from: hop.from,
          event_type: event.type,
          event_id: `${event.source}:${event.event_id}`,
        },
      });
      changes.push({ table: 'payout', id: Number(moved.id), from: hop.from, to: hop.to });
      current = moved;
    }
    return {
      duplicate: false,
      changes,
      summary: `payout #${current.id} ${from}→${current.status}`,
      payout: current,
      notify: WebhookService.payoutNotice(current, target, { reason: WebhookService.gatewayReasonOf(data) }),
    };
  }

  async #findPayout(tx, data) {
    const meta = data.metadata || {};
    const direct = Number(meta.payout_id) || null;
    if (direct) {
      const row = await this.payouts.find({ payoutId: direct, target: tx });
      if (row) return row;
    }
    const reference = WebhookService.transferReferenceOf(data);
    if (reference) {
      const row = await this.payouts.byGatewayRef(reference, { target: tx });
      if (row) return row;
    }
    return null;
  }

  // ------------------------------------------------------------- subscription

  async #applySubscription(tx, { event, data, who, target }) {
    const row = await this.#findSubscription(tx, data);
    if (!row) {
      return { duplicate: false, changes: [], ignored: 'unresolved_subscription_reference', event_type: event.type };
    }
    const from = String(row.status);
    let applied = null;
    if (target === 'past_due') {
      applied = await this.subscriptionsSvc.applyInvoiceFailed(tx, { subscriptionRow: row, actor: who });
    } else if (target === 'active') {
      applied = await this.subscriptionsSvc.applyRenewal(tx, {
        subscriptionRow: row,
        nextBillDate: data.next_bill_date ? new Date(data.next_bill_date) : null,
        actor: who,
      });
    } else if (target === 'canceled') {
      applied = await this.subscriptionsSvc.applyCanceled(tx, { subscriptionRow: row, actor: who, reason: data.reason || null });
    }

    if (!applied || !applied.changed) {
      return {
        duplicate: false,
        changes: [],
        skipped: (applied && (applied.skipped || `already ${from}`)) || 'nothing applicable',
        summary: `subscription #${row.id} unchanged (${from})`,
      };
    }
    const changes = [{ table: 'subscription', id: Number(applied.row.id), from: applied.from, to: applied.to }];
    await this.ledger.insertEvent(tx, {
      type: WebhookService.subscriptionEventType(applied),
      actor: String(applied.row.user_id),
      payload: {
        ...this.#subscriptionPayload(applied.row),
        from: applied.from,
        event_type: event.type,
        event_id: `${event.source}:${event.event_id}`,
        reason: data.reason || null,
      },
    });
    return {
      duplicate: false,
      changes,
      summary: `subscription #${applied.row.id} ${from}→${applied.to}`,
      subscription: applied.row,
      notify: WebhookService.subscriptionNotice(applied),
    };
  }

  async #findSubscription(tx, data) {
    const meta = data.metadata || {};
    const direct = Number(meta.subscription_id) || null;
    if (direct) {
      const row = await this.subscriptions.byId(direct, { target: tx });
      if (row) return row;
    }
    const code = data.subscription && data.subscription.id ? String(data.subscription.id) : null;
    if (code) {
      const row = await this.subscriptions.byGatewaySub(code, { target: tx });
      if (row) return row;
    }
    return null;
  }

  // ------------------------------------------------------- outbox event naming

  static chargeEventType(to) {
    return {
      auth: 'charge.authorized',
      paid: 'charge.paid',
      failed: 'charge.failed',
      refunded: 'charge.refunded',
    }[to] || `charge.${to}`;
  }

  static payoutEventType(to) {
    return {
      in_transit: 'payout.initiated',
      paid: 'payout.completed',
      reversed: 'payout.reversed',
    }[to] || `payout.${to}`;
  }

  /** §5 names the renewal path `subscription.renewed|canceled`; a first plan is created. */
  static subscriptionEventType(applied = {}) {
    if (applied.created) return 'subscription.created';
    if (applied.to === 'past_due') return 'subscription.past_due';
    if (applied.to === 'canceled') return 'subscription.canceled';
    return 'subscription.renewed';
  }

  static chargeReferenceOf(data) {
    return String(data.reference || (data.transfers && data.transfers[0] && data.transfers[0].reference) || '').trim() || null;
  }

  static transferReferenceOf(data) {
    return String(data.transfer_code || data.reference || (data.transfers && data.transfers[0] && data.transfers[0].transfer_code) || '').trim() || null;
  }

  /**
   * The gateway's own words for a refusal, for a notice's `reason` var. `gateway_response` is the field
   * a live Paystack decline fills; `message` is the same slot the stub writes ("Card declined (stub)").
   * Nothing is composed here: when the delivery says nothing, the catalog's copy stands on its own,
   * because a failure reason this service guessed at is a diagnosis no support agent can back up.
   */
  static gatewayReasonOf(data = {}) {
    return String(data.gateway_response || data.message || '').trim().slice(0, 160);
  }

  static actorFor(actor, event) {
    const base = actor && actor !== 'webhook' ? String(actor) : 'webhook';
    return event && event.source === 'stub' ? `${base}+stub` : base;
  }

  // ------------------------------------------------------- payloads + notices

  // The payload builders belong to the services that own those records; required lazily
  // so the module graph stays acyclic (those services never import WebhookService).
  #chargePayload(row) {
    const { ChargeService } = require('./ChargeService'); // eslint-disable-line global-require
    return ChargeService.eventPayload(row);
  }

  #payoutPayload(row) {
    const { PayoutService } = require('./PayoutService'); // eslint-disable-line global-require
    return PayoutService.eventPayload(row);
  }

  #subscriptionPayload(row) {
    const { SubscriptionService } = require('./SubscriptionService'); // eslint-disable-line global-require
    return SubscriptionService.eventPayload(row);
  }

  /**
   * Who is told about a charge's state change, and with which catalogued kind. This returns FACTS, not
   * a sentence (§53): `notify` renders the copy from the kind and these vars, so the receipt reads the
   * same in the email, the bell and the SMS, and a caller that wants its own wording can still send
   * `title`/`body` on the trigger call.
   *
   * @param {object} row the charge row, after the transition
   * @param {string} target the state the gateway moved it to
   * @param {{reason?:string}} [context] the gateway's own prose for a refusal, when it gave any
   * @returns {object|null} the `NotifyClient.paymentNotice` argument, or null when this move says nothing
   */
  static chargeNotice(row, target, context = {}) {
    if (!row || row.user_id === undefined || row.user_id === null) return null;
    const byKind = CHARGE_NOTICE_BY_KIND[String(row.kind)] || {};
    const kind = byKind[target] || CHARGE_NOTICE_BY_TARGET[target];
    if (!kind) return null;
    const cents = Money.centsOf(row.amount_zar);
    const vars = {
      amount: Money.format(cents),
      label: Charge.kindLabel(row.kind),
      // The charge id is the number a member quotes and the one the receipt page is addressed by, so it
      // goes as a reference rather than being woven into a sentence this service no longer writes.
      reference: `#${row.id}`,
    };
    if (kind === 'payment.holding.paid') {
      // The one fact a holding-fee receipt can add is the rent it was paid against. It arrives in the
      // caller's metadata exactly as the schema holds it (`agreed_rent_zar`), so the catalog's money()
      // puts the R in front of it rather than this file formatting it here and notify's copy assuming it.
      const agreed = Charge.metaOfJson(row).agreed_rent_zar;
      vars.agreed_rent = agreed ? String(agreed) : '';
    }
    if (target === 'failed') {
      // Only what the gateway itself said. A failure reason invented here would be a diagnosis we
      // cannot support, and the catalog's copy already ends with the one thing the member can do.
      vars.reason = String(context.reason || '').slice(0, 160);
    }
    return { recipientUserId: Number(row.user_id), kind, vars, link: `/invoices/${row.id}` };
  }

  /**
   * The provider's side of the same money: a transfer that landed, or one the bank handed back.
   * `payout.amount_zar` is the GROSS bill (§51), so the figure quoted to the provider is the NET the
   * bank actually moved — a reversal that named the gross would tell them their platform fee came back
   * too, and the note this row was written from says otherwise.
   */
  static payoutNotice(row, target, context = {}) {
    if (!row || row.user_id === undefined || row.user_id === null) return null;
    const kind = PAYOUT_NOTICE_BY_TARGET[target];
    if (!kind) return null;
    const gross = Money.centsOf(row.amount_zar);
    const fee = Payout.feeFromNote(row.note);
    const net = (fee ? Money.cents(fee.net_zar) : null);
    const cents = net === null ? gross : net;
    const reference = String(row.bank_ref || row.gateway_ref || '');
    if (target === 'paid') {
      return {
        recipientUserId: Number(row.user_id),
        kind,
        vars: {
          net: Money.format(cents),
          gross: fee ? Money.format(Money.cents(fee.gross_zar)) : '',
          fee: fee ? Money.format(Money.cents(fee.platform_fee_zar)) : '',
          job: Payout.jobFromNote(row.note),
          reference,
        },
        link: '/',
      };
    }
    return {
      recipientUserId: Number(row.user_id),
      kind,
      vars: { amount: Money.format(cents), reference, reason: String(context.reason || '').slice(0, 160) },
      link: '/',
    };
  }

  /**
   * A plan's billing state, to the person who pays for it. Only the two states that need acting on are
   * announced: `past_due`, and `active` again *from* past due — a renewal that follows a successful
   * charge already has its `payment.received` receipt, and a second notice for the same debit is noise.
   */
  static subscriptionNotice(applied = {}) {
    const row = applied.row;
    if (!row || row.user_id === undefined || row.user_id === null) return null;
    const kind = SUBSCRIPTION_NOTICE_BY_TARGET[applied.to];
    if (!kind) return null;
    if (applied.to === 'active' && applied.from !== 'past_due') return null;
    const vars = { plan: String(row.plan_name || '') };
    if (applied.to === 'active' && row.renews_at) vars.until = String(row.renews_at).slice(0, 10);
    return { recipientUserId: Number(row.user_id), kind, vars, link: '/' };
  }

  /**
   * Every notice one delivery produced, in the order the facts happened: the money record this service
   * owns first (`notify`, built from the charge/payout/subscription row), then the obligations that other
   * services settled inside the same transaction (`notices`).
   *
   * `ingest()` does not return these — a gateway caller has no business reading who we email — so this is
   * the seam the announce uses, and `test/money-notice-kinds.test.js` pins it.
   */
  static noticesOf(result) {
    const out = [];
    if (result && result.notify) out.push(result.notify);
    const extra = result && result.notices;
    if (Array.isArray(extra)) out.push(...extra.filter(Boolean));
    else if (extra) out.push(extra);
    return out;
  }

  /**
   * Best-effort notification AFTER the money transaction committed (ARCHITECTURE §9.4:
   * a producer never blocks on a consumer). Fire-and-forget, breaker-guarded inside
   * NotifyClient, and never able to roll money back.
   *
   * A list, not one: since §54 a single rent delivery can owe two people the truth — the guest their
   * receipt, the host their bill — and one notice being refused must not swallow the next, so each send is
   * awaited in turn and a refusal is logged against the kind it belongs to.
   */
  #announce(result) {
    const notices = WebhookService.noticesOf(result);
    if (!notices.length || !this.notify || typeof this.notify.paymentNotice !== 'function') return;
    Promise.resolve().then(async () => {
      for (const notice of notices) {
        // eslint-disable-next-line no-await-in-loop — ordered, and one dead engine must not cancel the rest
        const sent = await this.notify.paymentNotice(notice);
        if (sent && sent.ok === false) {
          this.logger.warn(`notify after webhook refused ${notice.kind} → user ${notice.recipientUserId}: ${sent.problem}`);
        }
      }
    }).catch((err) => this.logger.warn(`notify after webhook failed: ${err.message}`));
  }
}

module.exports = { WebhookService };
