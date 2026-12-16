'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * BookingService — reservations, the guest register, the folio and receipts.
 *
 * Allowed transitions are a table, not free text: a booking may only move the way a
 * real desk moves it (enquiry → confirmed → checked_in → checked_out, with cancel and
 * no-show where they make sense). Anything else is a 409, so a stale open tab cannot
 * check out a booking somebody already cancelled.
 *
 * Money is computed here, once: nights × nightly_rate + folio lines − payments.
 */
const TRANSITIONS = {
  enquiry: { confirm: 'confirmed', cancel: 'cancelled' },
  confirmed: { check_in: 'checked_in', cancel: 'cancelled', no_show: 'no_show' },
  checked_in: { check_out: 'checked_out' },
  checked_out: {},
  cancelled: {},
  no_show: {},
};

const METHODS = ['cash', 'card', 'eft', 'other'];
const ID_TYPES = ['sa_id', 'passport', 'other'];
const LINE_KINDS = ['extra', 'meal', 'damage', 'discount'];

class BookingService {
  constructor({ bookings, db, logger }) {
    this.bookings = bookings;
    this.db = db;
    this.logger = logger;
  }

  static money(booking, lines = [], payments = []) {
    const nights = Math.max(0, Number(booking.nights || 0));
    const rate = Number(booking.nightly_rate || 0);
    const room = nights * rate;
    const extras = lines.reduce((sum, l) => sum + Number(l.amount || 0), 0);
    const paid = payments.reduce((sum, p) => sum + (p.kind === 'refund' ? -Number(p.amount || 0) : Number(p.amount || 0)), 0);
    const total = room + extras;
    return {
      nights, rate, room, extras, total, paid, balance: total - paid,
    };
  }

  list(scope, { tab = 'all', q = '' } = {}) {
    return this.bookings.list(scope.property.id, tab, q);
  }

  async detail(scope, id) {
    const booking = await this.bookings.find(id, scope.property.id);
    if (!booking) throw HttpError.notFound('booking');
    const [lines, payments] = await Promise.all([
      this.bookings.linesOf(booking.id),
      this.bookings.paymentsOf(booking.id),
    ]);
    return { booking, lines, payments, money: BookingService.money(booking, lines, payments) };
  }

  guests(scope, q = '') {
    return this.bookings.guestsOf(scope.property.id, q);
  }

  async create(scope, input, actorId) {
    const roomId = Number.parseInt(String(input.room_listing_id || ''), 10) || null;
    const room = roomId ? (await this.rooms(scope)).find((r) => r.id === roomId) : null;
    if (!room) throw HttpError.badRequest('invalid_room', 'Choose one of this property’s rooms');

    const checkIn = BookingService.date(input.check_in, 'check-in');
    const checkOut = BookingService.date(input.check_out, 'check-out');
    if (!checkIn || !checkOut) throw HttpError.badRequest('invalid_dates', 'Choose both the arrival and the departure date');
    if (checkOut <= checkIn) throw HttpError.badRequest('invalid_dates', 'The departure must be after the arrival');

    const guests = Number.parseInt(String(input.guests || '1'), 10);
    if (!Number.isFinite(guests) || guests < 1 || guests > 50) {
      throw HttpError.badRequest('invalid_guests', 'Guests must be between 1 and 50');
    }
    const rate = input.nightly_rate === '' || input.nightly_rate === undefined
      ? Number(room.rent_zar || 0)
      : Number(input.nightly_rate);
    if (!Number.isFinite(rate) || rate < 0) throw HttpError.badRequest('invalid_rate', 'The nightly rate must be zero or more');

    const fullName = String(input.full_name || '').trim();
    if (fullName.length < 2) throw HttpError.badRequest('invalid_guest', 'Enter the guest’s full name');
    const email = String(input.email || '').trim().toLowerCase();
    if (email && !/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(email)) {
      throw HttpError.badRequest('invalid_email', 'The guest’s email does not look valid');
    }
    const idType = ID_TYPES.includes(input.id_type) ? input.id_type : 'sa_id';
    const guest = {
      fullName,
      idType,
      idNumber: String(input.id_number || '').trim(),
      phone: String(input.phone || '').trim(),
      email,
      vehicleReg: String(input.vehicle_reg || '').trim().toUpperCase(),
      notes: String(input.notes || '').trim().slice(0, 1000),
    };
    const status = ['enquiry', 'confirmed'].includes(input.status) ? input.status : 'confirmed';
    const source = ['phone', 'walk_in', 'email', 'online', 'agent', 'other'].includes(input.source) ? input.source : 'phone';

    return this.db.withTransaction(async (tx) => {
      const existing = await this.bookings.findGuestByEmail(scope.property.id, email);
      const guestRow = existing
        ? await this.bookings.updateGuest(tx, existing.id, guest)
        : await this.bookings.insertGuest(tx, { ...guest, landlordId: scope.landlordId, propertyId: scope.property.id });
      const booking = await this.bookings.insertBooking(tx, {
        landlordId: scope.landlordId,
        propertyId: scope.property.id,
        roomListingId: room.id,
        guestId: guestRow.id,
        checkIn,
        checkOut,
        guests,
        nightlyRate: rate,
        status,
        source,
        notes: String(input.booking_notes || '').trim().slice(0, 1000),
        createdBy: actorId,
      });
      this.logger.info(`booking created ${booking.ref} property=${scope.property.id} by=${actorId}`);
      return booking;
    });
  }

  async transition(scope, id, action) {
    const booking = await this.bookings.find(id, scope.property.id);
    if (!booking) throw HttpError.notFound('booking');
    const next = (TRANSITIONS[booking.status] || {})[action];
    if (!next) {
      throw HttpError.conflict('invalid_transition', `A ${booking.status.replace('_', ' ')} booking cannot be marked ${action.replace('_', ' ')}`);
    }
    return this.bookings.setStatus(this.db, booking.id, scope.property.id, next);
  }

  async addLine(scope, id, input, actorId) {
    const booking = await this.bookings.find(id, scope.property.id);
    if (!booking) throw HttpError.notFound('booking');
    const kind = LINE_KINDS.includes(input.kind) ? input.kind : 'extra';
    const description = String(input.description || '').trim();
    if (description.length < 2) throw HttpError.badRequest('invalid_line', 'Describe the charge');
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 1000000) {
      throw HttpError.badRequest('invalid_amount', 'Enter a charge amount');
    }
    const signed = kind === 'discount' ? -Math.abs(amount) : amount;
    return this.bookings.addLine(booking.id, { kind, description, amount: signed, addedBy: actorId });
  }

  async removeLine(scope, id, lineId) {
    const booking = await this.bookings.find(id, scope.property.id);
    if (!booking) throw HttpError.notFound('booking');
    await this.bookings.removeLine(booking.id, lineId);
  }

  async addPayment(scope, id, input, actorId) {
    const booking = await this.bookings.find(id, scope.property.id);
    if (!booking) throw HttpError.notFound('booking');
    if (['cancelled', 'no_show'].includes(booking.status)) {
      throw HttpError.conflict('booking_closed', 'That booking is closed — reopen it first');
    }
    const amount = Number(input.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000) {
      throw HttpError.badRequest('invalid_amount', 'Enter the amount received');
    }
    const method = METHODS.includes(input.method) ? input.method : 'cash';
    const kind = input.kind === 'balance' ? 'balance' : 'deposit';
    return this.bookings.addPayment(booking.id, {
      kind,
      amount,
      method,
      reference: String(input.reference || '').trim().slice(0, 120),
      receivedBy: actorId,
      notes: String(input.notes || '').trim().slice(0, 500),
    });
  }

  async receipt(scope, id) {
    const data = await this.detail(scope, id);
    return { ...data, property: scope.property };
  }

  async rooms(scope) {
    const rows = await this.bookings.rooms(scope.property.id);
    return rows.map((r) => ({ ...r, id: Number(r.id) }));
  }

  static date(value, name) {
    const raw = String(value || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
    const d = new Date(`${raw}T00:00:00Z`);
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw) {
      throw HttpError.badRequest('invalid_dates', `The ${name} date is not valid`);
    }
    return raw;
  }
}

module.exports = { BookingService };
