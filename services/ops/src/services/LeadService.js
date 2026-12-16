'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * LeadService — the agency's recruitment book.
 *
 * Who may recruit: an agency owner (account role `agency`), or a manager/agent staffed
 * through ops.agency_member. Housekeepers and platform admin do not use this book; admin
 * sees the numbers on /admin/agencies instead.
 *
 * The one rule that matters: a lead is `signed` only when the property it is linked to
 * has an ACTIVE mandate to that same agency. The service checks the mandate on every
 * manual stage change, and re-signs linked leads on page load for mandates the landlord
 * activated after the agent linked them.
 */
const STAGES = ['new', 'contacted', 'viewing', 'signed', 'lost'];
const SOURCES = ['referral', 'walk_in', 'call', 'online', 'field'];

class LeadService {
  constructor({ leads, agency, logger }) {
    this.leads = leads;
    this.agency = agency;
    this.logger = logger;
  }

  static text(raw, max) {
    return String(raw == null ? '' : raw).trim().slice(0, max);
  }

  static email(raw) {
    const email = String(raw || '').trim().toLowerCase();
    if (!email) return '';
    if (!/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(email) || email.length > 254) {
      throw HttpError.badRequest('invalid_email', 'Enter a valid email address, or leave it empty');
    }
    return email;
  }

  static phone(raw) {
    const phone = String(raw || '').trim().slice(0, 30);
    if (phone && !/^[0-9+()\s-]{5,30}$/.test(phone)) {
      throw HttpError.badRequest('invalid_phone', 'Enter a phone number, or leave it empty');
    }
    return phone;
  }

  /** The agencies this session may recruit for — empty when it may recruit for none. */
  async agenciesFor(user) {
    if (!user) return [];
    if (user.role === 'agency') {
      return (await this.agency.agenciesOwnedBy(user.id)).filter((a) => a.status === 'active');
    }
    if (user.role === 'manager') {
      return this.leads.activeAgenciesForStaff(user.id);
    }
    return [];
  }

  async agencyOrFail(user, requestedId) {
    const agencies = await this.agenciesFor(user);
    const id = Number.parseInt(String(requestedId || ''), 10) || 0;
    const row = agencies.find((a) => Number(a.id) === id) || (agencies.length === 1 ? agencies[0] : null);
    if (!row) {
      throw HttpError.forbidden(
        agencies.length ? 'Choose one of your agencies' : 'Recruitment is for agency owners and agents',
      );
    }
    return row;
  }

  // ----------------------------------------------------------------- list

  async overview(user, requestedAgencyId) {
    const agencies = await this.agenciesFor(user);
    if (!agencies.length) {
      throw HttpError.forbidden('Recruitment is for agency owners and agents');
    }
    const chosen = requestedAgencyId
      ? agencies.find((a) => Number(a.id) === (Number.parseInt(String(requestedAgencyId), 10) || 0))
      : null;

    const sections = [];
    for (const a of chosen ? [chosen] : agencies) {
      await this.leads.autoSignLinked(a.id);
      const [rows, linkable] = await Promise.all([
        this.leads.leadsForAgency(a.id),
        this.leads.linkableMandates(a.id),
      ]);
      const leads = rows.map((l) => {
        const isPlatform = !!a.is_platform;
        return {
          ...l,
          fee_pct: l.mandate_fee_pct == null ? null : Number(l.mandate_fee_pct),
          commission_zar: Number(l.commission_zar || 0),
          agency_net_zar: Number(l.agency_net_zar || 0),
          earned_zar: isPlatform ? Number(l.commission_zar || 0) : Number(l.agency_net_zar || 0),
          statement_months: Number(l.statement_months || 0),
        };
      });
      const byStage = {};
      for (const stage of STAGES) byStage[stage] = leads.filter((l) => l.stage === stage).length;
      sections.push({
        ...a,
        fee_pct: Number(a.fee_pct),
        leads,
        linkable: linkable.map((m) => ({ ...m, fee_pct: Number(m.fee_pct) })),
        stats: {
          total: leads.length,
          ...byStage,
          signed: byStage.signed,
          open: byStage.new + byStage.contacted + byStage.viewing,
          earned_zar: leads.reduce((sum, l) => sum + l.earned_zar, 0),
        },
      });
    }
    return { sections };
  }

  // --------------------------------------------------------------- create

  async create(user, form) {
    const agency = await this.agencyOrFail(user, form.agency_id);
    const contactName = LeadService.text(form.contact_name, 120);
    if (contactName.length < 2) {
      throw HttpError.badRequest('invalid_name', 'Enter the landlord’s name (2–120 characters)');
    }
    const source = SOURCES.includes(form.source) ? form.source : 'field';
    const row = await this.leads.createLead({
      agencyId: Number(agency.id),
      createdBy: user.id,
      contactName,
      email: LeadService.email(form.email),
      phone: LeadService.phone(form.phone),
      propertyName: LeadService.text(form.property_name, 160),
      address: LeadService.text(form.address, 200),
      suburb: LeadService.text(form.suburb, 80),
      city: LeadService.text(form.city, 80),
      source,
      note: LeadService.text(form.note, 2000),
    });
    this.logger.info(`lead created id=${row.id} agency=${agency.id} by=${user.id}`);
    return row;
  }

  // --------------------------------------------------------------- update

  async update(user, leadId, form) {
    const lead = await this.leads.leadById(leadId);
    if (!lead) throw HttpError.notFound('lead');
    const agency = await this.agencyOrFail(user, lead.agency_id);

    const stage = String(form.stage || '').trim();
    if (!STAGES.includes(stage)) {
      throw HttpError.badRequest('invalid_stage', 'Choose a stage from the list');
    }
    if (stage === 'signed') {
      if (!lead.mandate_id) {
        throw HttpError.badRequest(
          'no_mandate',
          'Link this lead to a property first — a lead is signed only when a mandate is active',
        );
      }
      const mandate = await this.leads.mandateStatus(lead.mandate_id);
      if (!mandate || Number(mandate.agency_id) !== Number(agency.id) || mandate.status !== 'active') {
        throw HttpError.badRequest(
          'mandate_not_active',
          'The mandate for this property is not active yet — it signs the lead the day the landlord activates it',
        );
      }
    }
    const row = await this.leads.updateLead(lead.id, agency.id, {
      stage,
      note: LeadService.text(form.note, 2000),
      lostReason: stage === 'lost' ? LeadService.text(form.lost_reason, 300) : '',
    });
    this.logger.info(`lead updated id=${lead.id} stage=${stage} by=${user.id}`);
    return row;
  }

  // ----------------------------------------------------------------- link

  async link(user, leadId, form) {
    const lead = await this.leads.leadById(leadId);
    if (!lead) throw HttpError.notFound('lead');
    const agency = await this.agencyOrFail(user, lead.agency_id);

    const propertyId = Number.parseInt(String(form.property_id || ''), 10) || 0;
    if (!propertyId) throw HttpError.badRequest('invalid_property', 'Choose a property');
    const mandate = await this.leads.mandateForLink(Number(agency.id), propertyId);
    if (!mandate) {
      throw HttpError.badRequest(
        'no_mandate',
        'That property has no mandate with your agency. The owner has to propose one from their Agencies page first.',
      );
    }
    if (['signed', 'lost'].includes(lead.stage)) {
      throw HttpError.badRequest(
        'lead_closed',
        lead.stage === 'signed'
          ? 'This lead is already signed.'
          : 'This lead is closed. Reopen it from its stage before linking a property.',
      );
    }
    const row = await this.leads.linkLead(lead.id, agency.id, {
      propertyId,
      mandateId: mandate.id,
      sign: mandate.status === 'active',
    });
    this.logger.info(
      `lead linked id=${lead.id} property=${propertyId} mandate=${mandate.id} signed=${mandate.status === 'active'} by=${user.id}`,
    );
    return { lead: row, mandate };
  }
}

module.exports = { LeadService };
