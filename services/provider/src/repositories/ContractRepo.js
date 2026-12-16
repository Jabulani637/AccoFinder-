'use strict';

/**
 * ContractRepo — all SQL over `maintenance.contract`, the record that a host and a service
 * professional work with each other, on what terms (docs/roles-applications-contracts-brief.md §7).
 *
 * It exists because the relationship used to have no home: `maintenance.landlord_provider` was a
 * shortlist with no terms, and a provider_id on one tenant's fault report was the only evidence a
 * host had ever chosen a plumber. A job that is quoted and paid for needs the agreement behind it to
 * be a row somebody agreed to, not a side effect of an assignment.
 *
 * OWN SCHEMA ONLY, like MaintenanceRepo: no `listings`, no `account`. A contract's property is
 * decorated over HTTP (MarketClient §8.1) and its two people come back from IdentityClient (§1).
 * Every WHERE fragment here comes from a fixed whitelist with numbered parameters.
 *
 * The lifecycle verbs — proposed / active / declined / revoked — are `ops.mandate`'s on purpose
 * (db/schema.sql:2380, migrations/2026-12-01-agency-mandates.sql). Two consent records in one product
 * using different words for the same transition is how a reviewer ends up trusting neither.
 */
const CONTRACT_COLUMNS = `
  k.id, k.landlord_user_id, k.provider_user_id, k.property_id, k.trades,
  k.rate_note, k.scope_note, k.decision_note, k.status,
  k.proposed_by, k.decided_by, k.proposed_at, k.decided_at,
  to_char(k.valid_from, 'YYYY-MM-DD') AS valid_from,
  to_char(k.valid_to, 'YYYY-MM-DD') AS valid_to,
  k.created_at, k.updated_at`;

/** What an INSERT … RETURNING gives back: the same fields, no joins (an INSERT cannot have any). */
const INSERT_RETURNING = `
  id, landlord_user_id, provider_user_id, property_id, trades,
  rate_note, scope_note, decision_note, status,
  proposed_by, decided_by, proposed_at, decided_at,
  to_char(valid_from, 'YYYY-MM-DD') AS valid_from,
  to_char(valid_to, 'YYYY-MM-DD') AS valid_to,
  created_at, updated_at`;

/** The four states the schema's CHECK allows. Anything else is refused before it reaches SQL. */
const STATUSES = ['proposed', 'active', 'declined', 'revoked'];

class ContractRepo {
  constructor(db) {
    this.db = db;
  }

  static get STATUSES() { return STATUSES.slice(); }

  // ------------------------------------------------------------------ writes

  /**
   * One invitation, or the `active` row a provider's acceptance turns it into.
   * `status` is passed rather than hardcoded because the desk-side seed of a single-job agreement
   * (§7: "accepting the job silently opens a contract") creates the row already agreed.
   */
  async insert(target, { landlordUserId, providerUserId, propertyId, trades, rateNote,
    scopeNote, status, proposedBy, decidedBy = null, validFrom = null, validTo = null }) {
    return target.one(
      `INSERT INTO maintenance.contract
          (landlord_user_id, provider_user_id, property_id, trades, rate_note, scope_note, status,
           proposed_by, decided_by, decided_at, valid_from, valid_to)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::timestamptz, $11::date, $12::date)
       RETURNING ${INSERT_RETURNING}`,
      [
        landlordUserId, providerUserId, propertyId,
        trades && trades.length ? trades : [],
        rateNote || '', scopeNote || '', status,
        proposedBy, decidedBy,
        decidedBy ? new Date() : null,
        validFrom, validTo,
      ]
    );
  }

  /**
   * The one guarded move: `WHERE id AND status = <from>` means two people answering the same
   * invitation at once settle one row, and the loser's UPDATE matches nothing and is reported as a
   * conflict rather than silently rewriting an answer that was already given.
   * @returns {Promise<object|null>} the moved row, or null when the guard matched nothing
   */
  async decide(target, { contractId, from, to, byUserId, note }) {
    return target.one(
      `UPDATE maintenance.contract
          SET status = $2, decided_by = $3, decided_at = now(), decision_note = $4, updated_at = now()
        WHERE id = $1 AND status = $5
        RETURNING ${INSERT_RETURNING}`,
      [contractId, to, byUserId, note || '', from]
    );
  }

  /** Points a work order at the agreement it was raised under (§7's `contract_id`). */
  async linkRequest(target, requestId, contractId) {
    return target.exec(
      `UPDATE maintenance.service_request
          SET contract_id = $2, updated_at = now()
        WHERE id = $1`,
      [requestId, contractId]
    );
  }

  // ------------------------------------------------------------------- reads

  /** Filter set shared by the list, the count and the badge counters. */
  static where({ landlordId = null, providerId = null, propertyId = null,
    contractId = null, statuses = null }) {
    const clauses = [];
    const params = [];
    const add = (fragment, value) => {
      params.push(value);
      clauses.push(fragment.replace('?', `$${params.length}`));
    };
    if (contractId) add('k.id = ?', contractId);
    if (landlordId) add('k.landlord_user_id = ?', landlordId);
    if (providerId) add('k.provider_user_id = ?', providerId);
    // `property_id = X OR property_id IS NULL` is the whole-portfolio case folded in: a host who said
    // "you are my plumber" covers every building they have, so a property filter must still find them.
    if (propertyId) add('(k.property_id = ? OR k.property_id IS NULL)', propertyId);
    if (statuses && statuses.length) add('k.status = ANY(?::text[])', statuses);
    return { sql: clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', params };
  }

  async find(contractId, target = this.db) {
    return target.one(`SELECT ${CONTRACT_COLUMNS} FROM maintenance.contract k WHERE k.id = $1`, [contractId]);
  }

  async list(filters, { limit = 100, offset = 0 } = {}) {
    const where = ContractRepo.where(filters);
    return this.db.all(
      `SELECT ${CONTRACT_COLUMNS} FROM maintenance.contract k ${where.sql}
        ORDER BY (k.status = 'proposed') DESC, k.proposed_at DESC, k.id DESC
        LIMIT ${Math.min(Number(limit) || 100, 200)} OFFSET ${Math.max(Number(offset) || 0, 0)}`,
      where.params
    );
  }

  async count(filters) {
    const where = ContractRepo.where(filters);
    const row = await this.db.one(
      `SELECT COUNT(*)::int AS total FROM maintenance.contract k ${where.sql}`,
      where.params
    );
    return row ? Number(row.total) : 0;
  }

  /**
   * status → count for one side of the relationship, in one round trip: the provider desk's
   * "Invitations (3)" tab and a host's roster header both read this rather than counting rows in
   * JavaScript, which would only count the page.
   * @param {{providerId?: number, landlordId?: number}} side exactly one of the two names the reader
   */
  async statusCounts({ providerId = null, landlordId = null }) {
    const column = providerId ? 'provider_user_id' : 'landlord_user_id';
    const row = await this.db.one(
      `SELECT
          COUNT(*) FILTER (WHERE status = 'proposed')::int AS proposed,
          COUNT(*) FILTER (WHERE status = 'active')::int   AS active,
          COUNT(*) FILTER (WHERE status = 'declined')::int  AS declined,
          COUNT(*) FILTER (WHERE status = 'revoked')::int   AS revoked,
          COUNT(*)::int                                     AS all_rows
         FROM maintenance.contract
        WHERE ${column} = $1`,
      [providerId || landlordId]
    );
    return {
      proposed: Number(row.proposed),
      active: Number(row.active),
      declined: Number(row.declined),
      revoked: Number(row.revoked),
      all: Number(row.all_rows),
    };
  }

  /**
   * The live agreement between two people, preferring the one written for this building.
   *
   * `(property_id = $3) DESC NULLS LAST` is that preference: a host who agreed terms for one property
   * and also holds a portfolio agreement gets the specific one on a job at that property, because the
   * specific one is what they were quoting when they wrote it. `contract_one_active` guarantees at most
   * one row per shape, so this is a choice between two, never a tie.
   */
  async activeFor(landlordId, providerId, propertyId = null, target = this.db) {
    return target.one(
      `SELECT ${CONTRACT_COLUMNS} FROM maintenance.contract k
        WHERE k.landlord_user_id = $1 AND k.provider_user_id = $2 AND k.status = 'active'
          AND (k.property_id IS NULL OR k.property_id = $3)
        ORDER BY (k.property_id = $3) DESC NULLS LAST, k.property_id NULLS LAST, k.decided_at DESC NULLS LAST
        LIMIT 1`,
      [landlordId, providerId, propertyId]
    );
  }

  /** How much work already hangs off this agreement — the sentence a revoke has to be honest about. */
  async jobCount(contractId) {
    const row = await this.db.one(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status IN ('pending','approved','assigned','in_progress','completed'))::int AS live
         FROM maintenance.service_request WHERE contract_id = $1`,
      [contractId]
    );
    return { total: Number(row.total), live: Number(row.live) };
  }
}

module.exports = { ContractRepo, CONTRACT_COLUMNS };
