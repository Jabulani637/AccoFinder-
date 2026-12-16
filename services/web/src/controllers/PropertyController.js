'use strict';

const Controller = require('./Controller');
const HttpError = require('../core/HttpError');

/**
 * PropertyController — the building's own page: every room it has on the market, each with
 * its photo, price and availability.
 *
 * A seeker who liked one room in a shared building wants to see the rest of it, and a
 * building whose rooms are part-let needs one page that says which doors are still open. Each
 * room is drawn with the same card as the search results, so the badge, the Apply and the
 * absence of Apply when the room is full are the search page's answers, not a second set.
 */
class PropertyController extends Controller {
  /** @param {{listingService, applicationService, demandService?, promotionService?}} deps */
  constructor(deps) {
    super(deps);
    this.listings = deps.listingService;
    this.applications = deps.applicationService;
    this.demand = deps.demandService || null;
    this.promotions = deps.promotionService || null;
  }

  /** GET /property/:id */
  async show(req, res) {
    const id = Controller.idParam(req.params.id);
    if (!id) throw HttpError.notFound('That property does not exist.');

    const rooms = await this.listings.propertyRooms(id);
    // The same three decorations a search deck gets, from the same services: the seeker's
    // own application state, their hearts, and the one price a promotion is allowed to show.
    await this.applications.attachStatuses(rooms, req.user);
    if (this.demand) await this.demand.decorate(rooms, req.user);
    if (this.promotions) await this.promotions.attach(rooms);

    const open = rooms.filter((room) => room.isOpen);
    const closed = rooms.filter((room) => !room.isOpen);
    const first = rooms[0];
    const property = {
      id,
      name: first.propertyName || first.title,
      area: first.areaLabel || first.city || '',
      city: first.city || '',
    };

    return this.render(req, res, 'property', {
      title: `${property.name} — rooms and availability — AccoFinder`,
      description: `Every room at ${property.name}${property.area ? ` in ${property.area}` : ''}: what is open to apply for and what is already taken.`,
      canonical: `${this.config.publicUrl}${this.urls.property(id)}`,
      activeNav: 'find',
      property,
      rooms,
      openRooms: open,
      closedRooms: closed,
      canSave: Boolean(this.demand && this.demand.canTrack(req.user)),
      savedReturn: Controller.safeNext(req.originalUrl, this.urls.property(id)),
      scripts: ['cards.js'],
    });
  }
}

module.exports = PropertyController;
