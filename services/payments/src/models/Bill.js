'use strict';
const { StateMachine } = require('./StateMachine');
const { Money } = require('../core/Money');
const { Dates } = require('../core/Dates');

/**
 * Bill — one period's statement for one lease.
 *
 * The bill is the document; the `bill_item`s are what it says; the money that arrived is NOT stored here,
 * it is summed through `payment_allocation`. That separation is the reason a host can be shown "R 1 240 of
 * your R 5 800 is still outstanding" and the number survives a part-payment, two part-payments, and one
 * payment that covers rent plus water in the same checkout. A `paid_zar` column on this table would have
 * needed every writer in the service to remember to update it, and the first one that forgot would make the
 * host's statement wrong in the direction that loses them money.
 *
 * `UNIQUE (lease_id, period_from)` is the idempotence key the monthly pass writes against, exactly like
 * `gateway_event (source, event_id)` protects a webhook: the pass may run twice in a morning, and only one
 * of those runs may create anything.
 */
const LINE_KINDS = ['rent', 'water', 'electricity', 'wifi', 'cleaning', 'rates', 'levy',
  'insurance', 'security', 'parking', 'other'];

const LINE_LABELS = {
  rent: 'Rent',
  water: 'Water',
  electricity: 'Electricity',
  wifi: 'Wi-Fi',
  cleaning: 'Cleaning',
  rates: 'Rates',
  levy: 'Levy',
  insurance: 'Insurance',
  security: 'Security',
  parking: 'Parking',
  other: 'Other charge',
};

class Bill {
  /** @returns {StateMachine} draft → open → partial → paid; open/partial → void; paid → refunded */
  static get machine() {
    if (!Bill._machine) {
      Bill._machine = new StateMachine({
        name: 'bill',
        label: 'Bill',
        states: ['draft', 'open', 'partial', 'paid', 'void', 'refunded'],
        edges: {
          draft: ['open', 'void'],
          open: ['partial', 'paid', 'void'],
          partial: ['paid', 'void'],
          paid: ['refunded'],
          void: [],
          refunded: [],
        },
      });
    }
    return Bill._machine;
  }

  static get STATUSES() { return Bill.machine.states; }
  static get LINE_KINDS() { return [...LINE_KINDS]; }

  /** What a guest may still pay. `draft` is not: it has no agreed number on it yet. */
  static isPayable(status) {
    return String(status) === 'open' || String(status) === 'partial';
  }

  static isClosed(status) {
    return String(status) === 'paid' || String(status) === 'void' || String(status) === 'refunded';
  }

  static labelFor(kind) {
    return LINE_LABELS[String(kind)] || LINE_LABELS.other;
  }

  // ------------------------------------------------------------------- arithmetic

  /**
   * One line's coarse status. `void` is set by a writer, never derived: voiding a line is a decision
   * somebody made, while "paid" is arithmetic anybody can check.
   * @param {number} amountCents @param {number} paidCents
   */
  static itemStatus(amountCents, paidCents) {
    const amount = Money.round(Number(amountCents) || 0);
    const paid = Money.round(Number(paidCents) || 0);
    if (amount <= 0) return 'open';
    if (paid <= 0) return 'open';
    if (paid >= amount) return 'paid';
    return 'partial';
  }

  /**
   * The bill's status from its lines — the single place that decides it, so the pass, an allocation and a
   * reader cannot disagree.
   *
   * `partial` means money has landed against SOME line, which is not the same question as "is some line
   * partly paid". A DebiCheck mandate covers the fixed rent and never the water, so a successful debit
   * settles the rent line to the cent and leaves the extras untouched: every line is either `paid` or
   * `open`, and a roll-up that only looked for a `partial` LINE would leave that month reading as though
   * the bank had not paid a cent. The host's ledger, the guest's billing page, and the `paid`/`partial`
   * pair every payable query uses all ask the flatter question — has anything arrived — so that is the one
   * this answers.
   */
  static rollup(items = []) {
    const live = items.filter((i) => String(i.status) !== 'void');
    if (!items.length) return 'open';
    if (!live.length) return 'void';
    const statuses = live.map((i) => Bill.itemStatus(Money.centsOf(i.amount_zar), Money.centsOf(i.paid_zar)));
    if (statuses.every((s) => s === 'paid')) return 'paid';
    if (statuses.some((s) => s === 'partial') || live.some((i) => Money.centsOf(i.paid_zar) > 0)) return 'partial';
    return 'open';
  }

  /**
   * The statement: the bill, its lines with what has been paid against each, and the three numbers a
   * host and a guest both need. `paidByItem` maps bill_item id → cents, and comes from
   * `AllocationRepo.paidByItems()` — this method does no SQL and no guessing.
   *
   * Outstanding is floored at zero per line. An overpayment is real money and stays visible on the charge
   * and in the unallocated amount; it is never rendered as a negative rent, because "you owe us -R 50.00"
   * is not a sentence a guest should ever see.
   */
  static statement({ bill, items = [], paidByItem = {} }) {
    let total = 0;
    let paid = 0;
    const lines = items.map((item) => {
      const amount = Money.centsOf(item.amount_zar);
      const settled = Math.max(0, Money.round(Number(paidByItem[Number(item.id)]) || 0));
      total += amount;
      paid += Math.min(settled, amount);
      const outstanding = Math.max(0, amount - settled);
      return {
        id: Number(item.id),
        kind: item.kind,
        label: item.label || Bill.labelFor(item.kind),
        amount_zar: Money.decimal(amount),
        paid_zar: Money.decimal(Math.min(settled, amount)),
        outstanding_zar: Money.decimal(outstanding),
        status: String(item.status) === 'void' ? 'void' : Bill.itemStatus(amount, settled),
        from_line_id: item.from_line_id === null || item.from_line_id === undefined ? null : Number(item.from_line_id),
      };
    });
    const outstanding = Math.max(0, total - paid);
    return {
      bill_id: Number(bill.id),
      lease_id: Number(bill.lease_id),
      period_from: Dates.of(bill.period_from),
      period_to: Dates.of(bill.period_to),
      due_date: Dates.of(bill.due_date),
      status: bill.status,
      issued_at: isoTime(bill.issued_at),
      closed_at: bill.closed_at ? isoTime(bill.closed_at) : null,
      note: bill.note || '',
      total_zar: Money.decimal(total),
      paid_zar: Money.decimal(paid),
      outstanding_zar: Money.decimal(outstanding),
      total_cents: total,
      paid_cents: paid,
      outstanding_cents: outstanding,
      payable: Bill.isPayable(bill.status),
      lines,
      can_move_to: Bill.machine.nextStates(bill.status),
    };
  }

  static totalCents(items = []) {
    return items.reduce((sum, item) => sum + Money.centsOf(item.amount_zar), 0);
  }

  static fromRow(row) {
    if (!row) return null;
    return {
      id: Number(row.id),
      lease_id: Number(row.lease_id),
      period_from: Dates.of(row.period_from),
      period_to: Dates.of(row.period_to),
      due_date: Dates.of(row.due_date),
      status: row.status,
      issued_at: isoTime(row.issued_at),
      closed_at: row.closed_at ? isoTime(row.closed_at) : null,
      note: row.note || '',
      payable: Bill.isPayable(row.status),
      can_move_to: Bill.machine.nextStates(row.status),
      created_at: isoTime(row.created_at),
    };
  }

  static describe(row) {
    const from = Dates.of(row && row.period_from);
    return `Bill ${from ? `for ${from}` : `#${row ? row.id : '?'}`}`;
  }
}

function isoTime(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
}

module.exports = { Bill };
