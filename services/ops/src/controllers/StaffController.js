'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * StaffController — the owner/manager's "Staff" page: who has access to this
 * property, the pending invites with their links, and the invite form.
 *
 * Invite links are shown in the page (and copyable) because the mail engine is a
 * shared service with its own delivery rules; the link is the source of truth and
 * can be pasted into any mail client. The token is displayed only while the invite
 * is outstanding and disappears from the page the moment it is accepted.
 */
class StaffController {
  constructor({ membership }) {
    this.membership = membership;
  }

  async render(req, res, { status = 200, error = null, form = {}, invitedUrl = null } = {}) {
    if (!req.scope.canManageStaff) {
      throw HttpError.forbidden('Only the owner or a manager may manage staff');
    }
    const team = await this.membership.team(req.scope);
    return res.status(status).render('staff', {
      // "Team", not "Staff". Brief §8's second bullet: in the merged console the word *staff* names the platform
      // grant (`/admin/users` filters on it), so keeping it for "the people who work this property" gives one word
      // two meanings in one navigation bar — which is how the old desk's name came to collide a second time.
      title: 'Team',
      user: req.user,
      scope: req.scope,
      team,
      error,
      form,
      invitedUrl,
      active: 'staff',
    });
  }

  page = async (req, res) => {
    const invitedId = Number.parseInt(String(req.query.invited || ''), 10) || null;
    let invitedUrl = null;
    if (invitedId) {
      const team = await this.membership.team(req.scope);
      const row = team.find((m) => Number(m.id) === invitedId);
      invitedUrl = row && row.invite_url;
    }
    return this.render(req, res, { invitedUrl });
  };

  invite = async (req, res) => {
    const form = {
      email: String(req.body.email || '').trim(),
      full_name: String(req.body.full_name || '').trim(),
      role: String(req.body.role || 'housekeeper'),
    };
    try {
      const { member } = await this.membership.invite(req.scope, {
        email: form.email, fullName: form.full_name, role: form.role,
      });
      return res.redirect(303, `/staff?invited=${member.id}`);
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.render(req, res, { status: err.status, error: err.message, form });
      }
      throw err;
    }
  };

  revoke = async (req, res) => {
    const id = Number.parseInt(req.params.id, 10) || 0;
    try {
      await this.membership.revoke(req.scope, id);
      return res.redirect(303, '/staff');
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.render(req, res, { status: err.status, error: err.message });
      }
      throw err;
    }
  };

  api = async (req, res) => {
    const team = await this.membership.team(req.scope);
    res.json({ members: team });
  };
}

module.exports = { StaffController };
