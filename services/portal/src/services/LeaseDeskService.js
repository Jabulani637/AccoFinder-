'use strict';
const { HttpError } = require('../core/HttpError');
const { Logger } = require('../core/Logger');

/**
 * LeaseDeskService — the host's signing desk, read and moved through `services/ops`.
 *
 * portal owns no signing SQL and no lease bytes. Every document, party, box and audit line on this desk belongs to
 * the console that runs the state machine (`docs/ops-lease-signing.md` §5/§6), and this class is the one route this
 * service has to it: `X-Internal-Token` + `X-Acting-User` against `/internal/signing/*` (CONTRACTS §8.1's rule that
 * no other service reads your schema, applied to a lease the same way it is already applied to a maintenance job).
 * The shape is `MaintenanceService`'s, deliberately — same two headers, same envelope-to-`HttpError` translation,
 * same multipart pipe for a body this service must not buffer, same degradation when the peer is not answering.
 *
 * ## What the acting-user header actually buys
 *
 * Nothing on its own, and that is the security property worth stating in a file a reviewer reads. The token proves
 * which *machine* is asking; `X-Acting-User` names the *person*, and ops refuses the call until `core/Scoped.js` has
 * asked account who that id is and resolved their own property scope from it. So portal cannot reach a lease it was
 * not handed: pass a stranger's user id and ops answers 403 `no_scope`, because the row is not on that person's
 * desk. The host's session here is therefore a gate on *who may knock*, not on *what is behind the door* — the
 * second gate is ops' `AgreementService.mayWorkDesk`, and it guards the console and this proxy with one rule.
 *
 * ## Two faces, not one
 *
 * `#call` throws, for the HTML pages and form posts where portal renders the answer or redirects with a sentence.
 * `pass` does not, for the JSON surface the shared desk script drives: that script reads `res.ok` and
 * `data.error.message`, and ops' refusals are the copy the host needs ("six boxes is the most this page holds"), so
 * re-wrapping them here would replace a real sentence with a proxy's. Both share one transport, so a header or a
 * breaker cannot be applied to one door and forgotten on the other.
 *
 * ## Degradation
 *
 * When ops is unreachable, `list` and `detail` answer `{ unavailable: true, problem }` instead of throwing, because
 * the alternative is a 500 on a page whose sidebar is still useful, and §9.1's rule for this estate is that a slow
 * dependency costs one panel rather than the whole desk. A *write* is different: a write that never reached the
 * state machine must not look like it worked, so `#call` lets the refusal through and the controller flashes it.
 */
class LeaseDeskService {
  /** Ops' internal signing surface. One prefix, so a route rename is one line here and nowhere else. */
  static PREFIX = '/internal/signing';

  /** How long the vocabularies are trusted. They are config plus enum labels: nothing a click changes. */
  static META_TTL_MS = 5 * 60 * 1000;

  /** @param {{config: object, http: import('../core/HttpClient').HttpClient}} deps */
  constructor({ config, http }) {
    this.config = config;
    this.http = http;
    /** @type {{value: object, readAt: number}|null} last good `/meta`, kept across failures (§ see `meta`). */
    this.metaCache = null;
    this.stats = { reads: 0, writes: 0, bytes: 0, dropped: 0 };
  }

  /**
   * The four headers an internal signing call carries.
   *
   * `X-Acting-Service` is the estate's existing word for the caller (NotifyClient and PayClient both send it) and it
   * is what makes ops' audit line read `internal:portal` instead of a bare user id; `X-Acting-User-Agent` is the
   * host's real browser string, which ops lifts onto the request so "the host clicked send" is recorded against the
   * device that sent it rather than against Node's default UA. Neither is a credential: both are evidence, and both
   * are dropped rather than guessed when there is no browser behind the call (a background job, a test harness).
   */
  headers(actor, req = null) {
    const out = {
      'X-Internal-Token': this.config.internalSecret,
      'X-Acting-Service': 'portal',
    };
    if (actor) out['X-Acting-User'] = String(actor);
    const ua = req && req.headers ? String(req.headers['user-agent'] || '') : '';
    if (ua) out['X-Acting-User-Agent'] = ua.slice(0, 250);
    return out;
  }

  /**
   * The transport both faces share: one set of headers, one breaker, one place where a peer's envelope becomes an
   * error. Retry policy is not decided here — it belongs to `HttpClient`, where a read may be sent twice and a
   * write may not.
   *
   * @param {string} method
   * @param {string} sub path below PREFIX, starting with '/'
   * @param {{actor?: number, body?: object, req?: object, query?: object, stream?: object}} options
   * @returns {Promise<{status: number, ok: boolean, data: object}>}
   */
  async #send(method, sub, { actor = 0, body, req = null, stream = null } = {}) {
    const headers = this.headers(actor, req);
    if (stream) {
      // The browser's own content-type and content-length travel with its bytes: ops' multer reads the boundary out
      // of the first and refuses an upload it cannot size from the second, and either one lost in the hop is a host
      // staring at "the signing service is not responding" after pressing Attach.
      if (req && req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
      if (req && req.headers['content-length']) headers['Content-Length'] = req.headers['content-length'];
    }
    if (stream) this.stats.writes += 1;
    else if (method === 'GET') this.stats.reads += 1;
    else this.stats.writes += 1;
    // No `timeoutMs` here on purpose. `HttpClient` already keeps two budgets: the page cap
    // (`CF_OPS_TIMEOUT_MS`, §9.1.2's "an internal call may not take longer to fail than a dashboard is worth
    // waiting for") for a parsed body, and `UPLOAD_TIMEOUT_MS` for a stream, because a 15 MB lease scan on a phone
    // connection is a different promise from a desk render. Passing a number here would collapse the two.
    return this.http.request(`${LeaseDeskService.PREFIX}${sub}`, { method, body, headers, stream });
  }

  /**
   * Ops' error envelope as an `HttpError`, or the transport's own refusal.
   *
   * The peer's status is kept below 500 and raised as 502 above it. That is not tidiness: a 4xx from ops is a
   * decision about the document ("only an untouched draft can be deleted"), and a host who is told the *proxy*
   * refused them will retry, while a host told the *lease* refused them will read the sentence. A 5xx or a dead
   * socket is the reverse — a proxy problem as far as this service can see — and 502 is what tells the navbar's
   * retry hint to appear.
   */
  #refuse(out, route) {
    const message = (out.data && out.data.error && (out.data.error.message || out.data.error.code))
      || `signing service replied ${out.status}`;
    Logger.warn(`ops ${route} → ${out.status}: ${message}`);
    const code = (out.data && out.data.error && out.data.error.code) || 'signing_service';
    throw new HttpError(out.status >= 500 ? 502 : out.status, code, message);
  }

  /** The throwing face. Returns ops' parsed body, or raises with ops' own sentence. */
  async #call(method, sub, opts = {}) {
    const route = `${LeaseDeskService.PREFIX}${sub}`;
    let out;
    try {
      out = await this.#send(method, sub, opts);
    } catch (err) {
      if (err instanceof HttpError) throw HttpError.upstream(`Signing service: ${err.message}`);
      throw err;
    }
    if (!out.ok) this.#refuse(out, route);
    return out.data || {};
  }

  /**
   * The non-throwing face, for `/api/leases/*`.
   *
   * Returns the status and body the peer sent so the controller can hand them to the browser untouched. A refusal
   * of portal's own — an open breaker, a host who has not answered the second factor — is written in the same
   * envelope, which is the only reason the desk script needs no second code path.
   * @returns {Promise<{status: number, body: object}>}
   */
  async pass(method, sub, opts = {}) {
    const route = `${LeaseDeskService.PREFIX}${sub}`;
    let out;
    try {
      out = await this.#send(method, sub, opts);
    } catch (err) {
      const message = err instanceof HttpError ? err.message : String((err && err.message) || err);
      Logger.warn(`ops ${method} ${route} → transport: ${message}`);
      return { status: 502, body: { error: { code: 'signing_unavailable', message: `Signing service: ${message}` } } };
    }
    if (!out.ok) {
      const body = out.data && Object.keys(out.data).length
        ? out.data
        : { error: { code: 'signing_service', message: `signing service replied ${out.status}` } };
      return { status: out.status, body };
    }
    return { status: out.status, body: out.data || {} };
  }

  /* ------------------------------------------------------------------------ reads */

  /**
   * GET /meta — the vocabularies and the limits, so neither this service nor the shared views invent one.
   *
   * Cached for `META_TTL_MS` and, unusually, kept *after* a failed refresh. The reason is the failure this desk
   * exists to survive: `leases/list.ejs` cannot print a status word without `statusLabels`, and dropping the last
   * known copy would turn "ops is restarting" into a page of blanks for every host on the console. Vocabulary and
   * enum labels move with a deploy, not with a click, so a five-minute window is a rounding error next to a page
   * that reads as broken. The one field that must never be served stale is `enabled`, and it is not read from here:
   * `Portal.js` gates the routes on this service's own setting.
   */
  async meta(actor, { force = false } = {}) {
    const fresh = this.metaCache && (Date.now() - this.metaCache.readAt) < LeaseDeskService.META_TTL_MS;
    if (fresh && !force) return this.metaCache.value;
    try {
      const data = await this.#call('GET', '/agreements/meta', { actor });
      this.metaCache = { value: data, readAt: Date.now() };
      return data;
    } catch (err) {
      if (this.metaCache) {
        Logger.warn(`ops meta refresh failed, serving the last known vocabulary: ${err.message}`);
        return this.metaCache.value;
      }
      throw err;
    }
  }

  /**
   * GET /agreements — this host's file, as rows.
   *
   * Degrades rather than throws (see the class note): `{ agreements: [], unavailable: true }` renders the list with
   * its "not reachable right now" band, which is the truth, and leaves the rail usable.
   */
  async list(actor, { status = '', q = '', property = 0, limit = 80, req = null } = {}) {
    const params = new URLSearchParams({ limit: String(limit) });
    if (status && status !== 'all') params.set('status', status);
    if (q) params.set('q', q);
    if (property) params.set('property', String(property));
    try {
      const data = await this.#call('GET', `/agreements?${params}`, { actor, req });
      return { agreements: data.agreements || [], unavailable: false };
    } catch (err) {
      if (!LeaseDeskService.#isPeerFailure(err)) throw err;
      this.stats.dropped += 1;
      return { agreements: [], unavailable: true, problem: err.message };
    }
  }

  /**
   * GET /agreements/:id — the desk payload, exactly as the console that owns it built it.
   *
   * Passed through whole: `canEdit`, `ready`, `blockers`, `progress`, `executed` and `hasCopyLink` are ops'
   * judgements about its own state machine, and a proxy that recomputed them would be a second state machine.
   */
  async detail(actor, id, { events = true, req = null } = {}) {
    const params = events ? '?events=1' : '';
    try {
      const data = await this.#call('GET', `/agreements/${id}${params}`, { actor, req });
      return { ...data, unavailable: false };
    } catch (err) {
      if (!LeaseDeskService.#isPeerFailure(err)) throw err;
      this.stats.dropped += 1;
      return { unavailable: true, problem: err.message };
    }
  }

  /**
   * The paper, as bytes — `/api/leases/:id/source.pdf` and `/executed.pdf`.
   *
   * The desk rasterises the unsigned file and a host downloads the executed one, and both have to come through
   * here because the bytes live in ops' store and the page lives on this origin. `CF_OPS_PDF_MAX_BYTES` is a guard
   * against a peer misconfiguration, not a rule a host meets: ops caps an *upload* at its own `CF_SIGNING_MAX_BYTES`
   * (15 MB by default) and this ceiling sits above it, so a file that is only large because ops was told to accept
   * it is refused here rather than pulled into this process and shown to nobody.
   *
   * 413 is returned, not thrown through the breaker path, and `raw()` already counts the read as a success for the
   * same reason: a document too big to show is a working peer.
   *
   * @returns {Promise<{buffer: Buffer, contentType: string, disposition: string}>}
   */
  async bytes(actor, id, kind, req = null) {
    const sub = `/agreements/${id}/${kind === 'executed' ? 'executed.pdf' : 'source.pdf'}`;
    const ceiling = Number(this.config.signing.pdfMaxBytes) || 0;
    let out;
    try {
      out = await this.http.raw(
        `${LeaseDeskService.PREFIX}${sub}`,
        this.headers(actor, req),
        { maxBytes: ceiling || null, timeoutMs: this.config.signing.timeoutMs },
      );
    } catch (err) {
      if (err instanceof HttpError) throw HttpError.upstream(`Signing service: ${err.message}`);
      throw err;
    }
    this.stats.bytes += 1;
    if (out.oversize) {
      throw new HttpError(413, 'pdf_too_large',
        `That document is larger than this console reads (${Math.round(ceiling / (1024 * 1024))} MB). `
        + 'It is still on the signing console, where it can be opened there.');
    }
    if (out.status !== 200 || !out.buffer) {
      // A non-200 here is JSON on a byte route — ops answers a refused scope with its own envelope, and a raw read
      // hands those bytes back unparsed. `raw()` already reported `oversize` for the size refusal, so what is left is
      // a missing paper or a refused desk, and the peer's own sentence is the useful one.
      let sentence = '';
      try {
        const parsed = JSON.parse(out.buffer ? out.buffer.toString('utf8') : '');
        sentence = (parsed && parsed.error && (parsed.error.message || parsed.error.code)) || '';
      } catch { /* not JSON: an HTML error page, or nothing worth reading */ }
      throw new HttpError(
        out.status >= 500 || out.status === 404 ? 502 : out.status,
        'pdf_unavailable',
        sentence || `The signing service had no document to hand over (${out.status || 'no answer'}).`,
      );
    }
    return {
      buffer: out.buffer,
      contentType: String(out.headers.get('content-type') || 'application/pdf'),
      // Ops already names the file in RFC 5987 form ("Lease — 12 Scott Street.pdf", non-ASCII intact); forwarding
      // it keeps the download name the host gave the paper instead of inventing a numeric one here.
      disposition: String(out.headers.get('content-disposition') || ''),
    };
  }

  /* ---------------------------------------------------------------------- writes */

  /**
   * POST /agreements — open a document.
   *
   * The form posts to *this* service, and the values are sent as JSON to ops' `apiCreate`, because a proxy that
   * forwarded a form body would have to know which fields the console reads. Validation refusals arrive as
   * `HttpError`s carrying ops' own sentence and go back on the form (`leases/new?error=`), which is the one write
   * whose failure the host has to see with the title they typed still in the box.
   */
  async create(actor, form, req = null) {
    return this.#call('POST', '/agreements', { actor, body: form, req });
  }

  /** POST /agreements/:id/generate — the built-in South African lease, boxes already placed. */
  async generate(actor, id, req = null) {
    return this.#call('POST', `/agreements/${id}/generate`, { actor, body: {}, req });
  }

  /** POST /agreements/:id/details — the commercial facts. Field names are ops' `#patch` keys. */
  async details(actor, id, patch, req = null) {
    return this.#call('POST', `/agreements/${id}/details`, { actor, body: patch, req });
  }

  /** POST /agreements/:id/party — add a signer. The link is minted separately, and shown once. */
  async addParty(actor, id, input, req = null) {
    return this.#call('POST', `/agreements/${id}/party`, { actor, body: input, req });
  }

  async removeParty(actor, id, signerId, req = null) {
    return this.#call('POST', `/agreements/${id}/party/${signerId}/remove`, { actor, body: {}, req });
  }

  /** POST …/party/:signerId/link — a fresh token, which exists only in this response's body. */
  async rotateLink(actor, id, signerId, req = null) {
    return this.#call('POST', `/agreements/${id}/party/${signerId}/link`, { actor, body: {}, req });
  }

  async sendForSignature(actor, id, req = null) {
    return this.#call('POST', `/agreements/${id}/send`, { actor, body: {}, req });
  }

  async remind(actor, id, signerId = 0, req = null) {
    return this.#call('POST', `/agreements/${id}/remind`, {
      actor, body: signerId ? { signer_id: signerId } : {}, req,
    });
  }

  async voidDocument(actor, id, note, req = null) {
    return this.#call('POST', `/agreements/${id}/void`, { actor, body: { note }, req });
  }

  async discard(actor, id, req = null) {
    return this.#call('POST', `/agreements/${id}/delete`, { actor, body: {}, req });
  }

  /**
   * POST /agreements/:id/document — the uploaded scan, streamed.
   *
   * portal parses no multipart body and stores no bytes of a lease. The request that arrived from the tab is handed
   * to ops untouched (`MaintenanceService.reply` is the precedent), which keeps the size rules, the PDF sniff, the
   * temp-file cleanup and the storage key on the service that owns the row — and keeps a 15 MB scan off this
   * service's heap on a morning when forty hosts attach at once.
   *
   * A body this service already parsed cannot be piped (those bytes are in memory, not on the socket, and a second
   * read waits forever), so the non-multipart case is refused here rather than sent half-read: unlike maintenance's
   * plain-text reply, an upload has no JSON form the peer would accept.
   */
  async upload(actor, id, req) {
    const multipart = /multipart\/form-data/i.test(String((req && req.headers && req.headers['content-type']) || ''));
    if (!multipart) {
      throw HttpError.badRequest('Attach a PDF file from the desk — the upload form needs the file itself.');
    }
    return this.#call('POST', `/agreements/${id}/document`, { actor, req, stream: req });
  }

  /* ----------------------------------------------------------------------- misc */

  /**
   * A refusal this desk can degrade around: the peer could not be reached, or answered as a dead service.
   *
   * Narrow on purpose. A 403 ("that document is not on this person's desk") is an answer, not an outage, and turning
   * it into `unavailable: true` would hide a permission problem behind a maintenance band — the one class of bug a
   * host cannot report usefully.
   */
  static #isPeerFailure(err) {
    if (!(err instanceof HttpError)) return false;
    return err.status === 502 || err.status === 503 || err.status === 504;
  }

  /** What /api/ready reports (§9.2): the last refusal this desk met, and the peer's breaker. */
  health() {
    return {
      peer: this.http.name,
      meta_cached: Boolean(this.metaCache),
      ...this.stats,
      breaker: this.http.breaker ? this.http.breaker.stateJson() : null,
    };
  }
}

module.exports = { LeaseDeskService };
