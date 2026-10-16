'use strict';
const { Money } = require('./Money');
const { Dates } = require('./Dates');
const { Charge } = require('../models/Charge');
const { Payout } = require('../models/Payout');
const { Bill } = require('../models/Bill');
const { Mandate } = require('../models/Mandate');

// Both lists are read from the models rather than written out again here. `holding-fee-kind-consistency`
// exists because a fourth copy of the charge kinds drifted from the schema within a day of being added.
const BILLABLE_LINE_KINDS = Bill.LINE_KINDS.filter((kind) => kind !== 'rent');
const MANDATE_BANKS = Mandate.BANKS;

/**
 * Validators — every inbound field is checked here, once, so services/repositories can
 * trust their inputs. All methods return `{ values, errors }` where `errors` maps
 * field → first human-readable message (empty object = valid), matching the platform
 * error contract `{"error":{"code":"validation_failed","details":{…}}}`.
 *
 * The rule that matters for a money service: **amounts are only ever validated, never
 * invented.** A browser payload cannot set what is paid — `checkout` takes a kind and
 * plain ids and the amount comes from the ledger row or the `plan` table. Only the
 * `/internal/*` routes (CONTRACTS §8.4) may state an amount, because those callers are
 * the services that own the price (a landlord's invoice, a provider's job quote).
 */
class Validators {
  static text(value, { min = 0, max = 255, required = false, name = 'This field' } = {}) {
    const v = String(value === undefined || value === null ? '' : value).trim();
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
    const raw = String(value === undefined || value === null ? '' : value).trim();
    if (!raw) return required ? { value: null, error: `${name} is required.` } : { value: null, error: null };
    return { value: null, error: `${name} must be a positive whole number.` };
  }

  static bool(value, fallback = false) {
    if (value === undefined || value === null || value === '') return fallback;
    if (typeof value === 'boolean') return value;
    return ['1', 'true', 'yes', 'on'].includes(String(value).trim().toLowerCase());
  }

  /**
   * ZAR amount → integer cents. Accepts 199, '199', '199.00', 'R 1 234.56'.
   * @param {{min:number,max:number,name:string,required:boolean}} opts
   */
  static amount(value, { min = 1, max = Money.MAX_ZAR, name = 'Amount', required = true } = {}) {
    const raw = String(value === undefined || value === null ? '' : value).trim();
    if (!raw) return required ? { value: null, error: `${name} is required.` } : { value: null, error: null };
    const cents = Money.cents(raw);
    if (cents === null) return { value: null, error: `${name} must be a ZAR amount, e.g. 199.00.` };
    if (cents < Money.cents(min)) return { value: null, error: `${name} must be at least ${Money.format(Money.cents(min))}.` };
    if (cents > Money.cents(max)) return { value: null, error: `${name} is too large (max ${Money.format(Money.cents(max))}).` };
    return { value: cents, error: null };
  }

  /** Optional ISO timestamp/date used as a metering range bound ('2026-09-01' or full ISO). */
  static isoDateTime(value, { name = 'Date' } = {}) {
    const raw = String(value === undefined || value === null ? '' : value).trim();
    if (!raw) return { value: null, error: null };
    const d = new Date(raw.length === 10 ? `${raw}T00:00:00Z` : raw);
    if (Number.isNaN(d.getTime())) return { value: null, error: `${name} must be a date like 2026-09-01.` };
    return { value: d.toISOString(), error: null };
  }

  /** charge.kind per db/schema.sql CHECK + CONTRACTS §8.4. */
  static kind(value, { required = true } = {}) {
    const raw = String(value === undefined || value === null ? '' : value).trim().toLowerCase();
    if (!raw) return required ? { value: '', error: 'Kind is required.' } : { value: '', error: null };
    if (!Charge.KINDS.includes(raw)) {
      return { value: '', error: `Kind must be one of: ${Charge.KINDS.join(', ')}.` };
    }
    return { value: raw, error: null };
  }

  /** plan.code — schema TEXT, seeded as landlord_basic | landlord_pro | landlord_agency. */
  static planCode(value, { required = true } = {}) {
    const raw = String(value === undefined || value === null ? '' : value).trim();
    if (!raw) return required ? { value: '', error: 'Plan is required.' } : { value: '', error: null };
    if (!/^[a-z][a-z0-9_]{1,39}$/.test(raw)) return { value: '', error: 'Unknown plan code.' };
    return { value: raw, error: null };
  }

  /** Caller metadata: plain scalars only, so it can never smuggle an amount. */
  static meta(value, { max = 12 } = {}) {
    if (value === undefined || value === null || value === '') return {};
    if (typeof value === 'string') {
      try { return Validators.meta(JSON.parse(value), { max }); } catch (err) { return {}; }
    }
    if (typeof value !== 'object' || Array.isArray(value)) return {};
    const out = {};
    for (const [key, raw] of Object.entries(value).slice(0, max)) {
      if (!/^[a-z][a-z0-9_]{0,30}$/i.test(key)) continue;
      if (['amount', 'amount_zar', 'status', 'price', 'fee'].includes(key.toLowerCase())) continue;
      out[key] = raw;
    }
    return out;
  }

  // ------------------------------------------------------------- inbound shapes

  /**
   * POST /internal/charges {user_id, kind, amount_zar, listing_id?|request_id?,
   *                         metadata?, initiate?}  (CONTRACTS §8.4)
   */
  static internalCharge(input = {}) {
    const errors = {};
    const values = {};

    const payer = Validators.id(input.user_id, { required: true, name: 'user_id' });
    if (payer.error) errors.user_id = payer.error;
    values.user_id = payer.value;

    const kind = Validators.kind(input.kind);
    if (kind.error) errors.kind = kind.error;
    values.kind = kind.value;

    const amount = Validators.amount(input.amount_zar === undefined ? input.amount : input.amount_zar, { name: 'amount_zar' });
    if (amount.error) errors.amount_zar = amount.error;
    values.amount_cents = amount.value;

    const listing = Validators.id(input.listing_id, { name: 'listing_id' });
    if (listing.error) errors.listing_id = listing.error;
    values.listing_id = listing.value;

    const request = Validators.id(input.request_id, { name: 'request_id' });
    if (request.error) errors.request_id = request.error;
    values.request_id = request.value;

    if (values.kind === 'plan') {
      const plan = Validators.planCode(input.plan_code || input.metadata?.plan_code);
      if (plan.error) errors.plan_code = plan.error;
      values.plan_code = plan.value;
      if (!values.plan_code) errors.plan_code = errors.plan_code || 'plan_code is required for a plan charge.';
    } else {
      values.plan_code = Validators.planCode(input.plan_code, { required: false }).value || null;
    }

    values.meta = { ...Validators.meta(input.metadata), ...(input.note ? { note: String(input.note).slice(0, 200) } : {}) };
    values.initiate = Validators.bool(input.initiate, true);
    values.saved_card = Validators.bool(input.saved_card, false);
    return { values, errors };
  }

  /** POST /internal/payouts {user_id, amount_zar, note?, request_id?, bank?} (§8.4). */
  static internalPayout(input = {}) {
    const errors = {};
    const values = {};

    const payee = Validators.id(input.user_id, { required: true, name: 'user_id' });
    if (payee.error) errors.user_id = payee.error;
    values.user_id = payee.value;

    const amount = Validators.amount(input.amount_zar === undefined ? input.amount : input.amount_zar, { name: 'amount_zar' });
    if (amount.error) errors.amount_zar = amount.error;
    values.amount_cents = amount.value;

    const request = Validators.id(input.request_id, { name: 'request_id' });
    if (request.error) errors.request_id = request.error;
    values.request_id = request.value;

    const note = Validators.text(input.note, { max: 200, name: 'note' });
    if (note.error) errors.note = note.error;
    values.note = note.value;

    const bank = Validators.meta(input.bank || input.beneficiary, { max: 8 });
    values.bank = {
      account_name: String(bank.account_name || bank.name || '').slice(0, 80),
      account_number: String(bank.account_number || '').replace(/\D/g, '').slice(0, 20),
      bank_code: String(bank.bank_code || '').replace(/\D/g, '').slice(0, 10),
      recipient_code: String(bank.recipient_code || '').slice(0, 40),
    };
    values.initiate = Validators.bool(input.initiate, true);
    return { values, errors };
  }

  /**
   * POST /api/mine/checkout {kind, listing_id?|request_id?|plan_code?|charge_id?}
   * — no amount, ever: the ledger row or the `plan` table sets it.
   */
  static checkout(input = {}) {
    const errors = {};
    const values = {};

    const chargeId = Validators.id(input.charge_id, { name: 'charge_id' });
    if (chargeId.error) errors.charge_id = chargeId.error;
    values.charge_id = chargeId.value;

    const kind = Validators.kind(input.kind, { required: !values.charge_id });
    if (kind.error) errors.kind = kind.error;
    values.kind = kind.value;

    const listing = Validators.id(input.listing_id, { name: 'listing_id' });
    if (listing.error) errors.listing_id = listing.error;
    values.listing_id = listing.value;

    const request = Validators.id(input.request_id, { name: 'request_id' });
    if (request.error) errors.request_id = request.error;
    values.request_id = request.value;

    const plan = Validators.planCode(input.plan_code, { required: values.kind === 'plan' });
    if (plan.error) errors.plan_code = plan.error;
    values.plan_code = plan.value;

    values.use_saved_card = Validators.bool(input.saved_card === undefined ? input.use_saved_card : input.saved_card, false);
    if (values.charge_id) {
      // Paying a charge the platform already raised for you: ids/kind come from the row.
      values.kind = null;
      values.listing_id = null;
      values.request_id = null;
      values.plan_code = null;
      errors.kind = null;
    }
    return { values: Validators.stripErrors(values), errors: Validators.clean(errors) };
  }

  /** POST /api/mine/subscription {plan_code} | {cancel:true} */
  static subscription(input = {}) {
    const errors = {};
    const values = {};
    values.cancel = Validators.bool(input.cancel, false);
    const plan = Validators.planCode(input.plan_code, { required: !values.cancel });
    if (plan.error) errors.plan_code = plan.error;
    values.plan_code = plan.value;
    if (!values.cancel && !values.plan_code) errors.plan_code = errors.plan_code || 'Choose a plan.';
    return { values, errors: Validators.clean(errors) };
  }

  /** PUT /api/mine/default-card {charge_id} — derived from the caller's own paid charge. */
  static defaultCard(input = {}) {
    const errors = {};
    const values = {};
    const chargeId = Validators.id(input.charge_id, { required: true, name: 'charge_id' });
    if (chargeId.error) errors.charge_id = chargeId.error;
    values.charge_id = chargeId.value;
    values.clear = Validators.bool(input.clear, false);
    return { values, errors: Validators.clean(errors) };
  }

  /** POST /api/charges/:id/refund {reason} — staff/admin only (Phase 7.1). */
  static refund(input = {}) {
    const errors = {};
    const reason = Validators.text(input.reason, { min: 3, max: 300, required: true, name: 'Reason' });
    if (reason.error) errors.reason = reason.error;
    return { values: { reason: reason.value }, errors: Validators.clean(errors) };
  }

  /** POST /api/plans/:code {amount_zar?, period?, perks?} — staff plan config. */
  static planConfig(input = {}) {
    const errors = {};
    const values = {};
    const amount = Validators.amount(input.amount_zar, { min: 0, required: false, name: 'amount_zar' });
    if (amount.error) errors.amount_zar = amount.error;
    values.amount_cents = amount.value;
    const period = String(input.period || '').trim().toLowerCase();
    if (period && !['month', 'year'].includes(period)) errors.period = 'period must be month or year.';
    values.period = period || null;
    values.perks = Validators.meta(input.perks, { max: 12 });
    const name = Validators.text(input.name, { max: 60, name: 'name' });
    if (name.error) errors.name = name.error;
    values.name = name.value;
    return { values, errors: Validators.clean(errors) };
  }

  /** ?after_id=&type=&limit= on the outbox feed (§3.4). */
  static eventQuery(query = {}, allowedTypes = []) {
    const values = {};
    const after = String(query.after_id === undefined ? query.after || '0' : query.after_id).trim();
    const n = Number.parseInt(after, 10);
    values.afterId = Number.isFinite(n) && n >= 0 ? n : 0;
    values.limit = Math.min(Math.max(Number.parseInt(String(query.limit || '50'), 10) || 50, 1), 200);
    const rawTypes = Array.isArray(query.type) ? query.type : String(query.type || '').split(',');
    values.types = rawTypes
      .map((t) => String(t || '').trim())
      .filter((t) => t && (!allowedTypes.length || allowedTypes.includes(t)));
    return { values, errors: {} };
  }

  /** GET /internal/charges?user_id=&kind=&status=&listing_id=&request_id= */
  static chargeQuery(query = {}) {
    const values = {};
    values.userId = Validators.positiveId(query.user_id);
    values.listingId = Validators.positiveId(query.listing_id);
    values.requestId = Validators.positiveId(query.request_id);
    values.chargeId = Validators.positiveId(query.charge_id || query.id);
    const kind = Validators.kind(query.kind, { required: false });
    values.kind = kind.value || null;
    const rawStatus = Array.isArray(query.status) ? query.status : String(query.status || '').split(',');
    values.statuses = rawStatus.map((s) => String(s || '').trim().toLowerCase()).filter((s) => Charge.STATUSES.includes(s));
    values.limit = Math.min(Math.max(Number.parseInt(String(query.limit || '50'), 10) || 50, 1), 200);
    return { values, errors: {} };
  }

  /**
   * GET /internal/payouts?user_id=&charge_id=&status=
   *
   * `charge_id` and not `request_id`: `payout` carries the charge that funded it, and the job lives on that
   * charge. A filter this door could not honour in SQL would answer "my payout for job 7" with every payout
   * the platform has ever made, which is the sort of thing a money read must never quietly do.
   */
  static payoutQuery(query = {}) {
    const values = {};
    values.userId = Validators.positiveId(query.user_id);
    values.chargeId = Validators.positiveId(query.charge_id || query.charge);
    const rawStatus = Array.isArray(query.status) ? query.status : String(query.status || '').split(',');
    values.statuses = rawStatus.map((s) => String(s || '').trim().toLowerCase()).filter((s) => Payout.STATUSES.includes(s));
    values.limit = Math.min(Math.max(Number.parseInt(String(query.limit || '50'), 10) || 50, 1), 200);
    return { values, errors: {} };
  }

  /** GET /internal/usage/invoice {user_id?, from?, to?} — pulls notify metering rows. */
  static usageInvoice(input = {}) {
    const errors = {};
    const values = {};
    const owner = Validators.id(input.user_id, { required: true, name: 'user_id' });
    if (owner.error) errors.user_id = owner.error;
    values.user_id = owner.value;
    const from = Validators.isoDateTime(input.from, { name: 'from' });
    if (from.error) errors.from = from.error;
    values.from = from.value;
    const to = Validators.isoDateTime(input.to, { name: 'to' });
    if (to.error) errors.to = to.error;
    values.to = to.value;
    return { values, errors: Validators.clean(errors) };
  }

  // ------------------------------------------------------------------ rent rails

  /**
   * A calendar day, always returned as 'YYYY-MM-DD'.
   *
   * This is a DATE and not a timestamp on purpose: a billing day is a fact about a calendar, not about an
   * instant, and `new Date('2026-03-01')` is an instant (UTC midnight) that a server in Sast turns into the
   * previous afternoon. `Dates.of` is the one place that decides how a day is read.
   */
  static date(value, { required = false, name = 'Date' } = {}) {
    if (value === undefined || value === null || value === '') {
      return { value: null, error: required ? `${name} is required.` : null };
    }
    const iso = Dates.of(value);
    if (!iso) return { value: null, error: `${name} must be a real date, like 2026-03-01.` };
    return { value: iso, error: null };
  }

  /** POST /internal/leases — opens the obligation that every later bill is read from. */
  static lease(input = {}) {
    const errors = {};
    const values = {};

    const listing = Validators.id(input.listing_id, { required: true, name: 'listing_id' });
    if (listing.error) errors.listing_id = listing.error;
    values.listing_id = listing.value;

    const resident = Validators.id(input.resident_user_id, { required: true, name: 'resident_user_id' });
    if (resident.error) errors.resident_user_id = resident.error;
    values.resident_user_id = resident.value;

    const host = Validators.id(input.host_user_id, { required: true, name: 'host_user_id' });
    if (host.error) errors.host_user_id = host.error;
    values.host_user_id = host.value;

    const negotiation = Validators.id(input.negotiation_id, { name: 'negotiation_id' });
    if (negotiation.error) errors.negotiation_id = negotiation.error;
    values.negotiation_id = negotiation.value;

    const amount = Validators.amount(
      input.base_rent_zar === undefined ? input.base_rent : input.base_rent_zar,
      { name: 'base_rent_zar' }
    );
    if (amount.error) errors.base_rent_zar = amount.error;
    values.base_rent_cents = amount.value;

    const period = String(input.period || 'month').trim().toLowerCase();
    values.period = ['week', 'month'].includes(period) ? period : null;
    if (!values.period) errors.period = 'period must be "week" or "month".';

    const day = Number.parseInt(String(input.billing_day === undefined ? '1' : input.billing_day), 10);
    values.billing_day = Number.isFinite(day) && day >= 1 && day <= 28 ? day : null;
    if (values.billing_day === null) errors.billing_day = 'billing_day must be between 1 and 28.';

    const start = Validators.date(input.start_date, { required: true, name: 'start_date' });
    if (start.error) errors.start_date = start.error;
    values.start_date = start.value;

    const end = Validators.date(input.end_date, { name: 'end_date' });
    if (end.error) errors.end_date = end.error;
    values.end_date = end.value;

    // A lease that ends before it starts would produce a negative first period, and `Lease.rentFor`
    // would pro-rate it. Better a 400 here than a bill nobody can explain.
    if (values.start_date && values.end_date && values.end_date <= values.start_date) {
      errors.end_date = 'end_date must be after start_date.';
    }

    const collect = String(input.collect || 'manual').trim().toLowerCase();
    values.collect = ['mandate', 'manual'].includes(collect) ? collect : null;
    if (!values.collect) errors.collect = 'collect must be "mandate" or "manual".';

    return { values, errors: Validators.clean(errors) };
  }

  /** POST /internal/leases/:id/lines — one of the host's standing extras on top of rent. */
  static leaseLine(input = {}) {
    const errors = {};
    const values = {};

    const kind = String(input.kind || '').trim().toLowerCase();
    // 'rent' is excluded because rent already lives on the lease. A second copy of one number is a
    // discrepancy waiting to happen, and the schema says the same thing as a CHECK.
    values.kind = BILLABLE_LINE_KINDS.includes(kind) ? kind : null;
    if (!values.kind) errors.kind = `kind must be one of ${BILLABLE_LINE_KINDS.join(', ')}.`;

    const label = Validators.text(input.label, { max: 120, required: true, name: 'label' });
    if (label.error) errors.label = label.error;
    values.label = label.value;

    const amount = Validators.amount(input.amount_zar === undefined ? input.amount : input.amount_zar, { name: 'amount_zar' });
    if (amount.error) errors.amount_zar = amount.error;
    values.amount_cents = amount.value;

    const every = String(input.every || 'month').trim().toLowerCase();
    values.every = ['once', 'week', 'month'].includes(every) ? every : null;
    if (!values.every) errors.every = 'every must be "once", "week" or "month".';

    const from = Validators.date(input.from_date, { name: 'from_date' });
    if (from.error) errors.from_date = from.error;
    values.from_date = from.value;

    const to = Validators.date(input.to_date, { name: 'to_date' });
    if (to.error) errors.to_date = to.error;
    values.to_date = to.value;
    if (values.from_date && values.to_date && values.to_date < values.from_date) {
      errors.to_date = 'to_date must be on or after from_date.';
    }

    return { values, errors: Validators.clean(errors) };
  }

  /**
   * POST /internal/mandates — ask the guest to authorise a DebiCheck mandate.
   *
   * There is deliberately no `account_number` in this shape, and the validator rejects one if a caller
   * sends it. The bank account belongs to the provider's vault; the reference it hands back is what we
   * keep. POPIA is the reason, and "we could not leak it even if we wanted to" is the point.
   */
  static mandateRequest(input = {}) {
    const errors = {};
    const values = {};

    const lease = Validators.id(input.lease_id, { required: true, name: 'lease_id' });
    if (lease.error) errors.lease_id = lease.error;
    values.lease_id = lease.value;

    for (const forbidden of ['account_number', 'accountNumber', 'branch_number', 'card_number']) {
      if (input[forbidden] !== undefined && input[forbidden] !== null && input[forbidden] !== '') {
        errors[forbidden] = 'AccoFinder does not accept bank account details. The provider holds them; we keep only its reference.';
      }
    }

    const bank = String(input.bank || '').trim().toLowerCase();
    values.bank = Object.keys(MANDATE_BANKS).includes(bank) ? bank : (bank || null);
    if (bank && !values.bank) errors.bank = `bank must be one of ${Object.keys(MANDATE_BANKS).join(', ')}.`;

    const type = String(input.account_type || 'cheque').trim().toLowerCase();
    values.account_type = ['cheque', 'savings', 'business'].includes(type) ? type : null;
    if (!values.account_type) errors.account_type = 'account_type must be "cheque", "savings" or "business".';

    const last4 = String(input.account_last4 || '').replace(/\D/g, '');
    values.account_last4 = last4.length <= 4 ? last4.slice(-4) : null;
    if (values.account_last4 === null) errors.account_last4 = 'account_last4 must be the last four digits only.';

    return { values, errors: Validators.clean(errors) };
  }

  /** The daily passes: {today?, lead?, limit?} — never a browser's idea of "now". */
  static rentPass(input = {}) {
    const errors = {};
    const values = {};
    const today = Validators.date(input.today, { name: 'today' });
    if (today.error) errors.today = today.error;
    values.today = today.value;
    const lead = Number.parseInt(String(input.lead ?? input.lead_days ?? ''), 10);
    values.lead = Number.isFinite(lead) ? Math.min(Math.max(lead, 0), 60) : undefined;
    const limit = Number.parseInt(String(input.limit || '200'), 10);
    values.limit = Number.isFinite(limit) ? Math.min(Math.max(limit, 1), 500) : 200;
    return { values, errors: Validators.clean(errors) };
  }

  // ------------------------------------------------------------------- plumbing

  /** `null`/`''` errors from conditional branches never reach the client. */
  static clean(errors = {}) {
    const out = {};
    for (const [key, value] of Object.entries(errors)) if (value) out[key] = value;
    return out;
  }

  static stripErrors(values = {}) {
    const out = {};
    for (const [key, value] of Object.entries(values)) if (key !== 'errors') out[key] = value;
    return out;
  }
}

module.exports = { Validators };
