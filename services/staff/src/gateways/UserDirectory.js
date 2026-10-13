'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * UserDirectory — the read side of staff user management.
 *
 * Identity belongs to the account service, so this gateway is HTTP-only (CONTRACTS §4):
 * every row comes from `GET /api/internal/users[/:id]` behind X-Internal-Token. There is
 * deliberately no query of our own behind it — reading the `account` schema directly is
 * the thing this boundary forbids, because it would skip the permissions and the field
 * list the account service decides to publish. When account cannot answer, the caller gets
 * a 503 and the page says so; staff never see a quietly stale or half-authorised row.
 *
 * Writes are NOT here: suspension, reinstatement and role changes go over HTTP only
 * (IdentityClient.admin), because the account service is the sole writer of identity.
 */
class UserDirectory {
  constructor({ identity }) {
    this.identity = identity;
    this.counts = { api: 0 };
  }

  get mode() { return 'api'; }

  /** @returns {Promise<{users:Array,total:number,source:'account-api'}>} */
  async search({ q = '', role = '', verified = '', suspended = '', page = 1, perPage = 25 } = {}) {
    const viaApi = await this.identity.search({ q, role, verified, suspended, page, perPage });
    if (!viaApi) {
      throw HttpError.unavailable(
        'The account service exposes no user directory (CONTRACTS §4 GET /api/internal/users), '
        + 'and staff reads identities over HTTP only.'
      );
    }
    this.counts.api += 1;
    return { ...viaApi, source: 'account-api' };
  }

  /** One account, or null when the identity service has no such user. */
  async find(id) {
    const asId = String(id || '').trim();
    if (!asId) return null;
    const card = await this.identity.user(asId);
    if (!card) return null;
    this.counts.api += 1;
    return card;
  }

  /** Newest accounts of one role — the dashboard's recent-sign-ups panel. */
  async recent({ role = 'landlord', limit = 5 } = {}) {
    const out = await this.search({ role, page: 1, perPage: limit });
    return out.users.slice(0, limit);
  }

  snapshot() {
    return { mode: this.mode, counts: { ...this.counts } };
  }
}

module.exports = { UserDirectory };
