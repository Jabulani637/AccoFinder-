'use strict';
const { HttpError } = require('../core/HttpError');
const { Validators } = require('../core/Validators');
const { Templates } = require('../models/Templates');
const { Preferences } = require('../models/Preferences');
const { ViewHelpers } = require('../core/ViewHelpers');

/**
 * InboxService — the recipient's half of the engine: the bell feed, the unread count
 * and the only read-state write in the whole system (docs/CONTRACTS.md §4
 * `GET /api/mine/inbox`, `POST /api/mine/read`; Phase 5 brief §5: "read state exists
 * for in-app only").
 *
 * It also owns the recipient's channel consent (`GET/PUT /api/mine/preferences`,
 * models/Preferences.js): the same row NotifyService reads on every trigger, so what
 * a user switches off here is what the engine stops sending — nobody else can mute
 * notifications on their behalf.
 *
 * Every method is scoped by the signed-in user's id, so user A can list, open,
 * mark-read or re-point nothing of user B's — the recipient predicate lives in the
 * SQL, not in the controller.
 */
class InboxService {
  static PAGE_DEFAULT = 25;

  constructor({ db, config, logger, notifications, events, identity, preferences = null }) {
    this.db = db;
    this.config = config;
    this.logger = logger;
    this.notifications = notifications;
    this.events = events;
    this.identity = identity;
    this.preferences = preferences;
  }

  static toId(user) {
    const id = Validators.positiveId(user && user.id);
    if (!id) throw HttpError.unauthenticated('Sign in to read your notifications');
    return id;
  }

  /** "just now" / "5 min ago", or the plain date once a row is older than a month. */
  static agoText(value) {
    const relative = ViewHelpers.agoText(value);
    if (relative) return relative;
    const d = ViewHelpers.dateObj(value);
    return d ? d.toISOString().slice(0, 10) : '';
  }

  /** Rows carry no per-item owner name, so one lookup per page is enough. */
  static shape(row) {
    const href = row.link ? row.link : `/#n${row.id}`;
    return {
      id: String(row.id),
      kind: row.kind,
      icon: Templates.icon(row.kind),
      title: row.title,
      body: row.body,
      href,
      link: row.link || '',
      ago: row.created_at,
      ago_text: InboxService.agoText(row.created_at),
      unread: row.unread === true,
      read: row.unread !== true,
      status: row.inapp_status,
      owner_user_id: row.owner_id ? String(row.owner_id) : null,
      deliveries: Array.isArray(row.deliveries) ? row.deliveries : [],
      created_at: row.created_at,
    };
  }

  /**
   * `GET /api/mine/inbox?after_id=&limit=&unread=` — the JSON the bell consumes:
   * `{items:[{id,icon,title,body,href,ago}], unread}` (same shape the main site's
   * /static/navbar.js already renders), plus the cursor fields a pulling client needs.
   */
  async inbox(user, query = {}) {
    const recipientUserId = InboxService.toId(user);
    const afterId = Validators.positiveId(query.after_id) || 0;
    const size = Math.min(Math.max(Validators.int(query.limit, { min: 1, max: 100, fallback: InboxService.PAGE_DEFAULT }).value, 1), 100);
    const unreadOnly = Validators.bool(query.unread ?? query.unread_only, false);

    const [rows, unread, totals, latest] = await Promise.all([
      this.notifications.inbox({ recipientUserId, afterId, limit: size, unreadOnly }),
      this.notifications.unreadCount(recipientUserId),
      this.notifications.totals(recipientUserId),
      this.notifications.latestId(recipientUserId),
    ]);

    const items = rows.map((r) => InboxService.shape(r));
    return {
      items,
      unread: Number(unread || 0),
      total: Number((totals && totals.total) || 0),
      latest_id: String(latest || 0),
      count: items.length,
    };
  }

  /** One row for the detail-ish `GET /api/notifications/:id` alias. */
  async one(user, rawId) {
    const recipientUserId = InboxService.toId(user);
    const id = Validators.positiveId(rawId);
    if (!id) throw HttpError.notFound('No such notification');
    const row = await this.notifications.findOwned({ recipientUserId, notificationId: id });
    if (!row) throw HttpError.notFound('That notification is not on your account');
    return InboxService.shape(row);
  }

  /**
   * `POST /api/mine/read {ids:[…]}` — flips in-app deliveries to 'read' and writes
   * `notification.read` to the outbox in the same transaction, so a consumer that
   * rebuilds unread badges from events can never see fewer reads than we have.
   */
  async markRead(user, input = {}) {
    const recipientUserId = InboxService.toId(user);
    let ids = input.ids;
    if (typeof ids === 'string') {
      try { ids = JSON.parse(ids); } catch (err) { ids = ids.split(/[\s,]+/); }
    }
    if (!Array.isArray(ids)) ids = ids === undefined || ids === null ? [] : [ids];
    if (input.id) ids = [...ids, input.id];
    const clean = ids.map((v) => Validators.positiveId(v)).filter(Boolean);
    if (!clean.length) throw HttpError.validation('Pass {"ids":[1,2]} — at least one notification id', { ids: 'no valid ids supplied' });

    const result = await this.db.withTransaction(async (tx) => {
      const marked = await this.notifications.markRead({ recipientUserId, ids: clean, target: tx });
      if (marked.updated > 0) {
        await this.events.insert('notification.read', {
          actor: `user:${recipientUserId}`,
          payload: { recipient_user_id: recipientUserId, ids: clean.map(String), updated: marked.updated },
        }, { target: tx });
      }
      return marked;
    });

    const unread = await this.notifications.unreadCount(recipientUserId);
    if (this.logger) this.logger.info(`read user=${recipientUserId} asked=${clean.length} updated=${result.updated}`);
    return { updated: result.updated, ids: result.ids.map(String), unread: Number(unread || 0) };
  }

  /** Convenience for the page's "Mark all read" button. */
  async markAllRead(user) {
    const recipientUserId = InboxService.toId(user);
    const rows = await this.notifications.inbox({ recipientUserId, limit: 100, unreadOnly: true });
    if (!rows.length) return { updated: 0, ids: [], unread: 0 };
    return this.markRead({ id: recipientUserId }, { ids: rows.map((r) => r.id) });
  }

  // ------------------------------------------------- the recipient's own consent

  /**
   * `GET /api/mine/preferences` — what THIS user has chosen about email/SMS.
   * No row yet is not an error: it is the documented default (consented, nothing
   * muted), reported with `explicit: false` so the UI can say "you have not chosen yet".
   */
  async showPreferences(user) {
    const recipientUserId = InboxService.toId(user);
    if (!this.preferences) return Preferences.defaults(recipientUserId).toJSON();
    const row = await this.preferences.find(recipientUserId);
    return (row ? Preferences.fromRow(row) : Preferences.defaults(recipientUserId)).toJSON();
  }

  /** muted_kinds accepts an array or a comma string; '*' is the "everything" wildcard. */
  static mutedKinds(value) {
    if (value === undefined || value === null || value === '') return { value: null, error: null };
    let raw = value;
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch (err) { raw = raw.split(/[\s,]+/); }
    }
    if (!Array.isArray(raw)) return { value: null, error: 'muted_kinds must be an array of kind slugs.' };
    const out = [];
    for (const item of raw) {
      const kind = String(item === undefined || item === null ? '' : item).trim().toLowerCase();
      if (!kind) continue;
      if (kind !== '*' && !/^[a-z0-9][a-z0-9_.-]{0,39}$/.test(kind)) {
        return { value: null, error: `muted_kinds contains an invalid slug: "${String(item).slice(0, 40)}"` };
      }
      if (!out.includes(kind)) out.push(kind);
    }
    return { value: out.slice(0, 40), error: null };
  }

  /**
   * `PUT /api/mine/preferences {email_enabled?, sms_enabled?, muted_kinds?}`
   * An omitted field keeps its current value — a client muting one thing must not
   * switch another off by accident (same rule as PUT /api/mine/entitlements).
   * Only ever the signed-in user's own row: there is no recipient parameter here.
   */
  async savePreferences(user, input = {}) {
    const recipientUserId = InboxService.toId(user);
    if (!this.preferences) throw HttpError.dependencyUnavailable('Preference storage is not configured on this instance');

    const current = Preferences.fromRow(await this.preferences.find(recipientUserId));
    const muted = InboxService.mutedKinds(input.muted_kinds ?? input.mute_kinds);
    if (muted.error) throw HttpError.validation('Check the kinds you want muted', { muted_kinds: muted.error });

    const next = await this.preferences.set({
      recipientUserId,
      emailEnabled: Validators.bool(input.email_enabled ?? input.email, current.emailEnabled),
      smsEnabled: Validators.bool(input.sms_enabled ?? input.sms, current.smsEnabled),
      mutedKinds: muted.value === null ? current.mutedKinds : muted.value,
    });
    const saved = Preferences.fromRow(next);
    if (this.logger) {
      this.logger.info(`preferences user=${recipientUserId} email=${saved.emailEnabled} sms=${saved.smsEnabled} `
        + `muted=${saved.mutedKinds.length ? saved.mutedKinds.join(',') : '-'}`);
    }
    return saved.toJSON();
  }
}

module.exports = { InboxService };
