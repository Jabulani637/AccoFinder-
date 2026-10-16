'use strict';
const { StateMachine } = require('./StateMachine');
const { Money } = require('../core/Money');

/**
 * Mandate — the guest's authenticated instruction to their OWN bank: pay AccoFinder, for this lease, this
 * amount, on this schedule.
 *
 * Three facts from the DebiCheck rules shape this file, and none of them are style choices:
 *
 *   1. Only a completed collection is final. A DebiCheck debit cannot be reversed the way a card payment
 *      can, so nothing here may be marked `active` except from the provider's own granted signal.
 *   2. The guest can stop future collections at their bank without telling us. `cancelled` therefore has
 *      to be reachable from `active` by an inbound event, not only by a click, and the bill it failed to
 *      pay must fall back to self-service checkout rather than vanish.
 *   3. A changed amount needs fresh consent. `authorised_amount_zar` is the FIXED base rent and nothing
 *      else, which is why variable extras (water, electricity, a cleaning month) stay checkout-only
 *      instead of silently exceeding the mandate the guest agreed to.
 *
 * There is no account number on this row and there must never be one: the provider holds it and hands
 * back `mandate_ref`, and `masked_account` is the last four digits we can say out loud on a support call.
 */
const PROVIDER_CONSENT_STATES = {
  PaymentConsentPending: 'pending',
  PaymentConsentProcessing: 'authenticating',
  PaymentConsentGranted: 'active',
  PaymentConsentFailed: 'declined',
  PaymentConsentCancelled: 'cancelled',
  PaymentConsentExpired: 'expired',
  PaymentConsentRevoked: 'cancelled',
  PaymentConsentPaused: 'paused',
};

/** Stitch's `DebiCheckBankId` slugs for South African banks; unknown slugs pass through unchanged. */
const BANK_NAMES = {
  absa: 'Absa',
  capitec: 'Capitec',
  fnb: 'FNB',
  nedbank: 'Nedbank',
  standard_bank: 'Standard Bank',
  tymebank: 'TymeBank',
  za_bidvest: 'Bidvest Bank',
  za_finbond_net1: 'Finbond / Net1',
  za_finbond_mutual_bank: 'Finbond Mutual Bank',
  access_bank: 'Access Bank',
  african_bank: 'African Bank',
};

const CANCEL_REASONS = ['at_bank', 'by_guest', 'revoked', 'expired', 'declined'];

/**
 * The same five reasons, in the words a guest reads. The slugs are for the dispute file and the provider's
 * webhook; a page that prints `at_bank` has told the guest nothing, and the one place that knows the
 * difference between "you stopped it at your bank" and "your bank declined it" is the model that stores it.
 */
const CANCEL_REASON_LABELS = {
  at_bank: 'you stopped it at your bank',
  by_guest: 'you cancelled it here',
  revoked: 'the debit-order provider revoked it',
  expired: 'it expired before your bank approved it',
  declined: 'your bank declined it',
};

class Mandate {
  /** @returns {StateMachine} pending → authenticating → active ⇄ paused; any live state → cancelled */
  static get machine() {
    if (!Mandate._machine) {
      Mandate._machine = new StateMachine({
        name: 'mandate',
        label: 'Mandate',
        states: ['pending', 'authenticating', 'active', 'paused', 'cancelled', 'declined', 'expired'],
        edges: {
          pending: ['authenticating', 'active', 'declined', 'cancelled', 'expired'],
          authenticating: ['active', 'declined', 'cancelled', 'expired'],
          active: ['paused', 'cancelled', 'expired'],
          paused: ['active', 'cancelled', 'expired'],
          cancelled: [],
          declined: [],
          expired: [],
        },
      });
    }
    return Mandate._machine;
  }

  static get STATUSES() { return Mandate.machine.states; }
  static get ACCOUNT_TYPES() { return ['cheque', 'savings', 'business']; }
  static get FREQUENCIES() { return ['weekly', 'monthly']; }
  static get CANCEL_REASONS() { return [...CANCEL_REASONS]; }
  /** Why a debit order ended, in a sentence fragment a page can drop in. Empty reason reads as empty. */
  static reasonLabel(reason) {
    const key = String(reason || '').trim();
    if (!key) return '';
    return CANCEL_REASON_LABELS[key] || key.replace(/_/g, ' ');
  }
  /** The SA banks a DebiCheck mandate can be raised against, as provider slugs. */
  static get BANKS() { return Object.keys(BANK_NAMES); }
  static get BANK_NAMES() { return { ...BANK_NAMES }; }

  /** Live = the guest is still being asked to deal with it, so only one may exist per lease. */
  static LIVE_STATES = ['pending', 'authenticating', 'active', 'paused'];

  static isLive(status) {
    return Mandate.LIVE_STATES.includes(String(status));
  }

  /** The only state money can be pulled from. */
  static isActive(row) {
    return !!row && String(row.status) === 'active' && !!row.mandate_ref;
  }

  /** weekly leases collect weekly, monthly ones monthly — there is no third cadence in the schema. */
  static frequencyFor(lease) {
    return lease && lease.period === 'week' ? 'weekly' : 'monthly';
  }

  /**
   * `contractReference` is the creditor contract number the guest sees on their own bank statement. Stitch
   * makes it immutable once a collection has run, so it is derived from the lease id rather than generated:
   * two requests for the same lease must produce the same string.
   */
  static contractRef(leaseId) {
    return `ACFM${Number(leaseId) || 0}`;
  }

  /**
   * The rule DebiCheck was invented to enforce, written down: we may only pull a mandate that is active,
   * that we hold a bank reference for, and whose authorised amount covers this collection. Extras above
   * the authorised amount are NOT collectable through this mandate — they go through checkout.
   * @returns {{ok:boolean, reason:string}}
   */
  static collectable(row, amountCents) {
    if (!row) return { ok: false, reason: 'no_mandate' };
    if (String(row.status) === 'paused') return { ok: false, reason: 'mandate_paused' };
    if (String(row.status) !== 'active') return { ok: false, reason: `mandate_${row.status}` };
    if (!row.mandate_ref) return { ok: false, reason: 'no_mandate_ref' };
    const authorised = Money.centsOf(row.authorised_amount_zar);
    const wanted = Money.round(Number(amountCents) || 0);
    if (wanted > authorised) return { ok: false, reason: 'exceeds_authorised_amount' };
    return { ok: true, reason: '' };
  }

  /** Provider state string → ours. An unknown one is a bug we must see, not a state we invent. */
  static stateFromProvider(status) {
    return PROVIDER_CONSENT_STATES[String(status)] || null;
  }

  static bankName(slug) {
    const key = String(slug || '').toLowerCase();
    return BANK_NAMES[key] || (key ? key.replace(/[_-]/g, ' ') : '');
  }

  /** "FNB · cheque · ••••1234" — the whole sentence a support agent reads back to confirm a mandate. */
  static display(row) {
    if (!row) return '';
    const parts = [Mandate.bankName(row.bank_id) || 'your bank', row.account_type || 'cheque'];
    if (row.masked_account) parts.push(`••••${String(row.masked_account).slice(-4)}`);
    return parts.join(' · ');
  }

  static fromRow(row) {
    if (!row) return null;
    const cents = Money.centsOf(row.authorised_amount_zar);
    return {
      id: Number(row.id),
      lease_id: Number(row.lease_id),
      user_id: Number(row.user_id),
      provider: row.provider,
      status: row.status,
      bank: row.bank_id ? { id: row.bank_id, name: Mandate.bankName(row.bank_id) } : null,
      account_type: row.account_type,
      masked_account: row.masked_account || null,
      account_holder_name: row.account_holder_name || '',
      display: Mandate.display(row),
      authorised_zar: Money.decimal(cents),
      authorised_cents: cents,
      frequency: row.frequency,
      mandate_ref: row.mandate_ref || null,
      authentication_url: row.authentication_url || null,
      needs_authentication: String(row.status) === 'pending' || String(row.status) === 'authenticating',
      collectable: Mandate.isActive(row),
      authenticated_at: row.authenticated_at ? isoTime(row.authenticated_at) : null,
      cancelled_at: row.cancelled_at ? isoTime(row.cancelled_at) : null,
      cancel_reason: row.cancel_reason || '',
      // The guest-facing half of the sentence the billing page writes when a debit order is over. It is
      // empty for a live mandate and for one the provider ended by itself (an expiry carries no reason), so
      // the page can print this and fall back to the status without re-deriving either.
      cancel_reason_label: Mandate.reasonLabel(row.cancel_reason),
      can_move_to: Mandate.machine.nextStates(row.status),
      created_at: isoTime(row.created_at),
      updated_at: isoTime(row.updated_at),
    };
  }

  static describe(row) {
    return `Mandate ${row ? `#${row.id} for lease ${row.lease_id}` : '?'}`;
  }
}

function isoTime(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
}

module.exports = { Mandate };
