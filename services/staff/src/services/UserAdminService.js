'use strict';
const { HttpError } = require('../core/HttpError');
const { IdentityClient } = require('../core/IdentityClient');

/**
 * UserAdminService — staff's user management (docs/CONTRACTS.md §4 "User management").
 *
 * Reads come from UserDirectory (account HTTP first, transitional read-through when
 * the identity service has no directory endpoint). Writes are HTTP-only and go to the
 * ONE endpoint that may change an identity:
 *
 *   POST <CF_ACCOUNT>/api/internal/admin/:user_id {action, admin_id, reason}   §4
 *
 * `acco_service` has no UPDATE grant on account.users — the database refuses it
 * (42501) — so this class cannot bypass the identity service even by accident.
 *
 * Every attempt, successful or not, is recorded in staff.user_admin_log with the
 * outcome (`ok`) and the peer's own words, so the audit page shows what staff tried
 * and what account answered. Suspension also revokes the target's sessions inside
 * the identity service (AuthService::adminSetSuspended → deleteAllForUser), which is
 * proven end-to-end in README §Verification matrix.
 */
class UserAdminService {
  constructor({ directory, identity, adminLog, config, logger }) {
    this.directory = directory;
    this.identity = identity;
    this.adminLog = adminLog;
    this.config = config;
    this.logger = logger;
  }

  static PER_PAGE = 25;
  static ROLES = ['landlord', 'seeker', 'provider', 'staff', 'admin'];

  static flagText(value) {
    if (value === true || value === 'true' || value === 1 || value === '1') return 'true';
    if (value === false || value === 'false' || value === 0 || value === '0') return 'false';
    return '';
  }

  normaliseParams({ q, role, verified, suspended, page } = {}) {
    const cleanRole = String(role || '').trim().toLowerCase();
    const current = Math.max(1, parseInt(page, 10) || 1);
    return {
      q: String(q || '').trim().slice(0, 120),
      role: UserAdminService.ROLES.includes(cleanRole) ? cleanRole : '',
      verified: UserAdminService.flagText(verified),
      suspended: UserAdminService.flagText(suspended),
      page: current,
      perPage: UserAdminService.PER_PAGE,
    };
  }

  /** GET /users — search + filter, with the source of the rows made visible. */
  async search(params = {}) {
    const opts = this.normaliseParams(params);
    const out = await this.directory.search(opts);
    const total = Number(out.total || out.users.length) || out.users.length;
    const rows = out.users.map((row) => this.decorate(row));
    return {
      ...opts,
      rows,
      total,
      pages: Math.max(1, Math.ceil(total / opts.perPage)),
      source: out.source === 'api' ? 'account-api' : (out.source || 'transitional-db'),
    };
  }

  /** One account page: card + the staff-side history for that user. */
  async profile(id) {
    const user = await this.directory.find(id);
    if (!user) throw HttpError.notFound('user');
    const history = await this.adminLog.forTarget(user.id, 15).catch(() => []);
    const cards = await this.identity.users(history.map((row) => row.admin_id));
    return {
      user: this.decorate(user),
      history: history.map((row) => ({
        ...row,
        admin_name: IdentityLabel.of(cards, row.admin_id),
      })),
    };
  }

  /** Adds the display flags the views read; never hides an unknown state. */
  decorate(row) {
    const verified = row.is_verified === null || row.is_verified === undefined ? null : !!row.is_verified;
    const suspended = row.is_suspended === null || row.is_suspended === undefined ? null : !!row.is_suspended;
    return {
      ...row,
      is_verified: verified,
      is_suspended: suspended,
      state_label: suspended ? 'suspended' : (verified === false ? 'unverified' : 'active'),
      email: row.email || '',
      full_name: row.full_name || (row.id ? `User #${row.id}` : '—'),
    };
  }

  /**
   * suspend | unsuspend | set_role | verify | unverify.
   * Each is a single call to the identity service, then one audit row.
   */
  async act({ admin, action, targetId, role = null, reason = '' }) {
    const target = String(targetId || '').trim();
    if (!/^\d+$/.test(target)) throw HttpError.badRequest('bad_user_id', 'User id must be numeric');
    const adminId = admin && admin.id ? Number(admin.id) : 0;

    let result;
    try {
      if (action === 'suspend' || action === 'unsuspend') {
        result = await this.identity.admin(target, {
          action, admin_id: adminId, reason: reason || (action === 'suspend' ? 'suspended by staff' : 'reinstated by staff'),
        });
      } else if (action === 'set_role') {
        if (!UserAdminService.ROLES.includes(String(role))) {
          throw HttpError.badRequest('bad_role', `role must be one of ${UserAdminService.ROLES.join(', ')}`);
        }
        result = await this.identity.admin(target, { action: 'set_role', role, admin_id: adminId, reason });
      } else if (action === 'verify' || action === 'unverify') {
        const wanted = action === 'verify';
        const card = await this.directory.find(target);
        if (!card) throw HttpError.notFound('user');
        result = await this.identity.setVerified({
          userId: target, email: card.email, verified: wanted, adminId,
        });
      } else {
        throw HttpError.badRequest('bad_action', `unknown staff action "${action}"`);
      }
    } catch (err) {
      await this.log({ adminId, target, action, ok: false, detail: `${err.code || err.status || 'error'}: ${err.message}` });
      throw err;
    }

    await this.log({
      adminId,
      target,
      action,
      ok: true,
      detail: [reason && `reason=${reason}`, result.path && `path=${result.path}`, result.user && result.user.role && `role=${result.user.role}`]
        .filter(Boolean).join(' '),
    });

    this.logger.info(`user_admin ${action} target=${target} by=${adminId} path=${result.path || 'admin'}`);
    const fresh = await this.directory.find(target);
    return {
      action,
      target_id: target,
      ok: true,
      path: result.path || `admin:${action}`,
      user: fresh ? this.decorate(fresh) : (result.user ? this.decorate(result.user) : null),
      message: this.messageFor(action, fresh),
    };
  }

  messageFor(action, user) {
    const label = user ? user.full_name : 'Account';
    switch (action) {
      case 'suspend': return `${label} suspended — the identity service revoked their sessions`;
      case 'unsuspend': return `${label} reinstated`;
      case 'set_role': return `${label} role changed to ${user.role}`;
      case 'verify': return `${label} marked verified`;
      case 'unverify': return `${label} verification revoked`;
      default: return `${label}: ${action} applied`;
    }
  }

  async log({ adminId, target, action, ok, detail }) {
    try {
      await this.adminLog.record({ adminId, targetId: target, action, detail, ok });
    } catch (err) {
      // The identity change already happened (or was refused); losing the local audit
      // row must not mask that, so it is logged loudly rather than thrown.
      this.logger.error(`user_admin_log write failed action=${action} target=${target}: ${err.message}`);
    }
  }

  /** Audit feed for GET /audit (decision log + user-admin log side by side). */
  async adminFeed({ limit = 50, page = 1 } = {}) {
    const perPage = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
    const current = Math.max(parseInt(page, 10) || 1, 1);
    const offset = (current - 1) * perPage;
    const [rows, total] = await Promise.all([
      this.adminLog.feed({ limit: perPage, offset }),
      this.adminLog.feedCount({}),
    ]);
    const cards = await this.identity.users(rows.map((row) => row.admin_id).concat(rows.map((row) => row.target_id)));
    return {
      rows: rows.map((row) => ({
        ...row,
        admin_name: IdentityLabel.of(cards, row.admin_id),
        target_name: IdentityLabel.of(cards, row.target_id),
      })),
      total,
      page: current,
      pages: Math.max(1, Math.ceil(total / perPage)),
    };
  }
}

/** Name helper shared by the services in this file. */
class IdentityLabel {
  static of(cards, id) {
    if (!id) return '—';
    const card = cards && cards.get ? cards.get(String(id)) : null;
    return IdentityClient.displayName(card, id);
  }
}

module.exports = { UserAdminService };
