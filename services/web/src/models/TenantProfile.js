'use strict';

/**
 * TenantProfile — the rental application details a landlord needs, as held by
 * services/account (CONTRACTS §4).
 *
 * Two jobs. It shapes account's payload for views/profile.ejs, and it carries the
 * field table (SECTIONS/FIELDS) the template loops over, so adding a question to
 * the form is one line here rather than a paragraph of markup.
 *
 * `validate()` mirrors account's rules for the things a browser can check cheaply.
 * It is not the authority — account re-checks everything, including the South
 * African ID checksum, which needs the Luhn pass the identity service owns.
 *
 * Every control names an `autocomplete` token (pattern library 02). Where a browser
 * really has a value — name, phone, email, the address parts, date of birth, employer
 * — it gets the standard token so autofill can offer it. Where the answer is something
 * only this applicant knows (occupation, bank, a referee's relationship, years known) it
 * gets `off`, which is a token too: better to say "do not guess here" in the markup than
 * to leave the field bare and let autofill put a birthday into "Monthly income".
 */
const SECTIONS = [
  {
    key: 'identity',
    title: 'Who you are',
    help: 'Printed exactly as it appears on your document. An accommodation provider needs this to draw up a lease.',
    fields: [
      { name: 'first_name', label: 'First name', max: 60, required: true, autocomplete: 'given-name' },
      { name: 'last_name', label: 'Surname', max: 60, required: true, autocomplete: 'family-name' },
      { name: 'id_type', label: 'Type of identification', type: 'select', autocomplete: 'off', options: [
        ['sa_id', 'South African ID number'], ['passport', 'Passport'],
        ['refugee_permit', 'Refugee permit'], ['none', 'I do not want to give one yet'],
      ] },
      { name: 'id_number', label: 'ID number', secret: true,
        hint: '13 digits for a South African ID. Stored encrypted; leave blank to keep the number already saved.' },
      { name: 'date_of_birth', label: 'Date of birth', type: 'date', autocomplete: 'bday', hint: 'Filled in from your ID number if you leave it blank.' },
      { name: 'nationality', label: 'Nationality', max: 60, autocomplete: 'off' },
      { name: 'gender', label: 'Gender', type: 'select', autocomplete: 'off', options: [
        ['', 'Prefer not to say'], ['female', 'Female'], ['male', 'Male'], ['other', 'Other'],
      ] },
    ],
  },
  {
    key: 'address',
    title: 'Where you live now',
    help: 'Your current address. Accommodation Providers check it against the utilities bill they ask for.',
    fields: [
      { name: 'street', label: 'Street and number', max: 160, required: true, autocomplete: 'street-address' },
      { name: 'suburb', label: 'Suburb', max: 60, required: true, autocomplete: 'address-level3' },
      { name: 'city', label: 'City or town', max: 60, required: true, autocomplete: 'address-level2' },
      { name: 'province', label: 'Province', type: 'select', autocomplete: 'address-level1', options: [
        ['', 'Choose one'], ['Eastern Cape', 'Eastern Cape'], ['Free State', 'Free State'],
        ['Gauteng', 'Gauteng'], ['KwaZulu-Natal', 'KwaZulu-Natal'], ['Limpopo', 'Limpopo'],
        ['Mpumalanga', 'Mpumalanga'], ['North West', 'North West'],
        ['Northern Cape', 'Northern Cape'], ['Western Cape', 'Western Cape'],
      ] },
      { name: 'postal_code', label: 'Postal code', max: 16, required: true, autocomplete: 'postal-code' },
      { name: 'country', label: 'Country', max: 60, required: true, autocomplete: 'country-name' },
    ],
  },
  {
    key: 'income',
    title: 'How you pay',
    help: 'The affordability test. Your employer may be phoned to confirm it.',
    fields: [
      { name: 'employment_status', label: 'Employment', type: 'select', autocomplete: 'off', options: [
        ['', 'Choose one'], ['employed', 'Employed'], ['self_employed', 'Self-employed'],
        ['part_time', 'Part-time'], ['student', 'Student'], ['retired', 'Retired'],
        ['unemployed', 'Between jobs'], ['other', 'Other'],
      ] },
      { name: 'occupation', label: 'Occupation', max: 80, autocomplete: 'off' },
      { name: 'employer_name', label: 'Employer', max: 120, autocomplete: 'organization' },
      { name: 'employer_phone', label: 'Employer phone', max: 32, type: 'tel', autocomplete: 'tel' },
      { name: 'monthly_income', label: 'Monthly income (R)', type: 'number', step: 'any', autocomplete: 'off', hint: 'Before deductions, for you and your co-tenants together.' },
      { name: 'bank_name', label: 'Bank', max: 80, required: true, autocomplete: 'off', hint: 'e.g. Capitec, FNB, Standard Bank' },
      { name: 'bank_account', label: 'Account number', secret: true,
        hint: 'Stored encrypted. Leave blank to keep the number already saved.' },
      { name: 'bank_branch_code', label: 'Branch code', max: 20, autocomplete: 'off', hint: 'Optional — 6 digits. Your bank can find it from the account number.' },
    ],
  },
  {
    key: 'household',
    title: 'Who and what you bring',
    help: 'Answer honestly — these are the things an accommodation provider most often evicts over.',
    fields: [
      { name: 'occupants', label: 'People moving in', type: 'number', min: 0, max: 20, autocomplete: 'off' },
      { name: 'has_vehicle', label: 'I have a vehicle', type: 'checkbox', autocomplete: 'off' },
      { name: 'vehicle_desc', label: 'Vehicle and licence disc', max: 80, autocomplete: 'off', hint: 'e.g. White Toyota Corolla, CA 123456' },
      { name: 'has_pets', label: 'I have pets', type: 'checkbox', autocomplete: 'off' },
      { name: 'pet_desc', label: 'Pets', max: 120, autocomplete: 'off', hint: 'Breed and size, if any' },
      { name: 'smokes', label: 'I smoke', type: 'checkbox', autocomplete: 'off' },
      { name: 'likes', label: 'What you like, how you live', type: 'textarea', max: 500, rows: 4, autocomplete: 'off',
        hint: 'Optional. An accommodation provider reads this with your application — working from home, a garden, quiet hours, pets you help walk.' },
    ],
  },
  {
    key: 'next_of_kin',
    title: 'Next of kin',
    help: 'Someone we can call if we cannot reach you. Ask them first.',
    fields: [
      { name: 'kin_name', label: 'Full name', listLabel: 'Next-of-kin name', max: 120, required: true, autocomplete: 'name' },
      { name: 'kin_relation', label: 'Relationship', listLabel: 'Next-of-kin relationship', max: 40, required: true, autocomplete: 'off', hint: 'Mother, sister, uncle…' },
      { name: 'kin_phone', label: 'Phone', listLabel: 'Next-of-kin phone', max: 32, type: 'tel', required: true, autocomplete: 'tel' },
      { name: 'kin_email', label: 'Email', max: 160, type: 'email', autocomplete: 'email' },
      { name: 'kin_address', label: 'Address', max: 200, autocomplete: 'street-address' },
    ],
  },
];

/** Three referee rows on the page; the JSON API will take up to six. */
const REFEREE_ROWS = 3;
const REFEREE_FIELDS = [
  ['name', 'Name', 120, 'name'], ['relation', 'Who they are', 40, 'off'], ['phone', 'Phone', 32, 'tel'], ['years', 'Years known', 2, 'off'],
];

/** Readiness slugs account reports that are not one of this form's fields. */
const EXTRA_LABELS = { about: 'a few lines about you' };

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g;

class TenantProfile {
  /** @param {{tenant?: object, readiness?: object}} [source] account's payload */
  constructor({ tenant = {}, readiness = {} } = {}) {
    for (const section of SECTIONS) {
      for (const field of section.fields) {
        this[field.name] = field.type === 'checkbox' ? Boolean(tenant[field.name]) : stringOf(tenant[field.name]);
      }
    }

    this.referees = arrayFrom(tenant.referees);
    this.percent = Number.isFinite(readiness.percent) ? Math.max(0, Math.min(100, Math.round(readiness.percent))) : 0;
    this.missing = Array.isArray(readiness.missing) ? readiness.missing.map(stringOf).filter(Boolean) : [];
    this.updatedAt = tenant.updated_at || null;
    this.sharingAllowedAt = tenant.sharing_allowed_at || null;
    this.idNumberMasked = stringOf(tenant.id_number_masked);
    /** The plaintext number is never part of this object: account withholds it from its owner too. */
    this.bankAccountMasked = stringOf(tenant.bank_account_masked);
    this.bankAccountTail = stringOf(tenant.bank_account_tail);
  }

  /** @param {object|null} body @returns {TenantProfile|null} */
  static fromAccount(body) {
    if (!body || !body.tenant) return null;
    return new TenantProfile(body);
  }

  /** A rejected form redrawn with the member's answers, not account's. */
  static fromBody(body = {}) {
    return new TenantProfile({ tenant: TenantProfile.validate(body).payload });
  }

  static sections() { return SECTIONS; }

  static get refereeRows() { return REFEREE_ROWS; }

  static get refereeFields() { return REFEREE_FIELDS; }

  /** Field metadata by name, for labels in error messages. */
  static field(name) {
    for (const section of SECTIONS) {
      const found = section.fields.find((f) => f.name === name);
      if (found) return found;
    }
    if (EXTRA_LABELS[name]) return { name, label: EXTRA_LABELS[name] };
    return name === 'referees' ? { name: 'referees', label: 'Referees' } : null;
  }

  static get fullName() {
    return SECTIONS.reduce((all, section) => all.concat(section.fields), []);
  }

  get hasAny() {
    return TenantProfile.fullName.some((f) => !f.secret && this[f.name] !== '') || this.referees.length > 0;
  }

  get idNumberLabel() {
    if (this.id_number) return '•'.repeat(Math.max(0, this.id_number.length - 4)) + this.id_number.slice(-4);
    return this.idNumberMasked;
  }

  /** The "Stored: …" hint for a sealed field, '' for any other name. */
  secretMask(name) {
    if (name === 'id_number') return this.idNumberLabel;
    if (name === 'bank_account') return this.bankAccountMasked || (this.bankAccountTail ? `••••${this.bankAccountTail}` : '');
    return '';
  }

  /** The same missing slugs the meter counts, in the member's words. */
  get missingLabels() {
    return this.missing.map((name) => {
      const meta = TenantProfile.field(name);
      return meta ? (meta.listLabel || meta.label) : name;
    });
  }

  get incomeLabel() {
    const value = Number(String(this.monthly_income).replace(/[^\d.]/g, ''));
    return Number.isFinite(value) && value > 0 ? `R ${value.toLocaleString('en-ZA', { maximumFractionDigits: 0 })}` : '';
  }

  /**
   * The word for the answer this member chose. `''` has a label too — the select's own
   * "Choose one" placeholder — and that is a prompt to fill the form in, not a fact about
   * anybody, so an untouched profile reads as nothing rather than as a person whose job is
   * "Choose one".
   */
  get employmentLabel() {
    return this.employment_status ? labelOf('employment_status', this.employment_status) : '';
  }

  refereeRowsForForm() {
    const rows = [];
    for (let index = 0; index < REFEREE_ROWS; index += 1) {
      const row = this.referees[index] || { name: '', relation: '', phone: '', years: '' };
      rows.push({ index, name: row.name, relation: row.relation, phone: row.phone, years: row.years });
    }
    return rows;
  }

  /** @returns {object} everything the form echoes back */
  formValues() {
    const values = {};
    for (const field of TenantProfile.fullName) {
      // A sealed field always echoes back empty: account never gave us the digits.
      values[field.name] = field.secret ? '' : (field.type === 'checkbox' ? (this[field.name] ? 'on' : '') : this[field.name]);
    }
    this.referees.forEach((row, index) => {
      REFEREE_FIELDS.forEach(([key]) => {
        values[`referee_${index + 1}_${key}`] = stringOf(row[key]);
      });
    });
    return values;
  }

  toJSON() {
    const out = { readiness: { percent: this.percent, missing: this.missing } };
    for (const field of TenantProfile.fullName) {
      out[field.name] = field.secret ? '' : this[field.name];
    }
    out.referees = this.referees;
    out.updated_at = this.updatedAt;
    return out;
  }

  /**
   * The cheap half of account's rules, so a typo is caught before a round trip.
   * @returns {{ok: boolean, errors: object, payload: object}}
   */
  static validate(body = {}) {
    const errors = {};
    const payload = {};
    const values = {};

    for (const field of TenantProfile.fullName) {
      const value = field.type === 'checkbox' ? checkbox(body[field.name]) : stringOf(body[field.name]);
      values[field.name] = value;
      payload[field.name] = value;

      if (field.type === 'checkbox') continue;
      if (field.max && value.length > field.max) {
        errors[field.name] = `${field.label} must be ${field.max} characters or fewer.`;
      }
      if (field.required && field.secret !== true && value === '') {
        // a blank secret means "keep what is stored", so only the visible fields insist
        errors[field.name] = `${field.label} is needed before a landlord can assess you.`;
      }
      if (field.type === 'select' && field.options && value !== '' && !field.options.some(([v]) => v === value)) {
        errors[field.name] = `Choose ${field.label.toLowerCase()} from the list.`;
      }
      if (field.type === 'tel' && value !== '' && !/^\+?[0-9][0-9\s\-()]{5,19}$/.test(value)) {
        errors[field.name] = `${field.label} does not look like a phone number.`;
      }
      if (field.type === 'email' && value !== '' && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value)) {
        errors[field.name] = `${field.label} does not look like an email address.`;
      }
      if (field.type === 'date' && value !== '' && !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        errors[field.name] = `${field.label} must be YYYY-MM-DD.`;
      }
      if (field.name === 'date_of_birth' && value !== '' && /^\d{4}-\d{2}-\d{2}$/.test(value) && value > today()) {
        errors.date_of_birth = 'A date of birth cannot be in the future.';
      }
      if (field.name === 'monthly_income' && value !== '' && !/^[\d,]+(\.\d{1,2})?$/.test(value)) {
        errors.monthly_income = 'Enter your monthly income as a number, like 12500.';
      }
      if (field.name === 'occupants' && value !== '' && (!/^\d+$/.test(value) || Number(value) > 20)) {
        errors.occupants = 'Number of people must be between 0 and 20.';
      }
    }

    if (values.id_type !== 'none' && values.id_number !== '' && values.id_type === 'sa_id' && !/^\d{13}$/.test(values.id_number.replace(/[\s-]/g, ''))) {
      errors.id_number = 'A South African ID number is 13 digits.';
    }
    if (values.id_type === 'none') payload.id_number = '';

    const account = values.bank_account.replace(/\s/g, '');
    if (account !== '' && !/^\d{3,17}$/.test(account)) {
      errors.bank_account = 'Enter your bank account number as digits.';
    }
    if (values.bank_branch_code !== '' && !/^\d{6}$/.test(values.bank_branch_code.replace(/\s/g, ''))) {
      errors.bank_branch_code = 'A South African branch code is 6 digits.';
    }

    const referees = TenantProfile.refereesFrom(body);
    if (referees.length > REFEREE_ROWS) errors.referees = 'Three referees on this form — the API takes up to six.';
    referees.forEach((row, index) => {
      if (row.name === '' && row.phone === '') return;
      if (row.name === '') errors.referees = `Referee ${index + 1} needs a name.`;
      else if (row.phone !== '' && !/^\+?[0-9][0-9\s\-()]{5,19}$/.test(row.phone)) {
        errors.referees = `Referee ${index + 1}: ${row.phone} is not a phone number.`;
      }
    });
    payload.referees = referees;

    return { ok: Object.keys(errors).length === 0, errors, payload };
  }

  /**
   * Referees arrive two ways: a real array from a fetch() call, or flat
   * `referee_1_name` keys from the plain <form> (express parses urlencoded with
   * extended:false, so nested names would arrive as literal strings).
   */
  static refereesFrom(body = {}) {
    if (Array.isArray(body.referees)) {
      return arrayFrom(body.referees).slice(0, 6);
    }

    const rows = [];
    for (let index = 1; index <= REFEREE_ROWS; index += 1) {
      const row = {};
      REFEREE_FIELDS.forEach(([key]) => {
        row[key] = stringOf(body[`referee_${index}_${key}`]);
      });
      if (Object.values(row).some((v) => v !== '')) rows.push(row);
    }
    return rows;
  }
}

function stringOf(value) {
  if (value === undefined || value === null) return '';
  return String(value).replace(CONTROL_CHARS, '').trim();
}

function checkbox(value) {
  return value === 'on' || value === '1' || value === 'true' || value === true;
}

function arrayFrom(value) {
  if (!Array.isArray(value)) return [];
  return value.filter((row) => row && typeof row === 'object').map((row) => ({
    name: stringOf(row.name), relation: stringOf(row.relation),
    phone: stringOf(row.phone), years: stringOf(row.years),
  }));
}

function labelOf(field, value) {
  const meta = TenantProfile.field(field);
  const hit = meta && meta.options ? meta.options.find(([v]) => v === value) : null;
  return hit ? hit[1] : value;
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

module.exports = TenantProfile;
module.exports.SECTIONS = SECTIONS;
