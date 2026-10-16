'use strict';

/**
 * ViewHelpers — the only formatting code allowed in EJS templates (mounted on
 * res.locals.fmt by App). Escaping is EJS's job (`<%= %>`); nothing here returns
 * HTML, so templates never need `!<%` and can never inject markup.
 */
class ViewHelpers {
  constructor(config) {
    this.config = config;
  }

  static dateObj(value) {
    if (value === null || value === undefined || value === '') return null;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
    // A bare 'YYYY-MM-DD' (what `to_char(scheduled_for,'YYYY-MM-DD')` gives) must be a
    // CALENDAR day, not an instant: new Date('2026-09-25') is UTC midnight, which prints
    // as 2026-09-24 in every timezone west of Greenwich.
    const iso = String(value).match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (iso) return new Date(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]));
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  /**
   * Why a job's property row may be empty. Listing context comes over HTTP from the
   * listings service (CONTRACTS §8.1), so it can legitimately be missing; a provider
   * must be able to tell "no such property" from "that service is blinking right now".
   */
  listingCaveat(job) {
    const state = job && job.listing_context;
    if (!state || state === 'live') return '';
    if (state === 'unknown_listing') {
      return `Listing #${job.listing_id} is not known to the listings service — check the address with the landlord.`;
    }
    return `Property details are unavailable right now: the listings service is not answering. The job still carries listing_id ${job.listing_id}.`;
  }

  count(value) {
    const n = Number(value || 0);
    return Number.isFinite(n) ? n.toLocaleString('en-ZA') : '0';
  }

  /**
   * Where the provider's money is, as the two things the job page needs: a colour and one sentence.
   *
   * The states are named by `JobService.#money` rather than guessed from empty fields here, and only
   * `paid` is allowed to say the money has arrived. An unrecognised state gets its own words in a
   * neutral chip: borrowing `awaiting_payment`'s amber would be this portal promising a payment it
   * has no record of.
   */
  moneyState(state) {
    const key = String(state || '');
    const known = ViewHelpers.MONEY[key];
    if (known) return known;
    return {
      cls: 'cf-status cf-status-draft',
      label: (key || 'no state').replace(/_/g, ' '),
      line: 'The billing service gave this job a payment state this portal has no words for, so nothing here is a promise about your money.',
    };
  }

  /** service_request.quote_zar is NUMERIC → pg hands back a string. */
  money(value, { withUnit = true } = {}) {
    if (value === null || value === undefined || value === '') return '—';
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    const formatted = n.toLocaleString('en-ZA', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
    return withUnit ? `R ${formatted}` : formatted;
  }

  /**
   * Every call site is a star rating. A rating is a fixed-point numeral, not a localized
   * quantity: `toLocaleString('en-ZA')` printed the seeded desk as "4,5" because South African
   * English uses a comma separator. `money()` keeps `en-ZA` on purpose — "R 1 850" is a
   * correct ZAR grouping.
   */
  decimal(value, digits = 1) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return n.toFixed(digits);
  }

  /**
   * A byte cap read by a tradesperson, not a developer. The number comes from config
   * (`CF_MAX_PHOTO_BYTES`), so the sentence and the refusal cannot disagree (design R7).
   */
  megabytes(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return '—';
    const mb = n / 1024 / 1024;
    return `${this.decimal(mb, mb >= 1 ? 0 : 1)} MB`;
  }

  /** Star line for avg ratings: 4.3 → "★★★★☆ 4.3". */
  stars(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 'not rated yet';
    const full = Math.max(0, Math.min(5, Math.round(n)));
    return `${'★'.repeat(full)}${'☆'.repeat(5 - full)} ${this.decimal(n, 1)}`;
  }

  date(value) {
    const d = ViewHelpers.dateObj(value);
    if (!d) return '—';
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  dateTime(value) {
    const d = ViewHelpers.dateObj(value);
    if (!d) return '—';
    const p = (x) => String(x).padStart(2, '0');
    return `${this.date(d)} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  ago(value) {
    const d = ViewHelpers.dateObj(value);
    if (!d) return '—';
    const secs = Math.round((Date.now() - d.getTime()) / 1000);
    if (secs < 60) return 'just now';
    const mins = Math.round(secs / 60);
    if (mins < 60) return `${mins} min ago`;
    const hours = Math.round(mins / 60);
    if (hours < 24) return `${hours} h ago`;
    const days = Math.round(hours / 24);
    if (days < 30) return `${days} d ago`;
    return this.dateTime(d);
  }

  /** "in 3 days" for upcoming scheduled_for dates (DATE column → local midnight). */
  inDays(value) {
    const d = ViewHelpers.dateObj(value);
    if (!d) return null;
    const today = new Date();
    const days = Math.round((d.setHours(0, 0, 0, 0) - today.setHours(0, 0, 0, 0)) / 86400000);
    if (days === 0) return 'today';
    if (days === 1) return 'tomorrow';
    if (days > 0) return `in ${days} days`;
    if (days === -1) return 'yesterday';
    return `${Math.abs(days)} days ago`;
  }

  initials(name) {
    return String(name || '?').trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
  }

  truncate(text, max = 160) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  }

  /** maintenance.service_request.status / provider_profile.verification → CSS class. */
  statusClass(status) {
    return `cf-status cf-status-${String(status || 'pending').toLowerCase()}`;
  }

  label(value, fallback = '—') {
    const s = String(value === null || value === undefined ? '' : value).trim();
    return s || fallback;
  }

  /**
   * service_category.slug → a symbol id in shared/ui/icons.svg (2-screens/02 V4). Every id
   * here exists in the 56-symbol sprite. `painting` has no brush glyph — delta D9 mints one —
   * so it falls back like any unknown slug rather than pointing at a symbol that is not there.
   */
  tradeGlyph(slug) {
    const map = {
      plumbing: 'i-wrench', electrical: 'i-bolt', roofing: 'i-house', locksmith: 'i-key',
      pest: 'i-paw', cleaning: 'i-refresh', appliance: 'i-fridge', water: 'i-drop',
      gas: 'i-stove', hvac: 'i-snow', general: 'i-gear', gardening: 'i-garden',
      security: 'i-shield-check',
    };
    return map[String(slug || '').toLowerCase()] || 'i-wrench';
  }

  /** Array → "Plumbing, Electrical" (pg gives real arrays for trades/service_areas). */
  joinList(value, fallback = '—') {
    const items = Array.isArray(value) ? value : String(value || '').split(',');
    const clean = items.map((v) => String(v).trim()).filter(Boolean);
    return clean.length ? clean.join(', ') : fallback;
  }

  qs(params = {}) {
    const usp = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v === undefined || v === null || v === '') continue;
      usp.append(k, String(v));
    }
    const s = usp.toString();
    return s ? `?${s}` : '';
  }

  json(value) {
    try {
      return JSON.stringify(value);
    } catch (err) {
      return '{}';
    }
  }
}

/**
 * The ten states `JobService.#money` can name, in the provider's own terms.
 *
 * Written as a table rather than a ternary chain in the template because this file is the only place
 * formatting is allowed to live, and because the sentence is the part a provider acts on: `queued`
 * means "wait", `payee_missing` means "phone us", and a page that renders them in the same colour has
 * told the tradesperson there is nothing to do.
 */
ViewHelpers.MONEY = {
  not_wired: {
    cls: 'cf-status cf-status-draft',
    label: 'billing not connected',
    line: 'This portal is not wired to the billing service, so it cannot show what you are owed. It does not mean you will not be paid.',
  },
  unavailable: {
    cls: 'cf-status cf-status-draft',
    label: 'status unreadable',
    line: 'The billing service did not answer, so this page says nothing about your money at all. Reload the job in a few minutes.',
  },
  not_invoiced: {
    cls: 'cf-status cf-status-draft',
    label: 'not billed yet',
    line: 'The landlord has not been billed for this job. The invoice is raised when they confirm the work on their own portal, and until that happens there is nothing lined up to pay you.',
  },
  awaiting_payment: {
    cls: 'cf-status cf-status-pending',
    label: 'waiting on the landlord',
    line: 'The landlord has been billed and has not paid yet. Your transfer is raised the moment their payment clears.',
  },
  queued: {
    cls: 'cf-status cf-status-pending',
    label: 'queued for transfer',
    line: 'The landlord has paid and your share is in the platform\'s payout queue. Transfers go out in batches, so this can sit here overnight.',
  },
  in_transit: {
    cls: 'cf-status cf-status-viewing-booked',
    label: 'on its way',
    line: 'The money has left the platform and is with the banking rail. Quote the reference below if it does not land.',
  },
  paid: {
    cls: 'cf-status cf-status-accepted',
    label: 'paid',
    line: 'The transfer reached your account. Keep the reference for your own records.',
  },
  reversed: {
    cls: 'cf-status cf-status-rejected',
    label: 'transfer reversed',
    line: 'The bank pushed the money back to the platform, which is almost always account details that do not match a name. Query support — do not wait on it to come right.',
  },
  payout_unread: {
    cls: 'cf-status cf-status-pending',
    label: 'payout unread',
    line: 'This page read the bill but not the transfer, so it cannot say whether the money has gone to you. Reload the job in a moment; if it stays like this for a day, query support with the invoice number.',
  },
  payee_missing: {
    cls: 'cf-status cf-status-rejected',
    label: 'no transfer raised',
    line: 'The landlord paid this invoice but the platform never raised a transfer against it, so nothing is coming on its own. Query support with the invoice number.',
  },
  not_mine: {
    cls: 'cf-status cf-status-rejected',
    label: 'not your transfer',
    line: 'A transfer exists on this invoice and it is recorded against somebody else, so this page shows you the bill but not the payout.',
  },
};

module.exports = { ViewHelpers };
