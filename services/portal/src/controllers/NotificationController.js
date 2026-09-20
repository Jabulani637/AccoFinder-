'use strict';

const { Controller } = require('./Controller');
const { Http } = require('../core/Http');

/**
 * NotificationController — the portal's navbar bell.
 *
 * CONTRACTS §9 gives the notification engine the inbox and the read state, so this
 * controller owns no data: it forwards the signed-in landlord to NotifyClient's
 * `/internal/inbox` and `/internal/read` and re-names three fields for the bell.
 * `link` is absolutised because a notification aimed at the portal stores a portal
 * path, and one aimed at another surface is left pointing where it already points.
 */
class NotificationController extends Controller {
  /** @param {{notify, config}} deps */
  constructor(deps) {
    super(deps);
    this.notify = deps.notify;
  }

  static limit(raw) {
    const n = Number(raw);
    return Number.isFinite(n) ? Math.max(1, Math.min(25, Math.trunc(n))) : 12;
  }

  /** Where a bell row takes the landlord when clicked. */
  hrefFor(item) {
    const raw = String(item.link || '');
    if (!raw) return `${this.config.urls.notifyWeb}/`;
    if (raw.startsWith('/')) return `${this.config.urls.self}${raw}`;
    return raw;
  }

  shape(items) {
    return items.map((item) => ({
      id: item.id,
      type: item.kind,
      icon: item.icon,
      title: item.title,
      body: item.body,
      ago: item.ago_text,
      unread: item.unread === true,
      href: this.hrefFor(item),
    }));
  }

  /** GET /api/notifications → {items, unread} — empty, never an error, when notify is down. */
  bell = async (req, res) => {
    const reply = await this.notify.inbox(this.user(req).id, { limit: NotificationController.limit(req.query && req.query.limit) });
    return Http.ok(res, { items: reply.ok ? this.shape(reply.items || []) : [], unread: reply.ok ? Number(reply.unread || 0) : 0 });
  };

  /** POST /api/notifications/read {ids:[…]} → {ok, updated, unread} */
  read = async (req, res) => {
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids : [];
    const reply = await this.notify.markRead(this.user(req).id, ids);
    return Http.ok(res, reply.ok
      ? { ok: true, updated: reply.updated, unread: Number(reply.unread || 0) }
      : { ok: false, updated: 0, unread: 0, problem: reply.problem });
  };
}

module.exports = { NotificationController };
