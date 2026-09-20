'use strict';

/**
 * ChatRepository — read-only peek at `chat.conversation` / `chat.participant`.
 *
 * services/chat owns that schema, so we never INSERT here. We only answer one
 * question for ConversationService: "is there already a thread for exactly this
 * pair on this listing?" — because the apply-then-message flow should reuse a
 * conversation instead of asking chat to fork a new one per click.
 */
class ChatRepository {
  constructor({ db }) {
    this.db = db;
  }

  /**
   * @param {number|string} listingId
   * @param {number|string} firstUserId
   * @param {number|string} secondUserId
   * @returns {Promise<object|null>} conversation row (id, last_seq) when both
   *   users already participate in it
   */
  async findPairConversation(listingId, firstUserId, secondUserId) {
    const ids = [Number(firstUserId), Number(secondUserId)];
    if (!ids.every((n) => Number.isFinite(n) && n > 0)) return null;
    return this.db.one(
      `SELECT c.id, c.listing_id, c.created_at, c.last_seq
       FROM chat.conversation c
       WHERE c.listing_id = $1
         AND (SELECT count(*) FROM chat.participant p WHERE p.conversation_id = c.id AND p.user_id = ANY($2::bigint[])) = 2
       ORDER BY c.id DESC
       LIMIT 1`,
      [Number(listingId) || null, ids],
    );
  }

  /** Any thread for this listing+user pair, even the listing-less ones. */
  async findConversationForUsers(firstUserId, secondUserId) {
    const ids = [...new Set([Number(firstUserId), Number(secondUserId)].filter((n) => Number.isFinite(n) && n > 0))];
    if (ids.length !== 2) return null;
    return this.db.one(
      `SELECT c.id, c.listing_id, c.created_at, c.last_seq
       FROM chat.conversation c
       JOIN chat.participant p1 ON p1.conversation_id = c.id AND p1.user_id = $1
       JOIN chat.participant p2 ON p2.conversation_id = c.id AND p2.user_id = $2
       ORDER BY c.id DESC LIMIT 1`,
      ids,
    );
  }

  /** Guards a deep link to /applications/:id/conversation before we call chat. */
  async isParticipant(conversationId, userId) {
    return Boolean(await this.db.one(
      'SELECT 1 AS ok FROM chat.participant WHERE conversation_id = $1 AND user_id = $2',
      [Number(conversationId) || 0, Number(userId) || 0],
    ));
  }
}

module.exports = ChatRepository;
