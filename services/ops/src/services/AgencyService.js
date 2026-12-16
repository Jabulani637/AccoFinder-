'use strict';
const crypto = require('crypto');
const { HttpError } = require('../core/HttpError');
const { Grants } = require('../core/Grants');

/**
 * AgencyService — registering an agency, staffing it, and the landlord↔agency mandate.
 *
 * Three consent steps, each a separate actor:
 *   1. an admin registers the agency and sends its owner an invite;
 *   2. the owner accepts (the account is born with role `agency`);
 *   3. a landlord proposes a mandate on one of HIS properties, the agency's owner
 *      accepts it — only then does the agency's staff reach that building.
 *
 * Tokens are the same 48-char hex shape ops.member uses; the accept pages are public
 * because the token is the credential.
 *
 * Two kinds of authority live here, and only one of them is a tier. The platform actions ask `Grants` the same
 * question the router doors ask (#59, brief §3), so a stale mirror word neither admits nor refuses; everything a
 * member does to his own business is answered by the rows — `ops.agencies.owner_user_id`, `ops.agency_member`,
 * `org.properties` — which is why an account may hold the host desk and run an agency at the same time without one
 * desk borrowing the other's rights.
 */
class AgencyService {
  constructor({ agency, org, identity, config, logger }) {
    this.agency = agency;
    this.org = org;
    this.identity = identity;
    this.config = config;
    this.logger = logger;
  }

  static looksLikeToken(token) {
    return typeof token === 'string' && /^[0-9a-f]{48}$/i.test(token);
  }

  static fee(raw, fallback = 15) {
    const n = Number.parseFloat(String(raw ?? '').trim());
    const value = Number.isFinite(n) ? Math.round(n * 100) / 100 : fallback;
    if (value < 0 || value > 50) {
      throw HttpError.badRequest('invalid_fee', 'The fee is a percentage between 0 and 50');
    }
    return value;
  }

  static email(raw) {
    const email = String(raw || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(email) || email.length > 254) {
      throw HttpError.badRequest('invalid_email', 'Enter a valid email address');
    }
    return email;
  }

  static name(raw, label) {
    const name = String(raw || '').trim();
    if (name.length < 2 || name.length > 120) {
      throw HttpError.badRequest('invalid_name', `Enter ${label} of 2–120 characters`);
    }
    return name;
  }

  inviteUrl(token) {
    return `${String(this.config.selfUrl).replace(/\/+$/, '')}/agency-invite/${token}`;
  }

  staffInviteUrl(token) {
    return `${String(this.config.selfUrl).replace(/\/+$/, '')}/agency-invite/${token}`;
  }

  // ------------------------------------------------------------------ admin

  async registerAgency(adminUser, form) {
    if (!Grants.administrator(adminUser, this.config)) {
      throw HttpError.forbidden('Only platform staff register agencies');
    }
    const name = AgencyService.name(form.name, 'the agency name');
    const regNo = String(form.reg_no || '').trim().slice(0, 60);
    const email = AgencyService.email(form.email);
    const feePct = AgencyService.fee(form.fee_pct, 15);
    const token = crypto.randomBytes(24).toString('hex');

    const row = await this.agency.createAgency({
      name, regNo, email, feePct, token, createdBy: adminUser.id,
    });
    this.logger.info(`agency registered id=${row.id} by=${adminUser.id}`);
    return { agency: row, url: this.inviteUrl(token) };
  }

  async setAgencyStatus(adminUser, id, status) {
    if (!Grants.administrator(adminUser, this.config)) {
      throw HttpError.forbidden('Only platform staff change an agency’s status');
    }
    if (!['active', 'suspended'].includes(status)) {
      throw HttpError.badRequest('invalid_status', 'Status must be active or suspended');
    }
    const row = await this.agency.agencyById(id);
    if (!row) throw HttpError.notFound('agency');
    return this.agency.setStatus(id, status);
  }

  async adminOverview() {
    const rows = await this.agency.listAgencies();
    const out = [];
    for (const r of rows) {
      const members = await this.agency.membersOf(r.id);
      out.push({
        ...r,
        fee_pct: Number(r.fee_pct),
        invite_url: r.token ? this.inviteUrl(r.token) : null,
        can_invite: !r.owner_user_id && !r.is_platform,
        members: members.map((m) => ({
          ...m,
          invite_url: m.status === 'invited' && m.token ? this.staffInviteUrl(m.token) : null,
        })),
      });
    }
    return out;
  }

  // ---------------------------------------------------------- owner invites

  async findOwnerInvite(token) {
    if (!AgencyService.looksLikeToken(token)) return null;
    return this.agency.agencyByToken(String(token).toLowerCase());
  }

  async acceptOwnerInvite(token, { fullName, password }) {
    const invite = await this.findOwnerInvite(token);
    if (!invite) throw HttpError.notFound('invite');
    if (String(password || '').length < 8) {
      throw HttpError.badRequest('weak_password', 'Choose a password of at least 8 characters');
    }
    const name = AgencyService.name(String(fullName || '').trim() || invite.name, 'your name');

    const user = await this.identity.createInvitedUser({
      email: invite.invited_email,
      full_name: name,
      password: String(password),
      role: 'agency',
    });
    const row = await this.agency.activateOwner(invite.id, user.id);
    if (!row) throw HttpError.conflict('invite_used', 'This invite has already been used');
    this.logger.info(`agency owner joined id=${invite.id} user=${user.id}`);
    return { agency: row, user };
  }

  // ----------------------------------------------------------- agency staff

  async findStaffInvite(token) {
    if (!AgencyService.looksLikeToken(token)) return null;
    return this.agency.memberByToken(String(token).toLowerCase());
  }

  async acceptStaffInvite(token, { fullName, password }) {
    const invite = await this.findStaffInvite(token);
    if (!invite) throw HttpError.notFound('invite');
    if (String(password || '').length < 8) {
      throw HttpError.badRequest('weak_password', 'Choose a password of at least 8 characters');
    }
    const name = AgencyService.name(String(fullName || '').trim() || invite.full_name, 'your name');
    const accountRole = invite.role === 'housekeeper' ? 'housekeeper' : 'manager';

    const user = await this.identity.createInvitedUser({
      email: invite.email,
      full_name: name,
      password: String(password),
      role: accountRole,
    });
    const member = await this.agency.activateMember(invite.id, user.id);
    if (!member) throw HttpError.conflict('invite_used', 'This invite has already been used');
    this.logger.info(`agency staff joined agency=${invite.agency_id} user=${user.id}`);
    return { member, user };
  }

  /**
   * Does this account own an agency, of any status? Asked of `ops.agencies` so that `/agencies` can pick its face
   * from a row rather than from the mirror word (#59) — an agency owner whose `role` still says `landlord` after the
   * platform handed him the host desk, and an administrator who runs a real agency, are both exactly this person.
   * @param {object|null} user @returns {Promise<boolean>}
   */
  async ownsAgency(user) {
    if (!user || !user.id) return false;
    const rows = await this.agency.agenciesOwnedBy(user.id);
    return rows.length > 0;
  }

  async agencyOwnedBy(user, agencyId) {
    const rows = await this.agency.agenciesOwnedBy(user.id);
    const row = rows.find((r) => Number(r.id) === Number(agencyId));
    if (!row) throw HttpError.notFound('agency');
    if (row.status !== 'active') throw HttpError.forbidden('This agency is suspended');
    return row;
  }

  async inviteStaff(user, agencyId, form) {
    const agency = await this.agencyOwnedBy(user, agencyId);
    return this.createStaffInvite(agency, user, form);
  }

  /** Platform staff staff ANY agency, including the built-in hosting one. */
  async adminInviteStaff(adminUser, agencyId, form) {
    if (!Grants.administrator(adminUser, this.config)) {
      throw HttpError.forbidden('Only platform staff manage agencies from here');
    }
    const agency = await this.agency.agencyById(agencyId);
    if (!agency) throw HttpError.notFound('agency');
    if (agency.status !== 'active') throw HttpError.forbidden('This agency is suspended');
    return this.createStaffInvite(agency, adminUser, form);
  }

  async createStaffInvite(agency, user, form) {
    const email = AgencyService.email(form.email);
    const fullName = AgencyService.name(form.full_name, "the staff member's name");
    const role = String(form.role || 'agent').toLowerCase();
    if (!['manager', 'agent', 'housekeeper'].includes(role)) {
      throw HttpError.badRequest('invalid_role', 'Role must be manager, agent or housekeeper');
    }

    const existing = (await this.agency.membersOf(agency.id))
      .find((m) => m.email.toLowerCase() === email);
    if (existing && existing.status === 'active') {
      throw HttpError.conflict('already_member', `${email} already works at ${agency.name}`);
    }
    const token = crypto.randomBytes(24).toString('hex');
    const row = await this.agency.upsertMemberInvite({
      agencyId: Number(agency.id), email, fullName, role, token, invitedBy: user.id,
    });
    return { member: row, url: this.staffInviteUrl(token) };
  }

  async revokeStaff(user, memberId) {
    const row = await this.agency.memberById(memberId);
    if (!row) throw HttpError.notFound('staff member');
    await this.agencyOwnedBy(user, row.agency_id);
    if (String(row.user_id) === String(user.id)) {
      throw HttpError.badRequest('cannot_revoke_self', 'You cannot remove your own access');
    }
    return this.agency.revokeMember(Number(memberId));
  }

  async adminRevokeStaff(adminUser, memberId) {
    if (!Grants.administrator(adminUser, this.config)) {
      throw HttpError.forbidden('Only platform staff manage agencies from here');
    }
    const row = await this.agency.memberById(memberId);
    if (!row) throw HttpError.notFound('staff member');
    if (String(row.user_id) === String(adminUser.id)) {
      throw HttpError.badRequest('cannot_revoke_self', 'You cannot remove your own access');
    }
    return this.agency.revokeMember(Number(memberId));
  }

  // --------------------------------------------------------------- mandates

  async ownerOverview(scope) {
    if (scope.kind !== 'owner' || !scope.property) {
      throw HttpError.forbidden('Only the owner appoints an agency');
    }
    const [mandates, agencies] = await Promise.all([
      this.agency.mandatesForLandlord(scope.landlordId),
      this.agency.listAgencies(),
    ]);
    const byProperty = new Map();
    for (const p of scope.properties) {
      byProperty.set(Number(p.id), { ...p, id: Number(p.id), mandates: [] });
    }
    for (const m of mandates) {
      const bucket = byProperty.get(Number(m.property_id));
      if (bucket) bucket.mandates.push({ ...m, fee_pct: Number(m.fee_pct) });
    }
    const properties = [...byProperty.values()].map((p) => ({
      ...p,
      active: p.mandates.find((m) => m.status === 'active') || null,
      proposed: p.mandates.find((m) => m.status === 'proposed') || null,
      history: p.mandates.filter((m) => ['declined', 'revoked'].includes(m.status)),
    }));
    return {
      properties,
      agencies: agencies
        .filter((a) => a.status === 'active' && (a.owner_user_id || a.is_platform))
        .map((a) => ({ id: Number(a.id), name: a.name, fee_pct: Number(a.fee_pct), platform: !!a.is_platform })),
    };
  }

  async proposeMandate(user, form) {
    const properties = await this.org.propertiesOwnedBy(user.id);
    const propertyId = Number.parseInt(String(form.property_id || ''), 10) || 0;
    const property = properties.find((p) => Number(p.id) === propertyId);
    if (!property) throw HttpError.notFound('property');

    const agencyId = Number.parseInt(String(form.agency_id || ''), 10) || 0;
    const agency = await this.agency.agencyById(agencyId);
    if (!agency || agency.status !== 'active') throw HttpError.notFound('agency');
    if (!agency.owner_user_id && !agency.is_platform) {
      throw HttpError.badRequest('agency_not_ready', `${agency.name} has not accepted its owner invite yet`);
    }

    const scopeKind = ['manage', 'market', 'recruit'].includes(form.scope) ? form.scope : 'manage';
    /* The hosting tier sets its own fee; a third-party agency's fee is negotiated per mandate. */
    const feePct = agency.is_platform ? Number(agency.fee_pct) : AgencyService.fee(form.fee_pct, Number(agency.fee_pct));
    const note = String(form.note || '').trim().slice(0, 500);

    const active = await this.agency.activeMandateOfProperty(propertyId);
    if (active) {
      throw HttpError.conflict(
        'already_managed',
        `${property.name} is already operated by ${active.agency_name}. Revoke that mandate first.`,
      );
    }
    try {
      const row = agency.is_platform
        ? await this.agency.autoAcceptMandate({ propertyId, agencyId, scope: scopeKind, feePct, note, proposedBy: user.id })
        : await this.agency.proposeMandate({ propertyId, agencyId, scope: scopeKind, feePct, note, proposedBy: user.id });
      this.logger.info(
        `${agency.is_platform ? 'hosting mandate activated' : 'mandate proposed'} property=${propertyId} agency=${agencyId} by=${user.id}`,
      );
      return row;
    } catch (err) {
      if (err && err.code === '23505') {
        throw HttpError.conflict(
          'already_managed',
          `${property.name} is already operated by another agency. Revoke that mandate first.`,
        );
      }
      throw err;
    }
  }

  /** Mandates for an agency owner, with the staff and invite links the page shows. */
  async agencyOverview(user) {
    const agencies = await this.agency.agenciesOwnedBy(user.id);
    if (!agencies.length) throw HttpError.forbidden('This account does not own an agency');
    const out = [];
    for (const a of agencies) {
      const [mandates, members] = await Promise.all([
        this.agency.mandatesForAgency(a.id),
        this.agency.membersOf(a.id),
      ]);
      out.push({
        ...a,
        fee_pct: Number(a.fee_pct),
        mandates: mandates.map((m) => ({ ...m, fee_pct: Number(m.fee_pct) })),
        members: members.map((m) => ({
          ...m,
          invite_url: m.status === 'invited' && m.token ? this.staffInviteUrl(m.token) : null,
        })),
      });
    }
    return out;
  }

  async decideMandate(user, mandateId, accept) {
    const mandate = await this.agency.mandateById(mandateId);
    if (!mandate) throw HttpError.notFound('mandate');
    if (String(mandate.owner_user_id) !== String(user.id)) {
      throw HttpError.notFound('mandate');
    }
    if (mandate.status !== 'proposed') {
      throw HttpError.badRequest('not_proposed', 'That proposal has already been answered');
    }
    if (mandate.agency_status !== 'active') {
      throw HttpError.forbidden('This agency is suspended and cannot take on work');
    }
    try {
      const row = await this.agency.decideMandate(
        mandate.id, mandate.agency_id, accept ? 'active' : 'declined', user.id,
      );
      if (!row) throw HttpError.badRequest('not_proposed', 'That proposal has already been answered');
      this.logger.info(`mandate ${accept ? 'accepted' : 'declined'} id=${mandate.id} by=${user.id}`);
      return row;
    } catch (err) {
      if (err && err.code === '23505') {
        throw HttpError.conflict('already_managed', `${mandate.property_name} already has an active operator`);
      }
      throw err;
    }
  }

  async revokeMandate(user, mandateId) {
    const row = await this.agency.revokeMandate(mandateId, user.id, user.id);
    if (!row) throw HttpError.notFound('mandate');
    this.logger.info(`mandate revoked id=${mandateId} by=${user.id}`);
    return row;
  }
}

module.exports = { AgencyService };
