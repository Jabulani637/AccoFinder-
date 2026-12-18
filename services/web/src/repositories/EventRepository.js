'use strict';

/**
 * EventRepository — appends to the `platform.events` outbox (CONTRACTS §3.4).
 *
 * This is how services/web pushes state changes to every other service without
 * importing a queue: consumers tail `WHERE id > :last`. Outbox writes must
 * never break the user's action, so callers use `record()` which swallows
 * (and logs) failures, or `recordOrThrow()` inside a transaction.
 */
class EventRepository {
  static TYPES = {
    APPLICATION_CREATED: 'application.created',
    APPLICATION_WITHDRAWN: 'application.withdrawn',
    /** The member answered their own acceptance — the fact a building's community room is opened on. */
    APPLICATION_CONFIRMED: 'application.acceptance.confirmed',
    NOTIFICATION_REQUEST: 'notification.request',
  };

  constructor({ db, logger }) {
    this.db = db;
    this.logger = logger ? logger.child('outbox') : null;
  }

  /** @returns {Promise<object|null>} the inserted event row */
  async recordOrThrow(type, actor, payload = {}, client = null) {
    const runner = client || this.db;
    return runner.query(
      'INSERT INTO platform.events (type, actor, payload) VALUES ($1, $2, $3::jsonb) RETURNING id, at',
      [String(type), String(actor ?? ''), JSON.stringify(payload ?? {})],
    ).then((res) => (res.rows && res.rows[0]) || null);
  }

  /** Fire-and-forget variant for the request path. */
  async record(type, actor, payload = {}) {
    try {
      return await this.recordOrThrow(type, actor, payload);
    } catch (err) {
      if (this.logger) this.logger.error(`outbox write failed (${type})`, { message: err.message });
      return null;
    }
  }

  /** Convenience for CONTRACTS §6: ask another service to notify a user. */
  async requestNotification({ userId, channel = 'inapp', title, body, link = '' }) {
    return this.record(EventRepository.TYPES.NOTIFICATION_REQUEST, 'web', {
      user_id: Number(userId) || null, channel, title: String(title || ''), body: String(body || ''), link,
    });
  }

  /** Tail helper used by the stub-bell widget and by tests. */
  async tail(afterId = 0, limit = 25) {
    return this.db.all(
      'SELECT id, type, actor, payload, at FROM platform.events WHERE id > $1 ORDER BY id ASC LIMIT $2',
      [Number(afterId) || 0, Math.max(1, Math.min(200, Number(limit) || 25))],
    );
  }
}

module.exports = EventRepository;
