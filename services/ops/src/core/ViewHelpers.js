'use strict';

/**
 * ViewHelpers — the only formatting code allowed in EJS templates (mounted on
 * res.locals by App so views call `fmt.money(x)` / `fmt.dateTime(x)`).
 * All HTML escaping is done by EJS itself (`<%= %>`).
 */
class ViewHelpers {
  constructor(config) {
    this.config = config;
  }

  /** listings.rent_zar is NUMERIC → pg returns a string. */
  money(value, { withUnit = true } = {}) {
    const n = Number(value || 0);
    if (!Number.isFinite(n)) return '—';
    const formatted = n.toLocaleString('en-ZA', { minimumFractionDigits: 0, maximumFractionDigits: 0 });
    return withUnit ? `R ${formatted}` : formatted;
  }

  decimal(value, digits = 2) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    return n.toLocaleString('en-ZA', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }

  dateTime(value) {
    const d = ViewHelpers.dateObj(value);
    if (!d) return '—';
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  date(value) {
    const d = ViewHelpers.dateObj(value);
    if (!d) return '—';
    const p = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }

  /** "3 min ago" style, used on queues and timelines. */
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

  static dateObj(value) {
    if (value === null || value === undefined || value === '') return null;
    const d = value instanceof Date ? value : new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  /** listings.listing.status → .cf-status-<status> design-system class. */
  statusClass(status) {
    return `cf-status cf-status-${String(status || 'draft').toLowerCase()}`;
  }

  initials(name) {
    return String(name || '?').trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase();
  }

  truncate(text, max = 160) {
    const s = String(text || '').replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  }

  queryWithout(keys, query = {}) {
    const out = {};
    for (const [k, v] of Object.entries(query)) {
      if (keys.includes(k) || v === undefined || v === '') continue;
      out[k] = v;
    }
    return out;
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
      return JSON.stringify(value, null, 2);
    } catch (e) {
      return '{}';
    }
  }

  /**
   * JSON for a `<script type="application/json">` block that the page's own JavaScript reads back.
   *
   * This is the one place `<%=` must not be used: inside a script element the browser takes the text raw and
   * does not decode entities, so EJS's escaping would reach `JSON.parse` as an ampersand-quot sequence and
   * throw. What does have to happen is neutralising the characters that can end the element early - a lease
   * title carrying a closing script tag would otherwise close the block and run the rest of the page as code.
   *
   * `<` and `>` become their JSON unicode escapes, which parse back into the original characters, so
   * the data is unchanged and the markup cannot be escaped. U+2028 and U+2029 go the same way: legal in JSON,
   * illegal in a JavaScript string literal before ES2019, and an engine that still reads them as a line break
   * reports the whole block as a syntax error instead of handing over data.
   */
  scriptJson(value) {
    let out = '';
    try {
      out = JSON.stringify(value === undefined ? null : value);
    } catch (e) {
      return 'null';
    }
    return out
      .replace(/[<>]/g, (c) => (c === '<' ? '\\u003c' : '\\u003e'))
      .split(String.fromCharCode(0x2028)).join('\\u2028')
      .split(String.fromCharCode(0x2029)).join('\\u2029');
  }

  count(value) {
    const n = Number(value || 0);
    return Number.isFinite(n) ? n.toLocaleString('en-ZA') : '0';
  }
}

module.exports = { ViewHelpers };
