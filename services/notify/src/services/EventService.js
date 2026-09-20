'use strict';
const { Validators } = require('../core/Validators');

/**
 * EventService — the outbox read path (docs/CONTRACTS.md §3.4, §4
 * `GET /api/events?after_id=`). Consumers keep their own cursor and PULL at their
 * own pace: nothing here pushes, retries or keeps per-consumer state, which is why a
 * dead consumer costs this service nothing (ARCHITECTURE §9.1.4).
 *
 * The feed is append-only from the engine's point of view; retention is a future
 * cron, not a route.
 */
class EventService {
  static TYPES = ['notification.raised', 'notification.delivered', 'notification.read', 'entitlement.updated', 'billing.marked_billed'];

  constructor({ events, config, logger }) {
    this.events = events;
    this.config = config;
    this.logger = logger;
  }

  static normaliseType(raw) {
    const type = String(raw || '').trim();
    if (!type) return null;
    if (!/^[a-z][a-z0-9_.-]{1,60}$/i.test(type)) return '__invalid__';
    return type;
  }

  /** @returns {Promise<{events:Array,latest_id:string,count:number}>} */
  async after(query = {}) {
    const afterId = Validators.int(query.after_id ?? query.since, { min: 0, max: Number.MAX_SAFE_INTEGER, fallback: 0, name: 'after_id' });
    const limit = Validators.int(query.limit, { min: 1, max: 200, fallback: 50, name: 'limit' });
    let type = EventService.normaliseType(query.type);
    if (type === '__invalid__') type = null;
    if (type && !EventService.TYPES.includes(type)) type = null;

    const rows = await this.events.after({ afterId: afterId.value, type, limit: limit.value });
    const head = await this.events.head();
    return {
      events: rows.map((r) => ({
        id: String(r.id),
        type: r.type,
        actor: r.actor,
        payload: r.payload,
        at: r.at,
      })),
      count: rows.length,
      latest_id: String((head && head.latest) || 0),
      total: Number((head && head.total) || 0),
      types: EventService.TYPES,
      next_after_id: rows.length ? String(rows[rows.length - 1].id) : String(afterId.value),
    };
  }
}

module.exports = { EventService };
