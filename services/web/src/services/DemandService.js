'use strict';

const HttpError = require('../core/HttpError');

/**
 * DemandService — who is allowed to make a mark on a listing, and what that mark means.
 *
 * Brief §6 prices a unit from demand, and demand here is exactly two things: a member opened the
 * listing, and a member saved it. Everything else a landlord might wish were being measured — minutes
 * read, scrolls, how often a page was refreshed — is deliberately absent, because a number that moves
 * when somebody leaves a tab open is a number a landlord would change a rent because of.
 *
 * Two rules shape what the table can therefore claim, and both are printed on the landlord's side
 * rather than being left as a footnote:
 *
 * 1. **Only a signed-in member is recorded.** `listing_demand_event.user_id` is NOT NULL for a reason:
 *    without an id there is nothing to deduplicate a refresh against, and an anonymous hit is a
 *    pageview wearing the clothes of interest.
 * 2. **A view counts once per member per day, and a save is a state.** Both are the repository's
 *    conflict clauses, so the rule holds however many doors a member comes through.
 *
 * Whether a mark may be *stored* and whether it *counts as demand* are two different questions, and
 * conflating them is what cost a member their shortlist. Since brief §2 one account is allowed to rent
 * a flat, host a flat and fix a boiler, so a gate written as `role === 'seeker'` does not ask anything
 * about the person — it asks what column they were last sorted into. It used to: a member approved as a
 * host lost their saved places and their fault reports with no explanation, because the grant replaced
 * the word the gate read.
 *
 * - **`canTrack()` is about the member's own data.** Any signed-in account that is not suspended may
 *   save a place, read back what it saved, and see its own hearts filled — the same shape as
 *   `User.canApply`, for the same reason (brief §2.6).
 * - **`countsAsDemand()` is about what a landlord may act on.** A reviewer's reading of the market and
 *   a landlord's own marks on their own unit are not seeker interest, and counting them would let the
 *   people who set rents inflate the numbers they set them from. Everything else a member does to a
 *   card counts, whoever else they have been approved as.
 *
 * Saving is allowed before verification: a person who has just found three places worth showing a
 * partner should not have to prove who they are first. Applying is the act that needs `user.canApply`,
 * and that gate stays where it is.
 */
class DemandService {
  /** @param {{demandRepo: object, logger?: object}} deps */
  constructor({ demandRepo, logger }) {
    this.demand = demandRepo;
    this.logger = logger ? logger.child('demand') : null;
    /**
     * CF_FIXTURES=1 only: the sample seeker's saved places, newest first. A real save is a row in the
     * landlord's schema, so on a fixtures-only host there is nowhere to keep one — this holds the demo
     * shortlist in memory instead, the same way `ApplicationService.fixtureStore` holds a demo
     * application. Empty on every other host, so nothing here can reach a member.
     * @type {Map<number, number[]>}
     */
    this.demoSaves = new Map();
  }

  /**
   * How many bookmarks §5's comparison read asks for: more than the four it can show, because a unit
   * saved last month may have been withdrawn since, and a page that asked for exactly four would then
   * quietly compare three without saying so.
   */
  static SHORTLIST_READ = 12;

  /**
   * Can this visitor's marks be stored at all? One predicate, so the write and the read of a member's
   * own saves cannot drift: a heart that fills but is never drawn again would be a lie by the second
   * page, and one that is drawn but refuses to be pressed is a broken control.
   *
   * The answer is identity, not role: signed in, an id to hang the row on, and not suspended
   * (CONTRACTS §2). A member who is approved as a host or a provider is still the person who saved
   * those four flats last week.
   */
  static canTrack(user) {
    if (!user) return false;
    const suspended = user.isSuspended === true || user.suspended === true;
    const id = Number(user.id);
    return !suspended && Number.isInteger(id) && id > 0;
  }

  /**
   * Is this account one of the platform's own, rather than a participant in the market?
   *
   * Read column/capability-first and the `role` word only as the last arm, because a reviewer's account
   * is `role='staff'` today and a desk that has been granted staff is not (§6's revocation leak was the
   * same mistake seen from the other side).
   */
  static isStaff(user) {
    if (!user) return false;
    if (typeof user.isStaff === 'boolean') return user.isStaff;
    const caps = Array.isArray(user.capabilities)
      ? user.capabilities.map((c) => String(c).toLowerCase()) : [];
    if (caps.includes('staff')) return true;
    const role = String(user.role || '').toLowerCase();
    return role === 'staff' || role === 'admin';
  }

  /**
   * Should this mark reach the landlord's demand figure?
   *
   * Narrower than `canTrack()` on purpose: a bookmark is the member's own business, a demand number is
   * somebody else's rent. Two kinds of mark are not interest in the market — a reviewer reading it as
   * their job, and a landlord reading their own unit, which is the harm §6's quiet-number rule exists to
   * keep out. A member who hosts *and* rents is a participant when they look at somebody else's listing,
   * so their marks on other people's units do count.
   */
  static countsAsDemand(user, listing = null) {
    if (!DemandService.canTrack(user)) return false;
    if (DemandService.isStaff(user)) return false;
    if (listing) {
      const owner = Number(listing.landlordId ?? listing.landlord_id ?? listing.ownerId ?? listing.owner_id ?? 0);
      if (owner && owner === Number(user.id)) return false;
    }
    return true;
  }

  /** Instance form of the static rule, for a controller that holds the service and not its class. */
  canTrack(user) { return DemandService.canTrack(user); }

  /** Instance form of the demand rule, same reason. */
  countsAsDemand(user, listing = null) { return DemandService.countsAsDemand(user, listing); }

  /** The 403 a route answers when somebody presses a heart that their account cannot use. */
  static assertCanTrack(user) {
    if (DemandService.canTrack(user)) return user;
    if (!user) throw HttpError.unauthenticated('Log in to save a place.');
    throw HttpError.forbidden(
      'This account is suspended, so it cannot save places. Ask the platform team to reopen it.',
      'account_suspended',
    );
  }

  /**
   * A demo row has no listing to point a foreign key at.
   *
   * `fixtures/listings.json` exists so the pages can be walked through without a database, and an
   * application against one is kept in memory by `ApplicationService`. A save is different: it is a row
   * in the landlord's schema, so a fixture either refuses or silently forgets. It refuses, in words —
   * the doctrine the disabled heart was written to protect.
   */
  static fixtureRefusal() {
    return new HttpError(409, 'fixture_listing', 'This is a demo listing, so there is nothing to save it against.');
  }

  /**
   * Count this page open, if a market participant is opening it and it is a real listing.
   *
   * Never throws: a page about a room somebody might rent is more important than a statistics row, and
   * `NearbyCache.write()` set the precedent for swallowing a lost write and logging it.
   *
   * @returns {Promise<boolean>} true when this opened a day of interest for this member
   */
  async recordView(listing, user) {
    if (!listing || !DemandService.countsAsDemand(user, listing) || listing.isFixture) return false;
    const id = Number(listing.id);
    if (!Number.isInteger(id) || id <= 0) return false;
    try {
      return await this.demand.recordView(id, Number(user.id));
    } catch (err) {
      if (this.logger) this.logger.warn('view not recorded', { message: err.message, listing_id: id });
      return false;
    }
  }

  /**
   * Press the heart.
   *
   * @param {object} listing the Listing being looked at (so a demo row can be refused by name)
   * @param {object} user the seeker
   * @param {{on?: boolean}} [want] `true` to save, `false` to unsave; left out it flips what is stored
   * @returns {Promise<{saved: boolean, changed: boolean, message: string}>}
   */
  async toggleSave(listing, user, { on = undefined } = {}) {
    DemandService.assertCanTrack(user);
    if (!listing) throw HttpError.notFound('That listing does not exist.');
    if (listing.isFixture) throw DemandService.fixtureRefusal();

    const id = Number(listing.id);
    const who = Number(user.id);
    const held = await this.demand.isSaved(id, who).catch(() => false);
    const turn = on === undefined ? !held : Boolean(on);
    if (turn === held) {
      // Pressing "Save" on a place already saved, or "Unsave" on one that was never saved: the seeker
      // gets the state they asked for and the sentence says nothing changed, because it did not.
      return { saved: held, changed: false, message: DemandService.said(held, false) };
    }
    if (turn) await this.demand.addSave(id, who);
    else await this.demand.removeSave(id, who);
    if (this.logger) this.logger.info(`save ${turn ? 'set' : 'cleared'} listing=${id} user=${who}`);
    return { saved: turn, changed: true, message: DemandService.said(turn, true) };
  }

  /**
   * Fill `listing.saved` on a page of cards, the way `ApplicationService.attachStatuses()` fills
   * `applicationStatus`.
   *
   * One query for the deck, and a dead read leaves every card unsaved rather than costing the seeker
   * their search results — an empty heart is wrong for one visitor, while an error page is wrong for
   * everybody on it.
   */
  async decorate(listings = [], user) {
    if (!Array.isArray(listings)) return listings;
    if (!DemandService.canTrack(user) || !listings.length) {
      for (const item of listings) item.saved = false;
      return listings;
    }
    const ids = listings.map((item) => item.id);
    let held = new Set();
    try {
      held = await this.demand.savesFor(ids, Number(user.id));
    } catch (err) {
      if (this.logger) this.logger.warn('saved state not read', { message: err.message });
    }
    for (const item of listings) {
      item.saved = !item.isFixture && held.has(Number(item.id));
    }
    return listings;
  }

  /** A single listing's own state, for the detail page. */
  async isSaved(listing, user) {
    if (!listing || !DemandService.canTrack(user) || listing.isFixture) return false;
    try {
      return await this.demand.isSaved(Number(listing.id), Number(user.id));
    } catch (err) {
      if (this.logger) this.logger.warn('saved state not read', { message: err.message });
      return false;
    }
  }

  /**
   * The seeker's own shortlist, newest first — §5's comparison view reads this and nothing else.
   *
   * More bookmarks are fetched than the page can show, on purpose: a saved unit can be withdrawn or
   * un-published between the heart and the comparison, and a read capped at four would then quietly
   * offer three. `Compare` takes the first four that are still live, and the page says what dropped.
   *
   * A dead read answers `[]`, which the page prints as "you have not saved anything yet". That is the
   * wrong sentence when the database is the thing that failed, so it is logged — the same line this
   * service's other degraded reads draw, for the same reason: an empty state a seeker believes is a
   * fact about their own bookmarks.
   *
   * @param {object} user
   * @param {{limit?: number}} [want]
   * @returns {Promise<Array<{id: number, saved_at: Date|null}>>}
   */
  async shortlist(user, { limit = DemandService.SHORTLIST_READ } = {}) {
    if (!DemandService.canTrack(user)) return [];
    // CF_FIXTURES=1: the sample seeker's bookmarks live in memory (see `seedDemoSaves`), because the
    // row a real save would be is in the landlord's schema and is not there on a demo host.
    const demo = this.#demoMarks(user);
    try {
      const rows = await this.demand.savedFor(Number(user.id), { limit });
      const marks = rows.map((row) => ({
        id: Number(row.listing_id),
        saved_at: row.saved_at instanceof Date ? row.saved_at : (row.saved_at || null),
      })).filter((row) => Number.isInteger(row.id) && row.id > 0);
      // A real bookmark list always wins; the in-memory one stands in only when the read had none.
      return marks.length || !demo ? marks : demo;
    } catch (err) {
      if (this.logger) this.logger.warn('shortlist not read', { message: err.message });
      return demo || [];
    }
  }

  /**
   * CF_FIXTURES=1: stand a shortlist in for the sample seeker, mirroring `ApplicationService.seedDemo`.
   *
   * Only `shortlist()` reads this, and only once the database has answered with nothing — so a host
   * whose real saves exist is never affected by it. Idempotent: it replaces the seeker's set wholesale.
   *
   * @param {{userId: number, listingIds?: number[]}} spec
   * @returns {number} how many places the seeker now has saved
   */
  seedDemoSaves({ userId, listingIds = [] } = {}) {
    const who = Number(userId);
    if (!Number.isInteger(who) || who <= 0) return 0;
    const ids = [...new Set((Array.isArray(listingIds) ? listingIds : [])
      .map((value) => Number(value)).filter((n) => Number.isInteger(n) && n > 0))];
    if (!ids.length) return 0;
    this.demoSaves.set(who, ids);
    return ids.length;
  }

  /** The sample seeker's in-memory bookmarks as `shortlist()` rows, or `null` for anyone else. */
  #demoMarks(user) {
    const ids = this.demoSaves.get(Number(user && user.id));
    if (!ids || !ids.length) return null;
    const savedAt = new Date();
    return ids.map((id) => ({ id, saved_at: savedAt }));
  }

  /**
   * What the seeker is told, in the words the state actually warrants.
   *
   * `changed` matters: "Saved" after a press that wrote nothing would be a claim about the database
   * that the database did not make.
   */
  static said(saved, changed) {
    if (!changed) {
      return saved
        ? 'Already saved — nothing else changed.'
        : 'It was not on your saved places, so there was nothing to remove.';
    }
    return saved
      ? 'Saved. The heart on this place stays filled until you take it back.'
      : 'Removed from your saved places.';
  }

  /**
   * The sentence §6's landlord panel has to carry alongside any demand number: what was counted, and
   * therefore what the figure cannot mean. Kept here so the page that prints a count and the code that
   * wrote it cannot describe different things.
   */
  static get COVERAGE_NOTE() {
    return 'Views and saves count signed-in members, once per member per day. What a platform reviewer '
      + 'reads, and what a landlord marks on their own unit, are not counted. A quiet number here '
      + 'can mean a place people only hear about by word of mouth.';
  }
}

module.exports = DemandService;
