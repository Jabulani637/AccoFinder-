'use strict';

/**
 * UserAdminRepo — staff.user_admin_log in `acco_staff`: who suspended,
 * reinstated, re-roled or verified whom, and what the identity service answered.
 *
 * The write itself happens in the account service (CONTRACTS §4
 * POST /api/internal/admin/:user_id) or the provider service (§8.2 verification);
 * this table is the console-side audit trail, and `detail` records the outcome of
 * that remote call so a failed action is visible too.
 *
 * ONE READ LEFT. The INSERT and the feed went to Operations with the routes that used them (roles brief §8) —
 * `services/ops/src/repositories/AdminLogRepo.js` is now the writer, and the audit page is
 * `/admin/audit` on that desk. What remains is the dashboard's today-count, which is a question this desk's own
 * homepage asks and nobody else's.
 */
class UserAdminRepo {
  constructor({ db }) {
    this.db = db;
  }

  async todaySplit() {
    const row = await this.db.one(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE action = 'suspend')::int AS suspensions,
              count(*) FILTER (WHERE action = 'unsuspend')::int AS reinstatements,
              count(*) FILTER (WHERE action IN ('verify','unverify','set_verified'))::int AS verification_changes
         FROM staff.user_admin_log
        WHERE at >= date_trunc('day', now())`
    );
    return row || { total: 0, suspensions: 0, reinstatements: 0, verification_changes: 0 };
  }
}

module.exports = { UserAdminRepo };
