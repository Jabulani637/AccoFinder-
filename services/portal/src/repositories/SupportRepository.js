'use strict';

/**
 * SupportRepository — the landlord's side of support.* (schema: support.ticket/interaction/follow_up).
 *
 * Every read is scoped by `created_by = $requester`, so a guessed ticket id answers 404 exactly
 * like somebody else's ticket would. The desk's own queries live in services/ops; this file only
 * ever writes the requester's half of a thread.
 */
class SupportRepository {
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

  /** Hours a first answer is promised, by priority — the desk's due_at is set from this. */
  static SLA_HOURS = { urgent: 4, high: 24, normal: 72, low: 168 };

  constructor(db) {
    this.db = db;
  }

  create(userId, requesterRole, { propertyId = null, category, subject, body, priority = 'normal', channel = 'portal' }) {
    return this.db.one(`
      INSERT INTO support.ticket
        (created_by, requester_role, property_id, category, subject, body, priority, channel, due_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8,
              now() + make_interval(hours => $9))
      RETURNING *`,
    [userId, requesterRole, propertyId, category, subject, body, priority, channel,
      SupportRepository.SLA_HOURS[priority] || SupportRepository.SLA_HOURS.normal]);
  }

  listForRequester(userId, { status = null, limit = 100 } = {}) {
    const params = [userId];
    let where = 't.created_by = $1';
    if (status === 'open') {
      where += ` AND t.status IN ('open','in_progress','waiting')`;
    } else if (status) {
      params.push(status);
      where += ` AND t.status = $${params.length}`;
    }
    params.push(Math.min(Math.max(Number(limit) || 100, 1), 200));
    return this.db.all(`
      SELECT t.*, p.name AS property_name,
             last.body AS last_preview, last.author_role AS last_author, last.created_at AS last_at,
             (SELECT count(*)::int FROM support.interaction i
               WHERE i.ticket_id = t.id AND i.visibility = 'public') AS message_count
        FROM support.ticket t
        LEFT JOIN listings.property p ON p.id = t.property_id
        LEFT JOIN LATERAL (
          SELECT i.body, i.author_role, i.created_at
            FROM support.interaction i
           WHERE i.ticket_id = t.id AND i.visibility = 'public'
           ORDER BY i.created_at DESC, i.id DESC
           LIMIT 1
        ) last ON true
       WHERE ${where}
       ORDER BY (t.status IN ('open','in_progress','waiting')) DESC,
                t.updated_at DESC
       LIMIT $${params.length}`, params);
  }

  findForRequester(userId, ticketId) {
    return this.db.one(`
      SELECT t.*, p.name AS property_name, p.city AS property_city
        FROM support.ticket t
        LEFT JOIN listings.property p ON p.id = t.property_id
       WHERE t.id = $1 AND t.created_by = $2`, [ticketId, userId]);
  }

  interactions(ticketId, { publicOnly = true } = {}) {
    return this.db.all(`
      SELECT i.*, u.email AS author_email
        FROM support.interaction i
        LEFT JOIN account.users u ON u.id = i.author_id
       WHERE i.ticket_id = $1 ${publicOnly ? `AND i.visibility = 'public'` : ''}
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

  addInteraction(ticketId, { kind = 'message', direction = 'inbound', authorId, authorRole = 'requester', body = '', visibility = 'public', metadata = {} }) {
    return this.db.one(`
      INSERT INTO support.interaction
        (ticket_id, kind, direction, author_id, author_role, body, visibility, metadata)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
      RETURNING *`,
    [ticketId, kind, direction, authorId, authorRole, body, visibility, JSON.stringify(metadata || {})]);
  }

  /** Move the ticket's own clock. Status only changes when given; a reply stamps the side. */
  touch(ticketId, { status = null, lastReplyBy = null } = {}) {
    return this.db.one(`
      UPDATE support.ticket
         SET status = COALESCE($2, status),
             last_reply_at = CASE WHEN $3::text IS NULL THEN last_reply_at ELSE now() END,
             last_reply_by = COALESCE($3::text, last_reply_by),
             resolved_at = CASE WHEN $2 = 'resolved' THEN COALESCE(resolved_at, now()) ELSE resolved_at END,
             closed_at = CASE WHEN $2 = 'closed' THEN COALESCE(closed_at, now())
                              WHEN $2 IN ('open','in_progress','waiting') THEN NULL
                              ELSE closed_at END,
             updated_at = now()
       WHERE id = $1
       RETURNING *`, [ticketId, status, lastReplyBy]);
  }

  counts(userId) {
    return this.db.one(`
      SELECT count(*)::int AS total,
             count(*) FILTER (WHERE status IN ('open','in_progress','waiting'))::int AS active,
             count(*) FILTER (WHERE status IN ('open','in_progress','waiting')
                                AND last_reply_by = 'staff')::int AS awaiting_you,
             count(*) FILTER (WHERE status IN ('open','in_progress','waiting')
                                AND last_reply_by = 'requester')::int AS with_platform,
             count(*) FILTER (WHERE status IN ('resolved','closed'))::int AS settled
        FROM support.ticket WHERE created_by = $1`, [userId]);
  }

  /** Does this property belong to the requester? A ticket may only cite their own building. */
  ownedProperty(userId, propertyId) {
    return this.db.one(
      'SELECT id, name FROM listings.property WHERE id = $1 AND landlord_id = $2',
      [propertyId, userId],
    );
  }

  propertyOptions(userId) {
    return this.db.all(
      'SELECT id, name, city FROM listings.property WHERE landlord_id = $1 ORDER BY name',
      [userId],
    );
  }
}

module.exports = { SupportRepository };
