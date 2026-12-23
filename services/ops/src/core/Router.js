'use strict';

/**
 * Router — the single place that maps URLs → controller methods and states the
 * access rule for each line.
 *
 * Gates:
 *   public        /healthz, /api/ready, /api/me, /api/logout, /invite/:token, /static
 *   pageGuard     landlord|manager|housekeeper|admin session (302 login / 403 page)
 *   scoped        pageGuard + a property this person may work in (403 when none)
 *   pageWrite     formCsrf + scoped (Origin/Referer proof for HTML forms)
 *   apiGuard      X-Requested-With: fetch on writes + session → 401/403 JSON
 */
class Router {
  constructor({ app, auth, scoped, config, controllers, internalAuth = null }) {
    this.app = app;
    this.auth = auth;
    this.scoped = scoped;
    this.config = config;
    this.c = controllers;
    /** Null on a console built without a peer surface; `/internal/*` is then simply not mounted. */
    this.internalAuth = internalAuth;
    this.http = app.expressApp;
  }

  static wrap(fn) {
    return (req, res, next) => {
      try {
        const out = fn(req, res, next);
        if (out && typeof out.then === 'function') out.then(undefined, next);
        return out;
      } catch (err) {
        return next(err);
      }
    };
  }

  pageGuard() {
    return [Router.wrap(this.auth.requireOpsPage())];
  }

  scopedPage() {
    return [...this.pageGuard(), Router.wrap(this.scoped.page())];
  }

  scopedWrite() {
    return [this.app.formCsrf(), ...this.scopedPage()];
  }

  apiReadGuard() {
    return [Router.wrap(this.auth.requireOpsApi()), Router.wrap(this.scoped.api())];
  }

  apiGuard() {
    return [this.app.xhrOnly(), ...this.apiReadGuard()];
  }

  /**
   * The gate on a ceremony write: `/sign/:token` itself, `/code`, `/verify`, `/decline`, and `/api/verify`.
   *
   * There is no session to check and no session wanted: the 48-hex token in the path is the entire credential, and
   * `AgreementService` is what decides whether it is live. What is left to protect is the link itself, and two
   * things do that. `xhrOnly()` means a `<form>` on another site cannot spend a stranger's signing link, because a
   * simple POST cannot set `X-Requested-With`. `formCsrf()` means it cannot be reached by navigation either — the
   * Origin has to name this host. Neither is a secret the attacker lacks; both are cheap, and a lease signature is
   * the kind of artefact where "the attacker would have needed the link anyway" is not an argument anybody wants to
   * be still making afterwards.
   */
  ceremonyWrite() {
    return [this.app.xhrOnly(), this.app.formCsrf()];
  }

  /* ------------------------------------------------------------- the register
   *
   * Two tiers, split by which decisions outlive the page rather than by read against write.
   *
   * `board` is what a reviewer holds: every queue, member, profile and log line, plus the member-register writes
   * a reviewer already made — suspend and restore a member, confirm and lift their identity check. `admin` is the
   * step above it, and it guards three routes: relabel an account (`set-role`), approve a provider into the
   * directory, and moderate a listing in or out. The line is not invention. `set-role` writes the word the older
   * desks still gate on; a provider approval publishes a profile to members who were not on the page, and the
   * desk-sync outbox goes with it (§6). Staff's desk drew the same line — `requireStaffApi` on suspend, unsuspend,
   * verify and unverify, `requireAdminApi` on set-role alone — and brief §2 asks for existing authorization to be
   * preserved rather than improved, so ops carries it instead of the single flat door it had. Staff's copy of the
   * admin door went with the writes it used to guard (services/staff/README.md §4), which leaves this file as the
   * platform's single spelling of it.
   *
   * The write routes also take `formCsrf()`: an Origin/Referer proof, which is what the other ops write routes
   * use, and which a plain `<form method="post">` sends without any token field.
   */
  boardPage() {
    return [Router.wrap(this.auth.requireBoardPage())];
  }

  /**
   * The JSON surface a reviewer's page reads and writes.
   *
   * `xhrOnly` is not decoration here: six of these routes change a member's state (suspend, unsuspend,
   * verify, unverify), and a `<form method="post">` on any other site can carry this desk's cookie with
   * it. SameSite=Lax stops a cross-site <img> or POST from sending the cookie on most browsers today,
   * which is a browser default rather than a decision — and `adminApi()`, `apiReadGuard()` and every
   * other desk's write path already require the header. `xhrOnly` passes GET through untouched, so the
   * reads on this list behave exactly as they did.
   */
  boardApi() {
    return [this.app.xhrOnly(), Router.wrap(this.auth.requireBoardApi())];
  }

  adminPage() {
    return [this.app.formCsrf(), Router.wrap(this.auth.requireAdminPage())];
  }

  adminApi() {
    return [this.app.xhrOnly(), Router.wrap(this.auth.requireAdminApi())];
  }

  /**
   * The gate on an `/internal/signing/*` route: another service, acting for a named person.
   *
   * Two guards and no third. `InternalAuth` proves the machine (CONTRACTS §8's shared secret, refused 403 exactly
   * as portal's own `/internal/*` refuses), and `Scoped.internal()` turns `X-Acting-User` into the card account
   * publishes and then into that person's own property scope — so the reach of a peer call is the reach of the
   * account it names, never the reach of the service that carried it.
   *
   * Not on this list, with reasons: `xhrOnly()`, because it exists to stop a cross-site form from spending a
   * *cookie*, and there is no cookie here to spend — a caller that wants to write must produce the secret, which is
   * a stronger proof than a header a browser forbids a page to set; and `formCsrf()`, for the same reason in the
   * other direction (portal's `HttpClient` sends no Origin, and demanding one would make every call fail). Portal's
   * own internal mount (`services/portal/src/Portal.js:840-848`) draws the identical line: token, then handler.
   *
   * Errors come back as JSON because `App.wantsJson()` reads the caller's `Accept: application/json`, which
   * portal's client sets on every request it makes.
   */
  internalSigning() {
    return [this.internalAuth.middleware(), Router.wrap(this.scoped.internal())];
  }

  register() {
    const { auth, dashboard, staff, invite, frontDesk, housekeeping, documents, finance, agencies, statements, leads, support, applications } = this.c;
    const { users, providers, review, audit, inbox, staffRegister, agreements, sign } = this.c;
    const h = Router.wrap;

    // --- platform endpoints every AccoFinder service exposes -----------------
    this.http.get('/healthz', h(auth.health));
    this.http.get('/api/health', h(auth.health));
    this.http.get('/api/ready', h(auth.ready));
    this.http.get('/api/me', h(auth.me));
    this.http.post('/api/logout', h(auth.logout));

    // --- the property team ------------------------------------------------
    this.http.get('/', this.scopedPage(), h(dashboard.index));
    this.http.get('/api/dashboard', this.apiReadGuard(), h(dashboard.api));

    this.http.get('/staff', this.scopedPage(), h(staff.page));
    this.http.post('/staff/invite', this.scopedWrite(), h(staff.invite));
    this.http.post('/staff/:id(\\d+)/revoke', this.scopedWrite(), h(staff.revoke));
    this.http.get('/api/staff', this.apiReadGuard(), h(staff.api));

    // --- front desk -------------------------------------------------------
    this.http.get('/bookings', this.scopedPage(), h(frontDesk.list));
    this.http.get('/bookings/new', this.scopedPage(), h(frontDesk.newForm));
    this.http.post('/bookings', this.scopedWrite(), h(frontDesk.create));
    this.http.get('/bookings/:id([0-9]+)', this.scopedPage(), h(frontDesk.detail));
    this.http.post('/bookings/:id([0-9]+)/action', this.scopedWrite(), h(frontDesk.action));
    this.http.post('/bookings/:id([0-9]+)/folio', this.scopedWrite(), h(frontDesk.addLine));
    this.http.post('/bookings/:id([0-9]+)/folio/:lineId([0-9]+)/delete', this.scopedWrite(), h(frontDesk.removeLine));
    this.http.post('/bookings/:id([0-9]+)/payment', this.scopedWrite(), h(frontDesk.addPayment));
    this.http.get('/bookings/:id([0-9]+)/receipt', this.scopedPage(), h(frontDesk.receipt));
    this.http.get('/guests', this.scopedPage(), h(frontDesk.guests));

    // --- housekeeping -----------------------------------------------------
    this.http.get('/housekeeping', this.scopedPage(), h(housekeeping.page));
    this.http.post('/housekeeping/rooms/:listingId([0-9]+)/state', this.scopedWrite(), h(housekeeping.setRoom));
    this.http.post('/housekeeping/supplies', this.scopedWrite(), h(housekeeping.addSupply));
    this.http.post('/housekeeping/supplies/:id([0-9]+)', this.scopedWrite(), h(housekeeping.updateSupply));
    this.http.post('/housekeeping/lost', this.scopedWrite(), h(housekeeping.addLost));
    this.http.post('/housekeeping/lost/:id([0-9]+)/status', this.scopedWrite(), h(housekeeping.lostStatus));
    this.http.post('/housekeeping/faults', this.scopedWrite(), h(housekeeping.addFault));
    this.http.post('/housekeeping/faults/:id([0-9]+)/status', this.scopedWrite(), h(housekeeping.faultStatus));

    // --- compliance document vault ----------------------------------------
    this.http.get('/documents', this.scopedPage(), h(documents.page));
    this.http.post('/documents', this.scopedWrite(), h(documents.upload));
    this.http.get('/documents/:id([0-9]+)/file', this.scopedPage(), h(documents.file));
    this.http.post('/documents/:id([0-9]+)/delete', this.scopedWrite(), h(documents.remove));

    // --- cash-up and monthly reports --------------------------------------
    this.http.get('/cashup', this.scopedPage(), h(finance.cashupPage));
    this.http.post('/cashup', this.scopedWrite(), h(finance.saveCashup));
    this.http.get('/reports', this.scopedPage(), h(finance.report));
    this.http.get('/api/reports', this.apiReadGuard(), h(finance.apiReport));

    // --- agencies: the landlord appoints one, the agency works the mandate --
    // /agencies is reachable by a landlord (propose/revoke), an agency owner
    // (accept/decline, staff) and platform staff (redirected to /admin/agencies).
    this.http.get('/agencies', this.pageGuard(), h(agencies.page));
    this.http.post('/agencies/propose', [this.app.formCsrf(), ...this.pageGuard()], h(agencies.propose));
    this.http.post('/agencies/staff/invite', [this.app.formCsrf(), ...this.pageGuard()], h(agencies.inviteStaff));
    this.http.post('/agencies/staff/:id([0-9]+)/revoke', [this.app.formCsrf(), ...this.pageGuard()], h(agencies.revokeStaff));
    this.http.post('/agencies/:id([0-9]+)/accept', [this.app.formCsrf(), ...this.pageGuard()], h(agencies.accept));
    this.http.post('/agencies/:id([0-9]+)/decline', [this.app.formCsrf(), ...this.pageGuard()], h(agencies.decline));
    this.http.post('/agencies/:id([0-9]+)/revoke', [this.app.formCsrf(), ...this.pageGuard()], h(agencies.revoke));

    // --- commission statements: the month split and the invoice that settles it ----
    this.http.get('/agencies/statements', this.pageGuard(), h(statements.page));
    this.http.post('/agencies/statements/raise', [this.app.formCsrf(), ...this.pageGuard()], h(statements.raise));

    // --- recruitment book: agency owners and agents record the landlords they bring ----
    // No property scope: recruiting happens before a mandate exists.
    this.http.get('/agencies/leads', this.pageGuard(), h(leads.page));
    this.http.post('/agencies/leads', [this.app.formCsrf(), ...this.pageGuard()], h(leads.create));
    this.http.post('/agencies/leads/:id([0-9]+)/update', [this.app.formCsrf(), ...this.pageGuard()], h(leads.update));
    this.http.post('/agencies/leads/:id([0-9]+)/link', [this.app.formCsrf(), ...this.pageGuard()], h(leads.link));

    // --- platform staff register and suspend agencies ----------------------
    this.http.get('/admin/agencies', this.pageGuard(), h(agencies.adminPage));
    this.http.post('/admin/agencies', [this.app.formCsrf(), ...this.pageGuard()], h(agencies.adminCreate));
    this.http.post('/admin/agencies/:id([0-9]+)/status', [this.app.formCsrf(), ...this.pageGuard()], h(agencies.adminStatus));
    this.http.post('/admin/agencies/:id([0-9]+)/staff/invite', [this.app.formCsrf(), ...this.pageGuard()], h(agencies.adminInviteStaff));
    this.http.post('/admin/agencies/:id([0-9]+)/staff/:memberId([0-9]+)/revoke', [this.app.formCsrf(), ...this.pageGuard()], h(agencies.adminRevokeStaff));

    // --- desk applications: the queue a host or a provider is waiting on ----
    // Admin-only, and the role check lives in the service rather than here, because `pageGuard()` is the flat
    // opsRoles list (core/Config.js:80) and this queue holds every applicant's identity document.
    // The document route is a proxy, not a redirect: account serves it only to X-Internal-Token.
    this.http.get('/admin/applications', this.pageGuard(), h(applications.index));
    this.http.get('/admin/applications/:id([0-9]+)', this.pageGuard(), h(applications.show));
    this.http.get('/admin/applications/:id([0-9]+)/document', this.pageGuard(), h(applications.document));
    this.http.post('/admin/applications/:id([0-9]+)/decide', [this.app.formCsrf(), ...this.pageGuard()], h(applications.decide));
    /**
     * The outbox retry (brief §6, requirement 6). A decision account committed but the provider desk refused is not
     * forgotten — it sits in `ops.desk_sync` as `owed` or `failed`, and this is the reviewer's way of asking again
     * while they are still looking at the page rather than waiting for the timer.
     */
    this.http.post('/admin/applications/:id([0-9]+)/sync', [this.app.formCsrf(), ...this.pageGuard()], h(applications.sync));

    // --- the member register (moved from staff `/users`, roles brief §2) ------
    // Every read is the board tier and every identity change is the administrator tier. `set-role` is the one
    // write a plain staff member must never have: it relabels an account, and the label is what the older desks
    // still gate on. The identity itself is never written here — `UserAdminService` only ever calls account.
    this.http.get('/admin/users', this.boardPage(), h(users.index));
    this.http.get('/admin/users/:id([0-9]+)', this.boardPage(), h(users.show));
    this.http.post('/admin/users/:id([0-9]+)/suspend', [this.app.formCsrf(), ...this.boardPage()], h(users.suspend));
    this.http.post('/admin/users/:id([0-9]+)/unsuspend', [this.app.formCsrf(), ...this.boardPage()], h(users.unsuspend));
    this.http.post('/admin/users/:id([0-9]+)/verify', [this.app.formCsrf(), ...this.boardPage()], h(users.verify));
    this.http.post('/admin/users/:id([0-9]+)/unverify', [this.app.formCsrf(), ...this.boardPage()], h(users.unverify));
    this.http.post('/admin/users/:id([0-9]+)/set-role', this.adminPage(), h(users.setRole));
    this.http.get('/api/admin/users', this.boardApi(), h(users.apiSearch));
    this.http.get('/api/admin/users/:id([0-9]+)', this.boardApi(), h(users.apiShow));
    this.http.post('/api/admin/users/:id([0-9]+)/suspend', this.boardApi(), h(users.apiSuspend));
    this.http.post('/api/admin/users/:id([0-9]+)/unsuspend', this.boardApi(), h(users.apiUnsuspend));
    this.http.post('/api/admin/users/:id([0-9]+)/verify', this.boardApi(), h(users.apiVerify));
    this.http.post('/api/admin/users/:id([0-9]+)/unverify', this.boardApi(), h(users.apiUnverify));
    this.http.post('/api/admin/users/:id([0-9]+)/set-role', this.adminApi(), h(users.apiSetRole));

    // --- the provider board (moved from staff `/providers`) ------------------
    // The board reads the provider desk's directory through X-Internal-Token; only an administrator may move a
    // profile between verified and not, because the state is what hosts see next to a name.
    this.http.get('/admin/providers', this.boardPage(), h(providers.board));
    this.http.get('/admin/providers/:user_id([0-9]+)', this.boardPage(), h(providers.detail));
    this.http.post('/admin/providers/:user_id([0-9]+)/verify', this.adminPage(), h(providers.decide));
    this.http.get('/api/admin/providers', this.boardApi(), h(providers.apiQueue));
    this.http.get('/api/admin/providers/:user_id([0-9]+)', this.boardApi(), h(providers.apiDetail));
    this.http.post('/api/admin/providers/:user_id([0-9]+)/verify', this.adminApi(), h(providers.apiDecide));

    // --- listing moderation (moved from staff `/review`) --------------------
    // A decision changes what the marketplace serves and sends a sentence to the host, so it is the write tier;
    // reading the queue is what a reviewer needs in order to answer a support ticket, so that is the read tier.
    this.http.get('/admin/review', this.boardPage(), h(review.board));
    this.http.get('/admin/review/:id([0-9]+)', this.boardPage(), h(review.detail));
    this.http.post('/admin/review/:id([0-9]+)', this.adminPage(), h(review.decide));
    this.http.get('/api/admin/review', this.boardApi(), h(review.apiQueue));
    this.http.get('/api/admin/review/:id([0-9]+)', this.boardApi(), h(review.apiDetail));
    this.http.post('/api/admin/review/:listing_id([0-9]+)', this.adminApi(), h(review.apiDecide));

    // --- the audit log (moved from staff `/audit`) --------------------------
    // Read-only, and on the read tier: this page exists so a reviewer can answer "who changed this, and when" —
    // including the attempts that were refused. Nothing here mutates, so nothing here needs the write tier.
    this.http.get('/admin/audit', this.boardPage(), h(audit.index));
    this.http.get('/api/admin/audit', this.boardApi(), h(audit.api));

    // --- the approvals inbox (docs/ops-stage-2-approvals-inbox.md §5.2) ------
    // Read on the back-office tier: a reviewer who cannot see the queue cannot work it, and the page decides
    // nothing, so there is nothing here for the write tier to protect. The three writes are claims against this
    // host's own cache (`ops.pending_item`) rather than decisions about a customer's row — which is why `claim`
    // and `release` sit at the read tier with the form proof, and only `void` (an item a desk still reports as
    // owed, removed by hand) and `prune` (rows deleted) ask for the administrator door. `InboxService` re-checks
    // both of those, so the guards are not the only thing holding the line.
    this.http.get('/admin/inbox', this.boardPage(), h(inbox.index));
    this.http.post('/admin/inbox/recount', [this.app.formCsrf(), ...this.boardPage()], h(inbox.recount));
    this.http.post('/admin/inbox/:id([0-9]+)/claim', [this.app.formCsrf(), ...this.boardPage()], h(inbox.claim));
    this.http.post('/admin/inbox/:id([0-9]+)/release', [this.app.formCsrf(), ...this.boardPage()], h(inbox.release));
    this.http.post('/admin/inbox/:id([0-9]+)/void', this.adminPage(), h(inbox.void));
    this.http.post('/admin/inbox/prune', this.adminPage(), h(inbox.prune));
    this.http.get('/api/admin/inbox', this.boardApi(), h(inbox.api));

    // --- the staff register (docs/ops-stage-3-staff-register.md §7) -----------
    // The reads are the back-office tier, and the *token axis* is what narrows them: `/admin/staff` is a `people`
    // desk path, so a seat without `people.read` is refused here even though it stands in the back office. That is
    // the whole point of Stage 3 and the reason the register page's own URL is in `staffDesks.js`'s `people` row.
    this.http.get('/admin/staff', this.boardPage(), h(staffRegister.index));
    this.http.get('/admin/staff/:id([0-9]+)', this.boardPage(), h(staffRegister.show));
    this.http.get('/api/admin/staff', this.boardApi(), h(staffRegister.api));
    /**
     * The six writes, and the split is §3.1's rule rather than a read/write habit.
     *
     * Invite, tokens, resume and end *widen* — they put authority onto a row or take it back after it was paused —
     * so they sit on the administrator door and on nothing else, and `staffDesks.js` `OWNER_ONLY` refuses the same
     * four paths by URL before any handler runs. A route line is one forgettable edit away, and §3 of the Stage 1
     * approval ("do not allow another employee or administrator to promote themselves") is not the kind of rule that
     * should depend on nobody editing a line.
     *
     * Pause and cancel-a pending-offer *narrow*, so they are the back-office tier plus the form proof plus the gate:
     * a seat holding `people.act` may make a desk smaller, which is what makes the brief's Support and Moderator rows
     * able to withdraw access in an incident without becoming the register's owner. With `CF_STAFF_GATE=off` the gate
     * admits, so these two routes answer exactly as the other member-register writes on this host already do
     * (suspend and unsuspend are `boardPage()` at `:205-206`) — the change is additive, which is §6's requirement.
     */
    this.http.post('/admin/staff/invite', this.adminPage(), h(staffRegister.invite));
    this.http.post('/admin/staff/invite/:id([0-9]+)/cancel', [this.app.formCsrf(), ...this.boardPage()], h(staffRegister.cancelInvite));
    this.http.post('/admin/staff/:id([0-9]+)/tokens', this.adminPage(), h(staffRegister.tokens));
    this.http.post('/admin/staff/:id([0-9]+)/pause', [this.app.formCsrf(), ...this.boardPage()], h(staffRegister.pause));
    this.http.post('/admin/staff/:id([0-9]+)/resume', this.adminPage(), h(staffRegister.resume));
    this.http.post('/admin/staff/:id([0-9]+)/end', this.adminPage(), h(staffRegister.end));

    // --- public agency invite accept page ----------------------------------
    this.http.get('/agency-invite/:token([0-9a-fA-F]{48})', h(agencies.invitePage));
    this.http.post('/agency-invite/:token([0-9a-fA-F]{48})', this.app.formCsrf(), h(agencies.inviteAccept));

    // --- public invite accept page ----------------------------------------
    this.http.get('/invite/:token([0-9a-fA-F]{48})', h(invite.page));
    this.http.post('/invite/:token([0-9a-fA-F]{48})', this.app.formCsrf(), h(invite.accept));

    /**
     * The platform seat's accept page (§7), and the path is `staff-invite` rather than `staff/invite` for a
     * measured reason: `/staff` and `/staff/invite` are already mounted above (`:116-117`) for a landlord's property
     * team behind `scopedWrite()`, and an invitee for the platform has no property to be scoped by — often no seat
     * yet, which is the thing the page exists to create. `/invite/:token` is likewise the member desk's.
     *
     * Public, with the form proof on the POST, because the credential is the 48-hex link (the same shape the member
     * and agency desks use) and `StaffRegisterService.accept()` is where the account test lives: the seat is written
     * for the *validated session*, and the invited mailbox has to be the account's own.
     */
    this.http.get('/staff-invite/:token([0-9a-fA-F]{48})', h(staffRegister.invitePage));
    this.http.post('/staff-invite/:token([0-9a-fA-F]{48})', this.app.formCsrf(), h(staffRegister.inviteAccept));

    // --- platform customer support (§15): admin-only, no property scope -------------
    // A support ticket is a customer of AccoFinder asking AccoFinder, not a tenant reporting a
    // fault to a landlord. The queue holds every customer's tickets, so the service re-checks
    // user.role === 'admin' on every action behind this page guard.
    this.http.get('/support', this.pageGuard(), h(support.index));
    this.http.get('/support/:id([0-9]+)', this.pageGuard(), h(support.show));
    this.http.post('/support/:id([0-9]+)/reply', [this.app.formCsrf(), ...this.pageGuard()], h(support.reply));
    this.http.post('/support/:id([0-9]+)/note', [this.app.formCsrf(), ...this.pageGuard()], h(support.note));
    this.http.post('/support/:id([0-9]+)/call', [this.app.formCsrf(), ...this.pageGuard()], h(support.call));
    this.http.post('/support/:id([0-9]+)/status', [this.app.formCsrf(), ...this.pageGuard()], h(support.setStatus));
    this.http.post('/support/:id([0-9]+)/assign', [this.app.formCsrf(), ...this.pageGuard()], h(support.assign));
    this.http.post('/support/:id([0-9]+)/priority', [this.app.formCsrf(), ...this.pageGuard()], h(support.priority));
    this.http.post('/support/:id([0-9]+)/follow-up', [this.app.formCsrf(), ...this.pageGuard()], h(support.followUp));
    this.http.post('/support/:id([0-9]+)/follow-up/:followUpId([0-9]+)/done', [this.app.formCsrf(), ...this.pageGuard()], h(support.followUpDone));
    this.http.post('/support/:id([0-9]+)/follow-up/:followUpId([0-9]+)/reopen', [this.app.formCsrf(), ...this.pageGuard()], h(support.followUpReopen));

    /* -------------------------------------------------- lease signing (stage 3)
     *
     * Three surfaces on one host, and the gates are what separates them, so the table is worth reading as an
     * argument rather than as forty lines.
     *
     * **The desk** (`/agreements…`, `/api/agreements…`) is a landlord's or an agency's own file. Every line is
     * `scopedPage()`/`scopedWrite()` or `apiReadGuard()`/`apiGuard()`, which means two things the desk then does not
     * have to repeat: there is a property in play, and `AgreementService` may trust `req.scope` to name whose
     * agreements it is allowed to see. The upload route is a form POST and takes `scopedWrite()` like the rest —
     * multer runs inside the handler, so no middleware is mounted here for it.
     *
     * **The ceremony** (`/sign/:token…`, `/copy/:token…`) has no session and must never ask for one. A tenant with a
     * link is not an ops user, and if any line below were wrapped in `pageGuard()` the flow would die at the only
     * step where the other side of the lease is a stranger. What those routes carry instead is the token itself —
     * 48 hex characters, matched by pattern so a short or padded value cannot reach a handler at all, and looked up
     * by digest. Writes get `ceremonyWrite()`. Reads get nothing, because `Cache-Control: no-store` is set in the
     * controller and the token is the whole authorisation.
     *
     * **The public register check** (`/verify`, `POST /api/verify`) is the only part of the ceremony that is not
     * token-gated: it takes a certificate code that somebody typed, not a credential they were given, so it is a
     * read of "does this document exist in our trail". The write is still `ceremonyWrite()` — there is no session to
     * check and none wanted, and a code-spending POST should not be issuable from another origin. The page is a GET
     * with no gate at all, because a landlord's ex-spouse verifying a lease is not a security event; what the
     * service returns is only what the certificate page already states.
     *
     * `CF_SIGNING_ENABLED=0` removes the routes instead of disabling them behind a guard. A desk that is switched off
     * but still mounted would answer "signing is not enabled" to a signer holding a live link, and that sentence is
     * a lie about a lease that exists; with no routes, they get a 404 and support gets a real question.
     */
    if (this.config.signingEnabled !== false) {
      // --- the desk, behind a host's session and their property scope --------
      this.http.get('/agreements', this.scopedPage(), h(agreements.index));
      this.http.get('/agreements/new', this.scopedPage(), h(agreements.newForm));
      this.http.post('/agreements', this.scopedWrite(), h(agreements.create));
      this.http.get('/agreements/:id([0-9]+)', this.scopedPage(), h(agreements.show));
      this.http.post('/agreements/:id([0-9]+)/document', this.scopedWrite(), h(agreements.upload));
      this.http.post('/agreements/:id([0-9]+)/generate', this.scopedWrite(), h(agreements.generate));
      this.http.post('/agreements/:id([0-9]+)/details', this.scopedWrite(), h(agreements.details));
      this.http.post('/agreements/:id([0-9]+)/party', this.scopedWrite(), h(agreements.addParty));
      // The no-JS half of the same button the desk's JSON `…/link` route is. It mints a fresh token and prints it
      // once into the page, because a token cannot be shown twice by design.
      this.http.post('/agreements/:id([0-9]+)/party/:signerId([0-9]+)/link', this.scopedWrite(), h(agreements.partyLink));
      this.http.post('/agreements/:id([0-9]+)/send', this.scopedWrite(), h(agreements.send));
      this.http.post('/agreements/:id([0-9]+)/remind', this.scopedWrite(), h(agreements.remind));
      this.http.post('/agreements/:id([0-9]+)/void', this.scopedWrite(), h(agreements.voidAgreement));
      this.http.post('/agreements/:id([0-9]+)/delete', this.scopedWrite(), h(agreements.discard));
      this.http.get('/agreements/:id([0-9]+)/executed.pdf', this.scopedPage(), h(agreements.executed));

      /**
       * The JSON desk surface, listed once and mounted twice.
       *
       * Mount one is the host's own console: reads behind `apiReadGuard()`, writes behind `apiGuard()`. Mount two is
       * `/internal/signing/…`, the peer surface the portal's host desk proxies to (`docs/ops-lease-signing.md` §6),
       * where the cookie is replaced by `X-Internal-Token` + `X-Acting-User` and the scope is resolved from that id
       * by `Scoped.internal()`.
       *
       * One list is the whole point. Two tables is how a desk ends up with a portal half that cannot place a
       * signature box, because the line was added where the feature was written and not where the other one lives —
       * and the guard pair is what makes the duplication safe: the internal mount cannot see a route the session
       * mount has, nor reach one the session mount lacks, and every handler still reads `req.scope` from
       * `MembershipService`, so a peer call is bounded by the same owner/member/agency rows as the person's own
       * session. The desk's permission test (`AgreementService.mayWorkDesk`) stays in the service for exactly that
       * reason: it now guards two doors with one rule.
       *
       * `[verb, path, handler, 'read' | 'write']`
       */
      const deskSurface = [
        ['get', '/agreements', agreements.apiList, 'read'],
        ['get', '/agreements/meta', agreements.apiMeta, 'read'],
        ['get', '/agreements/:id([0-9]+)', agreements.apiShow, 'read'],
        ['get', '/agreements/:id([0-9]+)/source.pdf', agreements.apiSource, 'read'],
        ['get', '/agreements/:id([0-9]+)/executed.pdf', agreements.apiExecuted, 'read'],
        ['post', '/agreements', agreements.apiCreate, 'write'],
        ['post', '/agreements/:id([0-9]+)/document', agreements.apiUpload, 'write'],
        ['post', '/agreements/:id([0-9]+)/generate', agreements.apiGenerate, 'write'],
        ['post', '/agreements/:id([0-9]+)/details', agreements.apiDetails, 'write'],
        ['post', '/agreements/:id([0-9]+)/party', agreements.apiAddParty, 'write'],
        ['post', '/agreements/:id([0-9]+)/party/:signerId([0-9]+)', agreements.apiEditParty, 'write'],
        ['post', '/agreements/:id([0-9]+)/party/:signerId([0-9]+)/remove', agreements.apiRemoveParty, 'write'],
        ['post', '/agreements/:id([0-9]+)/party/:signerId([0-9]+)/move', agreements.apiMoveParty, 'write'],
        ['post', '/agreements/:id([0-9]+)/party/:signerId([0-9]+)/link', agreements.apiPartyLink, 'write'],
        ['post', '/agreements/:id([0-9]+)/field', agreements.apiPlace, 'write'],
        ['post', '/agreements/:id([0-9]+)/field/:fieldId([0-9]+)/move', agreements.apiMoveField, 'write'],
        ['post', '/agreements/:id([0-9]+)/field/:fieldId([0-9]+)/remove', agreements.apiRemoveField, 'write'],
        ['post', '/agreements/:id([0-9]+)/fields/clear', agreements.apiClearFields, 'write'],
        ['post', '/agreements/:id([0-9]+)/auto', agreements.apiAutoPlace, 'write'],
        ['post', '/agreements/:id([0-9]+)/send', agreements.apiSend, 'write'],
        ['post', '/agreements/:id([0-9]+)/remind', agreements.apiRemind, 'write'],
        ['post', '/agreements/:id([0-9]+)/void', agreements.apiVoid, 'write'],
        ['post', '/agreements/:id([0-9]+)/copy-link', agreements.apiCopyLink, 'write'],
        ['post', '/agreements/:id([0-9]+)/delete', agreements.apiDiscard, 'write'],
      ];
      for (const [verb, sub, fn, kind] of deskSurface) {
        this.http[verb](`/api${sub}`, ...(kind === 'read' ? this.apiReadGuard() : this.apiGuard()), h(fn));
      }
      /**
       * The peer mirror. Skipped entirely when this console was built without an internal guard — the routes then
       * answer the framework 404, which is the same answer a portal gives a caller when its `/internal` desk was
       * never mounted, rather than a 500 from a guard that does not exist.
       *
       * Note what is *not* on `deskSurface`, and therefore not reachable this way: the ceremony (`/sign/:token`),
       * the public register (`/verify`), and every HTML page route. A tenant's signature is placed by the tenant,
       * in their own browser, against their own token — a service acting for a landlord must not be able to sign on
       * their behalf, and there is no route here that would let it try.
       */
      if (this.internalAuth) {
        for (const [verb, sub, fn] of deskSurface) {
          this.http[verb](`/internal/signing${sub}`, ...this.internalSigning(), h(fn));
        }
      }

      // --- the ceremony, for a signer who has a link and no account ---------
      this.http.get('/sign/:token([0-9a-fA-F]{48})', h(sign.ceremony));
      this.http.get('/sign/:token([0-9a-fA-F]{48})/document.pdf', h(sign.document));
      this.http.get('/sign/:token([0-9a-fA-F]{48})/signed.pdf', h(sign.signedPdf));
      this.http.get('/sign/:token([0-9a-fA-F]{48})/status', h(sign.status));
      this.http.post('/sign/:token([0-9a-fA-F]{48})/code', this.ceremonyWrite(), h(sign.code));
      this.http.post('/sign/:token([0-9a-fA-F]{48})/verify', this.ceremonyWrite(), h(sign.verify));
      this.http.post('/sign/:token([0-9a-fA-F]{48})/decline', this.ceremonyWrite(), h(sign.decline));
      this.http.post('/sign/:token([0-9a-fA-F]{48})', this.ceremonyWrite(), h(sign.sign));
      this.http.get('/copy/:token([0-9a-fA-F]{48})', h(sign.copy));
      this.http.get('/copy/:token([0-9a-fA-F]{48})/document.pdf', h(sign.copyPdf));

      // --- the public register check ---------------------------------------
      this.http.get('/verify', h(sign.verifyPage));
      this.http.post('/api/verify', this.ceremonyWrite(), h(sign.apiVerify));
    }

    this.http.use(this.app.notFound());
    this.http.use(this.app.errorHandler());
    return this;
  }
}

module.exports = { Router };
