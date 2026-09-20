'use strict';

/**
 * Conversation — the chat thread services/web hands off to.
 *
 * We never write `chat.*`: services/chat owns it. This model only normalises
 * whatever shape the chat service answers with (CONTRACTS §4 says
 * `{ "conversation": {...} }`) into an id we can build a redirect from.
 */
class Conversation {
  constructor(props = {}) {
    this.id = Conversation.parseId(props.id);
    this.listingId = props.listingId === undefined ? null : Conversation.parseId(props.listingId);
    this.createdAt = props.createdAt ?? props.created_at ?? null;
    /** @type {number[]} */
    this.participants = (props.participants || []).map((p) => Conversation.parseId(typeof p === 'object' ? p.user_id ?? p.id : p)).filter(Boolean);
    this.createdNow = Boolean(props.createdNow);
  }

  static parseId(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.trunc(n);
  }

  /**
   * Tolerant reader for the chat service response.
   * @param {object} body parsed JSON from POST /api/conversations
   */
  static fromChatResponse(body, { listingId = null, createdNow = false } = {}) {
    const src = body && typeof body === 'object' ? body : {};
    const conv = src.conversation && typeof src.conversation === 'object' ? src.conversation : src;
    return new Conversation({
      id: conv.id ?? conv.conversation_id ?? src.conversation_id,
      listingId: conv.listing_id ?? src.listing_id ?? listingId,
      createdAt: conv.created_at ?? src.created_at,
      participants: conv.participants ?? src.participants ?? [],
      createdNow,
    });
  }

  get isOpenable() { return this.id !== null; }

  /** Relative-safe fallback used when the chat service gives us nothing. */
  toString() { return this.id === null ? '(no conversation)' : `conversation ${this.id}`; }

  toJSON() {
    return { id: this.id, listing_id: this.listingId, participants: this.participants };
  }
}

module.exports = Conversation;
