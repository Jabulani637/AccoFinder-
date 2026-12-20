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
  constructor({ app, auth, scoped, config, controllers }) {
    this.app = app;
    this.auth = auth;
    this.scoped = scoped;
    this.config = config;
    this.c = controllers;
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

  register() {
    const { auth, dashboard, staff, invite, frontDesk, housekeeping, documents, finance, agencies, statements, leads, support, applications } = this.c;
    const { users, providers, review, audit, inbox } = this.c;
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

    // --- public agency invite accept page ----------------------------------
    this.http.get('/agency-invite/:token([0-9a-fA-F]{48})', h(agencies.invitePage));
    this.http.post('/agency-invite/:token([0-9a-fA-F]{48})', this.app.formCsrf(), h(agencies.inviteAccept));

    // --- public invite accept page ----------------------------------------
    this.http.get('/invite/:token([0-9a-fA-F]{48})', h(invite.page));
    this.http.post('/invite/:token([0-9a-fA-F]{48})', this.app.formCsrf(), h(invite.accept));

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

    this.http.use(this.app.notFound());
    this.http.use(this.app.errorHandler());
    return this;
  }
}

module.exports = { Router };
