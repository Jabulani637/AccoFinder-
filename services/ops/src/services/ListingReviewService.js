'use strict';
const { HttpError } = require('../core/HttpError');
const { Grants } = require('../core/Grants');
const { ReviewDecision } = require('../models/ReviewDecision');

/**
 * ListingReviewService — listing moderation, moved from `services/staff/src/services/ReviewService.js`
 * onto the console that is becoming the platform's administration desk (§8). This is a port: the vocabulary,
 * the audit row, the mail and the order of the two writes are staff's, not a new opinion about moderation.
 *
 * Lifecycle (docs/ARCHITECTURE §4, docs/CONTRACTS.md §5):
 *   draft → live (the landlord's own Save & Post) → deactivated ⇄ live
 *   draft → submitted → live | rejected      (a listing added on a member's behalf)
 * A moderator may act wherever the listing stands: approve/reject a submitted row, take a live row down with a
 * reason, and put a deactivated row back. Portal guards the from-states (§8.3).
 *
 * Ownership split after the v2 split (§8.1/§8.3): the LISTING side of a decision (status + listings.status_history
 * + the market outbox) is written by portal over HTTP, and the moderation side (staff.review_log + staff.events)
 * is written here in one transaction. Two schemas cannot share one COMMIT, so the order is deliberate: the
 * transition happens first, because a listing that moved without an audit row is recoverable (status_history
 * carries it) while an audit row for a listing that did not move would be a lie. A failed audit write is logged
 * at ERROR and reported as 502.
 *
 * Tiers (core/SessionAuth.js): reads are the back-office register, writes are the administrator tier — the split
 * staff carried as `requireStaffApi` / `requireAdminApi`, kept rather than flattened into "anybody on ops".
 * Checked here as well as in the route, because a queue of other people's listings must not depend on one
 * registration line being typed correctly, and that is how ApplicationQueueService and SupportService already do
 * it on this host.
 */
class ListingReviewService {
  /**
   * What a moderator may do to a listing where it currently stands. A landlord's own post goes straight live
   * (§5), so the submitted queue is not the only thing to moderate: a live listing can be taken down and a taken
   * down one put back, and both facts reach the landlord because portal stores the reason and who did it.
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

  static REASON_MIN = 10;

  /** The queue's filters. `submitted` is the moderation queue; the rest make an already-decided row reachable. */
  static STATUSES = ['submitted', 'draft', 'live', 'rejected', 'deactivated'];
  static PER_PAGE = 200;
  static MAX_PER_PAGE = 500;

  /**
   * @param {object} deps
   * @param {import('../repositories/ReviewRepo').ReviewRepo} deps.reviews  staff.review_log / staff.events
   * @param {import('../core/PortalClient').PortalClient} deps.portal      the listing reads and the transition
   * @param {import('../core/IdentityClient').IdentityClient} deps.identity reviewer + landlord names
   * @param {import('../core/NotifyClient').NotifyClient} [deps.notify]    §6 member-facing notice
   * @param {object} deps.config
   * @param {object} deps.logger
   */
  constructor({ reviews, portal, identity, notify = null, config = null, logger = null }) {
    this.reviews = reviews;
    this.portal = portal;
    this.identity = identity;
    this.notify = notify;
    this.config = config;
    this.logger = logger || { info() {}, warn() {}, error() {}, debug() {} };
  }

  // -------------------------------------------------------------------- tiers

  /**
   * The two doors, asked of `core/Grants.js` rather than re-derived here (#59): the same module the three
   * `SessionAuth` guards use, so a route registration and this re-check cannot drift into different policies —
   * and the one place that knows what to do with a payload that states grants but states none of yours.
   */
  assertBoard(user) {
    // The same two answers core/SessionAuth.js gives behind these doors: no session is a 401, a session of the
    // wrong tier is a 403. A queue of other people's listings is not something an anonymous caller walks into.
    if (!user || !user.id) throw HttpError.unauthorized('Sign in with an AccoFinder account');
    if (!Grants.board(user, this.config)) {
      throw HttpError.forbidden('The listing queue is for platform staff');
    }
  }

  assertAdministrator(user) {
    if (!user || !user.id) throw HttpError.unauthorized('Sign in with an AccoFinder account');
    if (!Grants.administrator(user, this.config)) {
      throw HttpError.forbidden('Only an AccoFinder administrator can decide a listing');
    }
  }

  /** Decisions legal for a listing status, ready for the form. */
  static actionsFor(status) {
    return (ListingReviewService.MODERATION[String(status || '')] || []).map((decision) => ({
      decision,
      ...ListingReviewService.ACTION_META[decision],
      min_reason: ListingReviewService.REASON_MIN,
    }));
  }

  // -------------------------------------------------------------------- reads

  /**
   * The queue. Staff rendered one unfiltered page of `submitted` rows (200 deep) and the JSON twin took only
   * `limit`; the same four filters portal's §8.1 endpoint already accepts — status, q, page, limit — are read
   * from the query here so a filtered view survives being linked to, reloaded and shared, and the values that
   * were applied come back with the rows for the view's links.
   *
   * Oldest change first is not a local choice: portal orders `status=submitted` fifo and everything else by
   * recency (services/portal/src/controllers/InternalController.js:35-45).
   *
   * @param {object} user signed-in back-office account
   * @param {object} query req.query
   */
  async queue(user, query = {}) {
    this.assertBoard(user);
    const filters = this.normalise(query);
    const { listings, total, source } = await this.portal.list(filters);
    const cards = await this.identity.users(listings.map((row) => row.landlord_id));
    const rows = listings.map((row) => this.summarise(row, cards));
    const pages = Math.max(1, Math.ceil(Number(total || 0) / filters.limit));
    return {
      source,
      total: Number(total || 0) || rows.length,
      rows,
      ...filters,
      page: Math.min(filters.page, pages),
      pages,
      hasOlder: filters.page < pages,
    };
  }

  /** Query → the four filters, clamped the way staff clamped them. */
  normalise(query = {}) {
    const rawStatus = String(query.status || '').trim().toLowerCase();
    const perPage = Math.min(Math.max(parseInt(query.limit, 10) || ListingReviewService.PER_PAGE, 1),
      ListingReviewService.MAX_PER_PAGE);
    return {
      status: ListingReviewService.STATUSES.includes(rawStatus) ? rawStatus : 'submitted',
      q: String(query.q || '').trim().slice(0, 120),
      page: Math.max(1, parseInt(query.page, 10) || 1),
      limit: perPage,
    };
  }

  /** JSON shape for GET /api/review-queue (CONTRACTS §4's moderation surface). */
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
  async detail(user, id) {
    this.assertBoard(user);
    if (!ReviewDecision.isValidListingId(id)) throw HttpError.notFound('listing');
    const listing = await this.portal.detail(id);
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
    const actions = ListingReviewService.actionsFor(listing.status);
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
      } : {
        id: listing.landlord_id || '—',
        full_name: IdentityName.of(cards, listing.landlord_id),
        email: '', role: '', city: '', created_at: null, is_verified: null, is_suspended: null,
      },
      photos: (listing.photos || []).map((p) => ({ ...p, url: this.photo(p.url || p.path) })),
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

  // ------------------------------------------------------------------- writes

  /**
   * Approve, reject, take down or put back.
   * @param {object} user the acting administrator — never the property owner (requirement: attribution)
   * @returns {Promise<object>} what moved, where the history rows landed, who did it
   */
  async decide(user, listingId, body = {}) {
    this.assertAdministrator(user);
    const decision = ReviewDecision.fromRequest({ listingId, body, reviewer: user });

    // 1. the state change, in the owner of the listing — guarded, transactional there.
    const moved = await this.portal.transition(decision.listingId, {
      to: decision.toStatus,
      reason: decision.reason,
      by: decision.reviewerId,
    });

    // The listing has already moved and that cannot be undone from here, so the snapshot has to be right: a reply
    // that omitted `landlord_id` used to write an audit row with nobody in it and skip the owner's notice without
    // a word. Ask portal once for the row it just changed.
    let snapshot = this.snapshotOf(moved.snapshot || moved.before || {}, decision, moved);
    if (!snapshot.landlord_id) {
      try {
        const fetched = await this.portal.detail(decision.listingId);
        if (fetched) snapshot = this.snapshotOf(fetched, decision, moved);
      } catch (err) {
        this.logger.warn(
          `listing ${decision.listingId}: the transition reply carried no landlord_id and the detail read failed: ${err.message}`
        );
      }
    }

    // 2. the audit trail + outbox, one transaction. The decision's timestamp is fixed once, so every retry below
    //    is the SAME write: a transient failure after the commit is a replay (`review_log_once_idx` keys it),
    //    never a second verdict or a second event.
    const decidedAt = new Date().toISOString();
    let recorded = { log: null, event: null, replay: false };
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        // eslint-disable-next-line no-await-in-loop
        recorded = await this.reviews.recordDecision({
          listingId: decision.listingId,
          reviewerId: decision.reviewerId,
          decision: decision.decision,
          reason: decision.reason,
          snapshot,
          at: decidedAt,
          event: {
            type: 'listing.status.changed',
            // The `staff:` prefix is what staff.events already carries and what anything tailing it parses; the
            // person is identified by the number after it, and the same number is review_log.reviewer_id.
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
        `Listing ${decision.listingId} moved to ${decision.toStatus}, but the audit row could not be written`,
        { code: 'audit_write_failed', detail: lastError.message }
      );
    }

    this.logger.info(
      `review ${decision.decision} listing=${decision.listingId} by=${decision.reviewerId} `
      + `status=${moved.from}->${decision.toStatus} source=${moved.source} `
      + `staff_event=${recorded.event ? recorded.event.id : `replay:${recorded.log ? recorded.log.id : 'unknown'}`}`
    );

    if (!snapshot.landlord_id) {
      this.logger.error(
        `review ${decision.decision} listing=${decision.listingId}: audit row ${recorded.log && recorded.log.id} was written, `
        + 'but neither the transition reply nor a detail read named the landlord — the owner was not notified'
      );
      throw HttpError.badGateway(
        `Listing ${decision.listingId} moved to ${decision.toStatus}, but no landlord could be identified, so the owner was not notified`,
        { code: 'audit_snapshot_incomplete', review_log_id: String(recorded.log ? recorded.log.id : '') }
      );
    }

    // 3. §6: the owner hears about it from the engine, in their portal, not from us.
    const notice = this.notify && snapshot.landlord_id && await this.notify.send({
      recipient: snapshot.landlord_id,
      kind: 'listing.status',
      vars: { listing_title: snapshot.title, status: decision.toStatus, reason: decision.reason },
      link: `${(this.config && (this.config.portalUrl || this.config.marketUrl)) || ''}/listings`,
    });

    return {
      listing_id: decision.listingId,
      from_status: moved.from,
      status: decision.toStatus,
      decision: decision.decision,
      reason: decision.reason,
      reviewed_at: recorded.log ? recorded.log.at : decidedAt,
      review_log_id: String(recorded.log ? recorded.log.id : ''),
      // A replay commits no second event row (that is the point of review_log_once_idx), so the honest answer is
      // null. staff's version read `recorded.event.id` here and turned a replayed write into a 500 on top of an
      // audit row that had succeeded.
      staff_event_id: recorded.event ? String(recorded.event.id) : null,
      replay: Boolean(recorded.replay),
      status_history_id: moved.history ? String(moved.history.id) : null,
      market_event_id: moved.event ? String(moved.event.id) : null,
      decision_source: moved.source,
      title: snapshot.title,
      decided_by: decision.reviewerId,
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
      // The reviewer, on the row, next to the listing's own owner — the two must never be confused.
      decided_by: decision.reviewerId,
      decision: decision.decision,
    };
  }

  /** Enrich a queue/detail row with display fields (photo URL, taxonomy label, provider name). */
  summarise(row, cards = null) {
    const landlordId = row.landlord_id;
    const card = cards && cards.get ? cards.get(String(landlordId || '')) : null;
    return {
      ...row,
      submitted_at: row.submitted_at || row.updated_at,
      type_label: row.type_name || 'Uncategorised',
      category_name: row.category_name || '—',
      cover_url: this.photo(row.cover_url || row.cover_path),
      landlord_name: card ? card.full_name : (landlordId ? `User #${landlordId}` : '—'),
      landlord_email: card && card.email ? card.email : '',
      landlord_role: card ? card.role : '',
    };
  }

  /** Media rule ported with the surface: portal serves the files (§7), so a path is hung off its origin. */
  photo(value) {
    if (this.portal && typeof this.portal.photo === 'function') return this.portal.photo(value);
    return String(value || '');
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

module.exports = { ListingReviewService };
