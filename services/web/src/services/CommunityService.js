'use strict';

/**
 * CommunityService — the residents' room of the accommodation a member actually moved into.
 *
 * Two facts decide everything here, and they belong to two different services:
 *  - *who lives where* is `applications.application` — a row whose `status` is `accepted` and whose
 *    `confirmed_at` the member themselves wrote (Stage 2's handshake). Web owns that read;
 *  - *the room and its membership* is `chat.conversation` / `chat.participant` with `kind = 'community'`,
 *    unique per listing (db/migrations/2026-12-18-community-group.sql). Chat owns those tables, and by
 *    CONTRACTS §8 web writes them only over HTTP — the same rule `ConversationService` follows when it asks
 *    chat to open a pair thread, and the reason this file holds no SQL.
 *
 * So the join is pushed at the one moment the platform learns the fact (confirmation) and re-driven on every
 * read of `/community` until chat answers. That is not belt-and-braces decoration: chat can be down, the
 * breaker can be open, and a member must not be permanently outside their own building because of a 3-second
 * timeout during their acceptance. `ensure_community` on the far side is an upsert, so driving it twice a
 * minute is free.
 *
 * Reading and writing the room is chat's own screen — it has the live socket, the read marks and the sender
 * names, and a second composer in EJS would be a worse copy of all three. This service therefore hands over
 * a link (`${chatPublicUrl}/conversation/:id`) exactly as the "Message accommodation provider" door does.
 */
class CommunityService {
  /** @param {{chatInternalClient, applicationService, config, logger?}} deps */
  constructor({ chatInternalClient, applicationService, config = null, logger = null }) {
    this.chat = chatInternalClient;
    this.applications = applicationService;
    this.config = config;
    this.logger = logger ? logger.child('community') : null;
    /** One short-lived memo per page render, so the self-heal loop cannot fan out on a refresh. */
    this.inFlight = new Map();
  }

  /**
   * The acceptances this member has confirmed — the only rows that make them a resident.
   *
   * `isFixture` rows are refused because a demo application has no listing row for a room to hang on, and
   * chat checks the listing exists before it will create one.
   * @returns {Promise<Array<{listingId:number,applicationId:number,title:string,city:string}>>}
   */
  async homes(userId) {
    if (!userId) return [];
    const list = await this.applications.listForUser(userId);
    const seen = new Set();
    const out = [];
    for (const app of list) {
      if (app.status !== 'accepted' || !app.confirmedAt || app.isFixture) continue;
      const listingId = Number(app.listingId);
      if (!Number.isFinite(listingId) || listingId <= 0 || seen.has(listingId)) continue;
      seen.add(listingId);
      out.push({
        listingId,
        applicationId: app.id,
        title: (app.listing && app.listing.title) || `Listing #${listingId}`,
        city: (app.listing && app.listing.city) || '',
        confirmedAt: app.confirmedAt,
      });
    }
    return out;
  }

  /**
   * Ask chat for the room of one listing and put this member in it.
   * @returns {Promise<{room: object|null, error: string|null}>} never throws — a caller in the middle of a
   *   confirmation must be able to finish it while chat is unreachable.
   */
  async join({ userId, listingId }) {
    const key = `${userId}:${listingId}`;
    if (this.inFlight.get(key)) return { room: null, error: 'join already in flight' };
    this.inFlight.set(key, true);
    try {
      const body = await this.chat.json('POST', '/internal/community', {
        json: { listing_id: Number(listingId), user_id: Number(userId) },
        headers: { 'x-acting-user': String(userId) },
      });
      const room = body && body.conversation ? body.conversation : null;
      if (room) room.listing_id = room.listing_id === undefined ? Number(listingId) : Number(room.listing_id);
      return { room: room || null, error: null };
    } catch (err) {
      if (this.logger) this.logger.warn('community join failed', { listingId, message: err.message });
      return { room: null, error: err.message };
    } finally {
      this.inFlight.delete(key);
    }
  }

  /**
   * Called from `ApplicationService.confirm` — the moment the platform is entitled to say this person lives
   * here. Returns the join's outcome so the caller can log it; the confirmation itself already landed.
   */
  async joinOnConfirmation({ user, application }) {
    if (!application || application.isFixture) return { room: null, error: null };
    return this.join({ userId: user.id, listingId: application.listingId });
  }

  /**
   * The rooms this member is already in, as chat names them.
   * @returns {Promise<Array|null>} `null` is "chat did not answer", which is a different sentence on the page
   *   from "you are in no room yet" — the first is chat's outage, the second is the member's own news.
   */
  async rooms(user) {
    if (!user || !this.chat) return null;
    try {
      const body = await this.chat.json('GET', '/internal/community', {
        query: { user_id: user.id },
        headers: { 'x-acting-user': String(user.id) },
      });
      return (body && Array.isArray(body.conversations) ? body.conversations : [])
        .map((row) => ({
          id: Number(row.id),
          listingId: Number(row.listing_id) || null,
          kind: row.kind || 'community',
          members: Number(row.member_count) || 0,
          displayName: row.display_name || '',
          listing: row.listing || null,
          lastSeq: Number(row.last_seq) || 0,
        }))
        .filter((row) => Number.isFinite(row.id) && row.id > 0);
    } catch (err) {
      if (this.logger) this.logger.warn('community rooms unavailable', { message: err.message });
      return null;
    }
  }

  /**
   * Everything `/community` shows: the member's confirmed homes, their rooms, and — for any home chat has no
   * room for yet — a fresh join attempt. `chatOk` is the honest word for "chat answered", because "no rooms"
   * and "the chat service is down" are different sentences and only one of them is the member's to act on.
   *
   * @returns {Promise<{homes: Array, groups: Array, chatOk: boolean}>}
   */
  async ensure(user) {
    const homes = await this.homes(user ? user.id : null);
    if (!user || !homes.length) return { homes, groups: [], chatOk: true };
    const listed = await this.rooms(user);
    const groups = listed || [];
    const byListing = new Map(groups.filter((g) => g.listingId).map((g) => [g.listingId, g]));
    const missing = homes.filter((home) => !byListing.has(home.listingId));
    // Sequential, not Promise.all: the same chat process is behind all of them, and a member with six
    // confirmed homes on a phone connection should not fire six group creates at once (§9.2's own reasoning).
    let joined = 0;
    for (const home of missing) {
      // eslint-disable-next-line no-await-in-loop
      const { room } = await this.join({ userId: user.id, listingId: home.listingId });
      if (!room) continue;
      joined += 1;
      byListing.set(home.listingId, {
        id: Number(room.id),
        listingId: home.listingId,
        kind: 'community',
        members: Number(room.member_count) || 1,
        displayName: home.title,
        listing: { id: home.listingId, title: home.title, city: home.city },
        lastSeq: 0,
      });
    }
    return {
      homes,
      groups: [...byListing.values()],
      // Chat either answered the read, or answered a join. Neither happening is its outage, not theirs.
      chatOk: listed !== null || joined > 0,
    };
  }

  /** The browser hand-off into chat's own room screen — the same door `/applications/:id/conversation` uses. */
  roomUrl(room) {
    const base = (this.config && this.config.chatPublicUrl) || '';
    return `${base.replace(/\/+$/, '')}/conversation/${room.id}`;
  }
}

module.exports = CommunityService;
