'use strict';

/**
 * AdminLogRepo — the register's audit trail: `staff.user_admin_log`.
 *
 * The table came over with the surface (§8), and its name stays `staff.*` on purpose. Renaming it would be a
 * migration on a live database for a word in a schema, and the rows are the platform's only record of who suspended,
 * reinstated, re-roled or verified which member — including the attempts that were refused. A table rename would
 * also silently split the history in two the moment one desk wrote the new name and another the old one.
 *
 * ops writes here, and it may: `tools/db-apply.js` grants `acco_service` DML on every schema it applies except
 * `account`, and this desk connects as that same role. What ops may NOT write is an identity — every change to a
 * member goes over HTTP to services/account (`core/IdentityClient.js` §4), and this table records what came back.
 */
class AdminLogRepo {
  constructor({ db }) {
    this.db = db;
  }

  async record({ adminId, targetId, action, detail = '', ok = true }) {
    return this.db.one(
      `INSERT INTO staff.user_admin_log (admin_id, target_id, action, detail, ok, at)
       VALUES ($1, $2, $3, $4, $5, now())
       RETURNING id, at`,
      [adminId, targetId, action, String(detail).slice(0, 2000), !!ok],
    );
  }

  async feed({ limit = 50, offset = 0, action = null, adminId = null } = {}) {
    const where = [];
    const params = [];
    if (action && action !== 'all') {
      params.push(action);
      where.push(`action = $${params.length}`);
    }
    if (adminId) {
      params.push(adminId);
      where.push(`admin_id = $${params.length}`);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    params.push(limit, offset);
    return this.db.all(
      `SELECT id, admin_id, target_id, action, detail, ok, at
         FROM staff.user_admin_log
         ${clause}
        ORDER BY at DESC, id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params,
    );
  }

  async feedCount({ action = null, adminId = null } = {}) {
    const params = [];
    const where = [];
    if (action && action !== 'all') {
      params.push(action);
      where.push(`action = $${params.length}`);
    }
    if (adminId) {
      params.push(adminId);
      where.push(`admin_id = $${params.length}`);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const row = await this.db.one(`SELECT count(*)::int AS total FROM staff.user_admin_log ${clause}`, params);
    return row ? Number(row.total) : 0;
  }

  /** What the register has done to this one account (the member page's history box). */
  async forTarget(targetId, limit = 15) {
    return this.db.all(
      `SELECT id, admin_id, action, detail, ok, at
         FROM staff.user_admin_log
        WHERE target_id = $1
        ORDER BY at DESC, id DESC
        LIMIT $2`,
      [targetId, limit],
    );
  }

  /** Decisions since local midnight — the console's "the register is awake" card. */
  async todaySplit() {
    const row = await this.db.one(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE action = 'suspend')::int AS suspensions,
              count(*) FILTER (WHERE action = 'unsuspend')::int AS reinstatements,
              count(*) FILTER (WHERE action IN ('verify','unverify','set_verified'))::int AS verification_changes,
              count(*) FILTER (WHERE ok = false)::int AS refused
         FROM staff.user_admin_log
        WHERE at >= date_trunc('day', now())`,
    );
    return row || { total: 0, suspensions: 0, reinstatements: 0, verification_changes: 0, refused: 0 };
  }
}

module.exports = { AdminLogRepo };
