'use strict';

/**
 * DeskApplication — the presentation of the two application forms (§5 host, §6 provider).
 *
 * Only presentation lives here. Every rule that decides whether a submission is accepted is
 * `services/account/src/Models/RoleApplication.php`, which the form posts to: a second copy of the rules in
 * this service would be the drift the brief exists to remove, and it is the reason `fields()` carries labels,
 * help text and option lists but no validation.
 *
 * The one exception is `DOCUMENTS_BY_CAPACITY`, which is a copy of the account model's table and is used to
 * *grey out* unacceptable documents as the capacity choice changes. It is a convenience: pick the wrong one
 * and the server still refuses, in the same words, because it owns the table.
 */
class DeskApplication {
  static ID_TYPES = [
    { value: 'sa_id', label: 'South African ID' },
    { value: 'passport', label: 'Passport' },
    { value: 'refugee_permit', label: 'Refugee permit' },
  ];

  static CAPACITIES = [
    { value: 'owner', label: 'I own the place' },
    { value: 'family', label: 'Family member of the owner' },
    { value: 'agent', label: 'Managing or letting agent' },
  ];

  static PROPERTY_KINDS = [
    { value: 'students_residence', label: "Students' residence" },
    { value: 'back_room', label: 'Back room / garden flat' },
    { value: 'whole_flat', label: 'Whole flat or house' },
    { value: 'guest_house', label: 'Guest house' },
    { value: 'estate_unit', label: 'Sectional-title / estate unit' },
    { value: 'multiple', label: 'More than one property' },
  ];

  static DOCUMENT_TYPES = [
    { value: 'title_deed', label: 'Title deed' },
    { value: 'offer_to_purchase', label: 'Offer to purchase' },
    { value: 'rates_account', label: 'Municipal rates account' },
    { value: 'let_mandate', label: 'Signed let mandate' },
  ];

  /** Which proof establishes the right to let, per who is asking (§5) — mirrored from the account model. */
  static DOCUMENTS_BY_CAPACITY = {
    owner: ['title_deed', 'offer_to_purchase', 'rates_account'],
    family: ['title_deed', 'rates_account', 'let_mandate'],
    agent: ['let_mandate', 'title_deed'],
  };

  static CONSENTS = {
    host_terms: 'I accept the AccoFinder host terms.',
    popia_notice: 'I have read how AccoFinder processes the personal information on this form (POPIA notice).',
    document_genuine: 'The document I attached is genuine and has not been altered.',
    information_genuine: 'Everything I have written here is true, and I am the person named.',
  };

  static label(kind, value) {
    const table = {
      id_type: DeskApplication.ID_TYPES,
      capacity: DeskApplication.CAPACITIES,
      property_kind: DeskApplication.PROPERTY_KINDS,
      document_kind: DeskApplication.DOCUMENT_TYPES,
    };
    const row = (table[kind] || []).find((o) => o.value === value);
    return row ? row.label : String(value || '').replace(/_/g, ' ');
  }

  /**
   * The form itself, in the order a person fills it in.
   *
   * Every field carries the `section` it is drawn under, so `views/become-desk.ejs` renders one loop over
   * this table instead of hard-coding the layout: adding a question here puts it on the page, in the right
   * group, and nowhere else.
   *
   * @param {'host'|'provider'} kind
   * @param {{categories?: Array<{id:number,slug:string,name:string}>, sealed?: boolean}} [opts]
   *   `sealed` is true once the account holds an ID number for this member: the field then says "leave blank
   *   to keep the number you already gave us" instead of demanding it be retyped.
   * @returns {Array<object>}
   */
  static fields(kind, { categories = [], sealed = false } = {}) {
    const names = categories.length
      ? categories.map((c) => ({ value: String(c.id), label: c.name }))
      : [];

    if (kind === 'host') {
      return [
        { name: 'legal_name', section: 'Who you are', label: 'Full name as it appears on your ID', type: 'text', required: true, help: 'The reviewer compares this against the document. A mismatch is the most common reason an application is declined.', autocomplete: 'name' },
        { name: 'id_type', label: 'Kind of identification', type: 'select', required: true, options: DeskApplication.ID_TYPES },
        {
          name: 'id_number',
          label: sealed ? 'ID number (leave blank to keep the one on file)' : 'ID number',
          type: 'text',
          required: !sealed,
          help: sealed
            ? 'You already gave us this. Clear it only if the number on file is wrong.'
            : '13 digits for a South African ID. It is sealed the moment it arrives and never shown in the review queue — reviewers see its length and last four digits.',
          autocomplete: 'off',
          inputmode: 'numeric',
        },
        { name: 'nationality', label: 'Nationality', type: 'text', required: false, help: 'Needed for a passport or permit.', showIf: 'id_type', showUnless: ['sa_id'] },
        { name: 'mobile', label: 'Mobile number', type: 'tel', required: true, help: 'How a provider and a tenant reach you.', autocomplete: 'tel' },
        { name: 'whatsapp', label: 'The same number is on WhatsApp', type: 'check' },
        { name: 'capacity', section: 'The right to let', label: 'Are you the owner, or authorised to let?', type: 'radios', required: true, options: DeskApplication.CAPACITIES },
        {
          name: 'document_kind', label: 'Which document are you attaching?', type: 'select', required: true,
          options: DeskApplication.DOCUMENT_TYPES, follows: 'capacity',
          // Sent to the browser as data-accepts so a choice that cannot be accepted is visibly unavailable
          // rather than a surprise after the upload. account owns the table and refuses on its own authority.
          accepts: DeskApplication.DOCUMENTS_BY_CAPACITY,
        },
        {
          name: 'document',
          label: 'The document itself',
          type: 'file',
          required: !sealed,
          help: 'One file: PDF, JPG or PNG, 10 MB or less. It stays on the account service and leaves it only when you or a reviewer asks for it.',
          accept: '.pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png',
        },
        { name: 'city', section: 'The place', label: 'City', type: 'text', required: true, half: true, autocomplete: 'address-level2' },
        { name: 'suburb', label: 'Suburb', type: 'text', required: true, half: true, autocomplete: 'address-level3' },
        { name: 'province', label: 'Province', type: 'text', required: false, half: true },
        { name: 'property_kind', label: 'What kind of place is it?', type: 'select', required: true, options: DeskApplication.PROPERTY_KINDS },
        { name: 'units', label: 'Roughly how many units will you let?', type: 'number', required: true, min: 1, max: 500 },
        {
          name: 'services',
          label: 'Which services will you need?',
          type: 'boxes',
          required: false,
          help: 'Optional, and it changes what we can do for you: a host who says "plumbing and pest control" gets invitations from providers who already work in that area rather than a directory to search.',
          options: names,
          missing: 'The list of trades is not loading right now. Write them in the box at the end instead.',
        },
        { name: 'management_note', label: 'How will you manage the place, or who will?', type: 'textarea', required: false, max: 500, help: 'One or two lines.' },
        { name: 'host_terms', section: 'Your declarations', label: DeskApplication.CONSENTS.host_terms, type: 'check', required: true, consent: true },
        { name: 'popia_notice', label: DeskApplication.CONSENTS.popia_notice, type: 'check', required: true, consent: true },
        { name: 'document_genuine', label: DeskApplication.CONSENTS.document_genuine, type: 'check', required: true, consent: true },
      ];
    }

    return [
      { name: 'business_name', section: 'Who you are', label: 'Business name', type: 'text', required: false, help: 'Leave blank if you work under your own name.', autocomplete: 'organization' },
      { name: 'contact_name', label: 'Who do we speak to?', type: 'text', required: true, help: 'The person responsible for the work.', autocomplete: 'name' },
      { name: 'id_type', label: 'Kind of identification', type: 'select', required: true, options: DeskApplication.ID_TYPES },
      {
        name: 'id_number',
        label: sealed ? 'ID number (leave blank to keep the one on file)' : 'ID number',
        type: 'text',
        required: !sealed,
        help: sealed
          ? 'You already gave us this. Clear it only if the number on file is wrong.'
          : 'A provider is contracted by a named person, so the number is verified the same way a host’s is.',
        autocomplete: 'off',
      },
      { name: 'nationality', label: 'Nationality', type: 'text', required: false, showIf: 'id_type', showUnless: ['sa_id'] },
      { name: 'mobile', label: 'Mobile number', type: 'tel', required: true, help: 'The number a job is arranged on.', autocomplete: 'tel' },
      { name: 'whatsapp', label: 'The same number is on WhatsApp', type: 'check' },
      {
        name: 'trades',
        section: 'The work you take',
        label: 'Which trades do you actually do?',
        type: 'boxes',
        required: true,
        help: 'Hosts invite on these. Pick what you would take a call about at 21:00.',
        options: names,
        missing: 'The trade list is not loading right now — describe them below and tick none.',
      },
      { name: 'service_areas', label: 'Areas you travel to', type: 'textarea', required: true, help: 'One suburb or city per line.', max: 400 },
      { name: 'availability', label: 'Available for work right now', type: 'check' },
      { name: 'description', label: 'What you do, in a line or two', type: 'textarea', required: true, max: 800, help: 'A host reads this before inviting you.' },
      { name: 'company_registration', section: 'If you are a registered business', label: 'Company registration number', type: 'text', required: false, half: true },
      { name: 'tax_reference', label: 'Tax reference number', type: 'text', required: false, half: true },
      { name: 'insurance', label: 'I carry public-liability cover', type: 'check' },
      { name: 'insurance_ref', label: 'Insurer or policy number', type: 'text', required: false, half: true, showIf: 'insurance' },
      { name: 'references', label: 'One or two references', type: 'references', required: false, help: 'Someone a host may call. A name and a number, or leave both blank.' },
      { name: 'popia_notice', section: 'Your declarations', label: DeskApplication.CONSENTS.popia_notice, type: 'check', required: true, consent: true },
      { name: 'information_genuine', label: DeskApplication.CONSENTS.information_genuine, type: 'check', required: true, consent: true },
    ];
  }

  /**
   * The reference rows, as the inputs must be named.
   *
   * `references[0][name]` is not a stylistic choice: it is the one spelling that arrives as a nested array
   * through all three ways this form can be sent — a multipart body that the account service's PHP parser
   * expands, a scripted FormData, and a browser with no script posting the same markup. Any other naming and
   * the references silently stop being stored for one of the three.
   *
   * @returns {Array<{index: number, name: string, phone: string}>}
   */
  static referenceRows(count = 2) {
    return Array.from({ length: Math.max(0, Number(count) || 0) }, (unused, index) => ({
      index,
      name: `references[${index}][name]`,
      phone: `references[${index}][phone]`,
    }));
  }

  /**
   * Stored answers, back out as form values.
   *
   * The consent ticks are deliberately *not* refilled. A form that reopens with three boxes already ticked
   * has taken the member's agreement without asking, and for a POPIA notice and a declaration that a document
   * is genuine that is not a shortcut worth taking: they tick again, once, on the pass that resubmits.
   *
   * @param {'host'|'provider'} kind
   * @param {object|null} application
   * @param {object} [fallbacks]
   * @returns {object}
   */
  static values(kind, application, fallbacks = {}) {
    const answers = (application && application.answers) || {};
    const out = {};
    for (const field of DeskApplication.fields(kind)) {
      if (field.type === 'file' || field.type === 'references' || field.consent) continue;
      const stored = answers[field.name];
      if (stored === undefined || stored === null || stored === '') continue;
      out[field.name] = field.type === 'boxes' ? DeskApplication.asList(stored).join(',') : stored;
    }
    for (const [index, reference] of (Array.isArray(answers.references) ? answers.references : []).entries()) {
      out[`reference_${index}_name`] = (reference && reference.name) || '';
      out[`reference_${index}_phone`] = (reference && reference.phone) || '';
    }
    for (const [key, value] of Object.entries(fallbacks)) {
      if (out[key] === undefined && value) out[key] = value;
    }

    return out;
  }

  static asList(value) {
    if (Array.isArray(value)) return value.map((v) => String(v)).filter((v) => v !== '');
    if (value === undefined || value === null || value === '') return [];
    return String(value).split(/[,\n]/).map((v) => v.trim()).filter(Boolean);
  }
}

module.exports = DeskApplication;
