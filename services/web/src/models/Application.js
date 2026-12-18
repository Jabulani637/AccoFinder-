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
  /** `applications.application_price_source_check`, in the same order the constraint lists them. */
  static PRICE_SOURCES = ['listed', 'offer', 'promotion'];
  static PRICE_SOURCE_WORDS = {
    listed: 'the listed rent',
    offer: 'a number you and the accommodation provider agreed',
    promotion: 'a discount that was running when you applied',
  };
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
    /**
     * When the member answered their own acceptance ("yes, I am moving in"). Null is not a refusal — it
     * means they have not answered yet, which is the state the tracker page exists to nudge. Portal writes
     * `decided_at` when a host decides; this column is the other half of that handshake, and it is what
     * makes a member a resident of the building's community group.
     */
    this.confirmedAt = props.confirmedAt ?? props.confirmed_at ?? null;
    /**
     * §6's frozen price. `quoted_rent_zar` is the figure the seeker was shown when they pressed Apply,
     * `agreed_rent_zar` the one a negotiation ended on, and `price_source` which of the two the words
     * "the rent" means here — the listing's asking rent, an offer both sides agreed, or a §3 discount that
     * was running on the day. All four are read, never recomputed: a listing's rent is allowed to move
     * after an application exists, and an application that quoted today's rent instead of the one it was
     * filed at is the dispute §6 was written to prevent. Rows from before the columns exist read null,
     * which is why `appliedRentZar` falls back to the listing rather than asserting a number.
     */
    this.quotedRentZar = Money.parse(props.quotedRentZar ?? props.quoted_rent_zar);
    this.agreedRentZar = Money.parse(props.agreedRentZar ?? props.agreed_rent_zar);
    this.priceSource = Application.PRICE_SOURCES.includes(
      String(props.priceSource ?? props.price_source ?? 'listed'),
    ) ? String(props.priceSource ?? props.price_source ?? 'listed') : 'listed';
    this.priceLockedAt = props.priceLockedAt ?? props.price_locked_at ?? null;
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
      errors.message = 'Tell the accommodation provider a little more — at least 20 characters.';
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
  /**
   * The stay is theirs now. Portal's accept raises the lease and the first bill alongside this
   * answer, so an approved row is the moment the billing service has something for them to pay —
   * which is why the two views offer the money link here and nowhere else on these pages.
   */
  get isAccepted() { return this.status === 'accepted'; }
  /**
   * The member has answered the acceptance, so the platform may treat them as living there. This is the
   * fact the community group is opened on, and the one a page prints as "confirmed for move-in".
   */
  get isConfirmed() { return Boolean(this.confirmedAt); }
  /**
   * The confirm button's condition, and the server-side rule in `ApplicationService.confirm` in one place:
   * only an accepted row can be confirmed, and only once. A fixture row answers it in memory, so the demo
   * host shows the same flow as a real one.
   */
  get canConfirm() { return this.status === 'accepted' && !this.confirmedAt; }
  get confirmedAtLabel() { return this.confirmedAt ? new Date(this.confirmedAt).toISOString().slice(0, 10) : ''; }
  get incomeLabel() { return this.monthlyIncome === null ? '—' : Money.format(this.monthlyIncome); }

  /**
   * The rent this application is about, in the same order portal's `ApplicationService.decide` quotes it:
   * a number both sides agreed beats the figure the seeker applied at, which beats the listing's current
   * rent. That last fallback is a fallback and not a fact — a row from before §6 has nothing else — which
   * is why `priceSourceLabel` still names 'listed' rather than pretending to know about a discount.
   */
  get appliedRentZar() {
    if (this.agreedRentZar !== null) return this.agreedRentZar;
    if (this.quotedRentZar !== null) return this.quotedRentZar;
    return this.listing ? this.listing.rentZar : null;
  }
  get appliedRent() { return this.appliedRentZar === null ? '' : Money.format(this.appliedRentZar); }
  get appliedRentLabel() {
    if (this.appliedRentZar === null) return '';
    return `${Money.format(this.appliedRentZar)}${this.listing ? ` ${this.listing.priceSuffix}` : ''}`;
  }
  /** "a discount that was running when you applied" — the sentence that makes the number explicable. */
  get priceSourceLabel() { return Application.PRICE_SOURCE_WORDS[this.priceSource] || 'the listed rent'; }
  /** Is the place still offered at the figure this row was filed at? §6 says a seeker may act on that. */
  get priceStillStanding() {
    return this.appliedRentZar !== null && this.listing !== null
      && this.appliedRentZar === this.listing.shownRentZar;
  }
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
      // The member's own half of the handshake, and the button's condition, so a phone client can offer the
      // confirmation without re-deriving it from two fields.
      confirmed_at: this.confirmedAt,
      can_confirm: this.canConfirm,
      /** §6's frozen price beside the source that explains it; `listing.rent_zar` below is today's asking. */
      quoted_rent_zar: this.quotedRentZar,
      agreed_rent_zar: this.agreedRentZar,
      price_source: this.priceSource,
      applied_rent_zar: this.appliedRentZar,
      listing: this.listing ? { id: this.listing.id, title: this.listing.title, city: this.listing.city, rent_zar: this.listing.rentZar } : null,
    };
  }
}

module.exports = Application;
