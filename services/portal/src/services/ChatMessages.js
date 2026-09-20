'use strict';

/** Wording of the landlord -> applicant first message when a chat is opened from the portal. */
class ChatMessages {
  static for(application) {
    const first = String(application.applicant_name || 'there').trim().split(/\s+/)[0];
    const title = String(application.listing_title || 'your listing').trim();
    return `Congratulations ${first}! Your application for "${title}" has been accepted. `
      + 'Let us coordinate the move-in details and the paperwork here.';
  }
}

module.exports = { ChatMessages };
