'use strict';
const { HttpError } = require('../core/HttpError');
const { UserAdminService } = require('../services/UserAdminService');

/**
 * UserAdminController — /admin/users on the ops desk: the member register (brief §8).
 *
 * This is staff's `UserController` moved to the desk that is allowed to hold it. Two things about the door changed
 * on the way, which is the reason the move was worth making: reads sit behind the back-office tier and writes
 * behind the administrator tier (`core/SessionAuth.js`), so an ordinary reviewer on the support queue cannot close
 * somebody's account by typing a URL, and an approved host cannot stand on this site at all. ops's flat
 * `pageGuard()` would have let either of them through, because it asks "do you have a desk here" rather than
 * "may you see this member".
 *
 * Nothing here writes an identity. Every change is one HTTP call to services/account (CONTRACTS §4), and a
 * suspension revokes the target's sessions inside account — that is what makes the suspended member's next
 * request 403 on every desk, rather than a row this portal keeps.
 *
 * Writes use redirect-after-post with the sentence in the query string, the same shape as the applications queue
 * (`ApplicationQueueController.js:124`). Reloading a page that suspended someone must not suspend someone again,
 * and the reason a reinstatement happened is a fact worth carrying to the page the admin lands on.
 */
class UserAdminController {
  constructor({ users }) {
    this.users = users;
  }

  // ------------------------------------------------------------------ the register

  renderList = async (req, res, { status = 200, notice = null, error = null } = {}) => {
    const result = await this.users.search(req.query || {});
    return res.status(status).render('admin-users', {
      title: 'Members',
      user: req.user,
      result,
      roles: ['all', ...UserAdminService.ROLES],
      capabilities: ['all', ...UserAdminService.CAPABILITIES],
      canAdmin: req.isAdmin === true,
      notice: notice || (typeof req.query.notice === 'string' && req.query.notice ? req.query.notice : null),
      error,
      active: 'users',
    });
  };

  index = (req, res) => this.renderList(req, res);

  renderOne = async (req, res, { status = 200, error = null, notice = null } = {}) => {
    try {
      const profile = await this.users.profile(req.params.id);
      return res.status(status).render('admin-user', {
        title: `Member · ${profile.user.full_name}`,
        user: req.user,
        profile,
        roles: UserAdminService.ROLES,
        roleCapability: UserAdminService.ROLE_CAPABILITY,
        canAdmin: req.isAdmin === true,
        adminId: req.user && req.user.id ? Number(req.user.id) : 0,
        notice: notice || (typeof req.query.notice === 'string' && req.query.notice ? req.query.notice : null),
        error,
        active: 'users',
      });
    } catch (err) {
      // A mistyped or deleted id is a fact about the URL, not a page of its own: say which member is missing and
      // put the admin back on the list they can search.
      if (err instanceof HttpError && err.status === 404) {
        return this.renderList(req, res, { status: 404, error: 'No member holds that account number' });
      }
      throw err;
    }
  };

  show = (req, res) => this.renderOne(req, res);

  // ---------------------------------------------------------------------- the writes

  /**
   * One entry point per action so the guard, the audit call and the sentence cannot drift apart — the same reason
   * staff's controller had a private `#act` (`services/staff/src/controllers/UserController.js:51`).
   *
   * `back` is the page a successful HTML write returns to, or `'json'` for the API twin. The filter that was
   * open when the button was pressed is carried across, because an admin working a page of suspended accounts
   * wants to stay on it.
   */
  #act(action, back) {
    return async (req, res) => {
      const body = req.body || {};
      const query = this.users.normaliseParams(req.query || {});
      try {
        const out = await this.users.act({
          admin: req.user,
          action,
          targetId: req.params.id,
          role: body.role,
          reason: body.reason || body.note || '',
        });
        if (back === 'json') return res.json({ ok: true, ...out });
        const params = new URLSearchParams({ notice: out.message });
        if (query.q) params.set('q', query.q);
        if (query.role) params.set('role', query.role);
        if (query.capability) params.set('capability', query.capability);
        if (query.suspended) params.set('suspended', query.suspended);
        return res.redirect(303, `/admin/users?${params}`);
      } catch (err) {
        if (back === 'json') throw err;
        if (err instanceof HttpError && err.status < 500) {
          return this.renderOne(req, res, { status: err.status, error: err.message });
        }
        throw err;
      }
    };
  }

  suspend = this.#act('suspend', 'page');
  unsuspend = this.#act('unsuspend', 'page');
  setRole = this.#act('set_role', 'page');
  verify = this.#act('verify', 'page');
  unverify = this.#act('unverify', 'page');

  apiSuspend = this.#act('suspend', 'json');
  apiUnsuspend = this.#act('unsuspend', 'json');
  apiSetRole = this.#act('set_role', 'json');
  apiVerify = this.#act('verify', 'json');
  apiUnverify = this.#act('unverify', 'json');

  // -------------------------------------------------------------------- the JSON twin

  apiSearch = async (req, res) => {
    const result = await this.users.search(req.query || {});
    res.json({ ok: true, ...result });
  };

  apiShow = async (req, res) => {
    const profile = await this.users.profile(req.params.id);
    res.json({ ok: true, ...profile });
  };
}

module.exports = { UserAdminController };
