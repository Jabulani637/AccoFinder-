'use strict';
const { HttpError } = require('../core/HttpError');
const { Validators } = require('../core/Validators');

/**
 * The availability calendar: when a unit can honestly be let.
 *
 * `available_from` is a promise to a seeker and is read by the public search. A block is what the
 * landlord actually knows. The rule that keeps them from drifting apart (02-data-model.md §3,
 * 3-states/02-calendar-lanes.md §3) is that the calendar owns the derivation:
 *
 *     next_free = chain from max(available_from, today) over the unit's own blocks
 *
 * Because the chain starts at max(...), next_free >= available_from is an invariant, not a hope:
 * adding or removing a block can only ever move the published date LATER, which is the one
 * direction that needs no confirmation from the landlord. The only control that can promise an
 * earlier day is L4's own date field, and this service refuses a value that sits inside a block.
 *
 * Dates are handled as YYYY-MM-DD strings throughout. pg hands a DATE back as a Date object at
 * local midnight, so a UTC-based format would report the day before for anyone east of Greenwich.
 */
class AvailabilityService {
  static REASONS = Validators.BLOCK_REASONS;

  /** A chain that never settles means contradictory data, not a long calendar. 64 is generous. */
  static CHAIN_GUARD = 64;

  /** §2: `?from=&to=` is clamped to this many days — a wider window is a bug in the caller. */
  static WINDOW_DAYS = 92;

  constructor({ db, blocks, listings, properties, identity = null }) {
    this.db = db;
    this.blocks = blocks;
    this.listings = listings;
    this.properties = properties;
    // Applicant names are an identity read, never a join on `account` (CONTRACTS §1).
    this.identity = identity;
  }

  /** Date | 'YYYY-MM-DD' | 'YYYY-MM-DDTHH:MM:SS…' -> 'YYYY-MM-DD' in the server's calendar day. */
  static iso(value) {
    return Validators.dateOnly(value) || null;
  }

  static today() { return AvailabilityService.iso(new Date()); }

  /** Calendar-day arithmetic, in local time: a block ending the 30th frees the 31st, not the 1st. */
  static addDays(iso, days) {
    const [y, m, d] = iso.split('-').map(Number);
    return AvailabilityService.iso(new Date(y, m - 1, d + days));
  }

  /** Days from `a` to `b` inclusive. UTC so a DST change cannot add or drop a day. */
  static daySpan(a, b) {
    const day = (v) => { const [y, m, d] = v.split('-').map(Number); return Date.UTC(y, m - 1, d) / 86400000; };
    return Math.round(day(b) - day(a)) + 1;
  }

  /** 0 = Monday … 6 = Sunday, the order the grid's weekday row is drawn in. */
  static weekday(iso) {
    const [y, m, d] = iso.split('-').map(Number);
    return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7;
  }

  static monthStart(value) {
    const iso = AvailabilityService.iso(value);
    if (!iso) return null;
    const [y, m] = iso.split('-');
    return `${y}-${m}-01`;
  }

  static monthEnd(value) {
    const start = AvailabilityService.monthStart(value);
    if (!start) return null;
    const [y, m] = start.split('-').map(Number);
    return AvailabilityService.iso(new Date(y, m, 0));
  }

  /**
   * The window a calendar read paints. `month` (or nothing) is that month, padded to whole
   * Monday-first weeks — one implementation, so L5 and the phone's M4 are the same range of cells
   * rather than two guesses about where October starts. An explicit `from`/`to` is honoured, and any
   * window is clamped to `WINDOW_DAYS`, because §2 calls a wider request a bug in the caller.
   */
  static window({ month = null, from = null, to = null, today = AvailabilityService.today() } = {}) {
    const anchor = AvailabilityService.monthStart(month) || AvailabilityService.monthStart(today);
    let start = AvailabilityService.iso(from);
    let end = AvailabilityService.iso(to);
    if (!start || !end || end < start) {
      start = anchor;
      end = AvailabilityService.monthEnd(anchor);
    }
    start = AvailabilityService.addDays(start, -AvailabilityService.weekday(start));
    end = AvailabilityService.addDays(end, 6 - AvailabilityService.weekday(end));
    // Whole weeks only, so a truncated window loses a row rather than slicing a week in half.
    const weeks = Math.ceil(AvailabilityService.daySpan(start, end) / 7);
    if (weeks * 7 > AvailabilityService.WINDOW_DAYS) {
      end = AvailabilityService.addDays(start, Math.floor(AvailabilityService.WINDOW_DAYS / 7) * 7 - 1);
    }
    const days = [];
    for (let d = start; d <= end; d = AvailabilityService.addDays(d, 1)) days.push(d);
    return {
      from: start,
      to: end,
      today,
      month: anchor,
      prev_month: AvailabilityService.monthStart(AvailabilityService.addDays(anchor, -1)),
      next_month: AvailabilityService.monthStart(AvailabilityService.addDays(AvailabilityService.monthEnd(anchor), 1)),
      days,
    };
  }

  /**
   * L5's lanes: one per unit of a property, each with the block rows and the painted application
   * dates the calendar draws, and the `next_free` the server resolved (§2: no client recomputes it).
   */
  async lanes(landlordId, propertyId, query = {}) {
    const property = await this.properties.bare(landlordId, propertyId);
    if (!property) throw HttpError.notFound('You have no property with that id');
    const units = await this.properties.units(landlordId, propertyId);
    const grid = AvailabilityService.window(query);
    return { property, grid, lanes: await this.#lanesFor(landlordId, units, grid) };
  }

  /** M4's single lane, in the same window and from the same code path as L5. */
  async unitLanes(landlordId, listingId, query = {}) {
    const listing = await this.listings.findBare(landlordId, listingId);
    if (!listing) throw HttpError.notFound('You have no listing with that id');
    // The unit read the lanes use carries the type, cover and waiting count; findBare is the bare row.
    const units = await this.properties.allUnits(landlordId);
    const unit = units.find((u) => String(u.id) === String(listingId)) || listing;
    const grid = AvailabilityService.window(query);
    return { listing, grid, lanes: await this.#lanesFor(landlordId, [unit], grid) };
  }

  async #lanesFor(landlordId, units, grid) {
    const ids = units.map((u) => Number(u.id));
    const [blockRows, moveIns] = await Promise.all([
      this.blocks.forLandlord(landlordId, { listingIds: ids }),
      this.blocks.moveInsFor(landlordId, ids),
    ]);
    const byListing = AvailabilityService.groupBlocks(blockRows);
    const cards = this.identity && moveIns.length
      ? await this.identity.users(moveIns.map((m) => m.applicant_id))
      : new Map();
    return units.map((unit) => this.#lane(
      unit,
      byListing.get(String(unit.id)) || [],
      moveIns.filter((m) => String(m.listing_id) === String(unit.id)),
      cards,
      grid,
    ));
  }

  #lane(unit, blocks, applicants, cards, grid) {
    const from = AvailabilityService.iso(unit.available_from);
    const next = AvailabilityService.nextFreeDate(from, blocks, grid.today);
    return {
      listing_id: String(unit.id),
      title: unit.title,
      status: unit.status,
      available_from: from,
      next_free: next,
      free_now: !!from && next <= grid.today,
      stale_from: AvailabilityService.staleFrom(from, blocks, grid.today),
      applicants_waiting: Number(unit.applicants_waiting || 0),
      blocks: [
        ...blocks.map((b) => ({
          ...b,
          source: 'block',
          removable: true,
          label: b.note || `${b.reason} ${b.starts_on}`,
        })),
        ...applicants.map((a) => AvailabilityService.painted(a, cards)),
      ],
    };
  }

  /**
   * An application's stated move-in day, as the calendar paints it. It is not a block: it does not
   * enter `nextFreeDate`, and it has no `Remove` control here — freeing a unit somebody is standing
   * in is L7's decision, with a letter and a status row, not a gesture on a grid (§2). The tint
   * reuses an existing reason so no fifth colour is invented: a committed date reads as `occupied`,
   * an undecided one as a `manual` mark. Either way the label carries the applicant's FIRST name
   * only (03-rules §calendar).
   */
  static painted(row, cards) {
    const card = cards.get(String(row.applicant_id)) || null;
    const full = String((card && card.full_name) || '').trim();
    const first = full ? full.split(/\s+/)[0] : '';
    const moveIn = AvailabilityService.iso(row.move_in_date);
    const accepted = row.status === 'accepted';
    return {
      id: `application:${row.id}`,
      starts_on: moveIn,
      ends_on: moveIn,
      reason: accepted ? 'occupied' : 'manual',
      note: null,
      source: 'application',
      application_id: String(row.id),
      application_status: row.status,
      removable: false,
      label: `${first ? `${first} ` : ''}${accepted ? 'accepted for' : 'applied for'} ${moveIn}`,
    };
  }

  /** The JSON L5 and M4 render from: the window first, then one lane per unit. */
  static toApiGrid(head, grid, lanes) {
    return {
      property_id: head.property_id ? String(head.property_id) : null,
      property_name: head.property_name || head.title || null,
      from: grid.from,
      to: grid.to,
      today: grid.today,
      month: grid.month,
      prev_month: grid.prev_month,
      next_month: grid.next_month,
      weekday_start: 'monday',
      // The cell list, not a rule for deriving it: a phone and a browser that each count where a
      // month starts are two calendars that can disagree.
      days: grid.days,
      lanes,
    };
  }

  /** Inclusive at both ends: a block from the 1st to the 5th covers the 5th. */
  static covers(block, iso) {
    return block.starts_on <= iso && iso <= block.ends_on;
  }

  /** The block that swallows this day, preferring the one that reaches furthest — the chain hop. */
  static covering(blocks, iso) {
    let hit = null;
    for (const b of blocks) {
      if (AvailabilityService.covers(b, iso) && (!hit || b.ends_on > hit.ends_on)) hit = b;
    }
    return hit;
  }

  /**
   * The earliest day at or after max(available_from, today) that this unit's own blocks leave free.
   * Exported as a pure static so the parity test can run it against the SQL implementation the
   * seeker-side search uses (P2's acceptance criterion) without a database.
   */
  static nextFreeDate(availableFrom, blocks, today = AvailabilityService.today()) {
    let d = availableFrom && availableFrom > today ? availableFrom : today;
    for (let i = 0; i < AvailabilityService.CHAIN_GUARD; i++) {
      const hit = AvailabilityService.covering(blocks, d);
      if (!hit) return d;
      d = AvailabilityService.addDays(hit.ends_on, 1);
    }
    return d;
  }

  /** Group a landlord's block rows by listing id, so a page can compute per-unit dates in memory. */
  static groupBlocks(rows) {
    const out = new Map();
    for (const r of rows) {
      const key = String(r.listing_id);
      if (!out.has(key)) out.set(key, []);
      out.get(key).push({
        id: r.id,
        starts_on: AvailabilityService.iso(r.starts_on),
        ends_on: AvailabilityService.iso(r.ends_on),
        reason: r.reason,
        note: r.note,
      });
    }
    return out;
  }

  /**
   * The promise the platform is currently breaking: an advertised date that one of the unit's own
   * blocks covers. A date in the past with nothing standing in it is "free now", not a defect, so
   * this stays silent about it — that distinction is what keeps the strip from crying wolf.
   */
  static staleFrom(availableFrom, blocks, today = AvailabilityService.today()) {
    if (!availableFrom) return null;
    const hit = AvailabilityService.covering(blocks, availableFrom);
    if (!hit) return null;
    const next = AvailabilityService.nextFreeDate(availableFrom, blocks, today);
    return next > availableFrom ? next : null;
  }

  /**
   * What the calendar says about one applicant's stated move-in day (L7). Different from
   * checkAdvertisedDate on purpose: that one is a gate on a field being saved, this one only
   * describes a day already on record. A move-in day in the past is reported as passed rather than
   * refused — the landlord is reading an application, not editing their listing.
   *
   * @param {string|null} moveInIso the application's day, already through iso()
   * @param {Array<{id: string|number, starts_on: string, ends_on: string, reason: string}>} blocks
   * @param {string} today
   * @returns {{status: string, until?: string, reason?: string, block_id?: string|number, next_free?: string}}
   */
  static moveInOnCalendar(moveInIso, blocks, today = AvailabilityService.today()) {
    if (!moveInIso) return { status: 'unknown' };
    const hit = AvailabilityService.covering(blocks, moveInIso);
    if (hit) {
      return {
        status: 'blocked',
        block_id: hit.id,
        reason: hit.reason,
        until: hit.ends_on,
        next_free: AvailabilityService.nextFreeDate(moveInIso, blocks, today),
      };
    }
    if (moveInIso < today) return { status: 'passed' };
    return { status: 'free' };
  }

  /** One unit, fully described: its blocks, its next free day, and the promise it is breaking. */
  async show(landlordId, listingId) {
    const listing = await this.listings.findBare(landlordId, listingId);
    if (!listing) throw HttpError.notFound('You have no listing with that id');
    const rows = await this.blocks.forListing(landlordId, listingId);
    const blocks = rows.map((r) => ({
      id: r.id,
      starts_on: AvailabilityService.iso(r.starts_on),
      ends_on: AvailabilityService.iso(r.ends_on),
      reason: r.reason,
      note: r.note,
    }));
    const from = AvailabilityService.iso(listing.available_from);
    const today = AvailabilityService.today();
    return {
      listing: {
        id: listing.id, title: listing.title, status: listing.status,
        property_id: listing.property_id, available_from: from,
      },
      blocks,
      today,
      next_free: AvailabilityService.nextFreeDate(from, blocks, today),
      stale_from: AvailabilityService.staleFrom(from, blocks, today),
      pending: await this.#pending(landlordId, listingId),
    };
  }

  /**
   * Pending applications with a stated move-in day, as the calendar paints them. The name comes
   * from the identity API (60 s cached there) and is the applicant's FIRST name only: L5 has to
   * say who is standing in the way, and a full name in a calendar popover is more than that needs.
   */
  async #pending(landlordId, listingId) {
    const rows = await this.blocks.pendingMoveIns(landlordId, listingId);
    const cards = this.identity && rows.length
      ? await this.identity.users(rows.map((r) => r.applicant_id))
      : new Map();
    return rows.map((r) => {
      const card = cards.get(String(r.applicant_id)) || null;
      const full = String((card && card.full_name) || '').trim();
      return {
        id: r.id,
        applicant_id: r.applicant_id,
        move_in_date: AvailabilityService.iso(r.move_in_date),
        first_name: full ? full.split(/\s+/)[0] : '',
      };
    });
  }

  /**
   * Next-free dates for a whole property (or the landlord's whole portfolio) in two queries.
   * L1's tiles and L2's unit column both read this, so the number a landlord sees on the overview
   * is the same number the calendar derived, not a second implementation of it.
   */
  async datesForUnits(landlordId, units) {
    if (!units.length) return new Map();
    const ids = units.map((u) => Number(u.id));
    const rows = await this.blocks.forLandlord(landlordId, { listingIds: ids });
    const byListing = AvailabilityService.groupBlocks(rows);
    const today = AvailabilityService.today();
    const out = new Map();
    for (const u of units) {
      const blocks = byListing.get(String(u.id)) || [];
      const from = AvailabilityService.iso(u.available_from);
      const next = AvailabilityService.nextFreeDate(from, blocks, today);
      out.set(String(u.id), {
        blocks,
        next_free: next,
        stale_from: AvailabilityService.staleFrom(from, blocks, today),
        blocked_today: blocks.some((b) => AvailabilityService.covers(b, today)),
        vacant_30: next <= AvailabilityService.addDays(today, 30),
      });
    }
    return out;
  }

  /**
   * Draw a block. Three refusals, in the order the calendar shows them:
   * a range that is not a range, a range that has already gone, and a range that collides with
   * something the landlord already told us (an existing block, or a pending applicant's move-in).
   */
  async saveBlock(landlordId, { listingId, startsOn, endsOn, reason = 'manual', note = '' }) {
    const listing = await this.listings.findBare(landlordId, listingId);
    if (!listing) throw HttpError.notFound('You have no listing with that id');

    const s = AvailabilityService.iso(startsOn);
    const e = AvailabilityService.iso(endsOn);
    const today = AvailabilityService.today();
    if (!s || !e) throw HttpError.badRequest('A block needs both a first and a last day');
    if (e < s) throw HttpError.badRequest('The last day cannot be before the first day');
    if (!AvailabilityService.REASONS.includes(reason)) {
      throw HttpError.badRequest(`Unknown block reason ${reason}. Use one of: ${AvailabilityService.REASONS.join(', ')}`);
    }
    if (e < today) throw HttpError.badRequest(`${s} to ${e} has already passed, so there is nothing to block`);

    const clash = await this.blocks.overlapping(listingId, s, e);
    if (clash) {
      throw new HttpError(409, 'block_overlaps_existing',
        `This unit is already ${clash.reason} from ${AvailabilityService.iso(clash.starts_on)}`
        + ` to ${AvailabilityService.iso(clash.ends_on)}. Shorten one of them.`,
        { existing_block_id: clash.id, starts_on: AvailabilityService.iso(clash.starts_on), ends_on: AvailabilityService.iso(clash.ends_on) });
    }

    const pending = await this.#pending(landlordId, listingId);
    const hit = pending.find((a) => a.move_in_date >= s && a.move_in_date <= e);
    if (hit) {
      throw new HttpError(409, 'block_conflicts_application',
        `${hit.first_name || 'An applicant'} has a pending application to move in `
        + `on ${hit.move_in_date}, inside that range. Decide it first.`,
        { application_id: hit.id, move_in_date: hit.move_in_date });
    }

    const apply = async (client) => {
      const block = await this.blocks.insert(landlordId,
        { listingId, startsOn: s, endsOn: e, reason, note: String(note || '').slice(0, 200) }, client);
      const rows = await this.blocks.forListing(landlordId, listingId, client);
      const blocks = AvailabilityService.groupBlocks(rows).get(String(listingId)) || [];
      const before = AvailabilityService.iso(listing.available_from);
      const next = AvailabilityService.nextFreeDate(before, blocks, today);
      // The same chain with the block just drawn taken back out, and once with today's clamp off,
      // so the sentence can name what actually moved the date. A write publishes the calendar's
      // resolution even when the range being blocked is nowhere near it: an older block can already
      // outrun the advertised date, and an advertised date in the past is clamped up to today.
      const older = AvailabilityService.groupBlocks(rows.filter((r) => String(r.id) !== String(block.id)))
        .get(String(listingId)) || [];
      const withoutNew = AvailabilityService.nextFreeDate(before, older, today);
      const olderAlone = AvailabilityService.nextFreeDate(before, older, before);
      // The invariant, asserted rather than assumed: this can only ever move the promise later.
      if (next < before) {
        throw new Error(`availability invariant broken: next_free ${next} precedes available_from ${before}`);
      }
      const published = next > before
        ? await this.listings.update(landlordId, listingId, { available_from: next }, client)
        : listing;
      let moved_because = null;
      if (next > before) {
        moved_because = next > withoutNew ? 'block' : (olderAlone > before ? 'calendar' : 'today');
      }
      return { block, before, after: next, published, moved_because };
    };
    const result = this.db.tx ? await this.db.tx(apply) : await apply(null);

    return {
      block: {
        id: result.block.id, listing_id: result.block.listing_id,
        starts_on: s, ends_on: e, reason: result.block.reason, note: result.block.note,
      },
      advertised_from: result.before,
      next_free: result.after,
      // What the landlord has to know: adding a block can only ever narrow the promise, and the
      // toast says which way the date moved rather than leaving them to work it out.
      moved: result.after > result.before ? result.after : null,
      // 'block' this range pushed it, 'calendar' an older block already had, 'today' the advertised
      // day had simply gone by. Null when the promise did not move at all.
      moved_because: result.moved_because,
      status: result.published.status,
    };
  }

  /**
   * Clear a block. This is the operation that must never need a confirmation: the recomputed
   * next-free day starts at max(available_from, today), so removing a block can lower the derived
   * date only toward the stored one and can raise a stored date that had fallen behind today —
   * never below what seekers already see.
   */
  async removeBlock(landlordId, blockId) {
    const existing = await this.blocks.findOwned(landlordId, blockId);
    if (!existing) throw HttpError.notFound('You have no block with that id');
    const listingId = existing.listing_id;
    const listing = await this.listings.findBare(landlordId, listingId);
    if (!listing) throw HttpError.notFound('You have no listing with that id');
    const today = AvailabilityService.today();
    const before = AvailabilityService.iso(listing.available_from);

    const rowsBefore = await this.blocks.forListing(landlordId, listingId);
    const blocksBefore = AvailabilityService.groupBlocks(rowsBefore).get(String(listingId)) || [];
    const freeBefore = AvailabilityService.nextFreeDate(before, blocksBefore, today);

    const apply = async (client) => {
      const removed = await this.blocks.remove(landlordId, blockId, client);
      const rows = await this.blocks.forListing(landlordId, listingId, client);
      const blocks = AvailabilityService.groupBlocks(rows).get(String(listingId)) || [];
      const next = AvailabilityService.nextFreeDate(before, blocks, today);
      if (next < before) {
        throw new Error(`availability invariant broken: next_free ${next} precedes available_from ${before}`);
      }
      const published = next > before
        ? await this.listings.update(landlordId, listingId, { available_from: next }, client)
        : listing;
      return { removed, next, published };
    };
    const result = this.db.tx ? await this.db.tx(apply) : await apply(null);

    return {
      removed: { id: Number(blockId), listing_id: Number(listingId) },
      advertised_from: result.published ? AvailabilityService.iso(result.published.available_from) : before,
      next_free: result.next,
      // Two different things can have moved the advertised date here, and the landlord has to be
      // told which one: the block they cleared, or the old date simply having passed.
      was_holding_it_back: result.next < freeBefore,
      date_had_passed: before < today,
    };
  }

  /**
   * L5's stale strip: one press publishes the date the calendar already proves. Raising a promise
   * only narrows what seekers were told, which is why this keeps the unit live (03-rules) and
   * writes a status_history row rather than starting a review.
   */
  async publish(landlordId, listingId) {
    const view = await this.show(landlordId, listingId);
    if (!view.stale_from) {
      throw new HttpError(409, 'nothing_stale', 'Nothing to publish — the advertised date already matches the calendar');
    }
    const updated = await this.listings.update(landlordId, listingId, { available_from: view.stale_from });
    return { listing_id: Number(listingId), advertised_from: view.listing.available_from, published: view.stale_from, status: updated.status };
  }

  /**
   * The three outcomes L4's date field has to answer with (02-calendar-lanes.md §3). Note what is
   * NOT here: a date earlier than the calendar's next-free day is legal, because that field is the
   * only control that can honestly promise an earlier day. What is refused is a day the landlord's
   * own block covers, and a day that has gone.
   */
  async checkAdvertisedDate(landlordId, listingId, value, { status = 'draft' } = {}) {
    const iso = AvailabilityService.iso(value);
    if (!iso) return { ok: true };
    const today = AvailabilityService.today();
    if (iso < today) {
      return { ok: false, code: 'available_from_in_the_past', message: 'That day has already passed, so it cannot be promised.' };
    }
    const rows = await this.blocks.forListing(landlordId, listingId);
    const blocks = AvailabilityService.groupBlocks(rows).get(String(listingId)) || [];
    const hit = AvailabilityService.covering(blocks, iso);
    if (hit) {
      return {
        ok: false,
        code: 'available_from_conflicts_block',
        message: `The calendar has this unit ${hit.reason} from ${hit.starts_on} to ${hit.ends_on}, so ${iso} cannot be promised. Clear that block first.`,
        block_id: hit.id,
      };
    }
    const stored = await this.listings.findBare(landlordId, listingId);
    const storedIso = stored ? AvailabilityService.iso(stored.available_from) : null;
    return {
      ok: true,
      earlier: !!(storedIso && iso < storedIso),
      // An earlier day on a live unit is the one availability edit that goes back for review.
      needs_review: !!(storedIso && iso < storedIso && status === 'live'),
    };
  }
}

module.exports = { AvailabilityService };
