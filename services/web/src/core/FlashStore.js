'use strict';

const Flash = require('../models/Flash');

/**
 * FlashStore — in-process, per-session one-shot messages for the
 * POST → redirect → GET pattern (withdraw, apply, logout).
 *
 * Keyed by the session token *hash* (never the raw cookie) and bounded/TTL'd, so
 * it cannot grow without limit on a long-running dev box. A multi-instance
 * deployment would swap this for a cookie-based store; the call sites stay the
 * same because they only see `push` / `take`.
 */
class FlashStore {
  /** @param {{ttlMs?: number, maxPerSession?: number, maxSessions?: number}} opts */
  constructor({ ttlMs = 180000, maxPerSession = 6, maxSessions = 2000 } = {}) {
    this.ttlMs = ttlMs;
    this.maxPerSession = maxPerSession;
    this.maxSessions = maxSessions;
    /** @type {Map<string, {items: Flash[], expiresAt: number}>} */
    this.buckets = new Map();
  }

  push(tokenHash, message, level = 'info') {
    if (!tokenHash) return null;
    const flash = message instanceof Flash ? message : new Flash(message, level);
    if (!flash.isReadable) return null;
    const bucket = this.open(tokenHash);
    bucket.items.push(flash);
    if (bucket.items.length > this.maxPerSession) bucket.items.shift();
    return flash;
  }

  /** Consumes the pending flashes (called once per rendered page). */
  take(tokenHash) {
    if (!tokenHash) return [];
    const bucket = this.buckets.get(tokenHash);
    if (!bucket) return [];
    this.buckets.delete(tokenHash);
    const now = Date.now();
    return bucket.items.filter((f) => now - new Date(f.at).getTime() <= this.ttlMs);
  }

  /** @returns {{tokenHash?: string, cookieName?: string}} middleware options */
  middleware({ tokenHashOf, cookieName }) {
    return (req, res, next) => {
      const hash = typeof tokenHashOf === 'function' ? tokenHashOf(req) : req.tokenHash;
      res.locals.flashes = hash ? this.take(hash) : [];
      if (cookieName && req.cookies) res.locals.hasSessionCookie = Boolean(req.cookies[cookieName]);
      next();
    };
  }

  open(tokenHash) {
    this.sweep();
    let bucket = this.buckets.get(tokenHash);
    if (!bucket) {
      if (this.buckets.size >= this.maxSessions) {
        const oldest = this.buckets.keys().next();
        if (!oldest.done) this.buckets.delete(oldest.value);
      }
      bucket = { items: [], expiresAt: Date.now() + this.ttlMs };
      this.buckets.set(tokenHash, bucket);
    }
    bucket.expiresAt = Date.now() + this.ttlMs;
    return bucket;
  }

  sweep() {
    const now = Date.now();
    for (const [key, bucket] of this.buckets) if (bucket.expiresAt < now) this.buckets.delete(key);
  }

  clear() { this.buckets.clear(); }

  get size() { return this.buckets.size; }
}

module.exports = FlashStore;
