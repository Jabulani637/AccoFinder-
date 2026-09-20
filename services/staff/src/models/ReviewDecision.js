'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * ReviewDecision — the single validated input object of POST /api/review/:id.
 *
 * Rules (docs/CONTRACTS.md §5 + this portal's brief):
 *   decision  'approve' | 'reject' | 'takedown' | 'restore'
 *   reason    REQUIRED, min 10 characters, for the two decisions that hurt the landlord
 *             ('reject' and 'takedown' — they see the text in the portal);
 *             an optional note for 'approve' and 'restore'
 * Which listing status each decision is legal from is decided by the owner of the row
 * (portal's transition guard, §8.3), because this model cannot see the DB:
 *   approve: submitted|deactivated → live   reject: submitted → rejected
 *   takedown: live → deactivated            restore: deactivated → live
 */
class ReviewDecision {
  static DECISIONS = ['approve', 'reject', 'takedown', 'restore'];
  /** Decisions that take a listing off the marketplace, so the landlord gets a written why. */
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
   * @param {object} body parsed JSON body {decision, reason}
   * @param {object} reviewer signed-in staff user (account.users row)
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
      reason = decision === 'approve' ? 'Approved by staff review' : 'Restored by staff';
    }
    if (!reviewer || !reviewer.id) {
      throw new HttpError(401, 'unauthenticated', 'A staff session is required to review listings');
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

  /** True when the landlord must be given a written reason, i.e. it goes off the marketplace. */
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
