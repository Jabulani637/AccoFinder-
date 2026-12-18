'use strict';
const { Charge } = require('../models/Charge');
const { Payout } = require('../models/Payout');
const { Mandate } = require('../models/Mandate');
const { ChargeService } = require('./ChargeService');
const { Money } = require('../core/Money');
const { HttpError } = require('../core/HttpError');
const { IdentityClient } = require('../core/IdentityClient');
const { Validators } = require('../core/Validators');

/**
 * BillingService — reads, for the pages and JSON APIs a browser is allowed to see:
 * `GET /api/mine/billing`, the `/` billing page, and `GET /api/mine/invoices/:id`.
 *
 * Two rules shape everything here:
 *   1. Every query is filtered by the caller's own user id (CONTRACTS §4 "each role sees
 *      only its own money"); there is no "show me everyone" path outside the staff-only
 *      ones, and staff get the same ledger rather than a back door.
 *   2. The page is the SAME design for every role but a DIFFERENT product: a seeker sees
 *      deposits, holding fees and application fees, a landlord sees plans and job
 *      invoices, a provider sees earnings and payouts. `roleLens()` is that framing,
 *      nothing more.
 *
 * It never mutates money state — the reads come from repositories, the writes live in
 * ChargeService / PayoutService / SubscriptionService / WebhookService.
 */
class BillingService {
  constructor({ db, config, logger, identity, charges, payouts, subscriptions, payers, plans, ledger, chargeSvc, subscriptionSvc, gateway, rent = null }) {
    this.db = db;
    this.config = config;
    this.logger = logger.child ? logger.child('billing') : logger;
    this.identity = identity;
    this.charges = charges;
    this.payouts = payouts;
    this.subscriptions = subscriptions;
    this.payers = payers;
    this.plans = plans;
    this.ledger = ledger;
    this.chargeSvc = chargeSvc;
    this.subscriptionSvc = subscriptionSvc;
    this.gateway = gateway;
    // The obligation rail (RentService). Optional: a billing page without it is a billing page that simply
    // has no rent on it, which is what a deployment that has not switched the rail on should look like.
    this.rent = rent;
  }

  static toId(user) {
    const id = Validators.positiveId(user && user.id);
    if (!id) throw HttpError.unauthenticated('Sign in again to continue');
    return id;
  }

  /**
   * Role framing for the billing page: same components, different product per desk.
   *
   * Chosen from the grants, not from `account.users.role` (#59, brief §3). The mirror can name one desk on a member
   * who holds two — the host who was later approved as a tradesperson, the building manager approved to host whose
   * row still reads `manager` because §3 lets a grant be added without relabelling anybody — and the wrong lens here
   * hides money that is really theirs. Precedence is staff, then host, then provider: staff is the widest ledger,
   * and a member who holds both money desks gets the landlord's framing with the payouts switched on beside it
   * rather than one desk answering for the other.
   *
   * `seeker` keeps a word test, and says so: no column backs it, every account is a resident by default, and an
   * unrecognised word still falls to the plain default exactly as it did before this method asked a grant.
   */
  static roleLens(user) {
    const role = String((user && user.role) || '').toLowerCase();
    const caps = IdentityClient.capabilities(user || {});
    const lenses = {
      seeker: {
        app: 'payments',
        title: 'Payments, deposits & rent',
        blurb: 'What you owe to live here: the rent and the agreed extras your host bills you for, plus the application fee and the holding fee that took the place off the market. Every payment below is one the platform raised for you — you never type an amount, you only ever choose to pay less than you owe.',
        show_plans: false,
        show_payouts: false,
        show_rent: true,
        rent_as: 'owing',
        primary_kinds: ['rent', 'application_fee', 'holding_fee', 'deposit'],
      },
      landlord: {
        app: 'payments',
        title: 'Rent, plans & billing',
        blurb: 'The rent your guests have paid and the rent still outstanding, your landlord plan, the provider job invoices you pay through AccoFinder, and your premium email/SMS usage.',
        show_plans: true,
        show_payouts: false,
        show_rent: true,
        rent_as: 'collected',
        primary_kinds: ['plan', 'invoice', 'usage'],
      },
      provider: {
        app: 'payments',
        title: 'Earnings & payouts',
        blurb: 'What AccoFinder paid into your bank account, with the platform commission shown on every line.',
        show_plans: false,
        show_payouts: true,
        show_rent: false,
        rent_as: null,
        primary_kinds: [],
      },
      staff: {
        app: 'payments',
        title: 'Billing ledger',
        blurb: 'Your own account money plus the staff controls: refunds and plan configuration read the same ledger the portals see.',
        show_plans: true,
        show_payouts: true,
        show_rent: true,
        rent_as: 'both',
        primary_kinds: [],
      },
      admin: {
        app: 'payments',
        title: 'Billing ledger',
        blurb: 'Your own account money plus the staff controls: refunds and plan configuration read the same ledger the portals see.',
        show_plans: true,
        show_payouts: true,
        show_rent: true,
        rent_as: 'both',
        primary_kinds: [],
      },
    };
    const lens = caps.includes('staff') || caps.includes('admin')
      ? lenses.staff
      : caps.includes('host')
        ? { ...lenses.landlord, show_payouts: caps.includes('provider') }
        : caps.includes('provider')
          ? lenses.provider
          : role === 'seeker'
            ? lenses.seeker
            : null;
    return lens || {
      app: 'payments',
      title: 'Your payments',
      blurb: 'Charges raised for your account and anything paid out to it.',
      show_plans: false,
      show_payouts: false,
      show_rent: false,
      rent_as: null,
      primary_kinds: [],
    };
  }

  /** Gateway status for the page's pill — synchronously, no network call in a read. */
  gatewayState() {
    const name = this.gateway.name;
    const stub = name === 'stub';
    // The three sentences a member can act on. Adapter class names, webhook plumbing and the
    // environment key that switches them belong in /api/ready and the boot line, not in the sidebar
    // of a page a landlord's guest reads.
    const detail = stub
      ? 'A test gateway is in place, so nothing here contacts a bank and no money moves.'
      : name === 'unconfigured'
        ? 'Online payment is not switched on for this deployment yet, so a bill cannot be settled from here.'
        : 'Cards, transfers and refunds run through the payment gateway.';
    return {
      name,
      live: !!this.gateway.isLive,
      stub,
      // The pill's word: the adapter name is for operators, and a member reading "unconfigured"
      // learns nothing they can do anything about.
      label: stub ? 'Test payments' : name === 'unconfigured' ? 'Payments off' : 'Live payments',
      configured: name !== 'unconfigured',
      currency: this.config.currency,
      detail,
      breaker: this.gateway.breaker ? this.gateway.breaker.stateJson() : null,
    };
  }

  /** GET /api/mine/billing — everything the billing page renders, in one round trip. */
  async overview(user, { status = null, kind = null } = {}) {
    const userId = BillingService.toId(user);
    // The status tabs and the kind chips on `/` ask for exactly the filter `GET /api/mine/charges` takes,
    // so it is applied here rather than echoed back as the highlighted tab. A tab that only changes its own
    // colour is a tab that lies about the rows underneath it.
    const wantedStatus = String(status || '').trim().toLowerCase();
    const wantedKind = String(kind || '').trim().toLowerCase();
    const statuses = Charge.STATUSES.includes(wantedStatus) ? [wantedStatus] : [];
    const kindOnly = Charge.KINDS.includes(wantedKind) ? wantedKind : null;
    const filtered = !!(statuses.length || kindOnly);
    const [chargeRows, paidRows, payoutRows, subscription, plans, chargeSummary, payoutSummary, payer, cardRow, entitlement] = await Promise.all([
      this.charges.listForUser({ userId, statuses, kind: kindOnly, limit: 25 }),
      // "Save the card from a charge you already paid" needs a paid row whatever tab is open, so a filtered
      // page must not be a page that lost the card picker.
      filtered ? this.charges.listForUser({ userId, statuses: ['paid'], limit: 8 }) : Promise.resolve(null),
      this.payouts.listForUser({ userId, limit: 15 }),
      this.subscriptionSvc.current(userId),
      this.plans.all(),
      this.charges.summary(userId),
      this.payouts.summary(userId),
      this.payers.find(userId),
      this.charges.lastCard({ userId }),
      this.subscriptionSvc.entitlement(userId).catch(() => null),
    ]);

    const onFile = !!(payer && payer.default_auth_id);
    const lens = BillingService.roleLens(user);
    const rent = await this.rentBlock(userId);
    return {
      lens,
      // The page may print a refund control because the server would honour one, and both answers come from the
      // same place: `config.isStaffRole` asks the `staff` grant (#59), so a button cannot outlive the permission.
      staff_controls: this.config.isStaffRole(user),
      rent,
      account: {
        id: userId,
        name: this.identity.displayName(user, userId),
        role: String(user.role || ''),
        email: this.identity.emailFor(user, userId),
      },
      totals: {
        paid_cents: chargeSummary.paid_cents,
        open_cents: chargeSummary.open_cents,
        refunded_cents: chargeSummary.refunded_cents,
        paid_count: chargeSummary.paid_count,
        open_count: chargeSummary.open_count,
        failed_count: chargeSummary.failed_count,
        commission_paid_cents: chargeSummary.commission_cents,
        payout_cents: payoutSummary.paid_cents,
        payout_open_cents: payoutSummary.open_cents,
        payout_count: payoutSummary.paid_count,
        payout_reversed_count: payoutSummary.reversed_count,
        net_position_cents: payoutSummary.paid_cents - chargeSummary.paid_cents,
      },
      subscription,
      entitlement,
      plans: lens.show_plans ? plans : [],
      charges: chargeRows.map((r) => this.chargeSvc.shape(r)),
      card_charges: (paidRows || chargeRows).map((r) => this.chargeSvc.shape(r)),
      payouts: payoutRows.map((r) => BillingService.shapePayout(r)),
      card: onFile
        ? { set: true, last4: cardRow && cardRow.last4 ? cardRow.last4 : null, brand: cardRow && cardRow.brand ? cardRow.brand : null, auth_code_tail: String(payer.default_auth_id).slice(-4) }
        : { set: false },
      gateway: this.gatewayState(),
      peers: {
        identity: this.identity.state(),
        charge_summary: chargeSummary,
      },
      platform_fee_pct: this.config.platformFeePct,
    };
  }

  /**
   * The rent half of the page, in the two directions the same money has: what this account owes to live
   * somewhere, and what this account is owed by whoever lives in its place.
   *
   * Read-only, bounded, and non-throwing. Bounded because each of these is a loop over statements (two
   * queries apiece), so the page caps the stays and the periods rather than a guest's whole history —
   * `/internal/rent/host/:id` and `/internal/leases/:id` are the unbounded reads a peer service uses.
   * Non-throwing because a rent rail that is mid-outage must not blank a payment page that is otherwise
   * full of this month's plan invoice: the block comes back with `problem` set and the page says so.
   */
  async rentBlock(userId) {
    const empty = {
      wired: !!this.rent,
      rail: 'off',
      owing_cents: 0, owing_count: 0,
      billed_cents: 0, received_cents: 0, outstanding_cents: 0,
      payables: [], stays: [], as_resident: [], mandate: null, problem: null,
      // Read off the model, never typed a second time here — the same rule that keeps the charge kinds
      // in one place. A consent form that listed its own banks would drift from the provider's slugs.
      banks: Object.entries(Mandate.BANK_NAMES).map(([id, name]) => ({ id, name })),
      account_types: Mandate.ACCOUNT_TYPES,
    };
    if (!this.rent) return { ...empty, problem: 'rent_rail_not_wired' };
    try {
      const [payables, stays, leases] = await Promise.all([
        this.rent.guestBills(userId, { limit: 8 }),
        this.rent.hostLedger(userId, { limit: 6, billLimit: 6 }),
        this.rent.residentLease(userId, { limit: 4 }),
      ]);
      const withMandate = leases.find((lease) => lease.mandate);
      const owing = payables.reduce((sum, b) => sum + b.outstanding_cents, 0);
      return {
        wired: true,
        rail: this.rent.mandateGateway ? this.rent.mandateGateway.name : 'off',
        owing_cents: owing,
        owing_count: payables.length,
        billed_cents: stays.reduce((sum, s) => sum + s.billed_cents, 0),
        received_cents: stays.reduce((sum, s) => sum + s.received_cents, 0),
        outstanding_cents: stays.reduce((sum, s) => sum + s.outstanding_cents, 0),
        payables,
        stays,
        as_resident: leases,
        // The one debit-order authorisation this account has outstanding or live. A guest sees it as
        // "the bank takes R 5 800 on the 1st"; a host sees the same row as the rail their rent arrives by.
        mandate: withMandate ? withMandate.mandate : null,
        problem: null,
        banks: empty.banks,
        account_types: empty.account_types,
      };
    } catch (error) {
      this.logger.warn(`rent block dropped for user ${userId}: ${error.message}`);
      return { ...empty, problem: 'rent_unavailable' };
    }
  }

  static shapePayout(row) {
    return Payout.fromRow(row);
  }

  /**
   * GET /api/mine/invoices/:id + the `/invoices/:id` receipt page.
   * Owner-scoped by construction; the audit trail comes from money_history, so the
   * receipt can show WHEN a payment moved, not just that it did.
   */
  async receipt(user, rawChargeId) {
    const userId = BillingService.toId(user);
    const chargeId = Validators.positiveId(rawChargeId);
    if (!chargeId) throw HttpError.notFound('No such receipt');
    const row = await this.charges.findOwned({ userId, chargeId });
    if (!row) throw HttpError.notFound('That receipt is not on your account');
    const history = await this.ledger.historyFor({ table: 'charge', rowIds: [chargeId], limit: 20 });
    const payer = await this.payers.find(userId);
    const receipt = Charge.receiptOfJson(row);
    return {
      charge: this.chargeSvc.shape(row),
      payer_name: this.identity.displayName(await this.identity.user(userId), userId),
      payer_email: this.identity.emailFor(user, userId),
      customer_ref: payer ? payer.customer_ref : null,
      gateway: this.gatewayState(),
      line: {
        kind_label: Charge.kindLabel(row.kind),
        gross_zar: Money.sql(Money.centsOf(row.amount_zar)),
        fee: receipt.fee || Charge.feeOf(row.kind, Money.centsOf(row.amount_zar), this.config.platformFeePct),
      },
      meta: Charge.metaOfJson(row),
      trail: history.map((h) => ({
        from: h.from_state, to: h.to_state, by: h.by_actor, at: h.at,
      })),
      card: receipt.gateway && receipt.gateway.authorization
        ? { last4: receipt.gateway.authorization.last4, brand: receipt.gateway.authorization.brand }
        : null,
      refund: receipt.refund || null,
      gateway_error: Charge.gatewayErrorOfJson(row),
    };
  }

  /**
   * The dev checkout page (`/pay/checkout/:id`). Only ever reachable for the owner (or
   * staff) and only while the stub adapter is active — with a real gateway the payer is
   * on Paystack's hosted page instead.
   */
  async checkoutView(user, rawChargeId) {
    const userId = BillingService.toId(user);
    const chargeId = Validators.positiveId(rawChargeId);
    if (!chargeId) throw HttpError.notFound('No such checkout');
    let row = await this.charges.findOwned({ userId, chargeId });
    if (!row && this.config.isStaffRole(user)) row = await this.charges.find({ chargeId });
    if (!row) throw HttpError.notFound('That checkout is not on your account');
    const receipt = Charge.receiptOfJson(row);
    return {
      row,
      charge: this.chargeSvc.shape(row),
      merchant: {
        name: 'AccoFinder',
        subdomain: this.config.publicUrl,
        gateway: this.gateway.name,
        live: !!this.gateway.isLive,
      },
      payer_name: this.identity.displayName(await this.identity.user(row.user_id), row.user_id),
      fee: receipt.fee || null,
      meta: Charge.metaOfJson(row),
      reference: (receipt.initiation && receipt.initiation.reference) || row.gateway_ref
        || ChargeService.referenceFor(row.kind, row.id),
      row_history: await this.ledger.historyFor({ table: 'charge', rowIds: [chargeId], limit: 10 }),
    };
  }

  /** Payers for a user id list — used by staff-facing reads; kept HTTP-only (§1). */
  async nameFor(userId) {
    return this.identity.displayName(await this.identity.user(userId), userId);
  }
}

module.exports = { BillingService };
