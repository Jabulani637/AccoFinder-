'use strict';
const { HttpError } = require('../core/HttpError');
const { Grants } = require('../core/Grants');
const { ApplicationQueueService } = require('./ApplicationQueueService');

/** Yes, in every shape it travels in — the same list the queue page uses for a member's ticks. */
const flag = (value) => ApplicationQueueService.isTruthy(value);

/**
 * DeskSyncService — the reviewer's decision, carried to the peer that has to act on it (roles brief §6).
 *
 * Approving a service provider means two writes in two services: account grants the desk, and the provider desk
 * publishes `maintenance.provider_profile` so a host searching for a plumber can find them. There is no shared
 * transaction and no distributed commit in this platform, so this class does the only thing that is honest about
 * that: it records what is owed in `ops.desk_sync` *before* the decision is sent, pushes it after, and keeps the
 * row until the peer answers. Requirement 6 — "do not silently lose approval events" — is that row.
 *
 * Two shapes are worth stating plainly:
 *
 * - **A sync never fails a decision.** account has already committed; the reviewer's click is good. A refused push
 *   becomes a notice on the page and an owed row, not an error that suggests they approve again (which would be a
 *   second decision on a row that cannot be decided twice — `decide()` only accepts pending/action_required/
 *   approved/draft).
 * - **A row is keyed by application, so the target is always the last decision.** approve then suspend leaves the
 *   peer holding `suspended`. Replaying a row is the retry mechanism, not a risk: the provider's publication route
 *   fills only empty columns and is idempotent by construction.
 *
 * What is deliberately not stored here is the application's answers (`db/migrations/2026-12-16-desk-sync.sql`): a
 * drain re-reads them from account, so a profile can never be published from a snapshot the member has since
 * corrected, and an ID number never sits in a queue's outbox where nobody thinks to look for it.
 */
class DeskSyncService {
  /**
   * The five keys that may leave ops on a publication, mapped application answer → provider profile column.
   *
   * That is the whole list, and it is requirement 7 stated as code: no `contact_name`, no `mobile`, no `whatsapp`,
   * no `id_type`/`id_last4`, no `company_registration`, no `tax_reference`, no `insurance` or `insurance_ref`, no
   * `references`. A phone or a company registration number on a public directory card is a different decision than
   * the one a reviewer made when they ticked "approve", so it is not this payload's to make. The provider desk
   * checks the same list from its side (`Validators.publication`), so a future caller cannot widen it by asking.
   */
  static PUBLISHED = {
    business_name: 'business_name',
    trades: 'trades',
    service_areas: 'service_areas',
    description: 'bio',
    availability: 'available',
  };

  /** Ceiling per column, matching the provider's own validator. Clipping here is what keeps one over-long answer
   *  from bouncing a publication for the rest of that person's life. */
  static LIMITS = { business_name: 120, bio: 2000, items: 24 };

  /** Words for a reviewer, because `verified` and `synced` are two different facts about two different systems. */
  static TARGET_WORDS = {
    verified: 'Listed as verified',
    pending: 'Waiting on review',
    unverified: 'Not verified',
    suspended: 'Hidden from hosts',
  };

  static STATUS_WORDS = {
    pending_decision: 'Recorded, not yet sent',
    owed: 'Waiting for the provider desk',
    synced: 'Published',
    failed: 'Refused by the provider desk',
    void: 'Nothing to publish',
  };

  /** The two statuses the timer still acts on — `DeskSyncRepo.OPEN_STATUSES`, mirrored for the panels. */
  static OPEN = ['pending_decision', 'owed'];

  constructor({ repo, provider, identity, logger, config }) {
    this.repo = repo;
    this.provider = provider;
    this.identity = identity;
    this.logger = logger;
    this.config = config;
    this.running = false;
  }

  // ------------------------------------------------------------------ intent

  /**
   * The pre-decision note: "a reviewer is about to ask for this". Only a service provider application is recorded
   * at all — a host approval changes nothing in a peer service yet (the landlord tools are still on staff, and the
   * portal half is brief §7's work), so writing a host row would be a queue entry nobody can ever drain.
   *
   * @param {{application:object, action:string, requestedBy:number}} input
   * @returns {Promise<object|null>} the outbox row, or null when this decision owes nothing
   */
  async open({ application, action, requestedBy }) {
    if (!application || String(application.kind || '') !== 'provider') return null;
    const applicationId = Number(application.id) || 0;
    const userId = Number(application.user_id) || 0;
    if (!applicationId || !userId) return null;
    const provisional = action === 'approve'
      ? 'verified'
      : (action === 'request' ? 'pending' : 'suspended');
    try {
      return await this.repo.declare({
        applicationId, userId, kind: 'provider', desk: 'provider',
        targetState: provisional, requestedBy: Number(requestedBy) || null,
      });
    } catch (err) {
      // The intent cannot block the decision it is meant to protect: a database that will not take this row is
      // reported, and account's own write still goes ahead.
      this.logger.error(`desk_sync declare failed app=${applicationId}: ${err.message}`);
      return null;
    }
  }

  /**
   * The authoritative target, from what account says now rather than from what the reviewer clicked:
   *
   * - the account does not hold the provider desk → hide the profile if one exists, and if none exists owe nothing
   *   (creating a row for somebody who is not a provider is the duplicate-profile failure, not the fix);
   * - they hold it and this application is approved → publish them;
   * - they hold it but a reviewer has not approved this application → no opinion about their profile from here.
   *
   * @returns {Promise<{target:string|null, problem:string|null}>}
   */
  async targetFor(application) {
    const userId = Number(application && application.user_id) || 0;
    if (!userId) return { target: null, problem: 'the application names no account' };
    const granted = flag(application.applicant && application.applicant.can_provider);
    const approved = String(application.status || '') === 'approved';
    if (granted && approved) return { target: 'verified', problem: null };
    if (!granted) {
      const seen = await this.provider.profile(userId);
      if (!seen.ok) {
        // "No profile row" and "I could not look" are different answers, and only one of them ends the row.
        return { target: null, problem: seen.problem || 'the provider desk would not answer' };
      }
      return { target: seen.profile ? 'suspended' : null, problem: null };
    }
    return { target: null, problem: null };
  }

  // ------------------------------------------------------------------ pushing

  /**
   * One row, one attempt. Safe to call twice: the provider's route is `ON CONFLICT DO NOTHING` + fill-empty-columns,
   * and the outbox event it writes carries this application's id, so a replay lands on the same row and reports the
   * same truth.
   *
   * @param {object} row an `ops.desk_sync` row
   * @returns {Promise<{status:string, target:string|null, problem:string|null, row:object|null}>}
   */
  async sync(row) {
    const applicationId = Number(row.application_id);
    let application = null;
    try {
      application = await this.identity.application(applicationId);
    } catch (err) {
      return this.#defer(row, `the identity service would not give up the application (${err.message})`, err);
    }
    if (!application || String(application.kind || '') !== 'provider') {
      const upd = await this.#setState(applicationId, { status: 'void', clearError: true });
      return { status: 'void', target: null, problem: null, row: upd };
    }

    const { target, problem } = await this.targetFor(application);
    if (!target) {
      // `problem` here is the peer being unreadable, which is a reason to try again, not a reason to give up.
      if (problem) return this.#defer(row, problem, null);
      const upd = await this.#setState(applicationId, { status: 'void', targetState: 'pending', clearError: true });
      this.logger.info(`desk_sync void app=${applicationId} user=${row.user_id}: nothing owed to the provider desk`);
      return { status: 'void', target: null, problem: null, row: upd };
    }

    const payload = {
      verification: target,
      by_staff: Number(row.requested_by) || Number(application.decided_by) || 0,
      note: `Application #${applicationId} ${application.status}`,
      source: 'ops.desk_sync',
      application_id: applicationId,
      profile: target === 'verified' ? this.publishPayload(application.answers || {}) : {},
    };
    if (!payload.by_staff) {
      return this.#defer(row, 'no reviewer id on the decision, and the provider desk needs one', null);
    }

    const out = await this.provider.publishProfile(row.user_id, payload, payload.by_staff);
    if (out.ok) {
      const upd = await this.#setState(applicationId, { status: 'synced', targetState: target, clearError: true });
      this.logger.info(
        `desk_sync synced app=${applicationId} user=${row.user_id} → ${target}`
        + ` created=${out.created} seeded=${out.seeded.join(',') || 'nothing'}`,
      );
      return { status: 'synced', target, problem: null, row: upd, created: out.created, seeded: out.seeded };
    }

    // A refusal is not an outage. 4xx means the peer looked at this payload and said no, so it is parked for a
    // human with the message intact rather than dialled every minute; 0 (transport) and 5xx are retried.
    if (out.status >= 400 && out.status < 500) {
      const upd = await this.#setState(applicationId, {
        status: 'failed', targetState: target, lastError: out.problem, bumpAttempts: true,
      });
      this.logger.error(`desk_sync refused app=${applicationId} user=${row.user_id}: ${out.status} ${out.problem}`);
      return { status: 'failed', target, problem: out.problem, row: upd };
    }
    return this.#defer(row, out.problem || 'the provider desk is not answering', null, target);
  }

  /**
   * The batch the timer runs. Each row is isolated: one application whose peer read throws must not stop the four
   * behind it, which is the difference between a queue that drains and a queue that stalls on its worst row.
   *
   * @returns {Promise<{scanned:number, synced:number, owed:number, void:number, failed:number}>}
   */
  async drain() {
    if (this.running) return { scanned: 0, synced: 0, owed: 0, void: 0, failed: 0, skipped: 'already running' };
    this.running = true;
    const summary = { scanned: 0, synced: 0, owed: 0, void: 0, failed: 0 };
    try {
      const rows = await this.repo.due({
        limit: this.config.deskSyncBatch,
        baseSeconds: Math.max(5, Math.round(this.config.deskSyncIntervalMs / 1000)),
      });
      summary.scanned = rows.length;
      for (const row of rows) {
        try {
          const out = await this.sync(row);
          if (out.status === 'synced') summary.synced += 1;
          else if (out.status === 'void') summary.void += 1;
          else if (out.status === 'failed') summary.failed += 1;
          else summary.owed += 1;
        } catch (err) {
          summary.owed += 1;
          this.logger.error(`desk_sync row app=${row.application_id} threw: ${err.message}`);
          await this.#setState(row.application_id, { status: 'owed', lastError: err.message, bumpAttempts: true });
        }
      }
      if (summary.scanned) {
        this.logger.info(`desk_sync drain ${JSON.stringify(summary)}`);
      }
    } catch (err) {
      // The queue table is ops' own; if it cannot be read the desk is sick, and saying so loudly is the usefully
      // answer rather than pretending the queue was empty.
      this.logger.error(`desk_sync drain failed: ${err.message}`);
    } finally {
      this.running = false;
    }
    return summary;
  }

  /**
   * "Try again" on the application page: re-arm the row and push it now, so a reviewer gets an answer while they
   * are still looking at the screen rather than on the next timer tick.
   *
   * @returns {Promise<object>} the sync outcome
   */
  async retry(user, applicationId) {
    this.assertAdmin(user);
    const id = Number(applicationId) || 0;
    const row = id ? await this.repo.get(id) : null;
    if (!row) throw HttpError.notFound('Nothing was ever owed for that application');
    // attempts resets to zero by intent: this is a human saying they have fixed the cause, not the timer.
    const rearm = await this.repo.setState(id, { status: 'owed', bumpAttempts: false, clearError: true });
    const out = await this.sync(rearm || row);
    this.logger.info(`desk_sync manual retry app=${id} by=${user.id} → ${out.status}`);
    return out;
  }

  /** The outbox row behind one application, for the decision page. `null` is a real answer: nothing is owed. */
  async forApplication(applicationId) {
    return this.repo.get(applicationId);
  }

  /** @returns {Promise<Map<string,object>>} rows for a whole queue page, keyed by application id */
  async forApplications(applicationIds = []) {
    return this.repo.forApplications(applicationIds);
  }

  async stats() {
    try {
      return await this.repo.stats();
    } catch (err) {
      this.logger.warn(`desk_sync stats unreadable: ${err.message}`);
      return null;
    }
  }

  // ------------------------------------------------------------------ payload

  /**
   * The application's answers, narrowed to the five publishable fields and clipped to the provider's limits.
   *
   * Everything is optional: `seedProfile` fills only columns that are still empty, so a member who filled in their
   * own desk before being approved keeps their own words, and a reviewer approving an application that left the
   * business name blank publishes no name rather than an empty overwrite.
   *
   * @param {object} answers `role_application.answers`, as account sends it
   */
  publishPayload(answers = {}) {
    const src = answers && typeof answers === 'object' ? answers : {};
    const out = {};
    const name = String(src.business_name || '').trim();
    if (name) out.business_name = name.slice(0, DeskSyncService.LIMITS.business_name);
    if (src.trades !== undefined && src.trades !== null && src.trades !== '') {
      const ids = [...new Set((Array.isArray(src.trades) ? src.trades : String(src.trades).split(/[,\n]/))
        .map((v) => Number(v))
        .filter((v) => Number.isInteger(v) && v > 0))];
      if (ids.length) out.trades = ids.slice(0, DeskSyncService.LIMITS.items);
    }
    if (src.service_areas !== undefined && src.service_areas !== null && src.service_areas !== '') {
      const areas = (Array.isArray(src.service_areas) ? src.service_areas : String(src.service_areas).split(/[,\n]/))
        .map((v) => String(v).trim())
        .filter((v) => v.length >= 2);
      if (areas.length) out.service_areas = [...new Set(areas)].slice(0, DeskSyncService.LIMITS.items);
    }
    const bio = String(src.description || '').trim();
    if (bio) out.bio = bio.slice(0, DeskSyncService.LIMITS.bio);
    if (src.availability !== undefined && src.availability !== null && src.availability !== '') {
      out.available = flag(src.availability);
    }
    return out;
  }

  // ------------------------------------------------------------------ words

  /**
   * The panel the application page renders. `due` is deliberately approximate — it says whether the timer will try
   * again, not the second it will do it, because the backoff is computed in SQL.
   *
   * @param {object|null} row
   */
  present(row) {
    if (!row) return null;
    const attempts = Number(row.attempts) || 0;
    const max = this.config.deskSyncMaxAttempts;
    const open = DeskSyncService.OPEN.includes(row.status);
    // "Out of automatic tries" is a fact about the attempts, not about the status word: `#defer()` parks a row at
    // the ceiling as `failed`, which is the same status a refusal gets. Both stop the timer, and both need the
    // retry button — so the panel says so from the counter rather than from a status that means two things.
    const settled = row.status === 'synced' || row.status === 'void';
    const exhausted = !settled && attempts >= max;
    const voidReason = row.status === 'void'
      ? (row.target_state === 'verified'
        ? 'This decision left nothing for the provider desk to hold.'
        : 'Nothing owed: no reviewer has approved this account into the directory.')
      : '';
    return {
      applicationId: Number(row.application_id) || 0,
      userId: Number(row.user_id) || 0,
      desk: String(row.desk || ''),
      status: String(row.status || ''),
      statusWord: DeskSyncService.STATUS_WORDS[row.status] || String(row.status || ''),
      target: String(row.target_state || ''),
      targetWord: DeskSyncService.TARGET_WORDS[row.target_state] || String(row.target_state || ''),
      attempts,
      maxAttempts: max,
      exhausted,
      open,
      error: String(row.last_error || ''),
      voidReason,
      syncedAt: row.synced_at || null,
      updatedAt: row.updated_at || null,
      canRetry: row.status === 'owed' || row.status === 'failed' || row.status === 'pending_decision',
    };
  }

  /** Retrying a sync re-asks a peer desk to open for a member, so it is the administrator tier (#59: grants first, word second). */
  assertAdmin(user) {
    if (!Grants.administrator(user, this.config)) {
      throw HttpError.forbidden('Only platform staff with administrator access can retry a desk sync');
    }
  }

  // ------------------------------------------------------------------ internals

  /**
   * Park the row for another attempt. At the ceiling the status becomes `failed` rather than looping forever —
   * and `failed` stays on the page, because "we stopped asking" and "the peer never answered" must not look the
   * same to the person who approved a desk that is not open.
   */
  async #defer(row, problem, err, targetState = null) {
    const attempts = (Number(row.attempts) || 0) + 1;
    const max = this.config.deskSyncMaxAttempts;
    const status = attempts >= max ? 'failed' : 'owed';
    const message = `${problem}${err ? ` [${err.name || 'Error'}]` : ''}`;
    const upd = await this.#setState(row.application_id, {
      status, targetState, lastError: message, bumpAttempts: true,
    });
    // Warn while the timer still intends to ask again; shout the moment the row is parked for a human, because
    // that is the last log line anyone will write before the directory entry stays wrong.
    const line = status === 'failed' ? this.logger.error.bind(this.logger) : this.logger.warn.bind(this.logger);
    line(`desk_sync ${status} app=${row.application_id} user=${row.user_id} attempts=${attempts}: ${message}`);
    return { status, target: targetState, problem: message, row: upd };
  }

  /** Never let a bookkeeping failure escape as a page error: the sync outcome is the thing the caller needs. */
  async #setState(applicationId, opts) {
    try {
      return await this.repo.setState(applicationId, opts);
    } catch (err) {
      this.logger.error(`desk_sync could not record ${opts.status} for app=${applicationId}: ${err.message}`);
      return null;
    }
  }
}

module.exports = { DeskSyncService };
