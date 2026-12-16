'use strict';
const { HttpError } = require('../core/HttpError');
const { Validators } = require('../core/Validators');
const { HousingRepository } = require('../repositories/HousingRepository');

/**
 * HousingService — the rules behind the bedroom inventory and the tenancies that hang off it.
 *
 * The database already enforces the hard ones (one live allocation per bed, one per student, a bed
 * belongs to its room, a student is the applicant). This class owns the judgement calls layered on
 * top: a room number must be free on its floor, a bed with a tenant cannot be retired, a transfer
 * closes one allocation and opens another in the same transaction, and a hold that has sat unconfirmed
 * for three days is reported so the landlord can release it rather than leaving a bed blocked forever.
 *
 * Money always comes from payments: the lease is opened when an application is accepted, and this
 * service only links the allocation to that lease by matching the stay it already holds.
 */
class HousingService {
  static HOLD_HOURS = 72;
  static DOC_CODES = {
    placement_confirmation: 'PLACE',
    allocation_letter: 'ALLO',
    check_in_form: 'CIN',
    check_out_form: 'COUT',
  };

  constructor({ housing, pay }) {
    this.housing = housing;
    this.pay = pay;
  }

  static id(raw, label = 'id') {
    const n = Number.parseInt(String(raw), 10);
    if (!Number.isInteger(n) || n <= 0) throw HttpError.badRequest(`Expected a numeric ${label}`);
    return n;
  }

  static date(raw, { required = false, label = 'date' } = {}) {
    const s = String(raw ?? '').trim();
    if (!s) {
      if (required) throw HttpError.validation({ [label]: 'Pick a date' });
      return null;
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) {
      throw HttpError.validation({ [label]: 'Use a date like 2026-03-01' });
    }
    return s;
  }

  static money(raw, { fallback = 0, label = 'amount' } = {}) {
    if (raw === undefined || raw === null || String(raw).trim() === '') return Number(fallback) || 0;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) throw HttpError.validation({ [label]: 'Use an amount in rand, 0 or more' });
    return Math.round(n * 100) / 100;
  }

  static text(raw, { max = 2000, min = 0, label = 'text' } = {}) {
    const s = String(raw ?? '').replace(/\s+/g, ' ').trim();
    if (s.length < min) throw HttpError.validation({ [label]: `Write at least ${min} characters` });
    return s.slice(0, max);
  }

  static today() {
    // Local calendar day, not UTC: a South African landlord at 01:00 is still on the day they see.
    return Validators.dateOnly(new Date());
  }

  /** PG's unique violations are rules the database refused; say which rule in the landlord's words. */
  static translate(err) {
    if (err && err.code === '23505') {
      const byConstraint = {
        building_name_per_property_key: 'A building with that name is already on this property.',
        floor_building_level_key: 'That floor already exists in this building.',
        bed_listing_id_number_key: 'That bed number already exists in this room.',
        listing_room_number_key: 'That room number is already used on this floor.',
        allocation_one_live_per_bed: 'That bed was taken a moment ago — pick another free bed.',
        allocation_one_live_per_student: 'This person already holds a bed. Close that allocation before placing them again.',
        check_in_allocation_id_key: 'This tenant is already checked in.',
        check_out_allocation_id_key: 'This tenant is already checked out.',
        tenant_review_allocation_id_key: 'You have already reviewed this stay.',
      };
      const message = Object.entries(byConstraint).find(([name]) => String(err.constraint || '').includes(name));
      if (message) throw HttpError.conflict(message[1]);
      throw HttpError.conflict('That record already exists.');
    }
    if (err && err.code === '23503') {
      throw HttpError.conflict('Something still points at this record, so it cannot be removed yet.');
    }
    // The allocation table refuses a move-out on or before the move-in day; say that in words
    // instead of printing the constraint name.
    if (err && err.code === '23514') {
      throw HttpError.conflict('The move-out has to be after the move-in day.');
    }
    throw err;
  }

  // ------------------------------------------------------------------ reading

  async overview(user) {
    const [summary, rooms, stale, awaiting, allocations] = await Promise.all([
      this.housing.summary(user.id),
      this.housing.rooms(user.id),
      this.housing.staleHolds(user.id, HousingService.HOLD_HOURS),
      this.housing.placeableApplications(user.id),
      this.housing.allocations(user.id, { live: true }),
    ]);
    return { summary, rooms, stale, awaiting, allocations };
  }

  async rooms(user, { propertyId = null } = {}) {
    return this.housing.rooms(user.id, { propertyId: propertyId ? HousingService.id(propertyId) : null });
  }

  /**
   * A room's beds, for the acceptance form to choose from. Read from `housing.bed_state` like
   * everything else so "free" means what `allocate()` will mean a moment later.
   */
  async beds(user, listingId) {
    return this.housing.beds(user.id, HousingService.id(listingId, 'listing'));
  }

  /** One room: the view row, its beds and the two pickers its page posts. */
  async room(user, listingId) {
    const room = await this.housing.room(user.id, listingId);
    if (!room) throw HttpError.notFound('That room is not yours');
    const [beds, placeable] = await Promise.all([
      this.housing.beds(user.id, room.listing_id),
      this.housing.placeableApplications(user.id, { listingId: room.listing_id }),
    ]);
    return { room, beds, placeable };
  }

  async allocation(user, allocationId) {
    const row = await this.housing.allocation(user.id, allocationId);
    if (!row) throw HttpError.notFound('That allocation is not yours');
    const [history, transfers, documents, beds, rent, reputation] = await Promise.all([
      this.housing.history(user.id, allocationId),
      this.housing.transfers(user.id, allocationId),
      this.housing.documents(user.id, allocationId),
      this.housing.availableBeds(user.id),
      this.pay.hostRent(user.id, { limit: 100 }),
      this.reputation(row.student_user_id),
    ]);
    // The lease payments opened at acceptance is matched, not copied: one stay, read from its owner.
    const stay = (rent.leases || []).find((l) => l && l.lease
      && Number(l.lease.resident_user_id) === Number(row.student_user_id)
      && Number(l.listing_id) === Number(row.listing_id));
    return {
      allocation: { ...row, lease: stay ? stay.lease : null, rent_summary: stay || null },
      history, transfers, documents, beds, reputation,
      rentProblem: rent.ok ? null : rent.problem,
    };
  }

  /** The tenant register: every live allocation, with its stay's money when payments answers. */
  async tenants(user) {
    const [rows, rent] = await Promise.all([
      this.housing.allocations(user.id, { live: true }),
      this.pay.hostRent(user.id, { limit: 100 }),
    ]);
    const byStay = new Map();
    for (const stay of rent.leases || []) {
      if (!stay || !stay.lease) continue;
      byStay.set(`${stay.lease.resident_user_id}:${stay.listing_id}`, stay);
    }
    const tenants = rows.map((row) => {
      const stay = byStay.get(`${row.student_user_id}:${row.listing_id}`) || null;
      return { ...row, stay };
    });
    return { tenants, rentProblem: rent.ok ? null : rent.problem };
  }

  /**
   * What is known about a person before a host decides on them: their stays (with the property each
   * one was at, so "other properties" is visible) and every review other hosts have left, plus the
   * average others gave. Read by the decision page and by a stay's own page — one shape for both, so
   * the two screens cannot tell a different story about the same applicant.
   */
  async reputation(studentUserId) {
    const tenantUserId = HousingService.id(studentUserId, 'applicant');
    const [stays, reviews] = await Promise.all([
      this.housing.staysForStudent(tenantUserId),
      this.housing.reviewsForStudent(tenantUserId),
    ]);
    const ratings = reviews.map((r) => Number(r.rating)).filter((n) => Number.isFinite(n));
    const average = ratings.length
      ? Math.round((ratings.reduce((sum, n) => sum + n, 0) / ratings.length) * 10) / 10
      : null;
    return { stays, reviews, average, count: reviews.length };
  }

  // ----------------------------------------------------------------- buildings

  async addBuilding(user, input = {}) {
    const propertyId = HousingService.id(input.property_id, 'property');
    const name = HousingService.text(input.name, { min: 1, max: 80, label: 'name' });
    try {
      return await this.housing.createBuilding(user.id, { propertyId, name, description: HousingService.text(input.description, { max: 500 }) });
    } catch (err) { HousingService.translate(err); }
  }

  async removeBuilding(user, buildingId) {
    const building = await this.housing.building(user.id, buildingId);
    if (!building) throw HttpError.notFound('That building is not yours');
    const rooms = await this.housing.buildingRoomCount(buildingId);
    if (rooms) {
      throw HttpError.conflict(`“${building.name}” still holds ${rooms} room${rooms === 1 ? '' : 's'}. Move them to another building first.`);
    }
    try {
      return await this.housing.deleteBuilding(user.id, buildingId);
    } catch (err) { HousingService.translate(err); }
  }

  async addFloor(user, input = {}) {
    const buildingId = HousingService.id(input.building_id, 'building');
    const level = Number.parseInt(String(input.level), 10);
    if (!Number.isInteger(level) || level < -10 || level > 200) {
      throw HttpError.validation({ level: 'Give the floor a number, for example 0 for ground' });
    }
    try {
      return await this.housing.createFloor(user.id, { buildingId, level, name: HousingService.text(input.name, { max: 40 }) });
    } catch (err) { HousingService.translate(err); }
  }

  async removeFloor(user, floorId) {
    const floor = await this.housing.floor(user.id, floorId);
    if (!floor) throw HttpError.notFound('That floor is not yours');
    const rooms = await this.housing.floorRoomCount(floorId);
    if (rooms) {
      throw HttpError.conflict(`Floor ${floor.level} still has ${rooms} room${rooms === 1 ? '' : 's'} on it. Move them first.`);
    }
    try {
      return await this.housing.deleteFloor(user.id, floorId);
    } catch (err) { HousingService.translate(err); }
  }

  // --------------------------------------------------------------------- rooms

  /** Place a room inside a building/floor and give it its number. Empty building/floor clears them. */
  async placeRoom(user, listingId, input = {}) {
    const listing = await this.housing.listing(user.id, listingId);
    if (!listing) throw HttpError.notFound('That room is not yours');

    const roomNumber = HousingService.text(input.room_number, { max: 20 });
    let buildingId = null;
    let floorId = null;

    if (input.building_id !== undefined && String(input.building_id) !== '') {
      buildingId = HousingService.id(input.building_id, 'building');
      const building = await this.housing.building(user.id, buildingId);
      if (!building) throw HttpError.validation({ building_id: 'That building is not yours' });
      if (Number(building.property_id) !== Number(listing.property_id)) {
        throw HttpError.validation({ building_id: 'That building belongs to another property' });
      }
    }
    if (input.floor_id !== undefined && String(input.floor_id) !== '') {
      floorId = HousingService.id(input.floor_id, 'floor');
      const floor = await this.housing.floor(user.id, floorId);
      if (!floor) throw HttpError.validation({ floor_id: 'That floor is not yours' });
      if (buildingId === null) buildingId = Number(floor.building_id);
      if (Number(floor.building_id) !== Number(buildingId)) {
        throw HttpError.validation({ floor_id: 'That floor is not in the building you picked' });
      }
    }
    try {
      return await this.housing.setPlacement(user.id, listingId, { buildingId, floorId, roomNumber });
    } catch (err) { HousingService.translate(err); }
  }

  async addBed(user, listingId, input = {}) {
    const room = await this.housing.room(user.id, listingId);
    if (!room) throw HttpError.notFound('That room is not yours');
    const raw = String(input.number ?? '').trim();
    let number;
    if (raw === '') {
      number = await this.housing.nextBedNumber(listingId);
    } else {
      number = Number.parseInt(raw, 10);
      if (!Number.isInteger(number) || number < 1 || number > 99) {
        throw HttpError.validation({ number: 'Give the bed a number from 1 to 99' });
      }
    }
    try {
      return await this.housing.addBed(user.id, listingId, { number, label: HousingService.text(input.label, { max: 40 }) });
    } catch (err) { HousingService.translate(err); }
  }

  async bedState(user, bedId, input = {}) {
    const bed = await this.housing.bed(user.id, bedId);
    if (!bed) throw HttpError.notFound('That bed is not yours');
    const state = String(input.state || '');
    if (!HousingRepository.STATES.includes(state)) {
      throw HttpError.validation({ state: 'Choose active, maintenance or retired' });
    }
    if (bed.allocation_id && state !== 'active') {
      throw HttpError.conflict('A bed with a live allocation cannot be taken out of service. Finish that tenancy first.');
    }
    try {
      return await this.housing.setBedState(user.id, bedId, { state, note: HousingService.text(input.note, { max: 200 }) });
    } catch (err) { HousingService.translate(err); }
  }

  async removeBed(user, bedId) {
    const bed = await this.housing.bed(user.id, bedId);
    if (!bed) throw HttpError.notFound('That bed is not yours');
    if (await this.housing.bedAllocationCount(bedId)) {
      throw HttpError.conflict('This bed has allocation history that the desk keeps. Retire it instead of deleting it.');
    }
    try {
      return await this.housing.deleteBed(user.id, bedId);
    } catch (err) { HousingService.translate(err); }
  }

  // ---------------------------------------------------------------- allocations

  /**
   * Put an accepted applicant into a free bed of the room they applied for.
   *
   * The first allocation is for the applied-for room (the schema note says so); a move to another
   * room is a transfer, which keeps the application and rewrites the bed. `confirm` places it as a
   * confirmed allocation straight away; otherwise it is a hold the landlord confirms later.
   */
  async allocate(user, input = {}) {
    const applicationId = HousingService.id(input.application_id, 'application');
    const bedId = HousingService.id(input.bed_id, 'bed');

    const application = await this.housing.acceptedApplication(user.id, applicationId);
    if (!application) throw HttpError.notFound('That application is not on one of your rooms');
    if (application.status !== 'accepted') {
      throw HttpError.conflict('Accept the application first — a bed is placed under an accepted applicant.');
    }
    const bed = await this.housing.bed(user.id, bedId);
    if (!bed) throw HttpError.notFound('That bed is not yours');
    if (Number(bed.listing_id) !== Number(application.listing_id)) {
      throw HttpError.validation({ bed_id: 'This applicant applied for another room. Place them there, or transfer afterwards.' });
    }
    if (bed.state !== 'available') {
      throw HttpError.conflict(`Bed ${bed.number} is ${bed.state}, not free.`);
    }
    const live = await this.housing.liveAllocationForStudent(application.applicant_id);
    if (live) throw HttpError.conflict(`This person already holds ${live.ref}. Close that allocation first.`);

    const moveInOn = HousingService.date(input.move_in_on, { label: 'move_in_on' })
      || application.move_in_date || HousingService.today();
    const rentZar = HousingService.money(
      input.rent_zar ?? application.agreed_rent_zar ?? application.quoted_rent_zar ?? application.rent_zar,
      { label: 'rent_zar' });
    if (rentZar <= 0) throw HttpError.validation({ rent_zar: 'A tenancy needs a monthly rent' });
    const depositZar = HousingService.money(input.deposit_zar, { label: 'deposit_zar' });
    const status = String(input.confirm || '') === '1' || input.confirm === true ? 'confirmed' : 'pending';

    const leaseId = await this.#leaseIdFor(user, application);

    const id = await this.housing.db.tx(async (client) => {
      try {
        const row = await this.housing.insertAllocation(client, {
          applicationId, studentUserId: application.applicant_id, landlordId: user.id,
          listingId: application.listing_id, bedId, moveInOn, rentZar, depositZar, status,
          leaseId, createdBy: user.id,
        });
        await this.housing.addHistory(client, row.id, {
          fromStatus: '', toStatus: status, reason: 'Placed by the landlord',
          byUserId: user.id, snapshot: { bed_id: bedId, move_in_on: moveInOn },
        });
        return row.id;
      } catch (err) { HousingService.translate(err); }
    });
    return this.housing.allocation(user.id, id);
  }

  /** The stay payments opened when the application was accepted, matched by resident + room. */
  async #leaseIdFor(user, application) {
    try {
      const rent = await this.pay.hostRent(user.id, { limit: 100 });
      if (!rent.ok) return null;
      const stay = (rent.leases || []).find((l) => l && l.lease
        && Number(l.lease.resident_user_id) === Number(application.applicant_id)
        && Number(l.listing_id) === Number(application.listing_id));
      return stay ? stay.lease.id : null;
    } catch { return null; }
  }

  async confirm(user, allocationId) {
    const row = await loaded(this, user, allocationId);
    if (row.status !== 'pending') throw HttpError.conflict(`That allocation is already ${row.status}.`);
    await this.housing.db.tx(async (client) => {
      await this.housing.setAllocationStatus(client, allocationId, 'confirmed');
      await this.housing.addHistory(client, allocationId, {
        fromStatus: 'pending', toStatus: 'confirmed', reason: 'Confirmed by the landlord', byUserId: user.id,
      });
    });
    return this.housing.allocation(user.id, allocationId);
  }

  async cancel(user, allocationId, input = {}) {
    const row = await loaded(this, user, allocationId);
    if (!['pending', 'confirmed'].includes(row.status)) {
      throw HttpError.conflict(row.status === 'active'
        ? 'That tenant is checked in — record a check-out instead of cancelling.'
        : `That allocation is already ${row.status}.`);
    }
    const reason = HousingService.text(input.reason, { max: 300 });
    await this.housing.db.tx(async (client) => {
      await this.housing.setAllocationStatus(client, allocationId, 'cancelled');
      await this.housing.addHistory(client, allocationId, {
        fromStatus: row.status, toStatus: 'cancelled', reason, byUserId: user.id,
      });
    });
    return this.housing.allocation(user.id, allocationId);
  }

  /**
   * Move a tenant to another bed. One transaction: the old allocation is closed as 'transferred',
   * the new one opens on the destination bed, and the room_transfer row pairs the two. The student's
   * application is kept, because the room they applied for is not the room they are in now.
   */
  async transfer(user, allocationId, input = {}) {
    const row = await loaded(this, user, allocationId);
    if (!HousingRepository.LIVE_STATUSES.includes(row.status)) {
      throw HttpError.conflict(`A ${row.status} allocation cannot be transferred.`);
    }
    const toBedId = HousingService.id(input.to_bed_id, 'bed');
    if (Number(toBedId) === Number(row.bed_id)) throw HttpError.validation({ to_bed_id: 'Choose a different bed' });
    const toBed = await this.housing.bed(user.id, toBedId);
    if (!toBed) throw HttpError.notFound('That bed is not yours');
    if (toBed.state !== 'available') throw HttpError.conflict(`Bed ${toBed.number} is ${toBed.state}, not free.`);

    const effectiveOn = HousingService.date(input.effective_on, { label: 'effective_on' }) || HousingService.today();
    // pg hands a DATE back as a JS Date; dateOnly reads its local calendar day rather than
    // stringifying the Date ("Thu Dec 03 …") into a nonsense comparison.
    const movedInOn = Validators.dateOnly(row.move_in_on);
    if (effectiveOn <= movedInOn) {
      throw HttpError.validation({ effective_on: 'A transfer has to take effect after the move-in day' });
    }
    const reason = HousingService.text(input.reason, { min: 3, max: 300, label: 'reason' });
    const rentZar = HousingService.money(input.rent_zar ?? row.rent_zar, { label: 'rent_zar' });
    // A resident who moves keeps living there: an active stay stays active on the new bed. Only an
    // unconfirmed hold stays a hold; everything else lands confirmed.
    const newStatus = row.status === 'pending' ? 'pending' : (row.status === 'active' ? 'active' : 'confirmed');

    const newId = await this.housing.db.tx(async (client) => {
      try {
        await this.housing.setAllocationStatus(client, allocationId, 'transferred', { moveOutOn: effectiveOn });
        await this.housing.addHistory(client, allocationId, {
          fromStatus: row.status, toStatus: 'transferred', reason: `Transferred: ${reason}`,
          byUserId: user.id, snapshot: { to_bed_id: toBedId },
        });
        const next = await this.housing.insertAllocation(client, {
          applicationId: row.application_id, studentUserId: row.student_user_id, landlordId: user.id,
          listingId: toBed.listing_id, bedId: toBedId, moveInOn: effectiveOn, rentZar,
          depositZar: row.deposit_zar, status: newStatus, leaseId: row.lease_id, createdBy: user.id,
        });
        await this.housing.addHistory(client, next.id, {
          fromStatus: '', toStatus: newStatus, reason: `Transferred from ${row.ref}: ${reason}`,
          byUserId: user.id, snapshot: { from_allocation_id: allocationId },
        });
        const transfer = await this.housing.insertTransfer(client, {
          fromAllocationId: allocationId, toAllocationId: next.id, fromBedId: row.bed_id,
          toBedId, effectiveOn, reason, status: 'completed', requestedBy: user.id,
        });
        await this.housing.linkTransferTo(client, transfer.id, next.id);
        return next.id;
      } catch (err) { HousingService.translate(err); }
    });
    return this.housing.allocation(user.id, newId);
  }

  async checkIn(user, allocationId, input = {}) {
    const row = await loaded(this, user, allocationId);
    if (row.checked_in_on) throw HttpError.conflict('This tenant is already checked in.');
    if (!['confirmed', 'pending'].includes(row.status)) {
      throw HttpError.conflict(`A ${row.status} allocation cannot be checked in.`);
    }
    const checkedInOn = HousingService.date(input.checked_in_on, { label: 'checked_in_on' }) || HousingService.today();
    const method = String(input.identity_method || 'sa_id');
    if (!['sa_id', 'passport', 'refugee_permit', 'student_card', 'other'].includes(method)) {
      throw HttpError.validation({ identity_method: 'Choose how the identity was checked' });
    }
    const rating = String(input.condition_rating || '');
    if (rating && !['good', 'fair', 'damaged'].includes(rating)) {
      throw HttpError.validation({ condition_rating: 'Choose good, fair or damaged' });
    }
    const keys = HousingService.keys(input.keys_issued);
    const meters = HousingService.meters(input);

    await this.housing.db.tx(async (client) => {
      try {
        await this.housing.insertCheckIn(client, {
          allocationId, checkedInOn, verifiedBy: user.id, identityMethod: method,
          conditionNote: HousingService.text(input.condition_note, { max: 600 }),
          conditionRating: rating, keysIssued: keys, meterReadings: meters,
        });
        await this.housing.setAllocationStatus(client, allocationId, 'active');
        await this.housing.addHistory(client, allocationId, {
          fromStatus: row.status, toStatus: 'active', reason: 'Checked in', byUserId: user.id,
          snapshot: { checked_in_on: checkedInOn, identity_method: method },
        });
      } catch (err) { HousingService.translate(err); }
    });
    return this.housing.allocation(user.id, allocationId);
  }

  async checkOut(user, allocationId, input = {}) {
    const row = await loaded(this, user, allocationId);
    if (row.checked_out_on) throw HttpError.conflict('This tenant is already checked out.');
    if (!['active', 'confirmed', 'pending'].includes(row.status)) {
      throw HttpError.conflict(`A ${row.status} allocation cannot be checked out.`);
    }
    const checkedOutOn = HousingService.date(input.checked_out_on, { label: 'checked_out_on' }) || HousingService.today();
    // The schema wants a move-out strictly after the move-in; refuse it here with a sentence the
    // landlord can act on, before the database says it in constraint language.
    if (checkedOutOn <= Validators.dateOnly(row.move_in_on)) {
      throw HttpError.validation({ checked_out_on: 'A check-out has to be after the move-in day' });
    }
    const rating = String(input.condition_rating || '');
    if (rating && !['good', 'fair', 'damaged'].includes(rating)) {
      throw HttpError.validation({ condition_rating: 'Choose good, fair or damaged' });
    }
    const charges = HousingService.money(input.outstanding_charges_zar, { label: 'outstanding_charges_zar' });

    await this.housing.db.tx(async (client) => {
      try {
        await this.housing.insertCheckOut(client, {
          allocationId, checkedOutOn, verifiedBy: user.id,
          conditionNote: HousingService.text(input.condition_note, { max: 600 }),
          conditionRating: rating,
          outstandingIssues: HousingService.text(input.outstanding_issues, { max: 600 }),
          keysReturned: HousingService.keys(input.keys_returned),
          keysMissing: HousingService.keys(input.keys_missing),
          outstandingChargesZar: charges,
        });
        await this.housing.setAllocationStatus(client, allocationId, 'completed', { moveOutOn: checkedOutOn });
        await this.housing.addHistory(client, allocationId, {
          fromStatus: row.status, toStatus: 'completed', reason: 'Checked out', byUserId: user.id,
          snapshot: { checked_out_on: checkedOutOn, outstanding_charges_zar: charges },
        });
      } catch (err) { HousingService.translate(err); }
    });
    return this.housing.allocation(user.id, allocationId);
  }

  /**
   * A host's verdict on a resident, left **after the stay has ended**. Only the landlord whose bed
   * the stay was can write it (the allocation is loaded with the landlord's own scope), only a
   * `completed` allocation may be reviewed, and only once — the unique key on the allocation is what
   * turns a second submit into a conflict rather than a second opinion. The verdict is what the next
   * host reads on the applicant's decision page.
   */
  async review(user, allocationId, input = {}) {
    const row = await loaded(this, user, allocationId);
    if (row.status !== 'completed') {
      throw HttpError.conflict('A resident can be reviewed once their stay has ended. Check them out first.');
    }
    const rating = Number.parseInt(String(input.rating ?? ''), 10);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      throw HttpError.validation({ rating: 'Give a rating from 1 to 5 stars' });
    }
    const comment = HousingService.text(input.comment, { max: 1200 });
    try {
      return await this.housing.insertReview({
        allocationId, reviewerId: user.id, tenantUserId: row.student_user_id, rating, comment,
      });
    } catch (err) { HousingService.translate(err); }
  }

  static keys(raw) {
    const list = Array.isArray(raw) ? raw : String(raw || '').split(',');
    return [...new Set(list.map((k) => String(k).replace(/\s+/g, ' ').trim()).filter(Boolean))].slice(0, 20);
  }

  static meters(input = {}) {
    const out = {};
    for (const kind of ['water', 'electricity', 'gas']) {
      const v = String(input[`meter_${kind}`] ?? '').trim();
      if (v !== '') {
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0) {
          throw HttpError.validation({ [`meter_${kind}`]: 'Meter readings are numbers' });
        }
        out[kind] = n;
      }
    }
    return out;
  }

  // ----------------------------------------------------------------- documents

  /**
   * Issue one of the four placement papers. Idempotent per (allocation, kind): pressing it twice
   * reports the letter that already exists rather than writing a second one under a new number.
   */
  async issueDocument(user, allocationId, input = {}) {
    const kind = String(input.kind || '');
    if (!HousingRepository.DOC_KINDS.includes(kind)) {
      throw HttpError.validation({ kind: 'Choose the document to issue' });
    }
    const row = await loaded(this, user, allocationId);
    const ready = {
      placement_confirmation: ['confirmed', 'active', 'completed'].includes(row.status),
      allocation_letter: ['confirmed', 'active', 'completed'].includes(row.status),
      check_in_form: !!row.checked_in_on,
      check_out_form: !!row.checked_out_on || row.status === 'completed',
    };
    if (!ready[kind]) {
      throw HttpError.conflict(kind.endsWith('check_in_form') || kind === 'check_in_form'
        ? 'Check the tenant in first — that form records what was handed over.'
        : (kind === 'check_out_form'
          ? 'Check the tenant out first — that form records what was returned.'
          : 'Confirm the placement first.'));
    }
    const number = `AF-D-${String(row.id).padStart(6, '0')}-${HousingService.DOC_CODES[kind]}`;
    const path = `housing/allocation/${row.id}/${kind}`;
    const created = await this.housing.issueDocument(user.id, allocationId, {
      kind, number, path, issuedBy: user.id,
    });
    return created || (await this.housing.documents(user.id, allocationId)).find((d) => d.kind === kind);
  }

  /** The printable paper behind an issued document, rendered from the rows that are live now. */
  async document(user, documentId) {
    const document = await this.housing.document(user.id, documentId);
    if (!document) throw HttpError.notFound('That document is not yours');
    const out = await this.allocation(user, document.allocation_id);
    return { document, ...out };
  }
}

/** One small reader every action needs: the allocation, or a 404 in the landlord's words. */
async function loaded(service, user, allocationId) {
  const row = await service.housing.allocation(user.id, allocationId);
  if (!row) throw HttpError.notFound('That allocation is not yours');
  return row;
}

module.exports = { HousingService };
