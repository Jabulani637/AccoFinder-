'use strict';
const { Config } = require('./core/Config');
const { Logger } = require('./core/Logger');
const { Db } = require('./core/Db');
const { IdentityClient } = require('./core/IdentityClient');
const { PaymentsClient } = require('./core/PaymentsClient');
const { ProviderClient } = require('./core/ProviderClient');
const { PortalClient } = require('./core/PortalClient');
const { NotifyClient } = require('./core/NotifyClient');
const { SessionAuth } = require('./core/SessionAuth');
const { InternalAuth } = require('./core/InternalAuth');
const { Scoped } = require('./core/Scoped');
const { Documents } = require('./core/Documents');
const { SigningFiles } = require('./core/SigningFiles');
const { PdfDesk } = require('./core/PdfDesk');
const { ClientAddress } = require('./core/ClientAddress');
const { App } = require('./core/App');
const { Router } = require('./core/Router');

const { OrgRepo } = require('./repositories/OrgRepo');
const { DashboardRepo } = require('./repositories/DashboardRepo');
const { BookingRepo } = require('./repositories/BookingRepo');
const { HousekeepingRepo } = require('./repositories/HousekeepingRepo');
const { DocumentRepo } = require('./repositories/DocumentRepo');
const { FinanceRepo } = require('./repositories/FinanceRepo');
const { AgencyRepo } = require('./repositories/AgencyRepo');
const { StatementRepo } = require('./repositories/StatementRepo');
const { LeadRepo } = require('./repositories/LeadRepo');
const { SupportRepo } = require('./repositories/SupportRepo');
const { CategoryRepo } = require('./repositories/CategoryRepo');
const { DeskSyncRepo } = require('./repositories/DeskSyncRepo');
const { PendingItemRepo } = require('./repositories/PendingItemRepo');
/** The register's audit trail (`staff.user_admin_log`) and the moderation log (`staff.review_log`), both moved
 *  here with the surfaces that write them. The schema prefixes stay: renaming either table would be a migration
 *  on a live database for a word, and would split the platform's history the moment one desk used the new name. */
const { AdminLogRepo } = require('./repositories/AdminLogRepo');
const { ReviewRepo } = require('./repositories/ReviewRepo');
/** The platform's own employee register (`ops.staff_invite`, `ops.staff_account`), Stage 3's surface. The schema
 *  prefixes stay as they are: `staff_account` lives in `ops` and its audit rows in `staff`, which is the shape the
 *  migration created and the audit feed already reads. */
const { StaffInviteRepo } = require('./repositories/StaffInviteRepo');
const { StaffAccountRepo } = require('./repositories/StaffAccountRepo');

const { MembershipService } = require('./services/MembershipService');
const { DashboardService } = require('./services/DashboardService');
const { BookingService } = require('./services/BookingService');
const { HousekeepingService } = require('./services/HousekeepingService');
const { VaultService } = require('./services/VaultService');
const { FinanceService } = require('./services/FinanceService');
const { AgencyService } = require('./services/AgencyService');
const { StatementService } = require('./services/StatementService');
const { LeadService } = require('./services/LeadService');
const { SupportService } = require('./services/SupportService');
const { ApplicationQueueService } = require('./services/ApplicationQueueService');
const { DeskSyncService } = require('./services/DeskSyncService');
const { InboxService } = require('./services/InboxService');
/* The three administration surfaces that came over from the staff desk (roles brief §8): the member register, the
   provider board, listing moderation. Each is one service plus one controller, and each keeps the staff desk's
   split between what a reviewer may read and what only an administrator may change. */
const { UserAdminService } = require('./services/UserAdminService');
const { ProviderBoardService } = require('./services/ProviderBoardService');
const { ListingReviewService } = require('./services/ListingReviewService');
const { AuditFeedService } = require('./services/AuditFeedService');
/**
 * The staff register (docs/ops-stage-3-staff-register.md). One service, two jobs that must not disagree: the desk
 * an operator works, and the answer (`gate()`) every protected route asks. It is built here rather than inside the
 * door because the door is constructed before the repositories — `SessionAuth` has no database in its future — so
 * `server.js` hands it over below with `useStaffRegister()`.
 */
const { StaffRegisterService } = require('./services/StaffRegisterService');
/**
 * Lease signing (docs/ops-lease-signing.md).
 *
 * Three objects that only this surface uses, and one dependency pair that explains the ordering. `SigningFiles`
 * cannot share `Documents` because a signed lease is evidence rather than a compliance upload — see the header of
 * core/SigningFiles.js. `LeaseTemplate` and `AgreementService` are built from the same `PdfDesk` on purpose: the
 * template prints a signature block whose rule is at a measured y, and the desk stamps into that block using the
 * same coordinate model, so two instances of the geometry would be two chances for the paper and the stamp to
 * disagree.
 */
const { AgreementRepo } = require('./repositories/AgreementRepo');
const { LeaseTemplate } = require('./services/LeaseTemplate');
const { AgreementService } = require('./services/AgreementService');

const { AuthController } = require('./controllers/AuthController');
const { DashboardController } = require('./controllers/DashboardController');
const { StaffController } = require('./controllers/StaffController');
const { InviteController } = require('./controllers/InviteController');
const { FrontDeskController } = require('./controllers/FrontDeskController');
const { HousekeepingController } = require('./controllers/HousekeepingController');
const { DocumentController } = require('./controllers/DocumentController');
const { FinanceController } = require('./controllers/FinanceController');
const { AgencyController } = require('./controllers/AgencyController');
const { StatementController } = require('./controllers/StatementController');
const { LeadController } = require('./controllers/LeadController');
const { SupportController } = require('./controllers/SupportController');
const { ApplicationQueueController } = require('./controllers/ApplicationQueueController');
const { UserAdminController } = require('./controllers/UserAdminController');
const { ProviderController } = require('./controllers/ProviderController');
const { ReviewController } = require('./controllers/ReviewController');
const { AuditController } = require('./controllers/AuditController');
const { InboxController } = require('./controllers/InboxController');
const { StaffRegisterController } = require('./controllers/StaffRegisterController');
/** The two lease-signing controllers: the desk behind the host's session, and the ceremony behind a signer's link. */
const { AgreementController } = require('./controllers/AgreementController');
const { SignController } = require('./controllers/SignController');

/**
 * OpsPortal — composition root for services/ops (ops.accofinder.test).
 *
 * The accommodation operations portal: front desk (bookings, guest register,
 * folios, receipts), housekeeping board, compliance document vault, cash-up and
 * monthly reports — worked by the owner, their manager and their housekeepers.
 *
 * Layering, top to bottom:
 *   Router → Controllers → Services → Repositories → Db (ops schema)
 * Identity is HTTP only (account §1 + §4); no query against the account schema.
 */
class OpsPortal {
  constructor(overrides = {}) {
    this.config = overrides.config || new Config();
    this.logger = overrides.logger || new Logger(this.config.serviceName);

    /**
     * Set the address rule before anything can take a request.
     *
     * `ClientAddress` holds module-level settings, so the boot call is the only chance to make the evidence trail
     * match the deployment. The two lists are parsed here rather than passed straight through: `Config` carries the
     * App Setting as the string an operator typed, and `configure()` ignores anything that is not an array, so
     * handing it `CF_TRUSTED_PROXIES` as text would have left the platform walking an empty proxy list while the
     * setting looked perfectly applied.
     */
    ClientAddress.configure(
      this.config.ipStrategy,
      ClientAddress.parseTrustList(this.config.trustedProxies),
      ClientAddress.parseHeaderList(this.config.ipHeaders),
    );

    this.db = new Db(this.config.db, this.logger, 'ops');

    this.identity = overrides.identity || new IdentityClient({ config: this.config, logger: this.logger });
    this.payments = overrides.payments || new PaymentsClient({ config: this.config, logger: this.logger });
    /** The provider desk, for the publication a desk approval owes it (CONTRACTS §8.2, brief §6). */
    this.provider = overrides.provider || new ProviderClient({ config: this.config, logger: this.logger });
    /**
     * The host desk, for the listing a moderation decision is made about (CONTRACTS §8.1). `PortalClient` dials
     * `CF_PORTAL`, which is how the staff desk reached it before the surface moved here.
     */
    this.portal = overrides.portal || new PortalClient({ config: this.config, logger: this.logger });
    /** notify, for the sentence a decision owes the person on the other side of it (CONTRACTS §6). */
    this.notify = overrides.notify || new NotifyClient({ config: this.config, logger: this.logger });
    this.auth = new SessionAuth({ identity: this.identity, config: this.config, logger: this.logger });

    this.repos = {
      org: new OrgRepo({ db: this.db }),
      dashboard: new DashboardRepo({ db: this.db }),
      bookings: new BookingRepo({ db: this.db }),
      housekeeping: new HousekeepingRepo({ db: this.db }),
      documents: new DocumentRepo({ db: this.db }),
      finance: new FinanceRepo({ db: this.db }),
      agency: new AgencyRepo({ db: this.db }),
      statements: new StatementRepo({ db: this.db }),
      leads: new LeadRepo({ db: this.db }),
      support: new SupportRepo({ db: this.db }),
      categories: new CategoryRepo({ db: this.db }),
      /** The outbox behind a desk decision (`ops.desk_sync`), this schema's only table for it. */
      deskSync: new DeskSyncRepo({ db: this.db }),
      /** The approvals inbox cache (`ops.pending_item`) — the only table the reconciler writes. */
      pendingItems: new PendingItemRepo({ db: this.db }),
      /** The two administration logs, kept in the schema that created them — see repositories/AdminLogRepo.js. */
      adminLog: new AdminLogRepo({ db: this.db }),
      reviews: new ReviewRepo({ db: this.db }),
      /** The register's two tables: what waits for an account, and what one produced. */
      staffInvites: new StaffInviteRepo({ db: this.db }),
      staffSeats: new StaffAccountRepo({ db: this.db }),
      /** The signing desk's four `signing.*` tables — see repositories/AgreementRepo.js. */
      agreements: new AgreementRepo({ db: this.db }),
    };
    this.files = new Documents({ config: this.config, logger: this.logger });

    /**
     * The two objects the lease desk owns, and why they are not the two the vault owns.
     *
     * `signingFiles` is a second storage root beside the compliance vault on purpose: a signed lease is evidence, it
     * has to outlive the property it was written about, and a sweep that clears a property's documents must not be
     * able to destroy it (core/SigningFiles.js). `pdfDesk` is one instance shared by the template and the service so
     * the printed signature block and the stamp that lands in it are measured by the same geometry — two instances
     * would be two chances for the paper and the ink to disagree.
     */
    this.signingFiles = new SigningFiles({ config: this.config, logger: this.logger });
    this.pdfDesk = new PdfDesk({ config: this.config, logger: this.logger });

    /**
     * The peer sync behind the approval queue (brief §6). Built before the services map because the queue takes it
     * and it takes nothing from any other service: identity for the authoritative re-read, provider for the push,
     * its own repository for the outbox.
     */
    const deskSync = new DeskSyncService({
      repo: this.repos.deskSync, provider: this.provider, identity: this.identity,
      logger: this.logger, config: this.config,
    });
    this.deskSync = deskSync;

    /**
     * The approvals inbox (docs/ops-stage-2-approvals-inbox.md). It sits beside `deskSync` rather than inside it
     * because the two timers answer opposite questions: the drain *pushes* a decision ops already made to a peer,
     * the reconciler *pulls* what each desk is still waiting on and caches it here. Neither decides anything, and
     * the inbox in particular has no route that could.
     *
     * `identity` goes in for the one source this host may not read with SQL — role applications live in the
     * `account` schema, and the layering line above ("Identity is HTTP only … no query against the account
     * schema") is what makes that source an HTTP read rather than a seventh query.
     */
    const inbox = new InboxService({
      repo: this.repos.pendingItems, db: this.db, identity: this.identity,
      logger: this.logger, config: this.config,
    });
    this.inbox = inbox;

    /**
     * The staff register, and the gate the doors consult (docs/ops-stage-3-staff-register.md §6).
     *
     * Built here rather than inside `SessionAuth` for the layering reason the file states at the top: identity is
     * HTTP, repositories come after the door, and the door must be constructible without a database for the tests
     * that build it bare. `pendingItems` goes in for §3.2's offboarding promise — ending a seat releases the inbox
     * claims it held — which is the one place the register and the queue touch each other, and it is a write against
     * this host's own cache rather than a decision about a desk it does not own.
     */
    const staffRegister = new StaffRegisterService({
      invites: this.repos.staffInvites, seats: this.repos.staffSeats,
      adminLog: this.repos.adminLog, identity: this.identity, pendingItems: this.repos.pendingItems,
      config: this.config, logger: this.logger,
    });
    this.staffRegister = staffRegister;
    // Now the door can ask it. `SessionAuth` was built above with no register, and every door treats that as
    // `off`, so an exception here would leave the console serving the pre-Stage-3 answers rather than none.
    this.auth.useStaffRegister(staffRegister);

    /**
     * The lease desk and the signing ceremony, in one service (docs/ops-lease-signing.md).
     *
     * One object holds both halves because they are the same state machine seen from two sides: `send()` on the desk
     * is what `open()` on the ceremony is answering, and `sign()` has to know what the desk was promised about order,
     * fields and the certificate. Splitting them would put the rule "every party in sequence has signed" in two
     * places, and a signing platform whose two halves disagree about completion is worse than one with no platform.
     *
     * `identity` goes in for the one thing this host may not read with SQL — a party who is also an account should
     * have their name and email prefilled from the register rather than typed by the host who invited them. `notify`
     * is the four `agreement.*` kinds (CONTRACTS §6); it is optional on the constructor, and the desk still works
     * without it, because an unreachable notify must not be able to stop a lease that is already in front of a
     * signer.
     */
    const agreements = new AgreementService({
      config: this.config, logger: this.logger,
      repo: this.repos.agreements, files: this.signingFiles, pdf: this.pdfDesk,
      notify: this.notify, identity: this.identity,
      template: new LeaseTemplate({ config: this.config, logger: this.logger }),
    });
    this.agreements = agreements;

    this.services = {
      membership: new MembershipService({
        org: this.repos.org, agency: this.repos.agency,
        identity: this.identity, config: this.config, logger: this.logger,
      }),
      dashboard: new DashboardService({
        dashboard: this.repos.dashboard, org: this.repos.org, config: this.config, logger: this.logger,
      }),
      bookings: new BookingService({ bookings: this.repos.bookings, db: this.db, logger: this.logger }),
      housekeeping: new HousekeepingService({ housekeeping: this.repos.housekeeping, logger: this.logger }),
      vault: new VaultService({ documents: this.repos.documents, files: this.files, logger: this.logger }),
      finance: new FinanceService({ finance: this.repos.finance, logger: this.logger }),
      agencies: new AgencyService({
        agency: this.repos.agency, org: this.repos.org,
        identity: this.identity, config: this.config, logger: this.logger,
      }),
      statements: new StatementService({
        statements: this.repos.statements, payments: this.payments, logger: this.logger,
      }),
      leads: new LeadService({
        leads: this.repos.leads, agency: this.repos.agency, logger: this.logger,
      }),
      /**
       * The platform's own help desk (§15). Not a premises feature: a customer of AccoFinder
       * asking AccoFinder, so it sits on this site next to the platform-staff pages and is
       * administrator-only — the queue holds every customer's tickets. `config` goes in because the
       * tier it enforces is a configured vocabulary (brief §3, #59), not a word compare.
       */
      support: new SupportService({
        support: this.repos.support, identity: this.identity,
        payments: this.payments, config: this.config, logger: this.logger,
      }),
      /**
       * The desk-approval queue (brief §8). No repository of its own: the rows, the decision and the grant that
       * follows it all belong to the account service, and this service only shapes them for a reviewer. The two
       * reads it makes locally are the trade vocabulary (repositories/CategoryRepo.js) and the outbox row that
       * says whether a decision reached the directory (repositories/DeskSyncRepo.js).
       */
      applications: new ApplicationQueueService({
        identity: this.identity, categories: this.repos.categories,
        logger: this.logger, config: this.config, deskSync,
      }),
      /**
       * The member register (roles brief §8). It has no table of its own either — every change to a member is an
       * HTTP call to account, and `staff.user_admin_log` only records what came back, including the refusals.
       */
      userAdmin: new UserAdminService({
        identity: this.identity, adminLog: this.repos.adminLog,
        config: this.config, logger: this.logger,
      }),
      /** The provider board: the directory's profile plus the grant that lets it be listed. */
      providerBoard: new ProviderBoardService({
        provider: this.provider, identity: this.identity, db: this.db,
        logger: this.logger, config: this.config, notify: this.notify,
      }),
      /** Listing moderation: the host's submission, the decision, and the log that proves who made it. */
      listingReview: new ListingReviewService({
        reviews: this.repos.reviews, portal: this.portal, identity: this.identity,
        notify: this.notify, config: this.config, logger: this.logger,
      }),
      /**
       * The audit log: the moderation decisions and the register writes, side by side. Read-only by design — the
       * two tables are written by the surfaces above, and this service only ever selects from them.
       */
      audit: new AuditFeedService({
        adminLog: this.repos.adminLog, reviews: this.repos.reviews,
        identity: this.identity, logger: this.logger,
      }),
      /**
       * The queue of everything the platform owes somebody. Registered as a service because the page and the
       * timer are the same object on purpose: "recount now" runs the identical `reconcile()` the interval runs, so
       * what a reviewer sees after clicking is what the schedule would have produced.
       */
      inbox,
      /**
       * The employee register. Registered as a service because the page and the door ask it the same questions —
       * `overview()` for the operator, `gate()` for every protected route — and two objects answering that pair is
       * how a page comes to advertise a desk its own middleware refuses.
       */
      staffRegister,
      /**
       * The lease desk and the ceremony. Registered because the page, the API and the timer are one object: a desk
       * that showed a completion bar computed somewhere else is a desk that would be wrong on the day it mattered.
       */
      agreements,
    };

    /**
     * The two halves of the door a peer service comes through, split the same way portal splits its own
     * (`services/portal/src/Portal.js:840`): one guard proves the machine, the other resolves the person the caller
     * named. `identity` goes into `Scoped` for that second half — an internal request carries an id, not a session,
     * and only account can say who that id is — and `logger` because a refused acting-user is the one thing an
     * operator needs to see in the log during a portal outage.
     */
    this.internalAuth = new InternalAuth({ config: this.config, logger: this.logger });
    this.scoped = new Scoped({
      membership: this.services.membership, identity: this.identity, logger: this.logger,
    });

    this.controllers = {
      auth: new AuthController({
        config: this.config, auth: this.auth, identity: this.identity, db: this.db, logger: this.logger,
      }),
      dashboard: new DashboardController({ dashboard: this.services.dashboard }),
      staff: new StaffController({ membership: this.services.membership }),
      invite: new InviteController({ membership: this.services.membership, config: this.config }),
      frontDesk: new FrontDeskController({ bookings: this.services.bookings }),
      housekeeping: new HousekeepingController({ housekeeping: this.services.housekeeping }),
      documents: new DocumentController({
        vault: this.services.vault, files: this.files, config: this.config,
      }),
      finance: new FinanceController({ finance: this.services.finance }),
      agencies: new AgencyController({
        agencies: this.services.agencies, membership: this.services.membership, config: this.config,
      }),
      statements: new StatementController({
        statements: this.services.statements, membership: this.services.membership, config: this.config,
      }),
      leads: new LeadController({ leads: this.services.leads }),
      support: new SupportController({ support: this.services.support }),
      applications: new ApplicationQueueController({ applications: this.services.applications }),
      users: new UserAdminController({ users: this.services.userAdmin }),
      providers: new ProviderController({ providerBoard: this.services.providerBoard }),
      review: new ReviewController({ review: this.services.listingReview }),
      audit: new AuditController({ audit: this.services.audit }),
      /** The approvals inbox page. `config` goes in because the buttons it shows are a configured vocabulary. */
      inbox: new InboxController({ inbox: this.services.inbox, config: this.config }),
      /** The staff register page, its seat page, and the public offer page. */
      staffRegister: new StaffRegisterController({
        register: this.services.staffRegister, config: this.config,
      }),
      /**
       * The two halves of lease signing, deliberately two controllers rather than one.
       *
       * `agreements` works behind a host's session and its scope; `sign` works behind a stranger's token and has no
       * session to ask. They share a service and nothing else — not a guard, not a redirect, not an error shape — and
       * one controller holding both is how a public page ends up reading `req.user` by accident.
       * `files` goes to the desk for the upload route's multer instance (core/SigningFiles.js `uploader()`).
       */
      agreements: new AgreementController({
        agreements: this.services.agreements, config: this.config, files: this.signingFiles,
      }),
      sign: new SignController({ agreements: this.services.agreements, config: this.config }),
    };

    this.app = new App({ config: this.config, logger: this.logger, auth: this.auth });
    this.router = new Router({
      app: this.app, auth: this.auth, scoped: this.scoped, config: this.config, controllers: this.controllers,
      internalAuth: this.internalAuth,
    });
  }

  async start() {
    process.on('unhandledRejection', (reason) => {
      this.logger.error(`unhandled rejection: ${reason && reason.stack ? reason.stack : reason}`);
    });
    process.on('uncaughtException', (err) => {
      this.logger.error(`uncaught exception: ${err && err.stack ? err.stack : err.message}`);
    });

    await this.db.ping();
    this.router.register();
    this.server = await this.app.listen();
    this.startDeskSync();
    this.startInboxSweep();
    this.startSigningSweep();
    this.onSignal();
    return this.server;
  }

  /**
   * The drain. This is the platform's first background timer, so it is worth stating why this one is allowed:
   * a queue nobody sweeps is a queue that only works when the peer happened to be up, and "the reviewer approved
   * them three days ago and hosts still cannot find them" is precisely the failure brief §6 exists to remove.
   *
   * `CF_DESK_SYNC_INTERVAL_MS=0` switches it off and leaves the manual retry button, which is the shape an operator
   * wants during an incident: the rows keep collecting what is owed, and one pass clears them when the peer returns.
   *
   * Both handles are unref'd, because the listening socket is what keeps this process alive — a timer that also
   * held it would make a shutdown wait for the next tick.
   */
  startDeskSync() {
    const ms = this.config.deskSyncIntervalMs;
    if (!ms) {
      this.logger.info('desk_sync timer off (CF_DESK_SYNC_INTERVAL_MS=0) — owed rows wait for the retry button');
      return null;
    }
    const sweep = () => this.deskSync.drain()
      .catch((err) => this.logger.error(`desk_sync sweep threw: ${err.message}`));
    this.deskSyncTimers = [
      // A short catch-up pass after boot: a provider desk that was down while ops restarted should be cleared
      // immediately, not one interval later.
      setTimeout(sweep, Math.min(5000, ms)),
      setInterval(sweep, ms),
    ];
    for (const timer of this.deskSyncTimers) {
      if (timer && timer.unref) timer.unref();
    }
    this.logger.info(`desk_sync drains every ${ms}ms (batch ${this.config.deskSyncBatch}, ${this.config.deskSyncMaxAttempts} attempts)`);
    return this.deskSyncTimers;
  }

  /**
   * The inbox rebuild — the same timer shape as `startDeskSync()`, for the same reasons, with one difference worth
   * naming: this sweep only ever writes `ops.pending_item`, so switching it off costs freshness and nothing else.
   * The queue stays readable during an outage of any peer, because the rows it shows are already here.
   *
   * `CF_INBOX_INTERVAL_MS=0` leaves the "recount now" button, which is what a reviewer needs while a peer desk is
   * being restarted: six reads a minute against a service that is already struggling is not a fair price for a
   * fresher number, and one pass by hand is worth ten that were skipped.
   *
   * The boot pass is deliberately slower to arrive than the drain's (15s against 5s): at restart every desk is
   * dialling every other, and the inbox is the only timer whose absence for a quarter of a minute changes nothing
   * for anybody.
   */
  startInboxSweep() {
    const ms = this.config.inboxIntervalMs;
    if (!ms) {
      this.logger.info('inbox timer off (CF_INBOX_INTERVAL_MS=0) — the queue waits for the recount button');
      return null;
    }
    const sweep = () => this.inbox.reconcile({ trigger: 'timer' })
      .catch((err) => this.logger.error(`inbox sweep threw: ${err.message}`));
    this.inboxTimers = [
      setTimeout(sweep, Math.min(15000, ms)),
      setInterval(sweep, ms),
    ];
    for (const timer of this.inboxTimers) {
      if (timer && timer.unref) timer.unref();
    }
    this.logger.info(`inbox rebuilds every ${ms}ms (stale at ${this.config.inboxStaleHours}h, prune keeps ${this.config.inboxRetentionDays}d)`);
    return this.inboxTimers;
  }

  /**
   * The expiry sweep for unsigned lease requests.
   *
   * This is the third timer and the only one that writes nothing outside its own schema, which is the reason it is
   * allowed to exist at all: `expireOverdue()` flips `signing.agreement.status` to `expired`, closes that request's
   * open signer rows and appends one `signing.event` line. It does not dial a peer, and it does not delete a byte —
   * the paper and the evidence trail stay for the retention period whether anybody signed or not.
   *
   * It is also not the security boundary, and the comment on `CF_SIGNING_SWEEP_MS` says so: every desk and ceremony
   * read re-checks `expires_at` against the clock, so a stopped timer leaves the platform refusing expired links.
   * What it costs is truthfulness — the row would keep saying `sent` while behaving as closed, and a status column
   * that lies is the thing an operator sorts by.
   *
   * `CF_SIGNING_ENABLED=0` switches the surface off, so the sweep goes off with it: an expiry pass for a desk nobody
   * can reach would still be writing event rows, which is noise in the one table that has to stay readable.
   */
  startSigningSweep() {
    const ms = this.config.signingSweepMs;
    if (!ms || this.config.signingEnabled === false) {
      this.logger.info('signing expiry timer off (CF_SIGNING_SWEEP_MS=0 or CF_SIGNING_ENABLED=0)');
      return null;
    }
    const sweep = () => this.services.agreements.expireOverdue({ limit: 50 })
      .catch((err) => this.logger.error(`signing sweep threw: ${err.message}`));
    this.signingTimers = [
      // Boot pass shortly after the socket opens: a lease that expired while ops was being redeployed should read as
      // expired the moment the desk does, not an hour into the next host's shift.
      setTimeout(sweep, Math.min(8000, ms)),
      setInterval(sweep, ms),
    ];
    for (const timer of this.signingTimers) {
      if (timer && timer.unref) timer.unref();
    }
    this.logger.info(`signing expiry sweeps every ${ms}ms (links live ${this.config.signingLinkDays}d)`);
    return this.signingTimers;
  }

  onSignal() {
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.once(signal, async () => {
        this.logger.info(`${signal} — shutting down`);
        await this.stop();
        process.exit(0);
      });
    }
  }

  async stop() {
    for (const timer of this.deskSyncTimers || []) clearTimeout(timer);
    this.deskSyncTimers = null;
    /* `clearTimeout` cancels an interval as well: both handles come from the same id space, and a pass that fired
       while shutdown was running would otherwise hold a query open against a pool about to close. */
    for (const timer of this.inboxTimers || []) clearTimeout(timer);
    this.inboxTimers = null;
    for (const timer of this.signingTimers || []) clearTimeout(timer);
    this.signingTimers = null;
    if (this.server) await this.app.close();
    await this.db.close();
  }
}

if (require.main === module) {
  const portal = new OpsPortal();
  portal.start().catch((err) => {
    process.stderr.write(`[ops] FATAL ${err.stack || err.message}\n`);
    process.exit(1);
  });
}

module.exports = { OpsPortal };
