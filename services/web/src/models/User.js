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
    const word = String(props.role || '').toLowerCase();
    /* Back office is a role rather than a grant, so the word is the grant here — and an administrator holds a
       second, stronger tier that account publishes as its own token (User::capabilities() on services/account).
       Deriving the pair from the word as well keeps a desk that asks "is this an administrator" working against an
       identity service that predates the `admin` token, instead of locking the back office out until the two
       services happen to be deployed in one order (brief §3, §8). */
    if (word === 'admin') list.push('staff', 'admin');
    if (word === 'staff') list.push('staff');
    if (word === 'manager' || word === 'housekeeper' || word === 'agency') list.push('ops');
    /* host and provider are the two desks with a column of their own, so where a payload states one the column
       decides and the word cannot: brief §3 lets `role` remain for compatibility and forbids it from overriding a
       grant the register has withdrawn — the §11.4 leak, where a member whose provider desk was revoked still read
       as a provider because the label survived the decision. The word stands in only for a payload that says
       nothing about either desk, which is an identity service older than 2026-12-15-role-grants.sql; without that
       arm every landlord on the platform reads as a plain member for the length of a deploy order. Once every
       source sends the list or the columns, these two arms simply never fire. */
    const says = (key, camel) => Array.isArray(props.capabilities)
      || (props[key] !== undefined && props[key] !== null)
      || (props[camel] !== undefined && props[camel] !== null);
    if (!says('can_host', 'canHost') && word === 'landlord') list.push('host');
    if (!says('can_provider', 'canProvider') && word === 'provider') list.push('provider');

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
  /**
   * The back office, asked of the capability list rather than of `role` (brief §3). `normaliseCapabilities` folds
   * both words in, so an admin still reads as staff here — the two tiers are stacked, not exclusive, exactly like
   * host and provider on a member.
   */
  get isStaff() { return this.holds('staff'); }
  /** The write tier of the back office: suspending a member, approving a desk, deciding a listing. */
  get isAdmin() { return this.holds('admin'); }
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
