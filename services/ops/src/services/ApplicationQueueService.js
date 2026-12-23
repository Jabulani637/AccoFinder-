'use strict';
const { HttpError } = require('../core/HttpError');
const { Grants } = require('../core/Grants');

/**
 * ApplicationQueueService — the reviewer's half of brief §5 and §6, on the admin console.
 *
 * Nothing here decides anything. The row, its status and the grant that follows it are written by
 * `services/account/src/Services/RoleApplicationService.php:321-390`; this class reads what that service
 * publishes over `X-Internal-Token`, turns its codes and slugs back into the words the member ticked, and hands
 * the decision to the same endpoint. It holds no SQL against `account.*` on purpose: the projection is the peer's
 * (which is how an ID number stays sealed and out of a queue screen — `toQueueRow()` drops `id_number_enc`), and
 * a copy of the desk rules here would be the drift the brief exists to remove.
 *
 * The administrator tier is re-checked on every entry point, not once at the router, for the same reason
 * SupportService does it (`services/ops/src/services/SupportService.js:29-31`): `pageGuard()` admits landlord,
 * manager, housekeeper and agency sessions onto this site (`core/Config.js`), and a queue of every applicant's
 * identity documents is not for them. Since #59 the check is `Grants.administrator()` — the grant list, with the
 * role word only as the fallback — so a member's mirror value can neither open this queue nor close it.
 */
class ApplicationQueueService {
  static KINDS = ['host', 'provider'];
  static STATUSES = ['draft', 'pending', 'action_required', 'approved', 'declined', 'withdrawn', 'suspended'];
  static ACTIONS = ['approve', 'request', 'decline', 'suspend'];

  /** The four states `decide()` accepts, from `RoleApplicationService.php:359`. */
  static DECIDABLE = ['pending', 'action_required', 'approved', 'draft'];

  static KIND_WORDS = { host: 'Accommodation provider', provider: 'Service provider' };
  static KIND_SHORT = { host: 'Host', provider: 'Service provider' };

  /** Words, not status codes: a reviewer reads "With a reviewer" and knows the member is waiting on them. */
  static STATUS_WORDS = {
    draft: 'Draft, not submitted',
    pending: 'With a reviewer',
    action_required: 'Waiting on the member',
    approved: 'Approved',
    declined: 'Declined',
    withdrawn: 'Withdrawn by the member',
    suspended: 'Suspended',
  };

  /** `cf-status-*` modifiers that already exist in shared/ui/accofinder.css — no new CSS in this phase. */
  static STATUS_PILL = {
    draft: 'draft',
    pending: 'pending',
    action_required: 'submitted',
    approved: 'live',
    declined: 'rejected',
    withdrawn: 'withdrawn',
    suspended: 'deactivated',
  };

  static ACTION_WORDS = {
    approve: 'Approve and open the desk',
    request: 'Ask for what is missing',
    decline: 'Decline',
    suspend: 'Suspend the desk',
  };

  /**
   * The words the member saw on the form, copied from `services/web/src/models/DeskApplication.js:16-56`.
   *
   * Copied rather than required because a desk is deployed alone — `services/ops` cannot load a file out of
   * `services/web` — and the alternative (publishing labels from account) would put the vocabulary in a third
   * place. `#word()` falls back to the stored value with underscores turned into spaces, so a document type added
   * to the form reads as "Signed lease" here before this table hears about it, never as a blank cell.
   */
  static CHOICE_WORDS = {
    id_type: { sa_id: 'South African ID', passport: 'Passport', refugee_permit: 'Refugee permit' },
    capacity: { owner: 'I own the place', family: 'Family member of the owner', agent: 'Managing or letting agent' },
    property_kind: {
      students_residence: "Students' residence", back_room: 'Back room / garden flat',
      whole_flat: 'Whole flat or house', guest_house: 'Guest house',
      estate_unit: 'Sectional-title / estate unit', multiple: 'More than one property',
    },
    document_kind: {
      title_deed: 'Title deed', offer_to_purchase: 'Offer to purchase',
      rates_account: 'Municipal rates account', let_mandate: 'Signed let mandate',
    },
  };

  /** The declarations, with the same sentences the member ticked (DeskApplication.js:51-56). */
  static CONSENT_WORDS = {
    host_terms: 'Accepted the AccoFinder host terms',
    popia_notice: 'Read the POPIA notice for this information',
    document_genuine: 'Declared the attached document genuine and unaltered',
    information_genuine: 'Declared everything written here true, and that they are the person named',
  };

  /**
   * The answers in the order they were asked, grouped the way the form grouped them (§5, §6).
   * `type` picks the renderer: choice | list | area | id | document | phone | text | flag | money-free prose.
   */
  static SECTIONS = {
    host: [
      {
        title: 'Who they say they are',
        rows: [
          { label: 'Full name as on the ID', key: 'legal_name' },
          { label: 'Identification', key: '@id' },
          { label: 'Nationality', key: 'nationality' },
          { label: 'Mobile', key: 'mobile' },
          { label: 'WhatsApp', key: '@whatsapp' },
        ],
      },
      {
        title: 'The right to let',
        rows: [
          { label: 'Capacity', key: 'capacity', choice: 'capacity' },
          { label: 'Document attached', key: 'document_kind', choice: 'document_kind' },
          { label: 'Proof on file', key: '@document' },
        ],
      },
      {
        title: 'The place',
        rows: [
          { label: 'City', key: 'city' },
          { label: 'Suburb', key: 'suburb' },
          { label: 'Province', key: 'province' },
          { label: 'Kind of place', key: 'property_kind', choice: 'property_kind' },
          { label: 'Units to let', key: 'units' },
          { label: 'Services they will need', key: 'services', type: 'list' },
        ],
      },
      {
        title: 'How it will be run',
        rows: [{ label: 'Management note', key: 'management_note', type: 'prose' }],
      },
      { title: 'Declarations', rows: [{ label: 'Ticked', key: '@consents' }] },
    ],
    provider: [
      {
        title: 'Who they say they are',
        rows: [
          { label: 'Business name', key: 'business_name' },
          { label: 'Who we speak to', key: 'contact_name' },
          { label: 'Identification', key: '@id' },
          { label: 'Nationality', key: 'nationality' },
          { label: 'Mobile', key: 'mobile' },
          { label: 'WhatsApp', key: '@whatsapp' },
        ],
      },
      {
        title: 'The work they take',
        rows: [
          { label: 'Trades', key: 'trades', type: 'list' },
          { label: 'Areas they travel to', key: 'service_areas', type: 'areas' },
          { label: 'Available now', key: 'availability', type: 'flag' },
          { label: 'What they do', key: 'description', type: 'prose' },
        ],
      },
      {
        title: 'If they are a registered business',
        rows: [
          { label: 'Company registration', key: 'company_registration' },
          { label: 'Tax reference', key: 'tax_reference' },
          { label: 'Public-liability cover', key: 'insurance', type: 'flag' },
          { label: 'Insurer or policy', key: 'insurance_ref' },
          { label: 'References', key: '@references' },
        ],
      },
      { title: 'Declarations', rows: [{ label: 'Ticked', key: '@consents' }] },
    ],
  };

  static PER_PAGE = 25;

  constructor({ identity, categories, logger, config = null, deskSync = null }) {
    this.identity = identity;
    this.categories = categories;
    this.logger = logger;
    /** The `ops.desk_sync` outbox (brief §6). Optional so this page still renders before that wiring exists. */
    this.deskSync = deskSync;
    /** The document proxy's ceiling: the same 10 MB the member's form was allowed (ApplicationStorage.php:30). */
    this.maxBytes = (config && config.documentMaxBytes) || 10 * 1024 * 1024;
    /** Kept for the tier question (#59): this desk's admin vocabulary is a setting, not a word in a file. */
    this.config = config;
    /** The promise the member was given, in hours. See `Config.roleSlaHours`. */
    this.slaHours = Math.max(1, Number((config && config.roleSlaHours) || 3));
    this.categoryNames = null;
    this.categoryNamesAt = 0;
  }

  /**
   * The queue holds every applicant's identity document, so it is the strictest door on this console.
   *
   * It used to read `user.role !== 'admin'`, the legacy mirror, and that mirror is precisely what
   * `docs/roles-applications-contracts-brief.md` §9 forbids as an authority: it made a wrong answer of both kinds.
   * An account promoted by grant whose word still said `staff` was refused the queue it was given, and an account
   * whose administrator grant was withdrawn while the word lagged could still open a stranger's ID scan.
   * `Grants` asks the capability list first and lets the word stand in only for a payload that states neither.
   */
  assertAdmin(user) {
    if (!Grants.administrator(user, this.config)) {
      throw HttpError.forbidden('The approval queue is for platform staff with administrator access');
    }
  }

  // -------------------------------------------------------------------- reads

  /**
   * The queue. `kind` and `status` are the only two filters the identity service offers, and an empty `status` is
   * its own work list (`pending` + `action_required` — `RoleApplicationRepository::queue`), which is what an admin
   * console should open on: nobody wants a queue that starts with last month's decisions. Every status the queue
   * can name is still reachable, because the view's status select carries each one explicitly.
   *
   * @param {object} user the signed-in staff member
   * @param {{kind?:string,status?:string,page?:number|string}} filters
   */
  async queue(user, filters = {}) {
    this.assertAdmin(user);
    const kind = ApplicationQueueService.KINDS.includes(filters.kind) ? filters.kind : '';
    const status = ApplicationQueueService.STATUSES.includes(filters.status) ? filters.status : '';
    const page = Math.max(1, Number.parseInt(filters.page, 10) || 1);
    const perPage = ApplicationQueueService.PER_PAGE;

    const [{ applications, counts }, names] = await Promise.all([
      this.identity.applications({ kind, status, limit: perPage, offset: (page - 1) * perPage }),
      this.#names(),
    ]);
    // One GROUP BY for the page, so an approval that never reached the directory is visible from the list rather
    // than only on the application somebody happens to open.
    const syncStats = this.deskSync ? await this.deskSync.stats() : null;

    return {
      applications: applications.map((row) => this.#present(row, names)),
      counts,
      kind,
      status,
      page,
      perPage,
      hasOlder: applications.length === perPage,
      totalWaiting: (counts.pending || 0) + (counts.action_required || 0),
      syncStats,
    };
  }

  /**
   * One application, as a decision page: the answers, the other desk this account holds, what the last decision
   * owes a peer service, and the states a reviewer must see before they click.
   *
   * @returns {Promise<object>} `{ application, desk, card, sync, warnings }`
   */
  async detail(user, id) {
    this.assertAdmin(user);
    // The row is read on its own first: the two calls that follow are keyed by the member it names, and a
    // Promise.all cannot read `row` out of the destructuring it is still inside — the array literal throws before
    // the promises are held, which turns a missing application into an unhandled rejection as well as a bad page.
    const row = await this.identity.application(id);
    const userId = Number(row.user_id || 0);
    const [names, desk, card] = await Promise.all([
      this.#names(),
      userId ? this.identity.userApplications(userId) : Promise.resolve(null),
      userId ? this.identity.user(userId) : Promise.resolve(null),
    ]);
    const application = this.#present(row, names);
    const sync = await this.#syncRow(application.id);
    const warnings = this.#warnings(application, desk);
    if (sync && (sync.status === 'failed' || sync.exhausted)) {
      // Requirement 6's visible half: an approval that never reached the directory is a bug a reviewer has to be
      // able to see without reading a log.
      warnings.push({
        tone: 'warn',
        text: sync.exhausted
          ? `This peer sync stopped after ${sync.attempts} attempts. Approving again will not help; the retry `
            + 'button on the sync card will, once the cause named there is fixed.'
          : `The provider desk has not taken this publication (${sync.error || 'no reason given'}). The member is `
            + 'approved here, but hosts cannot find them until it goes through.',
      });
    }

    return {
      application,
      desk: desk || null,
      card: card || null,
      sync,
      warnings,
    };
  }

  /** The outbox row behind an application, or null. A queue page must not fail because its bookkeeping is unreadable. */
  async #syncRow(applicationId) {
    if (!this.deskSync || !applicationId) return null;
    try {
      return this.deskSync.present(await this.deskSync.forApplication(applicationId));
    } catch (err) {
      this.logger.warn(`desk_sync row for app=${applicationId} unreadable: ${err.message}`);
      return null;
    }
  }

  /** The reviewer's "try again": re-arm the row, push it now, and report what the peer said. */
  async retrySync(user, id) {
    this.assertAdmin(user);
    if (!this.deskSync) throw HttpError.notFound('Desk sync is not wired on this console');
    const out = await this.deskSync.retry(user, id);
    // `target` travels with the status: the controller's sentence for a completed sync is different when the
    // peer was told to hide the profile rather than to publish it.
    return { status: out.status, target: out.target || null, problem: out.problem || null };
  }

  /**
   * The attached proof, as bytes to stream on. The reviewer's browser cannot call the account endpoint itself:
   * that route is authenticated by `X-Internal-Token`, and putting the secret in a page would hand every signed-in
   * visitor the whole identity API.
   *
   * @returns {Promise<{buffer:Buffer, mime:string, name:string, bytes:number}>}
   */
  async document(user, id) {
    this.assertAdmin(user);
    return this.identity.applicationDocument(id, { maxBytes: this.maxBytes });
  }

  // ------------------------------------------------------------------ writing

  /**
   * A decision, its push to the peer that has to act on it, then a re-read.
   *
   * The two rules the identity service enforces (a decline needs a reason, a request needs the item) are checked
   * here first for one reason: the reviewer keeps the page they typed on. account still refuses in its own words,
   * because it owns the rule (`RoleApplicationService.php:338-347`) and this is a convenience, not a gate.
   *
   * Approving, suspending and declining all act on the desk as well as the row, and that pairing is the identity
   * service's job — this method deliberately never reaches for `/api/internal/admin/:user_id` to "finish" a
   * decision (brief §8: "must write `role_application.status` *and* fire the desk's own gate").
   *
   * The outbox is written before account is called and pushed after, which is the order that makes an approval
   * unlosable (brief §6, requirement 6): if this process dies mid-call, the row says `pending_decision` and the
   * drain reconciles it from account rather than forgetting the reviewer ever clicked. A push that the provider
   * desk refuses never turns into an error here — the decision is already committed, and telling the reviewer
   * their approve failed would invite a second decision on a row that cannot be decided twice.
   */
  async decide(user, id, body = {}) {
    this.assertAdmin(user);
    const action = String(body.action || '').trim().toLowerCase();
    if (!ApplicationQueueService.ACTIONS.includes(action)) {
      throw HttpError.badRequest('bad_action', 'A decision is one of: approve, ask for what is missing, decline, suspend.');
    }
    const reason = String(body.reason || '').trim().slice(0, 1000);
    const requestedItem = String(body.requested_item || '').trim().slice(0, 500);
    if (action === 'decline' && reason === '') {
      throw HttpError.badRequest('reason_required', 'A decline needs a reason the applicant can act on.');
    }
    if (action === 'request' && requestedItem === '') {
      throw HttpError.badRequest('item_required', 'Say what is missing, or the member cannot send it.');
    }

    // Read first for the outbox key (kind + user_id), and because a decision on an application that is not there
    // is better refused here than half-sent to account. A refused decision can leave this row `pending_decision`,
    // which the drain converges to void on the next pass: the outbox is allowed to be provisionally wrong.
    const before = await this.identity.application(id);
    const owed = this.deskSync
      ? await this.deskSync.open({ application: before, action, requestedBy: Number(user.id) })
      : null;

    const out = await this.identity.decideApplication(id, {
      action, reviewerId: Number(user.id), reason, requestedItem,
    });
    // account logs the decision too; this line is the ops side of the pair, so a reviewer's action can be
    // reconstructed from this portal's own log when the peer's is not at hand.
    this.logger.info(`decision id=${id} action=${action} by=${user.id} peer=${out.application && out.application.status ? out.application.status : 'unknown'}`);

    let sync = null;
    if (owed && this.deskSync) {
      try {
        sync = await this.deskSync.sync(owed);
      } catch (err) {
        // `sync()` already catches the peer; a throw here is ops' own database, and the worst it can cost is the
        // inline attempt — the timer still has the row.
        this.logger.error(`desk_sync inline push threw app=${id}: ${err.message}`);
        sync = { status: 'owed', problem: err.message };
      }
    }

    const data = await this.detail(user, id);
    return { ...data, syncAttempt: sync };
  }

  // ------------------------------------------------------------------ shaping

  /**
   * The clock on an open application: when it is due, and the sentence that says so.
   *
   * Only `pending` and `action_required` carry a deadline — a draft is waiting on the member and a decided row has
   * met its clock or been closed early. Late is stated as late rather than left for a reviewer to subtract.
   */
  static dueOf(started, status, hours, now = Date.now()) {
    if (!started || !['pending', 'action_required'].includes(String(status || ''))) return null;
    const from = Date.parse(started);
    if (Number.isNaN(from)) return null;
    const at = from + Math.max(1, Number(hours) || 3) * 3600e3;
    const mins = Math.round((at - now) / 60000);
    const span = (m) => (m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`);
    return {
      at: new Date(at).toISOString(),
      late: mins <= 0,
      label: mins <= 0 ? `overdue ${span(-mins)}` : `due in ${span(mins)}`,
    };
  }

  /**
   * `toQueueRow()` + `applicant` → the row the page renders. Every value arrives as a display string so the
   * template holds no vocabulary of its own.
   *
   * @param {object} row
   * @param {Map<string,string>} names
   */
  #present(row, names) {
    const answers = row.answers && typeof row.answers === 'object' ? row.answers : {};
    const kind = ApplicationQueueService.KINDS.includes(row.kind) ? row.kind : 'host';
    const status = String(row.status || '');
    const summary = row.id_summary || {};
    const document = row.document || null;
    const applicant = row.applicant || {};
    const holdsDesk = kind === 'host'
      ? flag(applicant.can_host)
      : flag(applicant.can_provider);

    return {
      id: Number(row.id) || 0,
      userId: Number(row.user_id) || 0,
      kind,
      kindWord: ApplicationQueueService.KIND_SHORT[kind],
      deskWord: ApplicationQueueService.KIND_WORDS[kind],
      status,
      statusWord: ApplicationQueueService.STATUS_WORDS[status] || status.replace(/_/g, ' '),
      pill: ApplicationQueueService.STATUS_PILL[status] || 'draft',
      submittedAt: row.submitted_at || null,
      due: ApplicationQueueService.dueOf(row.submitted_at || row.created_at, status, this.slaHours),
      decidedAt: row.decided_at || null,
      decidedBy: row.decided_by === null || row.decided_by === undefined ? null : Number(row.decided_by),
      createdAt: row.created_at || null,
      reason: row.reason || '',
      requestedItem: row.requested_item || '',
      canDecide: ApplicationQueueService.DECIDABLE.includes(status),
      answers,
      applicant: {
        id: Number(applicant.id) || Number(row.user_id) || 0,
        name: String(applicant.full_name || '').trim() || `User #${row.user_id}`,
        email: String(applicant.email || ''),
        phone: String(applicant.phone || ''),
        canHost: flag(applicant.can_host),
        canProvider: flag(applicant.can_provider),
      },
      holdsDesk,
      idSummary: {
        type: String(summary.type || ''),
        typeWord: this.#word('id_type', summary.type),
        last4: String(summary.last4 || ''),
        masked: String(summary.masked || ''),
        sealed: Boolean(answers.id_type || summary.type),
      },
      document: document ? {
        name: String(document.name || 'document'),
        mime: String(document.mime || ''),
        bytes: Number(document.bytes) || 0,
        human: ApplicationQueueService.humanBytes(Number(document.bytes) || 0),
        kind: String(document.kind || ''),
        kindWord: this.#word('document_kind', document.kind),
      } : null,
      sections: this.#sections(kind, answers, names, row),
    };
  }

  /** The grouped answer list, with empty questions dropped so the page reads as what the member actually said. */
  #sections(kind, answers, names, row) {
    const out = [];
    for (const section of ApplicationQueueService.SECTIONS[kind] || []) {
      const rows = [];
      for (const spec of section.rows) {
        const cell = this.#cell(spec, answers, names, row, kind);
        if (cell) rows.push(cell);
      }
      if (rows.length) out.push({ title: section.title, rows });
    }
    return out;
  }

  #cell(spec, answers, names, row, kind) {
    const label = spec.label;

    if (spec.key === '@id') {
      const summary = row.id_summary || {};
      const type = this.#word('id_type', summary.type);
      const digits = String(summary.masked || (summary.last4 ? `••••${summary.last4}` : ''));
      if (!type && !digits) return { label, value: 'No identification recorded', muted: true };
      const raw = String(summary.type || '');
      return {
        label,
        value: [type, digits].filter(Boolean).join(' · '),
        // The stored code is printed only when the vocabulary has no word for it — an identification kind the
        // form should never have accepted is worth showing exactly as the account holds it, and a kind it does
        // know needs no second spelling under the one the reviewer reads.
        note: (ApplicationQueueService.CHOICE_WORDS.id_type || {})[raw] ? '' : raw,
      };
    }

    if (spec.key === '@document') {
      const document = row.document || null;
      if (!document) {
        return kind === 'host'
          ? { label, value: 'Nothing attached', danger: true }
          : { label, value: 'Nothing attached', muted: true };
      }
      return {
        label,
        value: `${this.#word('document_kind', document.kind)} — ${document.name}`,
        note: `${ApplicationQueueService.humanBytes(Number(document.bytes) || 0)} · ${document.mime || 'unknown type'}`,
      };
    }

    if (spec.key === '@whatsapp') {
      const same = flag(answers.whatsapp);
      const named = String(answers.whatsapp_name || '').trim();
      if (!same && !named) return null;
      return { label, value: same ? 'Same as the mobile number' : 'Different number', note: named };
    }

    if (spec.key === '@consents') {
      const given = Object.keys(ApplicationQueueService.CONSENT_WORDS)
        .filter((key) => flag(answers[key]))
        .map((key) => ApplicationQueueService.CONSENT_WORDS[key]);
      const missing = Object.keys(ApplicationQueueService.CONSENT_WORDS)
        .filter((key) => answers[key] !== undefined && !flag(answers[key]));
      if (!given.length && !missing.length) return { label, value: 'None recorded', muted: true };
      return { label, list: given, missing, danger: missing.length > 0 && row.status !== 'draft' };
    }

    if (spec.key === '@references') {
      const list = (Array.isArray(answers.references) ? answers.references : [])
        .map((r) => [r && r.name, r && r.phone].filter(Boolean).join(' · '))
        .filter((v) => v !== '');
      if (!list.length) return null;
      return { label, list };
    }

    const raw = answers[spec.key];
    if (raw === undefined || raw === null || raw === '') return null;

    if (spec.type === 'list') {
      const ids = Array.isArray(raw) ? raw : String(raw).split(/[,\n]/);
      const list = ids.map((v) => names.get(String(v)) || `#${v}`).filter(Boolean);
      if (!list.length) return null;
      return { label, list };
    }

    if (spec.type === 'areas') {
      const list = (Array.isArray(raw) ? raw : String(raw).split(/[,\n]/)).map((v) => String(v).trim()).filter(Boolean);
      if (!list.length) return null;
      return { label, list };
    }

    if (spec.type === 'flag') {
      return { label, value: flag(raw) ? 'Yes' : 'No', muted: !flag(raw) };
    }

    if (spec.choice) return { label, value: this.#word(spec.choice, raw) };

    if (spec.type === 'prose') {
      const text = String(raw).trim();
      return text === '' ? null : { label, text };
    }

    return { label, value: String(raw) };
  }

  /**
   * The two states a bad decision comes from. Both are cheap to show and expensive to discover afterwards:
   *
   * - declining a member who already holds the desk closes that desk (account takes it with the row,
   *   `RoleApplicationService.php:351-356`), which is the right rule and the wrong surprise;
   * - a host approval with no document on file is a desk granted on a typed name alone, which §5 says should not
   *   happen but this console can still do, so it is labelled rather than blocked.
   *
   * @returns {Array<{tone:string, text:string}>}
   */
  #warnings(application, desk) {
    const out = [];
    if (application.holdsDesk) {
      out.push({
        tone: 'warn',
        text: `This account already holds the ${application.kindWord.toLowerCase()} desk. Declining or suspending this `
          + 'application closes it now — the member loses the portal, not just the queue entry.',
      });
    }
    if (application.kind === 'host' && !application.document) {
      out.push({
        tone: 'warn',
        text: 'No ownership document is attached. Approving grants the desk on the typed answers alone; §5 asks '
          + 'for a deed, an offer to purchase, a rates account or a signed let mandate.',
      });
    }
    if (application.status === 'draft') {
      out.push({ tone: 'muted', text: 'This is a saved draft, never submitted by the member. Asking them to submit it is usually the better decision.' });
    }
    if (desk && desk[application.kind === 'host' ? 'provider' : 'host']) {
      const other = desk[application.kind === 'host' ? 'provider' : 'host'];
      if (other.state && other.state !== 'not_started') {
        out.push({
          tone: 'muted',
          text: `The same account also has a ${application.kind === 'host' ? 'service provider' : 'host'} application `
            + `that is ${ApplicationQueueService.STATUS_WORDS[other.state] || other.state}.`,
        });
      }
    }
    return out;
  }

  // ---------------------------------------------------------------- vocabulary

  #word(table, value) {
    const key = String(value || '');
    if (!key) return '';
    const word = (ApplicationQueueService.CHOICE_WORDS[table] || {})[key];
    return word === undefined ? key.replace(/_/g, ' ') : word;
  }

  /** Fourteen seeded rows, cached in-process: a queue page has no business dialling the database for them twice. */
  async #names() {
    if (this.categoryNames && Date.now() < this.categoryNamesAt) return this.categoryNames;
    let map = this.categoryNames || new Map();
    try {
      const rows = await this.categories.categories();
      map = new Map(rows.map((row) => [String(row.id), String(row.name)]));
      this.categoryNamesAt = Date.now() + 600000;
    } catch (err) {
      // A missing vocabulary is a worse page, not a broken one: the chips fall back to `#id`.
      this.logger.warn(`service categories unreadable, trades render as ids: ${err.message}`);
      this.categoryNamesAt = Date.now() + 60000;
    }
    this.categoryNames = map;
    return map;
  }

  static humanBytes(bytes) {
    const n = Number(bytes) || 0;
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 0 : 1)} KB`;
    return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  }

  /** A pg boolean arrives as true/'t'/'1' depending on the path it took, so all of them mean yes here. */
  static isTruthy(value) {
    return flag(value);
  }
}

/**
 * Yes, in every shape this value has ever travelled in.
 *
 * Three sources, three encodings: a pg boolean column arrives as `true` or `'t'`, a JSON decision from the
 * account service arrives as `true`/`'1'`, and a checkbox that a browser posted to the PHP form arrives as the
 * literal string `'on'` — which is what `account.role_application.answers` actually holds for every declaration
 * a member has ticked (`RoleApplication::truthy`, RoleApplication.php:679-687). Read as false, a complete
 * application presents as one where nobody agreed to anything, so this list is the account model's list plus
 * Postgres's `'t'`.
 */
function flag(value) {
  if (value === true) return true;
  if (value === false || value === null || value === undefined) return false;
  return ['1', 't', 'true', 'yes', 'on', 'checked'].includes(String(value).trim().toLowerCase());
}

module.exports = { ApplicationQueueService };
