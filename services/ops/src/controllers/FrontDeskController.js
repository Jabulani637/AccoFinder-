'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * FrontDeskController — bookings, the guest register, the folio and receipts.
 * The desk is the owner's and manager's surface; a housekeeper gets a 403 here and
 * works the cleaning board instead (the property's money is not his to see).
 */
class FrontDeskController {
  constructor({ bookings }) {
    this.bookings = bookings;
  }

  assertDesk(scope) {
    if (scope.isHousekeeper) throw HttpError.forbidden('The front desk is for the owner and managers');
  }

  // ---------------------------------------------------------------- bookings

  list = async (req, res) => {
    this.assertDesk(req.scope);
    const tab = String(req.query.tab || 'all');
    const q = String(req.query.q || '');
    const rows = await this.bookings.list(req.scope, { tab, q });
    res.render('bookings', {
      title: 'Front desk', user: req.user, scope: req.scope, rows, tab, q, active: 'bookings',
    });
  };

  newForm = async (req, res) => {
    this.assertDesk(req.scope);
    const rooms = await this.bookings.rooms(req.scope);
    res.render('booking_new', {
      title: 'New booking',
      user: req.user,
      scope: req.scope,
      rooms,
      today: new Date().toISOString().slice(0, 10),
      form: {
        check_in: String(req.query.check_in || new Date().toISOString().slice(0, 10)),
        check_out: String(req.query.check_out || ''),
        room_listing_id: String(req.query.room || ''),
      },
      error: null,
      active: 'bookings',
    });
  };

  create = async (req, res) => {
    this.assertDesk(req.scope);
    const form = { ...req.body };
    try {
      const booking = await this.bookings.create(req.scope, form, req.user.id);
      return res.redirect(303, `/bookings/${booking.id}`);
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        const rooms = await this.bookings.rooms(req.scope);
        return res.status(err.status).render('booking_new', {
          title: 'New booking', user: req.user, scope: req.scope, rooms,
          today: new Date().toISOString().slice(0, 10),
          form, error: err.message, active: 'bookings',
        });
      }
      throw err;
    }
  };

  async renderDetail(req, res, extra = {}) {
    const data = await this.bookings.detail(req.scope, req.params.id);
    return res.status(extra.status || 200).render('booking_detail', {
      title: `${data.booking.ref}`, user: req.user, scope: req.scope, ...data,
      error: extra.error || null, active: 'bookings',
    });
  }

  detail = async (req, res) => {
    this.assertDesk(req.scope);
    return this.renderDetail(req, res);
  };

  action = async (req, res) => {
    this.assertDesk(req.scope);
    const action = String(req.body.action || '');
    try {
      await this.bookings.transition(req.scope, req.params.id, action);
      return res.redirect(303, `/bookings/${req.params.id}`);
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.renderDetail(req, res, { status: err.status, error: err.message });
      }
      throw err;
    }
  };

  addLine = async (req, res) => {
    this.assertDesk(req.scope);
    try {
      await this.bookings.addLine(req.scope, req.params.id, req.body, req.user.id);
      return res.redirect(303, `/bookings/${req.params.id}#folio`);
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.renderDetail(req, res, { status: err.status, error: err.message });
      }
      throw err;
    }
  };

  removeLine = async (req, res) => {
    this.assertDesk(req.scope);
    await this.bookings.removeLine(req.scope, req.params.id, req.params.lineId);
    return res.redirect(303, `/bookings/${req.params.id}#folio`);
  };

  addPayment = async (req, res) => {
    this.assertDesk(req.scope);
    try {
      await this.bookings.addPayment(req.scope, req.params.id, req.body, req.user.id);
      return res.redirect(303, `/bookings/${req.params.id}#payments`);
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.renderDetail(req, res, { status: err.status, error: err.message });
      }
      throw err;
    }
  };

  receipt = async (req, res) => {
    this.assertDesk(req.scope);
    const data = await this.bookings.receipt(req.scope, req.params.id);
    res.render('receipt', {
      title: `Receipt ${data.booking.ref}`,
      user: req.user,
      ...data,
      printedAt: new Date(),
    });
  };

  // ------------------------------------------------------------------ guests

  guests = async (req, res) => {
    this.assertDesk(req.scope);
    const q = String(req.query.q || '');
    const rows = await this.bookings.guests(req.scope, q);
    res.render('guests', {
      title: 'Guest register', user: req.user, scope: req.scope, rows, q, active: 'guests',
    });
  };
}

module.exports = { FrontDeskController };
