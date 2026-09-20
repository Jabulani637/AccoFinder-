'use strict';

/**
 * UserAdminRepo — staff.user_admin_log in `acco_staff`: who suspended,
 * reinstated, re-roled or verified whom, and what the identity service answered.
 *
 * The write itself happens in the account service (CONTRACTS §4
 * POST /api/internal/admin/:user_id) or the provider service (§8.2 verification);
 * this table is the staff-side audit trail, and `detail` records the outcome of
 * that remote call so a failed action is visible too.
 */
class UserAdminRepo {
  constructor({ db }) {
    this.db = db;
  }

  async record({ adminId, targetId, action, detail = '', ok = true }) {
    return this.db.one(
      `INSERT INTO staff.user_admin_log (admin_id, target_id, action, detail, ok, at)
       VALUES ($1, $2, $3, $4, $5, now())
       RETURNING id, at`,
      [adminId, targetId, action, String(detail).slice(0, 2000), !!ok]
    );
  }

  async feed({ limit = 50, offset = 0, action = null } = {}) {
    const where = [];
    const params = [];
    if (action && action !== 'all') {
      params.push(action);
      where.push(`action = $${params.length}`);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    params.push(limit, offset);
    return this.db.all(
      `SELECT id, admin_id, target_id, action, detail, ok, at
         FROM staff.user_admin_log
         ${clause}
        ORDER BY at DESC, id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
  }

  async feedCount({ action = null } = {}) {
    const params = [];
    let clause = '';
    if (action && action !== 'all') {
      params.push(action);
      clause = 'WHERE action = $1';
    }
    const row = await this.db.one(`SELECT count(*)::int AS total FROM staff.user_admin_log ${clause}`, params);
    return row ? Number(row.total) : 0;
  }

  /** Recent actions on one account — the user panel's history box. */
  async forTarget(targetId, limit = 10) {
    return this.db.all(
      `SELECT id, admin_id, action, detail, ok, at
         FROM staff.user_admin_log
        WHERE target_id = $1
        ORDER BY at DESC, id DESC
        LIMIT $2`,
      [targetId, limit]
    );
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
