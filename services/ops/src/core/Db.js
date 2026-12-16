'use strict';
const { Pool } = require('pg');
const { Tx } = require('./Tx');

/**
 * Db — the only place that owns a pg Pool. Staff holds TWO of them, and both are
 * scoped by database, never by another team's schema:
 *
 *   new Db(config.db)     → acco_staff — the tables this service owns (§8.3)
 *   new Db(config.legacyDb) → the transitional read-through only (README §Transitional
 *                              sources); it is switched off by CF_MARKET_SOURCE=api
 *
 * Transaction helpers: withTransaction(work) issues BEGIN / COMMIT / ROLLBACK and
 * hands work() a Tx (bound to one pinned connection), so the guarded status
 * transition + its history row stay all-or-nothing.
 */
class Db {
  constructor(dbConfig, logger, name = 'own') {
    this.name = name;
    this.logger = logger;
    this.pool = new Pool(dbConfig);
    this.pool.on('error', (err) => {
      if (this.logger) this.logger.error(`${name} pool idle client error: ${err.message}`);
    });
  }

  /** Parameterised read/write outside a transaction. Returns pg result. */
  async query(text, params = []) {
    const started = Date.now();
    const res = await this.pool.query(text, params);
    if (this.logger && Date.now() - started > 500) {
      this.logger.warn(`slow query (${this.name}) ${Date.now() - started}ms rows=${res.rowCount}`);
    }
    return res;
  }

  async all(text, params = []) {
    return (await this.query(text, params)).rows;
  }

  async one(text, params = []) {
    const rows = (await this.query(text, params)).rows;
    return rows.length ? rows[0] : null;
  }

  async value(text, params = []) {
    const row = await this.one(text, params);
    if (!row) return null;
    return row[Object.keys(row)[0]];
  }

  async exec(text, params = []) {
    return (await this.query(text, params)).rowCount;
  }

  /**
   * Run work(tx) inside BEGIN ... COMMIT. Any throw rolls back and re-throws.
   * @param {(tx: Tx) => Promise<any>} work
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
        if (this.logger) this.logger.error('rollback failed: ' + rbErr.message);
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async ping() {
    return this.value('SELECT 1 AS ok');
  }

  /** true when the pool answers within `timeoutMs` (used by /healthz). */
  async health(timeoutMs = 700) {
    try {
      await Promise.race([
        this.query('SELECT 1'),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs)),
      ]);
      return true;
    } catch (err) {
      if (this.logger) this.logger.warn(`${this.name} db health probe failed: ${err.message}`);
      return false;
    }
  }

  async close() {
    await this.pool.end();
  }
}

module.exports = { Db };
