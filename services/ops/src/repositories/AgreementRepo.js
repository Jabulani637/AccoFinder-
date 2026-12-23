'use strict';

/**
 * AgreementRepo — every SQL statement the signing desk runs, and the only writer of `signing.*`.
 *
 * The four tables are described in `db/migrations/2026-12-20-lease-signing.sql`; this file is the read
 * side of that argument. Two rules are enforced here rather than in the service, because a repository
 * that lets a caller break them will be called that way again:
 *
 *   1. **Nothing scopes a read wider than the owner.** Every agreement statement takes
 *      `ownerUserIds` (an array: the host, plus the agency principal whose staff is working) and puts it
 *      in the WHERE clause. The desk never asks "is this mine" after fetching a row.
 *   2. **`signing.event` has no UPDATE and no DELETE.** An evidence trail you can edit is a draft. The
 *      methods below are `log()` and `events()`; there is no third one.
 *
 * Field positions arrive and leave as fractions (`x`, `y`, `w`, `h` in 0..1 with y from the page top).
 * The columns are NUMERIC, so pg hands them back as **strings** — `row.x` is `'0.312000'`. Every read
 * here runs its geometry through `num()` so a caller comparing `field.x > 0.5` is not comparing a string
 * and getting an answer that looks random.
 */
const FRACTION_COLUMNS = ['x', 'y', 'w', 'h'];

class AgreementRepo {
  constructor({ db }) {
    this.db = db;
  }

  static num(value, fallback = 0) {
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  /** Normalise the numeric-shaped things pg returns as strings or Dates. */
  static row(row) {
    if (!row) return null;
    const pages = Array.isArray(row.pages) ? row.pages : [];
    const out = { ...row };
    if (pages.length) {
      out.pages = pages.map((p) => ({
        page: AgreementRepo.num(p.page, 1),
        width: AgreementRepo.num(p.width),
        height: AgreementRepo.num(p.height),
        rotation: AgreementRepo.num(p.rotation),
        paperWidth: AgreementRepo.num(p.paperWidth) || AgreementRepo.num(p.width),
        paperHeight: AgreementRepo.num(p.paperHeight) || AgreementRepo.num(p.height),
      }));
    }
    return out;
  }

  static field(row) {
    if (!row) return null;
    const out = { ...row };
    for (const key of FRACTION_COLUMNS) out[key] = AgreementRepo.num(row[key]);
    out.required = !!row.required;
    return out;
  }

  /* ------------------------------------------------------------ agreements -- */

  static AGREEMENT_SELECT = `
    SELECT a.id, a.ref, a.owner_user_id, a.created_by, a.property_id, a.listing_id, a.application_id,
           a.title, a.kind, a.origin, a.template_code, a.status,
           a.source_key, a.source_sha256, a.source_name, a.page_count, a.pages,
           a.final_key, a.final_sha256, a.certificate,
           a.rent_zar, a.deposit_zar, a.starts_on, a.ends_on, a.lease_id,
           a.signed_count, a.signer_count, a.in_order, a.offer_note, a.expires_at,
           a.copy_token_hash,
           a.created_at, a.updated_at, a.sent_at, a.completed_at, a.void_at, a.void_note,
           p.name AS property_name, p.address AS property_address,
           (SELECT count(*) FROM signing.signer s
             WHERE s.agreement_id = a.id AND s.status = 'signed') AS done_count
      FROM signing.agreement a
      LEFT JOIN listings.property p ON p.id = a.property_id`;

  /**
   * @param {{ownerIds:number[], propertyId?:number, status?:string, q?:string, limit?:number,
   *          createdBy?:number}} filter `createdBy` narrows the read to one person's own drafts. The service
   *   sets it for a staff member who is not entitled to the owner's whole file (the same rule the vault
   *   applies at `DocumentRepo.list`), and leaves it unset for the owner and a mandated agency.
   */
  async list({ ownerIds, propertyId = 0, status = '', q = '', limit = 60, createdBy = 0 } = {}) {
    const ids = (Array.isArray(ownerIds) ? ownerIds : [ownerIds]).map((v) => Number(v) || 0).filter(Boolean);
    if (!ids.length) return [];
    const params = [ids];
    let where = 'WHERE a.owner_user_id = ANY($1::bigint[])';
    if (propertyId) { params.push(propertyId); where += ` AND a.property_id = $${params.length}`; }
    if (status) { params.push(status); where += ` AND a.status = $${params.length}`; }
    if (createdBy) { params.push(createdBy); where += ` AND a.created_by = $${params.length}`; }
    if (q) {
      params.push(`%${String(q).toLowerCase().slice(0, 80)}%`);
      where += ` AND (lower(a.title) LIKE $${params.length} OR lower(a.ref) LIKE $${params.length}`
        + ` OR lower(coalesce(p.name, '')) LIKE $${params.length})`;
    }
    params.push(Math.min(Math.max(Number(limit) || 60, 1), 200));
    const rows = await this.db.all(
      `${AgreementRepo.AGREEMENT_SELECT} ${where}
        ORDER BY (a.status = 'completed'), a.updated_at DESC, a.id DESC
        LIMIT $${params.length}`,
      params,
    );
    return rows.map(AgreementRepo.row);
  }

  /** One agreement, only if it belongs to one of these owners (and, when asked, to this one creator). */
  async find(id, ownerIds, { createdBy = 0 } = {}) {
    const ids = (Array.isArray(ownerIds) ? ownerIds : [ownerIds]).map((v) => Number(v) || 0).filter(Boolean);
    if (!ids.length) return null;
    const params = [Number(id) || 0, ids];
    let where = 'a.id = $1 AND a.owner_user_id = ANY($2::bigint[])';
    if (createdBy) { params.push(createdBy); where += ` AND a.created_by = $${params.length}`; }
    return AgreementRepo.row(await this.db.one(
      `${AgreementRepo.AGREEMENT_SELECT} WHERE ${where}`,
      params,
    ));
  }

  /** The one read that has no owner: the signing ceremony, which is authenticated by its token. */
  async findRaw(id) {
    return AgreementRepo.row(await this.db.one(`${AgreementRepo.AGREEMENT_SELECT} WHERE a.id = $1`, [Number(id) || 0]));
  }

  /** Mint or replace the executed-document credential. Empty string means "no copy link exists yet". */
  async setCopyToken(id, tokenHash) {
    return this.db.one(
      `UPDATE signing.agreement SET copy_token_hash = $2, updated_at = now() WHERE id = $1 RETURNING id`,
      [Number(id) || 0, String(tokenHash || '')],
    );
  }

  /** The read-only copy door: a document found by its copy credential and by nothing else. */
  async findByCopyToken(tokenHash) {
    const hash = String(tokenHash || '');
    if (!hash) return null;
    return AgreementRepo.row(await this.db.one(
      `${AgreementRepo.AGREEMENT_SELECT} WHERE a.copy_token_hash = $1`, [hash],
    ));
  }

  async create(row, client = this.db) {
    return client.one(
      `INSERT INTO signing.agreement
              (owner_user_id, created_by, property_id, listing_id, application_id, title, kind, origin,
               template_code, status, source_key, source_sha256, source_name, page_count, pages,
               rent_zar, deposit_zar, starts_on, ends_on, expires_at, in_order, offer_note)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,$18,$19,$20,$21,$22)
       RETURNING id, ref, created_at`,
      [
        row.ownerUserId, row.createdBy, row.propertyId || null, row.listingId || null, row.applicationId || null,
        row.title, row.kind || 'lease', row.origin || 'upload', row.templateCode || '',
        row.status || 'draft', row.sourceKey || '', row.sourceSha256 || '', row.sourceName || '',
        row.pageCount || 0, JSON.stringify(row.pages || []),
        row.rentZar === null || row.rentZar === undefined || row.rentZar === '' ? null : row.rentZar,
        row.depositZar === null || row.depositZar === undefined || row.depositZar === '' ? null : row.depositZar,
        row.startsOn || null, row.endsOn || null, row.expiresAt || null,
        row.inOrder === false ? false : true, row.offerNote || '',
      ],
    );
  }

  /**
   * Patch the columns a caller is allowed to change. Keyed whitelist: an unlisted column is dropped
   * rather than passed through, because `final_key`, `certificate` and `status` all have rules that
   * belong to the service and must not be reachable by a stray form field.
   */
  static EDITABLE = {
    title: 'title', kind: 'kind', propertyId: 'property_id', listingId: 'listing_id',
    applicationId: 'application_id', rentZar: 'rent_zar', depositZar: 'deposit_zar',
    startsOn: 'starts_on', endsOn: 'ends_on', expiresAt: 'expires_at',
    inOrder: 'in_order', offerNote: 'offer_note',
  };

  async update(id, patch = {}) {
    const sets = [];
    const params = [Number(id) || 0];
    for (const [key, column] of Object.entries(AgreementRepo.EDITABLE)) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      // `''` is kept rather than turned into NULL: `offer_note` is NOT NULL and clearing it means an
      // empty string, while a date the host cleared arrives from the service as an explicit null.
      params.push(patch[key] === undefined ? null : patch[key]);
      sets.push(`${column} = $${params.length}`);
    }
    if (!sets.length) return 0;
    return this.db.exec(
      `UPDATE signing.agreement SET ${sets.join(', ')}, updated_at = now() WHERE id = $1`,
      params,
    );
  }

  /** Replace the paper: a host who re-uploads gets a fresh geometry read. */
  async replaceSource(id, { sourceKey, sourceSha256, sourceName, pageCount, pages, templateCode = '' }) {
    return this.db.one(
      `UPDATE signing.agreement
          SET source_key = $2, source_sha256 = $3, source_name = $4, page_count = $5, pages = $6::jsonb,
              template_code = $7, updated_at = now()
        WHERE id = $1
        RETURNING id`,
      [id, sourceKey, sourceSha256, sourceName, pageCount, JSON.stringify(pages || []), templateCode],
    );
  }

  /** Guarded status move: the row must still be in one of `from` states. */
  async setStatus(id, status, { from = [], extra = {} } = {}) {
    const params = [id, status];
    let sql = `UPDATE signing.agreement SET status = $2, updated_at = now()`;
    for (const [key, value] of Object.entries(extra)) {
      params.push(value);
      sql += `, ${key} = $${params.length}`;
    }
    sql += ' WHERE id = $1';
    if (from.length) {
      params.push(from);
      sql += ` AND status = ANY($${params.length}::text[])`;
    }
    sql += ' RETURNING id';
    return this.db.one(sql, params);
  }

  async setFinal(id, { finalKey, finalSha256, certificate }) {
    return this.db.one(
      `UPDATE signing.agreement
          SET final_key = $2, final_sha256 = $3, certificate = $4::jsonb, completed_at = now(), updated_at = now()
        WHERE id = $1 RETURNING id`,
      [id, finalKey, finalSha256, JSON.stringify(certificate || {})],
    );
  }

  /** `signer_count`/`signed_count` are derived, kept in step by the service after any signer change. */
  async recount(id) {
    return this.db.one(
      `UPDATE signing.agreement a
          SET signer_count = (SELECT count(*) FROM signing.signer s
                               WHERE s.agreement_id = a.id AND s.status NOT IN ('revoked')),
              signed_count = (SELECT count(*) FROM signing.signer s
                               WHERE s.agreement_id = a.id AND s.status = 'signed'),
              updated_at = now()
        WHERE a.id = $1
        RETURNING (SELECT count(*) FROM signing.signer s WHERE s.agreement_id = a.id
                     AND s.status NOT IN ('revoked')) AS signers,
                  (SELECT count(*) FROM signing.signer s WHERE s.agreement_id = a.id
                     AND s.status = 'signed') AS signed`,
      [Number(id) || 0],
    );
  }

  /* --------------------------------------------------------------- signers -- */

  static SIGNER_SELECT = `
    SELECT s.id, s.agreement_id, s.position, s.role, s.full_name, s.email, s.phone, s.user_id,
           s.delivery, s.id_number_hint,
           (s.id_number_hash <> '') AS has_id_check,
           s.status, s.signature_kind, s.signature_key, s.consent_text,
           s.ip_class, s.ip_fingerprint, s.user_agent,
           s.viewed_at, s.signed_at, s.created_at, s.updated_at,
           s.code_sent_at, s.code_expires_at, s.code_attempts, s.unlocked_at,
           (s.code_hash IS NOT NULL) AS code_issued,
           a.ref, a.title, a.status AS agreement_status, a.owner_user_id, a.property_id,
           a.source_key, a.source_sha256, a.page_count, a.expires_at, a.rent_zar, a.deposit_zar,
           a.starts_on, a.ends_on, a.final_key, a.in_order, a.offer_note
      FROM signing.signer s
      JOIN signing.agreement a ON a.id = s.agreement_id`;

  /**
   * The two digests the ceremony has to compare against. Read on its own because every other signer
   * read feeds a page, and a page has no business holding a code hash or an identity digest.
   */
  async signerSecrets(signerId) {
    return this.db.one(
      `SELECT id, agreement_id, token_hash, code_hash, id_number_hash, code_attempts, code_expires_at,
              unlocked_at, status
         FROM signing.signer WHERE id = $1`,
      [Number(signerId) || 0],
    );
  }

  async listSigners(agreementId) {
    return this.db.all(`${AgreementRepo.SIGNER_SELECT} WHERE s.agreement_id = $1 ORDER BY s.position, s.id`, [agreementId]);
  }

  async signer(agreementId, signerId) {
    return this.db.one(`${AgreementRepo.SIGNER_SELECT} WHERE s.agreement_id = $1 AND s.id = $2`,
      [Number(agreementId) || 0, Number(signerId) || 0]);
  }

  /** The ceremony's lookup: the raw token is digested here so no caller has to see the hash rule. */
  async signerByToken(tokenHash) {
    return this.db.one(`${AgreementRepo.SIGNER_SELECT} WHERE s.token_hash = $1`, [String(tokenHash || '')]);
  }

  async addSigner(signer) {
    return this.db.one(
      `INSERT INTO signing.signer
              (agreement_id, position, role, full_name, email, phone, user_id, delivery,
               id_number_hash, id_number_hint, token_hash, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       RETURNING id, position, token_hash`,
      [
        signer.agreementId, signer.position || 1, signer.role || 'tenant', signer.fullName,
        signer.email || '', signer.phone || '', signer.userId || null, signer.delivery || 'unknown',
        signer.idNumberHash || '', signer.idNumberHint || '', signer.tokenHash, signer.status || 'pending',
      ],
    );
  }

  async nextPosition(agreementId) {
    const n = await this.db.value(
      `SELECT coalesce(max(position), 0) + 1 FROM signing.signer WHERE agreement_id = $1`,
      [agreementId],
    );
    return Number(n) || 1;
  }

  async updateSigner(agreementId, signerId, patch = {}) {
    const allowed = {
      fullName: 'full_name', email: 'email', phone: 'phone', role: 'role',
      userId: 'user_id', status: 'status', consentText: 'consent_text',
      signatureKind: 'signature_kind', signatureKey: 'signature_key',
      ipClass: 'ip_class', ipFingerprint: 'ip_fingerprint', userAgent: 'user_agent',
      viewedAt: 'viewed_at', signedAt: 'signed_at', position: 'position',
      delivery: 'delivery', idNumberHash: 'id_number_hash', idNumberHint: 'id_number_hint',
      unlockedAt: 'unlocked_at',
    };
    const sets = [];
    const params = [agreementId, signerId];
    for (const [key, column] of Object.entries(allowed)) {
      if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
      // As above: `''` means "clear a NOT NULL text column", `null` means "this is unknown". A caller
      // that wants NULL writes null.
      params.push(patch[key] === undefined ? null : patch[key]);
      sets.push(`${column} = $${params.length}`);
    }
    if (!sets.length) return 0;
    return this.db.exec(
      `UPDATE signing.signer SET ${sets.join(', ')}, updated_at = now()
        WHERE agreement_id = $1 AND id = $2`,
      params,
    );
  }

  async setCode(agreementId, signerId, { codeHash, ttlMs, tokenHash = null }) {
    return this.db.one(
      `UPDATE signing.signer
          SET code_hash = $3, code_sent_at = now(),
              code_expires_at = now() + ($4::int * interval '1 millisecond'),
              code_attempts = 0,
              token_hash = coalesce($5, token_hash)
        WHERE agreement_id = $1 AND id = $2
        RETURNING code_expires_at`,
      [agreementId, signerId, codeHash, Math.max(1000, Number(ttlMs) || 600000), tokenHash],
    );
  }

  async bumpCodeAttempts(agreementId, signerId) {
    return this.db.exec(
      `UPDATE signing.signer SET code_attempts = code_attempts + 1, updated_at = now()
        WHERE agreement_id = $1 AND id = $2`,
      [agreementId, signerId],
    );
  }

  async clearCode(agreementId, signerId) {
    return this.db.exec(
      `UPDATE signing.signer
          SET code_hash = NULL, code_expires_at = NULL, unlocked_at = NULL
        WHERE agreement_id = $1 AND id = $2`,
      [agreementId, signerId],
    );
  }

  /** Rotate the bearer credential: an old link stops working the moment a new one is issued. */
  async rotateToken(agreementId, signerId, tokenHash) {
    return this.db.exec(
      `UPDATE signing.signer
          SET token_hash = $3, code_hash = NULL, code_expires_at = NULL, unlocked_at = NULL, updated_at = now()
        WHERE agreement_id = $1 AND id = $2`,
      [agreementId, signerId, tokenHash],
    );
  }

  async removeSigner(agreementId, signerId) {
    return this.db.one(
      `DELETE FROM signing.signer WHERE agreement_id = $1 AND id = $2 RETURNING signature_key`,
      [agreementId, signerId],
    );
  }

  /** Used by the sweep and by void: signers who never signed are not asked again. */
  async closeOpenSigners(agreementId, status = 'revoked') {
    return this.db.exec(
      `UPDATE signing.signer SET status = $2, updated_at = now()
        WHERE agreement_id = $1 AND status IN ('pending','delivered','viewed')`,
      [agreementId, status],
    );
  }

  /* ---------------------------------------------------------------- fields -- */

  async listFields(agreementId) {
    const rows = await this.db.all(
      `SELECT id, agreement_id, signer_id, page, kind, label, x, y, w, h, required, preset, value,
              font_size, stamped_at, created_at
         FROM signing.field WHERE agreement_id = $1 ORDER BY page, y, x`,
      [agreementId],
    );
    return rows.map(AgreementRepo.field);
  }

  async listFieldsForSigner(agreementId, signerId) {
    const rows = await this.db.all(
      `SELECT id, agreement_id, signer_id, page, kind, label, x, y, w, h, required, preset, value,
              font_size, stamped_at
         FROM signing.field WHERE agreement_id = $1 AND signer_id = $2 ORDER BY page, y, x`,
      [agreementId, signerId],
    );
    return rows.map(AgreementRepo.field);
  }

  async addField(field) {
    return this.db.one(
      `INSERT INTO signing.field
              (agreement_id, signer_id, page, kind, label, x, y, w, h, required, preset, font_size)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       RETURNING id`,
      [
        field.agreementId, field.signerId, field.page, field.kind, field.label || '',
        field.x, field.y, field.w, field.h, !!field.required, field.preset || '', field.fontSize || 12,
      ],
    );
  }

  async setFieldValue(agreementId, fieldId, { value, stamped = false }) {
    return this.db.exec(
      `UPDATE signing.field SET value = $3,
              stamped_at = CASE WHEN $4::boolean THEN now() ELSE stamped_at END
        WHERE agreement_id = $1 AND id = $2`,
      [agreementId, fieldId, value || '', !!stamped],
    );
  }

  /**
   * Freeze the value a field was given from the record rather than from the signer (a name, the rent, the
   * start date). `send()` writes these once, and because the layout is immutable after send the frozen text
   * is what every later read of the document sees — which is the point: a preset computed at stamp time
   * would follow whatever the host had edited since, and the paper the party signed would not be the paper
   * the party was shown.
   */
  async setFieldPreset(agreementId, fieldId, preset) {
    return this.db.exec(
      `UPDATE signing.field SET preset = $3 WHERE agreement_id = $1 AND id = $2`,
      [agreementId, fieldId, String(preset || '').slice(0, 400)],
    );
  }

  /**
   * Move or resize a placed box, leaving everything else about it alone.
   *
   * A separate statement rather than a general `updateField`: geometry is the only thing a desk may change after a
   * box exists, and a method that took a patch object would be one careless caller away from letting the host edit
   * a value a party already signed.
   */
  async moveField(agreementId, fieldId, box) {
    return this.db.exec(
      `UPDATE signing.field SET x = $3, y = $4, w = $5, h = $6 WHERE agreement_id = $1 AND id = $2`,
      [agreementId, Number(fieldId) || 0, box.x, box.y, box.w, box.h],
    );
  }

  async field(agreementId, fieldId) {
    return AgreementRepo.field(await this.db.one(
      `SELECT id, agreement_id, signer_id, page, kind, label, x, y, w, h, required, preset, value,
              font_size, stamped_at
         FROM signing.field WHERE agreement_id = $1 AND id = $2`,
      [agreementId, Number(fieldId) || 0],
    ));
  }

  async clearStamped(agreementId) {
    return this.db.exec(`UPDATE signing.field SET stamped_at = NULL WHERE agreement_id = $1`, [agreementId]);
  }

  async removeField(agreementId, fieldId) {
    return this.db.one(
      `DELETE FROM signing.field WHERE agreement_id = $1 AND id = $2 RETURNING id`,
      [agreementId, fieldId],
    );
  }

  /** The placement screen's "reset this signer" — every box they were shown, gone. */
  async removeFieldsForSigner(agreementId, signerId) {
    return this.db.exec(`DELETE FROM signing.field WHERE agreement_id = $1 AND signer_id = $2`,
      [agreementId, signerId]);
  }

  /**
   * Every box on the document, for the re-upload path: a field clicked on page 4 of the old paper is not on
   * page 4 of the new one, and keeping it would be the exact failure the send-time layout freeze exists to
   * prevent. Signers and events survive; only the geometry is thrown away.
   */
  async removeAllFields(agreementId) {
    return this.db.exec(`DELETE FROM signing.field WHERE agreement_id = $1`, [agreementId]);
  }

  /* ---------------------------------------------------------------- events -- */

  /**
   * Append one line of evidence. There is deliberately no companion method that changes an event, and
   * `detail` must already be PII-filtered by the caller — see `AgreementService#describe`.
   *
   * `via` names the machine that carried the write when it was not a browser (`internal:portal`), merged into
   * `detail` rather than into a column of its own. That is a choice, not an oversight: `signing.event` has no such
   * column, the migration for it is already applied on the owner's database, and a lease dispute asks "who pressed
   * this, from where" in the same breath as the other details of the moment — which is where the answer belongs.
   */
  async log({ agreementId, signerId = null, actorUserId = null, kind, detail = {}, ipClass = '', ipFingerprint = '', userAgent = '', via = '' }, client = this.db) {
    const body = Object.assign({}, detail || {});
    if (via) body.via = String(via).slice(0, 40);
    try {
      await client.one(
        `INSERT INTO signing.event
                (agreement_id, signer_id, actor_user_id, kind, detail, ip_class, ip_fingerprint, user_agent)
         VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8)
         RETURNING id`,
        [
          agreementId, signerId, actorUserId, kind, JSON.stringify(body),
          ipClass, ipFingerprint, String(userAgent || '').slice(0, 250),
        ],
      );
    } catch (err) {
      // An evidence row must never break the action it describes; the request that failed to record is
      // logged loudly enough that the desk notices, and the signature it was recording still stands.
      if (this.db && this.db.logger) this.db.logger.error(`signing.event write failed (${kind}): ${err.message}`);
    }
  }

  async events(agreementId, limit = 200) {
    return this.db.all(
      `SELECT id, agreement_id, signer_id, actor_user_id, kind, detail, ip_class, user_agent, created_at
         FROM signing.event WHERE agreement_id = $1 ORDER BY id DESC LIMIT $2`,
      [agreementId, Math.min(Math.max(Number(limit) || 200, 1), 500)],
    );
  }

  /* ---------------------------------------------------------------- sweep  -- */

  /** Open agreements whose invitation window has passed. The timer marks them; nothing deletes. */
  async expiredCandidates(now = new Date(), limit = 50) {
    return this.db.all(
      `SELECT id, ref, owner_user_id FROM signing.agreement
        WHERE status IN ('draft','in_review','sent') AND expires_at IS NOT NULL AND expires_at < $1
        ORDER BY expires_at LIMIT $2`,
      [now, Math.min(Math.max(Number(limit) || 50, 1), 200)],
    );
  }

  async markExpired(id) {
    return this.db.one(
      `UPDATE signing.agreement SET status = 'expired', updated_at = now()
        WHERE id = $1 AND status IN ('draft','in_review','sent') RETURNING id`,
      [id],
    );
  }
}

module.exports = { AgreementRepo };
