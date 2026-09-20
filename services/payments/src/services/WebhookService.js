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

class WebhookService {
  constructor({ db, config, logger, gateway, charges, payouts, subscriptions, ledger, subscriptionsSvc, notify }) {
    this.db = db;
    this.config = config;
    this.logger = logger.child ? logger.child('webhook') : logger;
    this.gateway = gateway;
    this.charges = charges;
    this.payouts = payouts;
    this.subscriptions = subscriptions;
    this.ledger = ledger;
    this.subscriptionsSvc = subscriptionsSvc;
    this.notify = notify || null;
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

  async #applyCharge(tx, { event, data, who, target, receiptPatch }) {
    const row = await this.#findCharge(tx, data);
    if (!row) {
      // Recorded in gateway_event and nothing else: this delivery is not about our ledger.
      return { duplicate: false, changes: [], ignored: 'unresolved_charge_reference', event_type: event.type };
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

    return {
      duplicate: false,
      changes,
      summary: `charge #${current.id} ${from}→${current.status}`,
      charge: current,
      subscription: subscription && subscription.row ? subscription.row : null,
      notify: WebhookService.chargeNotice(current, target),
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
      notify: WebhookService.payoutNotice(current, target),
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

  /** Who gets told about a money change — notify decides channels/entitlement (§6). */
  static chargeNotice(row, target) {
    if (!row || row.user_id === undefined || row.user_id === null) return null;
    const cents = Money.centsOf(row.amount_zar);
    const label = Charge.kindLabel(row.kind);
    const text = {
      paid: { title: 'Payment received', body: `We have your payment of ${Money.format(cents)} for ${label}. Receipt #${row.id} is on your billing page.` },
      failed: { title: 'Payment failed', body: `The ${Money.format(cents)} payment for ${label} did not go through. Nothing was charged.` },
      refunded: { title: 'Refund processed', body: `${Money.format(cents)} was refunded for ${label}.` },
    }[target];
    if (!text) return null;
    return { recipientUserId: Number(row.user_id), kind: `payments.${row.kind}.${target}`, ...text, link: `/invoices/${row.id}` };
  }

  static payoutNotice(row, target) {
    if (!row || (target !== 'paid' && target !== 'reversed')) return null;
    const cents = Money.centsOf(row.amount_zar);
    const fee = Payout.feeFromNote(row.note);
    const net = fee ? Money.cents(fee.net_zar) : cents;
    return {
      recipientUserId: Number(row.user_id),
      kind: `payments.payout.${target}`,
      title: target === 'paid' ? 'Payout paid into your account' : 'Payout reversed',
      body: target === 'paid'
        ? `${Money.format(net)} was paid into your account (gross ${Money.format(cents)}, platform fee ${fee ? Money.format(Money.cents(fee.platform_fee_zar)) : Money.format(0)}).`
        : `A payout of ${Money.format(cents)} was reversed by the bank — contact support if you expected it.`,
      link: '/',
    };
  }

  static subscriptionNotice(applied = {}) {
    const row = applied.row;
    if (!row) return null;
    if (applied.to === 'past_due') {
      return {
        recipientUserId: Number(row.user_id),
        kind: 'payments.subscription.past_due',
        title: 'Plan payment failed',
        body: `Your ${row.plan_name || 'landlord'} plan is past due. Premium email/SMS pause until the next successful charge.`,
        link: '/',
      };
    }
    if (applied.to === 'active' && applied.from === 'past_due') {
      return {
        recipientUserId: Number(row.user_id),
        kind: 'payments.subscription.renewed',
        title: 'Plan payment recovered',
        body: `Your ${row.plan_name || 'landlord'} plan is active again${row.renews_at ? ` until ${String(row.renews_at).slice(0, 10)}` : ''}.`,
        link: '/',
      };
    }
    return null;
  }

  /**
   * Best-effort notification AFTER the money transaction committed (ARCHITECTURE §9.4:
   * a producer never blocks on a consumer). Fire-and-forget, breaker-guarded inside
   * NotifyClient, and never able to roll money back.
   */
  #announce(result) {
    const notice = result && result.notify;
    if (!notice || !this.notify || typeof this.notify.paymentNotice !== 'function') return;
    Promise.resolve()
      .then(() => this.notify.paymentNotice(notice))
      .catch((err) => this.logger.warn(`notify after webhook failed: ${err.message}`));
  }
}

module.exports = { WebhookService };
