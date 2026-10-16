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
 *
 * `charge_id` is the pedigree: the payout that a paid invoice raised records the charge that funded
 * it, and `Payout.feeFromNote` is then the same numbers that charge's own receipt was written with.
 * `split()` is for payouts a peer asks for directly, where there is no charge to copy from.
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
    return {
      gross_cents: grossCents,
      fee_cents: fee,
      net_cents: net,
      note: Payout.noteOf({ trail, request_id: requestId, note }),
      trail,
    };
  }

  /**
   * The commission trail a CHARGE already carries, turned into a payout — without doing the arithmetic
   * again. `charge.receipt.fee` is the platform's own recorded split of the money that arrived, written
   * when the charge was created; an operator who has since changed `CF_PLATFORM_FEE_PCT` must not be able
   * to reach back into a payment that already happened and re-cut it. So a charge-funded payout copies
   * those exact strings, and this is the only difference from `split()`.
   *
   * Returns nothing usable when the numbers do not add up (a fee string that will not parse, a net bigger
   * than the gross) — a payout whose arithmetic is wrong is worse than no payout at all.
   *
   * @returns {null|{gross_cents:number, fee_cents:number, net_cents:number, note:string, trail:object}}
   */
  static fromChargeFee({ fee, grossCents, request_id: requestId = null, note = '' }) {
    if (!fee || !fee.net_zar || !fee.platform_fee_zar) return null;
    const gross = Money.cents(fee.gross_zar);
    const feeCents = Money.cents(fee.platform_fee_zar);
    const net = Money.cents(fee.net_zar);
    if (gross === null || feeCents === null || net === null) return null;
    if (gross !== Money.round(Number(grossCents) || 0)) return null;
    if (feeCents + net !== gross) return null;
    const trail = {
      pct: Number(fee.pct) || 0,
      gross_zar: Money.sql(gross),
      platform_fee_zar: Money.sql(feeCents),
      net_zar: Money.sql(net),
    };
    return {
      gross_cents: gross,
      fee_cents: feeCents,
      net_cents: net,
      note: Payout.noteOf({ trail, request_id: requestId, note }),
      trail,
    };
  }

  /**
   * The one writer of the sentence `feeFromNote()` reads back. Both payout paths go through it — the peer
   * call that splits now and the webhook that copies a charge's recorded split — so `payout.note` has one
   * grammar, and the money a dispute finds in the note is the money the ledger has.
   */
  static noteOf({ trail, request_id: requestId = null, note = '' }) {
    const parts = [];
    if (requestId) parts.push(`job #${requestId}`);
    parts.push(`gross R${trail.gross_zar}`, `platform fee R${trail.platform_fee_zar} (${trail.pct}%)`, `net paid R${trail.net_zar}`);
    if (note) parts.push(String(note).slice(0, 200));
    return parts.join(' · ');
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
      // Which incoming payment funded this transfer. Null for a payout a peer raised directly; set for
      // the one an invoice's payment raised, which is also the key a redelivered webhook checks.
      charge_id: row.charge_id === null || row.charge_id === undefined ? null : Number(row.charge_id),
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

  /**
   * The job a transfer was raised for, read back out of the note the one writer made. `payout` has no
   * request column (§51), so a provider's notice names the job they can open in their portal from the
   * only place the number is kept — and it is kept in one grammar because `noteOf()` is the only writer.
   * @returns {string} the job id as text, or '' when the payout was not raised for a job
   */
  static jobFromNote(note) {
    const job = /job #(\d+)/i.exec(String(note || ''));
    return job ? job[1] : '';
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
