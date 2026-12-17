'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * ReviewDecision — the single validated input object of a moderation decision, ported unchanged from
 * `services/staff/src/models/ReviewDecision.js`.
 *
 * Rules (docs/CONTRACTS.md §5 + the moderation brief), and they are the same words the portal desk shows the
 * accommodation provider, so none of them may drift here:
 *   decision  'approve' | 'reject' | 'takedown' | 'restore'
 *   reason    REQUIRED, min 10 characters, for the two decisions that hurt the provider
 *             ('reject' and 'takedown' — they read the text in their portal);
 *             an optional note for 'approve' and 'restore'
 * Which listing status each decision is legal from is decided by the owner of the row (portal's transition
 * guard, §8.3), because this model cannot see the DB:
 *   approve: submitted|deactivated → live   reject: submitted → rejected
 *   takedown: live → deactivated            restore: deactivated → live
 *
 * The only line that changed in the move is the 401's sentence: this console's reviewer is an administrator
 * behind `requireAdminApi`, not a staff session on another host. Code, status and every reason default stay
 * identical, because they are what lands in staff.review_log and in the mail.
 */
class ReviewDecision {
  static DECISIONS = ['approve', 'reject', 'takedown', 'restore'];
  /** Decisions that take a listing off the marketplace, so the provider gets a written why. */
  static REASON_REQUIRED = ['reject', 'takedown'];
  static MIN_REASON = 10;
  static MAX_REASON = 2000;

  constructor({ listingId, decision, reason = '', reviewerId }) {
    this.listingId = listingId;
    this.decision = decision;
    this.reason = reason;
    this.reviewerId = reviewerId;
  }

  /**
   * @param {number|string} listingId path param
   * @param {object} body parsed body {decision, reason}
   * @param {object} reviewer the signed-in administrator (account.users row)
   */
  static fromRequest({ listingId, body = {}, reviewer }) {
    const parsedId = ReviewDecision.parseListingId(listingId);
    const decision = String(body.decision || '').trim().toLowerCase();
    if (!ReviewDecision.DECISIONS.includes(decision)) {
      throw HttpError.badRequest('invalid_decision', `decision must be one of ${ReviewDecision.DECISIONS.join(', ')}`);
    }
    let reason = body.reason === undefined || body.reason === null ? '' : String(body.reason).trim();
    if (reason.length > ReviewDecision.MAX_REASON) {
      throw HttpError.badRequest('reason_too_long', `reason must be at most ${ReviewDecision.MAX_REASON} characters`);
    }
    if (ReviewDecision.REASON_REQUIRED.includes(decision)) {
      const word = decision === 'reject' ? 'rejection' : 'take-down';
      if (!reason) {
        throw HttpError.badRequest('reason_required', `A ${word} reason is required — the landlord sees it in the portal`);
      }
      if (reason.length < ReviewDecision.MIN_REASON) {
        throw HttpError.badRequest('reason_too_short', `A ${word} reason must be at least ${ReviewDecision.MIN_REASON} characters`);
      }
    } else if (!reason) {
      // These two strings are what the provider reads in their listing and in the mail, so they move verbatim.
      reason = decision === 'approve' ? 'Approved by staff review' : 'Restored by staff';
    }
    if (!reviewer || !reviewer.id) {
      throw new HttpError(401, 'unauthenticated', 'An administrator session is required to review listings');
    }
    return new ReviewDecision({ listingId: parsedId, decision, reason, reviewerId: reviewer.id });
  }

  static parseListingId(value) {
    const asString = String(value || '').trim();
    if (!/^\d{1,18}$/.test(asString) || Number(asString) < 1) {
      throw HttpError.badRequest('invalid_listing_id', 'listing_id must be a positive integer');
    }
    return asString;
  }

  static isValidListingId(value) {
    try {
      ReviewDecision.parseListingId(value);
      return true;
    } catch (e) {
      return false;
    }
  }

  /** Where this decision puts the listing, in listings.listing.status. */
  static TARGETS = {
    approve: 'live',
    reject: 'rejected',
    takedown: 'deactivated',
    restore: 'live',
  };

  get isApproval() { return this.decision === 'approve' || this.decision === 'restore'; }

  /** True when the provider must be given a written reason, i.e. it goes off the marketplace. */
  get needsReason() { return ReviewDecision.REASON_REQUIRED.includes(this.decision); }

  /** listings.status target for this decision. */
  get toStatus() { return ReviewDecision.TARGETS[this.decision]; }

  /** listings.listing.reject_reason value (only rejections carry one). */
  get rejectReason() { return this.isApproval ? null : this.reason; }

  toJSON() {
    return { listing_id: this.listingId, decision: this.decision, reason: this.reason };
  }
}

module.exports = { ReviewDecision };
