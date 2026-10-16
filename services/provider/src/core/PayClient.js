'use strict';
const { CircuitBreaker } = require('./CircuitBreaker');

/**
 * PayClient — the provider portal's window onto `services/payments`, and it only ever looks.
 *
 *   GET <CF_PAY_INTERNAL>/internal/charges?request_id=&kind=invoice
 *   GET <CF_PAY_INTERNAL>/internal/payouts?charge_id=
 *
 * The invoice on a job is raised by the landlord's portal and the payout is created by payments' own
 * webhook when the host's money clears — neither happens here. What this service adds is the answer to
 * the two questions a provider asks about a finished job, which they cannot get from the job row
 * because provider stores no money at all: *how much am I getting* (`payout.fee.net_zar`, the split
 * payments took out of the invoice) and *where is it* (`payout.status`).
 *
 * Reads are joined by the job, not by a foreign key provider holds: `charge.request_id` is the job and
 * `payout.charge_id` is the charge. A second copy of either link in this service's schema would be a
 * second answer that goes stale the moment one of them is not written.
 *
 * Every method returns rather than throws. The job page is provider's own SQL and is complete without
 * the money strip; a payments outage costs a provider the sight of a number, not the job they did
 * (ARCHITECTURE §9.1 rule 3). Nothing here retries: the reads are by job, and the page that asks has
 * already proved the job is the viewer's (`JobService.detail` → `findOwned`), so the second question is
 * the answer that may have moved — which is a reason to reload the page, not to dial twice inside it.
 * `X-Acting-User` travels so payments' log says whose job this was, not merely that a peer asked.
 */
class PayClient {
  static INVOICE_KIND = 'invoice';

  constructor({ config, logger = null, fetchImpl = null }) {
    this.baseUrl = String(config.payApiUrl || '').replace(/\/+$/, '');
    /** The billing site as a browser sees it, for the one link this portal can honestly give. */
    this.webUrl = String(config.payWebUrl || '').replace(/\/+$/, '');
    this.secret = config.internalSecret;
    this.timeoutMs = Math.max(200, Number(config.payTimeoutMs || 2000));
    this.logger = logger;
    this.fetch = fetchImpl || ((url, init) => fetch(url, init));
    this.breaker = new CircuitBreaker({
      name: 'payments',
      threshold: Number(config.breakerThreshold) || 3,
      openMs: Number(config.breakerMs) || 15000,
      logger,
    });
    this.stats = { read: 0, failed: 0, breakerSkips: 0 };
    this.lastProblem = null;
  }

  /**
   * One GET against the money service, answered in payments' own shape or not at all.
   * @returns {Promise<{ok: boolean, data: object|null, problem: string|null}>}
   */
  async #get(route, actor = null) {
    if (!this.breaker.allow()) {
      this.stats.breakerSkips += 1;
      const message = `circuit open (${this.breaker.lastProblem || 'unreachable'})`;
      this.lastProblem = message;
      return { ok: false, data: null, problem: message };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetch(`${this.baseUrl}${route}`, {
        method: 'GET',
        headers: {
          accept: 'application/json',
          'x-internal-token': this.secret,
          'x-acting-service': 'provider',
          ...(actor ? { 'x-acting-user': String(actor) } : {}),
        },
        signal: controller.signal,
      });
      this.breaker.onSuccess();
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        const message = (body && body.error && (body.error.message || body.error.code)) || `payments answered ${response.status}`;
        this.stats.failed += 1;
        this.lastProblem = message;
        return { ok: false, data: null, problem: message };
      }
      this.stats.read += 1;
      this.lastProblem = null;
      return { ok: true, data: body || {}, problem: null };
    } catch (err) {
      const message = err.name === 'AbortError' ? 'timed out' : err.message;
      this.stats.failed += 1;
      this.breaker.onFailure(message);
      this.lastProblem = message;
      return { ok: false, data: null, problem: message };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The invoice a job was billed for, if it has one.
   * @returns {Promise<{ok: boolean, charge: object|null, problem: string|null}>}
   */
  async jobInvoice(requestId, { viewer = null } = {}) {
    const job = Number(requestId);
    if (!Number.isInteger(job) || job <= 0) return { ok: false, charge: null, problem: 'no job id' };
    const params = new URLSearchParams({
      request_id: String(job), kind: PayClient.INVOICE_KIND, limit: '5',
    });
    const out = await this.#get(`/internal/charges?${params}`, viewer);
    if (!out.ok) return { ok: false, charge: null, problem: out.problem };
    const charges = (out.data && out.data.charges) || [];
    return { ok: true, charge: charges.length ? charges[0] : null, problem: null };
  }

  /**
   * The transfer one paid invoice funded.
   * @returns {Promise<{ok: boolean, payout: object|null, problem: string|null}>}
   */
  async payoutForCharge(chargeId, { viewer = null } = {}) {
    const charge = Number(chargeId);
    if (!Number.isInteger(charge) || charge <= 0) return { ok: false, payout: null, problem: 'no charge id' };
    const params = new URLSearchParams({ charge_id: String(charge), limit: '5' });
    const out = await this.#get(`/internal/payouts?${params}`, viewer);
    if (!out.ok) return { ok: false, payout: null, problem: out.problem };
    const payouts = (out.data && out.data.payouts) || [];
    return { ok: true, payout: payouts.length ? payouts[0] : null, problem: null };
  }

  /**
   * Both reads a job page needs, in the order that costs nothing when there is nothing to show:
   * a job nobody has invoiced yet does not ask payments for a payout.
   *
   * @returns {Promise<{ok: boolean, invoice: object|null, payout: object|null, problem: string|null}>}
   */
  async forJob(requestId, { viewer = null } = {}) {
    const billed = await this.jobInvoice(requestId, { viewer });
    if (!billed.ok) return { ok: false, invoice: null, payout: null, problem: billed.problem };
    if (!billed.charge) return { ok: true, invoice: null, payout: null, problem: null };
    const paid = await this.payoutForCharge(billed.charge.id, { viewer });
    if (!paid.ok) {
      // The invoice is a fact and the transfer is not: the page shows what the job was billed at and
      // says the payout state is unreadable, rather than dropping the whole strip.
      return { ok: true, invoice: billed.charge, payout: null, problem: paid.problem };
    }
    return { ok: true, invoice: billed.charge, payout: paid.payout, problem: paid.problem };
  }

  /** Payments' printable receipt for a charge — the one money link this portal can name. */
  receiptUrl(chargeId) {
    const id = Number(chargeId);
    if (!this.webUrl || !Number.isInteger(id) || id <= 0) return '';
    return `${this.webUrl}/invoices/${id}`;
  }
}

module.exports = { PayClient };
