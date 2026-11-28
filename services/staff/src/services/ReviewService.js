'use strict';
const { HttpError } = require('../core/HttpError');
const { ReviewDecision } = require('../models/ReviewDecision');

/**
 * ReviewService — the business rules of moderation.
 *
 * Lifecycle (docs/ARCHITECTURE §4, docs/CONTRACTS.md §5):
 *   draft → live (the landlord's own Save & Post) → deactivated ⇄ live
 *   draft → submitted → live | rejected      (a listing staff added on a member's behalf)
 * Staff moderate wherever the listing stands: approve/reject a submitted row, take a live
 * row down with a reason, and put a deactivated row back. Portal guards the from-states (§8.3).
 *
 * Ownership split after the v2 split (§8.1/§8.3): the LISTING side of a decision
 * (status + listings.status_history + the market outbox) is written by portal, and
 * the STAFF side (staff.review_log + staff.events) is written here in one acco_staff
 * transaction. Two databases cannot share one COMMIT, so the order is deliberate:
 * the transition happens first, because a listing that moved without an audit row is
 * recoverable (status_history carries it) while an audit row for a listing that did
 * not move would be a lie. A failed audit write is logged at ERROR and reported.
 */
class ReviewService {
  /**
   * What staff may do to a listing where it currently stands. A landlord's own post goes
   * straight live (§5), so the submitted queue is no longer the only thing to moderate:
   * staff take a live listing down and put a taken-down one back, and both facts reach the
   * landlord because portal stores the reason and who did it.
   */
  static MODERATION = {
    submitted: ['approve', 'reject'],
    live: ['takedown'],
    deactivated: ['restore'],
  };

  static ACTION_META = {
    approve: { label: 'Approve → live', target: 'live', style: 'cf-btn-success', reason: 'optional' },
    reject: { label: 'Reject', target: 'rejected', style: 'cf-btn-danger', reason: 'required' },
    takedown: { label: 'Take down', target: 'deactivated', style: 'cf-btn-danger', reason: 'required' },
    restore: { label: 'Put back live', target: 'live', style: 'cf-btn-success', reason: 'optional' },
  };

  /** Decisions legal for a listing status, ready for the form. */
  static actionsFor(status) {
    return (ReviewService.MODERATION[String(status || '')] || []).map((decision) => ({
      decision,
      ...ReviewService.ACTION_META[decision],
      min_reason: ReviewService.REASON_MIN,
    }));
  }

  static REASON_MIN = 10;

  constructor({ market, reviews, identity, media, logger, notify = null, config = null }) {
    this.market = market;
    this.reviews = reviews;
    this.identity = identity;
    this.media = media;
    this.logger = logger;
    this.notify = notify;
    this.config = config;
  }

  /** Rows of the submitted queue (oldest change first), landlord names resolved. */
  async queue({ limit = 200 } = {}) {
    const { listings, total, source } = await this.market.list({ status: 'submitted', limit });
    const cards = await this.identity.users(listings.map((row) => row.landlord_id));
    return {
      source,
      total,
      rows: listings.map((row) => this.summarise(row, cards)),
    };
  }

  /** JSON shape for GET /api/review-queue (CONTRACTS §4 staff surface). */
  queueJson(result) {
    return result.rows.map((r) => ({
      id: r.id,
      title: r.title,
      status: r.status,
      type: r.type_name,
      category: r.category_name,
      city: r.city,
      rent_zar: r.rent_zar,
      period: r.period,
      landlord: r.landlord_name,
      landlord_id: r.landlord_id,
      photos: r.photo_count,
      submitted_at: r.submitted_at,
    }));
  }

  /** Full moderation snapshot of one listing (404 when the id does not exist). */
  async detail(id) {
    if (!ReviewDecision.isValidListingId(id)) throw HttpError.notFound('listing');
    const listing = await this.market.detail(id);
    if (!listing) throw HttpError.notFound('listing');

    const pastDecisions = await this.reviews.pastDecisions(id);
    const [cards, landlord] = await Promise.all([
      this.identity.users([
        listing.landlord_id,
        listing.taken_down_by,
        ...listing.history.map((h) => h.by_user_id),
        ...pastDecisions.map((d) => d.reviewer_id),
      ]),
      this.identity.user(listing.landlord_id),
    ]);

    const decisions = pastDecisions.map((row) => ({
      ...row,
      reviewer_name: IdentityName.of(cards, row.reviewer_id),
    }));
    const actions = ReviewService.actionsFor(listing.status);
    const takenDownBy = listing.taken_down_by
      ? IdentityName.of(cards, listing.taken_down_by)
      : '';

    return {
      listing: {
        ...this.summarise(listing, cards),
        description: listing.description,
        area_sqm: listing.area_sqm,
        min_lease_months: listing.min_lease_months,
        available_from: listing.available_from,
        available_to: listing.available_to,
        lat: listing.lat,
        lng: listing.lng,
        source: listing.source,
      },
      landlord: landlord ? {
        id: landlord.id,
        full_name: landlord.full_name,
        email: landlord.email,
        role: landlord.role,
        city: landlord.city,
        created_at: landlord.created_at,
        is_verified: landlord.is_verified,
        is_suspended: landlord.is_suspended,
      } : { id: listing.landlord_id || '—', full_name: IdentityName.of(cards, listing.landlord_id), email: '', role: '', city: '', created_at: null, is_verified: null, is_suspended: null },
      photos: (listing.photos || []).map((p) => ({ ...p, url: this.media.photo(p.url || p.path) })),
      amenities: listing.amenities || [],
      history: listing.history.map((h) => ({ ...h, by_user_name: IdentityName.of(cards, h.by_user_id) })),
      decisions,
      past_rejections: decisions.filter((d) => d.decision === 'reject' || d.decision === 'takedown'),
      is_reviewable: listing.status === 'submitted',
      actions,
      moderable: actions.length > 0,
      taken_down_by: listing.taken_down_by || null,
      taken_down_by_name: takenDownBy,
      source: listing.source || 'unknown',
    };
  }

  /**
   * Audit feed (GET /audit) — staff.review_log newest first, with reviewer and
   * landlord names resolved over HTTP instead of a cross-schema join.
   */
  async auditFeed({ limit = 50, page = 1 } = {}) {
    const perPage = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
    const current = Math.max(parseInt(page, 10) || 1, 1);
    const offset = (current - 1) * perPage;
    const [rows, total] = await Promise.all([
      this.reviews.feed({ limit: perPage, offset }),
      this.reviews.feedCount({}),
    ]);
    const ids = [];
    for (const row of rows) ids.push(row.reviewer_id, row.snapshot_landlord_id);
    const cards = await this.identity.users(ids);
    return {
      rows: rows.map((row) => ({
        ...row,
        reviewer_name: IdentityName.of(cards, row.reviewer_id),
        landlord_name: IdentityName.of(cards, row.snapshot_landlord_id),
      })),
      total,
      page: current,
      pages: Math.max(1, Math.ceil(total / perPage)),
    };
  }

  /**
   * Approve or reject.
   * @returns {Promise<object>} what moved, where the history rows landed, who did it
   */
  async decide({ listingId, body, reviewer }) {
    const decision = ReviewDecision.fromRequest({ listingId, body, reviewer });

    // 1. the state change, in the owner of the listing (portal, or the transitional
    //    source while §8.1/§8.3 are pending) — guarded, transactional there.
    const moved = await this.market.transition(decision.listingId, {
      to: decision.toStatus,
      reason: decision.reason,
      by: decision.reviewerId,
    });

    // The listing has already moved and that cannot be undone from here, so the snapshot has to be
    // right: a reply that omitted `landlord_id` used to write an audit row with nobody in it and
    // skip the owner's notice without a word. Ask portal once for the row it just changed.
    let snapshot = this.snapshotOf(moved.snapshot || moved.before || {}, decision, moved);
    if (!snapshot.landlord_id) {
      try {
        const fetched = await this.market.detail(decision.listingId);
        if (fetched) snapshot = this.snapshotOf(fetched, decision, moved);
      } catch (err) {
        this.logger.warn(
          `listing ${decision.listingId}: the transition reply carried no landlord_id and the detail read failed: ${err.message}`
        );
      }
    }

    // 2. staff's own audit trail + outbox, one acco_staff transaction. The decision's timestamp is
    //    fixed once, so every retry below is the SAME write: a transient failure after the commit is
    //    a replay (`review_log_once_idx` keys it), never a second verdict or a second event.
    const decidedAt = new Date().toISOString();
    let recorded = { log: null, event: null, replay: false };
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        recorded = await this.reviews.recordDecision({
          listingId: decision.listingId,
          reviewerId: decision.reviewerId,
          decision: decision.decision,
          reason: decision.reason,
          snapshot,
          at: decidedAt,
          event: {
            type: 'listing.status.changed',
            actor: `staff:${decision.reviewerId}`,
            payload: {
              listing_id: Number(decision.listingId),
              from: moved.from,
              to: decision.toStatus,
              by: Number(decision.reviewerId),
              reason: decision.reason,
              title: snapshot.title,
            },
          },
        });
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, attempt === 1 ? 150 : 400));
      }
    }
    if (lastError) {
      this.logger.error(
        `review_log write FAILED after listing ${decision.listingId} moved to ${decision.toStatus} `
        + `(3 attempts): ${lastError.message}`
      );
      throw HttpError.badGateway(
        `Listing ${decision.listingId} moved to ${decision.toStatus}, but the staff audit row could not be written`,
        { code: 'audit_write_failed', detail: lastError.message }
      );
    }

    this.logger.info(
      `review ${decision.decision} listing=${decision.listingId} by=${decision.reviewerId} `
      + `status=${moved.from}->${decision.toStatus} source=${moved.source} `
      + `staff_event=${recorded.event ? recorded.event.id : `replay:${recorded.log.id}`}`
    );

    if (!snapshot.landlord_id) {
      this.logger.error(
        `review ${decision.decision} listing=${decision.listingId}: audit row ${recorded.log.id} was written, `
        + 'but neither the transition reply nor a detail read named the landlord — the owner was not notified'
      );
      throw HttpError.badGateway(
        `Listing ${decision.listingId} moved to ${decision.toStatus}, but no landlord could be identified, so the owner was not notified`,
        { code: 'audit_snapshot_incomplete', review_log_id: String(recorded.log.id) }
      );
    }

    // 3. §6: the owner hears about it from the engine, in their portal, not from us.
    const notice = this.notify && snapshot.landlord_id && await this.notify.send({
      recipient: snapshot.landlord_id,
      kind: 'listing.status',
      vars: { listing_title: snapshot.title, status: decision.toStatus, reason: decision.reason },
      link: `${(this.config && this.config.marketUrl) || ''}/listings`,
    });

    return {
      listing_id: decision.listingId,
      from_status: moved.from,
      status: decision.toStatus,
      decision: decision.decision,
      reason: decision.reason,
      reviewed_at: recorded.log.at,
      review_log_id: String(recorded.log.id),
      status_history_id: moved.history ? String(moved.history.id) : null,
      market_event_id: moved.event ? String(moved.event.id) : null,
      staff_event_id: String(recorded.event.id),
      decision_source: moved.source,
      title: snapshot.title,
      notified: !!(notice && notice.ok),
    };
  }

  /** The pre-change listing row, reduced to what a moderator wants to re-read. */
  snapshotOf(before, decision, moved) {
    const pick = (row) => ({
      id: row.id === undefined || row.id === null ? decision.listingId : String(row.id),
      title: String(row.title || ''),
      status: String(row.status || decision.toStatus),
      city: String(row.city || ''),
      rent_zar: row.rent_zar === undefined || row.rent_zar === null ? null : String(row.rent_zar),
      landlord_id: row.landlord_id === undefined || row.landlord_id === null ? null : String(row.landlord_id),
      updated_at: row.updated_at || null,
    });
    const base = pick(before || {});
    return {
      ...base,
      id: base.id || decision.listingId,
      status: moved.from || base.status,
      decided_by: decision.reviewerId,
      decision: decision.decision,
    };
  }

  /** Enrich a queue/detail row with display fields (photo URL, taxonomy label). */
  summarise(row, cards = null) {
    const landlordId = row.landlord_id;
    const card = cards && cards.get ? cards.get(String(landlordId || '')) : null;
    return {
      ...row,
      submitted_at: row.submitted_at || row.updated_at,
      type_label: row.type_name || 'Uncategorised',
      category_name: row.category_name || '—',
      cover_url: this.media.photo(row.cover_url || row.cover_path),
      landlord_name: card ? card.full_name : (landlordId ? `User #${landlordId}` : '—'),
      landlord_email: card && card.email ? card.email : '',
      landlord_role: card ? card.role : '',
    };
  }
}

/** Small helper so the name fallback lives in one place. */
class IdentityName {
  static of(cards, id) {
    if (!id) return '—';
    const card = cards && cards.get ? cards.get(String(id)) : null;
    if (!card) return `User #${id}`;
    return card.full_name || `User #${id}`;
  }
}

module.exports = { ReviewService };
