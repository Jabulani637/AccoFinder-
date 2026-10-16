'use strict';
const { Validators } = require('../core/Validators');

/**
 * AcceptanceLetter — the words an applicant receives when a landlord accepts them
 * (docs/CONTRACTS.md §10).
 *
 * A landlord writes the letter once, per listing, in the portal; the `{tokens}` below are
 * filled from that application at decision time, so one stored template reads correctly
 * for every applicant without a landlord having to edit anything per case. Landlord text
 * is never eval'd or HTML-parsed — `render()` only substitutes a known token list and
 * leaves anything else exactly as typed.
 *
 * The letter is sent as the notification's own copy, so the first line does double duty:
 * the bell shows that one line and nothing else, while email, SMS and the application page
 * carry the whole letter. `DEFAULT` therefore opens with the news and greets afterwards,
 * and the portal form tells landlords to do the same in their own wording.
 */
class AcceptanceLetter {
  /** What the form lets a landlord type; the engine caps a notification body at 2000. */
  static MAX = Validators.LIMITS.letter.max;

  /** Ceiling for the assembled letter, once the accept-time note is appended to it. */
  static HARD_MAX = 1900;

  static TOKENS = [
    'applicant_name', 'listing_title', 'city', 'rent', 'move_in_date', 'occupants',
    'occupants_plural', 'landlord_name', 'decided_on', 'next_steps',
  ];

  static DEFAULT = [
    'Congratulations, {applicant_name} — your application for {listing_title} has been accepted.',
    '',
    'The room in {city} at {rent} per month is yours from {move_in_date}, for {occupants} occupant{occupants_plural}.',
    '',
    'It is held for you, so please keep this message as your letter of acceptance.',
    'I will be in touch here on AccoFinder to arrange the viewing, the lease paperwork and the deposit.',
    '',
    'Welcome — I look forward to meeting you.',
    '',
    '{landlord_name}',
  ].join('\n');

  static CHANNELS = Validators.APPROVAL_CHANNELS;

  static #text(value) {
    if (value === null || value === undefined) return '';
    return String(value).replace(/\r\n/g, '\n').trim();
  }

  /** R12 500 rather than 12500 or "12500.00" — a letter is read by a person. */
  static money(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '—';
    const rounded = Math.round(n * 100) / 100;
    const [whole, fraction] = String(rounded).split('.');
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    return `R${grouped}${fraction ? `.${fraction.padEnd(2, '0')}` : ''}`;
  }

  /**
   * The rent a letter quotes for one application, in the order the money itself is decided: the number a
   * negotiation ended on, then the figure the seeker was shown when they applied, then the listing.
   *
   * The middle step is §3's discount and §6's lock. A unit advertised at R6 000 under a window while its
   * `rent_zar` stays R6 500 is accepted at R6 000 — the lease `#openLedger` opens bills that figure, and a
   * letter that fell straight through to `listing_rent` would tell the seeker a number neither of them
   * signed. `quoted_rent_zar` is written by web on the plain Apply and by `lockPrice` on an opening offer,
   * so it is the one column that holds what the seeker actually saw. Empty on rows filed before §6, which
   * is what the last step is for.
   */
  static rentOf(application) {
    const filled = (value) => !(value === null || value === undefined || value === '');
    if (filled(application.agreed_rent_zar)) return application.agreed_rent_zar;
    if (filled(application.quoted_rent_zar)) return application.quoted_rent_zar;
    return application.listing_rent;
  }

  /**
   * @param {string} template landlord wording; empty falls back to `DEFAULT`
   * @param {object} vars token -> string, already in human form
   * @returns {string} the letter, whitespace-trimmed and capped
   */
  static render(template, vars = {}) {
    const source = AcceptanceLetter.#text(template) || AcceptanceLetter.DEFAULT;
    const filled = source.replace(/\{(\w+)\}/g, (match, token) => (
      AcceptanceLetter.TOKENS.includes(token) && vars[token] !== undefined && vars[token] !== null
        ? String(vars[token])
        : match
    ));
    return filled.slice(0, AcceptanceLetter.MAX).trim();
  }

  /** The bell/email subject: short, and it must survive the engine's 140-character title. */
  static title(vars = {}) {
    const headline = `Application accepted — ${AcceptanceLetter.#text(vars.listing_title) || 'your accommodation'}`;
    return headline.length > 140 ? `${headline.slice(0, 139).trim()}…` : headline;
  }

  /**
   * The channels a landlord ticked for this listing, always carrying in-app: the engine
   * delivers in-app for free, and a letter with no in-app copy cannot be re-read later.
   * @returns {string[]} subset of ['inapp','email','sms']
   */
  static channels(stored) {
    const list = Array.isArray(stored) ? stored : String(stored || '')
      .replace(/[{}]/g, '')
      .split(',')
      .map((c) => c.trim().replace(/^"|"$/g, ''));
    const allowed = list.filter((c) => AcceptanceLetter.CHANNELS.includes(c));
    return allowed.includes('inapp') ? allowed : ['inapp', ...allowed];
  }

  /**
   * Everything the accept path needs: the filled letter, the bell title, and the channels
   * to ask the notification engine for.
   *
   * @param {{application: object, landlordName?: string, note?: string}} input
   *   `application` is the portal's own joined row (it carries the listing's letter,
   *   channels, title, city, rent and the applicant's submitted details).
   * @returns {{body: string, title: string, channels: string[]}}
   */
  static compose({ application, landlordName = '', note = '' }) {
    const occupants = Math.max(1, Number(application.occupants) || 1);
    const vars = {
      applicant_name: AcceptanceLetter.#text(application.applicant_name) || 'Seeker',
      listing_title: AcceptanceLetter.#text(application.listing_title) || 'your application',
      city: AcceptanceLetter.#text(application.listing_city) || 'the area',
      // The price this application was filed at — see `AcceptanceLetter.rentOf`, which is the same chain
      // `ApplicationService.#openLedger` bills the lease from, so the letter and the first bill cannot
      // disagree about what the stay costs.
      rent: AcceptanceLetter.money(AcceptanceLetter.rentOf(application)),
      move_in_date: Validators.dateOnly(application.move_in_date) || 'the agreed date',
      occupants: String(occupants),
      occupants_plural: occupants === 1 ? '' : 's',
      landlord_name: AcceptanceLetter.#text(landlordName) || 'Your landlord',
      decided_on: Validators.dateOnly(new Date()),
      next_steps: AcceptanceLetter.#text(note),
    };
    const body = AcceptanceLetter.#finish(
      AcceptanceLetter.render(application.approval_letter, vars),
      application.approval_letter,
      vars.next_steps,
    );
    return {
      body,
      title: AcceptanceLetter.title(vars),
      channels: AcceptanceLetter.channels(application.approval_channels),
    };
  }

  /**
   * The note a landlord types when they click Accept belongs inside the letter, so it is
   * appended — unless their own wording already asks for `{next_steps}`, in which case it
   * is in place where they chose. The engine refuses a body over 2000 characters, and
   * losing the entire letter to a long note would be worse than a clipped one.
   */
  static #finish(body, template, note) {
    if (!note || /\{\s*next_steps\s*\}/.test(String(template || ''))) return body;
    const joined = `${body}\n\nLandlord note: ${note}`;
    return joined.length > AcceptanceLetter.HARD_MAX
      ? `${joined.slice(0, AcceptanceLetter.HARD_MAX - 1).trimEnd()}…`
      : joined;
  }
}

module.exports = { AcceptanceLetter };
