'use strict';
const { Controller } = require('./Controller');
const { Validators } = require('../core/Validators');
const { AvailabilityService } = require('../services/AvailabilityService');

/**
 * The availability calendar (L5) and the block API behind it.
 *
 * A block is what the landlord knows; `available_from` is what the seeker is promised. This
 * controller is the only place that writes a block, and every write goes through
 * AvailabilityService, which republishes the advertised date inside the same transaction when a
 * block overtakes it. The advertised date therefore never needs a confirmation from here — the
 * maths cannot move it earlier (3-states/02-calendar-lanes.md §3).
 */
class AvailabilityController extends Controller {
  /** GET /availability — L5: one property's lanes for one window. */
  async index(req, res) {
    const me = this.user(req);
    const overview = await this.propertyService.overview(me.id);
    const propertyId = Controller.id(req.query.property_id)
      || (overview.options[0] && Controller.id(overview.options[0].id));
    const grid = propertyId
      ? await this.availabilityService.lanes(me.id, propertyId, AvailabilityController.#query(req))
      : null;
    res.render('availability', {
      title: 'Availability',
      heading: 'Availability',
      options: overview.options,
      propertyId,
      totals: overview.totals,
      unassigned: overview.unassigned,
      property: grid && grid.property,
      grid: grid && grid.grid,
      lanes: grid && grid.lanes,
      reasons: AvailabilityService.REASONS,
      active: 'availability',
    });
  }

  /** GET /api/properties/:id/availability — the lane data L5 and the app's M4 both render. */
  async apiProperty(req, res) {
    const me = this.user(req);
    const propertyId = Controller.requireId(req.params.id);
    const { property, grid, lanes } = await this.availabilityService.lanes(me.id, propertyId, AvailabilityController.#query(req));
    res.json(AvailabilityService.toApiGrid(
      { property_id: property.id, property_name: property.name }, grid, lanes));
  }

  /** GET /api/listings/:id/availability — one lane (M4), same fields, same maths. */
  async apiListing(req, res) {
    const me = this.user(req);
    const listingId = Controller.requireId(req.params.id);
    const { listing, grid, lanes } = await this.availabilityService.unitLanes(me.id, listingId, AvailabilityController.#query(req));
    res.json(AvailabilityService.toApiGrid({ property_id: listing.property_id, title: listing.title }, grid, lanes));
  }

  /**
   * POST /listings/:id/blocks + POST /api/listings/:id/blocks — draw a block. The response says
   * which way the advertised date moved, because a silent date change reads as something the
   * calendar did behind the landlord's back (§3's third consequence).
   */
  async saveBlock(req, res) {
    const me = this.user(req);
    const listingId = Controller.requireId(req.params.id);
    const { values, errors } = Validators.block(req.body);
    if (Object.keys(errors).length) {
      return this.fail(req, res, AvailabilityController.#invalid(errors));
    }
    try {
      const result = await this.availabilityService.saveBlock(me.id, {
        listingId,
        startsOn: values.starts_on,
        endsOn: values.ends_on,
        reason: values.reason,
        note: values.note,
      });
      // The same sentence the browser's flash strip shows, carried in the JSON body: a phone that
      // retyped it would be a second implementation of what a block did to a promise.
      const message = AvailabilityController.blockMessage(result, 'Blocked');
      return this.done(req, res, { message, json: result, status: 201 });
    } catch (err) {
      return this.fail(req, res, err);
    }
  }

  /**
   * DELETE /api/blocks/:id (+ the HTML form's POST /blocks/:id/remove). Removing a block can free a
   * unit earlier, but never earlier than the date seekers already see, so this path has no confirm
   * step either.
   */
  async removeBlock(req, res) {
    const me = this.user(req);
    const blockId = Controller.requireId(req.params.id);
    try {
      const result = await this.availabilityService.removeBlock(me.id, blockId);
      let message = 'Block removed.';
      if (result.was_holding_it_back) {
        message = `Block removed. This unit is now free from ${result.next_free}.`;
      } else if (result.date_had_passed) {
        message = `Block removed. Nothing this delete did: ${result.advertised_from} is the date passing, and the unit is free from ${result.next_free}.`;
      }
      return this.done(req, res, { message, json: result });
    } catch (err) {
      return this.fail(req, res, err);
    }
  }

  /** PUT /api/listings/:id/availability/publish — L5's stale strip, one press. */
  async publish(req, res) {
    const me = this.user(req);
    const listingId = Controller.requireId(req.params.id);
    try {
      const result = await this.availabilityService.publish(me.id, listingId);
      const message = `Published ${result.published}. The unit stays live — this narrows what was promised rather than widening it.`;
      return this.done(req, res, { message, json: result });
    } catch (err) {
      return this.fail(req, res, err);
    }
  }

  /** ?month=YYYY-MM wins, then ?from&to; both are clamped by the service, so no range is trusted. */
  static #query(req) {
    return { month: req.query.month || null, from: req.query.from || null, to: req.query.to || null };
  }

  /** Field errors, in the shape the API already answers with, naming the field rather than the form. */
  static #invalid(errors) {
    const first = Object.entries(errors)[0];
    const err = new Error(`${first[0] === 'starts_on' ? 'First day' : first[0] === 'ends_on' ? 'Last day' : first[0]}: ${first[1]}`);
    err.fields = errors;
    return err;
  }

  /** The one sentence that tells the landlord what the write did to the public date. */
  static blockMessage(result, lead = 'Blocked') {
    if (!result.moved) return `${lead}. The advertised date stays at ${result.advertised_from}.`;
    // The write publishes whatever the calendar resolves, which is not always this block's doing.
    // Naming the wrong cause would send a landlord to the wrong range to fix.
    if (result.moved_because === 'calendar') {
      return `${lead}. Your calendar already promised ${result.moved}, so the advertised date now says ${result.moved} instead of ${result.advertised_from}.`;
    }
    if (result.moved_because === 'today') {
      return `${lead}. ${result.advertised_from} had already gone by, so seekers now read ${result.moved} — today.`;
    }
    return `${lead}. The unit is now advertised as free from ${result.moved}, not ${result.advertised_from}.`;
  }
}

module.exports = { AvailabilityController };
