'use strict';

/**
 * Validators — every inbound field is checked here, once, so services/repositories can
 * trust their inputs. All methods return `{ values, errors }` where `errors` maps
 * field → first human-readable message (empty object = valid), matching the platform
 * error contract `{"error":{"code":"validation_failed","details":{…}}}`.
 */
class Validators {
  static text(value, { min = 0, max = 255, required = false, name = 'This field' } = {}) {
    const v = String(value === undefined || value === null ? '' : value).trim();
    if (!v) return required ? { value: '', error: `${name} is required.` } : { value: '', error: null };
    if (v.length < min) return { value: v, error: `${name} must be at least ${min} characters.` };
    if (v.length > max) return { value: v, error: `${name} must be ${max} characters or fewer.` };
    return { value: v, error: null };
  }

  /** Comma string | array | JSON string → clean array of non-empty strings. */
  static list(value, { maxItems = 24 } = {}) {
    let raw = value;
    if (typeof raw === 'string') {
      const s = raw.trim();
      if (s.startsWith('[')) {
        try { raw = JSON.parse(s); } catch (err) { raw = s; }
      }
    }
    const items = Array.isArray(raw) ? raw : String(raw === undefined || raw === null ? '' : raw).split(',');
    const out = [];
    for (const item of items) {
      const v = String(item === undefined || item === null ? '' : item).replace(/\s+/g, ' ').trim();
      if (!v) continue;
      if (!out.includes(v) && out.length < maxItems) out.push(v);
    }
    return out;
  }

  /** trades: ids (ints) — accepts [3,1], "3,1", "3", or the ?trade=3 shape. */
  static idList(value) {
    const items = Array.isArray(value) ? value : String(value === undefined || value === null ? '' : value).split(/[\s,]+/);
    const out = [];
    for (const item of items) {
      const n = Number.parseInt(String(item).trim(), 10);
      if (Number.isFinite(n) && n > 0 && !out.includes(n)) out.push(n);
    }
    return out;
  }

  static bool(value, fallback = false) {
    if (value === undefined || value === null || value === '') return fallback;
    if (typeof value === 'boolean') return value;
    return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
  }

  /** '2026-09-30' (the scheduled_for DATE column) — strict ISO so pg never guesses. */
  static isoDate(value, { name = 'Date' } = {}) {
    const s = String(value === undefined || value === null ? '' : value).trim();
    if (!s) return { value: null, error: null };
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (!m) return { value: null, error: `${name} must look like 2026-09-30.` };
    const d = new Date(`${s}T00:00:00Z`);
    if (Number.isNaN(d.getTime()) || d.getUTCFullYear() !== Number(m[1]) || d.getUTCMonth() + 1 !== Number(m[2]) || d.getUTCDate() !== Number(m[3])) {
      return { value: null, error: `${name} is not a real date.` };
    }
    return { value: s, error: null };
  }

  static money(value, { name = 'Amount', max = 5000000 } = {}) {
    const s = String(value === undefined || value === null ? '' : value).trim();
    if (!s) return { value: null, error: null };
    const n = Number(s.replace(/[,\s]/g, '').replace(/^R/i, ''));
    if (!Number.isFinite(n) || n < 0) return { value: null, error: `${name} must be a positive number.` };
    if (n > max) return { value: null, error: `${name} is too large.` };
    return { value: Math.round(n * 100) / 100, error: null };
  }

  static positiveId(value, name = 'Id') {
    const n = Number.parseInt(String(value), 10);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  /** service_request.rating is `INT CHECK (rating BETWEEN 1 AND 5)` — optional here. */
  static rating(value, { name = 'Rating' } = {}) {
    const s = String(value === undefined || value === null ? '' : value).trim();
    if (!s) return { value: null, error: null };
    const n = Number.parseInt(s, 10);
    if (!Number.isFinite(n) || n < 1 || n > 5) return { value: null, error: `${name} must be a whole number from 1 to 5.` };
    return { value: n, error: null };
  }

  /** Case/space-insensitive membership test against a schema CHECK list. */
  static oneOf(value, allowed = [], { name = 'Value', fallback = null, required = false } = {}) {
    const s = String(value === undefined || value === null ? '' : value).trim().toLowerCase().replace(/\s+/g, '_');
    if (!s) return { value: fallback, error: required ? `${name} is required.` : null };
    if (!allowed.includes(s)) return { value: fallback, error: `${name} must be one of: ${allowed.join(', ')}.` };
    return { value: s, error: null };
  }

  /** ?status=pending | ?status=pending,approved | ?status[]=x → validated statuses. */
  static statusList(value, allowed = []) {
    const items = Array.isArray(value) ? value : String(value === undefined || value === null ? '' : value).split(',');
    const out = [];
    for (const item of items) {
      const s = String(item || '').trim().toLowerCase();
      if (!s) continue;
      if (allowed.includes(s) && !out.includes(s)) out.push(s);
    }
    return out;
  }

  // ------------------------------------------------------------------ profile

  /**
   * PUT /api/mine/profile — business_name ≥3 chars, ≥1 trade (known service_category
   * ids), ≥1 service area. `categories` is the maintenance.service_category list.
   */
  static profile(input = {}, categories = []) {
    const errors = {};
    const values = {};

    const name = Validators.text(input.business_name, { min: 3, max: 120, required: true, name: 'Business name' });
    if (name.error) errors.business_name = name.error;
    values.business_name = name.value;

    const known = new Set(categories.map((c) => Number(c.id)));
    const trades = Validators.idList(input.trades === undefined ? input.trade : input.trades);
    if (trades.length === 0) errors.trades = 'Pick at least one trade you do.';
    else {
      const unknown = trades.filter((t) => known.size > 0 && !known.has(t));
      if (unknown.length) errors.trades = `Unknown trade id(s): ${unknown.join(', ')}.`;
    }
    values.trades = trades;

    const areas = Validators.list(input.service_areas, { maxItems: 24 });
    if (areas.length === 0) errors.service_areas = 'Add at least one area you serve (e.g. Wynberg, Claremont).';
    else if (areas.some((a) => a.length < 2)) errors.service_areas = 'Area names are too short.';
    values.service_areas = areas;

    const bio = Validators.text(input.bio, { max: 2000, name: 'Bio' });
    if (bio.error) errors.bio = bio.error;
    values.bio = bio.value;

    const phone = Validators.text(input.phone_public, { max: 32, name: 'Public phone number' });
    if (phone.error) errors.phone_public = phone.error;
    else if (phone.value && !/^\+?[0-9][0-9\s\-()]{5,19}$/.test(phone.value)) {
      errors.phone_public = 'Enter a valid phone number (digits, optional +).';
    }
    values.phone_public = phone.value;

    values.available = Validators.bool(input.available, true);

    return { values, errors };
  }

  /**
   * POST /internal/provider-profiles/:user_id/publication — the five fields an approval may publish, read
   * through one allowlist.
   *
   * The caller is a peer forwarding what a member typed on `/become-provider`, and that same form holds an ID
   * number, a mobile, a WhatsApp tick, a company registration, a tax reference, an insurance policy and two
   * references. Those stop here, in the one place that has to say why: the keys are named and nothing else is
   * looked at, so a field added to the application form publishes nothing until somebody decides — in this
   * function, where the decision is readable — that it belongs on a card a stranger can open.
   *
   * Caps come from `profile()` above, so a seeded value is never one the provider could not have typed
   * themselves; the desk would otherwise display a row its own PUT refuses. Unlike `profile()`, nothing is
   * required: an application may legitimately leave the business name blank (someone trading under their own
   * name) and the publication still has to be able to set `verification`.
   *
   * @param {object} input the peer's `profile` block, in this table's own column names
   * @param {Array<{id:number}>} categories the service_category rows a trade may be
   */
  static publication(input = {}, categories = []) {
    const src = input && typeof input === 'object' ? input : {};
    const errors = {};
    const values = {};

    const name = Validators.text(src.business_name, { max: 120, name: 'Business name' });
    if (name.error) errors.business_name = name.error;
    values.business_name = name.value;

    // An unknown trade id is dropped rather than refused: an application's answers are a snapshot, and a
    // category retired after someone applied must not cost them the publication of the nine that survived.
    const known = new Set(categories.map((c) => Number(c.id)));
    const rawTrades = Validators.idList(src.trades);
    const trades = rawTrades.filter((t) => !known.size || known.has(t));
    if (trades.length > 24) errors.trades = 'No more than 24 trades.';
    values.trades = trades;
    values.trades_dropped = rawTrades.length - trades.length;

    // Under two characters is a stray comma on a textarea, and these are the directory's filter chips.
    values.service_areas = Validators.list(src.service_areas, { maxItems: 24 }).filter((a) => a.length >= 2);

    const bio = Validators.text(src.bio, { max: 2000, name: 'Bio' });
    if (bio.error) errors.bio = bio.error;
    values.bio = bio.value;

    // NULL means "say nothing about availability", which is the answer whenever the caller has no tick to pass
    // on. `profile()` defaults a missing key to true because its form always submits the checkbox; a peer's
    // payload has no such guarantee, and guessing here would flip a provider's switch.
    const tick = src.available;
    values.available = (tick === undefined || tick === null || tick === '')
      ? null
      : (typeof tick === 'boolean' ? tick : ['1', 'true', 'yes', 'on'].includes(String(tick).trim().toLowerCase()));

    return { values, errors };
  }

  static availability(input = {}) {
    const source = input || {};
    const raw = source.available === undefined ? source.availability : source.available;
    return { values: { available: Validators.bool(raw, true) }, errors: {} };
  }

  // -------------------------------------------------------------- transitions

  /** POST /api/jobs/:id/accept — optional quote + scheduled date. */
  static accept(input = {}) {
    const errors = {};
    const values = {};

    const quote = Validators.money(input.quote_zar, { name: 'Quote' });
    if (quote.error) errors.quote_zar = quote.error;
    values.quote_zar = quote.value;

    const when = Validators.isoDate(input.scheduled_for, { name: 'Scheduled date' });
    if (when.error) errors.scheduled_for = when.error;
    if (when.value) {
      const today = new Date();
      const iso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
      if (when.value < iso) errors.scheduled_for = 'Scheduled date cannot be in the past.';
    }
    values.scheduled_for = when.value;

    const note = Validators.text(input.note, { max: 500, name: 'Note' });
    if (note.error) errors.note = note.error;
    values.note = note.value;

    return { values, errors };
  }

  /** POST /api/jobs/:id/complete — completion_notes, min 10 chars. */
  static complete(input = {}) {
    const errors = {};
    const notes = Validators.text(input.completion_notes, { min: 10, max: 2000, required: true, name: 'Completion notes' });
    if (notes.error) errors.completion_notes = notes.error;
    return { values: { completion_notes: notes.value }, errors };
  }

  /** POST /api/jobs/:id/decline-assignment — reason ends up in request_status_history.note. */
  static decline(input = {}) {
    const errors = {};
    const reason = Validators.text(input.reason, { min: 3, max: 500, required: true, name: 'Reason' });
    if (reason.error) errors.reason = reason.error;
    return { values: { reason: reason.value }, errors };
  }

  /** /jobs?state=… → one of the three provider buckets. */
  /**
   * ?state= tabs on GET /jobs. `invitations` is not a job bucket — it is the agreements lane
   * (docs/roles-applications-contracts-brief.md §7), listed here because one page answers "what is waiting
   * for me", and an unanswered invitation waits exactly as loudly as an unaccepted job.
   */
  static jobState(value) {
    const s = String(value || 'open').trim().toLowerCase();
    return ['open', 'active', 'done', 'returned', 'invitations'].includes(s) ? s : 'open';
  }
}

module.exports = { Validators };
