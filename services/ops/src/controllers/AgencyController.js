'use strict';
const { HttpError } = require('../core/HttpError');
const { Grants } = require('../core/Grants');

/**
 * AgencyController — the three faces of the same consent chain:
 *
 *   /agencies            the landlord appoints an agency; an agency works its mandates
 *   /admin/agencies      platform staff register an agency and suspend one
 *   /agency-invite/:token  public accept pages for an owner or a staff invite
 *
 * Only the owner and platform staff reach the admin actions; the service re-checks every
 * actor because the routes are deliberately thin.
 *
 * Which face `/agencies` shows is asked of the rows, not of `account.users.role` (#59, brief §3): the mirror names
 * one desk, while an agency's owner may also own cottages of his own and a platform administrator may have taken
 * the host desk. `MembershipService` resolves exactly one scope, so it cannot answer "is this also his agency?" —
 * that question goes to `ops.agencies` directly, which is the table the face is built from anyway.
 */
class AgencyController {
  constructor({ agencies, membership, config }) {
    this.agencies = agencies;
    this.membership = membership;
    this.config = config;
  }

  assertAdmin(user) {
    if (!Grants.administrator(user, this.config)) throw HttpError.forbidden('That page is for platform staff');
  }

  loginUrl() {
    return `${this.config.accountUrl}/login?next=${encodeURIComponent(`${this.config.selfUrl}/`)}`;
  }

  // ------------------------------------------------------------ /agencies

  render = async (req, res, { status = 200, error = null, invitedUrl = null } = {}) => {
    const user = req.user;

    /* 1. his own agency, if the register says he owns one. Active or suspended: a suspended principal still has a
          business to look at, and the service refuses every action on it. */
    if (await this.agencies.ownsAgency(user)) {
      const agencies = await this.agencies.agencyOverview(user);
      let shown = invitedUrl;
      if (req.query.invited) {
        const want = Number.parseInt(String(req.query.invited), 10) || 0;
        for (const a of agencies) {
          const row = a.members.find((m) => Number(m.id) === want);
          if (row && row.invite_url) shown = row.invite_url;
        }
      }
      return res.status(status).render('agency', {
        title: 'Agencies',
        user,
        agencies,
        error,
        invitedUrl: shown,
        loginUrl: this.loginUrl(),
        active: 'agencies',
      });
    }

    // 2. the platform register, for an account that holds the administrator tier and has no agency of its own.
    if (Grants.administrator(user, this.config)) return res.redirect(303, '/admin/agencies');

    /* 3. the landlord's appointment page, for an account that holds the host desk. `scopeFor` is asked here rather
          than at the top: which building he means (`?property=`) is only a question this face has. */
    const scope = await this.membership.scopeFor(user, req.query.property);
    if (scope.kind !== 'owner') {
      /* Two different dead ends, and the member deserves to be told which one: no host desk at all is the
         "agencies are appointed by the owner" refusal the old role gate gave a manager, while a host desk with
         nothing under it is the account that has not added a property yet. */
      if (!Grants.hostDesk(user)) throw HttpError.forbidden('Agencies are appointed by the property owner');
      return res.status(403).render('no_property', { title: 'No property yet', user });
    }
    const data = await this.agencies.ownerOverview(scope);
    return res.status(status).render('agencies', {
      title: 'Agencies',
      user,
      scope,
      ...data,
      error,
      active: 'agencies',
    });
  };

  page = async (req, res) => this.render(req, res);

  propose = async (req, res) => {
    try {
      await this.agencies.proposeMandate(req.user, req.body || {});
      return res.redirect(303, '/agencies');
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.render(req, res, { status: err.status, error: err.message });
      }
      throw err;
    }
  };

  revoke = async (req, res) => {
    const id = Number.parseInt(req.params.id, 10) || 0;
    try {
      await this.agencies.revokeMandate(req.user, id);
      return res.redirect(303, '/agencies');
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.render(req, res, { status: err.status, error: err.message });
      }
      throw err;
    }
  };

  accept = async (req, res) => this.decide(req, res, true);

  decline = async (req, res) => this.decide(req, res, false);

  decide = async (req, res, accept) => {
    const id = Number.parseInt(req.params.id, 10) || 0;
    try {
      await this.agencies.decideMandate(req.user, id, accept);
      return res.redirect(303, '/agencies');
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.render(req, res, { status: err.status, error: err.message });
      }
      throw err;
    }
  };

  inviteStaff = async (req, res) => {
    const agencyId = Number.parseInt(req.body.agency_id, 10) || 0;
    try {
      const { member } = await this.agencies.inviteStaff(req.user, agencyId, req.body || {});
      return res.redirect(303, `/agencies?invited=${member.id}`);
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.render(req, res, { status: err.status, error: err.message });
      }
      throw err;
    }
  };

  revokeStaff = async (req, res) => {
    const id = Number.parseInt(req.params.id, 10) || 0;
    try {
      await this.agencies.revokeStaff(req.user, id);
      return res.redirect(303, '/agencies');
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.render(req, res, { status: err.status, error: err.message });
      }
      throw err;
    }
  };

  // ------------------------------------------------------ /admin/agencies

  adminPage = async (req, res, { status = 200, error = null, invitedUrl = null } = {}) => {
    this.assertAdmin(req.user);
    const rows = await this.agencies.adminOverview();
    let shown = invitedUrl;
    if (req.query.invited) {
      const want = Number.parseInt(String(req.query.invited), 10) || 0;
      const row = rows.find((r) => Number(r.id) === want);
      if (row && row.invite_url) {
        shown = row.invite_url;
      } else {
        for (const a of rows) {
          const m = a.members.find((x) => Number(x.id) === want);
          if (m && m.invite_url) { shown = m.invite_url; break; }
        }
      }
    }
    return res.status(status).render('admin-agencies', {
      title: 'Agencies',
      user: req.user,
      rows,
      error,
      invitedUrl: shown,
      team: Number.parseInt(String(req.query.team || ''), 10) || 0,
      active: 'agencies',
    });
  };

  adminCreate = async (req, res) => {
    try {
      const { agency } = await this.agencies.registerAgency(req.user, req.body || {});
      return res.redirect(303, `/admin/agencies?invited=${agency.id}`);
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.adminPage(req, res, { status: err.status, error: err.message });
      }
      throw err;
    }
  };

  adminStatus = async (req, res) => {
    const id = Number.parseInt(req.params.id, 10) || 0;
    try {
      await this.agencies.setAgencyStatus(req.user, id, String(req.body.status || ''));
      return res.redirect(303, '/admin/agencies');
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.adminPage(req, res, { status: err.status, error: err.message });
      }
      throw err;
    }
  };

  adminInviteStaff = async (req, res) => {
    const agencyId = Number.parseInt(req.params.id, 10) || 0;
    try {
      const { member } = await this.agencies.adminInviteStaff(req.user, agencyId, req.body || {});
      return res.redirect(303, `/admin/agencies?team=${agencyId}&invited=${member.id}`);
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.adminPage(req, res, { status: err.status, error: err.message });
      }
      throw err;
    }
  };

  adminRevokeStaff = async (req, res) => {
    const agencyId = Number.parseInt(req.params.id, 10) || 0;
    const memberId = Number.parseInt(req.params.memberId, 10) || 0;
    try {
      await this.agencies.adminRevokeStaff(req.user, memberId);
      return res.redirect(303, `/admin/agencies?team=${agencyId}`);
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.adminPage(req, res, { status: err.status, error: err.message });
      }
      throw err;
    }
  };

  // ------------------------------------------------- /agency-invite/:token

  invitePage = async (req, res, next) => {
    try {
      const token = String(req.params.token || '').toLowerCase();
      const ownerInvite = await this.agencies.findOwnerInvite(token);
      const staffInvite = ownerInvite ? null : await this.agencies.findStaffInvite(token);
      const invite = ownerInvite || staffInvite;
      if (!invite) return res.status(404).render('invite_invalid', { title: 'Invite not found' });
      return res.render('agency-invite', {
        title: ownerInvite ? `Set up ${invite.name}` : `Join ${invite.agency_name}`,
        kind: ownerInvite ? 'owner' : 'staff',
        invite,
        token,
        error: null,
        form: { full_name: ownerInvite ? '' : invite.full_name },
      });
    } catch (err) {
      return next(err);
    }
  };

  inviteAccept = async (req, res, next) => {
    const token = String(req.params.token || '').toLowerCase();
    try {
      const ownerInvite = await this.agencies.findOwnerInvite(token);
      const staffInvite = ownerInvite ? null : await this.agencies.findStaffInvite(token);
      const invite = ownerInvite || staffInvite;
      if (!invite) return res.status(404).render('invite_invalid', { title: 'Invite not found' });

      const form = {
        full_name: String((req.body || {}).full_name || '').trim(),
        password: String((req.body || {}).password || ''),
      };
      const render = (status, error) => res.status(status).render('agency-invite', {
        title: ownerInvite ? `Set up ${invite.name}` : `Join ${invite.agency_name}`,
        kind: ownerInvite ? 'owner' : 'staff',
        invite,
        token,
        error,
        form,
      });

      if (form.password.length < 8) return render(400, 'Choose a password of at least 8 characters.');
      if (form.password !== String((req.body || {}).password_confirm || '')) {
        return render(400, 'The two passwords do not match.');
      }
      if (form.full_name.length < 2) return render(400, 'Enter your full name.');

      try {
        const out = ownerInvite
          ? await this.agencies.acceptOwnerInvite(token, form)
          : await this.agencies.acceptStaffInvite(token, form);
        return res.status(200).render('agency-invite-done', {
          title: 'You are in',
          kind: ownerInvite ? 'owner' : 'staff',
          agencyName: ownerInvite ? invite.name : invite.agency_name,
          email: out.user.email,
          loginUrl: this.loginUrl(),
        });
      } catch (err) {
        if (err instanceof HttpError && err.status === 409 && err.code === 'email_taken') {
          return render(409, `An account already exists for ${invite.invited_email || invite.email}. Sign in instead — your access was already granted.`);
        }
        if (err instanceof HttpError && err.status < 500) {
          return render(err.status, err.message);
        }
        throw err;
      }
    } catch (err) {
      return next(err);
    }
  };
}

module.exports = { AgencyController };
