'use strict';

const Controller = require('./Controller');
const HttpError = require('../core/HttpError');
const RoleGate = require('../middleware/RoleGate');

/**
 * ApplicationController — "my applications": the seeker's list with status pills,
 * withdrawal (own `pending` rows only), the confirmation page after applying, and
 * the hand-off route into services/chat.
 */
class ApplicationController extends Controller {
  /** @param {{applicationService, conversationService}} deps */
  constructor(deps) {
    super(deps);
    this.applications = deps.applicationService;
    this.conversations = deps.conversationService;
  }

  static id(req) {
    const id = Controller.idParam(req.params.id);
    if (!id) throw HttpError.notFound('That application does not exist.');
    return id;
  }

  async index(req, res) {
    const user = RoleGate.requireUser(req.user);
    const applications = await this.applications.listForUser(user.id);

    return this.render(req, res, 'applications', {
      title: 'Application history — AccoFinder',
      description: 'Every listing you have applied for and where each one stands.',
      activeNav: 'applications',
      applications,
      scripts: ['forms.js'],
    });
  }

  /** GET /api/applications — the same list as the page, as JSON. */
  async listApi(req, res) {
    const user = RoleGate.requireUser(req.user);
    const applications = await this.applications.listForUser(user.id);
    return this.json(res, {
      applications: applications.map((a) => ({
        ...a.toJSON(),
        can_withdraw: a.canWithdraw,
        conversation_url: `/applications/${a.id}/conversation`,
        listing_url: a.listingHref,
      })),
      count: applications.length,
    });
  }

  /** GET /applications/:id — one application, also the post-apply landing page. */
  async show(req, res) {
    const user = RoleGate.requireUser(req.user);
    const application = await this.applications.getOwned(ApplicationController.id(req), user);
    const justApplied = req.query.new === '1';

    return this.render(req, res, 'apply-success', {
      title: justApplied ? 'Application sent — AccoFinder' : `Track application — AccoFinder`,
      activeNav: 'applications',
      application,
      justApplied,
      chatUrl: this.config.chatPublicUrl,
      scripts: ['forms.js'],
    });
  }

  /** POST /api/applications/:id/withdraw (fetch). Ownership is the gate. */
  async withdrawApi(req, res) {
    const user = RoleGate.requireUser(req.user);
    const application = await this.applications.withdraw(ApplicationController.id(req), user);
    return this.json(res, {
      ok: true,
      application: application.toJSON(),
      status: application.status,
      redirect_url: '/applications',
    });
  }

  /** POST /applications/:id/withdraw (no-JS fallback). */
  async withdrawForm(req, res) {
    const user = req.user;
    try {
      await this.applications.withdraw(ApplicationController.id(req), user);
      req.flash('success', 'Application withdrawn.');
    } catch (err) {
      if (err instanceof HttpError && err.status === 409) {
        req.flash('error', err.message);
      } else if (err instanceof HttpError && (err.status === 403 || err.status === 404)) {
        req.flash('error', err.message);
      } else {
        throw err;
      }
    }
    return res.redirect('/applications');
  }

  /**
   * POST /applications/:id/confirm — "yes, I am moving in".
   *
   * The same two faces withdraw has, because the same member reaches it the same way: a button on a card,
   * with or without JavaScript. It redirects to the application rather than to /community so the confirmation
   * is seen to have landed where it was pressed; the community page answers for itself when opened.
   */
  async confirmForm(req, res) {
    const user = RoleGate.requireUser(req.user);
    let application;
    try {
      ({ application } = await this.applications.confirm(ApplicationController.id(req), user));
      req.flash('success', application.isConfirmed
        ? 'Confirmed — you are on the residents list for this home.'
        : 'That acceptance was already confirmed.');
    } catch (err) {
      if (err instanceof HttpError && (err.status === 403 || err.status === 404 || err.status === 409)) {
        req.flash('error', err.message);
      } else {
        throw err;
      }
    }
    return res.redirect(`/applications/${ApplicationController.id(req)}`);
  }

  /** POST /api/applications/:id/confirm (fetch). Same rule, JSON answer. */
  async confirmApi(req, res) {
    const user = RoleGate.requireUser(req.user);
    const { application, confirmed } = await this.applications.confirm(ApplicationController.id(req), user);
    return this.json(res, {
      ok: true,
      confirmed,
      application: application.toJSON(),
      community_url: '/community',
      redirect_url: `/applications/${application.id}`,
    });
  }

  /** GET /applications/:id/conversation — ensure the pair, then 302 to chat. */
  async conversation(req, res) {
    const user = RoleGate.requireUser(req.user);
    const conversation = await this.conversations.openForApplication({
      applicationId: ApplicationController.id(req),
      user,
      req,
    });
    if (!conversation.isOpenable) {
      throw new HttpError(502, 'chat_bad_response', 'Chat service replied without a conversation id.');
    }
    return res.redirect(302, this.conversations.conversationUrl(conversation));
  }
}

module.exports = ApplicationController;
