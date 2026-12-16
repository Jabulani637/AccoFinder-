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

  /** POST /api/issues — public/js/composer.js. */
  async createApi(req, res) {
    const user = RoleGate.requireUser(req.user);
    const request = await this.submit(req, user);
    return this.json(res, {
      request,
      status: request.status,
      redirect_url: '/applications',
    }, 201);
  }

  /** POST /issues — the <form> fallback when fetch() is unavailable. */
  async createForm(req, res) {
    try {
      const user = RoleGate.requireUser(req.user);
      const request = await this.submit(req, user);
      req.flash('success', request.unverified
        ? `Issue #${request.id} reported — the maintenance service could not re-check the property just now, so staff will confirm it.`
        : `Issue #${request.id} reported. Your accommodation provider is asked to approve it before a service professional is sent.`);
      return res.redirect(Controller.safeNext(req.body && req.body.next, '/'));
    } catch (err) {
      if (err instanceof HttpError && err.status === 400) {
        const flat = err.details ? Object.values(err.details).join(' ') : err.message;
        req.flash('error', flat || 'Please fill in the form correctly.');
        return res.redirect(Controller.safeNext(req.body && req.body.next, '/'));
      }
      if (err instanceof HttpError && (err.status === 403 || err.status === 502)) {
        req.flash('error', err.message);
        return res.redirect(Controller.safeNext(req.body && req.body.next, '/'));
      }
      throw err; // 401 keeps going to RoleGate's login redirect
    }
  }
}

module.exports = IssueController;
