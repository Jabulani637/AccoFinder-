'use strict';
const { Money } = require('./Money');

/**
 * ViewHelpers — the only formatting code allowed in EJS templates (mounted on
 * res.locals.fmt by App). Escaping is EJS's job (`<%= %>`); nothing here returns HTML,
 * so templates never need `!<%` and can never inject markup.
 *
 * Every amount goes through `Money` first: pg hands NUMERIC back as a string, and a
 * billing page that rounds differently from the ledger is worse than no billing page.
 */
class ViewHelpers {
  constructor(config) {
    this.config = config;
  }

  static dateObj(value) {
    if (value === null || value === undefined || value === '') return null;
    const d = value instanceof Date ? value : new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  count(value) {
    const n = Number(value || 0);
    return Number.isFinite(n) ? n.toLocaleString('en-ZA') : '0';
  }

  /** NUMERIC string | Number (rands) | integer cents → "R 1 234,56". `asCents` says the value is ALREADY
   * cents, so it must not be scaled: `Money.cents()` reads its input as rands and multiplies by 100, and
   * routing a cent figure through it printed every amount on the billing page a hundred times too large
   * (a R 6 000.00 rent rendered as "R 600 000,00"). */
  money(value, { asCents = false, withUnit = true } = {}) {
    if (value === null || value === undefined || value === '') return '—';
    // A string with no digit in it is not zero. Money.centsOf() answers 0 for junk (it is the
    // NUMERIC normaliser, and a ledger row wants a number), but on a billing page "R 0,00" is the sentence
    // "you owe nothing" — so a value the template could not read says so instead.
    if (typeof value === 'string' && !/[0-9]/.test(value)) return '—';
    const cents = asCents ? Money.round(Number(value)) : Money.centsOf(value);
    if (cents === null || !Number.isFinite(cents)) return '—';
    const formatted = (cents / 100).toLocaleString('en-ZA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return withUnit ? `R ${formatted}` : formatted;
  }

  /** Money.sql(cents) → "1234.56"; used for exact strings the page must not re-round. */
  exact(cents) {
    const n = Number(cents);
    return Number.isFinite(n) ? Money.sql(n) : '—';
  }

  /** Integer cents → "R 1 234,56" (API/JSON shapes carry cents internally, so a page reads them as such). */
  moneyCents(cents) {
    return this.money(cents, { asCents: true });
  }

  percent(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return `${n.toLocaleString('en-ZA', { maximumFractionDigits: 2 })}%`;
  }

  decimal(value, digits = 1) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return n.toLocaleString('en-ZA', { minimumFractionDigits: digits, maximumFractionDigits: digits });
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

  /** "in 3 days" / "6 days late" — plan renewals and past-due warnings. */
  inDays(value) {
    const d = ViewHelpers.dateObj(value);
    if (!d) return null;
    const today = new Date();
    const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()) - new Date(today.getFullYear(), today.getMonth(), today.getDate())) / 86400000);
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

  /** charge/payout/subscription status → the shared .cf-status-* pill class. */
  statusClass(status) {
    const s = String(status || 'pending').toLowerCase();
    const map = {
      paid: 'confirmed',
      success: 'confirmed',
      active: 'live',
      auth: 'submitted',
      in_transit: 'submitted',
      past_due: 'deactivated',
      failed: 'rejected',
      reversed: 'rejected',
      canceled: 'draft',
      refunded: 'deactivated',
      pending: 'pending',
    };
    return `cf-status cf-status-${map[s] || s}`;
  }

  /** "Paid" / "In transit" — status text for a table cell. */
  statusLabel(status) {
    return String(status || '—').replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
  }

  label(value, fallback = '—') {
    const s = String(value === null || value === undefined ? '' : value).trim();
    return s || fallback;
  }

  /** payer.default_auth_id + last4 → "Visa •••• 4084" (never a full code). */
  cardLabel(authCode, last4, brand) {
    const four = String(last4 || (authCode ? String(authCode).slice(-4) : '')).replace(/\D/g, '');
    const name = String(brand || 'card').toUpperCase();
    return four ? `${name} •••• ${four}` : `${name} on file`;
  }

  /** A gateway/ledger reference in monospace, safely truncated. */
  ref(value, max = 24) {
    const s = String(value || '').trim();
    if (!s) return '—';
    return s.length > max ? `${s.slice(0, max)}…` : s;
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
