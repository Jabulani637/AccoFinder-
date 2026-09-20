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
    const d = value instanceof Date ? value : new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  count(value) {
    const n = Number(value || 0);
    return Number.isFinite(n) ? n.toLocaleString('en-ZA') : '0';
  }

  /** usage_log.cost_minor is ZAR cents → "R 0,10". */
  money(value, { withUnit = true } = {}) {
    if (value === null || value === undefined || value === '') return '—';
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    const formatted = n.toLocaleString('en-ZA', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
    return withUnit ? `R ${formatted}` : formatted;
  }

  /** ZAR cents → "R 0.10" (what the payments service will invoice in). */
  cents(minor) {
    const n = Number(minor);
    if (!Number.isFinite(n)) return '—';
    return `R ${(n / 100).toFixed(2)}`;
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
    const text = ViewHelpers.agoText(d);
    return text === null ? this.dateTime(d) : text;
  }

  /**
   * "just now" / "5 min ago" / "3 d ago", or null when the row is older than a month
   * (the caller then prints the absolute date). Static so the JSON bell feed and the
   * inbox page can never disagree about what "recently" looks like.
   */
  static agoText(value) {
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
    return null;
  }

  initials(name) {
    return String(name || '?').trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
  }

  truncate(text, max = 160) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  }

  /** delivery.status / channel → CSS hook (cf-status-* classes come from the design system). */
  statusClass(status) {
    return `cf-status cf-status-${String(status || 'queued').toLowerCase()}`;
  }

  channelLabel(channel) {
    return { inapp: 'In-app', email: 'Email', sms: 'SMS' }[String(channel)] || String(channel || '—');
  }

  label(value, fallback = '—') {
    const s = String(value === null || value === undefined ? '' : value).trim();
    return s || fallback;
  }

  /** An `http(s)` link only — never a javascript:/data: href from a caller's payload. */
  safeLink(link) {
    const raw = String(link || '').trim();
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw)) return raw;
    if (/^\/(?!\/)/.test(raw)) return raw;
    return '';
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
