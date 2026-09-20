'use strict';

/**
 * Tx — thin wrapper over a pinned pg client inside Db.withTransaction().
 * Same query/one/all/exec surface as Db, but every statement runs on the one
 * connection the transaction was opened on (so FOR UPDATE locks and the
 * status/history/log/event writes commit or roll back together).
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
    return (await this.client.query(text, params)).rows;
  }

  async one(text, params = []) {
    const res = await this.client.query(text, params);
    return res.rows.length ? res.rows[0] : null;
  }

  async value(text, params = []) {
    const row = await this.one(text, params);
    if (!row) return null;
    return row[Object.keys(row)[0]];
  }

  async exec(text, params = []) {
    return (await this.client.query(text, params)).rowCount;
  }
}

module.exports = { Tx };
