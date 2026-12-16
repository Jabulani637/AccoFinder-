'use strict';
const { Controller } = require('./Controller');
const { Http } = require('../core/Http');
const { SupportRepository } = require('../repositories/SupportRepository');

/**
 * SupportController — /support, the landlord's help desk.
 *
 * The same action serves an HTML form and a JSON caller, like every other portal controller.
 * Everything that decides what a ticket may say lives in SupportService; this class only reads the
 * session, the query and the form, and chooses between a page and a redirect.
 */
class SupportController extends Controller {
  static CATEGORIES = SupportRepository.CATEGORIES;
  static CATEGORY_WORDS = SupportRepository.CATEGORY_WORDS;
  static PRIORITIES = SupportRepository.PRIORITIES;
  static STATUS_WORDS = {
    open: 'Open',
    in_progress: 'In progress',
    waiting: 'Waiting on you',
    resolved: 'Resolved',
    closed: 'Closed',
  };

  /** GET /support — my requests, the counts, and the form that opens a new one. */
  async index(req, res) {
    const me = this.user(req);
    const status = String(req.query.status || '').trim();
    const filter = ['open', 'resolved', 'closed'].includes(status) ? status : null;
    const out = await this.support.overview(me, { status: filter });
    res.render('support', {
      title: 'Support',
      ...out,
      status: filter || 'all',
      categories: SupportController.CATEGORY_WORDS,
      priorities: SupportController.PRIORITIES,
      statusWords: SupportController.STATUS_WORDS,
      active: 'support',
    });
  }

  /** GET /api/support — the same list as JSON. */
  async api(req, res) {
    const me = this.user(req);
    const status = String(req.query.status || '').trim();
    const filter = ['open', 'resolved', 'closed'].includes(status) ? status : null;
    const out = await this.support.overview(me, { status: filter });
    return Http.ok(res, {
      ok: true,
      counts: out.counts,
      tickets: out.tickets.map((ticket) => SupportController.summary(ticket)),
    });
  }

  /** GET /support/:id — one ticket and its public thread. */
  async show(req, res) {
    const me = this.user(req);
    const ticketId = Controller.requireId(req.params.id);
    const out = await this.support.thread(me, ticketId);
    res.render('support-ticket', {
      title: out.ticket.ref,
      ...out,
      categories: SupportController.CATEGORY_WORDS,
      statusWords: SupportController.STATUS_WORDS,
      active: 'support',
    });
  }

  /** POST /support — open a request. */
  async create(req, res) {
    const me = this.user(req);
    try {
      const ticket = await this.support.create(me, req.body || {});
      return this.done(req, res, {
        json: { ok: true, ticket: SupportController.summary(ticket) },
        message: `Request ${ticket.ref} opened — platform support has it.`,
        redirect: `/support/${ticket.id}`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: '/support' });
    }
  }

  /** POST /support/:id/reply — add a message to the thread. */
  async reply(req, res) {
    const me = this.user(req);
    const ticketId = Controller.requireId(req.params.id);
    try {
      const out = await this.support.reply(me, ticketId, req.body || {});
      return this.done(req, res, {
        json: { ok: true, ticket: SupportController.summary(out.ticket) },
        message: 'Message sent to platform support.',
        redirect: `/support/${ticketId}`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/support/${ticketId}` });
    }
  }

  /** POST /support/:id/close — the customer is done. */
  async close(req, res) {
    const me = this.user(req);
    const ticketId = Controller.requireId(req.params.id);
    try {
      await this.support.close(me, ticketId);
      return this.done(req, res, {
        json: { ok: true },
        message: 'Request closed.',
        redirect: `/support/${ticketId}`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/support/${ticketId}` });
    }
  }

  /** POST /support/:id/reopen — a closed request is picked back up. */
  async reopen(req, res) {
    const me = this.user(req);
    const ticketId = Controller.requireId(req.params.id);
    try {
      await this.support.reopen(me, ticketId);
      return this.done(req, res, {
        json: { ok: true },
        message: 'Request reopened.',
        redirect: `/support/${ticketId}`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/support/${ticketId}` });
    }
  }

  /** The row a list or a JSON caller needs — no internal ids beyond the ones a client can use. */
  static summary(ticket) {
    return {
      id: Number(ticket.id),
      ref: ticket.ref,
      category: ticket.category,
      subject: ticket.subject,
      priority: ticket.priority,
      status: ticket.status,
      property_id: ticket.property_id === null ? null : Number(ticket.property_id),
      due_at: ticket.due_at || null,
      last_reply_by: ticket.last_reply_by || null,
      created_at: ticket.created_at,
      updated_at: ticket.updated_at,
    };
  }
}

module.exports = { SupportController };
