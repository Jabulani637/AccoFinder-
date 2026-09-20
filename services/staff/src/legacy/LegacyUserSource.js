'use strict';

/**
 * LegacyUserSource — TRANSITIONAL read-through of the user directory.
 *
 * CONTRACTS §4 gives staff "GET /api/users (+search/filter role/verified/suspended)"
 * and says the data comes "via account internal API". The account service today
 * exposes only GET /api/users/:id (a public card with no email / is_verified /
 * is_suspended — see README §Cross-service follow-ups), so searching and moderating
 * users has no HTTP route yet.
 *
 * Scope of this class, narrowly:
 *   SELECT only. It never writes an identity row: every suspension, reinstatement,
 *   role change and verification change this portal makes goes over HTTP to the
 *   account service (IdentityClient), which is also the only writer by grant —
 *   acco_service holds no UPDATE/INSERT/DELETE on account.users (verified: 42501).
 *   Session resolution does not use this class either; that is §1 HTTP only.
 *
 * Set CF_USER_SOURCE=api (or drop this file) once account ships the directory read.
 */
class LegacyUserSource {
  constructor({ db, logger }) {
    this.db = db;
    this.logger = logger;
  }

  async available() {
    try {
      await this.db.one('SELECT 1 FROM account.users LIMIT 0');
      return true;
    } catch (err) {
      this.logger.warn(`legacy user source unusable: ${err.message}`);
      return false;
    }
  }

  /** One user by id — the row shape search() returns. */
  async find(id) {
    const rows = await this.search({ q: String(id), limit: 1 });
    return rows.users.find((row) => row.id === String(id)) || null;
  }

  /**
   * Directory search. `q` matches id, email or name; role/verified/suspended filter
   * the way the staff page's dropdowns do.
   */
  async search({ q = '', role = '', verified = '', suspended = '', limit = 25, offset = 0 } = {}) {
    const where = [];
    const params = [];
    const trimmed = String(q || '').trim();
    if (trimmed) {
      params.push(`%${trimmed}%`);
      const i = params.length;
      const asNumber = /^\d+$/.test(trimmed) ? trimmed : null;
      where.push(asNumber
        ? `(u.id = $${params.length + 1} OR u.email ILIKE $${i} OR u.full_name ILIKE $${i})`
        : `(u.email ILIKE $${i} OR u.full_name ILIKE $${i})`);
      if (asNumber) params.push(asNumber);
    }
    if (role && role !== 'all') {
      params.push(role);
      where.push(`u.role = $${params.length}`);
    }
    if (verified === 'yes' || verified === 'true') where.push('u.is_verified = true');
    if (verified === 'no' || verified === 'false') where.push('u.is_verified = false');
    if (suspended === 'yes' || suspended === 'true') where.push('u.is_suspended = true');
    if (suspended === 'no' || suspended === 'false') where.push('u.is_suspended = false');

    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    params.push(limit, offset);
    const rows = await this.db.all(
      `SELECT u.id, u.email, u.phone, u.full_name, u.role, u.is_verified, u.is_suspended,
              u.avatar_seed, u.created_at, u.last_login_at,
              COALESCE(p.city, '') AS city,
              COALESCE(p.about, '') AS about
         FROM account.users u
         LEFT JOIN account.profiles p ON p.user_id = u.id
         ${clause}
        ORDER BY u.created_at DESC, u.id DESC
        LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    const countParams = params.slice(0, Math.max(0, params.length - 2));
    const total = await this.db.value(`SELECT count(*)::int FROM account.users u ${clause}`, countParams);
    return { users: rows.map((row) => this.normalise(row)), total: Number(total) || 0, source: 'legacy-db' };
  }

  /** Newest accounts of one role — the dashboard's "recent sign-ups" panel. */
  async recent({ role = 'landlord', limit = 5 } = {}) {
    const out = await this.search({ role, limit, offset: 0 });
    return out.users;
  }

  normalise(row) {
    const flag = (v) => v === true || v === 1 || v === 't';
    return {
      id: String(row.id),
      email: String(row.email || ''),
      phone: String(row.phone || ''),
      full_name: String(row.full_name || ''),
      role: String(row.role || ''),
      is_verified: flag(row.is_verified),
      is_suspended: flag(row.is_suspended),
      avatar_seed: String(row.avatar_seed || ''),
      city: String(row.city || ''),
      about: String(row.about || ''),
      created_at: row.created_at || null,
      last_login_at: row.last_login_at || null,
      source: 'legacy-db',
    };
  }
}

module.exports = { LegacyUserSource };
