'use strict';

/**
 * Validators — every inbound field is checked here, once, so services/repositories
 * can trust their inputs. All methods return `{ values, errors }` where `errors`
 * maps field → first human-readable message (empty object = valid), matching the
 * platform error contract `{"error":{"code":"validation_failed","details":…}}`.
 */
class Validators {
  static text(value, { min = 0, max = 255, required = false, name = 'This field', collapse = false } = {}) {
    let v = String(value === undefined || value === null ? '' : value).trim();
    if (collapse) v = v.replace(/\s+/g, ' ');
    if (!v) return required ? { value: '', error: `${name} is required.` } : { value: '', error: null };
    if (v.length < min) return { value: v, error: `${name} must be at least ${min} characters.` };
    if (v.length > max) return { value: v, error: `${name} must be ${max} characters or fewer.` };
    return { value: v, error: null };
  }

  static positiveId(value, name = 'Id') {
    const n = Number.parseInt(String(value), 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  static id(value, { required = false, name = 'Id' } = {}) {
    const n = Validators.positiveId(value, name);
    if (n) return { value: n, error: null };
    if (required) return { value: null, error: `${name} must be a positive integer.` };
    return { value: null, error: null };
  }

  static bool(value, fallback = false) {
    if (value === undefined || value === null || value === '') return fallback;
    if (typeof value === 'boolean') return value;
    return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
  }

  /** Loose but honest address check — the engine is not a mail validator, it is a sender. */
  static email(value, { name = 'Email address' } = {}) {
    const v = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
    if (!v) return { value: '', error: null };
    if (v.length > 254 || !/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(v)) return { value: v, error: `${name} does not look valid.` };
    return { value: v, error: null };
  }

  /** Same shape the account service accepts for phone numbers (§2). */
  static phone(value, { name = 'Phone number' } = {}) {
    const v = String(value === undefined || value === null ? '' : value).trim();
    if (!v) return { value: '', error: null };
    if (!/^\+?[0-9][0-9\s\-()]{5,19}$/.test(v)) return { value: v, error: `${name} must be digits with an optional +.` };
    return { value: v.replace(/[()\s-]/g, ''), error: null };
  }

  /**
   * notification.link — only a same-platform http(s) URL or an absolute path, so a
   * caller can never plant a javascript: href that the bell then renders.
   */
  static link(value, { max = 500 } = {}) {
    const v = String(value === undefined || value === null ? '' : value).trim();
    if (!v) return { value: '', error: null };
    if (v.length > max) return { value: v, error: `link must be ${max} characters or fewer.` };
    if (/^https?:\/\//i.test(v) || /^\/(?!\/)/.test(v)) return { value: v, error: null };
    return { value: v, error: 'link must be an http(s) URL or a path starting with /.' };
  }

  /** `in-app` / `in_app` / `inbox` all mean the same channel to a caller. */
  static CHANNEL_ALIASES = {
    inapp: 'inapp', 'in-app': 'inapp', in_app: 'inapp', inbox: 'inapp', app: 'inapp',
    email: 'email', mail: 'email',
    sms: 'sms', whatsapp: 'sms', text: 'sms',
  };

  /**
   * channels:["inapp","email","sms"] → clean, ordered, de-duplicated list.
   * A string ("email" or "email,sms") is accepted too because callers forget JSON arrays.
   */
  static channels(value, { fallback = ['inapp'], name = 'channels' } = {}) {
    let raw = value;
    if (typeof raw === 'string') {
      const s = raw.trim();
      if (s.startsWith('[')) {
        try { raw = JSON.parse(s); } catch (err) { raw = s; }
      } else {
        raw = s;
      }
    }
    if (raw === undefined || raw === null || raw === '') return { value: fallback.slice(), error: null };
    const items = Array.isArray(raw) ? raw : String(raw).split(/[\s,]+/);
    const out = [];
    const unknown = [];
    for (const item of items) {
      const key = String(item === undefined || item === null ? '' : item).trim().toLowerCase();
      if (!key) continue;
      const mapped = Validators.CHANNEL_ALIASES[key];
      if (!mapped) { unknown.push(key); continue; }
      if (!out.includes(mapped)) out.push(mapped);
    }
    // In-app is always free and always attempted (Phase 5 §4), so it leads the list —
    // and a caller that asked for in-app ONLY keeps exactly that, rather than dropping
    // to no channel at all (which leaves the bell nothing to join on).
    if (!out.length) return { value: fallback.slice(), error: null };
    if (!out.includes('inapp')) out.unshift('inapp');
    if (unknown.length) return { value: out, error: `${name} must be in-app, email or sms (got ${unknown.join(', ')})` };
    return { value: out, error: null };
  }

  /** kind: application.new | job.assigned | … — a dotted slug, checked against the template catalog. */
  static kind(value, { known = [] } = {}) {
    const v = String(value === undefined || value === null ? '' : value).trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '.');
    if (!v) return { value: '', error: 'kind is required.', known: false };
    if (v.length < 2 || v.length > 40) return { value: v, error: 'kind must be 2–40 characters.', known: false };
    return { value: v, error: null, known: known.length === 0 || known.includes(v) };
  }

  /** ?from=&to= on GET /internal/usage — accepts a date or a timestamp. */
  static timestamp(value, { name = 'Date' } = {}) {
    const v = String(value === undefined || value === null ? '' : value).trim();
    if (!v) return { value: null, error: null };
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) return { value: null, error: `${name} is not a valid date.` };
    return { value: d, error: null };
  }

  static int(value, { min = 0, max = 1000, fallback = 0, name = 'Number' } = {}) {
    const n = Number.parseInt(String(value), 10);
    if (!Number.isFinite(n)) return { value: fallback, error: null };
    if (n < min || n > max) return { value: fallback, error: `${name} must be between ${min} and ${max}.` };
    return { value: n, error: null };
  }
}

module.exports = { Validators };
