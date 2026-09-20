'use strict';
const { Validators } = require('../core/Validators');
const { EventRepo } = require('../repositories/EventRepo');

/**
 * EventController — CONTRACTS §3.4's outbox feed for this database:
 *
 *   GET /api/events?after_id=N&type=charge.paid&limit=50   (X-Internal-Token, §8)
 *
 * portal / provider / web / staff tail THIS to reflect payment state in their own UI and
 * never read `acco_payments` (ARCHITECTURE §3). Each consumer keeps its own `after_id`,
 * so a service that was down over a weekend catches up instead of missing a `charge.paid`
 * (§9.4: a producer must never block on a consumer).
 */
class EventController {
  constructor({ logger, events, config }) {
    this.logger = logger;
    this.events = events;
    this.config = config;
    this.tail = this.tail.bind(this);
    this.latest = this.latest.bind(this);
  }

  async tail(req, res, next) {
    try {
      const { values } = Validators.eventQuery(req.query || {}, EventRepo.TYPES);
      const rows = await this.events.tail(values);
      const checkpoint = rows.length ? String(rows[rows.length - 1].id) : String(values.afterId);
      res.json({
        events: rows.map((r) => ({
          id: Number(r.id),
          type: r.type,
          actor: r.actor,
          payload: r.payload,
          at: r.at,
        })),
        after_id: String(values.afterId),
        next_after_id: checkpoint,
        count: rows.length,
        latest_id: await this.events.latestId(),
        types: EventRepo.TYPES,
      });
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/events/latest — where a brand-new consumer should start. */
  async latest(req, res, next) {
    try {
      const id = await this.events.latestId();
      res.json({ latest_id: id, types: EventRepo.TYPES });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = { EventController };
