'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * ContractController — the provider's half of docs/roles-applications-contracts-brief.md §7: the
 * invitations lane on /jobs and the words a service professional can say about an agreement.
 *
 * No rules live here. ContractService resolves the actor against the row's own `landlord_user_id` /
 * `provider_user_id`, so an id forged in the form body cannot decide somebody else's contract — and the one
 * privilege this class adds is that `by_user` comes from the session, never from the request.
 *
 * The desk is allowed to *answer* an invitation, not to write one: proposing is a host's move, and it
 * reaches the same service through portal's §8.2 call. That asymmetry is deliberate — the person offering
 * work and the person accepting it must not be the same click.
 */
class ContractController {
  /** The three verbs the desk offers, and the sentence each one owes the person who pressed it. */
  static SPOKEN = {
    accept: {
      message: 'Agreement in place — the host has your yes.',
      redirect: '/jobs?state=invitations',
    },
    decline: {
      message: 'Declined, with your reason sent to the host.',
      redirect: '/jobs?state=invitations',
    },
    revoke: {
      message: 'Agreement ended. Existing jobs are not affected.',
      redirect: '/jobs?state=invitations',
    },
  };

  constructor({ contracts, logger }) {
    this.contracts = contracts;
    this.logger = logger;
    this.decide = this.decide.bind(this);
    this.apiList = this.apiList.bind(this);
  }

  /** POST /api/contracts/:id/decide {action: accept|decline|revoke, note?} */
  async decide(req, res, next) {
    try {
      const action = String(req.body.action || '').trim().toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(ContractController.SPOKEN, action)) {
        throw HttpError.badRequest('bad_action', 'action must be accept, decline or revoke');
      }
      const providerId = Number(req.user && req.user.id);
      if (!Number.isFinite(providerId)) throw HttpError.unauthenticated('Sign in again to continue');

      const out = await this.contracts.decide(req.params.id, {
        action,
        note: req.body.note,
        by_user: providerId,
      });
      const spoken = ContractController.SPOKEN[action];
      res.json({
        ok: true,
        contract: out.contract,
        message: spoken.message,
        redirect: spoken.redirect,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /api/mine/contracts?status= — the same rows the lane renders, for a page that refreshes the
   * badge without a reload. Scoped to the session: `provider_id` is not accepted from the query, because
   * the desk answers for itself.
   */
  async apiList(req, res, next) {
    try {
      const providerId = Number(req.user && req.user.id);
      if (!Number.isFinite(providerId)) throw HttpError.unauthenticated('Sign in again to continue');
      const out = await this.contracts.list({
        provider_id: providerId,
        status: req.query.status,
      });
      res.json(out);
    } catch (err) {
      next(err);
    }
  }
}

module.exports = { ContractController };
