'use strict';

/**
 * EventRepo — the platform outbox (docs/CONTRACTS.md §3.4) read side.
 *
 * Providers already write their transitions here through JobRepo; this class is the
 * HTTP pull feed the contract promises consumers:
 *   GET <owner>/api/events?after_id=N&type=x     (X-Internal-Token, §8)
 * Consumers keep their own `after_id` checkpoint, so a service that is down for hours
 * loses nothing (ARCHITECTURE §9.4 — a producer never blocks on a consumer).
 *
 * READ SIDE = OWNED TYPES ONLY. In v1 the table is shared with the other Node services,
 * so an unfiltered tail would rebroadcast portal's and web's events from this port;
 * every query here carries `type = ANY(OWNED_TYPES)`, which is the §3.4 "publish what
 * you own" rule enforced at the only place this service can enforce it. Task #13 (one
 * database per service) makes the table itself private and this filter belt-and-braces.
 *
 * `id` is a BIGINT keyset, so the query is an index range scan on platform.events
 * (events_type_idx covers the ?type= variant).
 */
const EVENT_COLUMNS = 'id, type, actor, payload, at';

class EventRepo {
  /**
   * The types this service appends. In v1 every Node service shares the `accofinder`
   * database, so `platform.events` also carries web's `listing.status.changed` and
   * portal's `application.*` rows. Those are not ours to rebroadcast — the feed is
   * filtered to this list (see the class doc), which is the read-side equivalent of
   * "only publish what you own" (CONTRACTS §3.4).
   */
  static OWNED_TYPES = Object.freeze([
    'service_request.status.changed',
    'provider.job.assigned',
    'provider.verification.changed',
    // roles brief §6: an approval is more than the flag — it is the moment a provider becomes findable. Written
    // in the same transaction as the profile row, so a consumer that sees the state change also sees which
    // columns were published, and a desk that misses the event can be brought up to date from it.
    'provider.profile.published',
    // brief §7: a host↔provider agreement is consent, and consent is exactly the kind of thing the
    // outbox exists to keep a record of outside the table it changed.
    'provider.contract.changed',
  ]);

  static owns(type) {
    return EventRepo.OWNED_TYPES.includes(String(type || '').trim().toLowerCase());
  }

  constructor(db) {
    this.db = db;
  }

  /** Append one outbox row inside the caller's transaction (`target` = Db or Tx). */
  async insert(target, { type, actor, payload }) {
    return target.one(
      `INSERT INTO platform.events (type, actor, payload)
       VALUES ($1, $2::text, $3::jsonb)
       RETURNING id`,
      [String(type), String(actor === null || actor === undefined ? '' : actor), JSON.stringify(payload || {})]
    );
  }

  /**
   * The types a read may cover: the caller's filter narrowed to what this service owns,
   * or the whole owned list when the caller named none. An EMPTY array means "the caller
   * named only someone else's types" and both read methods answer with nothing.
   */
  #types(types) {
    const wanted = (Array.isArray(types) ? types : [types])
      .map((t) => String(t || '').trim().toLowerCase())
      .filter(Boolean);
    return wanted.length ? wanted.filter((t) => EventRepo.owns(t)) : EventRepo.OWNED_TYPES.slice();
  }

  /**
   * Tail the feed.
   * @param {number} afterId exclusive lower bound (the consumer's checkpoint)
   * @param {string[]} types optional type filter (repeatable `?type=a&type=b`), always
   *                         intersected with OWNED_TYPES
   */
  async tail({ afterId = 0, types = [], limit = 50 }) {
    const allowed = this.#types(types);
    if (!allowed.length) return [];
    const params = [afterId, allowed];
    let sql = `SELECT ${EVENT_COLUMNS} FROM platform.events WHERE id > $1 AND type = ANY($2::text[])`;
    params.push(Math.min(Number(limit) || 50, 200));
    sql += ` ORDER BY id ASC LIMIT $${params.length}`;
    return this.db.all(sql, params);
  }

  /**
   * Newest id of what this service publishes — lets a consumer start "from the end"
   * instead of replaying history. Type-scoped, so it can never hint at another
   * service's traffic.
   */
  async latestId(types = []) {
    const allowed = this.#types(types);
    if (!allowed.length) return '0';
    const row = await this.db.one(
      'SELECT COALESCE(MAX(id), 0)::bigint AS id FROM platform.events WHERE type = ANY($1::text[])',
      [allowed]
    );
    return row ? String(row.id) : '0';
  }

  /** What this service is allowed to publish — handy for /api/health style introspection. */
  get ownedTypes() {
    return EventRepo.OWNED_TYPES.slice();
  }
}

module.exports = { EventRepo };
