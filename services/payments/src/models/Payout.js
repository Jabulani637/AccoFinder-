'use strict';
const { StateMachine } = require('./StateMachine');
const { Money } = require('../core/Money');

/**
 * Payout — money OUT (platform → landlord/provider bank account), per CONTRACTS §5:
 *
 *   pending → in_transit → paid | reversed
 *
 * Same rule as charges: only a verified gateway event (transfer.initiate /
 * transfer.success / transfer.failed|reversed) moves this, so a UI click can start a
 * payout but never mark one paid.
 *
 * `payout` has no JSONB column, so the 10 % commission trail lives in `note` (written
 * by PayoutService from the same Money.split() maths) and `bank_ref` carries our own
 * transfer reference — which is how a webhook delivery finds the row again.
 */
class Payout {
  /** @returns {StateMachine} */
  static get machine() {
    if (!Payout._machine) {
      Payout._machine = new StateMachine({
        name: 'payout',
        label: 'Payout',
        states: ['pending', 'in_transit', 'paid', 'reversed'],
        edges: {
          pending: ['in_transit'],
          in_transit: ['paid', 'reversed'],
          paid: [],
          reversed: [],
        },
      });
    }
    return Payout._machine;
  }

  static get STATUSES() {
    return Payout.machine.states;
  }

  /**
   * Gross job amount in → the net amount actually transferred, plus the audit note.
   * @returns {{gross_cents:number, fee_cents:number, net_cents:number, note:string, trail:object}}
   */
  static split({ grossCents, feePct, request_id: requestId = null, note = '' }) {
    const { fee_cents: fee, net_cents: net } = Money.split(grossCents, feePct);
    const trail = {
      pct: Number(feePct) || 0,
      gross_zar: Money.sql(grossCents),
      platform_fee_zar: Money.sql(fee),
      net_zar: Money.sql(net),
    };
    const parts = [];
    if (requestId) parts.push(`job #${requestId}`);
    parts.push(`gross R${trail.gross_zar}`, `platform fee R${trail.platform_fee_zar} (${trail.pct}%)`, `net paid R${trail.net_zar}`);
    if (note) parts.push(String(note).slice(0, 200));
    return { gross_cents: grossCents, fee_cents: fee, net_cents: net, note: parts.join(' · '), trail };
  }

  /** pg row → API shape, with the commission breakdown parsed back out of `note`. */
  static fromRow(row) {
    if (!row) return null;
    const cents = Money.centsOf(row.amount_zar);
    return {
      id: Number(row.id),
      user_id: Number(row.user_id),
      amount_zar: Money.decimal(cents),
      currency: 'ZAR',
      status: row.status,
      bank_ref: row.bank_ref || null,
      gateway_ref: row.gateway_ref || null,
      note: row.note || '',
      fee: Payout.feeFromNote(row.note),
      can_move_to: Payout.machine.nextStates(row.status),
      initiated: !!row.gateway_ref,
      created_at: Payout.iso(row.created_at),
      updated_at: Payout.iso(row.updated_at),
    };
  }

  /** "gross R1 000.00 · platform fee R100.00 (10%) · net paid R900.00" back to numbers. */
  static feeFromNote(note) {
    const text = String(note || '');
    const gross = /gross R([\d.,]+)/i.exec(text);
    const fee = /platform fee R([\d.,]+) \(([\d.]+)%\)/i.exec(text);
    const net = /net paid R([\d.,]+)/i.exec(text);
    if (!gross || !fee || !net) return null;
    return {
      pct: Number(fee[2]) || 0,
      gross_zar: gross[1],
      platform_fee_zar: fee[1],
      net_zar: net[1],
    };
  }

  static iso(value) {
    if (!value) return null;
    const d = value instanceof Date ? value : new Date(value);
    return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
  }

  static describe(row) {
    return `Payout ${Money.format(Money.centsOf(row && row.amount_zar))} to user ${row ? row.user_id : '?'}`;
  }
}

module.exports = { Payout };
