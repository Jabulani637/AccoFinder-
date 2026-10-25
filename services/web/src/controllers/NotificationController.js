'use strict';

const Controller = require('./Controller');
const RoleGate = require('../middleware/RoleGate');

/**
 * NotificationController — feeds the navbar bell and renders the notification page.
 *
 * Same-origin JSON for the browser, and nothing computed here: the notification
 * engine owns the rows and the read state (CONTRACTS §9), so every route is a call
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

  /** GET /notifications — screen 14: the whole feed, banded, with the chip filter. */
  async page(req, res) {
    const user = RoleGate.requireUser(req.user);
    const feed = await this.notifications.page(user, { group: String(req.query.group || '') });

    return this.render(req, res, 'notifications', {
      title: 'Notifications — AccoFinder',
      description: 'Everything the platform has sent you, newest first.',
      activeNav: 'notifications',
      feed,
    });
  }

  /**
   * POST /notifications/read — the `<form>` face of the same write the bell's button
   * makes, so the page marks rows read with JavaScript switched off. The ids are the ones
   * this page rendered: there is no read-all through the internal route, and inventing one
   * would let a click mark unread rows the recipient has not seen.
   */
  async readForm(req, res) {
    const user = RoleGate.requireUser(req.user);
    const ids = NotificationController.formIds(req.body && req.body.ids);
    const group = String((req.body && req.body.group) || '').trim();
    const back = group ? `/notifications?group=${encodeURIComponent(group)}` : '/notifications';
    const result = await this.notifications.markRead(user, ids);
    if (!result.ok) req.flash('error', 'Your notifications are unavailable right now — try again in a moment.');
    else if (!result.updated) req.flash('info', 'Nothing new to mark.');
    else req.flash('success', result.updated === 1 ? '1 notification marked read.' : `${result.updated} notifications marked read.`);
    return res.redirect(302, back);
  }

  static formIds(raw) {
    const list = Array.isArray(raw) ? raw : (raw === undefined || raw === null || raw === '' ? [] : [raw]);
    return list.map((v) => Controller.idParam(v)).filter(Boolean);
  }
}

module.exports = NotificationController;
