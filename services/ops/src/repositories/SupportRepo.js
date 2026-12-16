'use strict';

/**
 * SupportRepo — the platform's support desk (support.ticket/interaction/follow_up).
 *
 * This is services/ops' view of the same tables services/portal writes. The portal's queries are
 * hard-scoped by `created_by = requester`; these are the staff side: the whole queue, the thread
 * including internal notes, and the dated follow-ups. No requester personal data is stored here —
 * names and emails come from the identity API in SupportService, and the property/listing counts
 * are reads of listings.* that already exist.
 */
class SupportRepo {
  static CATEGORIES = [
    'account', 'listing_verification', 'billing', 'marketing', 'technical', 'complaint', 'other',
  ];

  static CATEGORY_WORDS = {
    account: 'Account & sign-in',
    listing_verification: 'Listing verification',
    billing: 'Billing & subscription',
    marketing: 'Marketing & visibility',
    technical: 'Technical problem',
    complaint: 'Complaint about the platform',
    other: 'Something else',
  };

  static PRIORITIES = ['low', 'normal', 'high', 'urgent'];
  static STATUSES = ['open', 'in_progress', 'waiting', 'resolved', 'closed'];
  static OPEN_STATUSES = ['open', 'in_progress', 'waiting'];

  constructor({ db }) {
    this.db = db;
  }

  // ------------------------------------------------------------------ queue

  queue({ status = 'active', priority = '', category = '', assigned = '', q = '', limit = 100, actorId = null } = {}) {
    const params = [];
    const where = [];
    if (status === 'active') {
      where.push(`t.status IN ('open','in_progress','waiting')`);
    } else if (status && status !== 'all') {
      params.push(status);
      where.push(`t.status = $${params.length}`);
    }
    if (priority) { params.push(priority); where.push(`t.priority = $${params.length}`); }
    if (category) { params.push(category); where.push(`t.category = $${params.length}`); }
    if (assigned === 'unassigned') where.push('t.assigned_to IS NULL');
    if (assigned === 'me' && actorId) { params.push(actorId); where.push(`t.assigned_to = $${params.length}`); }
    const needle = String(q || '').trim();
    if (needle) {
      params.push(`%${needle}%`);
      where.push(`(t.subject ILIKE $${params.length} OR t.ref ILIKE $${params.length})`);
    }
    params.push(Math.min(Math.max(Number(limit) || 100, 1), 200));

    return this.db.all(`
      SELECT t.*, p.name AS property_name,
             last.body AS last_preview, last.author_role AS last_author, last.created_at AS last_at,
             (SELECT count(*)::int FROM support.interaction i
               WHERE i.ticket_id = t.id AND i.visibility = 'public') AS message_count,
             (SELECT count(*)::int FROM support.follow_up f
               WHERE f.ticket_id = t.id AND f.done_at IS NULL) AS open_follow_ups
        FROM support.ticket t
        LEFT JOIN listings.property p ON p.id = t.property_id
        LEFT JOIN LATERAL (
          SELECT i.body, i.author_role, i.created_at
            FROM support.interaction i
           WHERE i.ticket_id = t.id AND i.visibility = 'public'
           ORDER BY i.created_at DESC, i.id DESC
           LIMIT 1
        ) last ON true
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY CASE t.status WHEN 'open' THEN 0 WHEN 'in_progress' THEN 1 WHEN 'waiting' THEN 2
                              WHEN 'resolved' THEN 3 ELSE 4 END,
                CASE t.priority WHEN 'urgent' THEN 0 WHEN 'high' THEN 1
                                WHEN 'normal' THEN 2 ELSE 3 END,
                t.updated_at DESC
       LIMIT $${params.length}`, params);
  }

  counts() {
    return this.db.one(`
      SELECT count(*) FILTER (WHERE status IN ('open','in_progress','waiting'))::int AS active,
             count(*) FILTER (WHERE status = 'open')::int AS open,
             count(*) FILTER (WHERE status IN ('open','in_progress','waiting')
                                AND assigned_to IS NULL)::int AS unassigned,
             count(*) FILTER (WHERE status IN ('open','in_progress','waiting')
                                AND due_at IS NOT NULL AND due_at < now())::int AS overdue,
             count(*) FILTER (WHERE status IN ('open','in_progress','waiting')
                                AND last_reply_by = 'requester')::int AS awaiting_staff,
             count(*) FILTER (WHERE status = 'waiting')::int AS waiting,
             count(*) FILTER (WHERE status IN ('resolved','closed')
                                AND updated_at > now() - interval '7 days')::int AS settled_week,
             count(*) FILTER (WHERE EXISTS (
                 SELECT 1 FROM support.follow_up f
                  WHERE f.ticket_id = support.ticket.id AND f.done_at IS NULL
                    AND f.due_on <= CURRENT_DATE))::int AS follow_ups_due
        FROM support.ticket`);
  }

  /** The oldest first-answer promise that has already passed, for the queue banner. */
  oldestOverdue() {
    return this.db.one(`
      SELECT ref, due_at FROM support.ticket
       WHERE status IN ('open','in_progress','waiting') AND due_at IS NOT NULL AND due_at < now()
       ORDER BY due_at LIMIT 1`);
  }

  // ---------------------------------------------------------------- a ticket

  find(ticketId) {
    return this.db.one(`
      SELECT t.*, p.name AS property_name, p.city AS property_city
        FROM support.ticket t
        LEFT JOIN listings.property p ON p.id = t.property_id
       WHERE t.id = $1`, [ticketId]);
  }

  interactions(ticketId) {
    return this.db.all(`
      SELECT i.*, u.email AS author_email
        FROM support.interaction i
        LEFT JOIN account.users u ON u.id = i.author_id
       WHERE i.ticket_id = $1
       ORDER BY i.created_at, i.id`, [ticketId]);
  }

  followUps(ticketId) {
    return this.db.all(`
      SELECT f.*, fa.email AS assignee_email
        FROM support.follow_up f
        LEFT JOIN account.users fa ON fa.id = f.assigned_to
       WHERE f.ticket_id = $1
       ORDER BY f.done_at NULLS FIRST, f.due_on`, [ticketId]);
  }

  addInteraction(ticketId, { kind, direction, authorId, authorRole = 'staff', body = '', visibility = 'public', metadata = {} }) {
    return this.db.one(`
      INSERT INTO support.interaction
        (ticket_id, kind, direction, author_id, author_role, body, visibility, metadata)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
      RETURNING *`,
    [ticketId, kind, direction, authorId, authorRole, body, visibility, JSON.stringify(metadata || {})]);
  }

  setStatus(ticketId, status) {
    return this.db.one(`
      UPDATE support.ticket
         SET status = $2,
             resolved_at = CASE WHEN $2 = 'resolved' THEN COALESCE(resolved_at, now()) ELSE resolved_at END,
             closed_at = CASE WHEN $2 = 'closed' THEN COALESCE(closed_at, now())
                              WHEN $2 IN ('open','in_progress','waiting') THEN NULL
                              ELSE closed_at END,
             updated_at = now()
       WHERE id = $1
       RETURNING *`, [ticketId, status]);
  }

  assign(ticketId, userId) {
    return this.db.one(
      'UPDATE support.ticket SET assigned_to = $2, updated_at = now() WHERE id = $1 RETURNING *',
      [ticketId, userId],
    );
  }

  setPriority(ticketId, priority) {
    return this.db.one(`
      UPDATE support.ticket
         SET priority = $2,
             due_at = CASE WHEN due_at IS NULL
                           THEN created_at + make_interval(hours =>
                             CASE $2 WHEN 'urgent' THEN 4 WHEN 'high' THEN 24
                                     WHEN 'low' THEN 168 ELSE 72 END)
                           ELSE due_at END,
             updated_at = now()
       WHERE id = $1
       RETURNING *`, [ticketId, priority]);
  }

  /** Stamp the staff side of the conversation. Used by reply/note/call so "who spoke last" is true. */
  stampStaffReply(ticketId) {
    return this.db.one(`
      UPDATE support.ticket
         SET last_reply_at = now(), last_reply_by = 'staff', updated_at = now()
       WHERE id = $1 AND status <> 'closed'
       RETURNING *`, [ticketId]);
  }

  // -------------------------------------------------------------- follow-ups

  createFollowUp(ticketId, { dueOn, note = '', assignedTo = null, createdBy = null }) {
    return this.db.one(`
      INSERT INTO support.follow_up (ticket_id, due_on, note, assigned_to, created_by)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING *`, [ticketId, dueOn, note, assignedTo, createdBy]);
  }

  completeFollowUp(ticketId, followUpId) {
    return this.db.one(`
      UPDATE support.follow_up SET done_at = now()
       WHERE id = $1 AND ticket_id = $2 RETURNING *`, [followUpId, ticketId]);
  }

  reopenFollowUp(ticketId, followUpId) {
    return this.db.one(`
      UPDATE support.follow_up SET done_at = NULL
       WHERE id = $1 AND ticket_id = $2 RETURNING *`, [followUpId, ticketId]);
  }

  // ------------------------------------------------------- customer 360 reads

  customerTickets(userId, { exceptId = null, limit = 10 } = {}) {
    return this.db.all(`
      SELECT id, ref, subject, category, status, priority, created_at, updated_at
        FROM support.ticket
       WHERE created_by = $1 ${exceptId ? 'AND id <> $3' : ''}
       ORDER BY created_at DESC
       LIMIT $2`, exceptId ? [userId, limit, exceptId] : [userId, limit]);
  }

  customerProperties(userId, { limit = 20 } = {}) {
    return this.db.all(`
      SELECT p.id, p.name, p.city,
             (SELECT count(*)::int FROM listings.listing l WHERE l.property_id = p.id) AS units,
             (SELECT count(*)::int FROM listings.listing l
               WHERE l.property_id = p.id AND l.status = 'live') AS live_units
        FROM listings.property p
       WHERE p.landlord_id = $1
       ORDER BY p.name
       LIMIT $2`, [userId, limit]);
  }

  customerApplicationCounts(userId) {
    return this.db.one(`
      SELECT count(*)::int AS total,
             count(*) FILTER (WHERE a.status = 'pending')::int AS pending,
             count(*) FILTER (WHERE a.status = 'accepted')::int AS accepted
        FROM applications.application a
        JOIN listings.listing l ON l.id = a.listing_id
       WHERE l.landlord_id = $1`, [userId]);
  }
}

module.exports = { SupportRepo };
