'use strict';

/** platform.events outbox writer (CONTRACTS §3.4). */
class EventRepository {
  constructor(db) {
    this.db = db;
  }

  /** @returns {Promise<{id: string, at: Date}|null>} */
  async record(type, actor, payload = {}, client = null) {
    return this.db.one(
      'INSERT INTO platform.events (type, actor, payload) VALUES ($1, $2, $3::jsonb) RETURNING id, at',
      [type, String(actor ?? ''), JSON.stringify(payload)], client,
    );
  }

  /** Recent outbox rows mentioning one of my listings — used on the dashboard feed. */
  async recentForLandlord(landlordId, limit = 10) {
    return this.db.all(`
      SELECT id, type, actor, payload, at FROM platform.events
      WHERE payload ->> 'landlord_id' = $1::text
         OR payload -> 'listing' ->> 'landlord_id' = $1::text
      ORDER BY id DESC LIMIT $2`, [landlordId, limit]);
  }
}

module.exports = { EventRepository };
