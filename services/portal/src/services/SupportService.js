'use strict';
const { HttpError } = require('../core/HttpError');
const { SupportRepository } = require('../repositories/SupportRepository');

/**
 * SupportService — the landlord's half of the platform support desk.
 *
 * A ticket is a customer of AccoFinder asking AccoFinder (account, listing verification, billing,
 * visibility, technical, complaint). It is deliberately not `maintenance`: that is a tenant telling
 * their landlord a tap leaks, and it goes to a trade. Nothing here reads or writes a maintenance
 * request, and nothing here can be answered by a plumber.
 *
 * The rules this class owns:
 *   • a ticket may cite a property only if the requester owns it (SupportRepository.ownedProperty);
 *   • a reply on a ticket that is waiting on the customer, or resolved, puts it back in the queue
 *     as 'open' — the customer is talking again, and a thread nobody was told about is worse than
 *     a reopened one;
 *   • a closed ticket is closed: the customer can open a new one, and we say so rather than
 *     resurrecting a row the desk has finished with.
 */
class SupportService {
  static WORDS = SupportRepository.CATEGORY_WORDS;

  constructor({ support }) {
    this.support = support;
  }

  static text(value, { min = 0, max = 4000 } = {}) {
    const s = String(value ?? '').replace(/\s+/g, ' ').trim();
    if (s.length < min) throw HttpError.validation({ body: `Please write at least ${min} characters` });
    if (s.length > max) return s.slice(0, max);
    return s;
  }

  async overview(user, { status = null } = {}) {
    const [tickets, counts, properties] = await Promise.all([
      this.support.listForRequester(user.id, { status }),
      this.support.counts(user.id),
      this.support.propertyOptions(user.id),
    ]);
    return { tickets, counts, properties };
  }

  async create(user, input = {}) {
    const category = String(input.category || '');
    if (!SupportRepository.CATEGORIES.includes(category)) {
      throw HttpError.validation({ category: 'Choose what the request is about' });
    }
    const priority = String(input.priority || 'normal');
    if (!SupportRepository.PRIORITIES.includes(priority)) {
      throw HttpError.validation({ priority: 'Choose a valid priority' });
    }
    const subject = SupportService.text(input.subject, { min: 5, max: 160 });
    const body = SupportService.text(input.body, { min: 10, max: 4000 });

    let propertyId = null;
    if (input.property_id !== undefined && input.property_id !== null && String(input.property_id) !== '') {
      propertyId = Number(input.property_id);
      if (!Number.isInteger(propertyId) || propertyId <= 0) {
        throw HttpError.validation({ property_id: 'Choose one of your properties' });
      }
      const owned = await this.support.ownedProperty(user.id, propertyId);
      if (!owned) throw HttpError.validation({ property_id: 'That property is not yours' });
    }

    const ticket = await this.support.create(user.id, user.role || 'landlord', {
      propertyId, category, subject, body, priority,
    });
    // The opening message belongs in the thread as its first interaction, so the first staff
    // reader sees who said what without a special case for "the ticket's own body".
    await this.support.addInteraction(ticket.id, {
      kind: 'message', direction: 'inbound', authorId: user.id, authorRole: 'requester', body,
    });
    return ticket;
  }

  async thread(user, ticketId) {
    const ticket = await this.support.findForRequester(user.id, ticketId);
    if (!ticket) throw HttpError.notFound('That request is not yours');
    const messages = await this.support.interactions(ticket.id, { publicOnly: true });
    return { ticket, messages };
  }

  async reply(user, ticketId, input = {}) {
    const ticket = await this.support.findForRequester(user.id, ticketId);
    if (!ticket) throw HttpError.notFound('That request is not yours');
    if (ticket.status === 'closed') {
      throw HttpError.conflict('That request is closed — open a new one and we will pick it up from here');
    }
    const body = SupportService.text(input.body, { min: 2, max: 4000 });
    await this.support.addInteraction(ticket.id, {
      kind: 'message', direction: 'inbound', authorId: user.id, authorRole: 'requester', body,
    });
    // Waiting on you / resolved both mean "the desk spoke last". A customer reply is the cue to
    // look again, so it goes back to open and the queue reports it as awaiting staff.
    await this.support.touch(ticket.id, { status: 'open', lastReplyBy: 'requester' });
    return this.thread(user, ticket.id);
  }

  async close(user, ticketId) {
    const ticket = await this.support.findForRequester(user.id, ticketId);
    if (!ticket) throw HttpError.notFound('That request is not yours');
    if (ticket.status === 'closed') return ticket;
    const saved = await this.support.touch(ticket.id, { status: 'closed' });
    await this.support.addInteraction(ticket.id, {
      kind: 'status', direction: 'internal', authorId: user.id, authorRole: 'requester',
      body: 'Closed by the customer', visibility: 'internal',
      metadata: { from: ticket.status, to: 'closed' },
    });
    return saved;
  }

  async reopen(user, ticketId) {
    const ticket = await this.support.findForRequester(user.id, ticketId);
    if (!ticket) throw HttpError.notFound('That request is not yours');
    if (ticket.status !== 'closed') return ticket;
    const saved = await this.support.touch(ticket.id, { status: 'open', lastReplyBy: 'requester' });
    await this.support.addInteraction(ticket.id, {
      kind: 'status', direction: 'internal', authorId: user.id, authorRole: 'requester',
      body: 'Reopened by the customer', visibility: 'internal',
      metadata: { from: 'closed', to: 'open' },
    });
    return saved;
  }
}

module.exports = { SupportService };
