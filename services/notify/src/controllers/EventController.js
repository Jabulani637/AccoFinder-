'use strict';

/**
 * EventController — `GET /api/events?after_id=&type=&limit=`, the pull half of the
 * outbox pattern (docs/CONTRACTS.md §3.4: "a consumer keeps its own cursor and pulls
 * GET /api/events?after_id="). Internal-token guarded like every other machine route,
 * and stateless on our side: we hand out rows, we do not remember who has seen them.
 */
class EventController {
  constructor({ events }) {
    this.events = events;
    this.list = this.list.bind(this);
  }

  async list(req, res, next) {
    try {
      res.json(await this.events.after(req.query));
    } catch (err) {
      next(err);
    }
  }
}

module.exports = { EventController };
