'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * FinanceService — the daily cash-up sheet and the monthly management report.
 * Occupancy and ADR are computed from the bookings that actually covered nights in the
 * month, so a cancelled booking never inflates them.
 */
class FinanceService {
  constructor({ finance, logger }) {
    this.finance = finance;
    this.logger = logger;
  }

  static today() {
    return new Date().toISOString().slice(0, 10);
  }

  static date(value, fallback) {
    if (!value) return fallback || FinanceService.today();
    const s = String(value).slice(0, 10);
    const d = new Date(`${s}T00:00:00Z`);
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) {
      throw HttpError.badRequest('invalid_input', 'That date is not a real day');
    }
    return s;
  }

  static money(value, field) {
    const n = Number(String(value ?? '0').replace(',', '.'));
    if (!Number.isFinite(n) || n < 0 || n > 100000000) {
      throw HttpError.badRequest('invalid_input', `${field} must be a number and not negative`);
    }
    return Math.round(n * 100) / 100;
  }

  /** First and last day of the month a `YYYY-MM` input names. */
  static monthRange(input) {
    const s = String(input || '').slice(0, 7);
    const m = /^(\d{4})-(\d{2})$/.exec(s);
    const now = new Date();
    const fallback = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`;
    const value = m ? s : fallback;
    const [y, mo] = value.split('-').map(Number);
    if (mo < 1 || mo > 12) throw HttpError.badRequest('invalid_input', 'That month is not real');
    const from = `${value}-01`;
    const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
    return { month: value, from, to: `${value}-${String(last).padStart(2, '0')}`, days: last };
  }

  async cashup(scope, dateInput) {
    const onDate = FinanceService.date(dateInput);
    const [payments, saved] = await Promise.all([
      this.finance.paymentsOn(scope.property.id, onDate),
      this.finance.cashupOn(scope.property.id, onDate),
    ]);
    const num = (v) => Number(v || 0);
    const takings = payments
      .filter((p) => p.kind !== 'refund')
      .reduce((sum, p) => sum + num(p.amount), 0);
    const refunds = payments
      .filter((p) => p.kind === 'refund')
      .reduce((sum, p) => sum + num(p.amount), 0);
    const cash = payments
      .filter((p) => p.kind !== 'refund' && p.method === 'cash')
      .reduce((sum, p) => sum + num(p.amount), 0);
    return {
      date: onDate,
      payments,
      saved,
      totals: {
        takings,
        refunds,
        cash,
        card: payments.filter((p) => p.kind !== 'refund' && p.method === 'card').reduce((s, p) => s + num(p.amount), 0),
        eft: payments.filter((p) => p.kind !== 'refund' && p.method === 'eft').reduce((s, p) => s + num(p.amount), 0),
        other: payments.filter((p) => p.kind !== 'refund' && p.method === 'other').reduce((s, p) => s + num(p.amount), 0),
      },
    };
  }

  async saveCashup(scope, input, actorId) {
    const onDate = FinanceService.date(input.date);
    const takings = FinanceService.money(input.takings, 'Takings');
    const banked = FinanceService.money(input.cash_banked, 'Cash banked');
    const expenses = FinanceService.money(input.expenses, 'Expenses');
    const notes = String(input.notes || '').trim().slice(0, 500);
    const row = await this.finance.saveCashup(scope.property.id, onDate, { takings, banked, expenses, notes }, actorId);
    this.logger.info(`cashup property=${scope.property.id} ${onDate} takings=${takings} banked=${banked} by=${actorId}`);
    return row;
  }

  async report(scope, monthInput) {
    const range = FinanceService.monthRange(monthInput);
    const [m, cashups] = await Promise.all([
      this.finance.month(scope.property.id, range.from, range.to),
      this.finance.cashupsIn(scope.property.id, range.from, range.to),
    ]);
    const num = (v) => Number(v || 0);
    const roomNights = num(m.room_nights);
    const rooms = num(m.rooms);
    const available = rooms * range.days;
    return {
      ...range,
      summary: {
        rooms,
        roomNights,
        available,
        occupancy: available ? roomNights / available : 0,
        adr: roomNights ? num(m.room_revenue) / roomNights : 0,
        roomRevenue: num(m.room_revenue),
        extras: num(m.extras_revenue),
        revenue: num(m.room_revenue) + num(m.extras_revenue),
        payments: num(m.payments_received),
        refunds: num(m.refunds),
        cash: num(m.cash_received),
        card: num(m.card_received),
        eft: num(m.eft_received),
        cashupExpenses: num(m.cashup_expenses),
        banked: num(m.cash_banked),
        repairs: num(m.repair_costs),
        expenses: num(m.cashup_expenses) + num(m.repair_costs),
        bookings: num(m.bookings),
      },
      cashups,
    };
  }
}

module.exports = { FinanceService };
