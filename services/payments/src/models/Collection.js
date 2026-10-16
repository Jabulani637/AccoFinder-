'use strict';
const { StateMachine } = require('./StateMachine');
const { Money } = require('../core/Money');
const { Dates } = require('../core/Dates');

/**
 * Collection — one attempt to pull one bill through one mandate.
 *
 * This row exists because DebiCheck is not an API call. Stitch takes a batch file at least three business
 * days before the day the bank may debit, the answer comes back in a file the following morning, and
 * "insufficient funds" is therefore a fact that arrives days after we asked for it. Without a row per
 * attempt there is nowhere to park a submitted-but-unanswered collection, and the next run of the batch
 * builder would put the same debit on the wire twice — which for a guest means two rent debits in one
 * month and a bank dispute we would lose.
 *
 * A `failed` row is not the end of the bill: the bill stays open, and the retry is a NEW row (a fresh
 * nonce, a new batch), which is why the schema's unique index is partial and covers only the live states.
 */
const FAILURE_MESSAGES = {
  insufficientfunds: 'There were not enough funds in the account on the collection day.',
  cancelled: 'The collection was cancelled before it reached the bank.',
  forbidden: 'The bank refused the collection — the mandate has probably been stopped or cancelled.',
  exceededaccountlimits: 'The amount is more than the bank allows out of that account on one day.',
  bankintegrationfailure: 'The bank could not process the collection. It will go out with the next batch.',
  accountstopped: 'This payment was stopped by the account holder at their bank.',
  unknown: 'The bank declined the collection.',
};

/** Reasons a retry is worth the guest's money being asked for again. */
const RETRYABLE = ['insufficientfunds', 'bankintegrationfailure', 'exceededaccountlimits'];

class Collection {
  /** @returns {StateMachine} scheduled → submitted → success | failed; scheduled/submitted → cancelled */
  static get machine() {
    if (!Collection._machine) {
      Collection._machine = new StateMachine({
        name: 'mandate_collection',
        label: 'Collection',
        states: ['scheduled', 'submitted', 'success', 'failed', 'cancelled'],
        edges: {
          scheduled: ['submitted', 'cancelled'],
          submitted: ['success', 'failed', 'cancelled'],
          success: [],
          failed: [],
          cancelled: [],
        },
      });
    }
    return Collection._machine;
  }

  static get STATUSES() { return Collection.machine.states; }

  /** The states the partial unique index reserves — one live attempt per bill, ever. */
  static LIVE_STATES = ['scheduled', 'submitted'];

  static isLive(status) {
    return Collection.LIVE_STATES.includes(String(status));
  }

  /** Debit-order OUTPUT rows we have not been given a final answer for yet. */
  static isSettled(status) {
    return String(status) === 'success' || String(status) === 'failed';
  }

  /**
   * A DebiCheck batch has to leave the building before the bank can act on it. Working in CALENDAR days
   * here would put a Friday submission on the wire for a Monday and get the whole file declined, so the
   * count skips weekends — and a public holiday can still break it, which is why the batch builder keeps
   * an extra day of its own.
   * @returns {string|null} the last date we may hand the file over for that action date
   */
  static lastSubmitDate(actionDate, businessDays = 3) {
    return Dates.businessDaysBefore(actionDate, businessDays);
  }

  /** Guest-readable sentence for a bank failure, keyed on the provider's own reason string. */
  static failureMessage(reason) {
    const key = String(reason || '').toLowerCase().replace(/[^a-z]/g, '');
    return FAILURE_MESSAGES[key] || FAILURE_MESSAGES.unknown;
  }

  static isRetryable(reason) {
    const key = String(reason || '').toLowerCase().replace(/[^a-z]/g, '');
    return RETRYABLE.includes(key);
  }

  /**
   * The amount to pull: what is still outstanding on the bill, but never more than the mandate
   * authorises. A collection for R 6 100 against a R 5 800 mandate is refused by the bank AND is a breach
   * of the consent the guest gave, so the ceiling is applied here rather than left to the caller.
   * @returns {{cents:number, capped:boolean}}
   */
  static amountFor(outstandingCents, authorisedCents) {
    const wanted = Money.round(Number(outstandingCents) || 0);
    const ceiling = Money.round(Number(authorisedCents) || 0);
    if (wanted <= ceiling) return { cents: wanted, capped: false };
    return { cents: ceiling, capped: true };
  }

  static fromRow(row) {
    if (!row) return null;
    const cents = Money.centsOf(row.amount_zar);
    return {
      id: Number(row.id),
      mandate_id: Number(row.mandate_id),
      bill_id: Number(row.bill_id),
      lease_id: Number(row.lease_id),
      action_date: Dates.of(row.action_date),
      amount_zar: Money.decimal(cents),
      amount_cents: cents,
      status: row.status,
      provider: row.provider,
      batch_ref: row.batch_ref || null,
      collection_ref: row.collection_ref || null,
      failure_reason: row.failure_reason || '',
      failure_message: row.failure_reason ? Collection.failureMessage(row.failure_reason) : '',
      retryable: String(row.status) === 'failed' && Collection.isRetryable(row.failure_reason),
      note: row.note || '',
      live: Collection.isLive(row.status),
      can_move_to: Collection.machine.nextStates(row.status),
      submitted_at: row.submitted_at ? isoTime(row.submitted_at) : null,
      settled_at: row.settled_at ? isoTime(row.settled_at) : null,
      created_at: isoTime(row.created_at),
    };
  }

  static describe(row) {
    if (!row) return 'Collection ?';
    return `Collection ${Money.format(Money.centsOf(row.amount_zar))} on ${Dates.of(row.action_date)}`;
  }
}

function isoTime(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
}

module.exports = { Collection };
