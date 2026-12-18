'use strict';
const { Validators } = require('../core/Validators');
const { HttpError } = require('../core/HttpError');

/**
 * JobService — the provider's half of the maintenance state machine
 * (docs/CONTRACTS.md §5):
 *
 *   pending ─landlord→ approved ─landlord(assign)→ assigned
 *     ─provider(accept)→ in_progress ─provider(complete)→ completed
 *     ─landlord(confirm+rating)→ confirmed
 *   and the provider's way out: assigned ─decline-assignment→ approved (back to the pool)
 *
 * Everything else is deliberately NOT here: approving/assigning is the landlord portal,
 * confirming+rating is the landlord portal, verification is staff.
 *
 * Where a row's context comes from — all of it over HTTP, none of it SQL:
 *   property (title/address/city)  → MarketClient  → portal §8.1 (acco_market)
 *   landlord / tenant / actor names → IdentityClient → account §1
 *
 * Each transition is one transaction: guarded UPDATE (provider_id + from-status in the
 * WHERE clause) → request_status_history row → outbox row. A guard that matches no row
 * becomes 404 (not my job) or 409 (wrong state), never a silent write. HTTP decoration
 * always happens AFTER the tx closes, so no network hop ever holds a row lock.
 */
class JobService {
  constructor({ db, jobs, profiles, contracts = null, identity, market, config, logger, notify = null, jobPhotos = null, pay = null }) {
    this.db = db;
    this.jobs = jobs;
    this.profiles = profiles;
    /** §7: the agreements lane and the invitation badge are read through the same rules portal uses. */
    this.contracts = contracts;
    this.identity = identity;
    this.market = market || null;
    this.notify = notify;
    /** Evidence strip (design V3). Null only in unit tests that never render a job page. */
    this.jobPhotos = jobPhotos;
    /** The money window (§8.4 reads). Null on a desk built without payments — the page then withholds
     *  the strip rather than describing a transfer it cannot see. */
    this.pay = pay;
    this.config = config;
    this.logger = logger;
  }

  /** ?state= buckets on GET /jobs (docs/CONTRACTS.md §4 services/provider). */
  static get STATES() {
    return {
      open: ['assigned'],
      active: ['in_progress'],
      done: ['completed', 'confirmed'],
    };
  }

  static toId(user) {
    const id = Number.parseInt(String(user && user.id), 10);
    if (!Number.isFinite(id)) throw HttpError.unauthenticated('Sign in again to continue');
    return id;
  }

  static jobId(raw) {
    const id = Validators.positiveId(raw);
    if (!id) throw HttpError.notFound('No such job');
    return id;
  }

  /**
   * Property context for a page of jobs, over HTTP (CONTRACTS §8.1) — the replacement for
   * the old `LEFT JOIN listings.listing`. MarketClient already never throws; this guard
   * is for the case where it is not wired at all (unit tests) so a desk page can never
   * fail because a neighbouring service is down: the rows come back with listing_context
   * 'unavailable' and the templates show "Listing #id".
   */
  async #withListingContext(rows) {
    const list = Array.isArray(rows) ? rows : [rows].filter(Boolean);
    if (!this.market || !list.length) {
      for (const row of list) if (row) row.listing_context = row.listing_context || 'unavailable';
      return rows;
    }
    try {
      return await this.market.decorate(list);
    } catch (err) {
      if (this.logger) this.logger.warn(`listing context decoration failed: ${err.message}`);
      for (const row of list) row.listing_context = 'unavailable';
      return rows;
    }
  }

  /**
   * Landlord / tenant (and history actor) display names for a page of jobs —
   * resolved over HTTP through IdentityClient, which caches for 60 s (CONTRACTS §1).
   */
  async nameLookup(rows, extraIds = []) {
    const ids = [];
    for (const row of rows || []) {
      if (row.landlord_id) ids.push(row.landlord_id);
      if (row.tenant_id) ids.push(row.tenant_id);
    }
    for (const id of extraIds) if (id) ids.push(id);
    const cards = await this.identity.users(ids);
    return (id) => (id ? this.identity.displayName(cards.get(String(id)), id) : '—');
  }

  /** Adds the derived flags the cards/detail page branch on. */
  static shape(row, nameOf) {
    return {
      ...row,
      landlord_name: nameOf(row.landlord_id),
      tenant_name: nameOf(row.tenant_id),
      is_emergency: row.urgency === 'emergency',
      listing_label: row.listing_title || `Listing #${row.listing_id}`,
      can_accept: row.status === 'assigned',
      can_complete: row.status === 'in_progress',
      can_decline: row.status === 'assigned',
      awaiting_confirmation: row.status === 'completed',
    };
  }

  // -------------------------------------------------------------------- reads

  async counts(user) {
    const providerId = JobService.toId(user);
    const [states, returned, agreements] = await Promise.all([
      this.profiles.stateCounts(providerId),
      this.jobs.returnedCount(providerId),
      // §7: the tab's badge counts unanswered invitations. Null contracts is the desk built without the
      // agreements layer, and a badge of 0 would be a lie about a thing this build cannot see, so the lane
      // prints no number at all.
      this.contracts ? this.contracts.sideCounts({ providerId }) : null,
    ]);
    return { ...states, returned, invitations: agreements ? agreements.proposed : null };
  }

  /**
   * The invitations lane (§7). It shares the jobs page because it answers the same question — "what is
   * waiting on me" — but its rows are agreements, not work orders, so they get their own partial rather than
   * being dressed up as jobs.
   */
  async invitations(user) {
    const providerId = JobService.toId(user);
    const [out, counts] = await Promise.all([
      this.contracts ? this.contracts.list({ provider_id: providerId, status: 'proposed,active' })
        : { contracts: [], counts: null },
      this.counts(user),
    ]);
    // Proposed first, then the live ones the host may revoke: `ContractRepo.list` already sorts that way,
    // so this page needs no second sort to keep "answer this" above "you already agreed".
    return { state: 'invitations', contracts: out.contracts, counts, agreement_counts: out.counts };
  }

  async list(user, state) {
    const bucket = Validators.jobState(state);
    const providerId = JobService.toId(user);
    if (bucket === 'invitations') return this.invitations(user);
    if (bucket === 'returned') {
      // R15: history rows, not job rows — deliberately no shape(), because shape() is where the
      // buttons come from and a handed-back job has no move left for the person who returned it.
      const [jobs, counts] = await Promise.all([
        this.jobs.returned({ providerId }),
        this.counts(user),
      ]);
      return { state: bucket, jobs, counts };
    }
    const [rawRows, counts] = await Promise.all([
      this.jobs.list({ providerId, statuses: JobService.STATES[bucket] }),
      this.counts(user),
    ]);
    const rows = await this.#withListingContext(rawRows);
    const nameOf = await this.nameLookup(rows);
    return { state: bucket, jobs: rows.map((r) => JobService.shape(r, nameOf)), counts };
  }

  async detail(user, rawId) {
    const jobId = JobService.jobId(rawId);
    const providerId = JobService.toId(user);
    const raw = await this.jobs.findOwned({ providerId, jobId });
    if (!raw) throw HttpError.notFound('That job is not on your list');
    const [jobRow] = await this.#withListingContext([raw]);
    const history = await this.jobs.history({ providerId, jobId });
    const nameOf = await this.nameLookup([jobRow], history.map((h) => h.by_user_id));
    const evidence = this.jobPhotos ? await this.jobPhotos.forJobPage(providerId, jobRow) : null;
    const money = await this.#money(providerId, jobRow);
    return {
      job: JobService.shape(jobRow, nameOf),
      history: history.map((h) => ({ ...h, actor_name: nameOf(h.by_user_id) })),
      // null when this launch cannot name a Messages origin the session travels on — the page then
      // prints no control (Config.publicLink, design R12).
      chatUrl: this.config.chatUrl
        ? `${this.config.chatUrl}/?job=${jobId}&listing=${jobRow.listing_id}`
        : null,
      // The V3/P4 evidence strip: rows, the cap, whether R5's window is open, and why not.
      evidence,
      // What the host was billed for this job and where my share of it is. Reads only, and only ever
      // about a job this portal has already proved belongs to the viewer.
      money,
    };
  }

  /**
   * The money strip, or its absence, for one job.
   *
   * Two questions get answered here and neither is provider's to store: the landlord's portal raises the
   * invoice (services/portal → payments, CONTRACTS §8.4) and payments' own webhook creates the transfer
   * when the host's money clears. This method reads both and never repeats their arithmetic — the fee
   * shown is the one written when the invoice was created, so a later change to the platform's
   * percentage cannot rewrite what this job earned.
   *
   * @returns {Promise<object>} always a shape; `state: 'unavailable'` is the honest answer when
   *   payments did not answer, and the page says so rather than printing "nothing is owed to you".
   */
  async #money(providerId, jobRow) {
    if (!this.pay) {
      return JobService.blankMoney({ state: 'not_wired', problem: 'This portal is not connected to the billing service.' });
    }
    const answer = await this.pay.forJob(jobRow.id, { viewer: providerId });
    if (!answer.ok) {
      if (this.logger) this.logger.warn(`job ${jobRow.id}: payment trail unread for provider ${providerId}: ${answer.problem}`);
      return JobService.blankMoney({ state: 'unavailable', problem: answer.problem || 'The billing service did not answer.' });
    }
    const invoice = answer.invoice || null;
    if (!invoice) {
      // A job whose quote the host has not acted on yet has no invoice, which is not an error: the page
      // says "the bill has not been raised" and shows the number the provider named.
      return JobService.blankMoney({
        available: true,
        state: 'not_invoiced',
        quoted_zar: jobRow.quote_zar === null || jobRow.quote_zar === undefined ? null : Number(jobRow.quote_zar),
        problem: null,
      });
    }
    const payout = answer.payout || null;
    if (payout && Number(payout.user_id) !== Number(providerId)) {
      // Never render somebody else's transfer on my job page, and do not shrug either: this is the
      // signature of a job whose payee changed after the invoice was raised, and support has to see it.
      if (this.logger) this.logger.error(`job ${jobRow.id}: invoice ${invoice.id} funded payout ${payout.id} for user ${payout.user_id}, not provider ${providerId}`);
      return JobService.blankMoney({
        available: true,
        state: 'not_mine',
        charge_id: Number(invoice.id),
        billed_zar: invoice.amount_zar,
        invoice_status: invoice.status,
        invoice_url: this.pay.receiptUrl(invoice.id),
        problem: 'The payout on this job is recorded against somebody else. Query it with AccoFinder support.',
      });
    }
    const fee = invoice.fee || (payout && payout.fee) || null;
    // A transfer this page could not read and a transfer that does not exist are two different claims,
    // and only one of them is this portal's to make: `PayClient.forJob` hands back the invoice it did
    // read plus the reason the second read failed, and guessing `awaiting_payment` from that would put
    // a provider in a queue the platform may already have paid them out of.
    const state = payout || !answer.problem ? JobService.payoutState(invoice, payout) : 'payout_unread';
    return JobService.blankMoney({
      available: true,
      state,
      charge_id: Number(invoice.id),
      billed_zar: invoice.amount_zar,
      fee_zar: fee ? fee.platform_fee_zar : null,
      net_zar: fee ? fee.net_zar : null,
      fee_pct: fee ? fee.pct : null,
      invoice_status: invoice.status,
      invoice_url: this.pay.receiptUrl(invoice.id),
      payout_status: payout ? payout.status : null,
      payout_id: payout ? Number(payout.id) : null,
      payout_ref: payout ? (payout.bank_ref || payout.gateway_ref || '') : '',
      // The host still has to pay: `pending`/`auth` are the two states in which the money has not
      // arrived, and until it has, the platform has nothing to transfer (`failed` and `refunded` are
      // the host's problem to resolve, not a wait the provider should sit in).
      waiting_for_host: invoice.status === 'pending' || invoice.status === 'auth',
      problem: answer.problem || null,
    });
  }

  /**
   * Where the provider's money actually is, in the five words the page can render.
   *
   * A paid invoice with no payout row is `payee_missing`, not `queued`: that combination means the
   * transfer could not be raised at all (the invoice named no provider), and a page that showed a
   * queue would be asking a provider to wait for something that is never coming.
   */
  static payoutState(invoice, payout) {
    if (!payout) return invoice.status === 'paid' ? 'payee_missing' : 'awaiting_payment';
    if (payout.status === 'paid') return 'paid';
    if (payout.status === 'in_transit') return 'in_transit';
    if (payout.status === 'reversed') return 'reversed';
    return 'queued';
  }

  /**
   * The money strip with nothing on it. `available` is the licence to speak about money at all: only
   * when payments answered does this page get to state a number or an absence, and every state is
   * named in `state` rather than inferred from an empty field.
   */
  static blankMoney(over = {}) {
    return {
      available: false,
      state: '',
      charge_id: null,
      billed_zar: null,
      quoted_zar: null,
      fee_zar: null,
      net_zar: null,
      fee_pct: null,
      invoice_status: '',
      invoice_url: '',
      payout_status: null,
      payout_id: null,
      payout_ref: '',
      waiting_for_host: false,
      problem: null,
      ...over,
    };
  }

  /** Dashboard: next appointment + the strip of jobs needing my action. */
  async workspace(user) {
    const providerId = JobService.toId(user);
    const [upcoming, rawPending, counts] = await Promise.all([
      this.profiles.nextScheduled(providerId),
      this.jobs.awaitingAction({ providerId, limit: 4 }),
      this.counts(user),
    ]);
    const pendingRows = await this.#withListingContext(rawPending);
    const nameOf = await this.nameLookup(pendingRows);
    return { upcoming, jobs: pendingRows.map((r) => JobService.shape(r, nameOf)), counts };
  }

  /** GET /ratings: confirmed close-outs with the landlord's stars + my action history. */
  async ratings(user) {
    const providerId = JobService.toId(user);
    const [rawRows, history, stats] = await Promise.all([
      this.jobs.ratedJobs({ providerId }),
      this.jobs.completionHistory({ providerId }),
      this.profiles.stats(providerId),
    ]);
    const rows = await this.#withListingContext(rawRows);
    // The history actors are resolved the same way the job page resolves them: the same
    // data must not print as a name on one screen and a raw id on another (delta V6).
    const nameOf = await this.nameLookup(rows, history.map((h) => h.by_user_id));
    return {
      jobs: rows.map((r) => JobService.shape(r, nameOf)),
      history: history.map((h) => ({ ...h, actor_name: nameOf(h.by_user_id) })),
      stats,
    };
  }

  // ----------------------------------------------------------------- writes

  /**
   * §6: a provider move is news to the parties on the row, never to the provider.
   *
   * Each link names the job it moved rather than the bare desk, because a bell that opens a queue makes the
   * reader hunt for the row that caused it. The same three destinations are what IssueThreadService.linkFor
   * gives a thread reader, so landlord and resident arrive on the page they were written about.
   */
  async #tell(recipients, { kind, row, status, link }) {
    if (!this.notify) return;
    for (const recipient of recipients) {
      if (!recipient) continue;
      await this.notify.send({
        recipient,
        kind,
        vars: { request_title: row.title || '', status: status || row.status },
        link,
      });
    }
  }

  /**
   * One guarded transition inside a transaction.
   * @param {object} p
   * @param {object} p.user           provider identity (from ProviderAuth)
   * @param {number} p.jobId
   * @param {string} p.from           expected current status (the SQL guard)
   * @param {string} p.to
   * @param {string} p.note           request_status_history.note
   * @param {Function} p.apply        (tx, ctx) => updated row or null
   * @param {boolean} [p.relinquish]  true when the row stops being mine (decline)
   */
  async #transition({ user, jobId, from, to, note, apply, relinquish = false }) {
    const providerId = JobService.toId(user);
    const result = await this.db.withTransaction(async (tx) => {
      const updated = await apply(tx, { providerId, jobId });
      if (!updated) return { ok: false };
      await this.jobs.insertHistory(tx, {
        requestId: jobId, fromStatus: from, toStatus: to, note, byUserId: providerId,
      });
      await this.jobs.insertEvent(tx, {
        requestId: jobId, fromStatus: from, toStatus: to, actorUserId: providerId,
      });
      const row = relinquish
        ? { ...updated, released: true }
        : await this.jobs.findOwned({ providerId, jobId, target: tx });
      return { ok: true, row };
    });

    if (!result.ok) {
      // The guard matched nothing: say precisely why (404 not mine, 409 wrong state).
      const current = await this.jobs.findOwned({ providerId, jobId });
      if (!current) throw HttpError.notFound('That job is not on your list');
      throw HttpError.conflict(
        `Job #${jobId} is "${current.status}", so it cannot move to "${to}" — nothing was changed`
      );
    }
    this.logger.info(`job #${jobId} ${from}→${to} provider=${providerId}`);
    // The tx is closed: this is where the HTTP hop to the listings service belongs.
    const [row] = result.row ? await this.#withListingContext([result.row]) : [];
    return row || result.row;
  }

  /**
   * POST /api/jobs/:id/accept — assigned → in_progress, started_at = now().
   * quote_zar / scheduled_for are provider-writable here (only the provider quotes).
   */
  async accept(user, rawId, input) {
    const jobId = JobService.jobId(rawId);
    // R1: `suspended` on provider_profile.verification stops *taking on* new work. It does not
    // stop completing or handing back — nobody should be forced to abandon a repair in someone's
    // house — and it does not stop reading. Same sentence as the desk's R2 banner.
    const profile = await this.profiles.find(JobService.toId(user));
    if (profile && profile.verification === 'suspended') {
      throw new HttpError(403, 'provider_suspended',
        'Your provider profile is suspended — contact AccoFinder support.');
    }
    const { values, errors } = Validators.accept(input || {});
    if (Object.keys(errors).length > 0) throw HttpError.validation('Check the highlighted fields', errors);
    const note = values.note
      || `Accepted. Quote ${values.quote_zar === null ? 'not given' : `R ${values.quote_zar}`}, `
        + `visit ${values.scheduled_for || 'date to be agreed'}.`;
    const row = await this.#transition({
      user,
      jobId,
      from: 'assigned',
      to: 'in_progress',
      note,
      apply: (tx, ctx) => this.jobs.markAccepted(tx, {
        jobId: ctx.jobId,
        providerId: ctx.providerId,
        quoteZar: values.quote_zar,
        scheduledFor: values.scheduled_for,
      }),
    });
    await this.#tell([row.landlord_id], {
      kind: 'job.status', row, link: `${this.config.portalUrl}/maintenance/${row.id}`,
    });
    return row;
  }

  /** POST /api/jobs/:id/complete — in_progress → completed (+ completed_at, notes). */
  async complete(user, rawId, input) {
    const jobId = JobService.jobId(rawId);
    const { values, errors } = Validators.complete(input || {});
    if (Object.keys(errors).length > 0) {
      throw HttpError.validation('Completion notes need at least 10 characters', errors);
    }
    const row = await this.#transition({
      user,
      jobId,
      from: 'in_progress',
      to: 'completed',
      note: values.completion_notes,
      apply: (tx, ctx) => this.jobs.markCompleted(tx, {
        jobId: ctx.jobId,
        providerId: ctx.providerId,
        completionNotes: values.completion_notes,
      }),
    });
    await this.#tell([row.landlord_id], {
      kind: 'job.status', row, link: `${this.config.portalUrl}/maintenance/${row.id}`,
    });
    await this.#tell([row.tenant_id], {
      kind: 'job.status', row, link: `${this.config.webUrl}/issues/${row.id}`,
    });
    return row;
  }

  /**
   * POST /api/jobs/:id/decline-assignment — assigned → approved: the job returns to the
   * landlord's pool, so the assignment columns (provider, quote, visit date) are cleared.
   */
  async declineAssignment(user, rawId, input) {
    const jobId = JobService.jobId(rawId);
    const { values, errors } = Validators.decline(input || {});
    if (Object.keys(errors).length > 0) throw HttpError.validation('A reason is required', errors);
    const row = await this.#transition({
      user,
      jobId,
      from: 'assigned',
      to: 'approved',
      note: `Declined assignment: ${values.reason}`,
      relinquish: true,
      apply: (tx, ctx) => this.jobs.releaseToLandlord(tx, {
        jobId: ctx.jobId,
        providerId: ctx.providerId,
      }),
    });
    await this.#tell([row.landlord_id], {
      kind: 'job.status', row, link: `${this.config.portalUrl}/maintenance/${row.id}`,
    });
    return row;
  }
}

module.exports = { JobService };
