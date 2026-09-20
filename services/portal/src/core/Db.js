'use strict';
const { Pool } = require('pg');
const types = require('pg').types;
const { Logger } = require('./Logger');

/** Thin promise wrapper over a pg Pool. The only place a connection is ever touched. */
class Db {
  #pool = null;
  #queries = 0;

  constructor(config) {
    this.config = config;
    // DATE must stay 'YYYY-MM-DD': parsing to a local-midnight Date shifts it across UTC.
    types.setTypeParser(1082, (value) => value);
  }

  get pool() {
    if (!this.#pool) {
      const db = this.config.db;
      this.#pool = new Pool({
        host: db.host, port: db.port, database: db.database,
        user: db.user, password: db.password, max: db.max, ssl: db.ssl,
        application_name: `accofinder-${this.config.service}`,
      });
      this.#pool.on('error', (err) => Logger.error('idle client error', err.message));
      Logger.info(`pg pool ready ${db.user}@${db.host}:${db.port}/${db.database}`);
    }
    return this.#pool;
  }

  /** @returns {Promise<Array>} rows. `client` (a pg transaction connection) is optional. */
  async query(sql, params = [], client = null) {
    this.#queries += 1;
    const started = Date.now();
    try {
      const res = await (client || this.pool).query(sql, params);
      const ms = Date.now() - started;
      if (ms > 250) Logger.warn(`slow query ${ms}ms ${sql.replace(/\s+/g, ' ').slice(0, 120)}`);
      return res.rows;
    } catch (err) {
      Logger.error(`query failed: ${err.message} :: ${sql.replace(/\s+/g, ' ').slice(0, 160)}`);
      throw err;
    }
  }

  async all(sql, params = [], client = null) { return this.query(sql, params, client); }

  async one(sql, params = [], client = null) {
    const rows = await this.query(sql, params, client);
    return rows[0] ?? null;
  }

  /** First column of the first row (counts, exists-checks). */
  async value(sql, params = [], client = null) {
    const row = await this.one(sql, params, client);
    return row ? Object.values(row)[0] : null;
  }

  async exists(sql, params = [], client = null) {
    return (await this.value(sql, params, client)) !== null;
  }

  /** Runs fn(client) inside a transaction, committing on resolve / rolling back on throw. */
  async tx(fn) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const out = await fn(client);
      await client.query('COMMIT');
      return out;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch { /* connection already gone */ }
      throw err;
    } finally {
      client.release();
    }
  }

  get stats() { return { queries: this.#queries, total: this.pool.totalCount, idle: this.pool.idleCount }; }

  async health() {
    const v = await this.value('SELECT 1 AS ok');
    return v === 1;
  }

  async close() {
    if (this.#pool) await this.#pool.end();
    this.#pool = null;
  }
}

module.exports = { Db };
