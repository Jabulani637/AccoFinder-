'use strict';

const HttpError = require('../core/HttpError');

/**
 * IssueService — a tenant reporting a problem with the home they live in.
 *
 * This service owns no maintenance SQL. The work order belongs to
 * services/provider (`maintenance.service_request`), so every write and every
 * trade list here is an HTTP call to that service's §8.2 internal API, exactly
 * like ConversationService calls chat (CONTRACTS §8). Reading another schema is
 * forbidden by design, not just discouraged.
 *
 * Two rules are enforced here before provider is ever asked:
 *  - the reported listing must be one the caller actually moved into, i.e. holds an
 *    *accepted* application for — provider re-checks the same fact (§5), so a bug in
 *    this file cannot let someone else raise work on a stranger's house;
 *  - the fields provider will reject anyway (title length, known urgency) are
 *    rejected first with per-field messages the form can show.
 *
 * When provider is unreachable the page still renders: `tenancies()` is local,
 * `categories()` degrades to an empty list, and `available()` reports why, so the
 * composer shows "issue reporting is paused" instead of a 502 feed (ARCHITECTURE §9.3).
 */
class IssueService {
  /** @param {{providerClient, providerFilesClient?, applicationService, config?, logger?}} deps */
  constructor({ providerClient, providerFilesClient = null, applicationService, config = null, logger }) {
    this.provider = providerClient;
    /** The same peer with a budget for a video upload; one breaker, because one process is behind both. */
    this.providerFiles = providerFilesClient || providerClient;
    this.applications = applicationService;
    this.config = config;
    this.logger = logger ? logger.child('issues') : null;
    /** @type {{at:number, categories:Array}|null} */
    this.categoryCache = null;
    this.categoryTtlMs = 10 * 60 * 1000;
    this.providerOk = true;
  }

  static URGENCIES = ['emergency', 'standard', 'flexible'];
  static LIMITS = { title: 200, description: 4000 };
  /** How long to keep saying "paused" before probing an unresponsive provider again. */
  static retryAfterMs = 30 * 1000;

  /**
   * The places this seeker is entitled to report on: an accepted application whose
   * listing is a real database row (fixture listings have no row to attach a job to).
   * @returns {Promise<Array<{listingId:number,title:string,city:string,landlordId:number}>>}
   */
  async tenancies(user) {
    if (!user) return [];
    const list = await this.applications.listForUser(user.id);
    const seen = new Set();
    const out = [];
    for (const app of list) {
      if (app.status !== 'accepted' || app.isFixture) continue;
      const listingId = Number(app.listingId);
      if (!Number.isFinite(listingId) || listingId <= 0 || seen.has(listingId)) continue;
      seen.add(listingId);
      out.push({
        listingId,
        title: (app.listing && app.listing.title) || `Listing #${listingId}`,
        city: (app.listing && app.listing.city) || '',
        landlordId: Number((app.listing && app.listing.landlordId) || 0) || null,
        applicationId: app.id,
      });
    }
    return out;
  }

  /**
   * GET /internal/request-categories — the trades a tenant may report against.
   *
   * Failures are cached as well as successes: the home page awaits this, so without a
   * negative TTL every visit to a down provider would stall the whole feed for the
   * full HTTP timeout instead of rendering the "paused" composer.
   * @returns {Promise<Array<{id:number,slug:string,name:string}>>}
   */
  async categories() {
    if (this.categoryCache && Date.now() - this.categoryCache.at < this.categoryCache.ttlMs) {
      this.providerOk = this.categoryCache.ok;
      return this.categoryCache.categories;
    }
    try {
      const body = await this.provider.json('GET', '/internal/request-categories');
      const categories = (body && Array.isArray(body.categories) ? body.categories : [])
        .map((c) => ({ id: Number(c.id), slug: String(c.slug || ''), name: String(c.name || '') }))
        .filter((c) => Number.isFinite(c.id) && c.name);
      this.categoryCache = { at: Date.now(), ttlMs: this.categoryTtlMs, ok: true, categories, caps: (body && body.uploads) || null };
      this.providerOk = true;
      return categories;
    } catch (err) {
      this.categoryCache = { at: Date.now(), ttlMs: IssueService.retryAfterMs, ok: false, categories: [], caps: null };
      this.providerOk = false;
      if (this.logger) this.logger.warn('category list unavailable, composer falls back', { message: err.message });
      return [];
    }
  }

  /**
   * The upload caps provider answered with, or null while provider is not talking. A composer needs them:
   * a form that prints an invented limit teaches the member the real one by refusing them.
   */
  get uploadCaps() {
    return this.categoryCache && this.categoryCache.ok ? this.categoryCache.caps || null : null;
  }

  /** Whether the composer can offer a real report right now (drives the view's copy). */
  async available(user) {
    const [tenancies, categories] = await Promise.all([this.tenancies(user), this.categories()]);
    return { tenancies, categories, caps: this.uploadCaps, providerOk: this.providerOk };
  }

  /**
   * Validates the composer's payload against the local rules, then hands it to
   * provider. `X-Acting-User` carries the tenant's id for provider's audit log.
   * @param {{user: object, body: object, cookie?: string}} input
   */
  async create({ user, body = {}, cookie = '' }) {
    if (!user) throw HttpError.unauthenticated('Log in to report an issue.');
    const errors = {};

    const title = String(body.title || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
    if (title.length < 3) errors.title = 'Give the issue a short headline (at least 3 characters).';
    else if (title.length > IssueService.LIMITS.title) errors.title = `Keep the headline under ${IssueService.LIMITS.title} characters.`;

    const description = String(body.description || '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
    if (description.length > IssueService.LIMITS.description) {
      errors.description = `Keep the details under ${IssueService.LIMITS.description} characters.`;
    }

    const urgency = IssueService.URGENCIES.includes(body.urgency) ? body.urgency : null;
    if (!urgency) errors.urgency = 'Choose how urgent this is.';

    const categoryId = body.category_id ? Number(body.category_id) : null;
    if (categoryId && !Number.isInteger(categoryId)) errors.category_id = 'Choose one of the listed trades.';

    const listingId = Number(body.listing_id);
    if (!Number.isInteger(listingId) || listingId <= 0) errors.listing_id = 'Choose which home this is about.';

    if (Object.keys(errors).length) {
      throw new HttpError(400, 'validation_failed', 'Check the highlighted fields.', errors);
    }

    const tenancy = (await this.tenancies(user)).find((t) => t.listingId === listingId);
    if (!tenancy) {
      throw HttpError.forbidden('You can only report an issue about a place you have moved into.', 'not_your_listing');
    }

    const payload = {
      listing_id: listingId,
      tenant_id: Number(user.id),
      category_id: categoryId,
      title,
      description,
      urgency,
    };
    // Only stated when we know it: provider refuses a landlord_id that disagrees with
    // the listing owner, and needs the hint when its own listings lookup is down.
    if (tenancy.landlordId) payload.landlord_id = tenancy.landlordId;

    let reply;
    try {
      reply = await this.provider.json('POST', '/internal/requests', {
        json: payload,
        cookie,
        headers: { 'x-acting-user': String(user.id) },
      });
    } catch (err) {
      this.providerOk = false;
      throw this.upstreamError(err);
    }

    const request = reply && reply.request ? reply.request : null;
    if (!request) {
      throw new HttpError(502, 'provider_bad_response', 'The maintenance service replied without a request.');
    }
    if (this.categoryCache && !this.categoryCache.ok) this.categoryCache = null;
    if (this.logger) {
      this.logger.info(`issue #${request.id} raised listing=${listingId} tenant=${user.id}`, {
        verified: Boolean(request.context && request.context.listing_verified),
      });
    }
    return {
      id: Number(request.id) || request.id,
      status: request.status || 'pending',
      title: request.title || title,
      urgency: request.urgency || urgency,
      unverified: Boolean(request.context
        && (request.context.listing_verified === false || request.context.tenancy_verified === false)),
    };
  }

  /** Turn provider's refusal into something the form can print. */
  upstreamError(err) {
    if (err instanceof HttpError) {
      if (err.status === 404) return HttpError.notFound('That home is no longer listed, so there is nothing to report.');
      if (err.status === 403) return HttpError.forbidden(err.message, err.code || 'not_your_listing');
      if (err.status === 400 && err.details) {
        return new HttpError(400, 'validation_failed', 'Check the highlighted fields.', err.details);
      }
      /*
       * The thread's own refusals, all four of which a real member hits rather than an attacker: 422 is a cap
       * ("a post carries 6 photos — you sent 7"), 415 is a file whose bytes are not a picture, 413 is a body
       * over the line, 409 is a job that has closed. Each already carries the sentence provider wrote, which
       * names the file or the number, so it is passed through with its message rather than being flattened
       * into "check the highlighted fields" — and it must not be turned into a 502, because the maintenance
       * service is demonstrably answering.
       */
      if (err.status === 422 || err.status === 415 || err.status === 413 || err.status === 409) {
        return new HttpError(err.status, err.code || 'upload_refused', err.message, err.details);
      }
      if (err.status >= 500) return new HttpError(502, 'provider_unavailable', err.message);
      return err;
    }
    return new HttpError(502, 'provider_unavailable', 'Issue reporting is paused — the maintenance service is not responding. Try again shortly.');
  }

  // ------------------------------------------------------------------ the thread (§8.2)

  /**
   * The reports this member is on, newest first — a resident's own list, which is what makes `/issues/:id`
   * reachable without a bell notification. provider owns the ordering, the statuses and the thread counts.
   */
  async reports({ user, status = '' }) {
    if (!user) throw HttpError.unauthenticated('Log in to see your reports.');
    const body = await this.#ask('GET', '/internal/requests', {
      query: { tenant_id: user.id, ...(status ? { status } : {}) },
      headers: { 'x-acting-user': String(user.id) },
    });
    this.providerOk = true;
    return { requests: (body && body.requests) || [], total: Number((body && body.total) || 0) };
  }

  /**
   * One report with its whole conversation. `request_id` is the row the caller named; provider answers 403
   * for anyone who is not the tenant, the host or the assigned provider, and that refusal is the page's
   * answer rather than something to paper over here.
   */
  async thread({ user, requestId }) {
    if (!user) throw HttpError.unauthenticated('Log in to read this report.');
    const body = await this.#ask('GET', `/internal/requests/${encodeURIComponent(requestId)}/messages`, {
      headers: { 'x-acting-user': String(user.id) },
    });
    this.providerOk = true;
    return body;
  }

  /** A typed reply, for the fetch() face of the composer. */
  async reply({ user, requestId, body = '', cookie = '' }) {
    if (!user) throw HttpError.unauthenticated('Log in to reply.');
    const out = await this.#ask('POST', `/internal/requests/${encodeURIComponent(requestId)}/messages`, {
      json: { body },
      cookie,
      headers: { 'x-acting-user': String(user.id) },
    });
    this.providerOk = true;
    return out;
  }

  /**
   * Take one of my own files back (R6's rule, provider's row).
   */
  async removeAttachment({ user, requestId, attachmentId }) {
    if (!user) throw HttpError.unauthenticated('Log in to remove a file.');
    return this.#ask('DELETE', `/internal/requests/${encodeURIComponent(requestId)}/attachments/${encodeURIComponent(attachmentId)}`, {
      headers: { 'x-acting-user': String(user.id) },
    });
  }

  /**
   * Pipe a browser's `multipart/form-data` body straight to provider — the report with its photos and clips,
   * and a reply with the same.
   *
   * Nothing here parses the body. web has no multipart parser on purpose (it holds no file store, no retention
   * rule and no virus scanner for a member's photographs, POPIA §14), and the bytes are already in exactly the
   * shape provider's `core/Photos` pipeline expects: the boundary was generated in the browser, so re-encoding
   * it would mean web owning a parser it has no business owning. The same three headers the browser sent go on
   * — content-type with its boundary, content-length so the peer knows the size — plus `x-acting-user`, which
   * is who provider checks against the row's three parties (§5). Field validation and the tenancy rule are
   * provider's, and its refusals come back as the sentences above.
   * @param {{user:object, path:string, req:object, cookie?:string, query?:object}} input
   */
  async pipe({ user, path: target, req, cookie = '', query = null }) {
    if (!user) throw HttpError.unauthenticated('Log in to send this.');
    const headers = {};
    if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
    if (req.headers['content-length']) headers['content-length'] = req.headers['content-length'];
    headers['x-acting-user'] = String(user.id);
    let res;
    try {
      res = await this.providerFiles.request('POST', target, {
        stream: req, headers, query, cookie: cookie || req.headers.cookie || '',
        timeoutMs: this.config ? this.config.issueMediaTimeoutMs : undefined,
      });
    } catch (err) {
      this.providerOk = false;
      throw this.upstreamError(err);
    }
    const out = IssueService.unwrap(res);
    this.providerOk = true;
    return out;
  }

  /** A non-2xx from the streamed face is provider's refusal, in provider's words. */
  static unwrap(res) {
    if (res.ok) return res.body || {};
    const envelope = res.body && res.body.error ? res.body.error : {};
    throw new HttpError(
      res.status,
      envelope.code || `provider_${res.status}`,
      envelope.message || `The maintenance service rejected the request (${res.status}).`,
      envelope.details,
    );
  }

  /** `json()` gives us the envelope or throws; every thread read and typed reply goes through this. */
  async #ask(method, path, opts) {
    try {
      const out = await this.provider.json(method, path, opts);
      this.providerOk = true;
      return out;
    } catch (err) {
      throw this.upstreamError(err);
    }
  }
}

module.exports = IssueService;
