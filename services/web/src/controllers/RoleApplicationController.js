'use strict';

const Controller = require('./Controller');
const DeskApplication = require('../models/DeskApplication');
const RoleGate = require('../middleware/RoleGate');
const HttpError = require('../core/HttpError');

/**
 * RoleApplicationController — "become a host" and "become a service provider" on the mart (§5, §6).
 *
 * Three surfaces per desk, in the house style:
 *  - `hostPage` / `providerPage`   GET  /become-host, /become-provider      the form, reopened where it was left
 *  - `submitApi`                   POST /api/desk-applications/:kind        the fetch() path
 *  - `submitForm`                  POST /become-host, /become-provider      the same form with no scripting
 *
 * The submission is a byte pipe, and that is the interesting decision. A title deed is uploaded by a person
 * standing in a hallway photographing it, and the file has to end up on the service that keeps it. Parsing
 * multipart here would mean this service holding a copy of a member's document — which POPIA says it must not
 * do, and which would need a file store, a prune job and a second set of eyes on retention. So the request
 * body is forwarded untouched, boundary and all, and www never learns what the file contained. It learns the
 * filename and the size, because account's reply says so.
 *
 * The rules are not here either: `models/DeskApplication.js` draws the form, and
 * `services/account/src/Models/RoleApplication.php` decides whether it is acceptable.
 */
class RoleApplicationController extends Controller {
  /** @param {{roleApplicationService, config, logger, template, sessionAuth, urls}} deps */
  constructor(deps) {
    super(deps);
    this.desks = deps.roleApplicationService;
    if (!this.desks) throw new Error('RoleApplicationController needs a roleApplicationService');
  }

  static COPY = {
    host: {
      view: 'become-desk',
      path: '/become-host',
      title: 'Become an accommodation provider',
      description: 'Apply to list a place on AccoFinder. We check who you are and that you may let the property.',
      heading: 'Tell us about yourself and the place',
      blurb: 'AccoFinder is a small platform with a real person on the review end. Two things are asked for: an identity number, and one document that shows you may let the place. Approval is once per account — the listing itself is reviewed separately when you publish it.',
      privacy: 'The document is stored by the account service, not on this site, and is shown only to the reviewer comparing it against your name.',
      success: 'Your application is with us. A decision usually lands within %SLA%, and we email you either way.',
      draft: 'Saved. Nothing has been sent yet; come back to finish it whenever you like.',
      granted: 'You are approved: the hosting portal is open.',
    },
    provider: {
      view: 'become-desk',
      path: '/become-provider',
      title: 'Become a service provider',
      description: 'Apply to do maintenance work at AccoFinder properties. Hosts invite you from the trades you list.',
      heading: 'Tell us what you do and where',
      blurb: 'A host invites a provider by trade and by area, so the two that matter most are the list of what you actually do and the places you travel to. Work is contracted between you and the host; AccoFinder records the invitation and the job.',
      privacy: 'Your ID number is sealed when it arrives and reviewers see only its length and last four digits.',
      success: 'Your application is with us. Hosts are shown providers once a reviewer has confirmed them.',
      draft: 'Saved as a draft. Nothing has been sent yet.',
      granted: 'You are approved: your provider desk is open.',
    },
  };

  async hostPage(req, res) { return this.page(req, res, 'host'); }

  async providerPage(req, res) { return this.page(req, res, 'provider'); }

  /**
   * GET /desk-applications — both desks, one screen.
   *
   * This is the page a member reaches from the navbar and from an email, and it is deliberately not two
   * forms: the question is "where do I stand", and half the people asking it have an application on one side
   * and nothing on the other.
   */
  async statusPage(req, res) {
    const user = RoleGate.requireUser(req.user);
    const cookie = this.cookieHeader(req);
    const { available, applications } = await this.desks.state(user, cookie);

    return this.render(req, res, 'desk-applications', {
      title: 'My AccoFinder desks',
      description: 'Whether you may list a place, and whether you may take work.',
      activeNav: 'profile',
      available,
      user,
      // ?sent=host arrives from the submit redirect, and is the only thing that turns this page from a status
      // read into the confirmation the member asked for. Anything else in the parameter is ignored, not echoed.
      sent: ['host', 'provider'].includes(String(req.query.sent || '')) ? String(req.query.sent) : '',
      desks: ['host', 'provider'].map((kind) => RoleApplicationController.deskState(
        kind, (applications || {})[kind], user, this.config.roleSlaHours)),
    });
  }

  /** GET /desk-applications/:kind/document — the file this member attached, served back to them. */
  async document(req, res) {
    const user = RoleGate.requireUser(req.user);
    const kind = RoleApplicationController.kindOf(req);
    const file = await this.desks.document({ kind, user, cookie: this.cookieHeader(req) });
    // Private and unstored: a cached copy on a shared phone in a rental office is a copy of somebody's title
    // deed that nobody revoked.
    res.setHeader('Content-Type', file.contentType);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (file.disposition) res.setHeader('Content-Disposition', file.disposition);
    return res.status(200).end(file.buffer);
  }

  /** POST /api/desk-applications/:kind — the scripted submit. */
  async submitApi(req, res) {
    return this.json(res, await this.submitBoth(req));
  }

  /** POST /become-host | POST /become-provider — the same submit, answered with a redirect. */
  async submitForm(req, res) {
    const kind = RoleApplicationController.kindOf(req);
    const asDraft = RoleApplicationController.wantsDraft(req);
    const copy = RoleApplicationController.COPY[kind];
    try {
      const result = await this.submitBoth(req);
      const status = (result.application || {}).status;
      const granted = status === 'approved' && !asDraft;
      const sent = !asDraft && status === 'pending';
      req.flash && req.flash('success', granted ? copy.granted
        : (asDraft ? copy.draft : copy.success.replace('%SLA%', RoleApplicationController.slaWords(this.config.roleSlaHours))));
      // A submit that landed is not the same moment as a form reload. Sending the member to their own status
      // page — which now prints "Sent, reference #123, decision expected by 14:30" — is the difference between
      // "it went somewhere" and a page that looks exactly like the form they just filled in.
      if (sent) return res.redirect(303, `/desk-applications?sent=${kind}`);
      // An approved host asked for the portal, so that is where the button goes. A provider's approved
      // destination is their own desk, and until the provider pages move (§10) that is still the mart.
      return res.redirect(303, granted ? RoleApplicationController.deskHref(kind, this.config) : copy.path);
    } catch (err) {
      if (!(err instanceof HttpError)) throw err;
      if (err.status === 401) return res.redirect(this.config.loginUrl(copy.path));
      if (err.status === 422 && err.details) {
        // With scripting off there is no way to put errors back into a form the browser just sent, and 31
        // fields lost to one bad ID number is a form nobody fills in twice. So the identical body is piped
        // again as a *draft*, which account accepts without applying the rules: the answers and the document
        // land on the member's own row, and the page below reopens full with the refusals beside the fields.
        await this.saveAttempt(req, kind);
        req.flash && req.flash('error', `Some answers need fixing — ${Object.values(err.details).join(' ')} We saved what you typed, so nothing has been lost.`);
        return res.redirect(303, `${copy.path}#cf-desk-form`);
      }
      // Anything else is a sentence rather than a field list, and a redirect keeps it out of a page whose
      // only purpose would be to print it.
      req.flash && req.flash('error', err.message);
      return res.redirect(303, copy.path);
    }
  }

  /** POST /api/desk-applications/:kind/withdraw and POST /desk-applications/:kind/withdraw. */
  async withdraw(req, res) {
    const kind = RoleApplicationController.kindOf(req);
    const user = RoleGate.requireUser(req.user);
    const result = await this.desks.withdraw({ kind, user, cookie: this.cookieHeader(req) });
    if (RoleGate.wantsJson(req) || RoleGate.isXmlHttpRequest(req)) return this.json(res, result);
    req.flash && req.flash('info', `Your ${kind} application is withdrawn. Nothing further will be reviewed.`);
    return res.redirect(303, '/desk-applications');
  }

  /**
   * The one submit path, shared by the JSON and form routes.
   *
   * `express.raw` has already decided which of the two bodies this is: a Buffer when the browser sent
   * multipart (with or without a file — a form with scripting off always sends multipart because of the file
   * input), a plain object when something posted JSON.
   */
  async submitBoth(req) {
    RoleGate.requireUser(req.user);
    const kind = RoleApplicationController.kindOf(req);
    const asDraft = RoleApplicationController.wantsDraft(req);
    const input = RoleApplicationController.payload(req);
    // A draft is allowed to be a half-filled form, so it may not be sent through the same gate as a
    // submission. The service makes the same exception; this only stops an empty draft from being piped.
    if (!asDraft && !Object.keys(input.fields).length && !input.body.length) {
      throw new HttpError(400, 'empty_application', 'Nothing arrived to submit.');
    }

    return this.desks.submit({
      kind,
      asDraft,
      body: input.body,
      contentType: input.contentType,
      cookie: this.cookieHeader(req),
    });
  }

  /** The failed submit, kept as a draft so the form can reopen with it. Never throws: a refusal here must not
   *  replace the field errors the member needs with a 500 about the rescue. */
  async saveAttempt(req, kind) {
    try {
      const input = RoleApplicationController.payload(req);
      await this.desks.submit({
        kind,
        asDraft: true,
        body: input.body,
        contentType: input.contentType,
        cookie: this.cookieHeader(req),
      });
      return true;
    } catch (err) {
      if (this.logger) this.logger.warn('a rejected application could not be kept as a draft', { kind, message: err.message });
      return false;
    }
  }

  /** The locals both form pages share, built once so a rejected POST and a fresh GET cannot drift. */
  async page(req, res, kind, extra = {}) {
    const user = RoleGate.requireUser(req.user);
    const copy = RoleApplicationController.COPY[kind];
    const cookie = this.cookieHeader(req);
    const [{ available, applications }, categories] = await Promise.all([
      this.desks.state(user, cookie),
      this.desks.categories(),
    ]);
    const desk = (applications || {})[kind] || { state: 'not_started', may_submit: true, application: null };
    const application = desk.application || null;
    const sealed = Boolean(application && application.answers && application.answers.id_last4);

    return this.render(req, res, copy.view, {
      title: copy.title,
      description: copy.description,
      activeNav: 'profile',
      status: extra.status || 200,
      kind,
      copy,
      user,
      available,
      fields: DeskApplication.fields(kind, { categories, sealed }),
      references: kind === 'provider' ? DeskApplication.referenceRows(2) : [],
      categories,
      values: DeskApplication.values(kind, extra.values || application, { legal_name: user.fullName }),
      errors: extra.errors || {},
      sealed,
      desk: RoleApplicationController.deskState(kind, desk, user, this.config.roleSlaHours),
      applyUrl: `/api/desk-applications/${kind}`,
      formAction: copy.path,
      draftAction: `${copy.path}?save=draft`,
      documentUrl: `/desk-applications/${kind}/document`,
      document: (application && application.document) || null,
      statusUrl: '/desk-applications',
      maxBytes: this.config.applicationMaxBytes,
      scripts: ['desk-application.js'],
    });
  }

  /**
   * The words around a status, in one place, because four screens print them: the two forms, the status page
   * and the profile cards. `state` comes from account's `describe()`, which already knows whether another
   * submission is allowed — this only turns that into language.
   *
   * @returns {{kind: string, word: string, state: string, label: string, note: string, maySubmit: boolean,
   *   granted: boolean, open: boolean, requestedItem: string, reason: string, href: string}}
   */
  /**
   * @param {number} slaHours the `CF_ROLE_SLA_HOURS` of the deployment, so the promise the member reads and
   *        the deadline the reviewer sees are the same number rather than two copies of a guess.
   */
  static deskState(kind, desk, user, slaHours = 3) {
    const state = (desk && desk.state) || 'not_started';
    const application = (desk && desk.application) || null;
    const held = kind === 'host' ? Boolean(user && user.canHost) : Boolean(user && user.canProvide);
    const word = kind === 'host' ? 'host' : 'provider';
    // The reviewer's own sentence. §7 makes it a requirement for a decline and a suspension is written by the
    // same person in the same box, so both states carry it — and it is kept out of the generic note below,
    // because one sentence printed in one place is the difference between "declined" and a refusal a member
    // can act on. `/desk-applications` promises it is on the card; this is where the promise is kept.
    const reason = (application && application.reason) || '';
    const submittedAt = application && application.submitted_at ? new Date(application.submitted_at) : null;
    // Only an open application has a deadline. A draft is waiting on the member, and a decided row has no
    // reason to be counted against a clock it already met.
    const dueAt = submittedAt && ['pending', 'action_required'].includes(state)
      ? new Date(submittedAt.getTime() + Math.max(1, Number(slaHours) || 3) * 3600e3)
      : null;
    const LABEL = {
      not_started: ['Not applied', 'Nobody has reviewed you for this yet.'],
      draft: ['Draft', 'Saved, not sent. Nothing is reviewed until you submit it.'],
      pending: ['With a reviewer', `We are looking at it. A decision usually lands within ${RoleApplicationController.slaWords(slaHours)}; you will get an email either way.`],
      action_required: ['One thing missing', 'A reviewer asked for something before they can decide.'],
      approved: ['Approved', 'The desk is open on your account.'],
      declined: ['Declined', 'We could not approve this one.'],
      withdrawn: ['Withdrawn', 'You closed this application. Start a new one whenever you are ready.'],
      suspended: ['Suspended', 'This desk was closed by AccoFinder staff. Speak to them before applying again.'],
    };
    const [label, note] = LABEL[state] || LABEL.not_started;
    const requested = (application && application.requested_item) || '';

    return {
      kind,
      word,
      state,
      label,
      note: state === 'action_required' && requested ? requested : note,
      requestedItem: requested,
      reason: ['declined', 'suspended'].includes(state) ? reason : '',
      maySubmit: Boolean(desk && desk.may_submit),
      open: ['draft', 'pending', 'action_required'].includes(state),
      // The row's own status first. It arrives with this page's application, read live, whereas `held` comes
      // off the cached identity — SessionAuth holds an account's answer for 60 s — so a page built on the
      // flags alone shows somebody who has just been approved the word "Approved" with no door to walk
      // through, and the button appears on its own a minute later. The flags stay in the test for the
      // accounts that hold a desk this record does not describe.
      granted: state === 'approved' || held,
      // The wait made legible: the member's own reference, the hour it started, and the hour it is due. A
      // pending application with no clock on it is the reason people submit the same form twice.
      ref: application && application.id ? String(application.id) : '',
      submittedLabel: RoleApplicationController.clockOf(submittedAt),
      dueLabel: RoleApplicationController.dueOf(dueAt),
      slaWords: RoleApplicationController.slaWords(slaHours),
      // The member's own record, for the screens that show what they sent. account already stripped the
      // sealed number from it (`toMemberArray`), so there is nothing here that was ever secret.
      application,
      href: RoleApplicationController.pathOf(kind),
    };
  }

  /** "14:30" in the browser's own zone, or '' when there is no timestamp to show. */
  static clockOf(at) {
    if (!(at instanceof Date) || Number.isNaN(at.getTime())) return '';
    return at.toLocaleTimeString('en-ZA', { hour: '2-digit', minute: '2-digit' });
  }

  /**
   * The due line on a member's own card: what is left while it is open, and the honest word once it is not.
   * Saying "this one is late" beats letting a reviewer's silence read as a slow yes.
   */
  static dueOf(due) {
    if (!(due instanceof Date) || Number.isNaN(due.getTime())) return '';
    const mins = Math.round((due.getTime() - Date.now()) / 60000);
    if (mins <= 0) return `This is taking longer than we promised — over due by ${mins <= -60 ? `${Math.round(-mins / 60)} h` : `${-mins} min`}. Email support@accofinder.com and we will chase it.`;
    const left = mins >= 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${mins} min`;
    return `Decision expected by ${RoleApplicationController.clockOf(due)} (about ${left} from now).`;
  }

  /**
   * The wait in a member's words, from the same number the reviewer's clock is built on.
   *
   * `CF_ROLE_SLA_HOURS` is a deadline, and a member is not promised a deadline. The lower bound is two thirds of
   * it — the formula `services/account/src/Services/RoleApplicationService.php` already prints in its mail — so the
   * form's flash, the desk card, the portal door and the inbox say one sentence about one wait instead of four.
   */
  static slaWords(hours) {
    const h = Math.max(1, Number(hours) || 3);
    if (h <= 1) return 'the same hour';
    return `${Math.max(1, Math.round(h * 0.66))}-${h} hours`;
  }

  /** Where an approved member goes next. Portal for a host; the provider desk is still on the mart (§10). */
  static deskHref(kind, config) {
    return kind === 'host' && config && config.portalUrl ? config.portalUrl : `${config.publicUrl || ''}/desk-applications`;
  }

  static pathOf(kind) {
    return `/${kind === 'host' ? 'become-host' : 'become-provider'}`;
  }

  static kindOf(req) {
    const fromParam = String(req.params.kind || '').toLowerCase();
    if (fromParam === 'host' || fromParam === 'provider') return fromParam;
    const path = String(req.path || req.originalUrl || '');
    if (path.includes('provider')) return 'provider';
    return 'host';
  }

  /**
   * "Save for later" rather than "submit".
   *
   * A JSON body can carry `save: 'draft'`. A multipart body cannot be read here — it is on its way to the
   * service that owns it — so the no-scripting form marks the same intent on the URL it posts to
   * (`formaction="/become-host?save=draft"`), which is why account accepts the flag from either place.
   */
  static wantsDraft(req) {
    if (String((req.query || {}).save || '').toLowerCase() === 'draft') return true;
    const body = req.body;
    if (Buffer.isBuffer(body)) return false;
    return String((body || {}).save || '').toLowerCase() === 'draft';
  }

  /**
   * The body to forward, and what to call it.
   *
   * @returns {{body: Buffer, contentType: string, fields: object}}
   */
  static payload(req) {
    if (Buffer.isBuffer(req.body)) {
      return {
        body: req.body,
        contentType: String(req.headers['content-type'] || 'application/octet-stream'),
        fields: {},
      };
    }
    const fields = req.body && typeof req.body === 'object' ? req.body : {};
    return {
      body: Buffer.from(JSON.stringify(fields), 'utf8'),
      contentType: 'application/json',
      fields,
    };
  }
}

module.exports = RoleApplicationController;
