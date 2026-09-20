'use strict';
const { Pool } = require('pg');
const { Tx } = require('./Tx');
const { HttpError } = require('./HttpError');

/**
 * Db — the only place that owns the pg Pool for this service.
 *
 * It talks to ONE database: `acco_notify`, schema `notify` (entitlement,
 * notification, delivery, usage_log, events) — see docs/ARCHITECTURE.md §3.
 * There is no `account.*` SQL reachable from here by design: identity arrives
 * over HTTP through IdentityClient (docs/CONTRACTS.md §1), so `user_id` columns
 * are plain BIGINTs with no cross-database foreign keys (ARCHITECTURE §3).
 *
 * Fault isolation (ARCHITECTURE §9): every connection problem is translated into
 * HttpError 503 `database_unavailable`, so a dead DB degrades the pages instead
 * of throwing a 500, and `ping()` is bounded so /api/ready answers fast.
 */
class Db {
  constructor(config, logger) {
    this.config = config;
    this.logger = logger;
    this.pool = new Pool(config.db);
    this.pool.on('error', (err) => {
      if (this.logger) this.logger.error(`idle client error ${err.message}`);
    });
    this.lastError = '';
    this.lastCheckedAt = 0;
  }

  static DB_ERROR_CODES = new Set([
    'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EHOSTUNREACH',
    '53300', '57P01', '57P02', '57P03', '08000', '08003', '08006', '08P01', '3D000',
  ]);

  static isConnectionProblem(err) {
    if (!err) return false;
    if (Db.DB_ERROR_CODES.has(String(err.code))) return true;
    const msg = String(err.message || '');
    return /connect|server closed the connection|target database|no pg_hba|getaddrinfo/i.test(msg);
  }

  /** pg connection failures become a named 503 (never an unhandled 500). */
  static translate(err) {
    if (err instanceof HttpError) return err;
    if (Db.isConnectionProblem(err)) {
      return HttpError.databaseUnavailable('The notification store is not answering — try again in a moment.');
    }
    return err;
  }

  async query(text, params = []) {
    const started = Date.now();
    try {
      const res = await this.pool.query(text, params);
      this.lastError = '';
      this.lastCheckedAt = Date.now();
      if (this.logger && Date.now() - started > 500) {
        this.logger.warn(`slow query ${Date.now() - started}ms rows=${res.rowCount}`);
      }
      return res;
    } catch (err) {
      if (Db.isConnectionProblem(err)) {
        this.lastError = err.message;
        this.lastCheckedAt = Date.now();
        if (this.logger) this.logger.error(`database unavailable: ${err.message}`);
      }
      throw Db.translate(err);
    }
  }

  async all(text, params = []) {
    return (await this.query(text, params)).rows;
  }

  async one(text, params = []) {
    const rows = await this.all(text, params);
    return rows.length ? rows[0] : null;
  }

  async value(text, params = []) {
    const row = await this.one(text, params);
    return row ? row[Object.keys(row)[0]] : null;
  }

  async exec(text, params = []) {
    return (await this.query(text, params)).rowCount;
  }

  /**
   * @param {(tx: Tx) => Promise<any>} work
   * @returns {Promise<any>} whatever work() returned
   */
  async withTransaction(work) {
    const client = await this.pool.connect().catch((err) => {
      this.lastError = err.message;
      this.lastCheckedAt = Date.now();
      throw Db.translate(err);
    });
    const tx = new Tx(client, this.logger);
    try {
      await client.query('BEGIN');
      const result = await work(tx);
      await client.query('COMMIT');
      this.lastError = '';
      this.lastCheckedAt = Date.now();
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (rbErr) {
        if (this.logger) this.logger.error(`rollback failed: ${rbErr.message}`);
      }
      throw Db.translate(err);
    } finally {
      client.release();
    }
  }

  /** Bounded liveness check for /api/ready — a dead DB must answer in ~1 s. */
  async ping() {
    const probe = this.query('SELECT 1 AS ok');
    const timeout = new Promise((_, reject) => {
      const t = setTimeout(() => reject(new HttpError(503, 'database_unavailable', 'Notification store timed out')),
        this.config.readinessTimeoutMs);
      if (t.unref) t.unref();
    });
    return Promise.race([probe, timeout]);
  }

  /** Pool occupancy — `waiting > 0` means requests are queued for a client. */
  get stats() {
    return {
      total: this.pool.totalCount,
      idle: this.pool.idleCount,
      waiting: this.pool.waitingCount,
      last_error: this.lastError || null,
      last_checked_at: this.lastCheckedAt ? new Date(this.lastCheckedAt).toISOString() : null,
    };
  }

  async close() {
    await this.pool.end();
  }
}

module.exports = { Db };
