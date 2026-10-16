'use strict';
const { HttpClient } = require('./HttpClient');
const { CircuitBreaker } = require('./CircuitBreaker');
const { Logger } = require('./Logger');

/**
 * PayClient — the one place the landlord portal asks `services/payments` to make money exist
 * (CONTRACTS §8.4: other services create money, they never move it).
 *
 *   POST <CF_PAY_INTERNAL>/internal/charges
 *     { user_id, kind, amount_zar, listing_id, request_id, metadata, initiate }
 *   → 201 { charge, checkout_url, reference, gateway, fee }
 *
 * Two charge kinds and one lease come from here:
 *
 *   • `holding_fee` (hybrid pricing §5) is raised against the *seeker* when a negotiation ends on an
 *     agreed number: they pay to take the unit off the market while the paperwork runs;
 *   • `invoice` (docs/rent-payments-brief.md §3, "maintain service payment") is raised against the
 *     *host* when they confirm a provider's completed job. The amount is `service_request.quote_zar` —
 *     the number the provider named when they started the work — and `metadata.provider_user_id` is the
 *     only thing payments uses to decide who the money is for. Portal never sends an amount it worked
 *     out itself and never sends the provider's identity from a second source; one agreed number, one
 *     recorded payee.
 *
 * Nothing here collects or pays anything out. `checkout_url` is payments' own hosted page, the moment the
 * money clears is payments' webhook, and the payout to the provider is that webhook's own doing — which is
 * why the fee is not computed here either: payments splits the invoice once, at creation, and pays the
 * provider the `net` of that same split.
 *
 * `hold` and `invoice` deliberately cannot throw, for the same reason `NotifyClient.send` cannot: the
 * moment that triggered them has already committed. A payments service that is down, broken or refuses the
 * shape leaves the thread agreed / the job confirmed and logs one line; it must not turn a seeker's
 * accepted offer into a 502 they can retry into a second charge.
 *
 * `retries: 0` is not a tuning choice. A POST that is answered twice is two charges, and the second
 * one is a card decline the seeker will argue about — so this call may time out and never repeat.
 */
class PayClient {
  static HOLDING_KIND = 'holding_fee';
  static INVOICE_KIND = 'invoice';

  constructor({ config, http = null }) {
    this.internalSecret = config.internalSecret;
    this.http = http || new HttpClient({
      baseUrl: config.pricing.payApi,
      name: 'payments',
      timeoutMs: Number(config.pricing.payTimeoutMs || config.httpTimeoutMs || 5000),
      retries: 0,
      breaker: new CircuitBreaker({
        name: 'payments', threshold: config.breakerThreshold, openMs: config.breakerOpenMs, logger: Logger,
      }),
    });
    this.stats = { held: 0, invoiced: 0, leased: 0, failed: 0 };
    this.lastProblem = null;
  }

  /**
   * @param {{userId: number|string, listingId: number|string, amountZar: number|string,
   *          requestId?: number|string, metadata?: object}} charge
   *   `requestId` is the negotiation id: payments keeps it on the ledger row, which is how a
   *   dispute about a fee finds the thread it came from without a cross-schema foreign key.
   * @returns {Promise<{ok: boolean, chargeId?: string, checkoutUrl?: string,
   *                    reference?: string, problem?: string}>}
   */
  async hold({ userId, listingId, amountZar, requestId = null, metadata = {} }) {
    const payer = Number(userId);
    const amount = Number(amountZar);
    if (!Number.isInteger(payer) || payer <= 0) return { ok: false, problem: 'no payer' };
    if (!Number.isFinite(amount) || amount <= 0) return { ok: false, problem: 'no amount' };
    const listing = Number(listingId);
    const request = Number(requestId);
    try {
      const { status, data } = await this.http.request('/internal/charges', {
        method: 'POST',
        body: {
          user_id: payer,
          kind: PayClient.HOLDING_KIND,
          amount_zar: amount,
          listing_id: Number.isInteger(listing) && listing > 0 ? listing : undefined,
          request_id: Number.isInteger(request) && request > 0 ? request : undefined,
          metadata,
          // Ask the gateway for a checkout page in the same call: the seeker is about to be sent a
          // link, and a charge that exists without one is a row nobody can pay.
          initiate: true,
        },
        headers: {
          'X-Internal-Token': this.internalSecret,
          'X-Acting-User': String(payer),
          'X-Acting-Service': 'portal',
        },
      });
      const charge = data && data.charge;
      if (!charge || charge.id === undefined || charge.id === null) {
        const message = (data && data.error && (data.error.message || data.error.code))
          || `payments replied ${status}`;
        this.stats.failed += 1;
        this.lastProblem = message;
        Logger.warn(`holding fee charge refused for user ${payer}: ${message}`);
        return { ok: false, problem: message };
      }
      this.stats.held += 1;
      return {
        ok: true,
        chargeId: String(charge.id),
        // Payments' own hosted page for this charge. When the gateway call inside the create failed,
        // payments still answers with the row and a `retry_path` but no usable page, and an empty
        // string here is what makes the negotiation page say "the fee is not available yet" instead
        // of sending a seeker to a checkout that does not exist.
        checkoutUrl: data.checkout_url || '',
        reference: data.reference || charge.reference || '',
        status: charge.status || '',
      };
    } catch (err) {
      this.stats.failed += 1;
      this.lastProblem = err.message;
      Logger.warn(`holding fee charge dropped for user ${payer}: ${err.message}`);
      return { ok: false, problem: err.message };
    }
  }

  /**
   * The money side of one confirmed job, read from the service that owns it.
   *
   *   GET <CF_PAY_INTERNAL>/internal/charges?request_id=&kind=invoice
   *
   * Portal asks this rather than keeping its own `invoice_charge_id` column: `charge.request_id` is
   * already the job, so a second copy of that link in `maintenance.service_request` would be a second
   * answer to "has this job been invoiced" — and the two disagree the moment one of them is not written.
   *
   * @returns {Promise<{ok: boolean, charge: object|null, problem: string|null}>}
   *   `charge` is payments' own API shape, or null when the job has no invoice yet.
   */
  async jobInvoice(requestId, { hostUserId = null } = {}) {
    const request = Number(requestId);
    if (!Number.isInteger(request) || request <= 0) return { ok: false, charge: null, problem: 'no job id' };
    try {
      const { status, ok, data } = await this.http.request(
        `/internal/charges?request_id=${request}&kind=${PayClient.INVOICE_KIND}&limit=5`,
        {
          method: 'GET',
          headers: {
            'X-Internal-Token': this.internalSecret,
            ...(hostUserId ? { 'X-Acting-User': String(hostUserId) } : {}),
            'X-Acting-Service': 'portal',
          },
        }
      );
      if (!ok) {
        const message = (data && data.error && (data.error.message || data.error.code)) || `payments replied ${status}`;
        this.lastProblem = message;
        return { ok: false, charge: null, problem: message };
      }
      const charges = (data && data.charges) || [];
      return { ok: true, charge: charges.length ? charges[0] : null, problem: null };
    } catch (err) {
      this.lastProblem = err.message;
      return { ok: false, charge: null, problem: err.message };
    }
  }

  /**
   * Every invoice this host has been billed for, in one call, so the maintenance desk can show the
   * payment state of a closed job without asking payments once per row.
   *
   *   GET <CF_PAY_INTERNAL>/internal/charges?user_id=&kind=invoice&limit=200
   *
   * Filtered by `user_id`, which is the payer — the host — because that is the column payments answers
   * ownership questions with. Reading a job's invoice by `request_id` alone (the shape `jobInvoice` uses)
   * would be a per-row call, and a desk with a hundred jobs would turn one page view into a hundred.
   *
   * @returns {Promise<{ok: boolean, charges: Array<object>, problem: string|null}>}
   */
  async hostInvoices(hostUserId, { limit = 200 } = {}) {
    const host = Number(hostUserId);
    if (!Number.isInteger(host) || host <= 0) return { ok: false, charges: [], problem: 'no host id' };
    try {
      const params = new URLSearchParams({
        user_id: String(host),
        kind: PayClient.INVOICE_KIND,
        limit: String(Math.min(Math.max(Number(limit) || 100, 1), 200)),
      });
      const { status, ok, data } = await this.http.request(`/internal/charges?${params}`, {
        method: 'GET',
        headers: {
          'X-Internal-Token': this.internalSecret,
          'X-Acting-User': String(host),
          'X-Acting-Service': 'portal',
        },
      });
      if (!ok) {
        const message = (data && data.error && (data.error.message || data.error.code)) || `payments replied ${status}`;
        this.lastProblem = message;
        return { ok: false, charges: [], problem: message };
      }
      return { ok: true, charges: (data && data.charges) || [], problem: null };
    } catch (err) {
      this.lastProblem = err.message;
      return { ok: false, charges: [], problem: err.message };
    }
  }

  /**
   * Raise the invoice a confirmed job owes its provider (brief: "landlord can choose service provider and
   * pay them via the platform").
   *
   *   POST <CF_PAY_INTERNAL>/internal/charges
   *     { user_id: host, kind: 'invoice', amount_zar: quote, request_id: job,
   *       metadata: { provider_user_id, … }, initiate: true }
   *
   * The three fields payments cannot get from anywhere else, and why each is where it is:
   *
   *   • `user_id` is the HOST, because the host is the payer — every later read a host makes ("what have I
   *     paid, what is outstanding") is filtered by the charge's owner, and a charge owned by the provider
   *     would be invisible to the person who has to pay it;
   *   • `amount_zar` is `service_request.quote_zar` as it already stands — the number the provider named
   *     when they started the work. Portal never sends a figure it worked out, and the host does not get to
   *     re-price the job at close-out;
   *   • `metadata.provider_user_id` is who the money is for. Payments reads the payee only from its own
   *     receipt, so a job reassigned after the invoice was raised cannot move the money behind anybody's
   *     back.
   *
   * Idempotent by reading first: a job that already has an invoice reports that invoice instead of getting
   * a second one. That is what makes the "raise it" button on a job page safe to press twice, and what
   * lets a confirm whose charge call timed out be repaired without a database edit.
   *
   * Cannot throw, for the same reason as `hold`: the job is already confirmed, and a payments outage must
   * not become a 502 on a landlord's close-out.
   *
   * @param {{hostUserId, providerUserId, amountZar, requestId, listingId?, note?, metadata?}} invoice
   * @returns {Promise<{ok: boolean, chargeId?: string, checkoutUrl?: string, status?: string,
   *                    amountZar?: number|string, reused?: boolean, problem?: string}>}
   */
  async invoice({ hostUserId, providerUserId, amountZar, requestId, listingId = null, note = '', metadata = {} } = {}) {
    const host = Number(hostUserId);
    const provider = Number(providerUserId);
    const amount = Number(amountZar);
    const request = Number(requestId);
    // Refuse locally before asking, the way `openLease` does: an invoice with no payee would be recorded by
    // payments and then quietly fund no payout, and an invoice with no amount is a R 0.00 bill on a host.
    if (!(Number.isInteger(host) && host > 0)) return { ok: false, problem: 'no host to bill' };
    if (!(Number.isInteger(provider) && provider > 0)) return { ok: false, problem: 'no provider to pay' };
    if (!(Number.isInteger(request) && request > 0)) return { ok: false, problem: 'no job id' };
    if (!Number.isFinite(amount) || amount <= 0) return { ok: false, problem: 'the job has no agreed price yet' };

    const already = await this.jobInvoice(request, { hostUserId: host });
    if (already.ok && already.charge) {
      return {
        ok: true,
        chargeId: String(already.charge.id),
        checkoutUrl: already.charge.checkout_url || '',
        status: already.charge.status || '',
        amountZar: already.charge.amount_zar,
        paid: already.charge.paid === true,
        reused: true,
      };
    }
    if (!already.ok) {
      // Refuse to raise. A pre-check that could not answer means payments may already hold an invoice for
      // this job, and the two ways that ends are not equal: a missed invoice is a job page that says "no
      // invoice yet" and a button to press again, while a second invoice is the host paying for one repair
      // twice and the provider being transferred twice. So the safe failure is the visible one.
      Logger.warn(`job ${request} not invoiced: the existing-invoice check failed (${already.problem})`);
      this.lastProblem = already.problem;
      return { ok: false, problem: `could not check whether job ${request} is already invoiced (${already.problem})` };
    }

    const listing = Number(listingId);
    try {
      const { status, data } = await this.http.request('/internal/charges', {
        method: 'POST',
        body: {
          user_id: host,
          kind: PayClient.INVOICE_KIND,
          amount_zar: amount,
          request_id: request,
          listing_id: Number.isInteger(listing) && listing > 0 ? listing : undefined,
          metadata: { ...metadata, provider_user_id: provider, job_title: String(note).slice(0, 120) },
          note: String(note).slice(0, 200),
          initiate: true,
        },
        headers: {
          'X-Internal-Token': this.internalSecret,
          'X-Acting-User': String(host),
          'X-Acting-Service': 'portal',
        },
      });
      const charge = data && data.charge;
      if (!charge || charge.id === undefined || charge.id === null) {
        const message = (data && data.error && (data.error.message || data.error.code)) || `payments replied ${status}`;
        this.stats.failed += 1;
        this.lastProblem = message;
        Logger.warn(`job invoice refused for job ${request} host ${host}: ${message}`);
        return { ok: false, problem: message };
      }
      this.stats.invoiced += 1;
      Logger.info(`job invoice ${charge.id} raised for job ${request}: host ${host} owes ${amount} to provider ${provider}`);
      return {
        ok: true,
        chargeId: String(charge.id),
        checkoutUrl: data.checkout_url || charge.checkout_url || '',
        reference: data.reference || charge.reference || '',
        status: charge.status || '',
        amountZar: charge.amount_zar,
        paid: charge.paid === true,
        fee: data.fee || charge.fee || null,
      };
    } catch (err) {
      this.stats.failed += 1;
      this.lastProblem = err.message;
      Logger.warn(`job invoice dropped for job ${request} host ${host}: ${err.message}`);
      return { ok: false, problem: err.message };
    }
  }

  /**
   * The rent rail's first call: turn an accepted application into the obligation every later bill is
   * read from (docs/rent-payments-brief.md §2). It fires when the landlord says "you may live here",
   * NOT when the seeker pays the holding fee — a fee that takes a unit off the market is not a tenancy,
   * and a guest who is later declined must not wake up owing rent for a place they never got.
   *
   *   POST <CF_PAY_INTERNAL>/internal/leases
   *     { listing_id, resident_user_id, host_user_id, negotiation_id, base_rent_zar,
   *       period, start_date, end_date, billing_day, collect }
   *   → 201 { lease, bill } the stay and its first period, or 200 { existing: true } when this
   *     (listing, resident) pair is already a stay — payments answers the second press of the same
   *     button with the row it has, so this call is safe to repeat.
   *
   * Best-effort for the same reason `hold` is: the acceptance has committed and the letter has gone
   * out. A payments service that is down leaves a stay that the nightly bill pass will never see,
   * which is one line in the log and one `rent_ledger` problem on the landlord's rent page — not a
   * 502 that tempts a landlord to accept the same applicant twice.
   *
   * @param {{listingId, residentUserId, hostUserId, rentZar, startDate, endDate?, period?,
   *          billingDay?, negotiationId?, collect?}} lease
   * @returns {Promise<{ok: boolean, leaseId?: string, billId?: string, existing?: boolean,
   *                    problem?: string}>}
   */
  async openLease(lease = {}) {
    const listing = Number(lease.listingId);
    const resident = Number(lease.residentUserId);
    const host = Number(lease.hostUserId);
    const rent = Number(lease.rentZar);
    const start = String(lease.startDate || '');
    // Refuse locally before asking: a lease with no number in it is a stay that bills R 0 every
    // month forever, and payments would happily record that.
    if (!(Number.isInteger(listing) && listing > 0)) return this.#leaseProblem('no listing');
    if (!(Number.isInteger(resident) && resident > 0)) return this.#leaseProblem('no resident');
    if (!(Number.isInteger(host) && host > 0)) return this.#leaseProblem('no host');
    if (!Number.isFinite(rent) || rent <= 0) return this.#leaseProblem('no rent amount');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(start)) return this.#leaseProblem('no move-in date');

    const negotiation = Number(lease.negotiationId);
    const end = String(lease.endDate || '');
    try {
      const { status, data } = await this.http.request('/internal/leases', {
        method: 'POST',
        body: {
          listing_id: listing,
          resident_user_id: resident,
          host_user_id: host,
          negotiation_id: Number.isInteger(negotiation) && negotiation > 0 ? negotiation : undefined,
          base_rent_zar: rent,
          period: lease.period === 'week' ? 'week' : 'month',
          start_date: start,
          end_date: /^\d{4}-\d{2}-\d{2}$/.test(end) && end > start ? end : undefined,
          // The day of the month the guest is billed on. A move-in on the 29th cannot have a 29th,
          // because payments only accepts 1..28 (a 31st would skip three months a year), so a late
          // month start is asked to fall back to the first — the same rule the schema states.
          billing_day: PayClient.billingDay(start),
          // Nothing pulls from a bank until the guest has consented to it, and consent is the guest's
          // act on the payments page, not a landlord's checkbox here.
          collect: 'manual',
        },
        headers: {
          'X-Internal-Token': this.internalSecret,
          'X-Acting-User': String(host),
          'X-Acting-Service': 'portal',
        },
      });
      const row = data && data.lease;
      if (!row || row.id === undefined || row.id === null) {
        return this.#leaseProblem((data && data.error && (data.error.message || data.error.code))
          || `payments replied ${status}`, { listing, resident });
      }
      this.stats.leased += 1;
      return {
        ok: true,
        leaseId: String(row.id),
        billId: data.bill && data.bill.bill_id ? String(data.bill.bill_id) : '',
        existing: data.existing === true,
        collect: row.collect || 'manual',
      };
    } catch (err) {
      return this.#leaseProblem(err.message, { listing, resident });
    }
  }

  /**
   * The landlord's own rent ledger, read from the service that owns it. Portal never computes an
   * outstanding balance: this is the same `hostLedger` shape the payments billing page renders, so
   * the two screens cannot tell a landlord two different stories about the same month.
   *
   * @returns {Promise<{ok: boolean, leases: object[], problem: string|null}>}
   */
  async hostRent(hostUserId, { status = null, limit = 40 } = {}) {
    const host = Number(hostUserId);
    if (!Number.isInteger(host) || host <= 0) return { ok: false, leases: [], problem: 'no host id' };
    const query = `?limit=${Math.min(Math.max(Number(limit) || 40, 1), 100)}`
      + (status ? `&status=${encodeURIComponent(String(status))}` : '');
    try {
      const { status: code, ok, data } = await this.http.request(`/internal/rent/host/${host}${query}`, {
        method: 'GET',
        headers: {
          'X-Internal-Token': this.internalSecret,
          'X-Acting-User': String(host),
          'X-Acting-Service': 'portal',
        },
      });
      if (!ok) {
        const message = (data && data.error && (data.error.message || data.error.code))
          || `payments replied ${code}`;
        this.lastProblem = message;
        Logger.warn(`rent ledger refused for host ${host}: ${message}`);
        return { ok: false, leases: [], problem: message };
      }
      return { ok: true, leases: (data && data.leases) || [], problem: null };
    } catch (err) {
      this.lastProblem = err.message;
      Logger.warn(`rent ledger dropped for host ${host}: ${err.message}`);
      return { ok: false, leases: [], problem: err.message };
    }
  }

  #leaseProblem(problem, who = {}) {
    this.stats.failed += 1;
    this.lastProblem = problem;
    Logger.warn(`lease not opened for listing ${who.listing ?? '?'} resident ${who.resident ?? '?'}: ${problem}`);
    return { ok: false, problem };
  }

  /** The 1..28 the lease bills on, taken from the move-in day; a 29th-31th start bills on the 1st. */
  static billingDay(startDate) {
    const day = Number(String(startDate).slice(8, 10));
    return Number.isInteger(day) && day >= 1 && day <= 28 ? day : 1;
  }

  /** Which peer is failing fast right now, for /api/ready (§9.2). */
  peerStatus() {
    const breaker = this.http && this.http.breaker;
    return { payments: breaker && breaker.isBroken() ? `circuit_open (${breaker.lastProblem})` : 'ok' };
  }
}

module.exports = { PayClient };
