'use strict';

/**
 * User — the slice of identity that services/web is allowed to see.
 *
 * The data comes from the account service over HTTP (`GET /api/session/validate`,
 * `GET /api/users/:id` — CONTRACTS §1), never from a SQL read of `account.*`.
 * Role gating (`canApply`, `isStaff`) and the §2 suspension rule live in this
 * model so no view ever re-implements them.
 */
class User {
  /** The words a member sees for their own role slug; the DB stores the slug. */
  static ROLE_WORD = { landlord: 'Landlord', seeker: 'Seeker', provider: 'Provider', staff: 'Staff', admin: 'Staff' };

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
    });
  }

  get isSeeker() { return this.role === 'seeker'; }
  get isLandlord() { return this.role === 'landlord'; }
  get isStaff() { return this.role === 'staff' || this.role === 'admin'; }

  get roleWord() { return User.ROLE_WORD[this.role] || 'Member'; }

  /** CONTRACTS §2: a suspended account is blocked in every service. */
  get suspended() { return this.isSuspended; }

  /** CONTRACTS §2: applying and chatting need a verified, non-suspended seeker. */
  get canApply() { return this.isSeeker && this.isVerified && !this.isSuspended; }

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
    };
  }
}

module.exports = User;
