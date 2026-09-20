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
}

module.exports = { ChatService };
