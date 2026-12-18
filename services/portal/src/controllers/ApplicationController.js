'use strict';
const { Controller } = require('./Controller');
const { Http } = require('../core/Http');
/*
 * Imported here because the file was missing it: two refusals in `decide()` — the full-room 409 and the
 * no-bed-chosen 422 — raised `ReferenceError: HttpError is not defined` instead, and the catch below turned a
 * deliberate refusal into a generic failure flash. A host who accepted an applicant into a room with no free
 * bed was told something went wrong rather than being told to free a bed.
 */
const { HttpError } = require('../core/HttpError');
const { Logger } = require('../core/Logger');
const { AvailabilityService } = require('../services/AvailabilityService');

/**
 * Applications: read the applicant rows for own listings, record Accept/Decline decisions,
 * and hand an accepted applicant over to the chat service (CONTRACTS §4/§5).
 *
 * Accepting now places the person: the unit stops being empty at the same moment it stops being
 * on offer. The bed is chosen *before* the decision is recorded, because recording it is final —
 * a room with nowhere to put them has to be refused while the application is still pending, not
 * after it has been accepted into nothing.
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
      /* Which bed this acceptance will occupy, asked while the row is still pending.
         `beds` comes from the same view `allocate()` will read a moment later, so "free" here
         and "free" there cannot disagree. A unit with no beds set up (a whole flat) is placed
         by the acceptance itself — the row is a room whether or not anybody split it into beds. */
      const accepting = ApplicationController.wantsAccept(req.body);
      const before = accepting ? await this.applicationService.row(me.id, applicationId) : null;
      const beds = accepting && this.housingService
        ? await this.housingService.beds(me, before.listing_id)
        : [];
      const free = beds.filter((bed) => bed.state === 'available');
      if (accepting && beds.length && !free.length) {
        throw HttpError.conflict(
          'Every bed in this room is taken, held or out of service, so there is nowhere to place this applicant yet. '
          + 'Free a bed under Housing, or decline — nothing was decided.',
        );
      }
      let bed = null;
      if (accepting && free.length) {
        const wanted = Number.parseInt(String(req.body.bed_id ?? ''), 10);
        bed = free.find((row) => Number(row.bed_id) === wanted) || (free.length === 1 ? free[0] : null);
        if (!bed) throw HttpError.validation({ bed_id: 'Choose which free bed this applicant goes into' });
      }

      const result = await this.applicationService.decide(me.id, applicationId, req.body, me);
      const accepted = result.to === 'accepted';
      const by = result.letter_channels && result.letter_channels.length
        ? result.letter_channels.map((c) => ({ inapp: 'in-app', email: 'email', sms: 'SMS' }[c] || c)).join(' + ')
        : '';
      const letter = `your acceptance letter went out${by ? ` by ${by}` : ''}.`;

      /* The decision is committed, so a failed placement must not become an error page — the person
         is accepted either way. It is said on the flash instead, in the same shape the rent rail
         uses for a payments outage: accepted, one thing still to do, and where to do it. */
      let placement = null;
      let placementProblem = null;
      if (accepted && bed) {
        try {
          const allocation = await this.housingService.allocate(me, {
            application_id: applicationId,
            bed_id: bed.bed_id,
            move_in_on: before.move_in_date || undefined,
          });
          placement = {
            allocation_id: String(allocation.id),
            bed_id: String(bed.bed_id),
            number: bed.number,
            label: bed.label || '',
          };
        } catch (err) {
          placementProblem = err.message || 'the bed could not be assigned';
          Logger.warn(`application ${applicationId} accepted but not placed: ${placementProblem}`);
        }
      }

      let message;
      if (!accepted) {
        message = 'Applicant declined.';
      } else if (placement) {
        message = `Applicant accepted and placed in bed ${placement.number}`
          + `${placement.label ? ` (${placement.label})` : ''} — held for 72 hours, so the room shows `
          + `reserved to other seekers until you confirm them. ${letter.charAt(0).toUpperCase()}${letter.slice(1)}`;
      } else if (placementProblem) {
        message = `Applicant accepted — ${letter} The bed could not be assigned automatically `
          + `(${placementProblem}). Place them from Housing so the room shows it is taken.`;
      } else if (beds.length) {
        message = `Applicant accepted — ${letter} You can start a chat from the applications list.`;
      } else {
        message = `Applicant accepted — ${letter} This unit has no beds set up, so it is now marked `
          + 'taken as a whole.';
      }

      return this.done(req, res, {
        message,
        redirect: '/applications',
        json: {
          application: this.applicationService.toApi(result.application),
          from: result.from,
          to: result.to,
          event_id: result.event_id ? String(result.event_id) : null,
          notified: Boolean(result.notified),
          letter: result.letter || '',
          letter_channels: result.letter_channels || [],
          placement,
          placement_error: placementProblem,
          links: { chat: `/applications/${applicationId}/chat` },
        },
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: '/applications' });
    }
  }

  /** Accept, in the two spellings `Validators.decision` accepts. */
  static wantsAccept(body = {}) {
    const raw = String(body.decision ?? body.accept ?? '').trim().toLowerCase();
    return raw === 'accept' || raw === 'true';
  }

  /**
   * GET /internal/applications?listing_id=&applicant_id=&status= — CONTRACTS §8.1, for `services/provider`.
   *
   * A thin answer on purpose: the caller is deciding whether a maintenance report is coming from somebody who
   * lives at the address, so it needs the state, the date the landlord decided, and the date the member said
   * yes. `status` is echoed back so a reader that asked for 'accepted' can see it got what it asked for rather
   * than guessing from an empty array, which is the difference between "this person is not a tenant" and
   * "this service could not tell".
   *
   * Both ids are required (see ApplicationService.pair): the route answers one question about one person, and
   * refuses to be a listing-wide applicant dump.
   */
  async internalApplications(req, res) {
    const listingId = Controller.id(req.query.listing_id);
    const applicantId = Controller.id(req.query.applicant_id);
    if (!listingId || !applicantId) {
      throw HttpError.badRequest('listing_id and applicant_id are both required');
    }
    const status = String(req.query.status || '').trim() || null;
    const row = await this.applicationService.pair({ listingId, applicantId, status });
    return Http.ok(res, {
      applications: row ? [{
        id: String(row.id),
        listing_id: String(row.listing_id),
        applicant_id: String(row.applicant_id),
        status: row.status,
        move_in_date: row.move_in_date || null,
        decided_at: row.decided_at || null,
        confirmed_at: row.confirmed_at || null,
      }] : [],
    });
  }

  /**
   * POST /applications/:id/chat — a pending or accepted row. Creates (or re-uses) the conversation
   * in services/chat with the landlord cookie forwarded, then 302s to chat.accofinder.test.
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
