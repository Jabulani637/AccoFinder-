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

  register() {
    const { auth, dashboard, staff, invite, frontDesk, housekeeping, documents, finance, agencies, statements, leads, support, applications } = this.c;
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
