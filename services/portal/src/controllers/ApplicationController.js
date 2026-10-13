'use strict';
const { Controller } = require('./Controller');
const { Http } = require('../core/Http');
const { AvailabilityService } = require('../services/AvailabilityService');

/**
 * Applications: read the applicant rows for own listings, record Accept/Decline decisions,
 * and hand an accepted applicant over to the chat service (CONTRACTS §4/§5).
 */
class ApplicationController extends Controller {
  /** GET /api/applications?status=&listing= */
  async mine(req, res) {
    const me = this.user(req);
    const listingId = Controller.id(req.query.listing);
    const rows = await this.applicationService.forLandlord(me.id, { status: req.query.status, listingId });
    Http.ok(res, { applications: rows.map((r) => this.applicationService.toApi(r)), count: rows.length });
  }

  /** GET /api/listings/:id/applications */
  async forListing(req, res) {
    const me = this.user(req);
    const listing = await this.listingService.get(me.id, Controller.requireId(req.params.id));
    const rows = await this.applicationService.forListing(me.id, listing.id);
    Http.ok(res, {
      listing: this.listingService.toApi(listing),
      applications: rows.map((r) => this.applicationService.toApi(r)),
    });
  }

  /** GET /api/applications/:id/identity — the details this applicant handed over by applying. */
  async identity(req, res) {
    const me = this.user(req);
    const payload = await this.applicationService.identityFor(
      me.id, Controller.requireId(req.params.id), req.headers.cookie,
    );
    Http.ok(res, payload);
  }

  /** GET /api/applications/:id — the row a landlord is being sent to decide (L7 and app M3). */
  async show(req, res) {
    const me = this.user(req);
    const applicationId = Controller.requireId(req.params.id);
    const application = await this.applicationService.get(me.id, applicationId);
    const calendar = await this.availabilityService.show(me.id, application.listing_id);
    Http.ok(res, {
      application: this.applicationService.toApi(application),
      // The same two facts L7 puts next to each other, computed by the same code the calendar
      // and the seeker filter run — a phone renders this, it does not re-derive it.
      unit: {
        id: String(calendar.listing.id),
        title: calendar.listing.title,
        status: calendar.listing.status,
        property_id: calendar.listing.property_id ? String(calendar.listing.property_id) : null,
        available_from: calendar.listing.available_from,
        next_free: calendar.next_free,
        blocks: calendar.blocks,
      },
      move_in: AvailabilityService.moveInOnCalendar(
        AvailabilityService.iso(application.move_in_date), calendar.blocks, calendar.today,
      ),
      identity_shared: String(application.disclosure_token || '') !== '',
    });
  }

  /** PUT /api/applications/:id/decision + POST /applications/:id/decision (form). */
  async decide(req, res) {
    const me = this.user(req);
    const applicationId = Controller.requireId(req.params.id);
    try {
      const result = await this.applicationService.decide(me.id, applicationId, req.body, me);
      const accepted = result.to === 'accepted';
      const by = result.letter_channels && result.letter_channels.length
        ? result.letter_channels.map((c) => ({ inapp: 'in-app', email: 'email', sms: 'SMS' }[c] || c)).join(' + ')
        : '';
      return this.done(req, res, {
        message: accepted
          ? `Applicant accepted — your acceptance letter went out by ${by}. You can start a chat from the applications list.`
          : 'Applicant declined.',
        redirect: '/applications',
        json: {
          application: this.applicationService.toApi(result.application),
          from: result.from,
          to: result.to,
          event_id: result.event_id ? String(result.event_id) : null,
          notified: Boolean(result.notified),
          letter: result.letter || '',
          letter_channels: result.letter_channels || [],
          links: { chat: `/applications/${applicationId}/chat` },
        },
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: '/applications' });
    }
  }

  /**
   * POST /applications/:id/chat — accepted rows only. Creates (or re-uses) the conversation in
   * services/chat with the landlord cookie forwarded, then 302s to chat.accofinder.localhost.
   * A down chat service flashes an error instead of breaking the page.
   */
  async chat(req, res) {
    const me = this.user(req);
    const applicationId = Controller.requireId(req.params.id);
    try {
      const result = await this.applicationService.openChat(me.id, applicationId, {
        cookie: req.headers.cookie,
      });
      if (this.wantsJson(req)) {
        return Http.ok(res, {
          conversation: { id: String(result.conversation.id ?? result.conversation.conversation_id ?? '') },
          url: result.url,
          application: this.applicationService.toApi(result.application),
        });
      }
      return res.redirect(result.url);
    } catch (err) {
      if (this.wantsJson(req)) throw err;
      return this.fail(req, res, err, { redirect: '/applications' });
    }
  }
}

module.exports = { ApplicationController };
