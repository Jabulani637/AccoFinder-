'use strict';
const { HttpError } = require('../core/HttpError');
const { Validators } = require('../core/Validators');

/**
 * InboxController — the recipient's browser surface (docs/CONTRACTS.md §4
 * `GET /api/mine/inbox`, `POST /api/mine/read`) plus the Facebook-style inbox page at
 * `/` and the recipient's own channel consent (`GET/PUT /api/mine/preferences`).
 * Cookie-authenticated, so unlike /api/notify every write here also needs the
 * `X-Requested-With: fetch` header (CONVENTIONS "Security").
 *
 * The page and the JSON feed answer through the same InboxService, so the bell on the
 * main site and this page can never disagree about what is unread — and the
 * preferences written here are the exact rows NotifyService consults before it spends
 * money on an email, so a user can mute a channel and see it honoured on the next
 * trigger.
 */
class InboxController {
  constructor({ inbox, config, auth = null, entitlementService = null, billing = null, logger = null }) {
    this.inbox = inbox;
    this.config = config;
    this.auth = auth;
    this.entitlements = entitlementService;
    this.billing = billing;
    this.logger = logger;
    this.page = this.page.bind(this);
    this.api = this.api.bind(this);
    this.read = this.read.bind(this);
    this.readOne = this.readOne.bind(this);
    this.readAll = this.readAll.bind(this);
    this.internalInbox = this.internalInbox.bind(this);
    this.internalRead = this.internalRead.bind(this);
    this.detail = this.detail.bind(this);
    this.preferences = this.preferences.bind(this);
    this.savePreferences = this.savePreferences.bind(this);
  }

  static query(raw = {}) {
    return { after_id: raw.after_id, limit: raw.limit, unread: raw.unread };
  }

  /**
   * The premium card beside the bell. Only an account with the owner grant has an entitlement to show —
   * `manager`/`agency` rows the desk admits (brief §3) included, since `grant()` deliberately leaves their
   * mirrored role alone — and a billing lookup that fails must never take the inbox down with it: the list is
   * the important half (ARCHITECTURE §9.1).
   */
  async #sidebar(user) {
    if (!this.entitlements || !user) return null;
    const holds = this.auth
      ? this.auth.holdsRole(user, this.config.ownerRoles)
      : this.config.ownerRoles.includes(user.role);
    if (!holds) return null;
    try {
      const [entitlement, usage] = await Promise.all([
        this.entitlements.show(user),
        this.billing ? this.billing.summaryFor(user) : Promise.resolve(null),
      ]);
      return { entitlement, usage };
    } catch (err) {
      if (this.logger) this.logger.warn(`premium card degraded for user=${user.id}: ${err.message}`);
      return null;
    }
  }

  /** GET / — the notification centre: bell panel list + mark-as-read controls. */
  async page(req, res, next) {
    try {
      const [feed, premium] = await Promise.all([
        this.inbox.inbox(req.user, InboxController.query(req.query)),
        this.#sidebar(req.user),
      ]);
      res.render('inbox', {
        title: 'Notifications',
        items: feed.items,
        unread: feed.unread,
        total: feed.total,
        latestId: feed.latest_id,
        entitlement: premium ? premium.entitlement : null,
        usage: premium ? premium.usage : null,
        isOwner: !!(premium && premium.entitlement),
      });
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/mine/inbox (alias GET /api/notifications) — the JSON the bell consumes. */
  async api(req, res, next) {
    try {
      res.json(await this.inbox.inbox(req.user, InboxController.query(req.query)));
    } catch (err) {
      next(err);
    }
  }

  /** GET /api/notifications/:id — one of my notifications, delivery receipts included. */
  async detail(req, res, next) {
    try {
      const item = await this.inbox.one(req.user, req.params.id);
      res.json({ notification: item });
    } catch (err) {
      next(err);
    }
  }

  /** POST /api/mine/read {ids:[…]} (alias POST /api/notifications/:id/read). */
  async read(req, res, next) {
    try {
      res.json(await this.inbox.markRead(req.user, req.body || {}));
    } catch (err) {
      next(err);
    }
  }

  async readOne(req, res, next) {
    try {
      const id = Validators.positiveId(req.params.id);
      if (!id) throw HttpError.notFound('No such notification');
      res.json(await this.inbox.markRead(req.user, { ids: [id] }));
    } catch (err) {
      next(err);
    }
  }

  /** POST /api/mine/read-all — the "Mark all read" button. */
  async readAll(req, res, next) {
    try {
      res.json(await this.inbox.markAllRead(req.user));
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /internal/inbox?user_id=&limit= — the same feed for another surface's bell
   * (§9). A peer proves itself with X-Internal-Token and names one member; there is
   * no bulk or "everyone" mode here, so a broken proxy cannot exfiltrate inboxes.
   */
  async internalInbox(req, res, next) {
    try {
      const userId = Validators.positiveId(req.query && req.query.user_id);
      if (!userId) throw HttpError.validation('user_id must be a positive integer', { user_id: 'missing or not an id' });
      res.json(await this.inbox.inbox({ id: userId }, InboxController.query(req.query)));
    } catch (err) {
      next(err);
    }
  }

  /** POST /internal/read {user_id, ids:[…]} — mark-read for that same one member. */
  async internalRead(req, res, next) {
    try {
      const body = req.body || {};
      const userId = Validators.positiveId(body.user_id);
      if (!userId) throw HttpError.validation('user_id must be a positive integer', { user_id: 'missing or not an id' });
      res.json(await this.inbox.markRead({ id: userId }, body));
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /api/mine/preferences — this user's email/SMS consent as the engine reads it.
   * Never a recipient parameter: whoever is signed in only ever sees their own row.
   */
  async preferences(req, res, next) {
    try {
      res.json({ preferences: await this.inbox.showPreferences(req.user) });
    } catch (err) {
      next(err);
    }
  }

  /** PUT /api/mine/preferences {email_enabled?, sms_enabled?, muted_kinds?[]} */
  async savePreferences(req, res, next) {
    try {
      res.json({ ok: true, preferences: await this.inbox.savePreferences(req.user, req.body || {}) });
    } catch (err) {
      next(err);
    }
  }
}

module.exports = { InboxController };
