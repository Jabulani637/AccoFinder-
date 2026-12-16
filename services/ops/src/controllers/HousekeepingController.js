'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * HousekeepingController — the board every ops role can work: housekeepers move
 * rooms through the day, managers oversee the same page, and the supply cupboard,
 * lost-property shelf and maintenance log sit under it.
 */
class HousekeepingController {
  constructor({ housekeeping }) {
    this.housekeeping = housekeeping;
  }

  render = async (req, res, { status = 200, error = null, form = {} } = {}) => {
    const data = await this.housekeeping.board(req.scope, req.query.date);
    return res.status(status).render('housekeeping', {
      title: 'Housekeeping',
      user: req.user,
      scope: req.scope,
      ...data,
      error,
      form,
      active: 'housekeeping',
    });
  };

  static back(req, hash) {
    const date = String((req.body && req.body.date) || '');
    const params = new URLSearchParams();
    if (date) params.set('date', date);
    if (req.scope.properties.length > 1) params.set('property', req.scope.property.id);
    const qs = params.toString();
    return `/housekeeping${qs ? `?${qs}` : ''}${hash ? `#${hash}` : ''}`;
  }

  async attempt(req, res, work, { hash, form } = {}) {
    try {
      await work();
      return res.redirect(303, HousekeepingController.back(req, hash));
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) {
        return this.render(req, res, { status: err.status, error: err.message, form });
      }
      throw err;
    }
  }

  page = async (req, res) => this.render(req, res);

  setRoom = async (req, res) => this.attempt(
    req, res,
    () => this.housekeeping.setRoomState(req.scope, req.params.listingId, req.body, req.user.id),
    { hash: 'rooms', form: req.body },
  );

  addSupply = async (req, res) => this.attempt(
    req, res,
    () => this.housekeeping.addSupply(req.scope, req.body, req.user.id),
    { hash: 'supplies', form: req.body },
  );

  updateSupply = async (req, res) => this.attempt(
    req, res,
    () => this.housekeeping.updateSupply(req.scope, req.params.id, req.body, req.user.id),
    { hash: 'supplies' },
  );

  addLost = async (req, res) => this.attempt(
    req, res,
    () => this.housekeeping.addLostItem(req.scope, req.body, req.user.id),
    { hash: 'lost', form: req.body },
  );

  lostStatus = async (req, res) => this.attempt(
    req, res,
    () => this.housekeeping.setLostStatus(req.scope, req.params.id, req.body),
    { hash: 'lost' },
  );

  addFault = async (req, res) => this.attempt(
    req, res,
    () => this.housekeeping.addFault(req.scope, req.body, req.user.id),
    { hash: 'faults', form: req.body },
  );

  faultStatus = async (req, res) => this.attempt(
    req, res,
    () => this.housekeeping.setFaultStatus(req.scope, req.params.id, req.body),
    { hash: 'faults' },
  );
}

module.exports = { HousekeepingController };
