'use strict';

/**
 * Tx — a transaction-scoped SQL handle (one pinned pg client).
 * Repositories take `db | tx` as their target and call `target.query(...)`, so the
 * exact same method serves a plain read and the multi-statement webhook transaction
 * (gateway_event + charge + money_history + events outbox).
 */
class Tx {
  constructor(client, logger) {
    this.client = client;
    this.logger = logger;
  }

  async query(text, params = []) {
    return this.client.query(text, params);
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
}

module.exports = { Tx };
