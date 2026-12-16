'use strict';
const crypto = require('crypto');
const { HttpError } = require('../core/HttpError');
const { IdentityClient } = require('../core/IdentityClient');

/**
 * MembershipService — who may work in which building.
 *
 * The owner (role landlord) reaches every property he owns without a member row.
 * A manager or housekeeper reaches exactly the properties where an ACTIVE ops.member
 * row names their user id — so revoking access never touches the account itself.
 *
 * The invite flow is deliberately two-step: the row exists (status invited, token)
 * before the account does. Accepting creates the account through the account service
 * (§4 internal API) and activates the row in one controller action; the email on the
 * account is the one stored on the invite, never one typed by the visitor.
 */
class MembershipService {
  constructor({ org, agency, identity, config, logger }) {
    this.org = org;
    this.agency = agency;
    this.identity = identity;
    this.config = config;
    this.logger = logger;
  }

  static looksLikeInviteToken(token) {
    return typeof token === 'string' && /^[0-9a-f]{48}$/i.test(token);
  }

  /**
   * Resolve the property a request works in.
   *
   * **The scope comes from what the tables can prove, not from one word** (#59, roles brief §3 + §9).
   * `account.users.role` is a mirror that may name exactly one desk, while `ops.members` and `ops.agencies` hold
   * memberships the mirror never mentions: a person can own a cottage and work a neighbour's building, and an
   * account created by the roles brief has a word that says nothing at all. So the word only picks which probe
   * runs *first* — today's precedence, so no single-desk account changes shape — and every scope the databases
   * still evidence is tried after it. Nothing here widens a stranger's reach: each probe returns only rows keyed
   * on `user.id`, so a fall-through can grant a member their own property and nothing else.
   *
   * A platform door (`admin`, `staff`) keeps today's deliberately empty scope: staff's desk has no building of
   * its own, and ops data is not staff's to browse without a member row — unless the account really holds the
   * host grant, which is a column, not a word.
   *
   * @param {object} user session user
   * @param {number|string|null} requestedPropertyId ?property= from the URL
   * @returns {Promise<object>} scope — never null, `kind:'none'` when the user has no building
   */
  async scopeFor(user, requestedPropertyId = null) {
    const wanted = Number.parseInt(String(requestedPropertyId || ''), 10) || null;
    const base = {
      userId: user.id,
      role: user.role,
      kind: 'none',
      landlordId: null,
      property: null,
      properties: [],
      member: null,
      canManageStaff: false,
      canManageAgency: false,
      seesOwnerWideDocs: false,
      /* Not `user.role === 'housekeeper'` (#59): what a member *is* in a building is written on the ops.member row
         that put them there, and the mirror word can be either stale or about a different building entirely. The
         probes below overwrite this; an account with no row anywhere is not a housekeeper of anything, and the
         doors the flag closes (`Scoped` first, then the vault, the till and the front desk) need a property. */
      isHousekeeper: false,
    };

    for (const probe of MembershipService.#probes(user)) {
      // Each probe answers null for "this account has no rows of that kind", so the next one gets the turn.
      const scope = await this[MembershipService.PROBES[probe]](base, user, wanted);
      if (scope) return scope;
    }
    return base;
  }

  /** Probe name → the method that answers it, so the order in `#probes` stays a list of words. */
  static PROBES = { owner: 'ownerScope', member: 'memberScope', agency: 'agencyScope' };

  /**
   * Which scopes to ask about, in the order the account's own word says to ask them.
   *
   * The word is read as a *hint about cost*, never as an authority: it decides which indexed query runs first, so
   * a single-desk account resolves in one read exactly as it did before. What the word may no longer do is hide a
   * second desk — that is why the list is completed with every scope the tables can still evidence. A platform
   * door with no desk grant answers `[]`, which is the old "staff has no building of their own" rule kept whole.
   * @param {object} user @returns {string[]} a subset of ['owner','member','agency']
   */
  static #probes(user) {
    const caps = IdentityClient.capabilities(user || {});
    const word = String((user && user.role) || '').toLowerCase();
    const doors = ['admin', 'staff'];
    const owns = caps.includes('host') || word === 'landlord';
    const works = caps.includes('ops') || ['manager', 'housekeeper', 'agency'].includes(word);
    if (doors.includes(word) && !owns && !works) return [];

    const order = [];
    // 1. the desk the word names, first — today's precedence, so no single-desk account changes shape.
    if (word === 'agency') order.push('agency');
    else if (word === 'manager' || word === 'housekeeper') order.push('member');
    else if (word === 'landlord') order.push('owner');
    // 2. a plain account has no word worth reading, so its grants name the desk instead (brief §3).
    else if (owns) order.push('owner');
    else if (works) order.push('member');

    // 3. then whatever else this account may genuinely be, which is the part the mirror cannot say. All three are
    //    always asked of a non-platform account: a row keyed on `user.id` is evidence, and the word 'agency' or
    //    'provider' has no business hiding the fact that this member also owns a cottage.
    if (!order.includes('owner')) order.push('owner');
    if (!order.includes('member')) order.push('member');
    if (!order.includes('agency')) order.push('agency');
    return order;
  }

  /** The owner reaches every property he owns, with no member row in the way. */
  async ownerScope(base, user, wanted) {
    const properties = (await this.org.propertiesOwnedBy(user.id)).map((p) => ({ ...p, id: Number(p.id) }));
    if (!properties.length) return null;
    return {
      ...base,
      kind: 'owner',
      landlordId: user.id,
      properties,
      property: properties.find((p) => p.id === wanted) || properties[0],
      canManageStaff: true,
      seesOwnerWideDocs: true,
      isHousekeeper: false,
    };
  }

  /* An agency owner reaches every property where one of HIS agencies holds an active
     mandate. The mandate is the whole authorisation: suspension of the agency, or a
     revocation, removes the property on the next request. */
  async agencyScope(base, user, wanted) {
    if (!this.agency) return null;
    const owned = (await this.agency.agenciesOwnedBy(user.id)).filter((a) => a.status === 'active');
    if (!owned.length) {
      /* "Owns an agency, but that agency is suspended" is a state the agency page has to render — the principal
         still has a business to look at, and `canManageAgency` is what keeps the door open for him. An account
         the mirror never called an agency must not pick that flag up on its way past this probe, so the answer is
         keyed on the word the desk itself is opened by. Nothing is widened by it: every action behind that door
         still re-reads `ops.agencies` for an ACTIVE row owned by this user (#59, brief §6). */
      if (String(user.role || '').toLowerCase() !== 'agency') return null;
      return { ...base, canManageAgency: true };
    }
    const rows = [];
    for (const a of owned) {
      rows.push(...await this.agency.mandatePropertiesForAgency(a.id));
    }
    const seen = new Set();
    const properties = [];
    for (const r of rows) {
      const id = Number(r.id);
      if (seen.has(id)) continue;
      seen.add(id);
      properties.push({ id, name: r.name, address: r.address, suburb: r.suburb, city: r.city });
    }
    if (!properties.length) return { ...base, canManageAgency: true };
    const chosen = rows.find((r) => Number(r.id) === wanted) || rows[0];
    return {
      ...base,
      kind: 'agency',
      agencyIds: owned.map((a) => Number(a.id)),
      landlordId: Number(chosen.landlord_id),
      properties,
      property: {
        id: Number(chosen.id),
        name: chosen.name,
        address: chosen.address,
        suburb: chosen.suburb,
        city: chosen.city,
      },
      canManageAgency: true,
      seesOwnerWideDocs: false,
      isHousekeeper: false,
    };
  }

  async memberScope(base, user, wanted) {
    /* Two ways in: a property's own team row (ops.member) or an agency the property is
       mandated to (agency_member + active mandate). A person can be both; the property's
       own row wins for the same building, because it carries the team-management rights. */
    const rows = await this.org.activeMemberships(user.id);
    const agencyRows = this.agency ? await this.agency.mandatePropertiesForUser(user.id) : [];
    if (!rows.length && !agencyRows.length) return null;

    const items = [];
    const seen = new Set();
    for (const r of rows) {
      const id = Number(r.property_id);
      seen.add(id);
      items.push({
        source: 'member',
        property: { id, name: r.property_name, address: r.address, suburb: r.suburb, city: r.city },
        landlordId: Number(r.landlord_id),
        member: r,
        canManageStaff: r.role === 'admin' || r.role === 'manager',
        seesOwnerWideDocs: true,
        isHousekeeper: r.role === 'housekeeper',
      });
    }
    for (const r of agencyRows) {
      const id = Number(r.id);
      if (seen.has(id)) continue;
      seen.add(id);
      items.push({
        source: 'agency',
        property: { id, name: r.name, address: r.address, suburb: r.suburb, city: r.city },
        landlordId: Number(r.landlord_id),
        member: { role: r.agency_role === 'housekeeper' ? 'housekeeper' : 'manager', viaAgency: true },
        canManageStaff: false,
        seesOwnerWideDocs: false,
        isHousekeeper: r.agency_role === 'housekeeper',
      });
    }

    const chosen = items.find((i) => i.property.id === wanted) || items[0];
    return {
      ...base,
      kind: 'member',
      landlordId: chosen.landlordId,
      member: chosen.member,
      viaAgency: chosen.source === 'agency',
      properties: items.map((i) => i.property),
      property: chosen.property,
      canManageStaff: chosen.canManageStaff,
      seesOwnerWideDocs: chosen.seesOwnerWideDocs,
      // The member row says what they are in this building; the account word says nothing of the kind.
      isHousekeeper: chosen.isHousekeeper,
    };
  }

  /** Members of the property the request works in, with display names where known. */
  async team(scope) {
    if (!scope.canManageStaff || !scope.property) return [];
    const rows = await this.org.membersForLandlord(scope.landlordId);
    const mine = rows.filter((r) => Number(r.property_id) === scope.property.id);
    const names = await this.identity.users(mine.filter((r) => r.user_id).map((r) => r.user_id));
    return mine.map((r) => ({
      ...r,
      display_name: (names.get(String(r.user_id)) && names.get(String(r.user_id)).full_name) || r.full_name || r.email,
      invite_url: r.status === 'invited' && r.token ? this.inviteUrl(r.token) : null,
    }));
  }

  async invite(scope, { email, fullName, role }) {
    if (!scope.canManageStaff || !scope.property) {
      throw HttpError.forbidden('Only the owner or a manager may invite staff');
    }
    const cleanEmail = String(email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(cleanEmail) || cleanEmail.length > 254) {
      throw HttpError.badRequest('invalid_email', 'Enter the staff member’s email address');
    }
    const name = String(fullName || '').trim();
    if (name.length < 2 || name.length > 120) {
      throw HttpError.badRequest('invalid_name', 'Enter the staff member’s full name');
    }
    const memberRole = String(role || 'housekeeper').toLowerCase();
    if (!['manager', 'housekeeper'].includes(memberRole)) {
      throw HttpError.badRequest('invalid_role', 'Role must be manager or housekeeper');
    }

    const existing = (await this.org.membersForLandlord(scope.landlordId))
      .find((r) => Number(r.property_id) === scope.property.id && r.email.toLowerCase() === cleanEmail);
    if (existing && existing.status === 'active') {
      throw HttpError.conflict('already_member', `${cleanEmail} already has access to this property`);
    }

    const token = crypto.randomBytes(24).toString('hex');
    const row = await this.org.upsertInvite({
      landlordId: scope.landlordId,
      propertyId: scope.property.id,
      email: cleanEmail,
      fullName: name,
      role: memberRole,
      token,
      invitedBy: scope.userId,
    });
    return { member: row, token, url: this.inviteUrl(token) };
  }

  async revoke(scope, memberId) {
    if (!scope.canManageStaff || !scope.property) {
      throw HttpError.forbidden('Only the owner or a manager may change staff access');
    }
    const row = await this.org.memberById(memberId);
    if (!row || Number(row.landlord_id) !== Number(scope.landlordId) || Number(row.property_id) !== Number(scope.property.id)) {
      throw HttpError.notFound('staff member');
    }
    if (String(row.user_id) === String(scope.userId)) {
      throw HttpError.badRequest('cannot_revoke_self', 'You cannot remove your own access');
    }
    return this.org.revoke(Number(memberId));
  }

  inviteUrl(token) {
    return `${String(this.config.selfUrl).replace(/\/+$/, '')}/invite/${token}`;
  }

  /** The public accept page: the invite row, or null when unknown/used/revoked. */
  async findInvite(token) {
    if (!MembershipService.looksLikeInviteToken(token)) return null;
    return this.org.memberByToken(String(token).toLowerCase());
  }

  /**
   * Create the account and activate the membership.
   * @throws {HttpError} 409 email_taken | invite_used; 400 weak password
   */
  async accept(token, { fullName, password }) {
    const invite = await this.findInvite(token);
    if (!invite) throw HttpError.notFound('invite');
    if (String(password || '').length < 8) {
      throw HttpError.badRequest('weak_password', 'Choose a password of at least 8 characters');
    }
    const name = String(fullName || '').trim() || invite.full_name;
    if (name.length < 2) throw HttpError.badRequest('invalid_name', 'Enter your full name');

    const accountRole = invite.role === 'housekeeper' ? 'housekeeper' : 'manager';
    const user = await this.identity.createInvitedUser({
      email: invite.email,
      full_name: name,
      password: String(password),
      role: accountRole,
    });
    const member = await this.org.activate(invite.id, user.id);
    if (!member) throw HttpError.conflict('invite_used', 'This invite has already been used');
    this.logger.info(`invite accepted member=${invite.id} user=${user.id} role=${accountRole}`);
    return { member, user };
  }
}

module.exports = { MembershipService };
