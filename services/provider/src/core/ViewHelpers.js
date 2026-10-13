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

module.exports = { ViewHelpers };
