'use strict';

const Controller = require('./Controller');

/**
 * NotificationController — feeds the navbar bell.
 *
 * Same-origin JSON for the browser, and nothing computed here: the notification
 * engine owns the rows and the read state (CONTRACTS §9), so both routes are a call
 * through NotificationService to `/internal/inbox` and `/internal/read`. An
 * unreachable engine answers an empty list rather than a 500, because a missing badge
 * is not worth losing the page it hangs off.
 */
class NotificationController extends Controller {
  /** @param {{notificationService}} deps */
  constructor(deps) {
    super(deps);
    this.notifications = deps.notificationService;
  }

  /** GET /api/notifications → {items, unread} (empty when anonymous). */
  async bell(req, res) {
    const { items, unread } = await this.notifications.forUser(req.user, {
      limit: Controller.intParam(req.query.limit, { min: 1, max: 25 }) || 12,
    });
    return this.json(res, { items, unread });
  }

  /** POST /api/notifications/read {ids:[…]} → {ok, updated, unread} */
  async read(req, res) {
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids : [];
    const result = await this.notifications.markRead(req.user, ids);
    return this.json(res, result);
  }
}

module.exports = NotificationController;
