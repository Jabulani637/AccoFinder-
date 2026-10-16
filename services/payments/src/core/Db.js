'use strict';
const { Pool, types } = require('pg');
const { Tx } = require('./Tx');

// pg's default DATE parser turns 5 September into a Date at local midnight, which is 3 September 22:00 in
// UTC — and every model that prints it with `toISOString()` shows the guest a day early. The text pg
// received is already exactly the calendar day the column holds, so that is what this service keeps.
// (See core/Dates.js for the fallback when a Date arrives from somewhere else.)
types.setTypeParser(types.builtins.DATE, (value) => value);

/**
 * Db — the only place that owns the pg Pool, and the only place that can reach the
 * `acco_payments` database (ARCHITECTURE §3: one database per service, this service
 * the only writer).
 *
 * `withTransaction(work)` is the spine of the money rules: a webhook that moves a
 * charge, appends `money_history` and publishes the outbox event does all three or
 * nothing. The dedupe insert into `gateway_event` is deliberately the FIRST statement
 * inside that transaction, so a concurrent duplicate delivery blocks on the unique
 * index and then finds nothing to do rather than double-paying.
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

  /** First column of the first row — COUNT/EXISTS/RETURNING-column reads. */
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
      await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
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

  /** Used by /api/ready — a real round trip, not a pool-alive guess. */
  async ping(timeoutMs = 1500) {
    const started = Date.now();
    const value = await this.value('SELECT 1 AS ok');
    return { ok: value === 1, ms: Date.now() - started };
  }

  async close() {
    await this.pool.end();
  }
}

module.exports = { Db };
