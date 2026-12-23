'use strict';
const { Http } = require('./Http');
const { HttpError } = require('./HttpError');
const { IdentityClient } = require('./IdentityClient');

/**
 * Shared SSO + access-rule component (CONTRACTS §1/§2).
 *
 * Identity itself lives in `core/IdentityClient` (HTTP only — this service holds no
 * read grant on the `account` schema). SessionAuth's job is the portal's own rule:
 *
 *   the account holds the `host` grant AND NOT is_suspended
 *
 * Pages answer 302 → account login when anonymous and render `errors/forbidden`
 * when signed in but not entitled; JSON APIs answer 401 / 403 in the §4 error shape.
 * The 60 s in-process cache sits in IdentityClient, so a page with several API
 * hops does not add one HTTP call per asset.
 */
class SessionAuth {
  /** @param {{config: object, cookies: object, identity: import('./IdentityClient').IdentityClient}} deps */
  constructor({ config, cookies, identity }) {
    this.config = config;
    this.cookies = cookies;
    this.identity = identity;
  }

  /** CONTRACTS §1: a session value is 64 hex chars — anything else never reaches account. */
  static looksLikeToken(token) {
    return typeof token === 'string' && /^[0-9a-f]{64}$/i.test(token);
  }

  /** @returns {Promise<object|null>} the signed-in user, or null when the session is dead */
  async userForToken(token, cookieHeader = null) {
    if (!SessionAuth.looksLikeToken(token)) return null;
    return this.identity.validate(token, cookieHeader);
  }

  /**
   * Does this account hold the host desk?
   *
   * The portal's entry rule was `account.users.role === 'landlord'`, which was a fair question to ask a column
   * while registration picked one desk per person and stops being fair now that grants stack: the member who was
   * approved to host keeps renting and applying as themselves, and their role word is a mirror of the older
   * model (docs/roles-applications-contracts-brief.md §1, §3).
   *
   * The answer comes from `core/IdentityClient.capabilities()` alone, because that fold is already the rule with
   * both arms spelled out: a payload that carries grants is answered from the grants, and a payload from an
   * identity service older than 2026-12-15-role-grants.sql falls back to the `landlord` word there. Reading
   * `role` again here as a second arm — which an earlier draft of this method did whenever the list came back
   * empty — is not a compatibility fallback but a hole: "the list is empty" is exactly what an operator revoking
   * the host desk looks like on the wire (§11.4), and a stale mirror word would reopen the door behind them.
   *
   * `config.auth.role` is therefore not consulted for authority. It was never an operator knob either: Config
   * writes it as the literal `'landlord'`, with no `CF_` setting behind it.
   * @param {object|null} user @returns {boolean}
   */
  holdsHost(user) {
    if (!user) return false;
    return IdentityClient.capabilities(user).includes('host');
  }

  /** Why a signed-in user may not use the portal: null = allowed (CONTRACTS §2). */
  denialFor(user) {
    if (!user) return null;
    if (user.is_suspended) return { status: 403, code: 'suspended', reason: 'suspended' };
    if (!this.holdsHost(user)) return { status: 403, code: 'forbidden', reason: 'role' };
    return null;
  }

  /** Populates req.user / req.token / res.locals.me without requiring a session. */
  attach() {
    return Http.wrap(async (req, res, next) => {
      req.token = this.cookies.session(req);
      req.user = req.token ? await this.userForToken(req.token, req.headers.cookie) : null;
      res.locals.me = req.user;
      // The shared navbar needs this: its "Log in" button and its sign-out used to point at a
      // development hostname written into shared/ui/navbar.js, so on a deployed host both aimed the
      // browser somewhere DNS cannot answer. The sign-in page belongs to the identity service, and this
      // service is the one that knows where it lives.
      res.locals.signinUrl = `${this.config.urls.account}/login`;
      next();
    });
  }

  #unauthenticated() {
    return HttpError.unauthenticated('Sign in as an accommodation provider to use the portal');
  }

  #denialMessage(reason) {
    return {
      role: 'Portal access is accommodation-provider-only',
      suspended: 'Your account is suspended — contact AccoFinder support',
    }[reason] || 'Not allowed';
  }

  /**
   * "How long do I wait?" in one sentence, for the member standing at a closed door.
   *
   * Only a sent application has a clock. A draft has no queue to be in, and an `action_required` one is waiting on
   * the member rather than on a reviewer, so printing a deadline there would point the promise at the wrong party.
   * @param {{state: string, submittedAt: string|null}|null} desk @returns {string}
   */
  static decisionWindow(desk, slaHours = 3) {
    if (!desk || desk.state !== 'pending') return '';
    const from = Date.parse(desk.submittedAt || '');
    if (Number.isNaN(from)) return '';
    const hours = Math.max(1, Number(slaHours) || 3);
    const words = SessionAuth.slaWords(hours);
    const mins = Math.round((from + hours * 3600e3 - Date.now()) / 60000);
    if (mins <= 0) return `This has already taken longer than the usual ${words} — we are sorry, and the answer comes to your inbox either way.`;
    const span = mins >= 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${mins} min`;
    const clock = new Date(from + hours * 3600e3).toLocaleTimeString('en-ZA', { hour: '2-digit', minute: '2-digit' });
    return `A decision usually lands within ${words} — roughly ${span} from now, by ${clock}.`;
  }

  /**
   * The window as a member reads it, from the same `CF_ROLE_SLA_HOURS` the deadline is counted in.
   *
   * The config number is a promise to the reviewer; a member is given the range, which is what
   * `services/account` prints in the acknowledgement mail and what the web desk page now derives the same way.
   * Three services that each invented their own sentence about one wait is how a member ends up reading "3 hours"
   * on one screen and "2-3 hours" on the next.
   */
  static slaWords(hours) {
    const h = Math.max(1, Number(hours) || 3);
    if (h <= 1) return 'the same hour';
    return `${Math.max(1, Math.round(h * 0.66))}-${h} hours`;
  }

  /** The heading each cause of a closed door gets. */
  static TITLES = {
    apply: 'Accommodation Provider access only',
    suspended: 'Account suspended',
    draft: 'Your application is still a draft',
    pending: 'Your application is with a reviewer',
    action_required: 'A reviewer needs one more thing',
    approved: 'You are approved — sign in again',
    declined: 'We could not approve this application',
    withdrawn: 'You closed this application',
    desk_suspended: 'This desk was closed by AccoFinder staff',
  };

  /**
   * Which sentence the refused door says, read off the member's own application state (brief §7: a state, a time,
   * and one next step). `apply` is the answer for `not_started` and for a door that could not ask.
   */
  static doorCopy(desk) {
    const state = (desk && desk.state) || 'not_started';
    return {
      draft: 'draft',
      pending: 'pending',
      action_required: 'action_required',
      approved: 'approved',
      declined: 'declined',
      withdrawn: 'withdrawn',
      suspended: 'desk_suspended',
    }[state] || 'apply';
  }

  /** HTML pages: 302 to account login (no session) or 403 page (wrong role / suspended). */
  requireLandlord() {
    return Http.wrap(async (req, res, next) => {
      if (!req.user) {
        return Http.redirectToLogin(req, res, { accountUrl: this.config.urls.account, selfUrl: this.config.urls.self });
      }
      const denial = this.denialFor(req.user);
      if (denial) {
        /* A suspended account has no open question, so it is not asked one. Every other refusal is "this account
           does not hold the host desk", which has at least five different causes behind it and one of them is
           "a reviewer is deciding right now" — the member who cannot tell those apart is the one who applies
           twice, or who gives up. Read with their own cookie, fail-soft: a 403 must not turn into a 500 because
           the identity service is busy. */
        const desk = denial.reason === 'role'
          ? await this.identity.hostApplication(req.token, req.headers.cookie)
          : null;
        const door = desk ? SessionAuth.doorCopy(desk) : 'apply';
        const lead = denial.reason === 'suspended' ? 'suspended' : door;
        return res.status(denial.status).render('errors/forbidden', {
          title: SessionAuth.TITLES[lead] || SessionAuth.TITLES.apply,
          reason: denial.reason,
          lead,
          loginUrl: `${this.config.urls.account}/login?next=${encodeURIComponent(`${this.config.urls.self}/`)}`,
          // The host desk is applied for, never registered for (brief §2.5): the old link went to
          // `/register?role=landlord`, a form that cannot grant a desk any more. `applyUrl` rather than
          // `registerUrl`, because the page prints the difference.
          applyUrl: this.config.urls.hostApply,
          application: desk,
          decisionWindow: SessionAuth.decisionWindow(desk, this.config.roleSlaHours),
        });
      }
      next();
    });
  }

  /** JSON API: 401 / 403 in the contract error shape. */
  requireLandlordApi() {
    return Http.wrap(async (req, res, next) => {
      if (!req.user) return next(this.#unauthenticated());
      const denial = this.denialFor(req.user);
      if (denial) return next(new HttpError(denial.status, denial.code, this.#denialMessage(denial.reason)));
      next();
    });
  }

  /**
   * The second factor brief §4 asks for at the boundary of the Host Portal, not at the sign-in.
   *
   * Why it sits here rather than in `requireLandlord()`: the two answers come from different places and change on
   * different clocks. The desk question rides the 60 s identity cache, because who a member is barely moves. The
   * factor question must not be cached at all — the moment the member types the code it changes, and a stale
   * answer either sends them back to a screen they have just left or leaves a guarded page open after a logout.
   * Keeping them as two middlewares is what lets one be cheap and the other be true.
   *
   * `fresh: true` is the same door asked again for a destructive action, against CF_STEP_UP_FRESH_MINUTES on the
   * account side. A verification remembered this morning should not authorise a building deleted this evening.
   *
   * @param {{fresh?: boolean}} [options]
   */
  requireStepUp({ fresh = false } = {}) {
    return Http.wrap(async (req, res, next) => {
      if (!req.user) {
        return Http.redirectToLogin(req, res, { accountUrl: this.config.urls.account, selfUrl: this.config.urls.self });
      }
      const state = await this.identity.stepUpState(req.token, req.headers.cookie);
      if (state === null) {
        // The account no longer holds this session. `requireLandlord()` let it through on a cached identity, so
        // this is the one place the portal finds out the credential really ended — and the honest answer is the
        // sign-in page, not a code screen nobody can complete.
        return this.#closed(req, res, 'signed_out', fresh);
      }
      if (!state.required) return next();
      if (state.verified_at && (!fresh || state.fresh)) return next();

      return this.#closed(req, res, 'step_up_required', fresh);
    });
  }

  /**
   * Closes a guarded route: a browser goes to the account service's code screen and comes back here, an API
   * caller gets the same instruction as JSON. A redirect out of a JSON API would be read as an empty response,
   * so the two flavours answer differently and say the same thing.
   *
   * The address the member returns to is not always the one they asked for. A GET can name itself; a form POST
   * cannot be replayed by a redirect into anything useful, and for a sensitive action it must not be — the
   * member presses the destructive button again after the code, which is the point of asking twice. Hence the
   * referer for a post, and 303 rather than 302 whenever the request had a body, so the browser follows with a
   * GET instead of resending it.
   */
  #closed(req, res, reason, fresh) {
    const step = `${this.config.urls.account}/mfa/step-up`;
    const json = Http.wantsJson(req);
    let back = `${this.config.urls.self}/`;
    const referer = req.get('Referer');
    if (referer) {
      try {
        if (new URL(referer).host === String(req.headers.host || '').toLowerCase()) back = referer;
      } catch { /* a malformed referer is not a destination */ }
    }
    const target = req.method === 'GET' && !fresh ? `${this.config.urls.self}${req.originalUrl}` : back;
    const stepUp = `${step}?next=${encodeURIComponent(target)}${fresh ? '&again=1' : ''}`;

    if (json) {
      return Http.fail(res, reason === 'signed_out' ? 401 : 403, reason,
        reason === 'signed_out'
          ? 'Your session has ended — sign in again to continue.'
          : 'Confirm it is really you to use the host desk.',
        { next_step: { action: 'step_up', url: stepUp } });
    }
    if (reason === 'signed_out') {
      return Http.redirectToLogin(req, res, { accountUrl: this.config.urls.account, selfUrl: this.config.urls.self });
    }

    return res.redirect(req.method === 'GET' ? 302 : 303, stepUp);
  }

  /** Forwards the logout to the account service (§4) and drops the cached identity. */
  async logout(token, cookieHeader = null) {
    return this.identity.logout(token, cookieHeader);
  }

  get stats() {
    return this.identity.stats;
  }
}

module.exports = { SessionAuth };
