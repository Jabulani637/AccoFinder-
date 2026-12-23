'use strict';

const { HttpError } = require('../core/HttpError');
const { ClientAddress } = require('../core/ClientAddress');
const { AgreementService } = require('../services/AgreementService');

/**
 * SignController — the ceremony, behind `/sign/:token`, and the read-only copy behind `/copy/:token`.
 *
 * HTML: GET   /sign/:token                     the signing page, in whichever stage it is in
 *       GET   /sign/:token/document.pdf        the paper, inline, read-only
 *       GET   /sign/:token/signed.pdf          the executed document, once there is one
 *       GET   /copy/:token                     the copy page for a party with no account
 *       GET   /copy/:token/document.pdf        the signed PDF, for the holder of the copy link
 *       GET   /verify                          "is this lease real?" — one box, one line back
 * JSON: POST  /sign/:token/code                send the 6-digit code (a member only)
 *       POST  /sign/:token/verify              prove the second factor; stamps the server-side unlock
 *       POST  /sign/:token                     the mark itself
 *       POST  /sign/:token/decline             refuse, with a reason
 *       GET   /sign/:token/status              the queue, for the page that is waiting on the next person
 *       POST  /api/verify                      the same certificate check, as data
 *
 * ## Who is allowed in
 *
 * Nobody. There is no session on this surface and there must not be one: a tenant signing a lease on their
 * landlord's logged-in laptop would be handed the landlord's desk by accident. The 48-hex token in the path is the
 * whole credential, `AgreementService.#byToken` looks it up by digest and answers 404 — not 401 — when it is wrong,
 * spent or forged, because "does a lease exist for this person?" is a question a stranger cannot be allowed to ask.
 * The routes therefore carry no `pageGuard()`, and the only gate on a write is `xhrOnly()` + `formCsrf()`, which
 * between them require a same-origin fetch: a form on another site cannot mint either the header or the Origin.
 *
 * ## What leaves this controller
 *
 * Nothing that identifies a position on the network. `App.accessLog` already cuts the token to six characters
 * (`App.safeUrl`), and `ClientAddress.evidence(req)` is the only form an address takes into an event row — the
 * class and a 12-hex digest, never the address, because a lease record outlives the tenancy by years and an IP was
 * only ever a locator. POPIA says as much, and `docs/CONVENTIONS.md` "Network and client address" is the rule this
 * file obeys rather than re-derives.
 *
 * ## Why the token never appears in a query string
 *
 * Every URL this controller hands out is `/sign/<token>…` — path, not parameter. A query string is copied into
 * support screenshots and pasted into chat, and either of those leaks a signing credential; a path segment at least
 * survives `App.safeUrl` on the way into the log. This is not a defence, it is the difference between a leaked link
 * and a leaked link that also appears in every analytics product the page talks to.
 */
class SignController {
  /** @param {object} deps @param {import('../services/AgreementService').AgreementService} deps.agreements */
  constructor({ agreements, config }) {
    this.agreements = agreements;
    this.config = config || {};
  }

  /* --------------------------------------------------------------------- helpers */

  /**
   * The headers a bearer-credential page must carry.
   *
   * `no-referrer` is the one that matters: the signing page loads the PDF from its own path, and without this a
   * redirect out (the "create an account" link on the done page) would hand the token to `account` in a Referer
   * header. `noindex` is for the same reason viewed from the other side — a search index is a log you cannot read.
   */
  #seal(res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }

  #token(req) {
    const value = String(req.params.token || '');
    if (!/^[0-9a-fA-F]{48}$/.test(value)) throw HttpError.notFound('signing request');
    return value;
  }

  /** The page's shared furniture, so no view has to be told what the limits are. */
  #chrome() {
    return {
      deskScript: '/static/signing/signing.js',
      extraStyles: ['/static/signing/signing.css'],
      // A ceremony is not a page in the back office. No navbar, so a tenant on a landlord's laptop is never offered
      // the landlord's desk, and no session lookup runs on a page whose whole credential is its URL.
      bareChrome: true,
      // The same vendored pdf.js the host's desk uses. A signer on a phone in a data-starved flat must not be
      // asked to fetch a viewer from a CDN before they can read the lease they are being asked to sign.
      pdfjsBase: '/static/signing/pdfjs',
      codeMinutes: Math.round((this.config.signingCodeTtlMs || 600000) / 60000),
      codeAttempts: this.config.signingCodeMaxAttempts || 5,
      supportEmail: this.config.signingSupportEmail || '',
      retentionYears: this.config.signingRetentionYears || 5,
      consentLabel: 'I have read this document and I intend this mark to be my signature.',
      fieldKindHelp: {
        signature: 'Draw it, or type your full name exactly as it is printed above.',
        initials: 'Your initials, for this clause only.',
        date: 'Filled in with today for you.',
        text: 'Check it is right before you sign.',
        checkbox: 'Tick it if it is true for you.',
      },
    };
  }

  /**
   * A stage, not an error. Every dead end a link can arrive at is the same page with different words, because a
   * person who has been withdrawn from a lease needs to be told that, not shown a 404 and left to wonder.
   */
  #deadEnd(res, req, stage, view, sentence = null) {
    const copy = {
      invalid: ['This link does not open a document', 'The link may have been replaced by a newer one, or the host '
        + 'may have withdrawn the request. Ask them to send it again — nothing has been signed.'],
      void: ['This request was cancelled', 'The document it pointed at has been voided by the person who raised it. '
        + 'Voiding is not deletion: what was signed before it stays as it was.'],
      expired: ['This request has expired', 'Nobody signed it before its date passed, so the links stopped '
        + 'working. The document is still on the host\'s desk; ask them to raise a fresh one.'],
      not_open: ['This document is not open for signing yet', 'Your landlord is still filling it in. You will get a '
        + 'new link when it is ready, and nothing you do here can speed that up.'],
      declined: ['You declined to sign', 'Your answer was recorded. To change it, the document has to be raised '
        + 'again by the person who sent it.'],
    };
    const [title, printed] = copy[stage] || copy.invalid;
    const body = sentence || printed;
    return res.status(stage === 'invalid' ? 404 : 200).render('sign_done', {
      title,
      // A ceremony dead end is reached by a stranger far more often than by a member, and `req.user` is only
      // present when a session cookie survived `SessionAuth`. The view must never see `undefined`.
      user: req.user || null,
      heading: title,
      message: body,
      stage,
      document: (view && view.document) || null,
      parties: (view && (view.queue || view.parties)) || [],
      signedPdf: null,
      ...this.#chrome(),
    });
  }

  /* -------------------------------------------------------------------- the ceremony */

  /**
   * GET /sign/:token — the page.
   *
   * `AgreementService.open()` is the only thing that reads the token, and it is also what stamps `viewed` and flips
   * a `pending` party to `viewed`, so a page load is an event on the record. That is deliberate: "did they even open
   * it" is the first question in every dispute about whether a tenant saw clause 12.
   */
  ceremony = async (req, res, next) => {
    this.#seal(res);
    let view = null;
    try {
      view = await this.agreements.open(this.#token(req), req);
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return this.#deadEnd(res, req, 'invalid', null);
      if (err instanceof HttpError && err.status === 403) return this.#deadEnd(res, req, 'void', null);
      return next(err);
    }
    if (!['sign', 'signed', 'done', 'completed_unsigned'].includes(view.stage)) {
      return this.#deadEnd(res, req, view.stage === 'not_open' ? 'not_open' : view.stage, view);
    }
    return res.render('sign', {
      title: view.document.title || 'Sign the document',
      user: req.user || null,
      ...view,
      ...this.#chrome(),
      // Only the holder of this token may see the PDF, and only through this URL — never a link that outlives it.
      documentUrl: `/sign/${view.token}/document.pdf`,
      signedUrl: view.finalAvailable ? `/sign/${view.token}/signed.pdf` : null,
      verifyBase: '/verify',
      arrivedFrom: ClientAddress.classOf(ClientAddress.fromRequest(req)) === 'public' ? 'outside this network' : '',
    });
  };

  /** GET /sign/:token/document.pdf — the unsigned paper, inline. Read-only by construction: it is bytes, not a form. */
  document = async (req, res, next) => {
    this.#seal(res);
    try {
      const { buffer, name } = await this.agreements.sourceBytesForToken(this.#token(req));
      SignController.#pdf(res, name, 'inline');
      return res.status(200).send(buffer);
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return next(err);
      throw err;
    }
  };

  /**
   * GET /sign/:token/signed.pdf — the executed document, offered to a party through their own link.
   *
   * A signer who has signed keeps the right to their copy without a copy link and without an account: the token that
   * bound them to the document is enough to read what they signed. Refused until the last signature, because a
   * half-executed lease handed round as "the signed document" is how disputes start.
   */
  signedPdf = async (req, res) => {
    this.#seal(res);
    const token = this.#token(req);
    const status = await this.agreements.status(token);
    if (!status.executed) throw HttpError.conflict('not_executed', 'This document is not fully signed yet');
    const { buffer } = await this.agreements.finalBytesForToken(token);
    SignController.#pdf(res, `${status.document.ref}.pdf`, 'attachment');
    return res.status(200).send(buffer);
  };

  /** GET /sign/:token/status — the waiting panel polls this while the other parties work. */
  status = async (req, res) => {
    this.#seal(res);
    const out = await this.agreements.status(this.#token(req));
    return res.json({ ok: true, ...out });
  };

  /** POST /sign/:token/code — issue the 6-digit code. Only a member can be sent one; the service says why. */
  code = async (req, res) => {
    this.#seal(res);
    const channel = (req.body || {}).channel === 'sms' ? 'sms' : 'email';
    const out = await this.agreements.requestCode(this.#token(req), req, channel);
    return res.json({ ok: true, ...out });
  };

  /**
   * POST /sign/:token/verify — the factor, and the stamp.
   *
   * The answer this returns is deliberately thin: `verified` is a fact about the row, and `sign()` re-reads it. A
   * browser that skipped this call and posted a signature gets 401 with the sentence that says which factor is
   * missing.
   */
  verify = async (req, res) => {
    this.#seal(res);
    const body = req.body || {};
    const out = await this.agreements.verifyFactor(this.#token(req), {
      code: String(body.code || ''), idNumber: String(body.id_number || body.idNumber || ''),
    }, req);
    return res.json(out);
  };

  /**
   * POST /sign/:token — the mark.
   *
   * `{fields: {fieldId: text}, signatureKind: 'drawn'|'typed', signature: <data URL>, typedName: <name>}`. A drawn
   * signature is a PNG in a data URL, so the body is bigger than anything else this service accepts, and
   * `Config.jsonLimitBytes` is the ceiling that lets it through — see the comment on that key and on the parser in
   * `App`'s constructor. `express.json` answers 413 above it, and `AgreementService.#png` refuses a decoded image
   * above 700 KB, so an operator who raises the body limit does not thereby raise what a signature may weigh.
   */
  sign = async (req, res) => {
    this.#seal(res);
    const body = req.body || {};
    const out = await this.agreements.sign(this.#token(req), {
      fields: body.fields && typeof body.fields === 'object' ? body.fields : {},
      signatureKind: body.signatureKind || body.signature_kind,
      signature: body.signature,
      typedName: body.typedName || body.typed_name,
    }, req);
    return res.json(out);
  };

  /** POST /sign/:token/decline */
  decline = async (req, res) => {
    this.#seal(res);
    const out = await this.agreements.decline(this.#token(req), String((req.body || {}).reason || ''), req);
    return res.json(out);
  };

  /* --------------------------------------------------------------------- the copy link */

  /**
   * GET /copy/:token — the executed document for somebody who has no account and no signing link left.
   *
   * Read-only and final: it shows the certificate and offers the PDF. There is no way back into the ceremony from
   * here by design — a copy link that could also be used to sign would be a signing link, and those are burned when
   * a document completes.
   */
  copy = async (req, res, next) => {
    this.#seal(res);
    let view = null;
    try {
      view = await this.agreements.copy(this.#token(req));
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) {
        return this.#deadEnd(res, req, 'invalid', null, 'A copy link is replaced whenever the host issues a new one, so an older message may no longer work. Ask the landlord or agent for a fresh link.');
      }
      return next(err);
    }
    return res.render('copy', {
      title: view.agreement.title,
      user: req.user || null,
      ...view,
      ...this.#chrome(),
      documentUrl: `/copy/${this.#token(req)}/document.pdf`,
      active: null,
    });
  };

  /** GET /copy/:token/document.pdf */
  copyPdf = async (req, res) => {
    this.#seal(res);
    const view = await this.agreements.copy(this.#token(req));
    /* `#final` answers `{buffer, name, sha256}`, and `res.send` turns an object into JSON with the PDF buried in a
       number array — a party following the download button on a copy link got 920 kB of `{"buffer":{"type":"Buffer"`
       under a `Content-Type: application/pdf` header, and the file of record they were promised was not in it. The
       desk's own download destructured correctly, which is why only the two token routes were broken. */
    const { buffer } = await this.agreements.copyBytes(this.#token(req));
    SignController.#pdf(res, `${view.agreement.ref}.pdf`, 'attachment');
    return res.status(200).send(buffer);
  };

  /* ------------------------------------------------------------------- the public check */

  /** GET /verify — a stranger with a certificate code and nothing else. */
  verifyPage = async (req, res) => {
    const code = String(req.query.code || '').trim().toUpperCase().slice(0, 24);
    let result = null;
    if (code) {
      try {
        result = await this.agreements.verify(code);
      } catch (err) {
        if (!(err instanceof HttpError && err.status < 500)) throw err;
        result = { found: false, said: err.message };
      }
    }
    return res.render('verify', {
      title: 'Verify a signed document',
      user: req.user || null,
      code,
      result,
      supportEmail: this.config.signingSupportEmail || '',
      extraStyles: ['/static/signing/signing.css'],
      // The one ceremony URL a member also uses (the desk links here). Keep the nav when there is a session to
      // build it from, drop it for the stranger who arrives from a printed certificate.
      bareChrome: !req.user,
      active: null,
    });
  };

  /** POST /api/verify — the same answer as data, for a page or a peer that wants to check a code. */
  apiVerify = async (req, res) => {
    const out = await this.agreements.verify(String((req.body || {}).code || ''));
    return res.json({ ok: true, ...out });
  };

  /* ---------------------------------------------------------------------- internals */

  /** Same two headers the desk sets, from one place, so a ceremony PDF and a desk PDF behave identically. */
  static #pdf(res, name, disposition) {
    const clean = String(name || 'document.pdf').replace(/[\r\n"]/g, '').slice(0, 200);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${disposition}; filename*=UTF-8''${encodeURIComponent(clean)}`);
  }
}

module.exports = { SignController };
