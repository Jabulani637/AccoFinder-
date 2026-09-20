'use strict';

/**
 * PayerRepo — `payments.payer`: one gateway customer per platform user, plus the saved
 * card the user explicitly made default.
 *
 * This is the only table where a "user id from another domain" is stored, and it is a
 * plain BIGINT: db/schema.sql declares `REFERENCES account.users(id)`, which cannot
 * exist in a per-service database (ARCHITECTURE §3 — "plain IDs, no cross-database
 * foreign keys"), so scripts/init-db.js strips those clauses. Identity is resolved over
 * HTTP through IdentityClient, never by joining here.
 */
const PAYER_COLUMNS = 'user_id, gateway, customer_ref, default_auth_id, created_at';

class PayerRepo {
  constructor(db) {
    this.db = db;
  }

  async find(userId, { target = this.db } = {}) {
    return target.one(`SELECT ${PAYER_COLUMNS} FROM payments.payer WHERE user_id = $1`, [Number(userId)]);
  }

  /** First-touch row: create it lazily on the first charge, as the schema comment says. */
  async ensure(target, { userId, gateway }) {
    const row = await target.one(
      `INSERT INTO payments.payer (user_id, gateway)
       VALUES ($1, $2)
       ON CONFLICT (user_id) DO NOTHING
       RETURNING ${PAYER_COLUMNS}`,
      [Number(userId), String(gateway)]
    );
    if (row) return row;
    // Already there: keep the gateway column honest if the deployment switched adapters.
    return target.one(
      `UPDATE payments.payer SET gateway = $2 WHERE user_id = $1 RETURNING ${PAYER_COLUMNS}`,
      [Number(userId), String(gateway)]
    );
  }

  async setCustomerRef(target, { userId, customerRef }) {
    const value = String(customerRef || '').trim();
    if (!value) return this.find(userId, { target });
    return target.one(
      `UPDATE payments.payer SET customer_ref = $2 WHERE user_id = $1 RETURNING ${PAYER_COLUMNS}`,
      [Number(userId), value]
    );
  }

  /**
   * Saved card. The code comes from OUR OWN stored receipt of a charge this user paid —
   * a browser never posts a card token, so a caller cannot register someone else's card.
   */
  async setDefaultCard(target, { userId, authCode }) {
    return target.one(
      `UPDATE payments.payer SET default_auth_id = $2 WHERE user_id = $1 RETURNING ${PAYER_COLUMNS}`,
      [Number(userId), String(authCode).slice(0, 80)]
    );
  }

  async clearDefaultCard(target, { userId }) {
    return target.one(
      `UPDATE payments.payer SET default_auth_id = NULL WHERE user_id = $1 RETURNING ${PAYER_COLUMNS}`,
      [Number(userId)]
    );
  }

  /** Staff oversight: how many gateway customers we hold, and how many have a card. */
  async stats() {
    const row = await this.db.one(
      `SELECT COUNT(*)::bigint AS total,
              COUNT(*) FILTER (WHERE customer_ref IS NOT NULL)::bigint AS with_customer,
              COUNT(*) FILTER (WHERE default_auth_id IS NOT NULL)::bigint AS with_card
         FROM payments.payer`
    );
    return {
      total: Number(row && row.total) || 0,
      with_customer: Number(row && row.with_customer) || 0,
      with_card: Number(row && row.with_card) || 0,
    };
  }
}

module.exports = { PayerRepo };
