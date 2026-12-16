'use strict';
const { Controller } = require('./Controller');
const { HousingRepository } = require('../repositories/HousingRepository');

/**
 * HousingController — /housing: the bedroom inventory, the allocations desk, the tenant register and
 * the placement papers. Every page is scoped to the signed-in landlord by the service; a guessed id
 * is a 404, never somebody else's room.
 */
class HousingController extends Controller {
  static STATUS_WORDS = {
    pending: 'Held (not confirmed)',
    confirmed: 'Confirmed',
    active: 'Checked in',
    completed: 'Checked out',
    cancelled: 'Cancelled',
    transferred: 'Transferred',
  };

  static DOC_WORDS = {
    placement_confirmation: 'Placement confirmation',
    allocation_letter: 'Allocation letter',
    check_in_form: 'Check-in form',
    check_out_form: 'Check-out form',
  };

  /** GET /housing — counts, stale holds, accepted applicants waiting for a bed, live allocations. */
  async index(req, res) {
    const me = this.user(req);
    const out = await this.housing.overview(me);
    res.render('housing', {
      title: 'Housing',
      ...out,
      statusWords: HousingController.STATUS_WORDS,
      holdHours: this.housing.constructor.HOLD_HOURS,
      active: 'housing',
    });
  }

  /** GET /housing/properties/:id — buildings, floors and rooms of one property. */
  async property(req, res) {
    const me = this.user(req);
    const propertyId = Controller.requireId(req.params.id);
    const property = await this.propertyService.find(me.id, propertyId);
    const [buildings, floors, rooms] = await Promise.all([
      this.housing.housing.buildings(me.id, { propertyId }),
      this.housing.housing.floors(me.id),
      this.housing.rooms(me, { propertyId }),
    ]);
    const buildingsHere = buildings;
    res.render('housing-property', {
      title: `${property.name} · Housing`,
      property,
      buildings: buildingsHere,
      floors,
      rooms,
      active: 'housing',
    });
  }

  /** GET /housing/rooms/:id — one room's placement, beds, occupants and a place-tenant form. */
  async room(req, res) {
    const me = this.user(req);
    const listingId = Controller.requireId(req.params.id);
    const out = await this.housing.room(me, listingId);
    const [buildings, floors] = await Promise.all([
      this.housing.housing.buildings(me.id, { propertyId: out.room.property_id }),
      this.housing.housing.floors(me.id),
    ]);
    res.render('housing-room', {
      title: `${out.room.room_number ? `Room ${out.room.room_number}` : out.room.title} · Housing`,
      ...out,
      buildings,
      floors: floors.filter((f) => buildings.some((b) => Number(b.id) === Number(f.building_id))),
      statusWords: HousingController.STATUS_WORDS,
      active: 'housing',
    });
  }

  /** GET /housing/allocations — every allocation, live first. */
  async allocations(req, res) {
    const me = this.user(req);
    const rows = await this.housing.housing.allocations(me.id);
    const awaiting = await this.housing.housing.placeableApplications(me.id);
    const beds = await this.housing.housing.availableBeds(me.id);
    res.render('housing-allocations', {
      title: 'Allocations',
      allocations: rows,
      awaiting,
      beds,
      statusWords: HousingController.STATUS_WORDS,
      active: 'allocations',
    });
  }

  /** GET /housing/allocations/:id — one tenancy, its history, transfers and papers. */
  async allocation(req, res) {
    const me = this.user(req);
    const allocationId = Controller.requireId(req.params.id);
    const out = await this.housing.allocation(me, allocationId);
    res.render('housing-allocation', {
      title: `Allocation ${out.allocation.ref}`,
      ...out,
      statusWords: HousingController.STATUS_WORDS,
      docWords: HousingController.DOC_WORDS,
      docKinds: Object.keys(HousingController.DOC_WORDS),
      active: 'housing',
    });
  }

  /** GET /housing/tenants — the register, with each stay's rent read from payments. */
  async tenants(req, res) {
    const me = this.user(req);
    const out = await this.housing.tenants(me);
    res.render('housing-tenants', {
      title: 'Tenants',
      ...out,
      statusWords: HousingController.STATUS_WORDS,
      active: 'tenants',
    });
  }

  /** GET /housing/documents/:id — the printable paper. */
  async document(req, res) {
    const me = this.user(req);
    const documentId = Controller.requireId(req.params.id);
    const out = await this.housing.document(me, documentId);
    res.render('housing-document', {
      title: `${HousingController.DOC_WORDS[out.document.kind] || out.document.kind} ${out.document.number}`,
      ...out,
      docWords: HousingController.DOC_WORDS,
      statusWords: HousingController.STATUS_WORDS,
    });
  }

  // ------------------------------------------------------------------ writes

  async addBuilding(req, res) {
    const me = this.user(req);
    try {
      const row = await this.housing.addBuilding(me, req.body || {});
      return this.done(req, res, {
        json: { ok: true, building: row },
        message: `“${row.name}” is added.`,
        redirect: `/housing/properties/${row.property_id}`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/housing/properties/${req.body.property_id}` });
    }
  }

  async deleteBuilding(req, res) {
    const me = this.user(req);
    const buildingId = Controller.requireId(req.params.id);
    const propertyId = req.body.property_id;
    try {
      const gone = await this.housing.removeBuilding(me, buildingId);
      return this.done(req, res, {
        json: { ok: true, deleted: gone.id },
        message: `“${gone.name}” is removed.`,
        redirect: `/housing/properties/${propertyId}`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/housing/properties/${propertyId}` });
    }
  }

  async addFloor(req, res) {
    const me = this.user(req);
    const propertyId = req.body.property_id;
    try {
      const row = await this.housing.addFloor(me, req.body || {});
      return this.done(req, res, {
        json: { ok: true, floor: row },
        message: `Floor ${row.level} is added.`,
        redirect: `/housing/properties/${propertyId}`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/housing/properties/${propertyId}` });
    }
  }

  async deleteFloor(req, res) {
    const me = this.user(req);
    const floorId = Controller.requireId(req.params.id);
    const propertyId = req.body.property_id;
    try {
      const gone = await this.housing.removeFloor(me, floorId);
      return this.done(req, res, {
        json: { ok: true, deleted: gone.id },
        message: `Floor ${gone.level} is removed.`,
        redirect: `/housing/properties/${propertyId}`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/housing/properties/${propertyId}` });
    }
  }

  async placeRoom(req, res) {
    const me = this.user(req);
    const listingId = Controller.requireId(req.params.id);
    try {
      const row = await this.housing.placeRoom(me, listingId, req.body || {});
      return this.done(req, res, {
        json: { ok: true, room: row },
        message: row.room_number ? `Room number ${row.room_number} saved.` : 'Placement saved.',
        redirect: `/housing/rooms/${listingId}`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/housing/rooms/${listingId}` });
    }
  }

  async addBed(req, res) {
    const me = this.user(req);
    const listingId = Controller.requireId(req.params.id);
    try {
      const row = await this.housing.addBed(me, listingId, req.body || {});
      return this.done(req, res, {
        json: { ok: true, bed: row },
        message: `Bed ${row.number} added.`,
        redirect: `/housing/rooms/${listingId}`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/housing/rooms/${listingId}` });
    }
  }

  async bedState(req, res) {
    const me = this.user(req);
    const bedId = Controller.requireId(req.params.id);
    const listingId = req.body.listing_id;
    try {
      const row = await this.housing.bedState(me, bedId, req.body || {});
      return this.done(req, res, {
        json: { ok: true, bed: row },
        message: `Bed is now ${row.state}.`,
        redirect: `/housing/rooms/${listingId}`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/housing/rooms/${listingId}` });
    }
  }

  async deleteBed(req, res) {
    const me = this.user(req);
    const bedId = Controller.requireId(req.params.id);
    const listingId = req.body.listing_id;
    try {
      const gone = await this.housing.removeBed(me, bedId);
      return this.done(req, res, {
        json: { ok: true, deleted: gone.id },
        message: `Bed ${gone.number} removed.`,
        redirect: `/housing/rooms/${listingId}`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/housing/rooms/${listingId}` });
    }
  }

  async allocate(req, res) {
    const me = this.user(req);
    try {
      const row = await this.housing.allocate(me, req.body || {});
      return this.done(req, res, {
        json: { ok: true, allocation: row },
        message: `${row.ref} opened for ${row.tenant_name} — bed ${row.bed_number} in ${row.room_title}.`,
        redirect: `/housing/allocations/${row.id}`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: req.body && req.body.return_to ? String(req.body.return_to) : '/housing' });
    }
  }

  async confirm(req, res) {
    const me = this.user(req);
    const allocationId = Controller.requireId(req.params.id);
    try {
      const row = await this.housing.confirm(me, allocationId);
      return this.done(req, res, {
        json: { ok: true, allocation: row },
        message: `${row.ref} is confirmed.`,
        redirect: `/housing/allocations/${allocationId}`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/housing/allocations/${allocationId}` });
    }
  }

  async cancel(req, res) {
    const me = this.user(req);
    const allocationId = Controller.requireId(req.params.id);
    try {
      const row = await this.housing.cancel(me, allocationId, req.body || {});
      return this.done(req, res, {
        json: { ok: true, allocation: row },
        message: `${row.ref} is cancelled and the bed is free again.`,
        redirect: `/housing/allocations/${allocationId}`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/housing/allocations/${allocationId}` });
    }
  }

  async transfer(req, res) {
    const me = this.user(req);
    const allocationId = Controller.requireId(req.params.id);
    try {
      const row = await this.housing.transfer(me, allocationId, req.body || {});
      return this.done(req, res, {
        json: { ok: true, allocation: row },
        message: `Moved to bed ${row.bed_number} in ${row.room_title} — ${row.ref}.`,
        redirect: `/housing/allocations/${row.id}`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/housing/allocations/${allocationId}` });
    }
  }

  async checkIn(req, res) {
    const me = this.user(req);
    const allocationId = Controller.requireId(req.params.id);
    try {
      const row = await this.housing.checkIn(me, allocationId, req.body || {});
      return this.done(req, res, {
        json: { ok: true, allocation: row },
        message: `${row.tenant_name} is checked in — the bed now reads occupied.`,
        redirect: `/housing/allocations/${allocationId}`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/housing/allocations/${allocationId}` });
    }
  }

  async checkOut(req, res) {
    const me = this.user(req);
    const allocationId = Controller.requireId(req.params.id);
    try {
      const row = await this.housing.checkOut(me, allocationId, req.body || {});
      return this.done(req, res, {
        json: { ok: true, allocation: row },
        message: `${row.tenant_name} is checked out and the bed is free.`,
        redirect: `/housing/allocations/${allocationId}`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/housing/allocations/${allocationId}` });
    }
  }

  /** POST /housing/allocations/:id/review — the host's verdict on a resident whose stay has ended. */
  async review(req, res) {
    const me = this.user(req);
    const allocationId = Controller.requireId(req.params.id);
    try {
      await this.housing.review(me, allocationId, req.body || {});
      return this.done(req, res, {
        json: { ok: true },
        message: 'Review saved — other hosts will read it before they accept this resident.',
        redirect: `/housing/allocations/${allocationId}`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/housing/allocations/${allocationId}` });
    }
  }

  async issueDocument(req, res) {
    const me = this.user(req);
    const allocationId = Controller.requireId(req.params.id);
    try {
      const document = await this.housing.issueDocument(me, allocationId, req.body || {});
      return this.done(req, res, {
        json: { ok: true, document },
        message: `${HousingController.DOC_WORDS[document.kind] || 'Document'} ${document.number} is ready to print.`,
        redirect: `/housing/documents/${document.id}`,
      });
    } catch (err) {
      return this.fail(req, res, err, { redirect: `/housing/allocations/${allocationId}` });
    }
  }
}

HousingController.REPOSITORY_STATES = HousingRepository.STATES;

module.exports = { HousingController };
