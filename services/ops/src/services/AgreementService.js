'use strict';
const crypto = require('node:crypto');
const { HttpError } = require('../core/HttpError');
const { PdfDesk } = require('../core/PdfDesk');
const { ClientAddress } = require('../core/ClientAddress');

/**
 * AgreementService — the lease-signing state machine, and the only place that decides whether a move is
 * allowed. Controllers parse and authorise; `AgreementRepo` reads and writes; `PdfDesk` draws bytes.
 * Everything that answers "may this document be sent, and what did it become when the last person signed"
 * lives here.
 *
 * ## The two doors
 *
 * There are two entry points and they are not the same subject. The **desk** door is a signed-in host, agency
 * principal or staff person, scoped by `scope.landlordId`: a document belongs to the landlord, not to whoever
 * clicked, so a housekeeper's upload is still the owner's paper (the same decision `VaultService` makes, for
 * the same reason). The **ceremony** door is a person holding a 48-hex link with no account and no session. It
 * is authenticated by that token plus one second factor, and it sees one signer's slice of one document.
 * `findRaw`/`signerByToken` exist only for that door, and nothing that walks it receives an owner-scoped read.
 *
 * ## The lifecycle, and what each edge protects
 *
 *   draft ──send──▶ sent ──last signature──▶ completed
 *     │                └──void──▶ void
 *     ├──void──▶ void
 *     └──────── the sweep after `expires_at` ────────▶ expired
 *
 * `in_review` is a desk nicety between draft and sent (a mandate whose principal must approve it); every
 * signing rule here treats it exactly like draft.
 *
 * Three edges are deliberate, and were argued in `db/migrations/2026-12-20-lease-signing.sql`:
 *
 *   * **Layout freezes at send.** No field is added, moved or removed and no preset is recomputed once a
 *     document has gone out. A box that moves between the moment a party was shown the page and the moment the
 *     bytes were stamped is the characteristic failure of every cheap e-signature tool, and it is undetectable
 *     afterwards. A host who needs a different layout voids the request and raises a new one; the voided row and
 *     its events survive.
 *   * **The commercial facts stay editable after send** (rent, dates, title, expiry). A lease is often sent and
 *     then has its start date corrected before anybody signs. Those values reach the certificate, which is
 *     assembled from the *final* row, so the record says what the document ended up saying.
 *   * **Completion is a build, not an update.** The signed bytes are produced from the stored source, the stamped
 *     marks and the appended certificate in one pass, and only then written once (`setFinal`). A half-built
 *     document never becomes the document of record, so a crash leaves a `sent` agreement with no `final_key`
 *     rather than a broken PDF.
 *
 * ## What a signature is made of
 *
 * A signer's mark is one drawn PNG or one typed name, reused at every `signature` and `initials` box placed for
 * them — the way paper works, where the same hand signs page 1 and page 6. The mark is stored under its own
 * file and digested, and the digest goes into the `signed` event and onto the certificate. With the consent
 * sentence they ticked (stored verbatim, because wording changes), the address class they arrived from, their
 * device string and the timestamp, that is the ECTA evidence chain: it identifies the person, shows they meant
 * to sign, and fixes what they signed.
 *
 * The second factor depends on who they are. A signer whose email resolves to an account is sent a code through
 * `notify`, whose recipients must be real accounts (FK on `notify.notification.recipient_id`); a guest has no
 * account, so notify cannot reach them at all, and the identity number the host recorded is what makes the link
 * theirs. All three credentials are hashes on the row (`token_hash`, `code_hash`, `id_number_hash`) so a
 * database dump is not a set of signatures, and no code or number is ever written to an event, a log line or a
 * page after the moment it is used.
 *
 * The proof of the factor is **server-side**: `verifyFactor` stamps `signer.unlocked_at`, and `sign()` requires
 * a stamp less than fifteen minutes old and clears it. A browser that simply claims `verified: true` signs
 * nothing, because the claim has nowhere to be read from.
 */
class AgreementService {
  /** The `signing.agreement.kind` values, and what each one needs before it can be sent. */
  static KINDS = ['lease', 'additional_terms', 'condition_report', 'mandate', 'guarantee', 'other'];
  static ROLES = ['tenant', 'co_tenant', 'host', 'agency', 'witness', 'guarantor', 'landlord_agent', 'other'];
  static ROLE_LABELS = {
    tenant: 'Tenant', co_tenant: 'Co-tenant', host: 'Landlord', agency: 'Agency', witness: 'Witness',
    guarantor: 'Guarantor', landlord_agent: 'Landlord\'s agent', other: 'Party',
  };
  static STATUS_LABELS = {
    draft: 'Draft', in_review: 'In review', sent: 'Awaiting signatures', completed: 'Signed',
    void: 'Voided', expired: 'Expired',
  };
  static FIELD_KINDS = ['signature', 'initials', 'date', 'text', 'checkbox'];
  static UNLOCK_MS = 15 * 60 * 1000;
  static NOTE_MAX = 160;

  /**
   * The tokens a text field's preset may carry. Values are read from the agreement row and the signer, never
   * from a template file, so an uploaded lease gets the same fill-ins as a generated one. Anything that is not
   * a token is a literal the host typed, and it survives to the paper unchanged.
   */
  static TOKENS = [
    { token: 'signer_name', label: 'This signer\'s full name' },
    { token: 'signer_email', label: 'This signer\'s email' },
    { token: 'signer_phone', label: 'This signer\'s phone' },
    { token: 'signer_role', label: 'This signer\'s role' },
    { token: 'property_name', label: 'Property name' },
    { token: 'property_address', label: 'Property address' },
    { token: 'rent', label: 'Rent' },
    { token: 'deposit', label: 'Deposit' },
    { token: 'starts_on', label: 'Start date' },
    { token: 'ends_on', label: 'End date' },
    { token: 'today', label: 'Today' },
    { token: 'ref', label: 'Reference' },
    { token: 'host_name', label: 'Landlord / host name' },
    { token: 'tenant_name', label: 'First tenant\'s name' },
  ];

  constructor({ config, logger, repo, files, pdf, notify = null, identity = null, template = null }) {
    this.config = config;
    this.logger = logger || console;
    this.repo = repo;
    this.files = files;
    this.pdf = pdf;
    this.notify = notify;
    this.identity = identity;
    this.template = template;
  }

  /* =============================================================== desk reads */

  /**
   * Owner ids an agreement may belong to. `scope.landlordId` is nearly the whole answer: for an owner it is
   * himself, for a member or a mandated agency it is the property's owner, which is what makes a staff person's
   * draft the landlord's document. Their own id is added so a host who is also somebody's staff still sees the
   * papers he signed for himself.
   */
  static ownerIds(scope) {
    const ids = [Number(scope && scope.landlordId) || 0, Number(scope && scope.userId) || 0];
    return ids.filter(Boolean);
  }

  /** Narrow the read to the requester's own rows when the scope is a staff member's, as the vault does. */
  creatorFilter(scope) {
    return (scope && scope.seesOwnerWideDocs === false) ? (Number(scope.userId) || 0) : 0;
  }

  /**
   * Whether this scope may work the signing desk at all — a question `creatorFilter()` cannot answer.
   *
   * `seesOwnerWideDocs` is true for every property-team member, so on its own it would let a housekeeper read the
   * landlord's lease file: the rent, the deposit, the tenant's name, e-mail address and the last digits of an ID
   * number, and then send it to whoever they liked. That is not the vault's decision transplanted. A gas certificate
   * is a thing a cleaner must see because the room cannot be let without it; a lease is the contract between two
   * people about money, and POPIA's minimisation rule (§19) is about exactly this kind of read. The word the rest of
   * the host uses for the boundary is `isHousekeeper` — `DocumentController`, `FinanceController` and
   * `FrontDeskController` each throw the same refusal — and it is measured off the member row, not off the account
   * mirror, which is what makes it safe to reuse here.
   *
   * It is enforced in the service rather than in the controllers because this desk has forty-odd routes and one
   * state machine: the day a third controller reads agreements, a gate that lives in a controller is a gate with a
   * door beside it.
   */
  static mayWorkDesk(scope) {
    return !!scope && scope.kind !== 'none' && !scope.isHousekeeper;
  }

  /** The refusal, in one sentence, so `list`, `create` and every guarded read say the same thing. */
  #desk(scope) {
    if (!AgreementService.mayWorkDesk(scope)) {
      throw HttpError.forbidden('Lease signing is for the owner and the managers of this property');
    }
    return scope;
  }

  /**
   * A property id may be attached to a document only if the desk it came from can see that property.
   *
   * Until 2026-12-21 this was enforced by the only form that could set it — the select was built from
   * `scope.properties`, so nothing else could be submitted. That was a UI guarantee wearing a security hat, and it
   * broke the moment a second service started rendering the same form from its own building list. It is not a
   * read leak: the desk joins `property_name` from ops' own rows, so a foreign id shows nothing about anybody else.
   * It is a mislink, and a mislinked lease is a document that points at the wrong house on the day somebody needs
   * it. So the id is checked here, where both doors pass.
   *
   * `0`, '' and null all mean "no property", which is legal for every kind except a generated lease — and that
   * requirement is `readiness()`'s business, not this method's.
   */
  #property(scope, id) {
    const asked = Number(id) || 0;
    if (!asked) return null;
    const list = (scope && scope.properties) || [];
    const mine = list.some((p) => Number(p.id) === asked)
      || Number(scope && scope.property && scope.property.id) === asked;
    if (!mine) throw HttpError.badRequest('other_property', 'That property is not on this desk');
    return asked;
  }

  async list(scope, filter = {}) {
    this.#desk(scope);
    const rows = await this.repo.list({
      ownerIds: AgreementService.ownerIds(scope),
      createdBy: this.creatorFilter(scope),
      propertyId: Number(filter.propertyId) || 0,
      status: filter.status || '',
      q: filter.q || '',
      limit: filter.limit || 60,
    });
    return rows.map((row) => ({ ...row, progress: AgreementService.progress(row) }));
  }

  /** One agreement with its parties and its placed fields — the desk page's whole payload. */
  async detail(scope, id, { events = false } = {}) {
    const agreement = await this.#guard(scope, id);
    const signers = await this.repo.listSigners(agreement.id);
    const fields = await this.repo.listFields(agreement.id);
    const bySigner = new Map(signers.map((s) => [Number(s.id), []]));
    for (const field of fields) {
      const list = bySigner.get(Number(field.signer_id));
      if (list) list.push(field);
    }
    const ready = this.readiness(agreement, signers, fields);
    const out = {
      agreement,
      parties: signers.map((s) => ({
        ...s,
        role_label: AgreementService.ROLE_LABELS[s.role] || s.role,
        fields: bySigner.get(Number(s.id)) || [],
      })),
      fields,
      canEdit: this.layoutEditable(agreement),
      ready: ready.ok,
      blockers: ready.blockers,
      progress: AgreementService.progress(agreement),
      /**
       * Whether the executed PDF exists, and whether a copy link was ever minted. Not the copy link itself: the raw
       * token is returned once by `issueCopyLink` and only its digest is stored, so no read can offer it up again —
       * the same rule that makes the signing link one-shot. A desk that printed a copy URL from the row would be
       * printing a hash.
       */
      executed: agreement.status === 'completed' && !!agreement.final_key,
      hasCopyLink: !!agreement.copy_token_hash,
    };
    if (events) out.events = await this.repo.events(agreement.id);
    return out;
  }

  /** Whether the layout may still change. The one rule every layout method re-checks. */
  layoutEditable(agreement) {
    return ['draft', 'in_review'].includes(agreement.status);
  }

  /* ============================================================ create / paper */

  /**
   * Create the row. Deliberately no bytes yet: a stored file is named after the agreement's own folder, so the
   * id has to exist before the paper does, and a draft with no document is a state a host can leave and return
   * to rather than a half-finished upload they are punished for.
   */
  async create({ scope, user, form = {}, req = null }) {
    this.#desk(scope);
    const title = String(form.title || '').trim().replace(/\s+/g, ' ').slice(0, 160);
    if (!title) throw HttpError.badRequest('missing_title', 'Give the document a title, e.g. "Lease — 12 Scott Street"');
    const kind = AgreementService.KINDS.includes(form.kind) ? form.kind : 'lease';
    const origin = form.origin === 'template' ? 'template' : 'upload';
    const dates = AgreementService.#term(form.startsOn, form.endsOn);
    const row = await this.repo.create({
      ownerUserId: Number(scope.landlordId) || Number(user.id),
      createdBy: Number(user.id),
      propertyId: this.#property(scope, form.propertyId) || (scope.property ? scope.property.id : 0),
      listingId: Number(form.listingId) || 0,
      applicationId: Number(form.applicationId) || 0,
      title,
      kind,
      origin,
      status: 'draft',
      rentZar: AgreementService.#amount(form.rentZar, 'rent'),
      depositZar: AgreementService.#amount(form.depositZar, 'deposit'),
      startsOn: dates.startsOn,
      endsOn: dates.endsOn,
      inOrder: form.inOrder !== false && form.inOrder !== 'false',
      offerNote: AgreementService.#note(form.offerNote),
    });
    await this.repo.log({
      agreementId: row.id, actorUserId: Number(user.id), kind: 'created',
      detail: { title, kind, origin }, ...AgreementService.#net(req),
    });
    return this.repo.find(row.id, AgreementService.ownerIds(scope));
  }

  /**
   * Attach an uploaded PDF. Re-uploading replaces the paper and drops every placed field: a box that was clicked
   * on the old page 4 is not on the new page 4, and carrying it across is exactly the failure the send-time
   * freeze exists to prevent. Parties and their evidence stay; only the geometry is thrown away.
   */
  async attachUpload({ scope, user, agreementId, file, req = null }) {
    const agreement = await this.#guard(scope, agreementId);
    AgreementService.#openForLayout(agreement);
    if (!file) throw HttpError.badRequest('invalid_input', 'Choose the PDF to attach');
    const stored = await this.files.acceptUpload(file, { ownerId: agreement.owner_user_id, agreementId: agreement.id });
    const buffer = await this.files.read(stored.key);
    const read = await this.#inspect(buffer);
    await this.repo.replaceSource(agreement.id, {
      sourceKey: stored.key, sourceSha256: stored.sha256,
      sourceName: String(file.originalname || 'document.pdf').slice(0, 200),
      pageCount: read.pageCount, pages: read.pages, templateCode: '',
    });
    const dropped = await this.repo.removeAllFields(agreement.id);
    await this.repo.log({
      agreementId: agreement.id, actorUserId: Number(user.id), kind: 'source_attached',
      detail: { pages: read.pageCount, sha256: stored.sha256, fields_dropped: dropped },
      ...AgreementService.#net(req),
    });
    return this.repo.find(agreement.id, AgreementService.ownerIds(scope));
  }

  /**
   * Generate the built-in South African residential lease, attach it, and put the signature bands on it.
   *
   * Auto-placement is part of this call rather than a second click because the desk knows where it printed the
   * lines: a host who generates a lease and then has to place six boxes by hand has gained nothing over a Word
   * document. The boxes arrive as ordinary fields, so they can still be dragged before the document goes out,
   * and everything after this point treats the paper like an upload.
   */
  async attachTemplate({ scope, user, agreementId, req = null }) {
    const agreement = await this.#guard(scope, agreementId);
    AgreementService.#openForLayout(agreement);
    if (!this.template) throw HttpError.unavailable('The lease template is not available on this desk');
    const signers = (await this.repo.listSigners(agreement.id)).filter((s) => s.status !== 'revoked');
    const rendered = await this.template.render(this.#facts(agreement, signers));
    const stored = await this.files.put({
      buffer: rendered.buffer, ownerId: agreement.owner_user_id, agreementId: agreement.id, label: 'source',
      originalName: rendered.fileName || `${agreement.ref}.pdf`,
    });
    const read = await this.#inspect(rendered.buffer);
    await this.repo.replaceSource(agreement.id, {
      sourceKey: stored.key, sourceSha256: stored.sha256,
      sourceName: rendered.fileName || 'AccoFinder residential lease.pdf',
      pageCount: read.pageCount, pages: read.pages, templateCode: rendered.code || AgreementService.TEMPLATE_CODE,
    });
    await this.repo.removeAllFields(agreement.id);
    await this.repo.log({
      agreementId: agreement.id, actorUserId: Number(user.id), kind: 'template_rendered',
      detail: { code: rendered.code || AgreementService.TEMPLATE_CODE, pages: read.pageCount, sha256: stored.sha256 },
      ...AgreementService.#net(req),
    });
    // A lease generated before the parties were named has no band to fill, and that is not an error: the host
    // generates again, or places the boxes, once the tenant exists.
    const placed = signers.length
      ? (await this.autoPlace({ scope, user, agreementId, req })).placed
      : 0;
    return {
      agreement: await this.repo.find(agreement.id, AgreementService.ownerIds(scope)),
      placed,
      pages: read.pageCount,
      fileName: rendered.fileName,
    };
  }

  static TEMPLATE_CODE = 'sa_residential_1';

  /** Editable facts. `status`, `final_key` and `certificate` are unreachable from here by design. */
  async update({ scope, user, agreementId, patch = {}, req = null }) {
    const agreement = await this.#guard(scope, agreementId);
    const next = {};
    if (Object.prototype.hasOwnProperty.call(patch, 'title')) {
      const title = String(patch.title || '').trim().replace(/\s+/g, ' ').slice(0, 160);
      if (!title) throw HttpError.badRequest('missing_title', 'A document needs a title');
      next.title = title;
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'kind')) {
      if (!AgreementService.KINDS.includes(patch.kind)) throw HttpError.badRequest('bad_kind', 'Unknown document type');
      next.kind = patch.kind;
    }
    if (patch.propertyId !== undefined) next.propertyId = this.#property(scope, patch.propertyId);
    if (patch.listingId !== undefined) next.listingId = Number(patch.listingId) || null;
    if (patch.applicationId !== undefined) next.applicationId = Number(patch.applicationId) || null;
    if (patch.rentZar !== undefined) next.rentZar = AgreementService.#amount(patch.rentZar, 'rent');
    if (patch.depositZar !== undefined) next.depositZar = AgreementService.#amount(patch.depositZar, 'deposit');
    if (patch.startsOn !== undefined || patch.endsOn !== undefined) {
      const dates = AgreementService.#term(
        patch.startsOn === undefined ? agreement.starts_on : patch.startsOn,
        patch.endsOn === undefined ? agreement.ends_on : patch.endsOn,
      );
      next.startsOn = dates.startsOn;
      next.endsOn = dates.endsOn;
    }
    if (patch.inOrder !== undefined) next.inOrder = patch.inOrder === true || patch.inOrder === 'true';
    if (patch.offerNote !== undefined) next.offerNote = AgreementService.#note(patch.offerNote);
    if (patch.expiresAt !== undefined) {
      const when = patch.expiresAt ? new Date(patch.expiresAt) : null;
      next.expiresAt = when && !Number.isNaN(when.getTime()) ? when : null;
    }
    if (patch.status !== undefined) {
      // The only status a desk may set by hand, and only in the direction that asks for a second look.
      if (patch.status === 'in_review' && agreement.status === 'draft') await this.repo.setStatus(agreement.id, 'in_review', { from: ['draft'] });
      else if (patch.status === 'draft' && agreement.status === 'in_review') await this.repo.setStatus(agreement.id, 'draft', { from: ['in_review'] });
    }
    if (!Object.keys(next).length) return agreement;
    await this.repo.update(agreement.id, next);
    await this.repo.log({
      agreementId: agreement.id, actorUserId: Number(user.id), kind: 'edited',
      detail: { fields: Object.keys(next) }, ...AgreementService.#net(req),
    });
    return this.repo.find(agreement.id, AgreementService.ownerIds(scope));
  }

  /**
   * Delete a draft that never went anywhere. A sent, completed, void or expired document is never erased — the
   * question "why is there no lease for this flat" must have an answer a year later, which is what `void` is
   * for. Nothing is logged here because `signing.event` cascades away with the row: a draft that was never sent
   * has no evidence value, and inventing a trail for it would be theatre.
   */
  async discard({ scope, user, agreementId, req = null }) {
    const agreement = await this.#guard(scope, agreementId);
    if (!['draft', 'in_review'].includes(agreement.status)) {
      throw HttpError.conflict('not_a_draft', 'A document that has been sent can be voided, not deleted');
    }
    await this.files.removeTree({ ownerId: agreement.owner_user_id, agreementId: agreement.id });
    await this.repo.db.exec(`DELETE FROM signing.agreement WHERE id = $1`, [agreement.id]);
    this.logger.info(`signing: draft ${agreement.ref} discarded by user ${user.id}`);
    return { ok: true, ref: agreement.ref };
  }

  /* ==================================================================== parties */

  /**
   * Add a signer and mint their link. The raw token comes back exactly once — it is never stored in the clear,
   * so no later read can offer it up, and the desk's copy box is one-shot by construction. Wanting the link
   * again means `rotateLink`, which burns the first one.
   */
  async addSigner({ scope, user, agreementId, input = {}, req = null }) {
    const agreement = await this.#guard(scope, agreementId);
    AgreementService.#openForLayout(agreement);
    const fullName = String(input.fullName || '').trim().replace(/\s+/g, ' ').slice(0, 120);
    if (fullName.length < 3) throw HttpError.badRequest('missing_name', 'Enter the person\'s full name as it appears on their ID');
    const email = String(input.email || '').trim().toLowerCase().slice(0, 160);
    if (email && !AgreementService.#emailOk(email)) throw HttpError.badRequest('bad_email', 'That email address does not look right');
    const phone = AgreementService.#phone(input.phone);
    if (!email && !phone) throw HttpError.badRequest('missing_contact', 'Give this party an email or a phone number so the request can reach them');
    const role = AgreementService.ROLES.includes(input.role) ? input.role : 'tenant';
    /* Both halves of the test are guarded against the empty string, and they have to be. `#phone()` answers `''`
       for a party the host gave only an email to, and an unguarded `phone = $3` then matches every other party
       with no phone either — so the second guest on a lease was refused with "X is already party 1", which the
       shadow desk threw on 2026-12-21 while adding a co-tenant. A contact detail nobody typed is not a claim that
       two people are the same person. */
    const clash = await this.repo.db.one(
      `SELECT position, full_name FROM signing.signer
        WHERE agreement_id = $1 AND status <> 'revoked'
          AND (($2 <> '' AND lower(email) = lower($2)) OR ($3 <> '' AND phone = $3))`,
      [agreement.id, email, phone],
    );
    if (clash) {
      throw HttpError.conflict('already_a_party', `${clash.full_name} is already party ${clash.position} on this document`);
    }

    // Identity is read over HTTP and never joined: a resolved member gets a code, a guest gets an ID number.
    const member = await this.#lookupMember(email, phone);
    const reachable = member.user && (member.user.email || member.user.phone);
    const rawId = String(input.idNumber || '').trim();
    if (!reachable && !rawId) {
      throw HttpError.badRequest(
        'needs_identity',
        member.probed
          ? `${email || phone} is not an AccoFinder account with a contact we can send to, so the link alone is all that`
            + ' connects this person to the document. Record their South African ID (or passport number for a foreign'
            + ' national) so the signature is attributable to a named person.'
          : 'The account service could not be reached to check that contact detail. Record this signer\'s ID or'
            + ' passport number, or try again in a moment.',
      );
    }
    let idHash = '';
    let idHint = '';
    if (rawId) {
      const key = AgreementService.#idKey(rawId);
      idHash = AgreementService.digest(key);
      idHint = rawId.slice(-4).toUpperCase();
    }

    const token = crypto.randomBytes(24).toString('hex');
    const position = await this.repo.nextPosition(agreement.id);
    const created = await this.repo.addSigner({
      agreementId: agreement.id, position, role, fullName, email, phone,
      userId: member.user ? Number(member.user.id) : null,
      delivery: member.user ? 'member' : 'link_only',
      idNumberHash: idHash, idNumberHint: idHint,
      tokenHash: AgreementService.digest(token),
    });
    await this.repo.recount(agreement.id);
    await this.repo.log({
      agreementId: agreement.id, signerId: created.id, actorUserId: Number(user.id), kind: 'signer_added',
      detail: {
        position, role, name: fullName,
        delivery: member.user ? 'member' : 'link_only', has_id: !!idHash,
      },
      ...AgreementService.#net(req),
    });
    return { signer: await this.repo.signer(agreement.id, created.id), token, url: this.signUrl(token) };
  }

  async editSigner({ scope, user, agreementId, signerId, patch = {}, req = null }) {
    const agreement = await this.#guard(scope, agreementId);
    AgreementService.#openForLayout(agreement);
    const signer = await this.#signer(agreementId, signerId);
    if (signer.status === 'signed') {
      throw HttpError.conflict('already_signed', 'A person who has signed cannot be changed — void the document instead');
    }
    const next = {};
    if (patch.fullName !== undefined) {
      const name = String(patch.fullName || '').trim().replace(/\s+/g, ' ').slice(0, 120);
      if (name.length < 3) throw HttpError.badRequest('missing_name', 'Enter the person\'s full name');
      next.fullName = name;
    }
    if (patch.email !== undefined) {
      const value = String(patch.email || '').trim().toLowerCase().slice(0, 160);
      if (value && !AgreementService.#emailOk(value)) throw HttpError.badRequest('bad_email', 'That email address does not look right');
      next.email = value;
    }
    if (patch.phone !== undefined) next.phone = AgreementService.#phone(patch.phone);
    if (patch.role !== undefined) {
      if (!AgreementService.ROLES.includes(patch.role)) throw HttpError.badRequest('bad_role', 'Unknown role');
      next.role = patch.role;
    }
    if (patch.idNumber !== undefined && String(patch.idNumber).trim()) {
      const raw = String(patch.idNumber).trim();
      next.idNumberHash = AgreementService.digest(AgreementService.#idKey(raw));
      next.idNumberHint = raw.slice(-4).toUpperCase();
    }
    if (!Object.keys(next).length) return signer;
    await this.repo.updateSigner(agreementId, signerId, next);
    await this.repo.log({
      agreementId, signerId, actorUserId: Number(user.id), kind: 'signer_edited',
      detail: { fields: Object.keys(next) }, ...AgreementService.#net(req),
    });
    return this.repo.signer(agreementId, signerId);
  }

  /**
   * Remove a party who never signed. An answered signature cannot be orphaned, so the row refuses while
   * `status` is `signed`, and the event records who was taken off: a lease with one fewer tenant is a fact
   * somebody will ask about later.
   */
  async removeSigner({ scope, user, agreementId, signerId, req = null }) {
    const agreement = await this.#guard(scope, agreementId);
    AgreementService.#openForLayout(agreement);
    const signer = await this.#signer(agreementId, signerId);
    if (signer.status === 'signed') {
      throw HttpError.conflict('already_signed', 'A person who has signed cannot be removed — void the document instead');
    }
    const gone = await this.repo.removeSigner(agreementId, signerId);
    if (gone && gone.signature_key) await this.files.remove(gone.signature_key);
    await this.repo.recount(agreementId);
    await this.repo.log({
      agreementId, actorUserId: Number(user.id), kind: 'signer_removed',
      detail: { position: signer.position, role: signer.role, name: signer.full_name },
      ...AgreementService.#net(req),
    });
    return { ok: true };
  }

  /**
   * Move a party in the signing order. Positions are unique per agreement and checked to be ≥1, so the swap
   * borrows a number above any real rank rather than going negative: `-position` would trip the table's own
   * CHECK, which is the constraint a clever trick tends to forget.
   */
  async moveSigner({ scope, user, agreementId, signerId, direction = 'down', req = null }) {
    const agreement = await this.#guard(scope, agreementId);
    AgreementService.#openForLayout(agreement);
    const signer = await this.#signer(agreementId, signerId);
    const neighbour = await this.repo.db.one(
      `SELECT id, position FROM signing.signer
        WHERE agreement_id = $1 AND status <> 'revoked'
          AND position ${direction === 'up' ? '<' : '>'} $2
        ORDER BY position ${direction === 'up' ? 'DESC' : 'ASC'} LIMIT 1`,
      [agreementId, signer.position],
    );
    if (!neighbour) return signer;
    await this.repo.db.withTransaction(async (tx) => {
      await tx.exec(`UPDATE signing.signer SET position = 9999 WHERE id = $1`, [signerId]);
      await tx.exec(`UPDATE signing.signer SET position = $1 WHERE id = $2`, [signer.position, neighbour.id]);
      await tx.exec(`UPDATE signing.signer SET position = $1 WHERE id = $2`, [neighbour.position, signerId]);
    });
    await this.repo.log({
      agreementId, signerId, actorUserId: Number(user.id), kind: 'order_changed',
      detail: { from: signer.position, to: neighbour.position }, ...AgreementService.#net(req),
    });
    return this.repo.signer(agreementId, signerId);
  }

  /** A new link for a party whose old one leaked, was opened by somebody else, or simply went stale. */
  async rotateLink({ scope, user, agreementId, signerId, req = null }) {
    const agreement = await this.#guard(scope, agreementId);
    const signer = await this.#signer(agreementId, signerId);
    if (signer.status === 'signed') throw HttpError.conflict('already_signed', 'That party has already signed');
    if (agreement.status === 'completed') throw HttpError.conflict('executed', 'This document is fully signed');
    const token = crypto.randomBytes(24).toString('hex');
    await this.repo.rotateToken(agreementId, signerId, AgreementService.digest(token));
    await this.repo.log({
      agreementId, signerId, actorUserId: Number(user.id), kind: 'link_rotated',
      detail: { position: signer.position }, ...AgreementService.#net(req),
    });
    return { token, url: this.signUrl(token), signer: await this.repo.signer(agreementId, signerId) };
  }

  /* ===================================================================== layout */

  /**
   * Place one box. Geometry arrives as fractions of the *displayed* page with y measured from the top, because
   * that is what a person clicking a picture of a page means; `PdfDesk.place` owns the trip back to points.
   */
  async placeField({ scope, user, agreementId, input = {}, req = null }) {
    const agreement = await this.#guard(scope, agreementId);
    AgreementService.#openForLayout(agreement);
    if (!agreement.source_key) throw HttpError.badRequest('no_document', 'Attach the document first');
    const signer = await this.#signer(agreementId, input.signerId);
    if (!AgreementService.FIELD_KINDS.includes(input.kind)) throw HttpError.badRequest('bad_kind', 'Unknown field type');
    const page = Number(input.page) || 0;
    if (page < 1 || page > (agreement.page_count || 0)) {
      throw HttpError.badRequest('bad_page', `This document has ${agreement.page_count} page(s)`);
    }
    const count = Number(await this.repo.db.value(`SELECT count(*) FROM signing.field WHERE agreement_id = $1`, [agreementId]) || 0);
    if (count >= PdfDesk.MAX_MARKS) throw HttpError.badRequest('too_many_fields', `A document takes at most ${PdfDesk.MAX_MARKS} fields`);
    const created = await this.repo.addField({
      agreementId, signerId: signer.id, page, kind: input.kind,
      label: String(input.label || '').trim().slice(0, 120),
      ...AgreementService.#box(input, input.kind),
      required: input.required === undefined ? true : (input.required === true || input.required === 'true'),
      preset: AgreementService.#presetInput(input.preset),
      fontSize: Number(input.fontSize) || (input.kind === 'signature' ? 30 : 11),
    });
    await this.repo.log({
      agreementId, signerId: signer.id, actorUserId: Number(user.id), kind: 'field_placed',
      detail: { page, field_kind: input.kind, label: String(input.label || '').slice(0, 120) },
      ...AgreementService.#net(req),
    });
    return this.repo.field(agreementId, created.id);
  }

  /**
   * Move or resize a box that is already placed.
   *
   * Its own method rather than a flag on `placeField`, because `placeField` inserts and a caller that got the id
   * wrong would silently end up with two boxes on the signature line. Geometry only: `label`, `kind` and `page`
   * stay put, and a box cannot be moved to another page by dragging it past the edge — the host removes it and
   * places a new one, so that the page a mark belongs to is never something a stray pointer decided.
   */
  async moveField({ scope, user, agreementId, fieldId, input = {}, req = null }) {
    const agreement = await this.#guard(scope, agreementId);
    AgreementService.#openForLayout(agreement);
    const field = await this.repo.field(agreementId, fieldId);
    if (!field) throw HttpError.notFound('field');
    const box = AgreementService.#box({ x: field.x, y: field.y, w: field.w, h: field.h, ...input }, field.kind);
    await this.repo.moveField(agreementId, field.id, box);
    await this.repo.log({
      agreementId, signerId: field.signer_id, actorUserId: Number(user.id), kind: 'field_moved',
      detail: { page: field.page, field_kind: field.kind, from: { x: field.x, y: field.y, w: field.w, h: field.h }, to: box },
      ...AgreementService.#net(req),
    });
    return this.repo.field(agreementId, field.id);
  }

  /**
   * Put the layout on for the host. For a generated lease this is the template's own anchor map, which is why
   * that document needs no clicking at all. For an uploaded PDF it is a signature block on the last page — a
   * starting point to drag into place, never a claim about where their paper wants a signature.
   */
  async autoPlace({ scope, user, agreementId, signerId = 0, req = null }) {
    const agreement = await this.#guard(scope, agreementId);
    AgreementService.#openForLayout(agreement);
    if (!agreement.source_key) throw HttpError.badRequest('no_document', 'Attach the document first');
    const signers = (await this.repo.listSigners(agreementId)).filter((s) => s.status !== 'revoked');
    const chosen = Number(signerId) ? signers.filter((s) => Number(s.id) === Number(signerId)) : signers;
    if (!chosen.length) throw HttpError.badRequest('no_signers', 'Add the people who must sign first');
    const anchors = agreement.origin === 'template' && this.template
      ? this.template.anchors(agreement.template_code, { pageCount: agreement.page_count })
      : [];
    const free = anchors.slice();
    let placed = 0;
    for (const signer of chosen) {
      await this.repo.removeFieldsForSigner(agreementId, signer.id);
      // One band per signer. The template prints name, signature and date as a single row and tags those three
      // anchors with one `group`, so the first match takes the whole row and the row is then consumed: two
      // co-tenants land on two rows instead of signing on top of each other, which is what a flat
      // role-to-anchor filter does. A party with no row left falls through to the suggested block.
      const first = free.findIndex((a) => AgreementService.#anchorMatches(a, signer));
      const mine = first === -1
        ? []
        : (free[first].group ? free.filter((a) => a.group === free[first].group) : [free[first]]);
      for (const anchor of mine) {
        const at = free.indexOf(anchor);
        if (at !== -1) free.splice(at, 1);
      }
      if (mine.length) {
        for (const anchor of mine) {
          await this.repo.addField({
            agreementId,
            signerId: signer.id,
            page: Math.min(Number(anchor.page) || 1, agreement.page_count),
            kind: anchor.kind,
            label: anchor.label || AgreementService.ROLE_LABELS[signer.role] || signer.full_name,
            x: anchor.x, y: anchor.y, w: anchor.w, h: anchor.h,
            required: anchor.required !== false,
            preset: AgreementService.#presetInput(anchor.token || ''),
            fontSize: anchor.fontSize || (anchor.kind === 'signature' ? 30 : 11),
          });
          placed += 1;
        }
        continue;
      }
      placed += await this.#suggestBlock(agreement, signer);
    }
    await this.repo.log({
      agreementId, actorUserId: Number(user.id), kind: 'fields_autoplaced',
      detail: { placed, origin: agreement.origin, parties: chosen.length }, ...AgreementService.#net(req),
    });
    return { placed, origin: agreement.origin };
  }

  async removeField({ scope, user, agreementId, fieldId, req = null }) {
    const agreement = await this.#guard(scope, agreementId);
    AgreementService.#openForLayout(agreement);
    const gone = await this.repo.removeField(agreementId, fieldId);
    if (!gone) throw HttpError.notFound('field');
    await this.repo.log({
      agreementId, actorUserId: Number(user.id), kind: 'field_removed',
      detail: { field: fieldId }, ...AgreementService.#net(req),
    });
    return { ok: true };
  }

  async clearFields({ scope, user, agreementId, signerId = 0, req = null }) {
    const agreement = await this.#guard(scope, agreementId);
    AgreementService.#openForLayout(agreement);
    const dropped = signerId
      ? await this.repo.removeFieldsForSigner(agreementId, signerId)
      : await this.repo.removeAllFields(agreementId);
    await this.repo.log({
      agreementId, signerId: signerId || null, actorUserId: Number(user.id), kind: 'fields_cleared',
      detail: { scope: signerId ? 'signer' : 'document', dropped }, ...AgreementService.#net(req),
    });
    return { ok: true, dropped };
  }

  /* ===================================================================== send */

  /**
   * What has to be true before a document goes out, as a list a page can render. `send` enforces it; the desk
   * shows it as a checklist so a host is not told at the last click what was missing at the first one.
   */
  readiness(agreement, signers = [], fields = []) {
    const blockers = [];
    const live = signers.filter((s) => s.status !== 'revoked');
    if (!agreement.source_key) blockers.push('Attach a PDF or generate the AccoFinder lease');
    if (!live.length) blockers.push('Add at least one person who must sign');
    if (agreement.kind === 'lease') {
      if (!agreement.property_id) blockers.push('Choose the property this lease is for');
      if (!agreement.rent_zar) blockers.push('Enter the monthly rent');
      if (!agreement.starts_on) blockers.push('Enter the start date');
      if (!agreement.ends_on) blockers.push('Enter the end date');
    }
    if (agreement.source_key) {
      for (const signer of live) {
        const mine = fields.filter((f) => Number(f.signer_id) === Number(signer.id));
        if (!mine.some((f) => f.kind === 'signature' || f.kind === 'initials')) {
          blockers.push(`${signer.full_name} has no signature box yet`);
        }
      }
    }
    return { ok: !blockers.length, blockers };
  }

  /**
   * Freeze and dispatch. Two things happen here that cannot be undone: the presets become literal text, and the
   * status becomes `sent`, which is what locks the layout. A failed notification does not roll the send back —
   * the link the desk hands the host is the delivery mechanism, and a dead notify engine must not make a real
   * invitation look like it never happened (the same reasoning `core/NotifyClient.js` applies to a bell).
   */
  async send({ scope, user, agreementId, req = null }) {
    const agreement = await this.#guard(scope, agreementId);
    AgreementService.#openForLayout(agreement);
    const signers = (await this.repo.listSigners(agreementId)).filter((s) => s.status !== 'revoked');
    let fields = await this.repo.listFields(agreementId);
    const ready = this.readiness(agreement, signers, fields);
    if (!ready.ok) throw HttpError.badRequest('not_ready', ready.blockers[0], { blockers: ready.blockers });

    if (agreement.offer_note) fields = await this.#ensureNoteField(agreement, signers, fields, user, req);
    const frozen = await this.#freezePresets(agreement, signers, fields);
    const expiresAt = new Date(Date.now() + this.config.signingLinkDays * 86400000);
    const flipped = await this.repo.db.one(
      `UPDATE signing.agreement
          SET status = 'sent', sent_at = COALESCE(sent_at, now()), expires_at = $2, updated_at = now()
        WHERE id = $1 AND status IN ('draft','in_review') RETURNING id`,
      [agreementId, expiresAt],
    );
    if (!flipped) throw HttpError.conflict('not_draft', 'This document has already been sent');
    await this.repo.recount(agreementId);
    await this.repo.log({
      agreementId, actorUserId: Number(user.id), kind: 'sent',
      detail: { parties: signers.length, fields: fields.length, presets_frozen: frozen },
      ...AgreementService.#net(req),
    });

    const links = [];
    for (const signer of signers) {
      if (signer.status === 'signed') continue;
      const token = crypto.randomBytes(24).toString('hex');
      await this.repo.rotateToken(agreementId, signer.id, AgreementService.digest(token));
      const link = this.signUrl(token);
      const sent = signer.user_id && this.notify
        ? await this.notify.send({
          recipient: signer.user_id,
          kind: 'agreement.signed_request',
          vars: {
            title: agreement.title,
            owner_name: await this.#ownerName(agreement),
            property: agreement.property_name || agreement.property_address || '',
            deadline: expiresAt.toISOString().slice(0, 10),
          },
          link,
          channels: signer.phone ? ['inapp', 'email', 'sms'] : ['inapp', 'email'],
          owner: agreement.owner_user_id,
          email: signer.email || '', phone: signer.phone || '',
        })
        : { ok: false, problem: signer.user_id ? 'notify unavailable' : 'link_only' };
      if (sent.ok && signer.status === 'pending') {
        await this.repo.updateSigner(agreementId, signer.id, { status: 'delivered' });
      }
      await this.repo.log({
        agreementId, signerId: signer.id, actorUserId: Number(user.id), kind: 'invited',
        detail: {
          position: signer.position, notified: !!sent.ok, problem: sent.ok ? '' : sent.problem,
          /* The host is about to be told whether they have to carry this link themselves, so the audit row keeps
             which channels the engine says it used rather than only that it answered 201. */
          carried: Array.isArray(sent.channels) ? sent.channels.join(',') : '',
        },
        ...AgreementService.#net(req),
      });
      links.push({
        signerId: signer.id, name: signer.full_name, position: signer.position, url: link,
        notified: !!sent.ok, problem: sent.ok ? '' : sent.problem,
      });
    }
    return {
      agreement: await this.repo.find(agreementId, AgreementService.ownerIds(scope)),
      links,
      expiresAt,
    };
  }

  /** Send the link again, burning the previous one. For a guest the host is the courier. */
  async remind({ scope, user, agreementId, signerId = 0, req = null }) {
    const agreement = await this.#guard(scope, agreementId);
    if (agreement.status !== 'sent') throw HttpError.conflict('not_sent', 'Only a sent document can be chased');
    const all = await this.repo.listSigners(agreementId);
    const open = all.filter((s) => ['pending', 'delivered', 'viewed'].includes(s.status));
    const chosen = Number(signerId) ? open.filter((s) => Number(s.id) === Number(signerId)) : open;
    if (!chosen.length) return { reminded: 0, links: [] };
    const links = [];
    for (const signer of chosen) {
      const token = crypto.randomBytes(24).toString('hex');
      await this.repo.rotateToken(agreementId, signer.id, AgreementService.digest(token));
      const link = this.signUrl(token);
      const sent = signer.user_id && this.notify
        ? await this.notify.send({
          recipient: signer.user_id, kind: 'agreement.signed_request',
          vars: {
            title: agreement.title, owner_name: await this.#ownerName(agreement),
            property: agreement.property_name || agreement.property_address || '',
            deadline: AgreementService.#day(agreement.expires_at),
          },
          link,
          channels: signer.phone ? ['inapp', 'email', 'sms'] : ['inapp', 'email'],
          owner: agreement.owner_user_id,
          email: signer.email || '', phone: signer.phone || '',
        })
        : { ok: false, problem: signer.user_id ? 'notify unavailable' : 'link_only' };
      await this.repo.log({
        agreementId, signerId: signer.id, actorUserId: Number(user.id), kind: 'reminded',
        detail: { position: signer.position, notified: !!sent.ok, carried: Array.isArray(sent.channels) ? sent.channels.join(',') : '' },
        ...AgreementService.#net(req),
      });
      links.push({ signerId: signer.id, name: signer.full_name, url: link, notified: !!sent.ok, problem: sent.problem || '' });
    }
    return { reminded: links.length, links };
  }

  /**
   * Cancel a live request. Parties who never signed are closed so their links stop working; the document and its
   * trail stay, with the reason attached.
   */
  async void({ scope, user, agreementId, note = '', req = null }) {
    const agreement = await this.#guard(scope, agreementId);
    if (agreement.status === 'void') return agreement;
    if (agreement.status === 'completed') {
      throw HttpError.conflict('executed',
        'A fully signed lease cannot be voided here — that takes a cancellation agreement between the parties, and this desk keeps the record of what they signed');
    }
    const reason = String(note || '').trim().slice(0, 500);
    if (!reason) throw HttpError.badRequest('missing_reason', 'Say why the document is being voided — it is the answer to a question somebody will ask later');
    const flipped = await this.repo.db.one(
      `UPDATE signing.agreement SET status = 'void', void_at = now(), void_note = $2, updated_at = now()
        WHERE id = $1 AND status <> 'completed' RETURNING id`,
      [agreementId, reason],
    );
    if (!flipped) throw HttpError.conflict('executed', 'This document is fully signed');
    const closed = await this.repo.closeOpenSigners(agreementId, 'revoked');
    await this.repo.recount(agreementId);
    await this.repo.log({
      agreementId, actorUserId: Number(user.id), kind: 'voided',
      detail: { reason, parties_closed: closed }, ...AgreementService.#net(req),
    });
    return this.repo.find(agreementId, AgreementService.ownerIds(scope));
  }

  /** The timer's work: an unanswered request is expired and its open links stop working. Nothing is deleted. */
  async expireOverdue({ limit = 50 } = {}) {
    const rows = await this.repo.expiredCandidates(new Date(), limit);
    let done = 0;
    for (const row of rows) {
      const flipped = await this.repo.markExpired(row.id);
      if (!flipped) continue;
      const closed = await this.repo.closeOpenSigners(row.id, 'revoked');
      await this.repo.recount(row.id);
      await this.repo.log({ agreementId: row.id, kind: 'expired', detail: { ref: row.ref, parties_closed: closed } });
      done += 1;
    }
    if (done) this.logger.info(`signing: expired ${done} unanswered request(s)`);
    return done;
  }

  /* =================================================================== ceremony */

  /**
   * The signing page. The token is the only credential in the URL and it is looked up by digest; a wrong, spent
   * or forged token answers 404 with no hint of whether a document ever existed, because "is this a real lease
   * request?" is a question a stranger should not be able to ask.
   */
  async open(token, req = null) {
    const clean = AgreementService.#token(token);
    const signer = await this.#byToken(clean);
    const agreement = await this.repo.findRaw(signer.agreement_id);
    const parties = (await this.repo.listSigners(agreement.id)).filter((s) => s.status !== 'revoked');
    const fields = await this.repo.listFieldsForSigner(agreement.id, signer.id);
    const stage = this.#stage(agreement, signer);
    const view = {
      token: clean,
      stage,
      factor: this.#factor(signer),
      unlocked: AgreementService.#unlocked(signer),
      signer: {
        id: signer.id, name: signer.full_name, role: signer.role,
        roleLabel: AgreementService.ROLE_LABELS[signer.role] || signer.role,
        email: signer.email, phone: signer.phone, hint: signer.id_number_hint || '',
        status: signer.status, signedAt: signer.signed_at,
        userId: signer.user_id || null,
      },
      document: {
        ref: agreement.ref, title: agreement.title, kind: agreement.kind,
        kindLabel: AgreementService.kindLabel(agreement.kind), status: agreement.status,
        propertyName: agreement.property_name || '', propertyAddress: agreement.property_address || '',
        pageCount: agreement.page_count,
        rent: agreement.rent_zar ? PdfDesk.money(agreement.rent_zar) : '',
        deposit: agreement.deposit_zar ? PdfDesk.money(agreement.deposit_zar) : '',
        startsOn: AgreementService.#nice(agreement.starts_on),
        endsOn: AgreementService.#nice(agreement.ends_on),
        expiresAt: AgreementService.#day(agreement.expires_at),
        offerNote: agreement.offer_note || '', inOrder: !!agreement.in_order,
        hostName: await this.#ownerName(agreement),
      },
      queue: parties.map((s) => ({
        position: s.position, name: s.full_name,
        roleLabel: AgreementService.ROLE_LABELS[s.role] || s.role,
        status: s.status, mine: Number(s.id) === Number(signer.id),
      })),
      fields: fields.map((f) => ({
        id: f.id, page: f.page, kind: f.kind, label: f.label, required: f.required,
        x: f.x, y: f.y, w: f.w, h: f.h, fontSize: f.font_size,
        preset: this.presetText(agreement, signer, f, parties),
        value: f.value || '',
        locked: f.kind !== 'signature' && f.kind !== 'initials' && !!f.preset,
      })),
      needsMark: fields.some((f) => f.kind === 'signature' || f.kind === 'initials'),
      consent: AgreementService.consentText(agreement, signer),
      code: this.#codeState(signer),
      pages: agreement.pages || [],
      finalAvailable: agreement.status === 'completed' && !!agreement.final_key,
    };
    if (stage === 'sign' && signer.status === 'pending') {
      await this.repo.updateSigner(agreement.id, signer.id, { status: 'viewed', viewedAt: new Date(), ...AgreementService.#netDb(req) });
      await this.repo.log({
        agreementId: agreement.id, signerId: signer.id, kind: 'viewed', detail: {},
        ...AgreementService.#net(req),
      });
    }
    return view;
  }

  /**
   * Issue the second factor. Only a member can be sent one, because only a member has an address the
   * notification engine is allowed to write to (its recipient is a foreign key into `account.users`), and the
   * address it writes to is the one on their own account — never the tenant address the host typed, which would
   * otherwise be remembered against the wrong person.
   */
  async requestCode(token, req = null, channel = 'email') {
    const clean = AgreementService.#token(token);
    const signer = await this.#byToken(clean);
    const agreement = await this.repo.findRaw(signer.agreement_id);
    AgreementService.#openForSigning(agreement, signer);
    if (!signer.user_id) {
      throw HttpError.badRequest('link_only',
        'This request went to somebody without an AccoFinder account, so no code can be sent. Confirm the ID or passport number recorded when you were added.');
    }
    let via = channel === 'sms' ? 'sms' : 'email';
    if (via === 'email' && !signer.email) via = 'sms';
    if (via === 'sms' && !signer.phone) via = 'email';
    const code = String(crypto.randomInt(100000, 1000000));
    await this.repo.setCode(agreement.id, signer.id, {
      codeHash: AgreementService.digest(`${clean}:${code}`),
      ttlMs: this.config.signingCodeTtlMs,
    });
    const sent = this.notify
      ? await this.notify.send({
        recipient: signer.user_id, kind: 'agreement.code',
        vars: { code, minutes: Math.round(this.config.signingCodeTtlMs / 60000) },
        link: this.signUrl(clean),
        channels: [via],
        owner: agreement.owner_user_id,
        email: signer.email || '', phone: signer.phone || '',
      })
      : { ok: false, problem: 'the notification engine is not reachable' };
    /* A 201 is not a delivery. notify answers which channels actually carried the message, and a member whose own
       account has no usable address used to produce `sent: true` here while the code went nowhere — the signer
       waited for an email that would never arrive, on a page that offers no other way in. So the channel answer
       is what decides, and the other recorded contact detail gets asked before the ceremony says no. */
    let carried = !!sent.ok && AgreementService.#reached(sent, via);
    let other = '';
    if (!carried && sent.channels) {
      other = via === 'email' && signer.phone ? 'sms' : (via === 'sms' && signer.email ? 'email' : '');
      if (other) {
        const again = await this.notify.send({
          recipient: signer.user_id, kind: 'agreement.code',
          vars: { code, minutes: Math.round(this.config.signingCodeTtlMs / 60000) },
          link: this.signUrl(clean), channels: [other], owner: agreement.owner_user_id,
          email: signer.email || '', phone: signer.phone || '',
        });
        carried = !!again.ok && AgreementService.#reached(again, other);
        if (carried) via = other;
      }
    }
    await this.repo.log({
      agreementId: agreement.id, signerId: signer.id, kind: 'code_sent',
      detail: {
        channel: via, delivered: carried,
        problem: carried ? '' : (sent.problem || `notify did not use ${via}`),
        fell_back_to: carried && other ? other : '',
      },
      ...AgreementService.#net(req),
    });
    if (!carried) {
      await this.repo.clearCode(agreement.id, signer.id);
      throw HttpError.badGateway(`The code could not be sent to ${signer.email || signer.phone || 'you'}`
        + ` (${sent.problem || 'no channel reached that address'}). Ask the host to confirm your contact detail,`
        + ' or use the ID or passport number recorded when you were added.');
    }
    return {
      sent: true, channel: via,
      expiresAt: new Date(Date.now() + this.config.signingCodeTtlMs),
      minutes: Math.round(this.config.signingCodeTtlMs / 60000),
      resendAfterMs: this.config.signingCodeResendMs,
    };
  }

  /**
   * Prove the person holding the link is the person the host named. A code is single-use and lives ten minutes;
   * an identity number is repeatable until it is wrong too often, at which point the link is burned rather than
   * locked — a closed link cannot be probed again, and the host can always issue a new one.
   *
   * Success stamps `unlocked_at`, which is what `sign()` requires and consumes. Nothing here returns a claim the
   * browser can carry: the grant lives on the row.
   */
  async verifyFactor(token, { code = '', idNumber = '' } = {}, req = null) {
    const clean = AgreementService.#token(token);
    const signer = await this.#byToken(clean);
    const agreement = await this.repo.findRaw(signer.agreement_id);
    AgreementService.#openForSigning(agreement, signer);
    const secrets = await this.repo.signerSecrets(signer.id);
    const kind = this.#factor(signer);

    if (kind === 'code') {
      const digits = String(code || '').replace(/\D/g, '');
      if (digits.length !== 6) throw HttpError.badRequest('bad_code', 'Enter the 6-digit code');
      if (!secrets.code_hash) throw HttpError.badRequest('no_code', 'Ask for a code first — none is live for this signing');
      if (secrets.code_expires_at && new Date(secrets.code_expires_at) < new Date()) {
        await this.repo.clearCode(agreement.id, signer.id);
        throw HttpError.badRequest('code_expired', 'That code has expired. Ask for a new one.');
      }
      if (Number(secrets.code_attempts) >= this.config.signingCodeMaxAttempts) {
        await this.repo.clearCode(agreement.id, signer.id);
        throw new HttpError(429, 'too_many_attempts', 'Too many wrong codes. Ask for a new one.');
      }
      if (AgreementService.digest(`${clean}:${digits}`) !== secrets.code_hash) {
        await this.repo.bumpCodeAttempts(agreement.id, signer.id);
        await this.repo.log({
          agreementId: agreement.id, signerId: signer.id, kind: 'code_failed',
          detail: { attempt: Number(secrets.code_attempts) + 1 }, ...AgreementService.#net(req),
        });
        throw HttpError.badRequest('bad_code', 'That code is not right');
      }
      await this.repo.clearCode(agreement.id, signer.id);
      await this.repo.updateSigner(agreement.id, signer.id, { unlockedAt: new Date() });
      await this.repo.log({
        agreementId: agreement.id, signerId: signer.id, kind: 'verified', detail: { factor: 'code' },
        ...AgreementService.#net(req),
      });
      return { verified: true, factor: 'code', minutes: Math.round(AgreementService.UNLOCK_MS / 60000) };
    }

    if (kind === 'identity') {
      const raw = String(idNumber || '').trim();
      if (raw.length < 6) throw HttpError.badRequest('bad_identity', 'Enter the ID or passport number exactly as the host recorded it');
      let key = '';
      try {
        key = AgreementService.#idKey(raw);
      } catch (err) {
        key = '';
      }
      if (key && AgreementService.digest(key) === secrets.id_number_hash) {
        await this.repo.updateSigner(agreement.id, signer.id, { unlockedAt: new Date() });
        await this.repo.log({
          agreementId: agreement.id, signerId: signer.id, kind: 'verified', detail: { factor: 'identity' },
          ...AgreementService.#net(req),
        });
        return { verified: true, factor: 'identity', minutes: Math.round(AgreementService.UNLOCK_MS / 60000) };
      }
      await this.repo.bumpCodeAttempts(agreement.id, signer.id);
      await this.repo.log({
        agreementId: agreement.id, signerId: signer.id, kind: 'identity_failed',
        detail: { attempt: Number(secrets.code_attempts) + 1 }, ...AgreementService.#net(req),
      });
      if (Number(secrets.code_attempts) + 1 >= this.config.signingCodeMaxAttempts) {
        // Burn the credential rather than lock the row: a link that cannot be opened is a link that cannot be
        // probed, and the host issuing a new one is a two-minute errand rather than a support ticket.
        await this.repo.rotateToken(agreement.id, signer.id, AgreementService.digest(crypto.randomBytes(24).toString('hex')));
        await this.repo.log({
          agreementId: agreement.id, signerId: signer.id, kind: 'link_blocked',
          detail: { reason: 'identity attempts exhausted' }, ...AgreementService.#net(req),
        });
        throw HttpError.forbidden('Too many wrong answers. This link has been closed; ask the host to send you a new one.');
      }
      throw HttpError.badRequest('bad_identity', 'That does not match the number the host recorded');
    }

    // A party the host added with no account and no recorded number: the link is the only factor there is.
    await this.repo.updateSigner(agreement.id, signer.id, { unlockedAt: new Date() });
    await this.repo.log({
      agreementId: agreement.id, signerId: signer.id, kind: 'verified', detail: { factor: 'link' },
      ...AgreementService.#net(req),
    });
    return { verified: true, factor: 'link', minutes: Math.round(AgreementService.UNLOCK_MS / 60000) };
  }

  /**
   * The mark itself. Values arrive as `{fieldId: text}` for the fields this party was asked to fill, plus one
   * signature — a drawn PNG or their typed name — that is drawn at every signature and initials box for them.
   */
  async sign(token, payload = {}, req = null) {
    const clean = AgreementService.#token(token);
    const signer = await this.#byToken(clean);
    const agreement = await this.repo.findRaw(signer.agreement_id);
    AgreementService.#openForSigning(agreement, signer);
    const parties = await this.repo.listSigners(agreement.id);
    const live = parties.filter((s) => s.status !== 'revoked');
    const factor = this.#factor(signer);
    if (!AgreementService.#unlocked(signer)) {
      throw HttpError.unauthorized(factor === 'code'
        ? 'Enter the code we sent you before signing'
        : (factor === 'identity' ? 'Confirm your ID or passport number before signing' : 'Confirm the link before signing'));
    }
    if (agreement.in_order) {
      const waiting = live
        .filter((s) => Number(s.position) < Number(signer.position) && s.status !== 'signed')
        .sort((a, b) => a.position - b.position)[0];
      if (waiting) {
        throw HttpError.conflict('not_your_turn',
          `${waiting.full_name} is asked to sign before you (number ${waiting.position}). You can sign once they have.`);
      }
    }

    const fields = await this.repo.listFieldsForSigner(agreement.id, signer.id);
    const answers = payload.fields && typeof payload.fields === 'object' ? payload.fields : {};
    for (const field of fields) {
      if (field.kind === 'signature' || field.kind === 'initials') continue;
      const given = String(answers[field.id] == null ? '' : answers[field.id]).trim();
      const resolved = field.preset ? this.presetText(agreement, signer, field, parties) : given;
      /* A date box is the one field this desk promises to fill itself — "the day they sign" — and `#answer` below
         already spells an empty answer as today. The guard used to run first, so a required date (which is what the
         click-to-place default creates) came back as `missing_answer` and a signer with an empty date input could
         not sign at all; the shadow desk hit it on 2026-12-21 with the date box the lease template asks for. An
         empty date is therefore allowed through and stamped by the server, exactly as the field help says. */
      const serverFills = field.kind === 'date' && !given;
      if (!resolved && field.required && !serverFills) {
        throw HttpError.badRequest('missing_answer', `Answer "${field.label || field.kind}" before signing`);
      }
      await this.repo.setFieldValue(agreement.id, field.id, {
        value: AgreementService.#answer(field, resolved), stamped: true,
      });
    }

    const kind = payload.signatureKind === 'typed' ? 'typed' : (payload.signatureKind === 'drawn' ? 'drawn' : '');
    let signatureKey = null;
    let digest = '';
    if (kind === 'drawn') {
      const png = AgreementService.#png(payload.signature);
      const stored = await this.files.putPng({
        buffer: png, ownerId: agreement.owner_user_id, agreementId: agreement.id, label: `signature-${signer.id}`,
      });
      signatureKey = stored.key;
      digest = stored.sha256;
    } else if (kind === 'typed') {
      const typed = String(payload.typedName || '').trim().replace(/\s+/g, ' ').slice(0, 120);
      if (typed.toLowerCase() !== signer.full_name.toLowerCase()) {
        throw HttpError.badRequest('name_mismatch', `Type your full name exactly as the host recorded it: ${signer.full_name}`);
      }
      digest = AgreementService.digest(`typed:${typed}`);
    } else {
      throw HttpError.badRequest('no_signature', 'Draw your signature or type your name');
    }

    const consent = AgreementService.consentText(agreement, signer);
    await this.repo.updateSigner(agreement.id, signer.id, {
      status: 'signed', signatureKind: kind, signatureKey, consentText: consent,
      signedAt: new Date(), unlockedAt: null, ...AgreementService.#netDb(req),
    });
    await this.repo.clearCode(agreement.id, signer.id);
    await this.repo.log({
      agreementId: agreement.id, signerId: signer.id, kind: 'signed',
      detail: {
        position: signer.position, signature_kind: kind, signature_sha256: digest, factor,
        fields: fields.length, consent: consent.slice(0, 240),
      },
      ...AgreementService.#net(req),
    });
    const counts = await this.repo.recount(agreement.id);
    const remaining = Math.max(0, Number(counts.signers) - Number(counts.signed));

    await this.#tellHostProgress(agreement, signer, remaining, req);
    if (remaining <= 0) {
      const done = await this.#complete(agreement, live, req);
      return { ok: true, completed: true, remaining: 0, ref: done.ref };
    }
    return { ok: true, completed: false, remaining };
  }

  async decline(token, reason = '', req = null) {
    const clean = AgreementService.#token(token);
    const signer = await this.#byToken(clean);
    const agreement = await this.repo.findRaw(signer.agreement_id);
    if (agreement.status !== 'sent') throw HttpError.conflict('not_open', 'This request is not open for an answer');
    if (signer.status === 'signed') throw HttpError.conflict('already_signed', 'You have already signed this document');
    const note = String(reason || '').trim().slice(0, 500);
    await this.repo.updateSigner(agreement.id, signer.id, { status: 'declined', unlockedAt: null, ...AgreementService.#netDb(req) });
    await this.repo.recount(agreement.id);
    await this.repo.log({
      agreementId: agreement.id, signerId: signer.id, kind: 'declined',
      detail: { reason: note }, ...AgreementService.#net(req),
    });
    if (this.notify) {
      await this.notify.send({
        recipient: agreement.owner_user_id, kind: 'agreement.progress',
        vars: { title: agreement.title, signer_name: signer.full_name, position: signer.position, remaining: '' },
        body: `${signer.full_name} declined to sign ${agreement.title}${note ? `: ${note}` : ''}.`,
        link: `${this.deskBase()}/agreements/${agreement.id}`,
        channels: ['inapp', 'email'], owner: agreement.owner_user_id,
      });
    }
    return { ok: true };
  }

  /** The waiting / done view: who has signed, who has not, and the copy once it is executed. */
  async status(token) {
    const clean = AgreementService.#token(token);
    const signer = await this.#byToken(clean);
    const agreement = await this.repo.findRaw(signer.agreement_id);
    const parties = await this.repo.listSigners(agreement.id);
    return {
      stage: this.#stage(agreement, signer),
      document: {
        ref: agreement.ref, title: agreement.title, status: agreement.status,
        statusLabel: AgreementService.STATUS_LABELS[agreement.status] || agreement.status,
        kindLabel: AgreementService.kindLabel(agreement.kind),
        propertyName: agreement.property_name || '',
        expiresAt: AgreementService.#day(agreement.expires_at),
        hostName: await this.#ownerName(agreement),
      },
      me: {
        id: signer.id, name: signer.full_name, position: signer.position, status: signer.status,
        signedAt: signer.signed_at, roleLabel: AgreementService.ROLE_LABELS[signer.role] || signer.role,
      },
      parties: parties.filter((s) => s.status !== 'revoked').map((s) => ({
        position: s.position, name: s.full_name, status: s.status, signedAt: s.signed_at,
        roleLabel: AgreementService.ROLE_LABELS[s.role] || s.role,
        mine: Number(s.id) === Number(signer.id),
      })),
      executed: agreement.status === 'completed' && !!agreement.final_key,
      certificate: agreement.status === 'completed' ? (agreement.certificate || null) : null,
    };
  }

  /* ============================================================ the copy link */

  /**
   * Mint the read-only credential for the executed document. It is issued once, at completion, and it opens the
   * signed PDF and its certificate and nothing else — which is what lets a party keep their copy link without
   * it being a way back into the ceremony.
   */
  async ensureCopyToken(agreementId) {
    const agreement = await this.repo.findRaw(agreementId);
    if (!agreement || agreement.status !== 'completed') return '';
    if (agreement.copy_token_hash) return '';
    const token = crypto.randomBytes(24).toString('hex');
    await this.repo.setCopyToken(agreement.id, AgreementService.digest(token));
    return token;
  }

  copyUrl(token) {
    return `${this.deskBase()}/copy/${token}`;
  }

  /**
   * Hand the host a copy link for an executed document — the desk's way of answering "send me my copy" without an
   * account for the tenant.
   *
   * Each call replaces the stored digest, so the link printed last time stops working. That is the same trade the
   * signing link makes (`rotateLink`), and for the same reason: a read-only link to somebody's signed lease is still
   * a link to their signed lease, and a desk that could print it on demand would be a desk whose forwarded screenshot
   * never dies. It is therefore a deliberate write, logged, and the URL is returned exactly once.
   */
  async issueCopyLink({ scope, user, agreementId, req = null }) {
    const agreement = await this.#guard(scope, agreementId);
    if (agreement.status !== 'completed' || !agreement.final_key) {
      throw HttpError.conflict('not_executed', 'A copy link opens the signed document, so there is nothing to copy yet');
    }
    const token = crypto.randomBytes(24).toString('hex');
    await this.repo.setCopyToken(agreement.id, AgreementService.digest(token));
    await this.repo.log({
      agreementId: agreement.id, actorUserId: Number(user.id), kind: 'copy_issued',
      detail: { replaced: !!agreement.copy_token_hash }, ...AgreementService.#net(req),
    });
    return { url: this.copyUrl(token), first: !agreement.copy_token_hash };
  }

  /** The read-only copy page payload. */
  async copy(token) {
    const clean = AgreementService.#token(token);
    const agreement = await this.repo.findByCopyToken(AgreementService.digest(clean));
    if (!agreement) throw HttpError.notFound('signed document');
    const parties = await this.repo.listSigners(agreement.id);
    return {
      agreement,
      parties: parties.filter((s) => s.status !== 'revoked').map((s) => ({
        position: s.position, name: s.full_name, role: s.role,
        roleLabel: AgreementService.ROLE_LABELS[s.role] || s.role,
        status: s.status, signedAt: s.signed_at,
      })),
      certificate: agreement.certificate || null,
      verifyCode: (agreement.certificate && agreement.certificate.verifyCode)
        || AgreementService.verifyCode(agreement.final_sha256),
    };
  }

  async copyBytes(token) {
    const clean = AgreementService.#token(token);
    const agreement = await this.repo.findByCopyToken(AgreementService.digest(clean));
    if (!agreement) throw HttpError.notFound('signed document');
    return this.#final(agreement);
  }

  /**
   * The public certificate check, as an instance call so a controller reaches a service rather than a repository.
   * `lookupVerify` is the same question asked of a repo it is handed; this is the door the `/verify` page walks.
   */
  verify(code) {
    return AgreementService.lookupVerify(this.repo, code);
  }

  /** A stranger asking "is this certificate real?" gets one line, and no document. */
  static async lookupVerify(repo, code) {
    const needle = String(code || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
    if (needle.length < 6) throw HttpError.badRequest('bad_code', 'Enter the verification code from the certificate page');
    const row = await repo.db.one(
      `SELECT id, ref, title, status, completed_at, final_sha256, certificate FROM signing.agreement
        WHERE status = 'completed' AND (upper(coalesce(certificate->>'verifyCode','')) = $1 OR upper(final_sha256) LIKE $2)
        ORDER BY id DESC LIMIT 1`,
      [needle, `${needle}%`],
    );
    if (!row) return { found: false };
    return {
      found: true, ref: row.ref, title: row.title, completedAt: AgreementService.#day(row.completed_at),
      sha256: row.final_sha256,
    };
  }

  /* ==================================================================== bytes */

  /** The unsigned paper, for the desk's page images. Never offered as a download: it binds nobody. */
  async sourceBytes({ scope, agreementId }) {
    const agreement = await this.#guard(scope, agreementId);
    if (!agreement.source_key) throw HttpError.notFound('document');
    return {
      buffer: await this.files.read(agreement.source_key),
      name: agreement.source_name || `${agreement.ref}.pdf`,
    };
  }

  /** The same bytes for the ceremony — read-only, because an unfilled copy is not useful and an editable one is dangerous. */
  async sourceBytesForToken(token) {
    const clean = AgreementService.#token(token);
    const signer = await this.#byToken(clean);
    const agreement = await this.repo.findRaw(signer.agreement_id);
    if (!agreement.source_key) throw HttpError.notFound('document');
    return {
      buffer: await this.files.read(agreement.source_key),
      name: agreement.source_name || `${agreement.ref}.pdf`,
    };
  }

  /** The executed document: signed paper plus certificate page. */
  async finalBytes({ scope, agreementId }) {
    const agreement = await this.#guard(scope, agreementId);
    return this.#final(agreement);
  }

  async finalBytesForToken(token) {
    const clean = AgreementService.#token(token);
    const signer = await this.#byToken(clean);
    const agreement = await this.repo.findRaw(signer.agreement_id);
    return this.#final(agreement);
  }

  async events({ scope, agreementId }) {
    const agreement = await this.#guard(scope, agreementId);
    const rows = await this.repo.events(agreement.id);
    const names = new Map((await this.repo.listSigners(agreement.id)).map((s) => [Number(s.id), s.full_name]));
    return rows.map((ev) => ({
      ...ev,
      signer_name: ev.signer_id ? (names.get(Number(ev.signer_id)) || 'a party') : null,
      kind_label: AgreementService.EVENT_LABELS[ev.kind] || ev.kind.replace(/_/g, ' '),
    }));
  }

  static EVENT_LABELS = {
    created: 'Draft opened', source_attached: 'Document attached', template_rendered: 'AccoFinder lease generated',
    edited: 'Details changed', signer_added: 'Party added', signer_edited: 'Party changed',
    signer_removed: 'Party removed', order_changed: 'Signing order changed', fields_autoplaced: 'Fields placed',
    field_placed: 'Field placed', field_removed: 'Field removed', field_moved: 'Field moved', fields_cleared: 'Fields cleared',
    sent: 'Sent for signing', invited: 'Signing link issued', reminded: 'Chase sent', link_rotated: 'New link issued',
    copy_issued: 'Copy link issued',
    code_sent: 'Code sent', code_failed: 'Wrong code entered', identity_failed: 'Wrong identity number entered',
    link_blocked: 'Link closed after failed attempts', verified: 'Identity confirmed', viewed: 'Document opened',
    signed: 'Signed', declined: 'Declined to sign', completed: 'Fully signed', voided: 'Voided',
    expired: 'Expired unanswered', discarded: 'Draft deleted',
  };

  deskBase() {
    return String(this.config.selfUrl || this.config.publicUrl || '').replace(/\/+$/, '');
  }

  signUrl(token) {
    return `${this.deskBase()}/sign/${token}`;
  }

  /* =================================================================== helpers */

  static digest(value) {
    return crypto.createHash('sha256').update(String(value)).digest('hex');
  }

  /**
   * Did this notice actually travel on the channel the ceremony is about to depend on?
   *
   * `channels: null` is the answer an older notify gives (it never reported effective channels), and the honest
   * reading of silence is the transport's own `ok` — inventing a failure here would lock every signer out of a
   * desk that talks to a notify that has not been redeployed yet.
   */
  static #reached(sent, channel) {
    if (!sent || !sent.ok) return false;
    if (sent.channels === undefined || sent.channels === null) return true;
    return sent.channels.includes(channel);
  }

  static kindLabel(kind) {
    return {
      lease: 'residential lease', additional_terms: 'additional terms', condition_report: 'condition report',
      mandate: 'mandate', guarantee: 'guarantee', other: 'agreement',
    }[kind] || 'agreement';
  }

  /**
   * The sentence under the mark. It is stored verbatim against the signer, in the words it had that day, so a
   * signature stays readable against the consent that stood underneath it when the wording changes next year.
   */
  static consentText(agreement, signer) {
    const who = AgreementService.ROLE_LABELS[signer.role] || 'party';
    const what = agreement.kind === 'lease' ? 'this lease' : `this ${AgreementService.kindLabel(agreement.kind)}`;
    return `I have read ${what} in full, I accept its terms, and I intend this mark to be my signature`
      + ` under the Electronic Communications and Transactions Act 25 of 2002. I am signing as the ${who}.`;
  }

  static progress(agreement) {
    const done = Number(agreement.signed_count) || 0;
    const total = Number(agreement.signer_count) || 0;
    return { done, total, label: total ? `${done} of ${total} signed` : 'no parties yet' };
  }

  /** 8 characters a person can read out over the phone, taken from the signed document's own digest. */
  static verifyCode(digest) {
    const hex = String(digest || '').replace(/[^0-9a-f]/gi, '').padEnd(10, '0').slice(0, 10);
    const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    let out = '';
    for (let i = 0; i < 8; i += 1) {
      const word = Number.parseInt(hex.slice((i % 3) * 3, ((i % 3) * 3) + 4), 16) || 0;
      out += alphabet[(word + i * 11) % alphabet.length];
    }
    return `${out.slice(0, 4)}-${out.slice(4)}`;
  }

  async #guard(scope, id) {
    this.#desk(scope);
    const row = await this.repo.find(id, AgreementService.ownerIds(scope), { createdBy: this.creatorFilter(scope) });
    if (!row) throw HttpError.notFound('agreement');
    return row;
  }

  async #signer(agreementId, signerId) {
    const row = await this.repo.signer(agreementId, signerId);
    if (!row) throw HttpError.notFound('signer');
    return row;
  }

  async #byToken(clean) {
    const signer = await this.repo.signerByToken(AgreementService.digest(clean));
    if (!signer) throw HttpError.notFound('signing request');
    if (signer.status === 'revoked') throw HttpError.forbidden('The host withdrew this request');
    return signer;
  }

  #factor(signer) {
    if (signer.user_id && (signer.email || signer.phone)) return 'code';
    if (signer.has_id_check || signer.id_number_hash) return 'identity';
    if (signer.user_id) return 'code';
    return 'link';
  }

  #stage(agreement, signer) {
    if (agreement.status === 'completed') return signer.status === 'signed' ? 'done' : 'completed_unsigned';
    if (agreement.status === 'void') return 'void';
    if (agreement.status === 'expired') return 'expired';
    if (signer.status === 'signed') return 'signed';
    if (signer.status === 'declined') return 'declined';
    if (agreement.status !== 'sent') return 'not_open';
    if (agreement.expires_at && new Date(agreement.expires_at) < new Date()) return 'expired';
    return 'sign';
  }

  #codeState(signer) {
    const factor = this.#factor(signer);
    if (factor !== 'code') {
      return { needed: factor === 'identity' ? 'identity' : 'link', hint: signer.id_number_hint || '' };
    }
    const live = !!signer.code_expires_at && new Date(signer.code_expires_at) > new Date();
    return {
      needed: 'code',
      issued: live,
      email: signer.email ? AgreementService.#maskEmail(signer.email) : '',
      phone: signer.phone ? AgreementService.#maskPhone(signer.phone) : '',
      expiresAt: live ? new Date(signer.code_expires_at).toISOString() : '',
      attemptsLeft: Math.max(0, this.config.signingCodeMaxAttempts - Number(signer.code_attempts || 0)),
      resendAfterMs: live
        ? Math.max(0, new Date(signer.code_sent_at).getTime() + this.config.signingCodeResendMs - Date.now())
        : 0,
    };
  }

  /** The facts every fill-in, the template and the certificate read from, assembled in one place. */
  #facts(agreement, signers = []) {
    const tenants = signers.filter((s) => s.role === 'tenant' || s.role === 'co_tenant');
    const hosts = signers.filter((s) => s.role === 'host' || s.role === 'agency' || s.role === 'landlord_agent');
    return {
      ref: agreement.ref,
      title: agreement.title,
      kind: agreement.kind,
      property: { name: agreement.property_name || '', address: agreement.property_address || '' },
      rentZar: agreement.rent_zar ? Number(agreement.rent_zar) : null,
      depositZar: agreement.deposit_zar ? Number(agreement.deposit_zar) : null,
      startsOn: AgreementService.#day(agreement.starts_on),
      endsOn: AgreementService.#day(agreement.ends_on),
      offerNote: agreement.offer_note || '',
      tenant: tenants[0]
        ? { name: tenants[0].full_name, email: tenants[0].email || '', phone: tenants[0].phone || '', idHint: tenants[0].id_number_hint || '' }
        : null,
      coTenants: tenants.slice(1).map((s) => s.full_name),
      landlord: hosts[0]
        ? { name: hosts[0].full_name, email: hosts[0].email || '', phone: hosts[0].phone || '' }
        : null,
      hostName: agreement.host_name || '',
      supportEmail: this.config.signingSupportEmail,
    };
  }

  /** The text a field's preset stands for: a token resolved, or a literal passed through. */
  presetText(agreement, signer, field, parties = []) {
    const raw = String(field.preset || '');
    if (!raw) return String(field.value || '');
    if (!raw.startsWith('{{')) return raw;
    const key = raw.slice(2, -2).trim();
    const others = parties.length ? parties : (signer ? [signer] : []);
    const facts = this.#facts(agreement, others);
    const table = {
      signer_name: signer ? signer.full_name : '',
      signer_email: signer ? signer.email : '',
      signer_phone: signer ? signer.phone : '',
      signer_role: signer ? (AgreementService.ROLE_LABELS[signer.role] || signer.role) : '',
      property_name: facts.property.name,
      property_address: facts.property.address,
      rent: facts.rentZar ? PdfDesk.money(facts.rentZar) : '',
      deposit: facts.depositZar ? PdfDesk.money(facts.depositZar) : '',
      starts_on: facts.startsOn ? AgreementService.#nice(facts.startsOn) : '',
      ends_on: facts.endsOn ? AgreementService.#nice(facts.endsOn) : '',
      today: AgreementService.#nice(new Date()),
      ref: agreement.ref,
      host_name: facts.landlord ? facts.landlord.name : facts.hostName,
      tenant_name: facts.tenant ? facts.tenant.name : '',
    };
    return Object.prototype.hasOwnProperty.call(table, key) ? (table[key] || '') : '';
  }

  /**
   * Replace every token with the text it stood for, once, at send. After this a preset is a fact about the paper
   * rather than a pointer into a row that can still change — which is the whole reason a preset is frozen here
   * and a commercial fact stays editable.
   */
  async #freezePresets(agreement, signers, fields) {
    const byId = new Map(signers.map((s) => [Number(s.id), s]));
    let frozen = 0;
    for (const field of fields) {
      if (!String(field.preset || '').startsWith('{{')) continue;
      const text = this.presetText(agreement, byId.get(Number(field.signer_id)), field, signers);
      await this.repo.setFieldPreset(agreement.id, field.id, text);
      field.preset = text;
      frozen += 1;
    }
    return frozen;
  }

  /**
   * Turn the host's note into one ordinary field. It gets a box at the foot of the last page which the host can
   * move before sending, and from then on it behaves like any other fill-in: visible in the ceremony, stamped
   * once, frozen forever. That is what makes it part of the document rather than a remark beside it.
   */
  async #ensureNoteField(agreement, signers, fields, user, req) {
    const literal = String(agreement.offer_note || '').trim().slice(0, AgreementService.NOTE_MAX);
    if (!literal) return fields;
    if (fields.some((f) => String(f.preset || '').trim() === literal)) return fields;
    const last = (agreement.pages || [])[Math.max(0, (agreement.pages || []).length - 1)] || { page: 1 };
    const anchor = fields.filter((f) => Number(f.page) === Number(last.page)).sort((a, b) => b.y - a.y)[0];
    const y = Math.min(0.965, (anchor ? anchor.y + anchor.h + 0.012 : 0.9));
    const created = await this.repo.addField({
      agreementId: agreement.id, signerId: signers[0].id, page: last.page, kind: 'text',
      label: 'Additional terms from the host', x: 0.07, y, w: 0.86, h: 0.03,
      required: false, preset: literal, fontSize: 9,
    });
    await this.repo.log({
      agreementId: agreement.id, actorUserId: Number(user.id), kind: 'note_field_added',
      detail: { page: last.page, y }, ...AgreementService.#net(req),
    });
    return this.repo.listFields(agreement.id);
  }

  /**
   * Build the executed document. The digest the certificate prints is taken from the stamped body *before* any
   * page is appended, so a reader can reproduce it by deleting the pages this function adds afterwards. After
   * `setFinal` nothing may write bytes: an appended page is part of the record, and a record you can edit is a
   * draft.
   */
  async #complete(agreement, liveSigners, req = null) {
    const signers = liveSigners || (await this.repo.listSigners(agreement.id)).filter((s) => s.status !== 'revoked');
    const fields = await this.repo.listFields(agreement.id);
    const byId = new Map(signers.map((s) => [Number(s.id), s]));
    const events = await this.repo.events(agreement.id, 400);
    const signedEvent = new Map();
    for (const ev of events) {
      if (ev.kind === 'signed' && ev.signer_id && !signedEvent.has(Number(ev.signer_id))) signedEvent.set(Number(ev.signer_id), ev);
    }

    const source = await this.files.read(agreement.source_key);
    const marks = [];
    for (const field of fields) {
      const signer = byId.get(Number(field.signer_id));
      if (!signer) continue;
      const base = { page: field.page, x: field.x, y: field.y, w: field.w, h: field.h, size: field.font_size };
      if (field.kind === 'signature' || field.kind === 'initials') {
        let image = null;
        if (signer.signature_key) {
          try {
            image = await this.files.read(signer.signature_key);
          } catch (err) {
            this.logger.warn(`signing ${agreement.ref}: ${signer.full_name}'s mark could not be read (${err.message})`);
          }
        }
        marks.push({
          ...base, kind: field.kind, image,
          text: image ? '' : signer.full_name,
          label: signer.full_name,
          caption: `${signer.full_name} · ${AgreementService.#day(signer.signed_at)}`,
        });
        continue;
      }
      if (field.kind === 'checkbox') {
        marks.push({
          ...base, kind: 'checkbox', checked: field.value === 'true',
          label: field.label, caption: field.label || '',
        });
        continue;
      }
      const text = field.value || this.presetText(agreement, signer, field, signers);
      if (!text) continue;
      marks.push({
        ...base, kind: 'text', text, label: field.label,
        caption: field.label || '', bold: false,
      });
    }

    const stamped = await this.pdf.stamp({ source, marks, pages: agreement.pages || [] });
    const certificate = await this.#certificate(agreement, signers, signedEvent, stamped.sha256);
    const withCert = await this.pdf.appendCertificate({ bytes: stamped.bytes, certificate });
    const stored = await this.files.put({
      buffer: withCert.bytes, ownerId: agreement.owner_user_id, agreementId: agreement.id, label: 'signed',
    });
    await this.repo.setFinal(agreement.id, { finalKey: stored.key, finalSha256: stored.sha256, certificate });
    await this.repo.db.exec(
      `UPDATE signing.agreement
          SET status = 'completed', completed_at = COALESCE(completed_at, now()), updated_at = now()
        WHERE id = $1 AND signed_count >= signer_count AND signer_count > 0`,
      [agreement.id],
    );
    await this.repo.log({
      agreementId: agreement.id, kind: 'completed',
      detail: {
        marks_drawn: stamped.drawn, marks_skipped: stamped.skipped,
        body_sha256: stamped.sha256, file_sha256: stored.sha256, pages: withCert.pages,
      },
      ...AgreementService.#net(req),
    });
    for (const line of stamped.skipped || []) this.logger.warn(`signing ${agreement.ref}: ${line}`);

    const copyToken = await this.ensureCopyToken(agreement.id);
    const copyLink = copyToken ? this.copyUrl(copyToken) : '';
    if (this.notify) {
      for (const signer of signers) {
        if (!signer.user_id) continue;
        await this.notify.send({
          recipient: signer.user_id, kind: 'agreement.executed',
          vars: { title: agreement.title, reference: agreement.ref },
          link: copyLink || `${this.deskBase()}/sign`, channels: ['inapp', 'email'], owner: agreement.owner_user_id,
        });
      }
      await this.notify.send({
        recipient: agreement.owner_user_id, kind: 'agreement.executed',
        vars: { title: agreement.title, reference: agreement.ref },
        link: `${this.deskBase()}/agreements/${agreement.id}`,
        channels: ['inapp', 'email'], owner: agreement.owner_user_id,
      });
    }
    return this.repo.findRaw(agreement.id);
  }

  /**
   * The certificate object — assembled from the row and the event trail rather than from the PDF. That is why the
   * desk can answer "when did the tenant sign" without opening a file, and why the page in the document and the
   * record on screen cannot drift apart: they are the same object rendered two ways.
   */
  async #certificate(agreement, signers, signedEvents, docDigest) {
    const rows = [];
    for (const signer of signers) {
      const event = signedEvents.get(Number(signer.id));
      const detail = (event && event.detail) || {};
      rows.push({
        position: signer.position,
        name: signer.full_name,
        roleLabel: AgreementService.ROLE_LABELS[signer.role] || signer.role,
        statusLine: signer.signed_at
          ? `Signed at ${PdfDesk.stampTime(signer.signed_at)}`
          : `Did not sign (closed as ${signer.status})`,
        contact: [signer.email, signer.phone].filter(Boolean).join(' · ') || 'none recorded',
        consent: signer.consent_text || AgreementService.consentText(agreement, signer),
        identity: signer.user_id
          ? `AccoFinder member, confirmed by a code sent to their own recorded contact details`
          : (signer.id_number_hint
            ? `Identity number on record ending ${signer.id_number_hint}, confirmed on the signing page`
            : 'Confirmed by the signing link alone'),
        network: `${signer.ip_class || 'unknown'}${signer.ip_fingerprint ? ` · ${signer.ip_fingerprint}` : ''}`,
        device: String(signer.user_agent || '').slice(0, 140) || 'not recorded',
        signatureSha256: detail.signature_sha256 || 'not recorded',
      });
    }
    const facts = this.#facts(agreement, signers);
    return {
      ref: agreement.ref,
      completedAt: new Date().toISOString(),
      title: agreement.title,
      property: [facts.property.name, facts.property.address].filter(Boolean).join(', '),
      term: facts.startsOn && facts.endsOn
        ? `${AgreementService.#nice(facts.startsOn)} to ${AgreementService.#nice(facts.endsOn)}` : '',
      rent: facts.rentZar ? PdfDesk.money(facts.rentZar) : '',
      deposit: facts.depositZar ? PdfDesk.money(facts.depositZar) : '',
      kindLabel: AgreementService.kindLabel(agreement.kind),
      ownerName: facts.landlord ? facts.landlord.name : await this.#ownerName(agreement),
      sourceSha256: agreement.source_sha256,
      docDigest,
      signers: rows,
      verifyCode: AgreementService.verifyCode(docDigest),
      supportEmail: this.config.signingSupportEmail,
      retentionYears: this.config.signingRetentionYears,
      hostNote: facts.offerNote,
    };
  }

  async #tellHostProgress(agreement, signer, remaining, req) {
    if (!this.notify) return;
    await this.notify.send({
      recipient: agreement.owner_user_id, kind: 'agreement.progress',
      vars: {
        title: agreement.title, signer_name: signer.full_name, position: signer.position,
        remaining: remaining > 0 ? remaining : '',
      },
      link: `${this.deskBase()}/agreements/${agreement.id}`,
      channels: ['inapp', 'email'], owner: agreement.owner_user_id,
    });
    await this.repo.log({
      agreementId: agreement.id, signerId: signer.id, kind: 'host_notified',
      detail: { remaining }, ...AgreementService.#net(req),
    });
  }

  /** Best-effort display name for the owner: identity is HTTP-only and may be down when a page renders. */
  async #ownerName(agreement) {
    if (!this.identity || !this.identity.user) return 'the host';
    try {
      const user = await this.identity.user(agreement.owner_user_id);
      return (user && (user.full_name || user.name)) || 'the host';
    } catch (err) {
      return 'the host';
    }
  }

  /** Resolve a member by the contact the host typed, and report whether the probe ran at all. */
  async #lookupMember(email, phone) {
    if (!this.identity || !this.identity.search) return { found: false, probed: false, user: null };
    try {
      const result = await this.identity.search({ q: email || phone, perPage: 5 });
      if (!result) return { found: false, probed: false, user: null };
      const needle = String(email || phone).trim().toLowerCase();
      const hit = (result.users || []).find((u) => (email && String(u.email || '').toLowerCase() === needle)
        || (phone && AgreementService.#digits(u.phone) === AgreementService.#digits(phone)));
      return { found: !!hit, user: hit || null, probed: true };
    } catch (err) {
      this.logger.warn(`signing: member lookup failed (${err.message})`);
      return { found: false, probed: false, user: null };
    }
  }

  /**
   * The suggested block for an uploaded PDF: a signature line and a date line, on the last page, spread in three
   * columns so a batch of parties lands beside each other instead of on top of itself. The host drags it where
   * their paper actually wants it; nothing about it is a claim to know their document.
   */
  async #suggestBlock(agreement, signer) {
    const pages = agreement.pages || [];
    const last = pages.length ? pages[pages.length - 1] : { page: 1 };
    const rank = Math.max(1, Number(signer.position) || 1);
    const column = (rank - 1) % 3;
    const row = Math.floor((rank - 1) / 3);
    const x = 0.07 + column * 0.3;
    const y = Math.min(0.6 + row * 0.13, 0.86);
    await this.repo.addField({
      agreementId: agreement.id, signerId: signer.id, page: last.page, kind: 'signature',
      label: `${signer.full_name} — signature`, x, y, w: 0.26, h: 0.065,
      required: true, preset: '', fontSize: 30,
    });
    await this.repo.addField({
      agreementId: agreement.id, signerId: signer.id, page: last.page, kind: 'date',
      label: 'Date', x, y: y + 0.07, w: 0.13, h: 0.026,
      required: true, preset: '{{today}}', fontSize: 10,
    });
    return 2;
  }

  async #final(agreement) {
    if (!agreement || agreement.status !== 'completed' || !agreement.final_key) {
      throw HttpError.conflict('not_signed_yet', 'There is no signed document to download yet');
    }
    return {
      buffer: await this.files.read(agreement.final_key),
      name: `${agreement.ref} signed.pdf`,
      sha256: agreement.final_sha256,
    };
  }

  async #inspect(buffer) {
    try {
      return await this.pdf.inspect(buffer);
    } catch (err) {
      throw HttpError.badRequest('unreadable_pdf', `That PDF could not be read: ${err.message}`);
    }
  }

  /* ---------------------------------------------------------------- validation */

  static #token(value) {
    const clean = String(value || '').trim().toLowerCase();
    if (!/^[0-9a-f]{48}$/.test(clean)) throw HttpError.notFound('signing request');
    return clean;
  }

  static #unlocked(signer) {
    if (!signer.unlocked_at) return false;
    return Date.now() - new Date(signer.unlocked_at).getTime() < AgreementService.UNLOCK_MS;
  }

  static #openForLayout(agreement) {
    if (!['draft', 'in_review'].includes(agreement.status)) {
      throw HttpError.conflict('layout_locked',
        `This document has already been ${agreement.status}. A sent, signed, void or expired layout cannot change — void it and raise a new one.`);
    }
  }

  static #openForSigning(agreement, signer) {
    if (signer.status === 'signed') throw HttpError.conflict('already_signed', 'You have already signed this document');
    if (signer.status === 'revoked') throw HttpError.forbidden('The host withdrew your request to sign');
    if (agreement.status === 'completed') throw HttpError.conflict('executed', 'This document is fully signed');
    if (agreement.status === 'void') throw HttpError.forbidden('The host withdrew this document');
    if (agreement.status === 'expired') throw HttpError.forbidden('This request expired; ask the host to send a new one');
    if (agreement.status !== 'sent') throw HttpError.badRequest('not_open', 'The host has not sent this document for signing yet');
    if (agreement.expires_at && new Date(agreement.expires_at) < new Date()) {
      throw HttpError.forbidden('This request expired; ask the host to send a new one');
    }
  }

  static #anchorMatches(anchor, signer) {
    const role = String(anchor.signerRole || anchor.role || '');
    if (!role || role === 'any') return true;
    return role.split('|').includes(signer.role);
  }

  /** `{{token}}` in, or a literal, or nothing. An unknown token is dropped rather than half-resolved. */
  static #presetInput(value) {
    const raw = String(value || '').trim().slice(0, 400);
    if (!raw) return '';
    if (raw.startsWith('{{') && raw.endsWith('}}')) {
      const key = raw.slice(2, -2).trim();
      return AgreementService.TOKENS.some((t) => t.token === key) ? `{{${key}}}` : '';
    }
    return raw;
  }

  static #answer(field, incoming) {
    if (field.kind === 'checkbox') {
      const v = String(incoming || '').trim().toLowerCase();
      return /^(true|on|yes|x|checked|☑|✓|✔)$/.test(v) ? 'true' : 'false';
    }
    if (field.kind === 'date') {
      const raw = String(incoming || '').trim();
      if (!raw) return AgreementService.#nice(new Date());
      if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return AgreementService.#nice(raw);
      return raw.slice(0, 40);
    }
    return String(incoming || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 300);
  }

  /* Words need room. The desk's own drag handler never leaves a box smaller than this, but the desk is not the only
     caller of `/field`: a date stamped into 2% of an A4 page comes out of the executed file as ink hanging off the
     right-hand edge, which is the sort of defect nobody notices until a tenant says they could not read the date on
     their lease. So the floor is applied to the box, and `x`/`y` are pulled back with it — a wide field cannot be
     parked half off the page either. */
  static #box(input, kind = 'text') {
    const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
    const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
    const wMin = kind === 'signature' ? 0.12 : (kind === 'text' || kind === 'date' ? 0.09 : (kind === 'initials' ? 0.04 : 0.01));
    const hMin = kind === 'signature' ? 0.05 : 0.02;
    const w = Math.max(num(input.w, 0.2), wMin);
    const h = Math.max(num(input.h, 0.05), hMin);
    const x = clamp(num(input.x, 0.1), 0, Math.max(0, 1 - w));
    const y = clamp(num(input.y, 0.1), 0, Math.max(0, 1 - h));
    return {
      x, y,
      w: clamp(w, wMin, 1 - x),
      h: clamp(h, hMin, 1 - y),
      fontSize: Math.min(Math.max(Math.round(num(input.fontSize, 12)), 6), 36),
    };
  }

  static #png(dataUrl) {
    const raw = String(dataUrl || '');
    const comma = raw.indexOf(',');
    const body = raw.startsWith('data:') && comma > 0 ? raw.slice(comma + 1) : raw;
    if (!body) throw HttpError.badRequest('bad_signature', 'Draw your signature, or type your name');
    const buffer = Buffer.from(body, 'base64');
    const isPng = buffer.length > 8
      && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
    if (!isPng) throw HttpError.badRequest('bad_signature', 'Draw your signature, or type your name');
    if (buffer.length > 700 * 1024) {
      throw HttpError.badRequest('signature_too_large', 'Your signature drawing is too large — try writing smaller');
    }
    return buffer;
  }

  static #emailOk(value) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value);
  }

  static #phone(value) {
    const digits = AgreementService.#digits(value);
    if (!digits) return '';
    if (digits.length < 9 || digits.length > 15) throw HttpError.badRequest('bad_phone', 'That phone number does not look right');
    return digits.startsWith('0') ? `2${digits}` : digits;
  }

  static #digits(value) {
    return String(value || '').replace(/\D/g, '').slice(0, 15);
  }

  /** An SA ID's digits, or a passport-style document number, keyed the same way for hashing. */
  static #idKey(value) {
    const raw = String(value || '').trim().toUpperCase().replace(/\s+/g, '');
    if (/^\d{13}$/.test(raw)) return `sa:${raw}`;
    if (raw.length >= 6 && raw.length <= 20 && /^[A-Z0-9-]+$/.test(raw)) return `doc:${raw}`;
    throw HttpError.badRequest('bad_identity',
      'Enter a 13-digit South African ID number, or a passport number of 6 characters or more');
  }

  static #amount(value, what) {
    if (value === '' || value === null || value === undefined) return null;
    const n = Number(String(value).replace(/[\s,]/g, ''));
    if (!Number.isFinite(n) || n < 0) throw HttpError.badRequest('bad_amount', `Enter ${what} as an amount`);
    if (n > 99999999) throw HttpError.badRequest('bad_amount', `That ${what} is unrealistically large`);
    return Math.round(n * 100) / 100;
  }

  static #term(startsOn, endsOn) {
    const day = (v) => (v ? String(v).slice(0, 10) : null);
    const a = day(startsOn);
    const b = day(endsOn);
    if (a && !/^\d{4}-\d{2}-\d{2}$/.test(a)) throw HttpError.badRequest('bad_date', 'Use a date like 2027-01-01');
    if (b && !/^\d{4}-\d{2}-\d{2}$/.test(b)) throw HttpError.badRequest('bad_date', 'Use a date like 2027-12-31');
    if (a && b && b <= a) throw HttpError.badRequest('bad_term', 'The lease must end after it starts');
    return { startsOn: a, endsOn: b };
  }

  static #note(value) {
    const raw = String(value || '').trim().replace(/[\u0000-\u001f]/g, ' ');
    if (raw.length > AgreementService.NOTE_MAX) {
      throw HttpError.badRequest('note_too_long',
        `The note under the signatures is up to ${AgreementService.NOTE_MAX} characters — longer terms belong in the document itself`);
    }
    return raw;
  }

  static #day(value) {
    if (!value) return '';
    const d = value instanceof Date ? value : new Date(value);
    return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 10);
  }

  /** Printed the way a lease says it: 1 February 2027, not 2027-02-01. */
  static #nice(value) {
    const day = AgreementService.#day(value);
    if (!day) return '';
    const months = ['January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'];
    const [y, m, d] = day.split('-').map(Number);
    return `${Number(d) || 1} ${months[(m || 1) - 1] || 'January'} ${y}`;
  }

  /** What a page may show about where a code went, after POPIA has had its say. */
  static #maskEmail(value) {
    const [name, domain] = String(value || '').split('@');
    if (!domain) return '';
    return `${name.slice(0, 1)}${'*'.repeat(Math.max(2, Math.min(6, name.length - 1)))}@${domain}`;
  }

  static #maskPhone(value) {
    const digits = AgreementService.#digits(value);
    return digits ? `••• ${digits.slice(-4)}` : '';
  }

  /**
   * The network evidence carried by an event line.
   *
   * Two keys here exist for the portal's host desk (`docs/ops-lease-signing.md` §6). A desk write that arrives over
   * `/internal/signing` was made by a person in a browser, but the socket belongs to a service and the `User-Agent`
   * belongs to an HTTP client, so `core/InternalAuth.js` lifts the caller's `X-Acting-User-Agent` and `X-Acting-Service`
   * onto the request and this function carries them into the trail. The person's own device string is what an
   * auditor wants beside "the host clicked send"; the machine's is a fact about the deployment.
   *
   * The IP cannot be recovered that way — `ClientAddress.evidence` reads the socket and the proxy headers, and an
   * internal hop is neither — so an internal event's `ip_class` names the peer's address, and `via` is what tells a
   * reader to expect that. It is recorded rather than hidden because a trail that silently pretends a service call
   * came from a landlord's phone is worse than a trail with one field explained.
   */
  static #net(req) {
    if (!req) return {};
    const { ipClass, ipFingerprint } = ClientAddress.evidence(req);
    return {
      ipClass, ipFingerprint,
      userAgent: String((req && req.actingUserAgent) || (req.headers && req.headers['user-agent']) || '').slice(0, 250),
      via: req && req.actingService && req.actingService !== 'unknown' ? `internal:${req.actingService}` : '',
    };
  }

  /* Static, like `#net`. The three call sites below ask `AgreementService.#netDb(req)`, and a private *instance*
     member cannot be reached that way: the brand check throws "Receiver must be an instance of class
     AgreementService" before the body runs, so every signature died as a 500 — "Something went wrong on our
     side" — while the drawing and the answers were perfectly good. Nothing in here uses `this`, so the class is
     its home, which makes the mistake impossible rather than merely caught. */
  static #netDb(req) {
    if (!req) return {};
    const net = AgreementService.#net(req);
    return { ipClass: net.ipClass, ipFingerprint: net.ipFingerprint, userAgent: net.userAgent };
  }
}

module.exports = { AgreementService };
