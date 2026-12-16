'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * SupportController — /support on the ops site: the platform's customer support desk.
 *
 * Administrator-only, because the queue holds every customer's tickets. The rule lives in `SupportService`, which
 * re-checks it on every entry point (#59: through `Grants`, so it reads the grants rather than the mirror word);
 * this class only turns a form post into a service call and a sentence back. It deliberately keeps no copy of the
 * check of its own — an unused second gate is how two answers to one question come to exist.
 */
class SupportController {
  constructor({ support }) {
    this.support = support;
  }

  // ------------------------------------------------------------------ pages

  renderList = async (req, res, { status = 200, error = null } = {}) => {
    try {
      const data = await this.support.queue(req.user, req.query || {});
      return res.status(status).render('support', {
        title: 'Support desk',
        user: req.user,
        ...data,
        notice: typeof req.query.notice === 'string' ? req.query.notice : null,
        error,
        categories: this.support.constructor.CATEGORY_WORDS,
        statuses: this.support.constructor.STATUSES,
        priorities: this.support.constructor.PRIORITIES,
        active: 'support',
      });
    } catch (err) {
      if (err instanceof HttpError && err.status === 403) {
        return res.status(403).render('forbidden', { title: 'Support desk', reason: 'support', user: req.user });
      }
      throw err;
    }
  };

  index = async (req, res) => this.renderList(req, res);

  renderTicket = async (req, res, { status = 200, error = null } = {}) => {
    const ticketId = Number.parseInt(req.params.id, 10) || 0;
    try {
      const data = await this.support.ticket(req.user, ticketId);
      return res.status(status).render('support_ticket', {
        title: `Support ${data.ticket.ref}`,
        user: req.user,
        ...data,
        categories: this.support.constructor.CATEGORY_WORDS,
        statuses: this.support.constructor.STATUSES,
        priorities: this.support.constructor.PRIORITIES,
        notice: typeof req.query.notice === 'string' ? req.query.notice : null,
        error,
        active: 'support',
      });
    } catch (err) {
      if (err instanceof HttpError && err.status === 403) {
        return res.status(403).render('forbidden', { title: 'Support desk', reason: 'support', user: req.user });
      }
      if (err instanceof HttpError && err.status === 404) {
        return this.renderList(req, res, { status: 404, error: 'That ticket does not exist' });
      }
      throw err;
    }
  };

  show = async (req, res) => this.renderTicket(req, res);

  // ---------------------------------------------------------------- actions

  /** One shape for every action: run it, redirect to the ticket with a sentence, or re-render. */
  async act(req, res, work, notice) {
    const ticketId = Number.parseInt(req.params.id, 10) || 0;
    try {
      await work(req.user, ticketId, req.body || {});
      const query = new URLSearchParams({ notice });
      return res.redirect(303, `/support/${ticketId}?${query}`);
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.renderTicket(req, res, { status: err.status, error: err.message });
      }
      throw err;
    }
  }

  reply = (req, res) => this.act(req, res,
    (user, id, body) => this.support.reply(user, id, body), 'Reply sent to the customer.');

  note = (req, res) => this.act(req, res,
    (user, id, body) => this.support.note(user, id, body), 'Internal note saved.');

  call = (req, res) => this.act(req, res,
    (user, id, body) => this.support.logCall(user, id, body), 'Call logged.');

  setStatus = (req, res) => this.act(req, res,
    (user, id, body) => this.support.setStatus(user, id, body), 'Status updated.');

  assign = (req, res) => this.act(req, res,
    (user, id, body) => this.support.assign(user, id, body), 'Assignment updated.');

  priority = (req, res) => this.act(req, res,
    (user, id, body) => this.support.setPriority(user, id, body), 'Priority updated.');

  followUp = (req, res) => this.act(req, res,
    (user, id, body) => this.support.followUp(user, id, body), 'Follow-up scheduled.');

  followUpDone = async (req, res) => {
    const ticketId = Number.parseInt(req.params.id, 10) || 0;
    const followUpId = Number.parseInt(req.params.followUpId, 10) || 0;
    try {
      await this.support.completeFollowUp(req.user, ticketId, followUpId);
      return res.redirect(303, `/support/${ticketId}?${new URLSearchParams({ notice: 'Follow-up marked done.' })}`);
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) return this.renderTicket(req, res, { status: err.status, error: err.message });
      throw err;
    }
  };

  followUpReopen = async (req, res) => {
    const ticketId = Number.parseInt(req.params.id, 10) || 0;
    const followUpId = Number.parseInt(req.params.followUpId, 10) || 0;
    try {
      await this.support.reopenFollowUp(req.user, ticketId, followUpId);
      return res.redirect(303, `/support/${ticketId}?${new URLSearchParams({ notice: 'Follow-up reopened.' })}`);
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) return this.renderTicket(req, res, { status: err.status, error: err.message });
      throw err;
    }
  };
}

module.exports = { SupportController };
