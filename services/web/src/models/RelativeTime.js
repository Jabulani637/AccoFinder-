'use strict';

/**
 * RelativeTime — "2 hours ago" the way the hi-fi bylines and rail rows read it.
 * Shared because both a listing post ("2 hours ago · Listing") and an application
 * row ("Sent yesterday") need the same wording, and a card that said "3 days ago"
 * in one place and "2026-10-07" in another would look broken.
 */
const UNITS = [
  ['year', 31536000],
  ['month', 2592000],
  ['day', 86400],
  ['hour', 3600],
  ['minute', 60],
];

function dateOf(value) {
  if (!value) return null;
  const at = value instanceof Date ? value : new Date(value);
  return Number.isNaN(at.getTime()) ? null : at;
}

class RelativeTime {
  /** @param {Date|string|null} value @returns {string} '' when there is no usable timestamp */
  static since(value) {
    const at = dateOf(value);
    if (!at) return '';
    const seconds = Math.round((Date.now() - at.getTime()) / 1000);
    if (seconds < 60) return 'just now';
    for (const [word, size] of UNITS) {
      const n = Math.round(seconds / size);
      if (n >= 1) return `${n} ${word}${n === 1 ? '' : 's'} ago`;
    }
    return 'just now';
  }

  /** The same phrase with "Sent " in front, and "yesterday" where a day has passed. */
  static sent(value) {
    const at = dateOf(value);
    if (!at) return '';
    const days = Math.floor((Date.now() - at.getTime()) / 86400000);
    if (days === 1) return 'Sent yesterday';
    const phrase = RelativeTime.since(at);
    return phrase ? `Sent ${phrase}` : '';
  }
}

module.exports = RelativeTime;
