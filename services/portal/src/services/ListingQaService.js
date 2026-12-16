'use strict';

const { HttpError } = require('../core/HttpError');
const { Logger } = require('../core/Logger');

/**
 * ListingQaService — the landlord's half of the public "Questions and comments" block.
 *
 * Web writes the rows from the public page; this service reads the same table for one screen
 * (Questions, under a listing) and gives the dashboard its one number: threads where the landlord
 * has not answered yet. It owns no copy and no counter — `ListingQaRepository` keeps the SQL, and
 * the unanswered rule lives in that statement so the band and the screen cannot disagree.
 *
 * Hiding is the landlord's only moderation move: a hidden post is pulled from the public page but
 * kept, so the conversation can be restored and nothing is rewritten in silence.
 */
class ListingQaService {
  static LIMITS = { min: 2, max: 1200 };

  constructor({ qaRepo }) {
    this.qa = qaRepo;
    this.logger = Logger;
  }

  static cleanBody(raw) {
    return String(raw === undefined || raw === null ? '' : raw).replace(/\r\n/g, '\n').trim();
  }

  /** Fold one listing's rows into root threads with their replies, for the Questions screen. */
  async forListing(landlordId, listingId) {
    const rows = await this.qa.forListing(landlordId, listingId);

    const roots = new Map();
    const threads = [];
    for (const row of rows) {
      if (row.parent_id !== null && row.parent_id !== undefined) continue;
      const answered = rows.some((r) => r.parent_id !== null && r.parent_id !== undefined
        && Number(r.parent_id) === Number(row.id) && r.status === 'visible' && r.author_role === 'landlord');
      const thread = {
        id: Number(row.id),
        authorName: row.author_name || 'A seeker',
        authorRole: row.author_role,
        body: row.body,
        status: row.status,
        createdAt: row.created_at,
        waiting: row.status === 'visible' && !answered,
        replies: [],
      };
      roots.set(Number(row.id), thread);
      threads.push(thread);
    }
    for (const row of rows) {
      if (row.parent_id === null || row.parent_id === undefined) continue;
      const root = roots.get(Number(row.parent_id));
      if (!root) continue;
      root.replies.push({
        id: Number(row.id),
        authorName: row.author_name || 'A seeker',
        authorRole: row.author_role,
        body: row.body,
        status: row.status,
        createdAt: row.created_at,
      });
    }

    return {
      threads,
      counts: {
        questions: threads.length,
        waiting: threads.filter((t) => t.waiting).length,
        replies: threads.reduce((sum, t) => sum + t.replies.length, 0),
        hidden: rows.filter((r) => r.status === 'hidden').length,
      },
    };
  }

  /**
   * The dashboard's one read. A failure is reported as unavailable, not as zero, because
   * "no questions" and "the questions table did not answer" must not look the same at 08:00.
   */
  async summary(landlordId) {
    try {
      const rows = await this.qa.summary(landlordId);
      const unanswered = rows.reduce((sum, row) => sum + Number(row.unanswered || 0), 0);
      const questions = rows.reduce((sum, row) => sum + Number(row.questions || 0), 0);
      const waiting = rows.filter((row) => Number(row.unanswered) > 0);
      const href = waiting.length === 1
        ? `/listings/${waiting[0].listing_id}/questions`
        : '/listings';
      return { available: true, problem: null, unanswered, questions, listings: rows, href };
    } catch (err) {
      if (this.logger) this.logger.warn(`listing questions summary failed: ${err.message}`);
      return { available: false, problem: err.message, unanswered: 0, questions: 0, listings: [], href: '/listings' };
    }
  }

  /** POST — the landlord's answer under a question on their own listing. */
  async answer(landlordId, listingId, parentId, body, user) {
    const root = await this.qa.find(landlordId, listingId, parentId);
    if (!root || root.status !== 'visible') throw HttpError.notFound('That question is no longer on this listing.');
    if (root.parent_id !== null && root.parent_id !== undefined) {
      throw HttpError.validation({ body: 'Answer the question itself, not another answer.' });
    }

    const text = ListingQaService.cleanBody(body);
    if (text.length < ListingQaService.LIMITS.min) {
      throw HttpError.validation({ body: 'Write a little more — an answer needs at least two characters.' });
    }
    if (text.length > ListingQaService.LIMITS.max) {
      throw HttpError.validation({ body: `Keep it under ${ListingQaService.LIMITS.max} characters.` });
    }

    const name = String((user && user.full_name) || (user && user.fullName) || 'The landlord').trim();
    return this.qa.insertReply({
      listingId, parentId: root.id, authorId: landlordId, authorName: name || 'The landlord', body: text,
    });
  }

  /** Hide or reveal one post; the form names the state it wants. */
  async setStatus(landlordId, listingId, postId, hide) {
    const found = await this.qa.find(landlordId, listingId, postId);
    if (!found) throw HttpError.notFound('That post is no longer on this listing.');
    const changed = await this.qa.setStatus(landlordId, listingId, postId, hide ? 'hidden' : 'visible');
    if (!changed) throw HttpError.notFound('That post is no longer on this listing.');
    return { id: Number(postId), status: hide ? 'hidden' : 'visible' };
  }
}

module.exports = { ListingQaService };
