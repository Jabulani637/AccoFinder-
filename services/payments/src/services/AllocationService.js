'use strict';
const { Bill } = require('../models/Bill');
const { Charge } = require('../models/Charge');
const { Money } = require('../core/Money');

/**
 * AllocationService — the arithmetic that turns "a payment arrived" into "these lines are settled".
 *
 * It runs inside the webhook transaction and nowhere else. §5 says only a verified gateway event may move
 * money, and an allocation IS money moving: write these rows the moment a charge is created and a guest who
 * abandons checkout would still be marked as having paid their rent. So `RentService.payBill()` only raises
 * the charge, and this class is called from WebhookService when that charge reaches `paid`.
 *
 * The sum of allocations can never exceed the charge. That rule spans two tables, so no CHECK could hold it
 * and this file is where it lives: the plan takes at most the charge's own cents, each line at most its own
 * remaining balance, and `payment_allocation UNIQUE (charge_id, bill_item_id)` makes a replayed delivery
 * write the same numbers again rather than double-count them.
 */
class AllocationService {
  constructor({ db, bills, allocations, ledger, logger }) {
    this.db = db;
    this.bills = bills;
    this.allocations = allocations;
    this.ledger = ledger;
    this.logger = logger && logger.child ? logger.child('allocation') : logger;
  }

  /**
   * Where a payment of `amountCents` should land, oldest line first.
   *
   * Line order is the order the bill pass wrote them, which is rent first and the host's extras after it.
   * That is a deliberate rule rather than a coincidence: a guest who sends part of what they owe has paid
   * their rent, and rent is the line whose non-payment is the eviction ground. Anything else would let a
   * R 100 payment settle the wifi while the rent stays owing.
   */
  static plan(items = [], paidByItem = {}, amountCents = 0) {
    let left = Math.max(0, Money.round(Number(amountCents) || 0));
    const out = [];
    for (const item of items) {
      if (left <= 0) break;
      if (String(item.status) === 'void') continue;
      const id = Number(item.id);
      const owed = Money.centsOf(item.amount_zar) - Math.max(0, Money.round(Number(paidByItem[id]) || 0));
      if (owed <= 0) continue;
      const take = Math.min(owed, left);
      out.push({ billItemId: id, cents: take, kind: String(item.kind) });
      left -= take;
    }
    return out;
  }

  /** A charge's own money, with the surcharge question settled the same way ChargeService settled it. */
  static payableCents(chargeRow) {
    const gross = Money.centsOf(chargeRow && chargeRow.amount_zar);
    if (!gross) return 0;
    // A surcharge kind collects its face PLUS the platform's fee, so only the face is the guest's debt.
    // `rent` is a commission kind — the fee is carved out of the face when the host is settled, so the
    // whole amount the gateway took is what pays the lines down.
    if (Charge.feePolicy(String(chargeRow.kind || '')) !== 'surcharge') return gross;
    const fee = Charge.feeOfJson(chargeRow);
    const face = fee && fee.policy === 'surcharge' ? Money.centsOf(fee.face_zar) : 0;
    return face > 0 ? face : gross;
  }

  /**
   * Settle one paid charge against one bill. Returns what moved so the caller can log and notify.
   *
   * Safe to call twice with the same charge (a redelivered webhook): the unique key keeps every row at the
   * first amount, the bill is locked FOR UPDATE so two deliveries of two different charges cannot both read
   * the same balance, and a void or already-paid bill is a no-op rather than an error.
   */
  async settle(tx, { chargeRow, billRow, actor = 'webhook' }) {
    const chargeId = Number(chargeRow && chargeRow.id);
    if (!chargeId || !billRow) return { skipped: 'not_ours', detail: 'this charge is not a rent payment' };

    const locked = await this.bills.lock({ billId: Number(billRow.id), target: tx }) || billRow;
    if (!Bill.isPayable(locked.status)) {
      return { bill_id: Number(locked.id), skipped: `bill is ${locked.status}`, charge_id: chargeId };
    }

    const items = await this.bills.itemsOf({ billIds: [Number(locked.id)], target: tx });
    const before = await this.allocations.paidForBill({ billId: Number(locked.id), target: tx });
    const plan = AllocationService.plan(items, before, AllocationService.payableCents(chargeRow));
    if (!plan.length) {
      return { bill_id: Number(locked.id), skipped: 'nothing_owed', charge_id: chargeId, lines: [] };
    }

    for (const line of plan) {
      await this.allocations.insert(tx, { chargeId, billItemId: line.billItemId, amountCents: line.cents });
    }

    // Re-read rather than add: the numbers the statement prints and the numbers a later refund check are
    // then the numbers in the table, not the numbers this function expected.
    const after = await this.allocations.paidForBill({ billId: Number(locked.id), target: tx });
    const touched = [];
    for (const item of items) {
      const id = Number(item.id);
      const want = Bill.itemStatus(Money.centsOf(item.amount_zar), Math.max(0, after[id] || 0));
      if (String(item.status) === 'void') continue;
      if (String(item.status) !== want) {
        await this.bills.setItemStatus(tx, { itemId: id, status: want });
        touched.push({ ...item, status: want });
      }
    }

    const rolled = Bill.rollup(items.map((item) => {
      const id = Number(item.id);
      return { ...item, amount_zar: item.amount_zar, paid_zar: Money.sql(Math.max(0, after[id] || 0)), status: item.status };
    }));
    let bill = locked;
    if (rolled !== locked.status) {
      const moved = await this.bills.setStatus(tx, { billId: Number(locked.id), from: locked.status, to: rolled, close: rolled === 'paid' });
      if (moved) {
        await this.ledger.insertHistory(tx, { table: 'bill', rowId: Number(locked.id), fromState: locked.status, toState: rolled, actor });
        bill = moved;
      } else if (this.logger) {
        // The guard updated nothing, so another settlement moved it first. Its own allocation is already
        // written; the status will be re-rolled by whichever pass reads this bill next.
        this.logger.warn(`bill #${locked.id} did not move ${locked.status}→${rolled}; a concurrent settlement won`);
      }
    }

    return {
      bill_id: Number(locked.id),
      lease_id: Number(locked.lease_id),
      charge_id: chargeId,
      lines: plan.map((l) => ({ bill_item_id: l.billItemId, kind: l.kind, amount_cents: l.cents })),
      allocated_cents: plan.reduce((s, l) => s + l.cents, 0),
      from: locked.status,
      to: bill.status,
      changed: rolled !== locked.status,
    };
  }

  /** The statement a guest or host reads: totals, per line, and what is still owing. */
  async statementOf({ billRow, target = this.db }) {
    const items = await this.bills.itemsOf({ billIds: [Number(billRow.id)], target });
    const paid = await this.allocations.paidForBill({ billId: Number(billRow.id), target });
    return Bill.statement({ bill: billRow, items, paidByItem: paid });
  }

  async statement(billId, target = this.db) {
    const billRow = await this.bills.find({ billId, target });
    if (!billRow) return null;
    return this.statementOf({ billRow, target });
  }
}

module.exports = { AllocationService };
