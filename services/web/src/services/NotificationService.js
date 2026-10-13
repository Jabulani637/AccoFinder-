'use strict';

/**
 * NotificationService — the web bell (CONTRACTS §9).
 *
 * It used to tail `platform.events` and keep its own half-remembered read set, which
 * meant the same event could be unread here and read on notify.accofinder.localhost.
 * The engine owns both the rows and the read state now, so this class only asks it for
 * one member's feed and re-shapes the answer into what /static/navbar.js renders. It
 * holds no SQL: a dead engine empties the bell, it never errors a page.
 */
class NotificationService {
  static EMPTY = { items: [], unread: 0, problem: null };

  /** @param {{notify, config, logger?}} deps */
  constructor({ notify, config, logger }) {
    this.notify = notify;
    this.config = config;
    this.logger = logger ? logger.child('bell') : null;
  }

  /** @returns {Promise<{items:Array, unread:number, problem:?string}>} newest first */
  async forUser(user, { limit = 12 } = {}) {
    if (!user || !user.id) return { ...NotificationService.EMPTY };
    const reply = await this.notify.inbox(user.id, { limit: Math.max(1, Math.min(50, Number(limit) || 12)) });
    if (!reply.ok) return { ...NotificationService.EMPTY, problem: reply.problem || 'engine unavailable' };
    return {
      items: (reply.items || []).map((item) => this.render(item)),
      unread: Number(reply.unread || 0),
      problem: null,
    };
  }

  /** The engine's field names are its own; the bell's markup is ours, so the map lives here. */
  render(item) {
    return {
      id: Number(item.id),
      type: item.kind,
      at: item.created_at,
      ago: item.ago_text,
      icon: item.icon,
      title: item.title,
      body: item.body,
      href: item.link ? NotificationService.safeLink(item.link, this.config) : `${this.config.notifyPublicUrl}/`,
      unread: item.unread === true,
    };
  }

  /** @returns {Promise<{ok:boolean, updated:number, unread:number, problem?:string}>} */
  async markRead(user, ids = []) {
    if (!user || !user.id) return { ok: false, updated: 0, unread: 0, problem: 'anonymous' };
    const reply = await this.notify.markRead(user.id, ids);
    if (!reply.ok) return { ok: false, updated: 0, unread: 0, problem: reply.problem || 'engine unavailable' };
    return { ok: true, updated: Number(reply.updated || 0), unread: Number(reply.unread || 0) };
  }

  /** Only same-site or configured-service links are followed by the bell. */
  static safeLink(link, config) {
    const raw = String(link || '');
    if (!raw || raw === `/#n`) return `${config.publicUrl}/`;
    if (raw.startsWith('/')) return `${config.publicUrl}${raw}`;
    const allowed = [
      config.publicUrl, config.portalUrl, config.chatPublicUrl,
      config.staffUrl, config.accountUrl, config.providerUrl, config.paymentsUrl,
    ];
    try {
      const u = new URL(raw);
      if (allowed.some((a) => a && new URL(a).origin === u.origin)) return raw;
    } catch { /* not a URL: an off-site link, which the bell does not follow */ }
    // Better the engine's own inbox than a dead href: the row is real, we just will not
    // walk off to an origin this site has no relationship with.
    return `${config.notifyPublicUrl}/`;
  }
}

module.exports = NotificationService;
