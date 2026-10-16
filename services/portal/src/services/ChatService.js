'use strict';
const { HttpError } = require('../core/HttpError');
const { Logger } = require('../core/Logger');

/**
 * services/chat (Python, :4000) client. CONTRACTS §4:
 * POST /api/conversations {listing_id, applicant_user_id, landlord_user_id, first_message}
 * with the landlord's cf_session cookie forwarded, so chat authenticates the same user.
 */
class ChatService {
  static FIRST_MESSAGE = 'Congratulations! Your application has been accepted. '
    + 'Let us coordinate the move-in details and the paperwork here.';

  constructor({ config, http }) {
    this.config = config;
    this.http = http;
    this.internalSecret = config.internalSecret;
  }

  /** @returns {Promise<{conversation: object, url: string}>} */
  async createConversation({ listingId, applicantUserId, landlordUserId, firstMessage, cookie }) {
    if (!applicantUserId) throw HttpError.badRequest('This application has no applicant to message');
    const body = {
      listing_id: Number(listingId) || listingId,
      applicant_user_id: Number(applicantUserId) || applicantUserId,
      landlord_user_id: Number(landlordUserId) || landlordUserId,
      first_message: firstMessage || ChatService.FIRST_MESSAGE,
    };
    const headers = { 'X-Acco-Service': this.config.service };
    if (cookie) headers.Cookie = cookie;

    const { status, ok, data } = await this.http.post('/api/conversations', body, headers);
    if (!ok) {
      const message = data?.error?.message || `chat service replied ${status}`;
      Logger.warn(`conversation create refused ${status}: ${message}`);
      throw new HttpError(status === 401 ? 401 : 502, 'chat_unavailable', `Chat service: ${message}`);
    }
    const conversation = data.conversation || data;
    const id = conversation?.id ?? conversation?.conversation_id;
    if (id === undefined || id === null) throw HttpError.upstream('Chat service returned no conversation id');
    return { conversation, url: `${this.config.urls.chatWeb}/conversation/${id}` };
  }

  /**
   * An offer card into a pair's existing conversation (hybrid pricing §8, services/chat
   * `app/api/internal.py`).
   *
   * `POST /internal/messages` with `X-Internal-Token` — the machine-to-machine guard every other
   * peer uses — and unlike `createConversation` it carries no browser cookie: the sender is named,
   * and chat refuses a sender who is not in the thread, so a wrong pair is a 404 rather than a card
   * in a stranger's window.
   *
   * It cannot throw. A decision that has already committed is not undone by a chat service being
   * down, and 404 here has a mundane meaning the caller must not treat as one: a seeker who offers
   * before either side has said hello has no conversation to put the card in, which is why the
   * negotiation page, not chat, is the system of record for a first offer.
   *
   * @returns {Promise<{ok: boolean, messageId?: string, problem?: string}>}
   */
  async addOfferMessage({ listingId, participantIds, senderId, kind, body, payload = {} }) {
    const listing = Number(listingId);
    const sender = Number(senderId);
    const members = (Array.isArray(participantIds) ? participantIds : []).map(Number)
      .filter((id) => Number.isInteger(id) && id > 0);
    if (!Number.isInteger(listing) || listing <= 0) return { ok: false, problem: 'no listing' };
    if (members.length < 2) return { ok: false, problem: 'no participant pair' };
    if (!Number.isInteger(sender) || sender <= 0) return { ok: false, problem: 'no sender' };
    try {
      const { status, data } = await this.http.post('/internal/messages', {
        listing_id: listing,
        participant_ids: members,
        sender_id: sender,
        kind: String(kind || 'offer'),
        body: String(body || ''),
        payload,
      }, { 'X-Internal-Token': this.internalSecret, 'X-Acco-Service': this.config.service });
      if (!data || !data.message) {
        const message = (data && data.error && (data.error.message || data.error.code))
          || `chat replied ${status}`;
        Logger.debug(`offer card ${kind} not delivered (${message})`);
        return { ok: false, problem: message };
      }
      return { ok: true, messageId: String(data.message.id) };
    } catch (err) {
      Logger.warn(`offer card ${kind} dropped: ${err.message}`);
      return { ok: false, problem: err.message };
    }
  }
}

module.exports = { ChatService };
