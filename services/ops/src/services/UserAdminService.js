'use strict';
const { HttpError } = require('../core/HttpError');
const { IdentityClient } = require('../core/IdentityClient');

/**
 * UserAdminService — the member register, on the administration desk (brief §8).
 *
 * It is staff's `UserAdminService` moved, not rewritten: reads and writes both go over HTTP to the identity
 * service (CONTRACTS §4), and the only table written here is the audit row that says who did it and what account
 * answered. `core/IdentityClient.js` already carries the §4 surface — `search`, `user`, `users`, `admin`,
 * `setVerified` — so this service needed no new client, which is the main reason the move was cheap.
 *
 * Two things changed on the way across, both named in §8:
 *
 * 1. **The vocabulary is the whole one.** The old `ROLES` list was
 *    `['landlord','seeker','provider','staff','admin']`, which could not list or set `manager`, `housekeeper` or
 *    `agency` — the three words this very desk manufactures (`AgencyService.js`, `MembershipService.js`). An admin
 *    console that cannot name a role cannot administer the accounts holding it.
 * 2. **A row shows what an account may do, not what it is called.** `role` is one word and an account can hold
 *    two desks (§1), so a directory that rendered only the word hid the grants stacked under it — the exact
 *    confusion §3 forbids. `capabilities` is now decorated onto every row and rendered beside the word, and the
 *    filter can ask for a capability as well as a word.
 */
class UserAdminService {
  constructor({ identity, adminLog, config, logger }) {
    this.identity = identity;
    this.adminLog = adminLog;
    this.config = config;
    this.logger = logger;
  }

  static PER_PAGE = 25;

  /** Every value `account.users.role` can hold (`User::ROLES` on services/account), not the five that predate ops. */
  static ROLES = ['seeker', 'landlord', 'provider', 'staff', 'admin', 'manager', 'housekeeper', 'agency'];

  /** What a role word vouches for, so the register can say "this word implies a desk you did not approve". */
  static ROLE_CAPABILITY = {
    landlord: 'host',
    provider: 'provider',
    staff: 'staff',
    admin: 'staff',
    manager: 'ops',
    housekeeper: 'ops',
    agency: 'ops',
  };

  static CAPABILITIES = ['host', 'provider', 'staff', 'admin', 'ops'];

  static ACTIONS = ['suspend', 'unsuspend', 'set_role', 'verify', 'unverify'];

  static flagText(value) {
    if (value === true || value === 'true' || value === 1 || value === '1') return 'true';
    if (value === false || value === 'false' || value === 0 || value === '0') return 'false';
    return '';
  }

  normaliseParams({ q, role, capability, verified, suspended, page } = {}) {
    const cleanRole = String(role || '').trim().toLowerCase();
    const cleanCap = String(capability || '').trim().toLowerCase();
    return {
      q: String(q || '').trim().slice(0, 120),
      role: UserAdminService.ROLES.includes(cleanRole) ? cleanRole : '',
      // The capability filter is pushed into the §4 query (`capability=` on GET /api/internal/users), because
      // filtering the rows here could only ever mean "of the 25 accounts on this page". That is what this line
      // used to do, and it reported a `total` of its own — so a reviewer searching for hosts and getting three
      // rows had no way to tell three matches from "the third page has three of them" (#59, brief §3). The
      // register answers the desk question; this console only validates the token.
      capability: UserAdminService.CAPABILITIES.includes(cleanCap) ? cleanCap : '',
      verified: UserAdminService.flagText(verified),
      suspended: UserAdminService.flagText(suspended),
      page: Math.max(1, parseInt(page, 10) || 1),
      perPage: UserAdminService.PER_PAGE,
    };
  }

  /** GET /admin/users — search + filters, with the source of the rows made visible. */
  async search(params = {}) {
    const opts = this.normaliseParams(params);
    const out = await this.identity.search(opts);
    if (!out) {
      // The identity service has no §4 directory. Saying so is the whole point: an empty table would read as
      // "no member matches", and a reviewer would draw the opposite conclusion from the same screen.
      throw HttpError.badGateway(
        'The identity service is not answering GET /api/internal/users, so the register cannot list accounts',
        { endpoint: 'GET /api/internal/users' },
        'directory_unavailable',
      );
    }
    const rows = (out.users || []).map((row) => this.decorate(row));
    const total = Number(out.total || (out.users || []).length) || (out.users || []).length;
    return {
      ...opts,
      rows,
      // One answer, from one place: `total` is the register's count of the same WHERE clause the rows came from,
      // so the pager and the table cannot disagree about how many hosts there are.
      total,
      pages: Math.max(1, Math.ceil(total / opts.perPage)),
      source: out.source,
    };
  }

  /** One account page: the identity service's record + what this console has done to it. */
  async profile(id) {
    const user = await this.find(id);
    if (!user) throw HttpError.notFound('user');
    const decorated = this.decorate(user);
    const history = await this.adminLog.forTarget(decorated.id, 15).catch(() => []);
    const cards = await this.identity.users(history.map((row) => row.admin_id));
    return {
      user: decorated,
      applications: await this.applicationsFor(decorated.id),
      history: history.map((row) => ({ ...row, admin_name: this.nameOf(cards, row.admin_id) })),
      // Only the platform row costs this read, and it costs one: the register page of an ordinary member has no
      // business asking how much of somebody's recovery sheet is left.
      platform: decorated.is_platform ? await this.platformState() : null,
    };
  }

  /**
   * The platform account's state for the console's own card: does it exist, and how many printed codes are left.
   *
   * Read-only, one secret, and never on a list page — see `IdentityClient.systemAccount()`. A null here means the
   * identity service could not be asked, which the view renders as those words rather than as "no platform
   * account": the two look identical on screen and mean opposite things to an operator deciding whether to run a
   * bootstrap.
   */
  async platformState() {
    if (!this.identity.systemAccount) return null;
    try {
      return await this.identity.systemAccount();
    } catch (err) {
      this.logger.warn(`platform account state read failed: ${err.message}`);
      return null;
    }
  }

  /**
   * The desk applications behind the grants — so a word in `role` can be traced to a decision or to its absence.
   *
   * account answers `GET /api/internal/users/:id/applications` with `RoleApplicationService::mine()`, which is
   * keyed by kind (`{host: {kind, state, application}, provider: …}`) because the member-facing pages ask one kind
   * at a time. A register page wants the rows, so they are flattened here rather than making the identity service
   * serve two shapes for the same question.
   */
  async applicationsFor(userId) {
    if (!this.identity.userApplications) return [];
    try {
      const out = await this.identity.userApplications(userId);
      return UserAdminService.applicationRows(out);
    } catch (err) {
      // An account page must still open when the applications read fails; the grants themselves come from the
      // identity record, so this is context, not a dependency.
      this.logger.warn(`applications read failed for user=${userId}: ${err.message}`);
      return [];
    }
  }

  /** @param {object|Array|null} out @returns {Array<object>} one row per desk this account has asked for */
  static applicationRows(out) {
    if (!out) return [];
    const entries = Array.isArray(out) ? out : Object.values(out);
    const rows = [];
    for (const entry of entries) {
      if (!entry || typeof entry !== 'object') continue;
      const card = entry.application && typeof entry.application === 'object' ? entry.application : entry;
      const kind = String(card.kind || entry.kind || '').toLowerCase();
      if (!kind) continue;
      rows.push({
        kind,
        id: card.id || null,
        status: card.status || entry.state || 'unknown',
        submitted_at: card.submitted_at || null,
        decided_at: card.decided_at || null,
        reason: card.reason || '',
        requested_item: card.requested_item || '',
        has_document: Boolean(card.document),
      });
    }
    return rows;
  }

  async find(id) {
    if (!/^\d+$/.test(String(id || '').trim())) return null;
    return this.identity.user(String(id).trim());
  }

  /** Adds the display fields the views read; never hides an unknown state, never drops a grant. */
  decorate(row) {
    const verified = row.is_verified === null || row.is_verified === undefined ? null : !!row.is_verified;
    const suspended = row.is_suspended === null || row.is_suspended === undefined ? null : !!row.is_suspended;
    const capabilities = IdentityClient.capabilities(row);
    return {
      ...row,
      capabilities,
      holds_host: capabilities.includes('host'),
      holds_provider: capabilities.includes('provider'),
      is_back_office: capabilities.includes('staff') || capabilities.includes('admin'),
      // The one key that changes what this desk is allowed to offer. Not `role === 'admin'`, and not a mailbox
      // compared against a literal in a template: account publishes the fact that an account *is* the company, and
      // the console reads the fact rather than guessing at it from a word somebody can change.
      is_platform: !!row.is_system,
      is_verified: verified,
      is_suspended: suspended,
      state_label: suspended ? 'suspended' : (verified === false ? 'unverified' : 'active'),
      email: row.email || '',
      full_name: row.full_name || (row.id ? `User #${row.id}` : '—'),
    };
  }

  /**
   * suspend | unsuspend | set_role | verify | unverify — one call to the identity service, then one audit row.
   *
   * The audit row is written for the failure too. A reviewer's refused action is as much a fact about this
   * platform as an accepted one, and `ok = false` with the peer's own words is what makes "why did that account
   * not get suspended?" answerable a month later.
   *
   * **There is deliberately no local rule about the platform account here.** The view hides the buttons, because a
   * button that is certain to be refused is a bad button; the write path does not re-implement the refusal, because
   * the authority on whether an account may be suspended is `account.users` plus its trigger, and a second copy of
   * that rule in a JavaScript file is a rule that can drift away from the database and quietly become the only
   * thing standing between an operator and the platform's own account. What this layer guarantees instead is that
   * the refusal account *does* return reaches the screen and the log with its own code and sentence — see
   * `IdentityClient.admin()` and `isCredentialRejection()`.
   */
  async act({ admin, action, targetId, role = null, reason = '' }) {
    if (!UserAdminService.ACTIONS.includes(action)) {
      throw HttpError.badRequest('bad_action', `unknown register action "${action}"`);
    }
    const target = String(targetId || '').trim();
    if (!/^\d+$/.test(target)) throw HttpError.badRequest('bad_user_id', 'User id must be numeric');
    const adminId = admin && admin.id ? Number(admin.id) : 0;

    let result;
    try {
      if (action === 'suspend' || action === 'unsuspend') {
        result = await this.identity.admin(target, {
          action,
          admin_id: adminId,
          reason: reason || (action === 'suspend' ? 'suspended from the AccoFinder register' : 'reinstated from the AccoFinder register'),
        });
      } else if (action === 'set_role') {
        if (!UserAdminService.ROLES.includes(String(role))) {
          throw HttpError.badRequest('bad_role', `role must be one of ${UserAdminService.ROLES.join(', ')}`);
        }
        result = await this.identity.admin(target, { action: 'set_role', role, admin_id: adminId, reason });
      } else {
        const wanted = action === 'verify';
        const card = await this.find(target);
        if (!card) throw HttpError.notFound('user');
        result = await this.identity.setVerified({
          userId: target, email: card.email, verified: wanted, adminId,
        });
      }
    } catch (err) {
      await this.log({ adminId, target, action, ok: false, detail: `${err.code || err.status || 'error'}: ${err.message}` });
      throw err;
    }

    const fresh = await this.find(target);
    const decorated = fresh ? this.decorate(fresh) : (result.user ? this.decorate(result.user) : null);
    await this.log({
      adminId,
      target,
      action,
      ok: true,
      detail: [
        reason && `reason=${reason}`,
        result.path && `path=${result.path}`,
        decorated && decorated.role && `role=${decorated.role}`,
        decorated && `capabilities=${decorated.capabilities.join('+') || 'member'}`,
      ].filter(Boolean).join(' '),
    });
    this.logger.info(`user_admin ${action} target=${target} by=${adminId} path=${result.path || 'admin'}`);

    return {
      action,
      target_id: target,
      ok: true,
      path: result.path || `admin:${action}`,
      user: decorated,
      message: this.messageFor(action, decorated),
    };
  }

  messageFor(action, user) {
    const label = user ? user.full_name : 'Account';
    const desks = user && user.capabilities.length ? user.capabilities.join(', ') : 'none';
    switch (action) {
      case 'suspend': return `${label} suspended — the identity service revoked their sessions`;
      case 'unsuspend': return `${label} reinstated`;
      case 'set_role': return `${label}'s role is now ${user.role}; they hold ${desks}`;
      case 'verify': return `${label} marked verified`;
      case 'unverify': return `${label}'s verification revoked`;
      default: return `${label}: ${action} applied`;
    }
  }

  async log({ adminId, target, action, ok, detail }) {
    try {
      await this.adminLog.record({ adminId, targetId: target, action, detail, ok });
    } catch (err) {
      // The identity change has already happened (or been refused); losing the local row must not mask that, so
      // it is shouted about rather than thrown on top of a successful write.
      this.logger.error(`user_admin_log write failed action=${action} target=${target}: ${err.message}`);
    }
  }

  nameOf(cards, id) {
    if (!id) return '—';
    const card = cards && cards.get ? cards.get(String(id)) : null;
    return IdentityClient.displayName(card, id);
  }
}

module.exports = { UserAdminService };
