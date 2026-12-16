'use strict';

/**
 * NotificationService — the web bell (CONTRACTS §9).
 *
 * It used to tail `platform.events` and keep its own half-remembered read set, which
 * meant the same event could be unread here and read on notify.accofinder.test.
 * The engine owns both the rows and the read state now, so this class only asks it for
 * one member's feed and re-shapes the answer into what /static/navbar.js renders. It
 * holds no SQL: a dead engine empties the bell, it never errors a page.
 */
class NotificationService {
  static EMPTY = { items: [], unread: 0, problem: null };

  /**
   * The bands screen 14 groups a feed under, over the kinds the engine's catalogue can
   * actually produce (services/notify/src/models/Templates.js). Prefixes rather than an
   * enumerated list, because a catalogue kind added later lands in its family instead of
   * falling into the catch-all. `account` has no prefix of its own and takes everything
   * else, including a caller-defined kind — a row we cannot name is still a row the
   * recipient has to be able to find.
   */
  static GROUPS = [
    { slug: 'applications', label: 'Application updates', prefixes: ['application.'] },
    { slug: 'offers', label: 'Offers', prefixes: ['offer.'] },
    { slug: 'listings', label: 'Listing updates', prefixes: ['listing.'] },
    { slug: 'questions', label: 'Questions', prefixes: ['question.'] },
    { slug: 'maintenance', label: 'Maintenance', prefixes: ['job.', 'request.'] },
    { slug: 'messages', label: 'Messages', prefixes: ['message.'] },
    { slug: 'money', label: 'Payments', prefixes: ['payment.', 'payout.', 'bill.', 'mandate.', 'collection.', 'subscription.'] },
    { slug: 'account', label: 'Account', prefixes: ['provider.'] },
  ];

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

  /** Which band a kind belongs to — the last group is the catch-all. */
  static groupOf(kind) {
    const slug = String(kind || '');
    const found = NotificationService.GROUPS.find((group) => group.prefixes.some((p) => slug.startsWith(p)));
    return found ? found.slug : NotificationService.GROUPS[NotificationService.GROUPS.length - 1].slug;
  }

  /**
   * `GET /notifications` — the whole feed the bell only shows twelve of, split into bands.
   *
   * One engine call, then the grouping happens here: the filter chips are a way of reading
   * the same rows, not a second query, so the unread badge on the bell and the count on this
   * page cannot drift apart. The chip row only offers a band that has a row in it — a
   * seeker who has never negotiated should not be offered an empty "Offers" band.
   *
   * `truncated` is honest about the 50-row window the engine's internal route caps at: the
   * page says so rather than letting an old notice look like it was never sent.
   */
  async page(user, { group = '' } = {}) {
    if (!user || !user.id) return { ...NotificationService.EMPTY, groups: [], total: 0, unreadOnPage: 0, truncated: false };
    const PAGE_ROWS = 50;
    const reply = await this.notify.inbox(user.id, { limit: PAGE_ROWS });
    if (!reply.ok) {
      return { ...NotificationService.EMPTY, groups: [], total: 0, unreadOnPage: 0, truncated: false, problem: reply.problem || 'engine unavailable' };
    }
    const all = (reply.items || []).map((item) => this.render(item));
    const counts = {};
    for (const item of all) {
      const slug = NotificationService.groupOf(item.type);
      counts[slug] = (counts[slug] || 0) + 1;
    }
    const groups = NotificationService.GROUPS
      .filter((g) => counts[g.slug])
      .map((g) => ({ slug: g.slug, label: g.label, count: counts[g.slug] }));
    const asked = String(group || '');
    const active = groups.some((g) => g.slug === asked) ? asked : '';
    const items = active ? all.filter((i) => NotificationService.groupOf(i.type) === active) : all;
    return {
      items,
      groups,
      active,
      total: all.length,
      unread: Number(reply.unread || 0),
      unreadOnPage: items.filter((i) => i.unread).length,
      truncated: all.length >= PAGE_ROWS,
      problem: null,
    };
  }

  /** The engine's field names are its own; the bell's markup is ours, so the map lives here. */
  render(item) {
    return {
      id: Number(item.id),
      type: item.kind,
      group: NotificationService.groupOf(item.kind),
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
