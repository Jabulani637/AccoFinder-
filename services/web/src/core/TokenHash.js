'use strict';

const crypto = require('crypto');

/**
 * TokenHash — the one place the `cf_session` token is turned into its
 * `account.sessions.token_hash` form (lower-case hex SHA-256, CONTRACTS §1).
 *
 * The contract shows the SQL-side spelling `encode(sha256($1::bytea),'hex')`;
 * hashing in JS first is byte-for-byte identical (verified against PostgreSQL)
 * and gives us the same key for the in-process cache and for the DELETE that
 * backs logout — so a token is never re-hashed on every asset request.
 */
class TokenHash {
  /** @param {string} token raw 64-hex cookie value @returns {string} 64-hex sha256 */
  static of(token) {
    return crypto.createHash('sha256').update(String(token), 'utf8').digest('hex');
  }

  /**
   * Structural check for the cookie value only (64 hex chars, as documented).
   * @param {string} token
   */
  static looksValid(token) {
    return typeof token === 'string' && /^[0-9a-f]{64}$/i.test(token.trim());
  }

  static random() {
    return crypto.randomBytes(32).toString('hex');
  }
}

module.exports = TokenHash;
