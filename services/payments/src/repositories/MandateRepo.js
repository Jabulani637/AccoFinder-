'use strict';
const { Money } = require('../core/Money');

/**
 * MandateRepo — SQL over `payments.mandate`.
 *
 * A mandate is a legal instruction the guest gave in their OWN banking app, and the row is the only trace
 * of it we are allowed to hold: no account number, no ID number, just the provider's references, the bank
 * slug, the last four digits, and the amount that was consented to. So this file has no method that
 * accepts an account number, and the column list below is the whitelist that decides what a webhook or an
 * operator can ever write.
 */
const MANDATE_COLUMNS = `
  id, lease_id, user_id, provider, mandate_ref, provider_consent_ref, contract_ref, bank_id,
  account_type, masked_account, account_holder_name, authorised_amount_zar, frequency, status,
  authentication_url, pending_since, authenticated_at, cancelled_at, cancel_reason, created_at, updated_at`;

/** The same list with the join's alias on it, derived so the two can never drift apart. */
const ALIASED_COLUMNS = MANDATE_COLUMNS.split(',').map((c) => `m.${c.trim()}`).join(', ');

/** Column for each writable field, and how the value is bound. */
const PATCHABLE = {
  mandate_ref: { column: 'mandate_ref', cast: 'text' },
  provider_consent_ref: { column: 'provider_consent_ref', cast: 'text' },
  contract_ref: { column: 'contract_ref', cast: 'text' },
  authentication_url: { column: 'authentication_url', cast: 'text' },
  bank_id: { column: 'bank_id', cast: 'text' },
  account_type: { column: 'account_type', cast: 'text' },
  masked_account: { column: 'masked_account', cast: 'text' },
  account_holder_name: { column: 'account_holder_name', cast: 'text' },
  authorised_amount_cents: { column: 'authorised_amount_zar', cast: 'numeric', money: true },
  frequency: { column: 'frequency', cast: 'text' },
  status: { column: 'status', cast: 'text' },
  authenticated_at: { column: 'authenticated_at', cast: 'timestamptz' },
  cancelled_at: { column: 'cancelled_at', cast: 'timestamptz' },
  cancel_reason: { column: 'cancel_reason', cast: 'text' },
};

class MandateRepo {
  constructor(db) {
    this.db = db;
  }

  // -------------------------------------------------------------------- writes

  async insert(target, {
    leaseId, userId, provider = 'stitch', authorisedCents, frequency = 'monthly', contractRef = null,
    bankId = null, accountType = 'cheque', maskedAccount = null, accountHolderName = '',
    providerConsentRef = null, authenticationUrl = null, status = 'pending',
  }) {
    return target.one(
      `INSERT INTO payments.mandate
         (lease_id, user_id, provider, authorised_amount_zar, frequency, contract_ref, bank_id,
          account_type, masked_account, account_holder_name, provider_consent_ref,
          authentication_url, status, pending_since)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, now())
       RETURNING ${MANDATE_COLUMNS}`,
      [
        Number(leaseId), Number(userId), String(provider),
        Money.sql(Money.round(Number(authorisedCents) || 0)), String(frequency),
        contractRef ? String(contractRef) : null, bankId ? String(bankId) : null,
        String(accountType || 'cheque'), maskedAccount ? String(maskedAccount).slice(-4) : null,
        String(accountHolderName || '').slice(0, 120),
        providerConsentRef ? String(providerConsentRef) : null,
        authenticationUrl ? String(authenticationUrl).slice(0, 900) : null,
        String(status || 'pending'),
      ]
    );
  }

  /**
   * Guarded status change plus any provider fields that came with the signal. `from` is required whenever
   * a status moves, so two deliveries of the same `payment-consent-request` event cannot both "grant" it —
   * the second updates 0 rows and the caller re-reads.
   */
  async apply(target, { mandateId, from = null, patch = {} }) {
    const sets = ['updated_at = now()'];
    const params = [Number(mandateId)];
    for (const [field, value] of Object.entries(patch)) {
      const spec = PATCHABLE[field];
      if (!spec) continue;
      const bound = spec.money
        ? Money.sql(Money.round(Number(value) || 0))
        : spec.cast === 'timestamptz'
          ? (value ? new Date(value) : null)
          : value === null || value === undefined ? null : String(value);
      params.push(bound);
      sets.push(`${spec.column} = $${params.length}::${spec.cast}`);
    }
    let sql = `UPDATE payments.mandate SET ${sets.join(', ')} WHERE id = $1`;
    if (from) {
      params.push(String(from));
      sql += ` AND status = $${params.length}`;
    }
    return target.one(`${sql} RETURNING ${MANDATE_COLUMNS}`, params);
  }

  // --------------------------------------------------------------------- reads

  async find({ mandateId, target = this.db }) {
    return target.one(`SELECT ${MANDATE_COLUMNS} FROM payments.mandate WHERE id = $1`, [Number(mandateId)]);
  }

  /** The one live mandate a lease has — pending, authenticating, active or paused. */
  async liveForLease({ leaseId, target = this.db }) {
    return target.one(
      `SELECT ${MANDATE_COLUMNS} FROM payments.mandate
        WHERE lease_id = $1 AND status IN ('pending','authenticating','active','paused')
        ORDER BY id DESC LIMIT 1`,
      [Number(leaseId)]
    );
  }

  /**
   * The newest mandate on the stay whatever its state — the one that ENDED, when `liveForLease` came back
   * empty. A guest's page needs it for a different sentence than the live one: without this row the page
   * can only say "raise a consent", when what actually happened is that a consent existed and stopped, and
   * the guest is now paying each period by hand.
   */
  async latestForLease({ leaseId, target = this.db }) {
    return target.one(
      `SELECT ${MANDATE_COLUMNS} FROM payments.mandate WHERE lease_id = $1 ORDER BY id DESC LIMIT 1`,
      [Number(leaseId)]
    );
  }

  async historyForLease({ leaseId, limit = 10, target = this.db }) {
    return target.all(
      `SELECT ${MANDATE_COLUMNS} FROM payments.mandate WHERE lease_id = $1 ORDER BY id DESC LIMIT $2`,
      [Number(leaseId), Math.min(Number(limit) || 10, 50)]
    );
  }

  /**
   * A provider callback arrives with its own ids, never ours. Both are searched: the consent request we
   * created, and the bank-issued mandate reference the debit order was written against.
   */
  async byProviderRef({ provider, consentRef = null, mandateRef = null, target = this.db }) {
    const params = [String(provider)];
    let sql = `SELECT ${MANDATE_COLUMNS} FROM payments.mandate WHERE provider = $1`;
    if (consentRef) {
      params.push(String(consentRef));
      sql += ` AND provider_consent_ref = $${params.length}`;
    } else if (mandateRef) {
      params.push(String(mandateRef));
      sql += ` AND mandate_ref = $${params.length}`;
    } else {
      return null;
    }
    sql += ' ORDER BY id DESC LIMIT 1';
    return target.one(sql, params);
  }

  /**
   * The batch builder's read: an active mandate on an active lease. Amount checking happens in
   * `Mandate.collectable()`, not in SQL, because the ceiling is compared to a bill total only the service
   * has summed.
   */
  async collectable({ afterId = 0, limit = 200, target = this.db } = {}) {
    const params = [Number(afterId) || 0, Math.min(Number(limit) || 200, 500)];
    return target.all(
      `SELECT ${ALIASED_COLUMNS}
         FROM payments.mandate m
         JOIN payments.lease l ON l.id = m.lease_id
        WHERE m.status = 'active' AND l.status = 'active' AND m.id > $1
        ORDER BY m.id LIMIT $2`,
      params
    );
  }
}

module.exports = { MandateRepo, MANDATE_COLUMNS, PATCHABLE };
