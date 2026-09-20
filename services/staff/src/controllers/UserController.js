'use strict';

const { UserAdminService } = require('../services/UserAdminService');

/**
 * UserController — staff's user management (docs/CONTRACTS.md §4).
 *
 * HTML:  GET /users            search + filters (?q=&role=&verified=&suspended=&page=)
 *        GET /users/:id        one account + this portal's history on it
 * JSON:  GET  /api/users, GET /api/users/:id
 *        POST /api/users/:id/suspend     {reason}
 *        POST /api/users/:id/unsuspend   {reason}
 *        POST /api/users/:id/set-role    {role, reason}
 *        POST /api/users/:id/verify      {}   (and /unverify)
 *
 * None of these writes touch the database from here: the identity change is one HTTP
 * call to services/account, and only the audit row lands in acco_staff. Suspension
 * also revokes the target's sessions inside account, which is what makes a suspended
 * user's next POST /api/login answer 403 (proved in README §Verification matrix).
 */
class UserController {
  constructor({ users }) {
    this.users = users;
  }

  index = async (req, res) => {
    const result = await this.users.search(req.query);
    res.render('users', {
      title: 'User management', result, user: req.user, roles: ['all', ...UserAdminService.ROLES],
    });
  };

  show = async (req, res) => {
    const profile = await this.users.profile(req.params.id);
    res.render('user_detail', {
      title: `User · ${profile.user.full_name}`, profile, user: req.user, roles: UserAdminService.ROLES,
    });
  };

  apiSearch = async (req, res) => {
    const result = await this.users.search(req.query);
    res.json({ ok: true, ...result });
  };

  apiShow = async (req, res) => {
    const profile = await this.users.profile(req.params.id);
    res.json({ ok: true, ...profile });
  };

  /** One entry point per action so the guard and the audit trail stay identical. */
  #act(action) {
    return async (req, res) => {
      const body = req.body || {};
      const out = await this.users.act({
        admin: req.user,
        action,
        targetId: req.params.id,
        role: body.role,
        reason: body.reason || body.note || '',
      });
      res.json({ ok: true, ...out });
    };
  }

  suspend = this.#act('suspend');
  unsuspend = this.#act('unsuspend');
  setRole = this.#act('set_role');
  verify = this.#act('verify');
  unverify = this.#act('unverify');
}

module.exports = { UserController };
