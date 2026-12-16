'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * InviteController — the public accept page. No session is needed: the 48-char token
 * in the URL is the credential, and it stops working the moment it is used or revoked.
 *
 * The form asks for a name and a password only. The email (and the property the person
 * is joining) come from the invite row, so nobody can turn a link they received into an
 * account under a different address.
 */
class InviteController {
  constructor({ membership, config }) {
    this.membership = membership;
    this.config = config;
  }

  loginUrl() {
    return `${this.config.accountUrl}/login?next=${encodeURIComponent(`${this.config.selfUrl}/`)}`;
  }

  renderInvalid(res) {
    return res.status(404).render('invite_invalid', { title: 'Invite not found' });
  }

  page = async (req, res, next) => {
    try {
      const invite = await this.membership.findInvite(req.params.token);
      if (!invite) return this.renderInvalid(res);
      return res.render('invite', {
        title: `Join ${invite.property_name}`,
        invite,
        token: req.params.token,
        error: null,
        form: { full_name: invite.full_name },
      });
    } catch (err) {
      return next(err);
    }
  };

  accept = async (req, res, next) => {
    const token = String(req.params.token || '');
    try {
      const invite = await this.membership.findInvite(token);
      if (!invite) return this.renderInvalid(res);

      const form = {
        full_name: String(req.body.full_name || '').trim(),
        password: String(req.body.password || ''),
      };
      const render = (status, error) => res.status(status).render('invite', {
        title: `Join ${invite.property_name}`,
        invite,
        token,
        error,
        form,
      });

      if (form.password.length < 8) return render(400, 'Choose a password of at least 8 characters.');
      if (form.password !== String(req.body.password_confirm || '')) return render(400, 'The two passwords do not match.');
      if (form.full_name.length < 2) return render(400, 'Enter your full name.');

      try {
        await this.membership.accept(token, form);
        return res.status(200).render('invite_done', {
          title: 'You are in',
          invite,
          email: invite.email,
          loginUrl: this.loginUrl(),
        });
      } catch (err) {
        if (err instanceof HttpError && err.status === 409 && err.code === 'email_taken') {
          return render(409, `An account already exists for ${invite.email}. Sign in instead — your access was already granted.`);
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

module.exports = { InviteController };
