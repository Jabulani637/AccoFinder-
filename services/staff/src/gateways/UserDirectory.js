'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * UserDirectory — the read side of staff user management.
 *
 * Priority (CONTRACTS §4 "GET /api/users (+search/filter role/verified/suspended)"):
 *   1. account over HTTP — IdentityClient.search() (GET /api/users?q=&role=…) and
 *      GET /api/users/:id for one card.
 *   2. LegacyUserSource (read-only) when account has no directory endpoint yet,
 *      which is today's case: the public card it does expose carries no email,
 *      is_verified or is_suspended, and staff cannot moderate on that. The panel on
 *      every staff page shows which source the rows came from, and setting
 *      CF_USER_SOURCE=api removes the fallback from the process entirely.
 *
 * Writes are NOT here: suspension, reinstatement and role changes go over HTTP only
 * (IdentityClient.admin), because the account service is the sole writer of identity
 * and acco_service holds no write grant on account.users.
 */
class UserDirectory {
  constructor({ identity, config, logger, legacy = null }) {
    this.identity = identity;
    this.config = config;
    this.logger = logger;
    this.legacy = legacy;
    this.counts = { api: 0, legacy: 0 };
  }

  get mode() { return this.config.userSource; }

  wantLegacy() {
    return this.mode !== 'api' && !!this.legacy;
  }

  /** @returns {Promise<{users:Array,total:number,source:string}>} */
  async search({ q = '', role = '', verified = '', suspended = '', page = 1, perPage = 25 } = {}) {
    const offset = (Math.max(1, page) - 1) * perPage;

    if (this.mode !== 'db') {
      try {
        const viaApi = await this.identity.search({ q, role, verified, suspended, page, perPage });
        if (viaApi) {
          this.counts.api += 1;
          return viaApi;
        }
      } catch (err) {
        if (!this.wantLegacy()) throw err;
        this.logger.warn(`account directory search failed (${err.message}) — reading the transitional source`);
      }
    }

    if (!this.wantLegacy()) {
      throw HttpError.unavailable(
        'The identity service exposes no user directory yet (CONTRACTS §4 GET /api/users) and CF_USER_SOURCE forbids the transitional source'
      );
    }
    this.counts.legacy += 1;
    return this.legacy.search({ q, role, verified, suspended, limit: perPage, offset });
  }

  /** One user, or null. HTTP card first, transitional row when that is what we have. */
  async find(id) {
    const asId = String(id || '').trim();
    if (!asId) return null;
    if (this.mode !== 'db') {
      const card = await this.identity.user(asId);
      if (card) {
        this.counts.api += 1;
        return {
          id: card.id,
          email: card.email,
          phone: card.phone || '',
          full_name: card.full_name,
          role: card.role,
          is_verified: card.is_verified,
          is_suspended: card.is_suspended,
          city: card.city,
          about: card.about,
          created_at: card.created_at,
          last_login_at: null,
          source: 'account-api',
        };
      }
    }
    if (!this.wantLegacy()) return null;
    this.counts.legacy += 1;
    return this.legacy.find(asId);
  }

  /** Newest accounts of one role — the dashboard's recent-sign-ups panel. */
  async recent({ role = 'landlord', limit = 5 } = {}) {
    if (this.wantLegacy()) {
      this.counts.legacy += 1;
      return this.legacy.recent({ role, limit });
    }
    const out = await this.search({ role, page: 1, perPage: limit });
    this.counts.api += 1;
    return out.users.slice(0, limit);
  }

  snapshot() {
    return { mode: this.mode, counts: { ...this.counts }, legacy_active: this.counts.legacy > 0 };
  }
}

module.exports = { UserDirectory };
