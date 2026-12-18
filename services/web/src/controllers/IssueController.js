'use strict';

const Controller = require('./Controller');
const HttpError = require('../core/HttpError');
const RoleGate = require('../middleware/RoleGate');

/**
 * IssueController — the home-page composer that reports a maintenance issue.
 *
 * Two spellings of the same action, matching the apply flow: `createApi` answers
 * fetch() with JSON, `createForm` is the no-JavaScript fallback and redirects with
 * a flash. Both hand off to IssueService, which is the only place that talks to
 * services/provider.
 */
class IssueController extends Controller {
  /** @param {{issueService, config, logger, template, sessionAuth}} deps */
  constructor(deps) {
    super(deps);
    this.issues = deps.issueService;
  }

  /** @returns {Promise<{request: object}>} what provider accepted, for the redirect target. */
  async submit(req, user) {
    return this.issues.create({ user, body: req.body || {}, cookie: this.cookieHeader(req) });
  }

  /** POST /api/issues — public/js/composer.js, the no-file shape of the same report. */
  async createApi(req, res) {
    const user = RoleGate.requireUser(req.user);
    const request = await this.submit(req, user);
    return this.json(res, {
      request,
      status: request.status,
      // The report now has a page of its own — the evidence, the answer, and the box to add to it — so a
      // posted report lands there rather than back on the applications list, where nothing could be said.
      redirect_url: `/issues/${request.id}`,
      thread_url: `/issues/${request.id}`,
    }, 201);
  }

  /**
   * POST /issues — the composer's <form>.
   *
   * One route, two body shapes, chosen by the request rather than by the page: a form that carries files arrives
   * as `multipart/form-data` and is piped (web has no multipart parser, by design), and a urlencoded post — an
   * old cached page, a scripted client, a browser that stripped the enctype — still goes through the field
   * validation in IssueService.create. Both end at the same provider call.
   */
  async createForm(req, res) {
    if (IssueController.isMultipart(req)) return this.createUpload(req, res);
    return this.createUrlencoded(req, res);
  }

  /** The urlencoded face of the composer, kept for a body that carries no files. */
  async createUrlencoded(req, res) {
    try {
      const user = RoleGate.requireUser(req.user);
      const request = await this.submit(req, user);
      req.flash('success', request.unverified
        ? `Issue #${request.id} reported — the maintenance service could not re-check the property just now, so staff will confirm it.`
        : `Issue #${request.id} reported. Your accommodation provider is asked to approve it before a service professional is sent.`);
      return res.redirect(Controller.safeNext(req.body && req.body.next, `/issues/${request.id}`));
    } catch (err) {
      if (IssueController.refusable(err)) {
        req.flash('error', IssueController.flashOf(err));
        return res.redirect(Controller.safeNext(req.body && req.body.next, '/'));
      }
      throw err; // 401 keeps going to RoleGate's login redirect
    }
  }

  /**
   * POST /issues as the browser sends it — `multipart/form-data`, with the photographs and the clip still in
   * the parts the browser built. This is the path every phone takes, because a fetch() JSON body cannot carry
   * a file without web parsing the form first, and web holds no file store (see IssueService.pipe).
   *
   * The redirect target therefore comes from the query string, not the body: the bytes are handed to provider as
   * they arrive and never parsed here, so `?next=` on the form's action is the one field this controller can read.
   */
  async createUpload(req, res) {
    const user = RoleGate.requireUser(req.user);
    const back = Controller.safeNext(req.query.next, '/issues');
    try {
      const out = await this.issues.pipe({
        user, req, path: '/internal/requests', cookie: this.cookieHeader(req),
      });
      const request = out && out.request ? out.request : null;
      if (!request) throw new HttpError(502, 'provider_bad_response', 'The maintenance service replied without a request.');
      req.flash('success', request.context && request.context.tenancy_verified === false
        ? `Issue #${request.id} reported — we could not re-check the property just now, so staff will confirm it.`
        : `Issue #${request.id} reported with ${Number(request.media_count || 0)} file(s). Your accommodation provider is asked to approve it.`);
      return res.redirect(`/issues/${request.id}`);
    } catch (err) {
      if (IssueController.refusable(err)) {
        req.flash('error', IssueController.flashOf(err));
        return res.redirect(back);
      }
      throw err;
    }
  }

  /** GET /issues — this member's own reports, which is how a thread is reached without a bell. */
  async index(req, res) {
    const user = RoleGate.requireUser(req.user);
    const [out, available] = await Promise.all([
      this.issues.reports({ user }),
      this.issues.available(user),
    ]);
    return this.render(req, res, 'issues', {
      title: 'Your maintenance reports — AccoFinder',
      description: 'Every issue you have reported, the files attached to it, and the answers.',
      activeNav: 'issues',
      requests: out.requests,
      composer: available,
    });
  }

  /** GET /issues/:id — the report, its evidence, and the conversation between the three parties. */
  async show(req, res) {
    const user = RoleGate.requireUser(req.user);
    const id = Controller.idParam(req.params.id);
    if (!id) throw HttpError.notFound('There is no such report.');
    const thread = await this.issues.thread({ user, requestId: id });
    const request = thread.request || {};
    return this.render(req, res, 'issue', {
      title: `${request.title || `Report #${thread.request_id}`} — AccoFinder`,
      description: 'Your maintenance report, the photos and clips on it, and the answers from your accommodation provider.',
      activeNav: 'issues',
      thread,
      request,
    });
  }

  /**
   * POST /issues/:id/reply — a reply, optionally with photos or a clip.
   * Multipart is piped; a urlencoded body (no file box filled, no enctype) goes as provider's JSON shape so the
   * two faces of one <form> cannot drift into two different rules.
   */
  async replyForm(req, res) {
    const user = RoleGate.requireUser(req.user);
    const id = Controller.idParam(req.params.id);
    const back = `/issues/${id}`;
    if (!id) throw HttpError.notFound('There is no such report.');
    try {
      const out = IssueController.isMultipart(req)
        ? await this.issues.pipe({ user, req, path: `/internal/requests/${id}/messages`, cookie: this.cookieHeader(req) })
        : await this.issues.reply({
          user, requestId: id, body: (req.body && (req.body.body || req.body.message)) || '', cookie: this.cookieHeader(req),
        });
      const files = (out && out.attachments ? out.attachments.length : 0);
      req.flash('success', files
        ? `Reply sent with ${files} ${files === 1 ? 'file' : 'files'}.`
        : 'Reply sent.');
      return res.redirect(back);
    } catch (err) {
      if (IssueController.refusable(err)) {
        req.flash('error', IssueController.flashOf(err));
        return res.redirect(back);
      }
      throw err;
    }
  }

  /** POST /issues/:id/files/:attachment/delete — take one of my own files back (R6). */
  async deleteFileForm(req, res) {
    const user = RoleGate.requireUser(req.user);
    const id = Controller.idParam(req.params.id);
    const attachment = Controller.idParam(req.params.attachment);
    const back = Controller.safeNext(req.body && req.body.next, `/issues/${id}`);
    if (!id || !attachment) throw HttpError.notFound('There is no such file.');
    try {
      await this.issues.removeAttachment({ user, requestId: id, attachmentId: attachment });
      req.flash('success', 'The file has been removed.');
      return res.redirect(back);
    } catch (err) {
      if (IssueController.refusable(err)) {
        req.flash('error', IssueController.flashOf(err));
        return res.redirect(back);
      }
      throw err;
    }
  }

  /**
   * Is this body one we must not parse? A `multipart/form-data` request reaches the controller untouched —
   * web's two global readers only act on their own content-types — so the stream is still open and pipable.
   */
  static isMultipart(req) {
    return String((req.headers && req.headers['content-type']) || '').toLowerCase().includes('multipart/form-data');
  }

  /**
   * Which refusals a form can print instead of turning into an error page. The four upload answers (422 over
   * a cap, 415 unreadable bytes, 413 too big, 409 the job has closed) plus the two this flow has always
   * returned — 403 not a party, 502 provider down — and 400's per-field validation, which the JSON path
   * already flattened into `details`.
   */
  static refusable(err) {
    if (!(err instanceof HttpError)) return false;
    if (err.status === 401) return false;
    return [400, 403, 404, 409, 413, 415, 422, 502].includes(err.status);
  }

  /** One sentence for the flash bar: the field messages when there are several, else what upstream said. */
  static flashOf(err) {
    if (err.details && typeof err.details === 'object') {
      const flat = Object.values(err.details).filter(Boolean).join(' ');
      if (flat) return flat;
    }
    return err.message || 'That did not go through. Try again.';
  }
}

module.exports = IssueController;
