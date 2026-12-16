'use strict';

/**
 * User — the slice of identity that services/web is allowed to see.
 *
 * The data comes from the account service over HTTP (`GET /api/session/validate`,
 * `GET /api/users/:id` — CONTRACTS §1), never from a SQL read of `account.*`.
 * Role gating (`canApply`, `isStaff`) and the §2 suspension rule live in this
 * model so no view ever re-implements them.
 *
 * Since docs/roles-applications-contracts-brief.md §3 the answer to "what may this member open?" is a list of
 * capabilities rather than one `role` word, because one account is allowed to host a flat and fix a boiler.
 * `role` is still read — it is the legacy mirror every other desk was built against — but no gate in this file
 * decides anything from it alone any more.
 */
class User {
  /** The words a member sees for their own role slug; the DB stores the slug. */
  static ROLE_WORD = { landlord: 'Accommodation Provider', seeker: 'Resident', provider: 'Service Professional', staff: 'Staff', admin: 'Staff' };

  /** @param {{id, email?, fullName?, role?, isVerified?, isSuspended?, avatarSeed?, city?}} props */
  constructor(props = {}) {
    this.id = props.id === undefined || props.id === null ? null : Number(props.id);
    this.email = props.email || '';
    this.fullName = props.fullName || props.full_name || '';
    this.role = props.role || '';
    this.isVerified = props.isVerified === undefined ? Boolean(props.is_verified) : Boolean(props.isVerified);
    this.isSuspended = props.isSuspended === undefined ? Boolean(props.is_suspended) : Boolean(props.isSuspended);
    this.avatarSeed = props.avatarSeed || props.avatar_seed || '';
    /** GET /api/users/:id returns the profile city; the feed byline uses it. */
    this.city = props.city || '';
    /**
     * What this account has been granted, as account computed it. The two booleans are read alongside the
     * list because `/api/users/:id` (a landlord's public card) carries the flags without the list, and a
     * missing entry has to mean "not granted" rather than "unknown, show the tab".
     * @type {string[]}
     */
    this.capabilities = User.normaliseCapabilities(props);
  }

  /** @param {object|null} row @returns {User|null} */
  static fromRow(row) {
    if (!row) return null;
    return new User({
      id: row.id,
      email: row.email,
      fullName: row.full_name,
      role: row.role,
      isVerified: row.is_verified,
      isSuspended: row.is_suspended,
      avatarSeed: row.avatar_seed,
      city: row.city,
      capabilities: row.capabilities,
      can_host: row.can_host,
      can_provider: row.can_provider,
    });
  }

  /** @returns {string[]} */
  static normaliseCapabilities(props) {
    const list = Array.isArray(props.capabilities)
      ? props.capabilities.map((c) => String(c).toLowerCase()).filter(Boolean)
      : [];
    if (props.can_host || props.canHost) list.push('host');
    if (props.can_provider || props.canProvider) list.push('provider');
    if (props.role === 'staff' || props.role === 'admin') list.push('staff');
    // The same widening account applies in User::capabilities(): a landlord row predates the grant columns,
    // and an older identity service answering without `capabilities` must not read as a member who lost their
    // desk. Once every deployment sends the list this arm simply never fires.
    if (props.role === 'landlord') list.push('host');
    if (props.role === 'provider') list.push('provider');

    return [...new Set(list)];
  }

  holds(capability) {
    return this.capabilities.includes(String(capability || '').toLowerCase());
  }

  /**
   * "Seeker" is no longer a column: it is what an account with no grant yet is. The word still labels the
   * marketplace's own visitor, and a legacy `role='seeker'` row is exactly that.
   */
  get isSeeker() { return !this.canHost && !this.canProvide && !this.isStaff; }
  get isLandlord() { return this.holds('host'); }
  get isProvider() { return this.holds('provider'); }
  get isStaff() { return this.role === 'staff' || this.role === 'admin' || this.holds('staff'); }
  /** Brief §4: what a "Become a host" card and a desk link both test — the grant, not the role word. */
  get canHost() { return this.holds('host'); }
  get canProvide() { return this.holds('provider'); }

  get roleWord() { return User.ROLE_WORD[this.role] || 'Member'; }

  /** CONTRACTS §2: a suspended account is blocked in every service. */
  get suspended() { return this.isSuspended; }

  /**
   * CONTRACTS §2: applying and chatting need a verified, non-suspended account.
   *
   * This used to require a *seeker* account too, which read sensibly while registration picked one role per
   * person and stopped reading sensibly the moment it did not: a landlord booking a student flat for a
   * relative is a member with a host grant, and "your account is a landlord account, applying needs a seeker
   * account" is a sentence about a column rather than about the person (brief §2.6).
   */
  get canApply() { return this.isVerified && !this.isSuspended; }

  /** Roles allowed to browse the marketplace (everyone but nobody). */
  get canBrowse() { return Boolean(this.role); }

  get initials() {
    const words = String(this.fullName || '?').trim().split(/\s+/).filter(Boolean);
    const letters = words.slice(0, 2).map((w) => w[0]).join('');
    return (letters || '?').toUpperCase();
  }

  /** Shape returned by GET /api/me (never expose password_hash, obviously). */
  toJSON() {
    return {
      id: this.id,
      email: this.email,
      full_name: this.fullName,
      role: this.role,
      is_verified: this.isVerified,
      // The navbar and every other desk read this list rather than re-deriving a permission from `role`,
      // which is the one-column version of a question that now has several answers (brief §3).
      capabilities: this.capabilities,
      can_host: this.canHost,
      can_provider: this.canProvide,
    };
  }
}

module.exports = User;
