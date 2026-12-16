'use strict';
const { HttpClient } = require('./HttpClient');

/**
 * PaymentsClient — ops' only contact with services/payments (CONTRACTS §8.4).
 *
 * ops owns the desk ledger (ops.payment) and the commission split; payments owns the money
 * rails. So ops reads here and asks payments to raise a charge, never marking anything paid:
 *
 *   GET  /internal/plans                    the platform's published fee percentage
 *   GET  /internal/charges?listing_id=…     online rent already settled for a property's rooms
 *   GET  /internal/charges/:id              live status of a statement's charge
 *   POST /internal/charges                  raise the statement invoice
 *
 * Every read degrades rather than throws: a statement can still state the desk split when
 * payments is down, with the online column and charge status shown as unavailable.
 */
class PaymentsClient {
  constructor({ config, logger, http = null }) {
    this.config = config;
    this.logger = logger;
    this.http = http || new HttpClient({
      baseUrl: config.paymentsApi,
      name: 'payments',
      timeoutMs: config.peerTimeoutMs,
      logger,
      threshold: config.breakerThreshold,
      openMs: config.breakerOpenMs,
    });
    this.feePct = null;
    this.feeAt = 0;
  }

  headers() {
    return { 'X-Internal-Token': this.config.internalSecret };
  }

  /** The live platform percentage, cached for a minute; the config mirror when offline. */
  async platformFeePct() {
    if (this.feePct !== null && Date.now() - this.feeAt < 60000) return this.feePct;
    try {
      const { status, data } = await this.http.get('/internal/plans', this.headers());
      const n = status < 400 && data ? Number(data.fee_pct) : NaN;
      if (Number.isFinite(n) && n >= 0 && n <= 50) {
        this.feePct = n;
        this.feeAt = Date.now();
        return n;
      }
    } catch (err) {
      this.logger.warn(`payments fee read failed: ${err.message}`);
    }
    return this.config.platformFeePct;
  }

  /**
   * Paid `rent` charges for a property's rooms inside a month. Rent charges carry listing_id;
   * the month is read from `created_at` because a charge row has no paid_at column.
   * @returns {Promise<{ok:boolean, total:number, platformFee:number, count:number, problem:string|null}>}
   */
  async onlineRent({ listingIds = [], from, to }) {
    if (!listingIds.length) return { ok: true, total: 0, platformFee: 0, count: 0, problem: null };
    let total = 0;
    let platformFee = 0;
    let count = 0;
    try {
      for (const listingId of listingIds) {
        const { status, data } = await this.http.get('/internal/charges', this.headers(), {
          query: { listing_id: listingId, kind: 'rent', status: 'paid', limit: 200 },
        });
        if (status >= 400) {
          return { ok: false, total: 0, platformFee: 0, count: 0, problem: `payments replied ${status}` };
        }
        for (const charge of (data && data.charges) || []) {
          const day = String(charge.created_at || '').slice(0, 10);
          if (!day || day < from || day > to) continue;
          total += Number(charge.amount_zar || 0);
          platformFee += Number((charge.fee && charge.fee.platform_fee_zar) || 0);
          count += 1;
        }
      }
      return {
        ok: true,
        total: Math.round(total * 100) / 100,
        platformFee: Math.round(platformFee * 100) / 100,
        count,
        problem: null,
      };
    } catch (err) {
      this.logger.warn(`payments rent read failed: ${err.message}`);
      return { ok: false, total: 0, platformFee: 0, count: 0, problem: 'payments is not answering' };
    }
  }

  /** GET /internal/charges/:id — the live status behind a raised statement. */
  async charge(id) {
    if (!id) return null;
    try {
      const { status, data } = await this.http.get(`/internal/charges/${Number(id)}`, this.headers());
      return status < 400 && data ? data.charge || null : null;
    } catch (err) {
      this.logger.warn(`payments charge ${id} read failed: ${err.message}`);
      return null;
    }
  }

  /**
   * GET /internal/rent/host/:id — the same statement the host's own portal renders, for the
   * support desk's Customer 360 panel. Support staff must quote the customer's own numbers, not
   * a second arithmetic; a payments outage degrades the panel to null and says so.
   *
   * @returns {Promise<{ok:boolean, leases:object[], totals:object|null, problem:string|null}>}
   */
  async hostRent(hostUserId, { limit = 100 } = {}) {
    const host = Number(hostUserId);
    if (!Number.isInteger(host) || host <= 0) return { ok: false, leases: [], totals: null, problem: 'no host id' };
    try {
      const { status, data } = await this.http.get(`/internal/rent/host/${host}`, this.headers(), {
        query: { limit: Math.min(Math.max(Number(limit) || 100, 1), 100) },
      });
      if (status >= 400) {
        return { ok: false, leases: [], totals: null, problem: `payments replied ${status}` };
      }
      return { ok: true, leases: (data && data.leases) || [], totals: (data && data.totals) || null, problem: null };
    } catch (err) {
      this.logger.warn(`payments rent read for host ${host} failed: ${err.message}`);
      return { ok: false, leases: [], totals: null, problem: 'payments is not answering' };
    }
  }

  /** POST /internal/charges — create the charge; the caller owns the response handling. */
  createCharge(input) {
    return this.http.post('/internal/charges', input, this.headers());
  }
}

module.exports = { PaymentsClient };
