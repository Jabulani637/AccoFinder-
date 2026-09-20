'use strict';

const { Pool } = require('pg');

/**
 * Db — one pg.Pool for the service, with parameterised querying only.
 *
 * services/web connects as `acco_service`: SELECT on listings/applications/chat,
 * INSERT/UPDATE on applications, INSERT on platform.events. It holds NO access to
 * the `account` schema — identity is resolved over HTTP by IdentityClient
 * (CONTRACTS §1). Nothing here can build SQL from user input — every value goes
 * through $n placeholders.
 */
class Db {
  /** @param {{dbConfig: object, logger?: {error: Function, warn: Function}}} deps */
  constructor({ dbConfig, logger }) {
    this.logger = logger;
    this.pool = new Pool(dbConfig);
    this.pool.on('error', (err) => {
      // An idle client died (server restart, network blip). pg keeps the pool
      // usable; log and let the next query surface any real problem.
      if (this.logger) this.logger.error('idle client error', { message: err.message });
    });
  }

  /** @returns {Promise<{rows: any[], rowCount: number|null}>} */
  async query(text, params = []) {
    const started = Date.now();
    try {
      const res = await this.pool.query(text, params);
      const ms = Date.now() - started;
      if (ms > 500 && this.logger) this.logger.warn(`slow query ${ms}ms`, { text: Db.collapse(text) });
      return res;
    } catch (err) {
      if (this.logger) {
        this.logger.error(`query failed (${err.code || err.name})`, {
          message: err.message,
          text: Db.collapse(text),
        });
      }
      throw err;
    }
  }

  /** First row or null. */
  async one(text, params = []) {
    const { rows } = await this.query(text, params);
    return rows.length ? rows[0] : null;
  }

  /** All rows. */
  async all(text, params = []) {
    const { rows } = await this.query(text, params);
    return rows;
  }

  /** Single scalar of the first row (or null). */
  async value(text, params = []) {
    const row = await this.one(text, params);
    if (!row) return null;
    const keys = Object.keys(row);
    return keys.length ? row[keys[0]] : null;
  }

  /** Runs fn inside a transaction on a dedicated client. */
  async transaction(fn) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* connection already gone */ }
      throw err;
    } finally {
      client.release();
    }
  }

  async ping() {
    await this.value('SELECT 1');
    return true;
  }

  async close() {
    await this.pool.end();
  }

  static collapse(text) {
    return String(text).replace(/\s+/g, ' ').trim().slice(0, 160);
  }
}

module.exports = Db;
