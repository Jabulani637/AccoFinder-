'use strict';

const HttpError = require('../core/HttpError');

/**
 * ListingQaService — the public questions and comments under a listing.
 *
 * A verified seeker asks; the listing's landlord and other verified seekers reply in the same
 * thread. One level of replies, deliberately: the block on the listing page is a margin note,
 * not a forum, and a reply whose parent is itself a reply is refused rather than flattened.
 *
 * The rules live here rather than in the controller so both faces of the same write (the page
 * form and any future JSON caller) cannot drift:
 *   - asking needs a verified seeker (`user.canApply`, the same gate as applying),
 *   - replying additionally allows the listing's own landlord,
 *   - a hidden root hides its replies with it, because a conversation whose question is gone
 *     reads as an answer to nothing,
 *   - the body is trimmed and length-checked before SQL, and rendered escaped by the view.
 *
 * Names and roles are snapshotted at write time: account.users belongs to another service and a
 * question must keep reading correctly after its asker changes their display name or leaves.
 * Notices are best-effort — the post is already committed when the engine is asked — and go to
 * the landlord on a new question and to the question's author when somebody answers it.
 */
class ListingQaService {
  static LIMITS = { min: 2, max: 1200 };

  constructor({ qaRepo, notify = null, config, logger }) {
    this.qa = qaRepo;
    this.notify = notify;
    this.config = config;
    this.logger = logger ? logger.child('listing-qa') : null;
  }

  /** True when this member may answer on this listing: a verified seeker, or the owner. */
  static canReply(user, listing) {
    if (!user) return false;
    if (ListingQaService.isLandlord(user, listing)) return true;
    return Boolean(user.canApply);
  }

  static isLandlord(user, listing) {
    return Boolean(user && listing && user.id !== undefined && listing.landlordId !== undefined
      && String(user.id) === String(listing.landlordId));
  }

  /** A display name to store beside the words: a full name, or the role said plainly. */
  static nameOf(user, listing) {
    const name = String((user && user.fullName) || '').trim();
    if (name) return name;
    return ListingQaService.isLandlord(user, listing) ? 'The accommodation provider' : 'A resident';
  }

  /**
   * Which of the three `web.listing_questions.author_role` values this write carries.
   *
   * `staff` is an attribution, not a label: the column is what tells a reader that a person speaking with the
   * platform's own authority wrote these words, and brief §6 wants that statement still true years later. So it
   * is asked of the grant — `isStaff` on the account model every caller passes here, which is capability-folded —
   * rather than of the one word the row still carries, which survives a demotion and misses an administrator
   * whose account reads `manager` (#59). What can be stored does not change; only the question that picks it.
   */
  static roleOf(user, listing) {
    if (ListingQaService.isLandlord(user, listing)) return 'landlord';
    return user && user.isStaff ? 'staff' : 'seeker';
  }

  static cleanBody(raw) {
    return String(raw === undefined || raw === null ? '' : raw).replace(/\r\n/g, '\n').trim();
  }

  /**
   * The block a listing page draws: the folded threads, and what this visitor may do with them.
   * A read failure leaves the page standing with the block saying it could not be loaded —
   * a listing's price and photos must not disappear because its margin notes did.
   */
  async view(listing, user) {
    const canAsk = Boolean(user && user.canApply);
    const canReply = ListingQaService.canReply(user, listing);
    let rows;
    try {
      rows = await this.qa.visibleForListing(listing.id);
    } catch (err) {
      if (this.logger) this.logger.warn(`questions for listing ${listing.id} could not be read: ${err.message}`);
      return { available: false, threads: [], count: 0, canAsk, canReply, problem: err.message };
    }

    const roots = new Map();
    const threads = [];
    for (const row of rows) {
      if (row.parent_id === null || row.parent_id === undefined) {
        const thread = {
          id: Number(row.id),
          authorName: row.author_name || 'A resident',
          authorRole: row.author_role,
          body: row.body,
          createdAt: row.created_at,
          mine: Boolean(user && row.author_id !== null && String(row.author_id) === String(user.id)),
          replies: [],
        };
        roots.set(Number(row.id), thread);
        threads.push(thread);
      }
    }
    // A second pass, so a reply that sorts before its root (never in practice, but the order
    // belongs to the database) still lands where it belongs. A reply whose root is hidden is
    // dropped by the missing map entry.
    for (const row of rows) {
      if (row.parent_id === null || row.parent_id === undefined) continue;
      const root = roots.get(Number(row.parent_id));
      if (!root) continue;
      root.replies.push({
        id: Number(row.id),
        authorName: row.author_name || 'A resident',
        authorRole: row.author_role,
        body: row.body,
        createdAt: row.created_at,
        mine: Boolean(user && row.author_id !== null && String(row.author_id) === String(user.id)),
      });
    }

    return { available: true, threads, count: threads.length, canAsk, canReply, problem: null };
  }

  /** POST — a new root question. The caller's route has already required a signed-in member. */
  async ask({ listing, user, body }) {
    if (!user || !user.canApply) {
      throw HttpError.forbidden('Only verified seekers can ask a public question.', 'account_not_verified');
    }
    const text = ListingQaService.cleanBody(body);
    ListingQaService.assertBody(text);

    const post = await this.qa.insert({
      listingId: listing.id,
      parentId: null,
      authorId: user.id,
      authorName: ListingQaService.nameOf(user, listing),
      authorRole: 'seeker',
      body: text,
    });

    if (this.notify && listing.landlordId && String(listing.landlordId) !== String(user.id)) {
      await this.notify.send({
        recipient: listing.landlordId,
        kind: 'question.new',
        vars: {
          asker_name: ListingQaService.nameOf(user, listing),
          listing_title: listing.title,
          body: ListingQaService.clip(text),
        },
        link: `${this.config.portalUrl}/listings/${listing.id}/questions`,
      });
    }
    return post;
  }

  /** POST — an answer on a root question. */
  async reply({ listing, user, parentId, body }) {
    if (!ListingQaService.canReply(user, listing)) {
      throw HttpError.forbidden(
        user ? 'Only verified seekers and the landlord can answer on this listing.' : 'Log in to answer.',
        'account_not_verified',
      );
    }
    const root = await this.qa.find(listing.id, parentId);
    if (!root || root.status !== 'visible') throw HttpError.notFound('That question is no longer on this listing.');
    // One level: the box under a reply answers the question, it does not start a sub-thread.
    if (root.parent_id !== null && root.parent_id !== undefined) {
      throw HttpError.validation({ body: 'Reply to the question itself, not to another reply.' });
    }

    const text = ListingQaService.cleanBody(body);
    ListingQaService.assertBody(text);

    const post = await this.qa.insert({
      listingId: listing.id,
      parentId: root.id,
      authorId: user.id,
      authorName: ListingQaService.nameOf(user, listing),
      authorRole: ListingQaService.roleOf(user, listing),
      body: text,
    });

    // Tell the person who asked, once, unless they are the one answering. The notice links to
    // the thread on the public page, which is where an answer is read.
    if (this.notify && root.author_id !== null && root.author_id !== undefined
      && String(root.author_id) !== String(user.id)) {
      await this.notify.send({
        recipient: root.author_id,
        kind: 'question.reply',
        vars: {
          author_name: ListingQaService.nameOf(user, listing),
          listing_title: listing.title,
          body: ListingQaService.clip(text),
        },
        link: `${this.config.publicUrl}/listing/${listing.id}#q-${root.id}`,
      });
    }
    return post;
  }

  static assertBody(text) {
    if (text.length < ListingQaService.LIMITS.min) {
      throw HttpError.validation({ body: 'Write a little more — a question needs at least two characters.' });
    }
    if (text.length > ListingQaService.LIMITS.max) {
      throw HttpError.validation({ body: `Keep it under ${ListingQaService.LIMITS.max} characters.` });
    }
  }

  static clip(text, max = 160) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
  }
}

module.exports = ListingQaService;
