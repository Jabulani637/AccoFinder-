'use strict';

const HttpError = require('../core/HttpError');

/**
 * RoleApplicationService — applying to hold a desk (docs/roles-applications-contracts-brief.md §5/§6).
 *
 * Not to be confused with `ApplicationService`, which is a seeker applying to a *listing*. These are
 * applications for a capacity: `host` and `provider`.
 *
 * The rows, the rules and the uploaded document all belong to services/account. This class holds no SQL and
 * no validation of its own: it forwards the visitor's `cf_session` cookie to `/api/applications/*`, which is
 * the same transport ProfileService already uses for `/api/profile` (CONTRACTS §1). Keeping the second copy
 * of the rules here would be the drift the brief exists to remove — the queue and the form must refuse the
 * same submission for the same reason.
 *
 * Two body shapes leave this class. A form without a document is JSON. A form *with* one is piped through
 * byte-for-byte (`raw`), because the multipart boundary is generated in the browser and re-encoding it would
 * make www a file store, which is exactly what POPIA says it must not be: the deed goes from the member's
 * phone to the service that keeps it, and www only carries the envelope.
 */
class RoleApplicationService {
  /**
   * @param {{accountClient: import('../core/HttpClient'), filesClient?: import('../core/HttpClient'),
   *          providerClient?: import('../core/HttpClient'), logger?: object}} deps
   *   `filesClient` is the same origin with a longer deadline; an upload of a 10 MB rates account is not
   *   finished inside the 2 s a page may wait for an answer.
   */
  constructor({ accountClient, filesClient, providerClient, logger }) {
    if (!accountClient) throw new Error('RoleApplicationService needs an accountClient');
    this.account = accountClient;
    this.files = filesClient || accountClient;
    this.provider = providerClient || null;
    this.logger = logger ? logger.child('role-applications') : null;
  }

  /**
   * Both desks' state for this member, or `available: false` when account is not answering.
   *
   * @returns {Promise<{available: boolean, applications: object}>}
   */
  async state(user, cookie = '') {
    if (!user) return { available: false, applications: {} };
    try {
      const res = await this.account.get('/api/applications', { cookie });
      if (res.ok && res.body && res.body.applications) {
        return { available: true, applications: res.body.applications };
      }
      if (this.logger) this.logger.warn(`account refused the application read (HTTP ${res.status})`);
    } catch (err) {
      if (this.logger) this.logger.warn('application read failed, page degrades', { message: err.message });
    }
    return { available: false, applications: {} };
  }

  /**
   * The 14 seeded `maintenance.service_category` rows, which drive both the host's "services you will need"
   * picker and the provider's trades.
   *
   * provider owns that table (CONTRACTS §8.2), so this is a loopback call rather than a join — and a failure
   * returns an empty list instead of throwing, because the picker degrades to a free-text box on the page
   * rather than losing the form. An applicant who cannot tick a trade should still be able to write one.
   *
   * @returns {Promise<Array<{id: number, slug: string, name: string}>>}
   */
  async categories() {
    if (!this.provider) return [];
    try {
      const res = await this.provider.get('/internal/request-categories', {});
      const rows = res.ok && res.body && Array.isArray(res.body.categories) ? res.body.categories : [];
      return rows
        .map((c) => ({ id: Number(c.id), slug: String(c.slug || ''), name: String(c.name || '') }))
        .filter((c) => Number.isFinite(c.id) && c.name !== '');
    } catch (err) {
      if (this.logger) this.logger.warn('service categories unavailable, picker degrades', { message: err.message });
      return [];
    }
  }

  /**
   * Submit one application.
   *
   * @param {{kind: string, body: Buffer, contentType?: string, cookie: string, asDraft?: boolean}} input
   *   `asDraft` travels as a query flag rather than a body field, because the body is the member's multipart
   *   form and www does not open it. account reads `save` from either place.
   * @returns {Promise<object>} account's `{application}` envelope
   */
  async submit({ kind, body, contentType = '', cookie = '', asDraft = false }) {
    const path = `/api/applications/${RoleApplicationService.kindOrThrow(kind)}${asDraft ? '?save=draft' : ''}`;
    if (!Buffer.isBuffer(body) || !body.length) {
      throw new HttpError(400, 'empty_application', 'Nothing arrived to submit.');
    }
    let res;
    try {
      res = await this.files.request('POST', path, {
        raw: body,
        cookie,
        headers: {
          'content-type': contentType || 'application/octet-stream',
          'x-requested-with': 'fetch',
          accept: 'application/json',
        },
      });
    } catch (err) {
      throw this.upstreamError(null, err.message);
    }
    if (!res.ok) throw this.upstreamError(res);
    if (!res.body || !res.body.application) {
      throw new HttpError(502, 'account_bad_response', 'The identity service replied without an application.');
    }
    if (this.logger) this.logger.info(`${kind} application accepted`);
    return res.body;
  }

  /**
   * Withdraw an open application. This one is a plain JSON call and reaches account through the ordinary
   * short-deadline client, because there are no bytes in it.
   */
  async withdraw({ kind, user, cookie = '' }) {
    if (!user) throw HttpError.unauthenticated('Log in before you withdraw an application.');
    const path = `/api/applications/${RoleApplicationService.kindOrThrow(kind)}/withdraw`;
    let res;
    try {
      res = await this.account.post(path, {}, { cookie, headers: { 'x-requested-with': 'fetch' } });
    } catch (err) {
      throw this.upstreamError(null, err.message);
    }
    if (!res.ok) throw this.upstreamError(res);
    return res.body;
  }

  /**
   * The document the member uploaded, as bytes.
   *
   * Routed through www rather than linked straight at the account host because the two do not always share a
   * cookie: on the `*.azurewebsites.net` fallback each host has its own session, and a link would report a
   * sign-in the member has already done. www holds the session, so it can fetch with the caller's own cookie
   * and hand back the file. Nothing is written to disk here — the bytes pass through and are not kept.
   *
   * @returns {Promise<{buffer: Buffer, contentType: string, disposition: string}>}
   */
  async document({ kind, user, cookie = '' }) {
    if (!user) throw HttpError.unauthenticated('Log in to read your application.');
    const path = `/api/applications/${RoleApplicationService.kindOrThrow(kind)}/document`;
    let res;
    try {
      res = await this.files.get(path, { cookie, binary: true });
    } catch (err) {
      throw this.upstreamError(null, err.message);
    }
    if (!res.ok) {
      // 404 has its own sentence: "you have no document" is an answer, not an outage.
      if (res.status === 404) throw new HttpError(404, 'no_document', 'No document is attached to that application yet.');
      throw this.upstreamError(res);
    }
    const headers = res.headers || {};

    return {
      buffer: Buffer.isBuffer(res.body) ? res.body : Buffer.from([]),
      contentType: String(headers['content-type'] || 'application/octet-stream'),
      disposition: String(headers['content-disposition'] || ''),
    };
  }

  static kindOrThrow(kind) {
    const value = String(kind || '').toLowerCase();
    if (value !== 'host' && value !== 'provider') {
      throw new HttpError(404, 'unknown_application_kind', 'An application is either host or provider.');
    }
    return value;
  }

  /**
   * account's refusal, in the shape a form can print: field errors stay per-field, and a 409 ("your
   * application is already with us") stays a 409 so the page can offer the status view instead of a
   * second form.
   *
   * @param {{status: number, body: any}|null} res
   */
  upstreamError(res, transportMessage = '') {
    const envelope = res && res.body && res.body.error ? res.body.error : {};
    const status = res ? res.status : 0;
    const fields = envelope.details && envelope.details.fields
      ? envelope.details.fields
      : (envelope.fields || null);

    if (status === 401) return HttpError.unauthenticated('Your session has ended — sign in again.');
    if (fields) {
      const err = new HttpError(422, 'validation_failed', envelope.message || 'Check the highlighted fields.', fields);
      return err;
    }
    if (status === 403) return HttpError.forbidden(envelope.message || 'This account cannot apply right now.', envelope.code || 'forbidden');
    if (status === 409) return new HttpError(409, envelope.code || 'application_open', envelope.message || 'This application is already open.');
    if (status >= 400 && status < 500 && envelope.message) {
      return new HttpError(status, envelope.code || 'bad_request', envelope.message);
    }

    if (this.logger) {
      this.logger.warn('application write failed upstream', { status, detail: transportMessage || envelope.message || '' });
    }
    return new HttpError(502, 'account_unavailable', 'Your application could not be sent — the identity service is not answering. Try again in a moment.');
  }
}

module.exports = RoleApplicationService;
