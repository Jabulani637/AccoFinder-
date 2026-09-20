'use strict';

/**
 * Tx — a transaction-scoped SQL handle (one pinned pg client).
 * Repositories accept `db | tx` everywhere and use `target.query(...)`, so the
 * same repository method works inside and outside a transaction.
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
