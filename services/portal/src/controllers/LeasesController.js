'use strict';
const { Controller } = require('./Controller');
const { HttpError } = require('../core/HttpError');
const { Logger } = require('../core/Logger');

/**
 * LeasesController — the host's own signing desk, on the host's own console.
 *
 * Routes (all behind the landlord gate; see `Portal.js#registerRoutes`):
 *   GET   /leases                                  the file (?status=&q=)
 *   GET   /leases/new                              raise a document
 *   GET   /leases/:id                              the desk — paper, parties, boxes, readiness, history
 *   GET   /api/leases/:id/source.pdf               the unsigned paper, for the desk's page images
 *   GET   /api/leases/:id/executed.pdf             the signed document of record
 *   POST  /leases                                  create
 *   POST  /leases/:id/{document,generate,details,party,send,remind,void,delete}   the no-JS half of each write
 *   POST  /leases/:id/party/:signerId/link         mint a link and print it into this response
 *   ANY   /api/leases…                             the JSON surface the shared desk script drives
 *
 * ## There is no lease logic in this file
 *
 * That is the design, not an omission. Which box may be placed after sending, who may void a document, when a link
 * expires, what a completed lease's certificate contains — every one of those is a rule about the signing state
 * machine, and the machine lives in `services/ops` (`docs/ops-lease-signing.md` §5). A second implementation here
 * would be a second authority, and the day they disagreed the host would get a desk that says one thing and a
 * signature ceremony that does another. So this class does three things and nothing else: it proves *who* is
 * asking (portal's session), it asks ops on their behalf (`LeaseDeskService`, over `X-Internal-Token` +
 * `X-Acting-User`), and it turns the answer into a page or a redirect. `AgreementService.mayWorkDesk` is still the
 * thing that decides whether this person may touch this document; ops refuses a caller whose scope does not hold
 * the row, and this service has no route that could talk it out of that.
 *
 * ## Why the markup is not here either
 *
 * `shared/ui/views/leases/` renders both desks, and the three locals that differ between them — `deskBase`,
 * `deskApi`, `verifyUrl` — are the whole of this console's identity to the view (`#surface`). That is what lets a
 * host see the same table, the same readiness list and the same box geometry in both chromes without a copy of the
 * page to keep in step.
 *
 * ## A write ends in a redirect, and carries the sentence
 *
 * Portal's house rule for a form post is flash + redirect, and `Controller.done` implements it. This desk does not
 * use it, for one reason: the desk page reads `?notice=` / `?error=` / `?added=` / `?sent=1` out of its own query
 * (a contract with ops' console, which shares the view), and a flash cookie would land the message on whichever
 * page rendered next. Same redirect vocabulary as the console that owns the row, so a host who uses both desks sees
 * the same page behave the same way.
 */
class LeasesController extends Controller {
  /**
   * The JSON surface, in ops' words: `/agreements` plus one tail.
   *
   * Listed rather than matched by a wildcard because the route table *is* the permission: a path that is not here
   * cannot be proxied, and a path that is here has already been given numeric-id regexes by the registration loop in
   * `Portal.js`. Ops keeps its own mount of the same surface as one table for the same reason
   * (`services/ops/src/core/Router.js` `deskSurface`) — two lists is how a desk ends up with a portal half that
   * cannot place a signature box.
   *
   * `[verb, tail, opts]`. `stream` means the body is the browser's own multipart bytes, which nothing here may
   * read; `pdf` means the answer is bytes rather than JSON and the route is mounted under the page guard instead.
   */
  static JSON_SURFACE = [
    ['get', '', {}],
    ['get', '/meta', {}],
    ['get', '/:id(\\d+)', {}],
    ['post', '', {}],
    ['post', '/:id(\\d+)/document', { stream: true }],
    ['post', '/:id(\\d+)/generate', {}],
    ['post', '/:id(\\d+)/details', {}],
    ['post', '/:id(\\d+)/party', {}],
    ['post', '/:id(\\d+)/party/:signerId(\\d+)', {}],
    ['post', '/:id(\\d+)/party/:signerId(\\d+)/remove', {}],
    ['post', '/:id(\\d+)/party/:signerId(\\d+)/move', {}],
    ['post', '/:id(\\d+)/party/:signerId(\\d+)/link', {}],
    ['post', '/:id(\\d+)/field', {}],
    ['post', '/:id(\\d+)/field/:fieldId(\\d+)/move', {}],
    ['post', '/:id(\\d+)/field/:fieldId(\\d+)/remove', {}],
    ['post', '/:id(\\d+)/fields/clear', {}],
    ['post', '/:id(\\d+)/auto', {}],
    ['post', '/:id(\\d+)/send', {}],
    ['post', '/:id(\\d+)/remind', {}],
    ['post', '/:id(\\d+)/void', {}],
    ['post', '/:id(\\d+)/copy-link', {}],
    ['post', '/:id(\\d+)/delete', {}],
  ];

  /** Where the JSON surface is mounted. One string, because `#sub` and `Portal.js` must agree about it exactly. */
  static API_MOUNT = '/api/leases';

  /** @param {{config, leases: import('../services/LeaseDeskService').LeaseDeskService, propertyService}} deps */
  constructor(deps = {}) {
    super(deps);
    this.leases = deps.leases;
    this.propertyService = deps.propertyService || null;
    this.config = deps.config;
  }

  /* --------------------------------------------------------------------- helpers */

  /**
   * What this console has to tell the shared views beyond the data: where its routes are, and the three files the
   * desk loads. The mirror of ops' `AgreementController.#surface`, and the only line in this build that says
   * `/leases` instead of `/agreements`.
   *
   * `verifyUrl` is the one that cannot be a portal path. The public certificate register lives on the signing
   * console (`/verify?code=`), and a host on this desk who clicks "check the certificate" is asking a question
   * about a document this service does not hold — so the link goes to ops' own web origin, the same way the
   * sidebar's "Operations desk" tile does. It is absolute because a link on a page cannot be pointed at a loopback
   * address, which is why `urls.opsApi` and `urls.opsWeb` are a pair.
   *
   * The script and the sheet hang off `/static`, which is `shared/ui` mounted by `core/App.js` — the same bytes
   * ops serves, from a directory both services read, so the desk cannot be two different pieces of JavaScript.
   */
  #surface() {
    return {
      pdfjsBase: '/static/signing/pdfjs',
      deskScript: '/static/signing/signing.js',
      extraStyles: ['/static/signing/signing.css'],
      deskBase: '/leases',
      deskApi: `${LeasesController.API_MOUNT}`,
      verifyUrl: `${String((this.config.urls && this.config.urls.opsWeb) || '').replace(/\/+$/, '')}/verify`,
    };
  }

  /** A route param that must be a positive integer; a desk URL never carries anything else. */
  #id(req) {
    return Number.parseInt(req.params.id, 10) || 0;
  }

  static #word(raw, max = 80) {
    return String(raw || '').trim().slice(0, max);
  }

  /** The list page's own filters, so a redirect from a write lands where the host was working. */
  #filters(req) {
    const asked = LeasesController.#word(req.query.status, 20).toLowerCase();
    return {
      status: ['all', 'draft', 'in_review', 'sent', 'completed', 'void', 'expired'].includes(asked) ? asked : 'all',
      q: LeasesController.#word(req.query.q, 80),
    };
  }

  /**
   * `/api/leases/7/field` becomes ops' `/agreements/7/field`.
   *
   * The prefix is checked rather than assumed: a handler registered by a loop is only as safe as the paths it can
   * be reached on, and this makes a mis-registered route refuse instead of forwarding a path built from a request
   * this service does not recognise.
   */
  #sub(req) {
    const mount = LeasesController.API_MOUNT;
    const path = String(req.path || '');
    if (path !== mount && !path.startsWith(`${mount}/`)) {
      throw HttpError.badRequest('This handler only serves the lease desk API');
    }
    const tail = path.slice(mount.length);
    return `/agreements${tail}`;
  }

  /**
   * The host's buildings, from this service's own table.
   *
   * Not read from ops. `listings.property` is portal's schema (CONTRACTS §8.1: no other service's SQL), ops
   * resolves the same rows for the same `landlord_id`, and the ids therefore mean the same thing on both desks —
   * which is what lets `AgreementService.#property` accept one it was handed here. A failure to read the portfolio
   * degrades to an empty picker with the view's own "pick the property on the desk instead" line rather than losing
   * a page the host came to for something else.
   */
  async #properties(landlordId) {
    if (!this.propertyService) return [];
    try {
      return await this.propertyService.selectOptions(landlordId);
    } catch (err) {
      Logger.warn(`lease desk property picker failed: ${err.message}`);
      return [];
    }
  }

  /**
   * Per-status counts for the filter chips.
   *
   * The arithmetic is ops' `AgreementController.#tally` — three lines over the rows already read, no sixth query —
   * repeated here because it is a private static of a class in another service and importing it across a schema
   * boundary would be worse than four duplicated lines. If it ever grows a rule, the rule belongs in ops' payload.
   */
  static #tally(rows) {
    const out = { all: rows.length };
    for (const row of rows) out[row.status] = (out[row.status] || 0) + 1;
    return out;
  }

  /**
   * A refused write goes back the way it came, with the sentence.
   *
   * Below 500 the refusal is about the document ("only an untouched draft can be deleted"), so the host is put back
   * where they were working and told why. At 500 and above it is about the platform, and the error page is the
   * honest answer — a desk that reports "the signing service is down" as a validation note would send a host
   * editing the title again instead of coming back in five minutes.
   */
  #fail(res, err, backTo) {
    if (err instanceof HttpError && err.status < 500) return backTo(err.message);
    throw err;
  }

  /** `?notice=` / `?error=` on a desk URL, with every value encoded once. */
  #deskUrl(req, id, params) {
    const q = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null || value === '') continue;
      q.set(key, String(value));
    }
    const tail = q.toString();
    return `/leases/${id}${tail ? `?${tail}` : ''}`;
  }

  /**
   * The desk's one render, shared by the page and by the write that has to answer with the page.
   *
   * `events` is read for the page — a host about to void a lease is asking what has already happened to it — and
   * each line is labelled here rather than in the view, because `EVENT_LABELS` is ops' vocabulary and the payload's
   * `kind_label` is the same word the console prints. `signer_name` is resolved against the parties on this same
   * page: a removed party still has rows in the trail, and "a removed party" is the truth where a blank is a bug.
   */
  async #desk(req, res, { extra = {}, notice = '', error = '' } = {}) {
    const me = this.user(req);
    const id = this.#id(req);
    const [payload, meta] = await Promise.all([
      this.leases.detail(me.id, id, { events: true, req }),
      this.leases.meta(me.id),
    ]);
    if (payload.unavailable) {
      throw HttpError.upstream(`The signing service is not answering, so this document cannot be shown: ${payload.problem}`);
    }
    const parties = payload.parties || [];
    const events = (payload.events || []).map((ev) => ({
      ...ev,
      kind_label: (meta.eventLabels || {})[ev.kind] || String(ev.kind).replace(/_/g, ' '),
      signer_name: ev.signer_id
        ? ((parties.find((p) => Number(p.id) === Number(ev.signer_id)) || {}).full_name || 'a removed party')
        : null,
    }));
    const wanted = Number(req.query.link) || 0;
    return res.render('leases/desk', {
      title: (payload.agreement && payload.agreement.title) || 'Signing desk',
      ...payload,
      events,
      parties,
      links: wanted ? events.filter((ev) => Number(ev.signer_id) === wanted && ev.kind === 'invited')
        .map(() => ({ signerId: wanted })) : [],
      fieldKindHelp: meta.fieldKindHelp || {},
      ...meta,
      ...this.#surface(),
      // The view reads `revealed.url` on every render, and the token exists only on the response that minted it.
      // Named here rather than left undefined because `#desk` is also the ordinary page load: an undefined local is
      // a 500 on the desk, and ops' own render declares the same default for the same reason.
      revealed: null,
      ...extra,
      justAdded: Number(req.query.added) || 0,
      justSent: req.query.sent === '1',
      justGenerated: req.query.generated === '1',
      askGenerate: req.query.next === 'generate',
      // Portal's own portfolio, which is what the view's property selects are built from (see `#properties`).
      scope: { properties: await this.#properties(me.id), property: null },
      active: 'leases',
      notice,
      error,
    });
  }

  /* ---------------------------------------------------------------------- pages */

  /** GET /leases — every document this host's desk can reach. */
  index = async (req, res) => {
    const me = this.user(req);
    const { status, q } = this.#filters(req);
    const [out, meta] = await Promise.all([
      this.leases.list(me.id, { status, q, property: Number(req.query.property) || 0, req }),
      this.leases.meta(me.id),
    ]);
    const rows = out.agreements;
    return res.render('leases/list', {
      title: 'Lease signing',
      agreements: rows,
      status,
      statuses: ['all', ...(meta.statuses || [])],
      q,
      counts: LeasesController.#tally(rows),
      ...meta,
      ...this.#surface(),
      // One band, one cause. `leases/list.ejs` prints `error` as a refusal and there is no `unavailable` local in
      // a view two consoles share, so an outage is stated in the slot the page already has for a problem.
      error: out.unavailable
        ? `The signing service is not reachable right now (${out.problem}). Your documents are safe; this is the desk, `
          + 'not the file.'
        : LeasesController.#word(req.query.error, 240),
      notice: LeasesController.#word(req.query.notice, 240),
      active: 'leases',
    });
  };

  /**
   * GET /leases/new — the form that opens a document.
   *
   * A refused create() comes back here with what was typed still on it, carried in the query for the same reason
   * ops carries it: a 303 has no body to render, and this form is short enough that re-typing a rent figure is not
   * the punishment the host deserves for a blank title.
   */
  newForm = async (req, res) => {
    const me = this.user(req);
    const [meta, properties] = await Promise.all([
      this.leases.meta(me.id),
      this.#properties(me.id),
    ]);
    const asked = Number(req.query.property) || 0;
    const property = properties.find((p) => Number(p.id) === asked) || null;
    return res.render('leases/new', {
      title: 'New document for signing',
      properties,
      property,
      origin: req.query.origin === 'upload' ? 'upload' : 'template',
      form: {
        title: String(req.query.title || (property ? `Lease — ${property.name || property.address}` : 'Lease')),
        kind: String(req.query.kind || 'lease'),
        propertyId: asked,
        listingId: Number(req.query.listing) || 0,
        applicationId: Number(req.query.application) || 0,
        rentZar: req.query.rent || '',
        depositZar: req.query.deposit || '',
        startsOn: req.query.starts || '',
        endsOn: req.query.ends || '',
      },
      ...meta,
      ...this.#surface(),
      error: LeasesController.#word(req.query.error, 240),
      active: 'leases',
    });
  };

  /** GET /leases/:id — the desk. */
  show = async (req, res) => this.#desk(req, res, {
    notice: LeasesController.#word(req.query.notice, 240),
    error: LeasesController.#word(req.query.error, 240),
  });

  /* ------------------------------------------------------------------ byte reads */

  /**
   * GET /api/leases/:id/source.pdf — the unsigned paper, inline.
   *
   * Mounted under the page guard, not the API guard, and the path is `/api` only because the shared view builds it
   * from `deskApi`. The difference matters on a Tuesday: pdf.js asks for these bytes with a `fetch`, and a host
   * whose session went stale would otherwise be handed a JSON-shaped refusal to render as a page image. Here they
   * get the login redirect the rest of the console gives them.
   *
   * Offered `inline` with no attachment hint, exactly as ops offers it: a draft that can be downloaded and
   * re-uploaded somewhere else is a lease signed twice.
   */
  sourcePdf = async (req, res) => {
    const me = this.user(req);
    const out = await this.leases.bytes(me.id, this.#id(req), 'source', req);
    LeasesController.#pdfHeaders(res, out, 'inline');
    return res.status(200).send(out.buffer);
  };

  /** GET /api/leases/:id/executed.pdf — the document of record, as a download. */
  executedPdf = async (req, res) => {
    const me = this.user(req);
    const out = await this.leases.bytes(me.id, this.#id(req), 'executed', req);
    LeasesController.#pdfHeaders(res, out, 'attachment');
    return res.status(200).send(out.buffer);
  };

  /**
   * The headers a PDF needs, with the name kept and the word chosen here.
   *
   * ops already names the file in RFC 5987 form ("Lease — 12 Scott Street.pdf", non-ASCII intact) and that name is
   * worth carrying: it is the one the host typed. What is *not* copied is the disposition word. Ops offers the
   * source `inline` because its own desk rasterises it, and the executed file as an `attachment` because its own
   * page is a download — but this service's routes are built from `deskApi` by a view that says nothing about
   * either, so the word comes from the route portal was asked for and the name comes from the peer.
   *
   * The pair that a proxy is most likely to lose and a viewer most sensitive to is re-asserted either way: a cached
   * `application/octet-stream` answer from an earlier route makes pdf.js render a blank page, and a sniffed PDF
   * becomes a clickable one.
   */
  static #pdfHeaders(res, out, disposition) {
    const given = String(out.disposition || '');
    // The whole parameter, name included. `filename*=UTF-8''…` is the RFC 5987 form ops sends and the only one a
    // browser reads an em dash from, so copying just its value would emit a header that names nothing at all. When
    // both forms are present the starred one is picked, which is the precedence RFC 6266 asks for.
    const named = given.match(/filename\*\s*=\s*[^;]+/i) || given.match(/filename\s*=\s*[^;]+/i);
    const word = /^attachment/i.test(disposition) ? 'attachment' : 'inline';
    res.setHeader('Content-Disposition', `${word}${named ? `; ${named[0].trim()}` : ''}`);
    res.setHeader('Content-Type', /^application\/pdf/i.test(out.contentType) ? 'application/pdf' : out.contentType);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }

  /* ------------------------------------------------------------------ HTML writes */

  /**
   * POST /leases — open a document.
   *
   * The form's field names are ops' create form's (`title`, `kind`, `origin`, `property_id`, `rent_zar`, …), and
   * they are mapped rather than forwarded because the peer's JSON surface is spelled in camelCase. A host sent to
   * ops' page routes instead would land on a console they never signed into, with a session cookie this service
   * does not hold.
   */
  create = async (req, res) => {
    const me = this.user(req);
    const body = req.body || {};
    const form = {
      title: LeasesController.#word(body.title, 160),
      kind: LeasesController.#word(body.kind, 20) || 'lease',
      origin: body.origin === 'upload' ? 'upload' : 'template',
      property_id: Number(body.property_id) || 0,
      listing_id: Number(body.listing_id) || 0,
      application_id: Number(body.application_id) || 0,
      rent_zar: body.rent_zar,
      deposit_zar: body.deposit_zar,
      starts_on: body.starts_on,
      ends_on: body.ends_on,
      offer_note: body.offer_note,
      in_order: body.in_order === undefined ? undefined : (body.in_order === 'on' || body.in_order === 'true'),
    };
    const backToNew = (message) => {
      const q = new URLSearchParams();
      for (const [key, value] of Object.entries({
        title: form.title, kind: form.kind, origin: form.origin, property: form.property_id,
        rent: form.rent_zar, deposit: form.deposit_zar, starts: form.starts_on, ends: form.ends_on,
        error: message,
      })) {
        if (value === undefined || value === null || value === '') continue;
        q.set(key, String(value));
      }
      return res.redirect(303, `/leases/new?${q}`);
    };
    try {
      const out = await this.leases.create(me.id, form, req);
      const row = out.agreement || out;
      // A template-origin host has one job left before the paper exists, so the desk is told to put that button in
      // front of them. It is not an auto-submit: a document that appeared on its own leaves nobody able to say
      // which click made it.
      const next = form.origin === 'template' ? { next: 'generate' } : {};
      return res.redirect(303, this.#deskUrl(req, row.id, next));
    } catch (err) {
      return this.#fail(res, err, backToNew);
    }
  };

  /** POST /leases/:id/document — the uploaded scan, streamed through without being read here. */
  upload = async (req, res) => {
    const me = this.user(req);
    const id = this.#id(req);
    try {
      const out = await this.leases.upload(me.id, id, req);
      const row = out.agreement || out;
      return res.redirect(303, this.#deskUrl(req, id, {
        notice: `${row.page_count != null ? row.page_count : '?'} page(s) attached. `
          + 'Place the boxes where your paper wants a signature.',
      }));
    } catch (err) {
      return this.#fail(res, err, (m) => res.redirect(303, this.#deskUrl(req, id, { error: m })));
    }
  };

  /** POST /leases/:id/generate — the built-in South African lease. */
  generate = async (req, res) => {
    const me = this.user(req);
    const id = this.#id(req);
    try {
      const out = await this.leases.generate(me.id, id, req);
      return res.redirect(303, this.#deskUrl(req, id, {
        generated: '1',
        notice: `${out.fileName || 'The lease'} generated — ${out.pages} page(s)`
          + (out.placed ? `, ${out.placed} signature box(es) placed on the last page.` : '. Add the parties and place again.'),
      }));
    } catch (err) {
      return this.#fail(res, err, (m) => res.redirect(303, this.#deskUrl(req, id, { error: m })));
    }
  };

  /** POST /leases/:id/details — the commercial facts, which stay editable after sending by design. */
  details = async (req, res) => {
    const me = this.user(req);
    const id = this.#id(req);
    const body = req.body || {};
    const patch = {
      title: LeasesController.#word(body.title, 160),
      kind: body.kind ? LeasesController.#word(body.kind, 20) : undefined,
      rentZar: body.rent_zar,
      depositZar: body.deposit_zar,
      startsOn: body.starts_on,
      endsOn: body.ends_on,
      offerNote: body.offer_note,
      inOrder: body.in_order === undefined ? undefined : (body.in_order === 'on' || body.in_order === 'true'),
    };
    if (body.property_id !== undefined) patch.propertyId = Number(body.property_id) || 0;
    try {
      const out = await this.leases.details(me.id, id, patch, req);
      const row = out.agreement || out;
      return res.redirect(303, this.#deskUrl(req, row.id || id, { notice: 'Details saved.' }));
    } catch (err) {
      return this.#fail(res, err, (m) => res.redirect(303, this.#deskUrl(req, id, { error: m })));
    }
  };

  /** POST /leases/:id/party — add a signer. The link is minted on the desk, never here. */
  addParty = async (req, res) => {
    const me = this.user(req);
    const id = this.#id(req);
    const body = req.body || {};
    try {
      const out = await this.leases.addParty(me.id, id, {
        fullName: body.full_name, email: body.email, phone: body.phone,
        role: body.role, idNumber: body.id_number,
      }, req);
      // `added` is a row id, not a token: the desk highlights the party and offers to mint the link. A 48-hex token
      // in a query string ends up in an access log, a browser history and a screenshot, and this one opens a lease.
      return res.redirect(303, this.#deskUrl(req, id, { added: (out.signer || {}).id || 0 }));
    } catch (err) {
      return this.#fail(res, err, (m) => res.redirect(303, this.#deskUrl(req, id, { error: m })));
    }
  };

  /** POST /leases/:id/party/:signerId/remove */
  removeParty = async (req, res) => {
    const me = this.user(req);
    const id = this.#id(req);
    const signerId = Number.parseInt(req.params.signerId, 10) || 0;
    try {
      const out = await this.leases.removeParty(me.id, id, signerId, req);
      return res.redirect(303, this.#deskUrl(req, id, {
        notice: (out && out.message) || 'That party has been removed from the document.',
      }));
    } catch (err) {
      return this.#fail(res, err, (m) => res.redirect(303, this.#deskUrl(req, id, { error: m })));
    }
  };

  /**
   * POST /leases/:id/party/:signerId/link — mint a link and print it, once.
   *
   * This is the no-JS half of the desk script's JSON button, and it answers with the whole desk rather than a
   * redirect because the token exists only in this response. A 303 would drop it, and a query parameter would put
   * it somewhere it can be read back later — which is precisely what a digest-stored credential cannot be allowed
   * to do. Issuing another link burns this one.
   */
  partyLink = async (req, res) => {
    const me = this.user(req);
    const id = this.#id(req);
    const signerId = Number.parseInt(req.params.signerId, 10) || 0;
    try {
      const out = await this.leases.rotateLink(me.id, id, signerId, req);
      const signer = out.signer || {};
      return this.#desk(req, res, {
        extra: { revealed: { signerId: signer.id || signerId, name: signer.full_name || 'this party', url: out.url } },
        notice: 'A fresh link was issued. The previous one no longer opens.',
      });
    } catch (err) {
      return this.#fail(res, err, (m) => res.redirect(303, this.#deskUrl(req, id, { error: m })));
    }
  };

  /** POST /leases/:id/send — freeze the layout and dispatch. */
  send = async (req, res) => {
    const me = this.user(req);
    const id = this.#id(req);
    try {
      const out = await this.leases.sendForSignature(me.id, id, req);
      const links = out.links || [];
      const emailed = links.filter((l) => l.notified).length;
      const expires = out.expiresAt ? String(out.expiresAt).slice(0, 10) : '';
      return res.redirect(303, this.#deskUrl(req, id, {
        sent: '1',
        notice: `Sent to ${links.length} signer(s); ${emailed} were notified by AccoFinder and `
          + `${links.length - emailed} need the link copied to them.`
          + (expires ? ` Links expire ${expires}.` : ''),
      }));
    } catch (err) {
      return this.#fail(res, err, (m) => res.redirect(303, this.#deskUrl(req, id, { error: m })));
    }
  };

  /** POST /leases/:id/remind — burn every open link and issue new ones. */
  remind = async (req, res) => {
    const me = this.user(req);
    const id = this.#id(req);
    const signerId = Number((req.body || {}).signer_id) || 0;
    try {
      const out = await this.leases.remind(me.id, id, signerId, req);
      return res.redirect(303, this.#deskUrl(req, id, {
        notice: out.reminded
          ? `${out.reminded} new link(s) issued. The previous ones no longer open.`
          : 'Nobody is outstanding, so there was nothing to chase.',
      }));
    } catch (err) {
      return this.#fail(res, err, (m) => res.redirect(303, this.#deskUrl(req, id, { error: m })));
    }
  };

  /** POST /leases/:id/void — a reason is required, and it is the whole point of the button. */
  voidDocument = async (req, res) => {
    const me = this.user(req);
    const id = this.#id(req);
    try {
      await this.leases.voidDocument(me.id, id, LeasesController.#word((req.body || {}).note, 400), req);
      return res.redirect(303, this.#deskUrl(req, id, { notice: 'Voided. The document and its history are kept.' }));
    } catch (err) {
      return this.#fail(res, err, (m) => res.redirect(303, this.#deskUrl(req, id, { error: m })));
    }
  };

  /**
   * POST /leases/:id/delete — only ever an untouched draft.
   *
   * The confirmation lives in the view's `onsubmit`, and ops refuses anything that was sent whatever this page
   * says, so a forged post cannot erase a signed lease. Not a `sensitiveForm`: the rule that decides is the state
   * machine on the row, in the service that holds it, and ops' own delete route is an ordinary scoped write —
   * holding the host to a second factor here would make one document need different proof on two consoles.
   */
  discard = async (req, res) => {
    const me = this.user(req);
    const id = this.#id(req);
    const { status, q } = this.#filters(req);
    try {
      const out = await this.leases.discard(me.id, id, req);
      const back = new URLSearchParams();
      if (status !== 'all') back.set('status', status);
      if (q) back.set('q', q);
      back.set('notice', `Draft ${out.ref || id} deleted.`);
      return res.redirect(303, `/leases?${back}`);
    } catch (err) {
      return this.#fail(res, err, (m) => res.redirect(303, this.#deskUrl(req, id, { error: m })));
    }
  };

  /* ------------------------------------------------------------------- JSON writes */

  /**
   * The desk script's half of every write, and the bytes of the paper.
   *
   * One handler for the whole surface, because every branch of it is the same three steps: name the actor from
   * portal's own session, ask ops, answer with what ops said. The route table in `Portal.js` is what bounds which
   * paths reach here, and `#sub` re-checks the mount so a route registered outside that table cannot turn this into
   * a general proxy into another service's internal API — which, with `X-Internal-Token` attached, is the one thing
   * a desk handler must never become.
   *
   * The body is forwarded as the browser sent it. Field names are ops' (`signer_id`, `preset`, `fontSize`), and a
   * translation layer here would be a second contract to keep in step with a service that already validates every
   * one of those fields against the row it is writing.
   */
  proxy = async (req, res) => {
    const me = this.user(req);
    const sub = this.#sub(req);
    const id = this.#id(req);
    if (req.method === 'GET') {
      if (/:source|source\.pdf$/.test(sub)) return this.sourcePdf(req, res);
      if (/executed\.pdf$/.test(sub)) return this.executedPdf(req, res);
      if (/^\/agreements\/\d+$/.test(sub)) return this.#jsonShow(req, res, me, id);
      if (sub === '/agreements/meta') return this.#jsonMeta(req, res, me);
      return this.#jsonList(req, res, me);
    }
    if (/\/document$/.test(sub)) {
      const out = await this.leases.upload(me.id, id, req);
      return res.status(200).json({ ok: true, agreement: out.agreement || out });
    }
    const out = await this.leases.pass(req.method, sub, { actor: me.id, body: req.body || {}, req });
    return res.status(out.status >= 200 && out.status < 600 ? out.status : 502).json(out.body);
  };

  /**
   * GET /api/leases — the file as data.
   *
   * Through `pass` rather than the throwing face: the desk script reads `res.ok` and one sentence, and a peer that
   * is not answering should read to it exactly as a peer that refused would.
   */
  async #jsonList(req, res, me) {
    const { status, q } = this.#filters(req);
    const params = new URLSearchParams({ limit: '80' });
    if (status !== 'all') params.set('status', status);
    if (q) params.set('q', q);
    const out = await this.leases.pass('GET', `/agreements?${params}`, { actor: me.id, req });
    return res.status(out.status).json(out.body);
  }

  /** GET /api/leases/meta — the vocabularies, from the same cache the pages render from. */
  async #jsonMeta(req, res, me) {
    try {
      return res.status(200).json({ ok: true, ...(await this.leases.meta(me.id)) });
    } catch (err) {
      return LeasesController.#jsonFail(res, err);
    }
  }

  /** GET /api/leases/:id — the desk payload, trimmed by ops and untouched here. */
  async #jsonShow(req, res, me, id) {
    const events = req.query.events === '1';
    const out = await this.leases.pass('GET', `/agreements/${id}${events ? '?events=1' : ''}`, { actor: me.id, req });
    return res.status(out.status).json(out.body);
  }

  /** An error of portal's own, in the envelope the desk script already knows how to read. */
  static #jsonFail(res, err) {
    const status = err instanceof HttpError ? err.status : 500;
    const code = err instanceof HttpError ? err.code : 'server_error';
    return res.status(status).json({ error: { code, message: err.message || 'Something went wrong on our side' } });
  }
}

module.exports = { LeasesController };
