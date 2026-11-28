'use strict';

/**
 * Money — every ZAR amount on this platform is NUMERIC(12,2) (db/schema.sql) and every
 * arithmetic step here is done in INTEGER CENTS before it touches a number, because
 * `0.1 + 0.2 !== 0.3` is not an acceptable bug in a ledger.
 *
 * `Money.sql(cents)` hands pg a decimal STRING, which NUMERIC parses exactly — so no
 * float ever travels to or from the database as a number.
 */
const MAX_ZAR = 9999999999.99; // NUMERIC(12,2)

class Money {
  static get MAX_ZAR() { return MAX_ZAR; }

  /**
   * 'R 1 234.50' | 1234.5 | '1234.50' | '123456' → integer cents (or null).
   *
   * The dot is the only decimal mark: a string that is not a plain decimal (after dropping a
   * leading `R` and the spaces a display form uses as thousands separators) is refused rather
   * than cleaned up. Stripping punctuation is how `"12,50"` became 1250 cents; a caller that
   * meant R1 250 must say `"1250.00"`.
   */
  static cents(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return null;
      return Money.round(value * 100);
    }
    const text = String(value).trim().replace(/^R\s*/i, '').replace(/\s+/g, '');
    if (!/^-?\d{1,10}(\.\d{1,2})?$/.test(text)) return null;
    const n = Number.parseFloat(text);
    if (!Number.isFinite(n)) return null;
    return Money.round(n * 100);
  }

  /** Half-up rounding to whole cents (never banker's rounding: ZAR rounds away from 0). */
  static round(cents) {
    return Math.sign(cents) * Math.round(Math.abs(cents));
  }

  /** integer cents → exact decimal string for a NUMERIC parameter. */
  static sql(cents) {
    const c = Money.round(Number(cents) || 0);
    const sign = c < 0 ? '-' : '';
    const abs = Math.abs(c);
    return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
  }

  /** integer cents → Number, for JSON APIs and comparisons. */
  static decimal(cents) {
    return Money.round(Number(cents) || 0) / 100;
  }

  /** pg gives NUMERIC back as a string; normalise both directions to cents. */
  static centsOf(numeric) {
    if (numeric === null || numeric === undefined) return 0;
    if (typeof numeric === 'number') return Money.round(numeric * 100);
    return Money.cents(String(numeric)) ?? 0;
  }

  /**
   * Platform commission on a gross amount (CONTRACTS §8.4: 10 % on provider payouts).
   * @returns {{gross_cents:number, fee_cents:number, net_cents:number, fee_pct:number}}
   */
  static split(grossCents, feePct) {
    const gross = Money.round(Number(grossCents) || 0);
    const pct = Number.isFinite(feePct) ? feePct : 0;
    const fee = Money.round((gross * pct) / 100);
    return { gross_cents: gross, fee_cents: fee, net_cents: gross - fee, fee_pct: pct };
  }

  /**
   * A platform fee ADDED ON TOP of an agreed face amount, for the kinds where the payer is charged
   * more than the number they agreed to (docs/rent-payments-brief.md: the fee "accumulates on top of
   * checkout"). This is NOT `split()`, and the difference is the whole point: `split` carves the fee
   * OUT of money that was already owed, so the payee receives less than the face; `surcharge` leaves
   * the face intact and asks the payer for face + fee, so the payee receives exactly what was agreed.
   * Getting these two backwards on rent would either short-change the host or surprise the guest with
   * a bigger number than their lease, and both are disputes about somebody's money.
   * @returns {{face_cents:number, fee_cents:number, gross_cents:number, fee_pct:number}}
   */
  static surcharge(faceCents, feePct) {
    const face = Money.round(Number(faceCents) || 0);
    const pct = Number.isFinite(feePct) ? feePct : 0;
    const fee = Money.round((face * pct) / 100);
    return { face_cents: face, fee_cents: fee, gross_cents: face + fee, fee_pct: pct };
  }

  static withinRange(centsValue) {
    return Math.abs(Number(centsValue) || 0) <= Money.cents(MAX_ZAR);
  }

  /** 'R 1 234.50' — the display form used by receipts (views also have fmt.money). */
  static format(centsValue) {
    return `R ${Money.decimal(centsValue).toLocaleString('en-ZA', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }
}

module.exports = { Money };
