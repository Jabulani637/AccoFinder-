'use strict';

/**
 * AuditController — GET /admin/audit on the Operations desk: everything the back office has done, in one place.
 *
 * This is staff's `AuditController` moved (§8). It came across because the three surfaces whose decisions it
 * records — listing moderation, the provider board, the member register — are now served from this host: a
 * reviewer who approves a listing here should not have to open a different desk to check who approved the one
 * before it, or to prove a month later that a suspension was refused rather than ignored.
 *
 * What did NOT come across: `GET /api/events`, the CONTRACTS §3.4 outbox tail. That one lives at
 * `services/staff/src/controllers/AuditController.js:50` and stays there. It is a machine endpoint authenticated by
 * `X-Internal-Token`, its consumers tail `staff.events` from staff's desk today, and moving it would break them for
 * no page's benefit. Everything this controller answers is a page read for a signed-in back-office account.
 *
 * Both methods are reads, so the door in front of them is the back-office read tier
 * (`core/SessionAuth.js:183 requireBoardPage` / `:205 requireBoardApi`) — the same tier the register's list is
 * served from. There is no write route here and nothing to guard with the administrator tier: the log is written by
 * `UserAdminService` and `ListingReviewService` as they act, never from this page.
 */
class AuditController {
  /**
   * @param {object} deps
   * @param {import('../services/AuditFeedService').AuditFeedService} deps.audit
   */
  constructor({ audit }) {
    this.audit = audit;
  }

  /** GET /admin/audit — the two feeds, one page number, newest first. */
  index = async (req, res) => {
    const page = await this.audit.feed(req.query || {});
    return res.render('admin-audit', {
      title: 'Audit log',
      user: req.user,
      ...page,
      // The view offers "only my own entries", and the id it filters on is this account's — a person reviewing the
      // log can point at their own rows without typing a number, and every row already names who acted.
      adminId: req.user && req.user.id,
      active: 'audit',
    });
  };

  /** GET /api/admin/audit — the same rows as JSON, for a script checking what the desk did. */
  api = async (req, res) => {
    const page = await this.audit.api(req.query || {});
    return res.json({ ok: true, ...page });
  };
}

module.exports = { AuditController };
