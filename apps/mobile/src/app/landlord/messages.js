import React from 'react';
import Messages from '../messages';

/**
 * The landlord mode tab for messages: the seeker's screen, unchanged.
 *
 * A landlord switching sides is in the same conversation as the seeker they were a moment ago, so
 * landlord mode must not render a second copy of the inbox — it renders this one and lets the bottom
 * bar do the navigating.
 */
export default function LandlordMessages() {
  return <Messages landlordMode />;
}
