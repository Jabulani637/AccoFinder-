'use strict';

/**
 * NotificationController — GET/POST /api/notifications: the navbar bell's own half.
 *
 * CONTRACTS §9 gives the notification engine the inbox and the read state, so nothing
 * is computed here: the signed-in provider's feed is asked over HTTP through
 * NotifyClient and re-named for the bell. A relative `link` was written by this
 * portal's own trigger, so it resolves against this portal; an absolute one already
 * points where the sender meant. A dead engine answers an empty bell rather than a
 * 500 — a missing badge is not worth taking the jobs board down with it (§9.3).
 */
class NotificationController {
  constructor({ notify, config }) {
    this.notify = notify;
    this.config = config;
    this.bell = this.bell.bind(this);
    this.read = this.read.bind(this);
  }

  static limit(raw) {
    const n = Number(raw);
    return Number.isFinite(n) ? Math.max(1, Math.min(25, Math.trunc(n))) : 12;
  }

  /**
   * A relative link was written by a provider trigger, so it names a page of THIS
   * portal; an absolute one already points where the sender meant (a landlord's
   * /maintenance page, for instance). With no link at all, the engine's own inbox is
   * the only honest destination.
   */
  static hrefFor(item, config) {
    const raw = String(item.link || '');
    if (!raw) return `${config.notifyWebUrl}/`;
    if (raw.startsWith('/')) return `${config.selfUrl}${raw}`;
    return raw;
  }

  static shape(items, config) {
    return items.map((item) => ({
      id: item.id,
      type: item.kind,
      icon: item.icon,
      title: item.title,
      body: item.body,
      ago: item.ago_text,
      unread: item.unread === true,
      href: NotificationController.hrefFor(item, config),
    }));
  }

  async bell(req, res, next) {
    try {
      const reply = await this.notify.inbox(req.user.id, { limit: NotificationController.limit(req.query && req.query.limit) });
      res.json({
        items: reply.ok ? NotificationController.shape(reply.items || [], this.config) : [],
        unread: reply.ok ? Number(reply.unread || 0) : 0,
      });
    } catch (err) {
      next(err);
    }
  }

  async read(req, res, next) {
    try {
      const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids : [];
      const reply = await this.notify.markRead(req.user.id, ids);
      res.json(reply.ok
        ? { ok: true, updated: reply.updated, unread: Number(reply.unread || 0) }
        : { ok: false, updated: 0, unread: 0, problem: reply.problem });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = { NotificationController };
