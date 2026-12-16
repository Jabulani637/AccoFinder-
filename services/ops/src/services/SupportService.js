'use strict';
const { HttpError } = require('../core/HttpError');
const { Grants } = require('../core/Grants');
const { SupportRepo } = require('../repositories/SupportRepo');

/**
 * SupportService — the platform's side of the customer support desk (§15).
 *
 * Every entry point re-checks the administrator tier — `Grants.administrator`, the same question the router doors
 * ask rather than `user.role` (#59). The routes are thin, and a page guard that admits landlords to this host must
 * not admit them to a queue of other customers' tickets: a ticket carries a member's address, their email and
 * whatever they wrote in frustration.
 *
 * "Customer 360" here is a read of things that already exist — identity (HTTP), the customer's
 * properties and units (SQL), their applications and the rent statement (payments). Nothing is
 * copied into support.*; if a customer changes their name, every ticket about them reads the new
 * name the next time somebody opens it.
 */
class SupportService {
  static CATEGORY_WORDS = SupportRepo.CATEGORY_WORDS;
  static STATUSES = SupportRepo.STATUSES;
  static PRIORITIES = SupportRepo.PRIORITIES;
  static CATEGORIES = SupportRepo.CATEGORIES;

  constructor({ support, identity, payments, config, logger }) {
    this.support = support;
    this.identity = identity;
    this.payments = payments;
    this.config = config;
    this.logger = logger;
  }

  assertStaff(user) {
    if (!Grants.administrator(user, this.config)) throw HttpError.forbidden('That page is for platform staff');
  }

  static text(value, { min = 1, max = 4000 } = {}) {
    const s = String(value ?? '').trim();
    if (s.length < min) throw HttpError.badRequest('invalid_message', `Please write at least ${min} character(s)`);
    return s.length > max ? s.slice(0, max) : s;
  }

  // ------------------------------------------------------------------ reads

  async queue(user, filters = {}) {
    this.assertStaff(user);
    const status = SupportRepo.STATUSES.includes(filters.status) ? filters.status
      : (filters.status === 'all' ? 'all' : 'active');
    const priority = SupportRepo.PRIORITIES.includes(filters.priority) ? filters.priority : '';
    const category = SupportRepo.CATEGORIES.includes(filters.category) ? filters.category : '';
    const assigned = ['me', 'unassigned'].includes(filters.assigned) ? filters.assigned : '';
    const q = String(filters.q || '').slice(0, 80);

    const [tickets, counts, oldestOverdue] = await Promise.all([
      this.support.queue({ status, priority, category, assigned, q, actorId: user.id }),
      this.support.counts(),
      this.support.oldestOverdue(),
    ]);
    const cards = await this.identity.users(tickets.map((ticket) => ticket.created_by));
    return {
      tickets: tickets.map((ticket) => ({
        ...ticket,
        requester_name: this.#name(cards, ticket.created_by),
      })),
      counts,
      oldestOverdue,
      filters: { status, priority, category, assigned, q },
    };
  }

  async ticket(user, ticketId) {
    this.assertStaff(user);
    const ticket = await this.support.find(ticketId);
    if (!ticket) throw HttpError.notFound('Ticket');

    const [interactions, followUps, customer, properties, applicationCounts, priorTickets] = await Promise.all([
      this.support.interactions(ticket.id),
      this.support.followUps(ticket.id),
      this.identity.user(ticket.created_by),
      this.support.customerProperties(ticket.created_by),
      this.support.customerApplicationCounts(ticket.created_by),
      this.support.customerTickets(ticket.created_by, { exceptId: ticket.id }),
    ]);
    // The rent statement is decoration on this page: a payments outage says "unavailable" and the
    // ticket still opens with its whole thread.
    const rent = await this.payments.hostRent(ticket.created_by, { limit: 100 });
    return {
      ticket,
      interactions,
      followUps,
      customer: customer || { id: String(ticket.created_by), full_name: `User #${ticket.created_by}`, email: '' },
      properties,
      applicationCounts,
      priorTickets,
      rent: SupportService.rentSummary(rent),
      staff: await this.#staffOptions(),
    };
  }

  /**
   * The four money lines the panel shows, summed from the statement payments sent. `available:false`
   * is not zero — it is "we could not ask", and the panel says exactly that.
   */
  static rentSummary(answer) {
    if (!answer || !answer.ok) {
      return { available: false, problem: (answer && answer.problem) || 'payments is not answering', stays: 0, outstanding_cents: 0, overdue_cents: 0, owing_stays: 0 };
    }
    const leases = answer.leases || [];
    const cents = (key) => leases.reduce((sum, row) => sum + (Number(row[key]) || 0), 0);
    return {
      available: true,
      problem: null,
      stays: leases.length,
      outstanding_cents: cents('outstanding_cents'),
      overdue_cents: cents('overdue_cents'),
      owing_stays: leases.filter((row) => Number(row.outstanding_cents) > 0).length,
    };
  }

  // ---------------------------------------------------------------- actions

  async reply(user, ticketId, input = {}) {
    this.assertStaff(user);
    const ticket = this.#open(ticketId, await this.support.find(ticketId));
    const body = SupportService.text(input.body, { min: 2 });
    await this.support.addInteraction(ticket.id, {
      kind: 'message', direction: 'outbound', authorId: user.id, authorRole: 'staff', body,
    });
    const next = ticket.status === 'open' ? 'in_progress' : null;
    if (next) await this.support.setStatus(ticket.id, next);
    await this.support.stampStaffReply(ticket.id);
    if (!ticket.assigned_to) await this.support.assign(ticket.id, user.id);
    return this.support.find(ticket.id);
  }

  async note(user, ticketId, input = {}) {
    this.assertStaff(user);
    const ticket = this.#open(ticketId, await this.support.find(ticketId));
    const body = SupportService.text(input.body, { min: 2 });
    await this.support.addInteraction(ticket.id, {
      kind: 'note', direction: 'internal', authorId: user.id, authorRole: 'staff',
      body, visibility: 'internal',
    });
    return this.support.find(ticket.id);
  }

  async logCall(user, ticketId, input = {}) {
    this.assertStaff(user);
    const ticket = this.#open(ticketId, await this.support.find(ticketId));
    const body = SupportService.text(input.body, { min: 2 });
    const minutes = Number.parseInt(String(input.minutes || ''), 10);
    await this.support.addInteraction(ticket.id, {
      kind: 'call', direction: 'outbound', authorId: user.id, authorRole: 'staff', body,
      // A call's outcome is a working note, not a message the customer reads back.
      visibility: 'internal',
      metadata: Number.isInteger(minutes) && minutes > 0 ? { minutes } : {},
    });
    await this.support.stampStaffReply(ticket.id);
    return this.support.find(ticket.id);
  }

  async setStatus(user, ticketId, input = {}) {
    this.assertStaff(user);
    const ticket = await this.support.find(ticketId);
    if (!ticket) throw HttpError.notFound('Ticket');
    const status = String(input.status || '');
    if (!SupportRepo.STATUSES.includes(status)) {
      throw HttpError.badRequest('invalid_status', 'Unknown ticket status');
    }
    if (ticket.status === status) return ticket;
    const saved = await this.support.setStatus(ticket.id, status);
    await this.support.addInteraction(ticket.id, {
      kind: 'status', direction: 'internal', authorId: user.id, authorRole: 'staff',
      body: `Status ${ticket.status} → ${status}`, visibility: 'internal',
      metadata: { from: ticket.status, to: status },
    });
    return saved;
  }

  async assign(user, ticketId, input = {}) {
    this.assertStaff(user);
    const ticket = await this.support.find(ticketId);
    if (!ticket) throw HttpError.notFound('Ticket');
    let to = null;
    if (String(input.assigned_to || '') === 'me') {
      to = Number(user.id);
    } else if (input.assigned_to !== undefined && String(input.assigned_to) !== '') {
      to = Number(input.assigned_to);
      if (!Number.isInteger(to) || to <= 0) throw HttpError.badRequest('invalid_assignee', 'Choose a staff member or nobody');
    }
    const saved = await this.support.assign(ticket.id, to);
    await this.support.addInteraction(ticket.id, {
      kind: 'assignment', direction: 'internal', authorId: user.id, authorRole: 'staff',
      body: to ? (to === Number(user.id) ? 'Assigned to me' : `Assigned to user #${to}`) : 'Unassigned',
      visibility: 'internal', metadata: { assigned_to: to },
    });
    return saved;
  }

  async setPriority(user, ticketId, input = {}) {
    this.assertStaff(user);
    const ticket = await this.support.find(ticketId);
    if (!ticket) throw HttpError.notFound('Ticket');
    const priority = String(input.priority || '');
    if (!SupportRepo.PRIORITIES.includes(priority)) {
      throw HttpError.badRequest('invalid_priority', 'Unknown priority');
    }
    const saved = await this.support.setPriority(ticket.id, priority);
    await this.support.addInteraction(ticket.id, {
      kind: 'status', direction: 'internal', authorId: user.id, authorRole: 'staff',
      body: `Priority ${ticket.priority} → ${priority}`, visibility: 'internal',
      metadata: { from: ticket.priority, to: priority },
    });
    return saved;
  }

  async followUp(user, ticketId, input = {}) {
    this.assertStaff(user);
    const ticket = await this.support.find(ticketId);
    if (!ticket) throw HttpError.notFound('Ticket');
    const dueOn = String(input.due_on || '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dueOn)) {
      throw HttpError.badRequest('invalid_due_date', 'Choose the day to follow up');
    }
    const note = SupportService.text(input.note, { min: 2, max: 500 });
    const saved = await this.support.createFollowUp(ticket.id, {
      dueOn, note, assignedTo: Number(user.id), createdBy: Number(user.id),
    });
    await this.support.addInteraction(ticket.id, {
      kind: 'follow_up', direction: 'internal', authorId: user.id, authorRole: 'staff',
      body: `Follow up on ${dueOn}: ${note}`, visibility: 'internal',
      metadata: { follow_up_id: Number(saved.id), due_on: dueOn },
    });
    return saved;
  }

  async completeFollowUp(user, ticketId, followUpId) {
    this.assertStaff(user);
    const row = await this.support.completeFollowUp(ticketId, followUpId);
    if (!row) throw HttpError.notFound('Follow-up');
    return row;
  }

  async reopenFollowUp(user, ticketId, followUpId) {
    this.assertStaff(user);
    const row = await this.support.reopenFollowUp(ticketId, followUpId);
    if (!row) throw HttpError.notFound('Follow-up');
    return row;
  }

  // ---------------------------------------------------------------- helpers

  #open(ticketId, ticket) {
    if (!ticket) throw HttpError.notFound('Ticket');
    if (ticket.status === 'closed') {
      throw HttpError.conflict('ticket_closed', 'This ticket is closed — reopen it before adding to the thread');
    }
    return ticket;
  }

  #name(cards, userId) {
    const card = cards && cards.get ? cards.get(String(userId)) : null;
    const name = String((card && card.full_name) || '').trim();
    return name || `User #${userId}`;
  }

  /**
   * The people a ticket can be assigned to. The admin register is small; a search of admin users
   * through the identity API is the whole list, and a failure to read it leaves assignment to me /
   * nobody working rather than blocking the page.
   *
   * `capability='admin'` rather than `role='admin'` (#59): the write tier of the back office is the grant, and
   * an account the register has since relabelled — or promoted by application instead of by hand — is assigned
   * work on what it can actually do on this desk.
   */
  async #staffOptions() {
    try {
      const out = await this.identity.search({ capability: 'admin', perPage: 25 });
      return ((out && out.users) || []).map((row) => ({ id: row.id, label: row.full_name || row.email || `User #${row.id}` }));
    } catch (err) {
      this.logger.warn(`support staff list unavailable: ${err.message}`);
      return [];
    }
  }
}

module.exports = { SupportService };
