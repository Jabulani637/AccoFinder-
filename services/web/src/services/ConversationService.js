'use strict';

const HttpError = require('../core/HttpError');
const Conversation = require('../models/Conversation');

/**
 * ConversationService — hands a seeker off to services/chat.
 *
 * Flow for /applications/:id/conversation and "Message landlord":
 *  1. resolve the (listing, applicant, landlord) triple from our own DB reads,
 *  2. reuse an existing thread if `chat.participant` already pairs them,
 *  3. otherwise POST /api/conversations on the chat service (127.0.0.1:4000),
 *     forwarding the caller's `cf_session` so chat runs its own SessionAuth,
 *  4. the controller 302s the browser to chat.accofinder.localhost/conversation/:id.
 *
 * Chat being down or refusing is surfaced as ServiceUnavailableError / HttpError
 * and rendered as the friendly 502 page — never a silent dead link.
 */
class ConversationService {
  /**
   * @param {{chatClient: import('../core/HttpClient'), chatRepo, listingService,
   *          applicationService, config, logger?}} deps
   */
  constructor({ chatClient, chatRepo, listingService, applicationService, config, logger }) {
    this.chat = chatClient;
    this.chatRepo = chatRepo;
    this.listings = listingService;
    this.applications = applicationService;
    this.config = config;
    this.logger = logger ? logger.child('conversation') : null;
  }

  cookieHeader(req) {
    const name = this.config.cookie.name;
    if (req && req.cookies && req.cookies[name]) return `${name}=${req.cookies[name]}`;
    return req && req.headers && req.headers.cookie ? req.headers.cookie : '';
  }

  /**
   * Open (or reuse) the thread belonging to one of my applications.
   * @returns {Promise<Conversation>}
   */
  async openForApplication({ applicationId, user, req }) {
    const application = await this.applications.getOwned(applicationId, user);
    const listing = application.listing;
    if (!listing || !listing.id) {
      throw new HttpError(409, 'listing_gone', 'That listing is no longer on the marketplace, so there is nothing to open a chat about.');
    }
    return this.open({
      listingId: listing.id,
      listing,
      applicant: user,
      landlordUserId: listing.landlordId,
      firstMessage: `Hello, I applied for "${listing.title}". Could we talk about it?`,
      req,
    });
  }

  /** "Message landlord" straight from a listing page (no application needed). */
  async openForListing({ listingId, user, req, firstMessage }) {
    const { listing } = await this.listings.findViewable(listingId);
    return this.open({
      listingId: listing.id,
      listing,
      applicant: user,
      landlordUserId: listing.landlordId,
      firstMessage: firstMessage || `Hello, I am interested in "${listing.title}". Is it still available?`,
      req,
    });
  }

  async open({ listingId, listing, applicant, landlordUserId, firstMessage, req }) {
    if (listing && listing.isFixture) {
      throw new HttpError(409, 'fixture_listing',
        'This is a demo (fixture) listing: chat needs real listing rows in the database, so messaging is disabled while CF_FIXTURES=1 is feeding the site.');
    }
    const landlord = Number(landlordUserId);
    if (!Number.isFinite(landlord) || landlord <= 0) {
      throw new HttpError(409, 'no_landlord', 'This listing has no landlord account to message yet.');
    }
    if (landlord === Number(applicant.id)) {
      throw new HttpError(409, 'self_chat', 'You cannot message yourself about your own listing.');
    }

    // Ensure the participant pair exists before asking chat for a thread.
    const existing = await this.chatRepo.findPairConversation(listingId, applicant.id, landlord)
      .catch(() => null);
    if (existing && existing.id) {
      if (this.logger) this.logger.info('reusing conversation', { id: existing.id, listingId });
      return Conversation.fromChatResponse({ conversation: existing }, { listingId, createdNow: false });
    }

    const body = {
      listing_id: Number(listingId),
      applicant_user_id: Number(applicant.id),
      landlord_user_id: landlord,
      first_message: String(firstMessage || '').slice(0, 2000),
    };

    const res = await this.chat.request('POST', '/api/conversations', {
      json: body,
      cookie: this.cookieHeader(req),
      headers: { 'x-requested-with': 'fetch', 'content-type': 'application/json' },
    });

    if (!res.ok) {
      const envelope = res.body && res.body.error ? res.body.error : {};
      if (this.logger) this.logger.warn('chat refused', { status: res.status, code: envelope.code, listingId });
      throw new HttpError(
        res.status === 401 ? 401 : res.status === 403 ? 403 : 502,
        envelope.code || 'chat_refused',
        envelope.message || `Chat service refused to open a conversation (${res.status}).`,
      );
    }

    const conversation = Conversation.fromChatResponse(res.body, { listingId, createdNow: true });
    if (!conversation.isOpenable) {
      throw new HttpError(502, 'chat_bad_response', 'Chat service replied without a conversation id.');
    }
    return conversation;
  }

  /** Absolute URL for the browser hand-off. */
  conversationUrl(conversation) {
    return `${this.config.chatPublicUrl}/conversation/${conversation.id}`;
  }
}

module.exports = ConversationService;
