'use strict';
const { Logger } = require('../core/Logger');
const { Validators } = require('../core/Validators');

/**
 * AttentionCentre — one read that answers "what needs me today?" across the four things a landlord
 * actually has to act on: rent that has not arrived, applications waiting on a decision, leases
 * about to end, and maintenance orders at a stage that needs the host.
 *
 * It owns no SQL and no money. Every figure comes from the service that owns the row:
 * `RentLedger.forHost` (which is payments' own host statement, over HTTP), the application
 * repository's two counts, and `MaintenanceService.forLandlord` (provider's request list). That is
 * deliberate — a second arithmetic over the same table is how a dashboard starts disagreeing with
 * the page a host opens from it, and the brief's rule is that the two must never tell different
 * stories about the same month.
 *
 * Each peer degrades alone: payments down leaves the rent figures blank but still shows applications,
 * leases are just the active stays that have an end date, and provider down leaves maintenance
 * unavailable rather than empty. "Unavailable" and "nothing owed" must never look the same.
 *
 * The structured result is also the read layer an assistant will stand on later, which is why the
 * items are ordered and named rather than pre-formatted into a sentence.
 */
class AttentionCentre {
  /** How far ahead a lease counts as "ending". Long enough to start a renewal conversation. */
  static LEASE_WINDOW_DAYS = 60;

  /** Statuses where a maintenance request is still the host's problem, one way or another. */
  static OPEN_MAINTENANCE = ['pending', 'approved', 'assigned', 'in_progress', 'completed'];

  /** Today, as the calendar day a due date or an end date is compared against. */
  static today() {
    return Validators.dateOnly(new Date());
  }

  /** Whole days from `today` to `date`; negative once the date has passed. Null when either is blank. */
  static daysUntil(date, today) {
    const from = Date.parse(`${today}T00:00:00Z`);
    const to = Date.parse(`${Validators.dateOnly(date)}T00:00:00Z`);
    if (!Number.isFinite(from) || !Number.isFinite(to)) return null;
    return Math.round((to - from) / 86400000);
  }

  constructor({ applications, rent, maintenance, questions = null }) {
    this.applications = applications;
    this.rent = rent;
    this.maintenance = maintenance;
    // Public questions on the landlord's listings, answered or not. Optional like maintenance:
    // a Kernel built before the block existed still draws a band, without the row.
    this.questions = questions;
  }

  /**
   * @param {string|number} landlordId
   * @param {{today?: string, leaseWindowDays?: number}} options
   * @returns {Promise<{today: string, needs_you: number, items: object[],
   *                    applications: object, rent: object, maintenance: object}>}
   */
  async forLandlord(landlordId, { today = AttentionCentre.today(), leaseWindowDays = AttentionCentre.LEASE_WINDOW_DAYS } = {}) {
    const [applications, rent, maintenance, questions] = await Promise.all([
      this.#applications(landlordId),
      this.#rent(landlordId, today, leaseWindowDays),
      this.#maintenance(landlordId),
      this.#questions(landlordId),
    ]);
    const items = AttentionCentre.items({ applications, rent, maintenance, questions });
    return {
      today,
      needs_you: items.reduce((sum, item) => sum + item.count, 0),
      applications,
      rent,
      maintenance,
      questions,
      items,
    };
  }

  /** The two counts the applications page itself shows. Failure here is a broken dashboard, not a peer. */
  async #applications(landlordId) {
    const [summary, stale] = await Promise.all([
      this.applications.pendingSummary(landlordId),
      this.applications.stalePending(landlordId),
    ]);
    return {
      pending: Number(summary.pending) || 0,
      stale: Number(stale) || 0,
      href: '/applications?status=pending',
    };
  }

  /**
   * Rent, leases and the short list of who owes what. `RentLedger` already turns payments' statement
   * into stays and marks each period late; this only adds the end-date arithmetic it has no reason
   * to know about.
   */
  async #rent(landlordId, today, leaseWindowDays) {
    const ledger = await this.rent.forHost(landlordId, { limit: 100 });
    if (!ledger.available) {
      return {
        available: false,
        problem: ledger.problem || null,
        problem_words: ledger.problem_words || null,
        owing_stays: 0,
        overdue_stays: 0,
        partial_stays: 0,
        outstanding_cents: 0,
        overdue_cents: 0,
        overdue_periods: 0,
        lease_window_days: leaseWindowDays,
        leases: [],
        top: [],
        href: '/rent',
      };
    }

    const stays = Array.isArray(ledger.stays) ? ledger.stays : [];
    const owing = stays.filter((stay) => Number(stay.outstanding_cents) > 0);
    const late = owing.filter((stay) => Number(stay.overdue_cents) > 0);
    const partial = owing.filter((stay) => !(Number(stay.overdue_cents) > 0));

    const leases = stays
      .filter((stay) => stay.status === 'active' && stay.end_date)
      .map((stay) => ({
        ...AttentionCentre.stayPoint(stay),
        end_date: Validators.dateOnly(stay.end_date),
        days_left: AttentionCentre.daysUntil(stay.end_date, today),
      }))
      .filter((lease) => lease.days_left !== null && lease.days_left <= leaseWindowDays)
      .sort((a, b) => a.days_left - b.days_left);

    const top = owing
      .slice()
      .sort((a, b) => (Number(b.overdue_cents) - Number(a.overdue_cents))
        || (Number(b.outstanding_cents) - Number(a.outstanding_cents)))
      .slice(0, 5)
      .map(AttentionCentre.stayPoint);

    return {
      available: true,
      problem: null,
      problem_words: null,
      owing_stays: owing.length,
      overdue_stays: late.length,
      partial_stays: partial.length,
      outstanding_cents: Number(ledger.totals.outstanding_cents) || 0,
      overdue_cents: Number(ledger.totals.overdue_cents) || 0,
      overdue_periods: Number(ledger.totals.overdue_periods) || 0,
      lease_window_days: leaseWindowDays,
      leases,
      top,
      href: '/rent',
    };
  }

  /** The identifying fields of a stay that a host would recognise, without its period list. */
  static stayPoint(stay) {
    return {
      lease_id: stay.lease_id === undefined ? null : stay.lease_id,
      listing_id: stay.listing_id,
      listing_title: stay.listing_title,
      guest_name: stay.guest_name,
      outstanding_cents: Number(stay.outstanding_cents) || 0,
      overdue_cents: Number(stay.overdue_cents) || 0,
      overdue_periods: Number(stay.overdue_periods) || 0,
      next_due: stay.next_due || null,
    };
  }

  /**
   * Work orders grouped by the move they are waiting for. A request is the host's problem from
   * `pending` until `confirmed`; `declined` and `cancelled` are over, and `confirmed` is paid work
   * (or work with an invoice to pay, which the job card on /maintenance already says).
   */
  async #maintenance(landlordId) {
    if (!this.maintenance) {
      return AttentionCentre.maintenanceShape({ available: false, problem: 'maintenance service not configured' });
    }
    let page;
    try {
      page = await this.maintenance.forLandlord(landlordId);
    } catch (err) {
      Logger.warn(`attention centre maintenance read for landlord ${landlordId}: ${err.message}`);
      return AttentionCentre.maintenanceShape({ available: false, problem: err.message });
    }
    if (page.unavailable) {
      return AttentionCentre.maintenanceShape({ available: false, problem: 'the maintenance service did not answer' });
    }

    const requests = Array.isArray(page.requests) ? page.requests : [];
    // The count is the whole bucket; the items are only what the dashboard prints. Counting the
    // preview would make six pending requests read as four.
    const bucket = (status) => {
      const rows = requests.filter((request) => request.status === status);
      return { count: rows.length, items: rows.slice(0, 4).map(AttentionCentre.requestPoint) };
    };
    const open = requests.filter((request) => AttentionCentre.OPEN_MAINTENANCE.includes(request.status));

    return AttentionCentre.maintenanceShape({
      available: true,
      problem: null,
      total: Number(page.total) || requests.length,
      open_count: open.length,
      pending: bucket('pending'),
      approved: bucket('approved'),
      completed: bucket('completed'),
      active: bucket('assigned').count + bucket('in_progress').count,
    });
  }

  /**
   * Public questions on the landlord's listings that no landlord reply has answered yet. The
   * count and the per-listing rows come from the same statement, so the band's number and the
   * Questions screen's badges cannot disagree. Unavailable is not zero: a failed read says so.
   */
  async #questions(landlordId) {
    const empty = {
      available: false, problem: null, unanswered: 0, questions: 0, listings: [], href: '/listings',
    };
    if (!this.questions) return { ...empty, problem: 'listing questions not configured' };
    const reply = await this.questions.summary(landlordId);
    return {
      available: Boolean(reply.available),
      problem: reply.problem || null,
      unanswered: Number(reply.unanswered) || 0,
      questions: Number(reply.questions) || 0,
      listings: Array.isArray(reply.listings) ? reply.listings : [],
      href: reply.href || '/listings',
    };
  }

  static requestPoint(request) {
    return {
      id: request.id,
      title: request.title,
      listing_label: request.listing_label || (request.listing_id ? `Listing #${request.listing_id}` : ''),
      urgency: request.urgency || '',
      created_at: request.created_at || null,
      status: request.status,
    };
  }

  static maintenanceShape(parts) {
    const empty = { count: 0, items: [] };
    return {
      available: false,
      problem: null,
      total: 0,
      open_count: 0,
      pending: empty,
      approved: empty,
      completed: empty,
      active: 0,
      href: '/maintenance',
      ...parts,
    };
  }

  /**
   * The ordered band. Only a non-zero fact becomes an item, so a landlord with nothing outstanding
   * sees no band at all rather than six rows of zeros. `noun` is singular/plural-neutral ("3 stay(s)
   * behind on rent") on purpose: the page prints the number, so an `(s)` is the one form that never
   * lies about a count of one.
   */
  static items({ applications, rent, maintenance, questions = null }) {
    const items = [];

    if (rent.available && rent.overdue_stays > 0) {
      items.push({
        key: 'rent-overdue',
        count: rent.overdue_stays,
        noun: `stay(s) behind on rent · ${AttentionCentre.money(rent.overdue_cents)} overdue`,
        detail: rent.top.filter((stay) => stay.overdue_cents > 0).slice(0, 3).map((stay) => stay.guest_name).join(', '),
        href: '/rent',
        tone: 'danger',
      });
    }
    if (rent.available && rent.partial_stays > 0) {
      items.push({
        key: 'rent-open',
        count: rent.partial_stays,
        noun: `stay(s) with rent still open · ${AttentionCentre.money(rent.outstanding_cents - rent.overdue_cents)}`,
        detail: '',
        href: '/rent',
        tone: 'warn',
      });
    }
    if (applications.pending > 0) {
      items.push({
        key: 'applications',
        count: applications.pending,
        noun: 'application(s) waiting on your decision',
        detail: applications.stale > 0 ? `${applications.stale} have been waiting more than 3 days` : '',
        href: applications.href,
        tone: '',
      });
    }
    if (questions && questions.available && questions.unanswered > 0) {
      const detail = questions.listings
        .filter((row) => Number(row.unanswered) > 0)
        .slice(0, 3)
        .map((row) => `${row.title} · ${row.unanswered}`)
        .join(', ');
      items.push({
        key: 'questions',
        count: questions.unanswered,
        noun: 'public question(s) on your listings waiting for your answer',
        detail,
        href: questions.href,
        tone: '',
      });
    }

    const ended = rent.available ? rent.leases.filter((lease) => lease.days_left < 0) : [];
    const soon = rent.available ? rent.leases.filter((lease) => lease.days_left >= 0) : [];
    if (ended.length) {
      items.push({
        key: 'leases-ended',
        count: ended.length,
        noun: 'lease(s) past their end date but still active',
        detail: ended.slice(0, 3).map((lease) => `${lease.guest_name} · ${lease.listing_title}`).join(', '),
        href: '/rent',
        tone: 'danger',
      });
    }
    if (soon.length) {
      items.push({
        key: 'leases-soon',
        count: soon.length,
        noun: `lease(s) end within ${rent.lease_window_days} days`,
        detail: soon.slice(0, 3).map((lease) => `${lease.guest_name} · ${lease.end_date}`).join(', '),
        href: '/rent',
        tone: 'warn',
      });
    }

    if (maintenance.available) {
      const pushBucket = (bucket, key, noun, status, tone) => {
        if (!bucket.count) return;
        items.push({
          key,
          count: bucket.count,
          noun,
          detail: bucket.items.slice(0, 3).map((request) => request.title).join(', '),
          href: `/maintenance?status=${status}`,
          tone,
        });
      };
      pushBucket(maintenance.pending, 'maintenance-pending', 'maintenance request(s) to approve or decline', 'pending', 'warn');
      pushBucket(maintenance.approved, 'maintenance-approved', 'approved job(s) with no provider yet', 'approved', '');
      pushBucket(maintenance.completed, 'maintenance-completed', 'finished job(s) to confirm', 'completed', '');
    }

    return items;
  }

  /** Rand, for the one place a count alone is not the fact a host needs. */
  static money(cents) {
    const n = Number(cents);
    if (!Number.isFinite(n)) return 'R 0';
    return `R ${(n / 100).toLocaleString('en-ZA', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
  }
}

module.exports = { AttentionCentre };
