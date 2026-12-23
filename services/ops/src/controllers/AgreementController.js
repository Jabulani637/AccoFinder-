'use strict';

const { HttpError } = require('../core/HttpError');
const { PdfDesk } = require('../core/PdfDesk');
const { AgreementService } = require('../services/AgreementService');
const { LeaseTemplate } = require('../services/LeaseTemplate');

/**
 * AgreementController — the signing desk a host or an agency works: GET /agreements and the JSON surface behind it.
 *
 * HTML: GET   /agreements                    the file (?status=&q=)
 *       GET   /agreements/new                raise a document (?property= & ?application=)
 *       POST  /agreements                    create the row, land on its desk
 *       GET   /agreements/:id                the desk itself — paper, parties, boxes, readiness, history
 *       POST  /agreements/:id/document       attach an uploaded PDF
 *       POST  /agreements/:id/details        change the commercial facts
 *       POST  /agreements/:id/party          add a signer
 *       POST  /agreements/:id/send           freeze the layout and dispatch
 *       POST  /agreements/:id/remind         re-issue every open link
 *       POST  /agreements/:id/void           cancel a live request
 *       POST  /agreements/:id/delete         erase a draft that never went out
 *       GET   /agreements/:id/executed.pdf   the signed document, as an attachment
 * JSON: GET   /api/agreements/meta           the vocabularies and the limits, so the browser desk invents none
 *       GET   /api/agreements/:id            the same payload the page renders
 *       GET   /api/agreements/:id/source.pdf the unsigned paper, for the page images only
 *       GET   /api/agreements/:id/executed.pdf  the signed paper, as bytes
 *       POST  /api/agreements                open a document, answered as data
 *       POST  /api/agreements/:id/*          every write above, plus the box-level ones the page needs
 *
 * ## The same list, mounted twice
 *
 * Every route in that JSON block is registered a second time under `/internal/signing` — the surface the portal's
 * host desk proxies to, behind `X-Internal-Token` + `X-Acting-User` instead of a cookie (`docs/ops-lease-signing.md`
 * §6). `core/Router.js` holds both mounts as one table for that reason, and this controller needs no internal-only
 * methods: the payload is the payload, and `req.scope` arrives from `MembershipService` either way.
 *
 * ## Why the writes exist twice
 *
 * Placing thirty boxes is a JSON job; sending a lease is a job a person should be able to do from a page that
 * failed to load its script. So each coarse action (`create`, `document`, `details`, `party`, `send`, `remind`,
 * `void`) has a form route with the house `formCsrf()` + scoped guard, and the fine-grained geometry
 * (`/field`, `/fields/clear`, `/auto`, party edits) is JSON-only behind `xhrOnly()`. The two paths call the same
 * service method — there is no second implementation to drift.
 *
 * ## What never reaches a page
 *
 * A signing token is returned exactly once, by the call that minted it, and it is never placed in a query string.
 * `StaffRegisterController`'s header states the reason in full and it applies with more force here: a 48-hex
 * string in a URL ends up in an access log, a browser history and a screenshot, and this one opens a signed lease.
 * So a redirect after a write carries a **row id** (`?added=7`, `?sent=1`) and the page offers "issue a new link",
 * which burns the old one and shows the replacement. A host who loses a link is asked to re-issue it, not to
 * dig it out of a history entry.
 */
class AgreementController {
  static STATUSES = ['draft', 'in_review', 'sent', 'completed', 'void', 'expired'];
  static STATUS_FILTERS = ['all', ...AgreementController.STATUSES];

  /** @param {object} deps @param {import('../services/AgreementService').AgreementService} deps.agreements */
  constructor({ agreements, config, files = null }) {
    this.agreements = agreements;
    this.config = config || {};
    this.files = files;
    /** Set when the upload route is mounted: multer writes the PDF here before the service adopts it. */
    this.uploader = files && files.uploader ? files.uploader('document') : null;
  }

  /* --------------------------------------------------------------------- helpers */

  #id(req) {
    return Number.parseInt(req.params.id, 10) || 0;
  }

  #query(req, key, allowed, fallback) {
    const asked = String((req.query || {})[key] || '').trim().toLowerCase();
    return allowed.includes(asked) ? asked : fallback;
  }

  /** The list page's own filters, so a redirect from a write lands where the host was working. */
  #filters(req) {
    return {
      status: this.#query(req, 'status', AgreementController.STATUS_FILTERS, 'all'),
      q: String((req.query || {}).q || '').trim().slice(0, 80),
    };
  }

  #done(req, params) {
    const { status, q } = this.#filters(req);
    const query = new URLSearchParams();
    if (status !== 'all') query.set('status', status);
    if (q) query.set('q', q);
    for (const [key, value] of Object.entries(params)) {
      if (value === null || value === undefined || value === '') continue;
      query.set(key, String(value));
    }
    const tail = query.toString();
    return `/agreements${tail ? `?${tail}` : ''}`;
  }

  /**
   * The desk page's payload: the document, its parties and boxes, the checklist, and nothing invented.
   *
   * `meta` is passed to both the desk and the list because both print vocabulary words (a role, a field kind, a
   * status), and a page that spells `Co-tenant` locally is a page that disagrees with `AgreementService.ROLE_LABELS`
   * the first time a ninth role is added.
   */
  static meta(config) {
    return {
      kinds: AgreementService.KINDS,
      kindLabels: Object.fromEntries(AgreementService.KINDS.map((k) => [k, AgreementService.kindLabel(k)])),
      roles: AgreementService.ROLES,
      roleLabels: AgreementService.ROLE_LABELS,
      fieldKinds: AgreementService.FIELD_KINDS,
      statuses: AgreementController.STATUSES,
      statusLabels: AgreementService.STATUS_LABELS,
      tokens: AgreementService.TOKENS,
      eventLabels: AgreementService.EVENT_LABELS,
      templateCode: AgreementService.TEMPLATE_CODE,
      templateTitle: LeaseTemplate.TITLE,
      maxMb: Math.round((config.signingMaxBytes || 0) / (1024 * 1024)),
      maxPages: config.signingMaxPages || 200,
      maxMarks: PdfDesk.MAX_MARKS,
      linkDays: config.signingLinkDays || 21,
      codeMinutes: Math.round((config.signingCodeTtlMs || 600000) / 60000),
      codeAttempts: config.signingCodeMaxAttempts || 5,
      retentionYears: config.signingRetentionYears || 5,
      supportEmail: config.signingSupportEmail || '',
      enabled: config.signingEnabled !== false,
    };
  }

  /** Field kind → what the browser desk calls it, so one word is spelled in one place. */
  static FIELD_KIND_HELP = {
    signature: 'Their mark. Drawn or typed once, printed in every box like this one.',
    initials: 'Short initials, for the margins of the clauses that need a second look.',
    date: 'The day they sign, filled in for them.',
    text: 'Anything you want them to confirm: an address, a number, a licence.',
    checkbox: 'A yes they have to tick themselves.',
  };

  /**
   * What this service has to tell the shared desk views, over and above the data: the three files the page loads,
   * and the three route names it writes to.
   *
   * The files hang off `/static`, which is `shared/ui` — the desk script and sheet now live there beside the views
   * that use them, because two services render this desk and a second copy of the script would drift. pdf.js is
   * vendored in `shared/ui/signing/pdfjs` rather than read from `node_modules` at request time because a signing
   * page has to render on a morning when the deploy that installed the dependency is the thing being rolled back,
   * and it must not be a CDN's property either: this is the script that draws a stranger's lease in front of them.
   *
   * `deskBase` / `deskApi` / `verifyUrl` are the same markup pointed at this console's own routes. The portal's host
   * desk passes its own three, which is why the views name no route at all — and it is why one view can serve a
   * console at `/agreements` and a proxy at `/leases` without either of them owning a copy.
   */
  #surface() {
    return {
      pdfjsBase: '/static/signing/pdfjs',
      deskScript: '/static/signing/signing.js',
      extraStyles: ['/static/signing/signing.css'],
      deskBase: '/agreements',
      deskApi: '/api/agreements',
      verifyUrl: '/verify',
    };
  }

  /* ----------------------------------------------------------------------- reads */

  /** GET /agreements — every document this landlord owns, oldest state first so the live ones sit on top. */
  index = async (req, res) => {
    const { status, q } = this.#filters(req);
    const rows = await this.agreements.list(req.scope, {
      status: status === 'all' ? '' : status,
      q,
      propertyId: Number(req.query.property) || (req.scope.property ? req.scope.property.id : 0),
      limit: 80,
    });
    return res.render('leases/list', {
      title: 'Lease signing',
      user: req.user,
      scope: req.scope,
      agreements: rows,
      status,
      statuses: AgreementController.STATUS_FILTERS,
      q,
      counts: AgreementController.#tally(rows),
      ...AgreementController.meta(this.config),
      ...this.#surface(),
      notice: typeof req.query.notice === 'string' ? req.query.notice : '',
      error: typeof req.query.error === 'string' ? req.query.error : '',
      active: 'agreements',
    });
  };

  /** Per-status counts for the filter chips — from the rows already read, not six more queries. */
  static #tally(rows) {
    const out = { all: rows.length };
    for (const row of rows) out[row.status] = (out[row.status] || 0) + 1;
    return out;
  }

  /** GET /agreements/new — the form that opens a document. The paper comes next; a title is enough to start. */
  newForm = async (req, res) => {
    const scope = req.scope;
    const propertyId = Number(req.query.property) || (scope.property ? scope.property.id : 0);
    const property = (scope.properties || []).find((p) => Number(p.id) === Number(propertyId)) || scope.property || null;
    return res.render('leases/new', {
      title: 'New document for signing',
      user: req.user,
      scope,
      properties: scope.properties || [],
      property,
      origin: req.query.origin === 'upload' ? 'upload' : 'template',
      // What was typed, if a refused create() is bringing the host back. `#backToNew` carries the field values
      // rather than re-POSTing them, so a title lost to a validation error is a title that was never stored.
      form: {
        title: String(req.query.title || (property ? `Lease — ${property.name || property.address}` : 'Lease')),
        kind: String(req.query.kind || 'lease'),
        propertyId: propertyId || Number(req.query.property) || 0,
        listingId: Number(req.query.listing) || 0,
        applicationId: Number(req.query.application) || 0,
        rentZar: req.query.rent || '',
        depositZar: req.query.deposit || '',
        startsOn: req.query.starts || '',
        endsOn: req.query.ends || '',
      },
      ...AgreementController.meta(this.config),
      // The `origin` radios post to `deskBase`, so this page needs the surface even though it loads no script.
      ...this.#surface(),
      error: typeof req.query.error === 'string' ? req.query.error : '',
      active: 'agreements',
    });
  };

  /**
   * GET /agreements/:id — the desk.
   *
   * `events` is read for the page because a host who is about to void a lease is asking "what has already happened
   * to this?", and answering that with a second request means the panel is empty for the half-second it matters.
   */
  show = async (req, res) => this.#deskPage(req, res);

  /**
   * POST /agreements/:id/party/:signerId/link — show the host a link they can copy, once.
   *
   * This exists because the no-JS path has to end somewhere. A token is returned one time and stored as a digest, so
   * after `addParty` redirects with only a row id, a host whose browser never ran the desk script would be staring at
   * a party with no way to receive anything. The answer is not to smuggle the old token back — it cannot be
   * recovered, and a page that could re-print it is a page an attacker can re-print. The answer is to mint a fresh
   * one, which is what the JSON button does, and render it into this response's body.
   *
   * It goes in the body and nowhere else: not in a query string, not in a redirect target, not in the desk's JSON
   * payload. `App.safeUrl()` truncates long runs before logging a path, and `Referrer-Policy` is not something a
   * landlord's page gets to rely on.
   */
  partyLink = async (req, res) => {
    const id = this.#id(req);
    try {
      const out = await this.agreements.rotateLink({
        scope: req.scope, user: req.user, agreementId: id,
        signerId: Number(req.params.signerId) || 0, req,
      });
      return this.#deskPage(req, res, {
        revealed: { signerId: out.signer.id, name: out.signer.full_name, url: out.url },
      });
    } catch (err) {
      return AgreementController.#fail(res, err, () => res.redirect(303, `/agreements/${id}?error=${enc(err.message)}`));
    }
  };

  /** The desk's one render, shared by the page and by the write that has to answer with the page. */
  #deskPage(req, res, extra = {}) {
    const id = this.#id(req);
    return this.agreements.detail(req.scope, id, { events: true }).then((payload) => {
      const links = AgreementController.#linksFrom(payload.events, req.query);
      return res.render('leases/desk', {
        title: payload.agreement.title,
        user: req.user,
        scope: req.scope,
        ...payload,
        events: payload.events.map((ev) => ({
          ...ev,
          kind_label: AgreementService.EVENT_LABELS[ev.kind] || String(ev.kind).replace(/_/g, ' '),
          signer_name: ev.signer_id
            ? ((payload.parties.find((p) => Number(p.id) === Number(ev.signer_id)) || {}).full_name || 'a removed party')
            : null,
        })),
        fieldKindHelp: AgreementController.FIELD_KIND_HELP,
        ...AgreementController.meta(this.config),
        ...this.#surface(),
        // The id a redirect carried, so the page can point at the party whose link it just minted.
        justAdded: Number(req.query.added) || 0,
        justSent: req.query.sent === '1',
        justGenerated: req.query.generated === '1',
        // `create()` sends a template-origin host straight here with `next=generate`, so the desk can put the one
        // button that does the work in front of them. It is not an auto-submit: a document that appeared on its own
        // would leave nobody able to say which click made it.
        askGenerate: req.query.next === 'generate',
        links,
        revealed: null,
        ...extra,
        notice: typeof req.query.notice === 'string' ? req.query.notice : '',
        error: typeof req.query.error === 'string' ? req.query.error : '',
        active: 'agreements',
      });
    });
  }

  /**
   * Which party's panel to open after a write.
   *
   * The token itself never travels in a URL, so the page is told an id and the id is only enough to highlight the
   * row and say "the link above was for this person". The link arrives in the JSON response of the click that
   * minted it, and lives nowhere else.
   */
  static #linksFrom(events, query) {
    const wanted = Number(query.link) || 0;
    if (!wanted) return [];
    const hit = (events || []).filter((ev) => Number(ev.signer_id) === wanted && ev.kind === 'invited').length;
    return hit ? [{ signerId: wanted }] : [];
  }

  /** GET /api/agreements — the file for a script or a panel. */
  apiList = async (req, res) => {
    const { status, q } = this.#filters(req);
    const rows = await this.agreements.list(req.scope, {
      status: status === 'all' ? '' : status,
      q,
      propertyId: Number(req.query.property) || 0,
      limit: Number(req.query.limit) || 80,
    });
    return res.json({ ok: true, agreements: rows.map((row) => AgreementController.#trim(row)) });
  };

  /** GET /api/agreements/meta — vocabularies and limits, so the browser desk hard-codes none of them. */
  apiMeta = async (req, res) => res.json({
    ok: true,
    ...AgreementController.meta(this.config),
    fieldKindHelp: AgreementController.FIELD_KIND_HELP,
  });

  /** GET /api/agreements/:id — the desk payload as data. */
  apiShow = async (req, res) => {
    const id = this.#id(req);
    const payload = await this.agreements.detail(req.scope, id, { events: req.query.events === '1' });
    if (payload.events) {
      payload.events = payload.events.map((ev) => ({
        ...ev, kind_label: AgreementService.EVENT_LABELS[ev.kind] || String(ev.kind).replace(/_/g, ' '),
      }));
    }
    return res.json({
      ok: true,
      ...payload,
      agreement: AgreementController.#trim(payload.agreement, { certificate: true, desk: true }),
      readiness: this.agreements.readiness(payload.agreement, payload.parties, payload.fields),
    });
  };

  /** A list row is a table, not the document: drop the certificate and the per-page geometry. */
  static #trim(row, opts = {}) {
    if (!row) return row;
    /* The certificate is dropped by default because a table of documents has no use for a page of hashes. The
       document's own payload is the exception: the verification code and the moment each party signed are what a
       host comes back for once the lease completes, and the desk re-reads this endpoint. A code that exists in the
       HTML and the PDF but not in the JSON is a code the portal cannot show anybody.

       `desk` is the second exception, and the portal's host desk is why it exists. That page renders this payload,
       so `source_key` and `pages` are not plumbing to it — they are the difference between a document that reads
       "no paper yet, attach one" and the same document with its four pages and its boxes on screen. Two keys stay
       dropped whatever the caller is: `final_key` says only whether the signed file exists, which the payload
       already answers as `executed`, and `copy_token_hash` is the digest of a credential. A storage path a caller
       already owns is data; a credential digest is not. */
    const drop = opts.certificate
      ? (opts.desk ? ['final_key', 'copy_token_hash'] : ['pages', 'source_key', 'final_key', 'copy_token_hash'])
      : ['certificate', 'pages', 'source_key', 'final_key', 'copy_token_hash'];
    const rest = Object.assign({}, row);
    drop.forEach((key) => { delete rest[key]; });
    return rest;
  }

  /**
   * GET /api/agreements/:id/source.pdf — the unsigned paper, inline, for the desk's page images.
   *
   * Served under /api so a stranger's `curl` gets a JSON-shaped 401 rather than HTML, and behind the same scope as
   * every other read: this is the document before it binds anybody, which is still their document. It is offered
   * `inline` with no attachment hint and no filename beyond the stored one, because a host who wants the file has
   * the executed copy; a draft that can be downloaded and re-uploaded elsewhere is a lease signed twice.
   */
  apiSource = async (req, res) => {
    const { buffer, name } = await this.agreements.sourceBytes({ scope: req.scope, agreementId: this.#id(req) });
    AgreementController.#pdfHeaders(res, name, 'inline');
    return res.status(200).send(buffer);
  };

  /** GET /agreements/:id/executed.pdf — the document of record, as a download. */
  executed = async (req, res) => {
    const id = this.#id(req);
    const { buffer, name } = await this.agreements.finalBytes({ scope: req.scope, agreementId: id });
    AgreementController.#pdfHeaders(res, name || `accofinder-${id}.pdf`, 'attachment');
    return res.status(200).send(buffer);
  };

  /**
   * The two headers, in one place, because the second one is the one people get wrong.
   *
   * `Content-Type` alone is not enough: pdf.js fetches these bytes and a cached `application/octet-stream` answer
   * from an earlier route makes the viewer render nothing at all. `Content-Disposition` carries the name in the
   * RFC 5987 form so "Lease — 12 Scott Street.pdf" survives a non-ASCII street name. `X-Frame-Options` is left
   * unset deliberately; nothing embeds this, and the desk is same-origin anyway.
   */
  static #pdfHeaders(res, name, disposition) {
    const clean = String(name || 'document.pdf').replace(/[\r\n"]/g, '').slice(0, 200);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `${disposition}; filename*=UTF-8''${encodeURIComponent(clean)}`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }

  /* ---------------------------------------------------------------- the HTML writes */

  /** POST /agreements — create the row and put the host straight on its desk. */
  create = async (req, res) => {
    const form = AgreementController.#createForm(req.body || {});
    try {
      const row = await this.agreements.create({ scope: req.scope, user: req.user, form, req });
      return res.redirect(303, `/agreements/${row.id}${form.origin === 'template' ? '?next=generate' : ''}`);
    } catch (err) {
      if (err instanceof HttpError && err.status < 500) return this.#backToNew(res, form, err.message);
      throw err;
    }
  };

  /**
   * Back to the new-document form with what was typed still on it.
   *
   * A refused create() must not empty the title and the rent, so the values ride the redirect rather than being
   * re-read from a body express has already consumed. The sentence rides as a query parameter for the same reason
   * `StaffRegisterController` uses one: a 303 has no body to render, and this desk's form is short enough that
   * re-POSTing it is not a punishment.
   */
  #backToNew(res, form, message) {
    const q = new URLSearchParams();
    for (const [key, value] of Object.entries({
      title: form.title, kind: form.kind, origin: form.origin, property: form.propertyId,
      rent: form.rentZar, deposit: form.depositZar, starts: form.startsOn, ends: form.endsOn,
      error: message,
    })) {
      if (value !== undefined && value !== null && value !== '') q.set(key, String(value));
    }
    return res.redirect(303, `/agreements/new?${q}`);
  }

  /** POST /agreements/:id/document — attach the PDF the host uploaded. */
  upload = async (req, res) => {
    const id = this.#id(req);
    if (!this.uploader) throw HttpError.unavailable('Uploads are not configured on this desk');
    let file = null;
    try {
      // Inside the try, not outside it: `SigningFiles.uploader` answers an oversize or malformed upload with an
      // HttpError, and a host who attached a 40 MB scan should be told that on their own desk with the title still
      // filled in — not on a platform error page reached by a POST that cannot be re-submitted.
      file = await this.uploader(req, res);
      const row = await this.agreements.attachUpload({ scope: req.scope, user: req.user, agreementId: id, file, req });
      return res.redirect(303, `/agreements/${row.id}?${new URLSearchParams({
        notice: `${row.page_count} page(s) attached. Place the boxes where your paper wants a signature.`,
      })}`);
    } catch (err) {
      return AgreementController.#fail(res, err, () => res.redirect(303, `/agreements/${id}?error=${enc(err.message)}`));
    }
  };

  /** POST /agreements/:id/generate — the built-in South African lease, with its signature bands already placed. */
  generate = async (req, res) => {
    const id = this.#id(req);
    try {
      const out = await this.agreements.attachTemplate({ scope: req.scope, user: req.user, agreementId: id, req });
      const query = new URLSearchParams({
        generated: '1',
        notice: `${out.fileName || 'The lease'} generated — ${out.pages} page(s)`
          + (out.placed ? `, ${out.placed} signature box(es) placed on the last page.` : '. Add the parties and place again.'),
      });
      return res.redirect(303, `/agreements/${id}?${query}`);
    } catch (err) {
      return AgreementController.#fail(res, err, () => res.redirect(303, `/agreements/${id}?error=${enc(err.message)}`));
    }
  };

  /** POST /agreements/:id/details — the commercial facts, which stay editable after send by design. */
  details = async (req, res) => {
    const id = this.#id(req);
    const body = req.body || {};
    const patch = {
      title: String(body.title || '').trim(),
      kind: body.kind || undefined,
      rentZar: body.rent_zar,
      depositZar: body.deposit_zar,
      startsOn: body.starts_on,
      endsOn: body.ends_on,
      offerNote: body.offer_note,
      inOrder: body.in_order === undefined ? undefined : (body.in_order === 'on' || body.in_order === 'true'),
    };
    if (body.property_id !== undefined) patch.propertyId = Number(body.property_id) || 0;
    try {
      const row = await this.agreements.update({ scope: req.scope, user: req.user, agreementId: id, patch, req });
      return res.redirect(303, `/agreements/${row.id}?notice=${enc('Details saved.')}`);
    } catch (err) {
      return AgreementController.#fail(res, err, () => res.redirect(303, `/agreements/${id}?error=${enc(err.message)}`));
    }
  };

  /**
   * POST /agreements/:id/party — add a signer. The link is issued on the page, not in this redirect.
   *
   * Both query params carry the new signer's own id. `added` is the one the view opens the party's panel from
   * (`justAddedId`), and `link` is the same id read by `#linksFrom` — the channel a write that also mints something
   * uses. Neither can be a flag: a literal `1` asks the desk to open whichever party holds id 1, which on a second
   * lease is the wrong person and on the first is nobody, because a party added a moment ago has no `invited` event
   * for `#linksFrom` to match yet.
   */
  addParty = async (req, res) => {
    const id = this.#id(req);
    const body = req.body || {};
    try {
      const out = await this.agreements.addSigner({
        scope: req.scope, user: req.user, agreementId: id,
        input: {
          fullName: body.full_name, email: body.email, phone: body.phone,
          role: body.role, idNumber: body.id_number,
        },
        req,
      });
      return res.redirect(303, `/agreements/${id}?added=${out.signer.id}&link=${out.signer.id}`);
    } catch (err) {
      return AgreementController.#fail(res, err, () => res.redirect(303, `/agreements/${id}?error=${enc(err.message)}`));
    }
  };

  /** POST /agreements/:id/send */
  send = async (req, res) => {
    const id = this.#id(req);
    try {
      const out = await this.agreements.send({ scope: req.scope, user: req.user, agreementId: id, req });
      const emailed = out.links.filter((l) => l.notified).length;
      return res.redirect(303, `/agreements/${id}?${new URLSearchParams({
        sent: '1',
        notice: `Sent to ${out.links.length} signer(s); ${emailed} were notified by AccoFinder and `
          + `${out.links.length - emailed} need the link copied to them. Links expire `
          + `${AgreementController.#day(out.expiresAt)}.`,
      })}`);
    } catch (err) {
      return AgreementController.#fail(res, err, () => res.redirect(303, `/agreements/${id}?error=${enc(err.message)}`));
    }
  };

  /** POST /agreements/:id/remind — burn every open link and issue new ones. */
  remind = async (req, res) => {
    const id = this.#id(req);
    try {
      const out = await this.agreements.remind({
        scope: req.scope, user: req.user, agreementId: id,
        signerId: Number((req.body || {}).signer_id) || 0, req,
      });
      return res.redirect(303, `/agreements/${id}?${new URLSearchParams({
        notice: out.reminded
          ? `${out.reminded} new link(s) issued. The previous ones no longer open.`
          : 'Nobody is outstanding, so there was nothing to chase.',
      })}`);
    } catch (err) {
      return AgreementController.#fail(res, err, () => res.redirect(303, `/agreements/${id}?error=${enc(err.message)}`));
    }
  };

  /** POST /agreements/:id/void — a reason is required, and it is the whole point of the button. */
  voidAgreement = async (req, res) => {
    const id = this.#id(req);
    try {
      const row = await this.agreements.void({
        scope: req.scope, user: req.user, agreementId: id, note: String((req.body || {}).note || ''), req,
      });
      return res.redirect(303, `/agreements/${row.id}?notice=${enc('Voided. The document and its history are kept.')}`);
    } catch (err) {
      return AgreementController.#fail(res, err, () => res.redirect(303, `/agreements/${id}?error=${enc(err.message)}`));
    }
  };

  /** POST /agreements/:id/delete — only ever a draft. */
  discard = async (req, res) => {
    const id = this.#id(req);
    try {
      const out = await this.agreements.discard({ scope: req.scope, user: req.user, agreementId: id, req });
      return res.redirect(303, this.#done(req, { notice: `Draft ${out.ref} deleted.` }));
    } catch (err) {
      return AgreementController.#fail(res, err, () => res.redirect(303, `/agreements/${id}?error=${enc(err.message)}`));
    }
  };

  /* ------------------------------------------------------------------ the JSON writes */

  /**
   * POST /api/agreements/:id/document — attach the PDF as data.
   *
   * The form route above (`upload`) is the no-JS half of the same action and stays for a host whose desk script
   * never loaded; this is the half the portal's desk needs, because a proxy hop that answers with a 303 to an HTML
   * page is a page the calling service cannot show. multer still runs inside the handler (no middleware is mounted
   * for it in `core/Router.js`), so the staged file is cleaned up by `SigningFiles.acceptUpload` on both paths.
   * The refusals are returned in the body — "the PDF must be 15 MB or smaller", "that file is not a readable PDF" —
   * which is what the desk prints over the upload box.
   */
  apiUpload = async (req, res) => {
    if (!this.uploader) throw HttpError.unavailable('Uploads are not configured on this desk');
    const file = await this.uploader(req, res);
    const row = await this.agreements.attachUpload({
      scope: req.scope, user: req.user, agreementId: this.#id(req), file, req,
    });
    return res.json({ ok: true, agreement: AgreementController.#trim(row) });
  };

  /**
   * POST /api/agreements — open a document, and answer with the row instead of a redirect.
   *
   * `create()` has always been form-only, which was fine while the only page that opened a document was this
   * console's own. The portal's desk needs the same action as data, and it is the one write on this surface whose
   * refusal the host has to see *on the form* — "give the document a title", "pick the property the lease is for" —
   * because a redirect back to `/agreements/new?error=` is a redirect to a page the calling service owns, not this
   * one. So the validation refusals go back as the platform error envelope and the host's desk puts the sentence
   * above the field.
   */
  apiCreate = async (req, res) => {
    const form = AgreementController.#createForm(req.body || {});
    const row = await this.agreements.create({ scope: req.scope, user: req.user, form, req });
    return res.json({ ok: true, agreement: AgreementController.#trim(row) });
  };

  /** POST /api/agreements/:id/delete — a draft that never went out, erased as data. */
  apiDiscard = async (req, res) => {
    const out = await this.agreements.discard({ scope: req.scope, user: req.user, agreementId: this.#id(req), req });
    return res.json({ ok: true, ...out });
  };

  /** GET /api/agreements/:id/executed.pdf — the same bytes the page route hands out, for a desk that fetches. */
  apiExecuted = async (req, res) => this.executed(req, res);

  apiGenerate = async (req, res) => {
    const out = await this.agreements.attachTemplate({
      scope: req.scope, user: req.user, agreementId: this.#id(req), req,
    });
    return res.json({ ok: true, ...out, agreement: AgreementController.#trim(out.agreement) });
  };

  apiDetails = async (req, res) => {
    const row = await this.agreements.update({
      scope: req.scope, user: req.user, agreementId: this.#id(req), patch: AgreementController.#patch(req.body || {}), req,
    });
    return res.json({ ok: true, agreement: AgreementController.#trim(row) });
  };

  apiAddParty = async (req, res) => {
    const body = req.body || {};
    const out = await this.agreements.addSigner({
      scope: req.scope, user: req.user, agreementId: this.#id(req),
      input: {
        fullName: body.fullName || body.full_name, email: body.email, phone: body.phone,
        role: body.role, idNumber: body.idNumber || body.id_number,
      },
      req,
    });
    return res.json({ ok: true, ...out });
  };

  apiEditParty = async (req, res) => {
    const body = req.body || {};
    const signer = await this.agreements.editSigner({
      scope: req.scope, user: req.user, agreementId: this.#id(req),
      signerId: Number.parseInt(req.params.signerId, 10) || 0,
      patch: {
        ...(body.fullName || body.full_name ? { fullName: body.fullName || body.full_name } : {}),
        ...(body.email !== undefined ? { email: body.email } : {}),
        ...(body.phone !== undefined ? { phone: body.phone } : {}),
        ...(body.role ? { role: body.role } : {}),
        ...(body.idNumber || body.id_number ? { idNumber: body.idNumber || body.id_number } : {}),
      },
      req,
    });
    return res.json({ ok: true, signer });
  };

  apiRemoveParty = async (req, res) => {
    const out = await this.agreements.removeSigner({
      scope: req.scope, user: req.user, agreementId: this.#id(req),
      signerId: Number.parseInt(req.params.signerId, 10) || 0, req,
    });
    return res.json(out);
  };

  apiMoveParty = async (req, res) => {
    const signer = await this.agreements.moveSigner({
      scope: req.scope, user: req.user, agreementId: this.#id(req),
      signerId: Number.parseInt(req.params.signerId, 10) || 0,
      direction: (req.body || {}).direction === 'up' ? 'up' : 'down', req,
    });
    return res.json({ ok: true, signer });
  };

  /** POST /api/agreements/:id/party/:signerId/link — a fresh link, shown once. */
  apiPartyLink = async (req, res) => {
    const out = await this.agreements.rotateLink({
      scope: req.scope, user: req.user, agreementId: this.#id(req),
      signerId: Number.parseInt(req.params.signerId, 10) || 0, req,
    });
    return res.json({ ok: true, url: out.url, signer: out.signer });
  };

  apiPlace = async (req, res) => {
    const body = req.body || {};
    const field = await this.agreements.placeField({
      scope: req.scope, user: req.user, agreementId: this.#id(req),
      input: {
        signerId: Number(body.signer_id || body.signerId) || 0,
        kind: body.kind, page: Number(body.page) || 0,
        x: body.x, y: body.y, w: body.w, h: body.h,
        label: body.label, required: body.required, preset: body.preset, fontSize: body.fontSize || body.font_size,
      },
      req,
    });
    return res.json({ ok: true, field });
  };

  apiMoveField = async (req, res) => {
    const body = req.body || {};
    const field = await this.agreements.moveField({
      scope: req.scope, user: req.user, agreementId: this.#id(req),
      fieldId: Number.parseInt(req.params.fieldId, 10) || 0,
      input: { x: body.x, y: body.y, w: body.w, h: body.h },
      req,
    });
    return res.json({ ok: true, field });
  };

  apiRemoveField = async (req, res) => {
    const out = await this.agreements.removeField({
      scope: req.scope, user: req.user, agreementId: this.#id(req),
      fieldId: Number.parseInt(req.params.fieldId, 10) || 0, req,
    });
    return res.json(out);
  };

  apiClearFields = async (req, res) => {
    const out = await this.agreements.clearFields({
      scope: req.scope, user: req.user, agreementId: this.#id(req),
      signerId: Number((req.body || {}).signer_id || (req.body || {}).signerId) || 0, req,
    });
    return res.json(out);
  };

  apiAutoPlace = async (req, res) => {
    const out = await this.agreements.autoPlace({
      scope: req.scope, user: req.user, agreementId: this.#id(req),
      signerId: Number((req.body || {}).signer_id || (req.body || {}).signerId) || 0, req,
    });
    return res.json({ ok: true, ...out });
  };

  apiSend = async (req, res) => {
    const out = await this.agreements.send({ scope: req.scope, user: req.user, agreementId: this.#id(req), req });
    return res.json({ ok: true, agreement: AgreementController.#trim(out.agreement), links: out.links, expiresAt: out.expiresAt });
  };

  apiRemind = async (req, res) => {
    const out = await this.agreements.remind({
      scope: req.scope, user: req.user, agreementId: this.#id(req),
      signerId: Number((req.body || {}).signer_id || (req.body || {}).signerId) || 0, req,
    });
    return res.json({ ok: true, ...out });
  };

  apiVoid = async (req, res) => {
    const row = await this.agreements.void({
      scope: req.scope, user: req.user, agreementId: this.#id(req),
      note: String((req.body || {}).note || ''), req,
    });
    return res.json({ ok: true, agreement: AgreementController.#trim(row) });
  };

  /** POST /api/agreements/:id/copy-link — the executed document, handed to a party who has no account. */
  apiCopyLink = async (req, res) => {
    const out = await this.agreements.issueCopyLink({
      scope: req.scope, user: req.user, agreementId: this.#id(req), req,
    });
    return res.json({ ok: true, ...out });
  };

  /* ---------------------------------------------------------------------- internals */

  static #createForm(body) {
    return {
      title: body.title,
      kind: body.kind,
      origin: body.origin === 'upload' ? 'upload' : 'template',
      propertyId: Number(body.property_id) || 0,
      listingId: Number(body.listing_id) || 0,
      applicationId: Number(body.application_id) || 0,
      rentZar: body.rent_zar,
      depositZar: body.deposit_zar,
      startsOn: body.starts_on,
      endsOn: body.ends_on,
      offerNote: body.offer_note,
      inOrder: body.in_order === undefined ? true : (body.in_order === 'on' || body.in_order === 'true'),
    };
  }

  /**
   * The JSON patch, keyed the way the service wants it.
   *
   * Only keys the request actually carried are copied, because `update()` reads `hasOwnProperty` to decide what a
   * host changed: a body that always sends `startsOn: undefined` would clear the start date on a title edit.
   */
  static #patch(body) {
    const out = {};
    const carry = ['title', 'kind', 'rentZar', 'depositZar', 'startsOn', 'endsOn', 'offerNote', 'inOrder',
      'propertyId', 'listingId', 'applicationId', 'expiresAt'];
    const snake = {
      rentZar: 'rent_zar', depositZar: 'deposit_zar', startsOn: 'starts_on', endsOn: 'ends_on',
      offerNote: 'offer_note', inOrder: 'in_order', propertyId: 'property_id', listingId: 'listing_id',
      applicationId: 'application_id', expiresAt: 'expires_at',
    };
    for (const key of carry) {
      if (body[key] !== undefined) out[key] = body[key];
      else if (snake[key] && body[snake[key]] !== undefined) out[key] = body[snake[key]];
    }
    return out;
  }

  static #day(value) {
    const d = value ? new Date(value) : null;
    if (!d || Number.isNaN(d.getTime())) return '';
    return `${d.getDate()} ${['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
      'October', 'November', 'December'][d.getMonth()]} ${d.getFullYear()}`;
  }

  /**
   * A refused write goes back the way the request came.
   *
   * JSON gets the platform error contract; a form post gets its page back with the sentence on it. Anything from
   * 500 up is not this desk's story to tell, so it goes to `App.errorHandler()` — which is also what keeps a
   * database outage from being reported as "that rent figure is wrong".
   */
  static async #fail(res, err, htmlFallback) {
    if (err instanceof HttpError && err.status < 500) return htmlFallback(err);
    throw err;
  }
}

/** `encodeURIComponent`, named, because it appears in a dozen redirect strings and `enc` reads better in one. */
const enc = (value) => encodeURIComponent(String(value || ''));

module.exports = { AgreementController };
