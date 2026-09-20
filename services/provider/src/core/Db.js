'use strict';
const { Pool } = require('pg');
const { Tx } = require('./Tx');

/**
 * Db — the only place that owns the pg Pool for this service.
 *
 * Grants (scripts/db-init.ps1): full DML on `maintenance` (our schema: provider_profile,
 * service_request, request_status_history), INSERT on `platform.events`, SELECT on
 * listings + applications. `account` is NOT reachable from here by design — identity
 * comes over HTTP (IdentityClient), per docs/CONTRACTS.md §1.
 *
 * withTransaction(work) issues BEGIN/COMMIT/ROLLBACK and hands work() a Tx, so a job
 * transition (service_request + request_status_history + platform.events) is atomic.
 */
class Db {
  constructor(config, logger) {
    this.config = config;
    this.logger = logger;
    this.pool = new Pool(config.db);
    this.pool.on('error', (err) => {
      if (this.logger) this.logger.error(`idle client error ${err.message}`);
    });
  }

  async query(text, params = []) {
    const started = Date.now();
    const res = await this.pool.query(text, params);
    if (this.logger && Date.now() - started > 500) {
      this.logger.warn(`slow query ${Date.now() - started}ms rows=${res.rowCount}`);
    }
    return res;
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
    const client = await this.pool.connect();
    const tx = new Tx(client, this.logger);
    try {
      await client.query('BEGIN');
      const result = await work(tx);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (rbErr) {
        if (this.logger) this.logger.error(`rollback failed: ${rbErr.message}`);
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async ping() {
    return this.value('SELECT 1 AS ok');
  }

  async close() {
    await this.pool.end();
  }
}

module.exports = { Db };
