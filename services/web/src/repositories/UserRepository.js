'use strict';

/**
 * UserRepository — landlord/counterpart display info, OVER HTTP (CONTRACTS §1).
 *
 * Identity belongs to services/account; this service has no read grant on
 * `account.*` at integration time, so the public card comes from
 * `GET /api/users/:id` with the internal token header (the response is
 * `id, full_name, role, created_at, avatar_seed`). Answers are cached for 60 s
 * by `IdentityClient`, so a feed of 24 listings costs one hop per landlord, not
 * one per asset.
 *
 * Rows are returned in the same snake_case shape the old SQL used, because
 * `ListingService.hydrate()` feeds them straight into `User.fromRow()`.
 */
class UserRepository {
  /** @param {{identity: import('../core/IdentityClient'), logger?: object}} deps */
  constructor({ identity, logger } = {}) {
    this.identity = identity;
    this.logger = logger;
  }

  static toRow(user) {
    if (!user) return null;
    return {
      id: user.id,
      full_name: user.fullName,
      role: user.role,
      avatar_seed: user.avatarSeed,
      created_at: user.createdAt || null,
      // The byline on a feed post is "Landlord · Observatory", so the profile city
      // has to survive the User → row → User round trip ListingService.hydrate does.
      city: user.city || '',
      is_verified: user.isVerified,
    };
  }

  /** Landlord card on a listing page. @returns {Promise<object|null>} */
  async findById(id) {
    if (!this.identity) return null;
    const num = Number(id);
    if (!Number.isFinite(num) || num <= 0) return null;
    return UserRepository.toRow(await this.identity.user(num));
  }

  /** Bulk variant used when a whole feed of landlord names is wanted. */
  async findByIds(ids) {
    if (!this.identity) return [];
    const clean = [...new Set((ids || []).map((v) => Number(v)).filter((n) => Number.isFinite(n) && n > 0))].slice(0, 60);
    if (!clean.length) return [];
    const cards = await this.identity.users(clean);
    return [...cards.values()].filter(Boolean).map(UserRepository.toRow);
  }

  /**
   * Host ids whose name matches a search term. The listing row holds only the id and
   * names belong to account (CONTRACTS §1/§8), so the search page asks the directory first
   * and then filters its SQL on the answer.
   *
   * The method's name is the old word for it; the filter is the desk, so a person search finds the accounts that
   * can actually host — and does not surface a member whose grant a reviewer withdrew, whose listing rows the
   * marketplace already treats as off the market (#59).
   * @returns {Promise<number[]>}
   */
  async searchLandlordIds(term) {
    if (!this.identity || typeof this.identity.searchUserIds !== 'function') return [];
    return this.identity.searchUserIds(term, { capability: 'host' });
  }
}

module.exports = UserRepository;
