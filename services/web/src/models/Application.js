'use strict';

const Money = require('./Money');
const Listing = require('./Listing');
const RelativeTime = require('./RelativeTime');

/**
 * Application — a seeker's submission for one listing (`applications.application`).
 *
 * `fromInput()` is the single validation gate for the apply form: it never trusts
 * the browser, and the UNIQUE (listing_id, applicant_id) constraint — not code —
 * remains the arbiter of "did this seeker already apply".
 */
class Application {
  static STATUS_FLOW = ['pending', 'accepted', 'declined', 'withdrawn'];
  static LIMITS = { message: 2000, employment: 200, occupants: 20, income: 10000000 };

  constructor(props = {}) {
    this.id = props.id === undefined || props.id === null ? null : Number(props.id);
    this.listingId = Number(props.listingId ?? props.listing_id ?? null);
    this.applicantId = Number(props.applicantId ?? props.applicant_id ?? null);
    this.status = Application.STATUS_FLOW.includes(props.status) ? props.status : 'pending';
    this.message = String(props.message || '');
    this.moveInDate = Listing.dateOnly(props.moveInDate ?? props.move_in_date);
    this.occupants = Number(props.occupants ?? props.occupants_count ?? 1) || 1;
    this.monthlyIncome = Money.parse(props.monthlyIncome ?? props.monthly_income);
    this.employment = String(props.employment || '');
    this.decisionNote = String(props.decisionNote ?? props.decision_note ?? '');
    /** CONTRACTS §10: the landlord's acceptance letter, frozen as it was sent. '' until accepted. */
    this.decisionLetter = String(props.decisionLetter ?? props.decision_letter ?? '');
    /** Opaque handle onto account.profile_shares — a grant, so never rendered or sent to a browser. */
    this.disclosureToken = String(props.disclosureToken ?? props.disclosure_token ?? '');
    this.createdAt = props.createdAt ?? props.created_at ?? null;
    this.decidedAt = props.decidedAt ?? props.decided_at ?? null;
    /** @type {Listing|null} */
    this.listing = props.listing instanceof Listing ? props.listing : (props.listing ? Listing.fromRow(props.listing) : null);
    this.isFixture = Boolean(props.isFixture ?? (this.listing && this.listing.isFixture));
  }

  static fromRow(row, extra = {}) {
    return new Application({ ...row, ...extra });
  }

  /**
   * Validates an apply payload.
   * @param {object} body
   * @param {{allowEmptyMessage?: boolean}} [opts]
   * @returns {{ok: boolean, errors: object, values: object}}
   */
  static validate(body = {}, opts = {}) {
    const errors = {};
    const message = String(body.message ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').trim();
    if (!opts.allowEmptyMessage && message.length < 20) {
      errors.message = 'Tell the landlord a little more — at least 20 characters.';
    } else if (message.length > Application.LIMITS.message) {
      errors.message = `Keep your message under ${Application.LIMITS.message} characters.`;
    }

    // CONTRACTS §4 calls it desired_move_in; the form field is move_in_date.
    const rawDate = body.move_in_date ?? body.desired_move_in ?? body.moveInDate ?? '';
    let moveInDate = null;
    if (rawDate) {
      const s = String(rawDate).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(new Date(`${s}T00:00:00Z`).getTime())) {
        errors.move_in_date = 'Pick a real date (YYYY-MM-DD).';
      } else {
        moveInDate = s;
      }
    }

    const occupants = Number.parseInt(body.occupants, 10);
    if (!Number.isFinite(occupants) || occupants < 1) errors.occupants = 'At least one occupant.';
    else if (occupants > Application.LIMITS.occupants) errors.occupants = `That is too many occupants (max ${Application.LIMITS.occupants}).`;

    const employment = String(body.employment ?? '').trim().slice(0, Application.LIMITS.employment);
    let monthlyIncome = null;
    const rawIncome = body.monthly_income ?? body.monthlyIncome ?? '';
    if (String(rawIncome).trim() !== '') {
      monthlyIncome = Money.parse(rawIncome);
      if (monthlyIncome === null || monthlyIncome < 0) errors.monthly_income = 'Enter an income in rand, e.g. 12000.';
      else if (monthlyIncome > Application.LIMITS.income) errors.monthly_income = 'That income looks too high.';
    }

    const values = { message, moveInDate, occupants: Number.isFinite(occupants) ? occupants : 1, employment, monthlyIncome };
    return { ok: Object.keys(errors).length === 0, errors, values };
  }

  /**
   * The word a member reads on a status pill. The stored value is `accepted`;
   * hi-fi 04 and 13 both say "Approved", and the applicant's outcome is an
   * approval, not an acceptance — so the two vocabularies are mapped here rather
   * than in every view.
   */
  static STATUS_WORDS = { pending: 'Pending', accepted: 'Approved', declined: 'Declined', withdrawn: 'Withdrawn' };

  get statusLabel() { return Application.STATUS_WORDS[this.status] || this.status; }
  get isPending() { return this.status === 'pending'; }
  get isOpen() { return this.status === 'pending'; }
  get canWithdraw() { return this.status === 'pending'; }
  get incomeLabel() { return this.monthlyIncome === null ? '—' : Money.format(this.monthlyIncome); }
  get createdAtLabel() { return this.createdAt ? new Date(this.createdAt).toISOString().slice(0, 10) : ''; }
  /** "Sent yesterday" / "Sent 3 days ago" — the rail row's second line. */
  get agoLabel() { return RelativeTime.sent(this.createdAt); }

  get listingTitle() { return this.listing ? this.listing.title : 'Listing removed'; }
  get listingHref() { return this.listingId ? `/listing/${this.listingId}` : '/search'; }

  toJSON() {
    return {
      id: this.id,
      listing_id: this.listingId,
      status: this.status,
      message: this.message,
      move_in_date: this.moveInDate,
      occupants: this.occupants,
      monthly_income: this.monthlyIncome,
      employment: this.employment,
      decision_note: this.decisionNote || undefined,
      decision_letter: this.decisionLetter || undefined,
      disclosure_shared: this.disclosureToken !== '',
      created_at: this.createdAt,
      decided_at: this.decidedAt,
      listing: this.listing ? { id: this.listing.id, title: this.listing.title, city: this.listing.city, rent_zar: this.listing.rentZar } : null,
    };
  }
}

module.exports = Application;
