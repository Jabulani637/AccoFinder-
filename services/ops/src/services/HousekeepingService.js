'use strict';
const { HttpError } = require('../core/HttpError');

const ROOM_STATES = ['to_clean', 'cleaning', 'inspected', 'ready'];
const LOST_STATES = ['stored', 'returned', 'disposed'];
const FAULT_STATES = ['open', 'in_progress', 'fixed'];

/**
 * HousekeepingService — the board a housekeeper works and the manager oversees.
 * Every write is narrowed to this property first, so an id from another building
 * is a 404 even when it exists.
 */
class HousekeepingService {
  constructor({ housekeeping, logger }) {
    this.housekeeping = housekeeping;
    this.logger = logger;
  }

  static int(value, { min = 0, max = 1000000, fallback = null } = {}) {
    const n = Number.parseInt(String(value ?? ''), 10);
    if (!Number.isFinite(n) || n < min || n > max) {
      if (fallback !== null) return fallback;
      throw HttpError.badRequest('invalid_input', 'That number is outside the allowed range');
    }
    return n;
  }

  static text(value, max, field) {
    const s = String(value || '').replace(/\s+/g, ' ').trim();
    if (s.length > max) throw HttpError.badRequest('invalid_input', `${field} must be ${max} characters or fewer`);
    return s;
  }

  static today() {
    return new Date().toISOString().slice(0, 10);
  }

  static date(value, { fallback = null } = {}) {
    if (!value) {
      if (fallback) return fallback;
      throw HttpError.badRequest('invalid_input', 'Pick a date');
    }
    const s = String(value).slice(0, 10);
    const d = new Date(`${s}T00:00:00Z`);
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) {
      throw HttpError.badRequest('invalid_input', 'That date is not a real day');
    }
    return s;
  }

  async board(scope, dateInput) {
    const onDate = HousekeepingService.date(dateInput, { fallback: HousekeepingService.today() });
    const [rooms, supplies, lost, faults] = await Promise.all([
      this.housekeeping.board(scope.property.id, onDate),
      this.housekeeping.supplies(scope.property.id),
      this.housekeeping.lostItems(scope.property.id),
      this.housekeeping.faults(scope.property.id),
    ]);

    const count = (state) => rooms.filter((r) => r.state === state).length;
    return {
      date: onDate,
      rooms,
      supplies,
      lost,
      faults,
      counts: {
        rooms: rooms.length,
        toClean: count('to_clean'),
        cleaning: count('cleaning'),
        inspected: count('inspected'),
        ready: count('ready'),
        suppliesLow: supplies.filter((s) => Number(s.qty) <= Number(s.min_qty)).length,
        faultsOpen: faults.filter((f) => f.status !== 'fixed').length,
        lostStored: lost.filter((l) => l.status === 'stored').length,
      },
    };
  }

  async setRoomState(scope, listingId, input, actorId) {
    const id = HousekeepingService.int(listingId, { min: 1, fallback: null });
    if (!id) throw HttpError.badRequest('invalid_input', 'Pick a room');
    const room = await this.housekeeping.roomOf(scope.property.id, id);
    if (!room) throw HttpError.notFound('room');
    const state = String(input.state || '');
    if (!ROOM_STATES.includes(state)) throw HttpError.badRequest('invalid_input', 'Unknown cleaning state');
    const notes = HousekeepingService.text(input.notes, 500, 'Note');
    const onDate = HousekeepingService.date(input.date, { fallback: HousekeepingService.today() });
    const row = await this.housekeeping.setRoomState(scope.property.id, id, onDate, { state, notes }, actorId);
    this.logger.info(`housekeeping property=${scope.property.id} room=${id} ${state} by=${actorId}`);
    return row;
  }

  async addSupply(scope, input, actorId) {
    const item = HousekeepingService.text(input.item, 80, 'Item');
    if (!item) throw HttpError.badRequest('invalid_input', 'Say what the stock item is');
    const qty = HousekeepingService.int(input.qty ?? 0);
    const minQty = HousekeepingService.int(input.min_qty ?? 0);
    return this.housekeeping.upsertSupply(scope.property.id, { item, qty, minQty }, actorId);
  }

  async updateSupply(scope, id, input, actorId) {
    const supplyId = HousekeepingService.int(id, { min: 1 });
    const qty = HousekeepingService.int(input.qty ?? 0);
    const minQty = HousekeepingService.int(input.min_qty ?? 0);
    const row = await this.housekeeping.updateSupply(scope.property.id, supplyId, { qty, minQty }, actorId);
    if (!row) throw HttpError.notFound('stock item');
    return row;
  }

  async addLostItem(scope, input, actorId) {
    const description = HousekeepingService.text(input.description, 300, 'Description');
    if (!description) throw HttpError.badRequest('invalid_input', 'Describe what was found');
    const heldBy = HousekeepingService.text(input.held_by, 120, 'Held by');
    const notes = HousekeepingService.text(input.notes, 300, 'Note');
    const foundOn = HousekeepingService.date(input.found_on, { fallback: HousekeepingService.today() });
    const roomListingId = input.room_listing_id
      ? HousekeepingService.int(input.room_listing_id, { min: 1 })
      : null;
    if (roomListingId && !(await this.housekeeping.roomOf(scope.property.id, roomListingId))) {
      throw HttpError.notFound('room');
    }
    return this.housekeeping.addLostItem(
      scope.property.id,
      { roomListingId, foundOn, description, heldBy, notes },
      actorId,
    );
  }

  async setLostStatus(scope, id, input) {
    const itemId = HousekeepingService.int(id, { min: 1 });
    const status = String(input.status || '');
    if (!LOST_STATES.includes(status)) throw HttpError.badRequest('invalid_input', 'Unknown lost-property status');
    const row = await this.housekeeping.setLostStatus(scope.property.id, itemId, status);
    if (!row) throw HttpError.notFound('lost-property item');
    return row;
  }

  async addFault(scope, input, actorId) {
    const title = HousekeepingService.text(input.title, 140, 'Title');
    if (!title) throw HttpError.badRequest('invalid_input', 'Say what is broken');
    const detail = HousekeepingService.text(input.detail, 1000, 'Detail');
    const roomListingId = input.room_listing_id
      ? HousekeepingService.int(input.room_listing_id, { min: 1 })
      : null;
    if (roomListingId && !(await this.housekeeping.roomOf(scope.property.id, roomListingId))) {
      throw HttpError.notFound('room');
    }
    return this.housekeeping.addFault(scope.property.id, { roomListingId, title, detail }, actorId);
  }

  async setFaultStatus(scope, id, input) {
    const faultId = HousekeepingService.int(id, { min: 1 });
    const status = String(input.status || '');
    if (!FAULT_STATES.includes(status)) throw HttpError.badRequest('invalid_input', 'Unknown fault status');
    const costGiven = input.cost !== '' && input.cost !== undefined && input.cost !== null;
    const cost = costGiven ? Math.round(Number(input.cost)) : null;
    if (costGiven && (!Number.isFinite(cost) || cost < 0 || cost > 1000000)) {
      throw HttpError.badRequest('invalid_input', 'Repair cost must be a number between 0 and 1 000 000');
    }
    const row = await this.housekeeping.setFaultStatus(scope.property.id, faultId, { status, cost });
    if (!row) throw HttpError.notFound('fault');
    return row;
  }
}

module.exports = { HousekeepingService };
