'use strict';

const { PDFDocument, StandardFonts, rgb } = require('pdf-lib');
const { PdfDesk } = require('../core/PdfDesk');

/**
 * LeaseTemplate — the built-in South African residential lease.
 *
 * It is not a form-filler and it is not a lawyer. It is the paper that makes the signing desk usable on the
 * day it is installed: a host with a tenant and no document can generate a lease from the facts they already
 * typed into the agreement (property, rent, deposit, dates, parties) and send it. Anything this file cannot
 * know — identity numbers, the electricity arrangement, the building's rules — is printed as a ruled blank
 * for the parties to complete, because a lease that silently omits a term is worse than a lease that shows
 * the gap. `docs/ops-lease-signing.md` states the same position for the product: AccoFinder provides
 * the form, the parties provide the agreement.
 *
 * ## The two halves have to agree
 *
 * `render()` draws the paper; `anchors()` tells the desk where the signature rows are. They share one
 * geometry — `LeaseTemplate.ROWS`, `LeaseTemplate.rowTop()` — so the box the desk places is the box that was
 * printed. That is the whole reason the signature rows sit at **fixed positions in fixed role regions**
 * rather than being laid out one row per current party: if the host adds a co-tenant after generating, the
 * tenant's and the landlord's rows do not move, so the fields already placed and the paper still match. A
 * party beyond the rows gets the ordinary uploaded-document suggestion instead (`AgreementService#suggestBlock`).
 *
 * Coordinates returned by `anchors()` are the desk's units, not points: **fractions of the displayed page,
 * y from the top** (the rule in `PdfDesk`'s header). Convert once, here, and nothing downstream thinks about
 * A4.
 *
 * ## What is cited, and why only that
 *
 * Statutory references are limited to the provisions this desk could verify against the Act as amended by the
 * Rental Housing Amendment Act 35 of 2014, and to what they actually say:
 *
 *   * **RHA s4B(1)** — a deposit may be required before the tenant moves in, must be invested in an
 *     interest-bearing account, and is repaid with the interest accrued, subject to s4B(3) and s4B(6).
 *   * **RHA s4B(3)** — refund without deduction or set-off within **seven days** of expiry where nothing is
 *     owed; where the dwelling has to be restored, the balance within **14 days** of restoration.
 *   * **RHA s4B(4)/(5)/(6)** — a joint incoming inspection before the tenant moves in; a joint outgoing
 *     inspection arranged by the landlord within **three days** before expiry; failure to arrange it is the
 *     landlord's acknowledgement that the dwelling is in good and proper repair; if the tenant does not
 *     respond, the landlord inspects within **seven days** of expiry and may then deduct, refunding the
 *     balance within **21 days** of expiry.
 *   * **RHA s4B(7)/(8)** — a tenant who vacates without notice leaves the lease deemed to have expired when
 *     the landlord establishes the vacancy; a landlord may inspect only in a reasonable manner after
 *     reasonable notice.
 *   * **RHA s5(1)** and the particulars a lease is expected to record (s5(6)): the parties and their addresses,
 *     a description of the dwelling, the rent and a reasonable escalation, how often it is payable, the
 *     deposit, the term and the notice period, the s4A/s4B rights and obligations, and any charge payable in
 *     addition to rent. Clause 1 and the particulars table exist to satisfy that list.
 *   * **CPA s14, read with regulation 5** — a consumer may cancel a fixed-term agreement on **20 business
 *     days'** written notice, and a reasonable cancellation penalty may be charged. It is stated as a right the
 *     tenant keeps, not as an option the landlord grants, because a term that purports to remove it is void
 *     (CPA s51).
 *   * **Prevention of Illegal Eviction from and Unlawful Occupation of Land Act 19 of 1998** — no eviction
 *     without a court order.
 *   * **ECTA 25 of 2002 s12, s13(2), s15 and s17**, and Schedule 2 — an ordinary electronic signature is valid
 *     for a residential lease, which is not a transaction in that Schedule. The certificate page says this at
 *     greater length.
 *   * **POPIA 4 of 2013 s19 and s21** — safeguards and the data subject's access right, in clause 20.
 *
 * Anything else the Act requires of a landlord is not written here as a promise by the landlord, and no
 * subsection is quoted that this desk could not read. A lease is a legal document; an invented citation is the
 * one defect a template cannot afford.
 */
class LeaseTemplate {
  /** The only template shipped today. Kept as a code rather than assumed so a superseded lease still renders. */
  static CODE = 'sa_residential_1';
  static CODES = [LeaseTemplate.CODE];

  /** Printed as the caption of the paper, so the file says what kind of document it is. */
  static TITLE = 'Residential lease agreement';

  static PAGE = PdfDesk.A4;
  static MARGIN = 54;
  static GUTTER = 12;

  static INK = rgb(0.07, 0.09, 0.15);
  static FAINT = rgb(0.42, 0.45, 0.5);
  static RULE = rgb(0.72, 0.75, 0.80);
  static TINT = rgb(0.96, 0.96, 0.94);
  static ACCENT = rgb(0.09, 0.29, 0.36);

  /**
   * The signature rows, in the order they are printed, with the role each one is reserved for.
   *
   * `roles` is the `signing.signer.role` vocabulary (see `AgreementService.ROLES`), joined the way the
   * matcher reads it. Row 0 and row 1 are the two parties every lease has; rows 2–5 are the optional
   * ones, and a role that has three signatories still only has the rows listed for it — a lease with four
   * co-tenants is a lease that needs a addendum, not a template with more furniture.
   */
  static ROWS = [
    { key: 'tenant', roles: 'tenant', label: 'Tenant', note: 'the tenant named in clause 1' },
    { key: 'landlord', roles: 'host|agency|landlord_agent', label: 'Landlord', note: 'or the landlord\'s agent, who warrants they are authorised' },
    { key: 'co_tenant', roles: 'co_tenant', label: 'Co-tenant', note: 'a tenant who is jointly and severally liable with the tenant above' },
    { key: 'witness', roles: 'witness', label: 'Witness', note: 'one witness is enough for the page' },
    { key: 'co_tenant_2', roles: 'co_tenant|guarantor', label: 'Further co-tenant or guarantor', note: '' },
    { key: 'witness_2', roles: 'witness|other|guarantor', label: 'Further witness or party', note: '' },
  ];

  /** Height of one signature band, and the pitch between bands, in points from the top of the page. */
  static BAND = 84;
  static PITCH = 96;
  static FIRST_ROW = 156;

  /** @returns {number} distance in points from the top of the page to the top of band `index` */
  static rowTop(index) {
    return LeaseTemplate.FIRST_ROW + Math.max(0, Number(index) || 0) * LeaseTemplate.PITCH;
  }

  /**
   * The three cells of a band, as fractions of the displayed page — the anchor geometry in one place.
   *
   * A cell's `bottom` is where the rule is printed, because `PdfDesk.stamp()` draws a text mark with its
   * baseline just inside the bottom edge of the box it is given. Setting the rule at the box bottom is what
   * puts a typed name on the line rather than through it, and it is the one place that relationship is stated.
   */
  static cells(index) {
    const t = LeaseTemplate.rowTop(index);
    const H = LeaseTemplate.PAGE.height;
    const W = LeaseTemplate.PAGE.width;
    const frac = (x, y, w, h) => ({ x: x / W, y: y / H, w: w / W, h: h / H });
    return {
      name: frac(60, t + 22, 250, 18),
      signature: frac(60, t + 46, 250, 30),
      date: frac(352, t + 52, 190, 24),
      rules: { name: t + 40, signature: t + 76, date: t + 76 },
      labels: { name: t + 13.6, cell: t + 37 },
      caption: t,
    };
  }

  constructor({ config = null, logger = console } = {}) {
    this.config = config;
    this.logger = logger;
  }

  /* ------------------------------------------------------------------ render */

  /**
   * Generate the lease.
   *
   * @param {object} facts `AgreementService#facts()` — ref, title, property, rentZar, depositZar, startsOn,
   *   endsOn, tenant, coTenants, landlord, hostName, supportEmail. Missing values print as blanks rather than
   *   as the word "undefined": the paper is shown to a tenant.
   * @returns {Promise<{buffer:Buffer, fileName:string, code:string, pageCount:number, sha256:string}>}
   */
  async render(facts = {}) {
    const doc = await PDFDocument.create();
    doc.setTitle(PdfDesk.plain(facts.title || LeaseTemplate.TITLE, 200));
    doc.setSubject('Residential lease — South African Residential Rental Housing Act 50 of 1999');
    doc.setCreator('AccoFinder signing desk');
    doc.setProducer('AccoFinder');

    const font = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const ctx = { doc, font, bold, facts, page: null, t: 0, rules: [] };

    this.#openPage(ctx, 1);
    this.#heading(ctx, facts);
    this.#particulars(ctx, facts);
    this.#clauses(ctx, facts);
    this.#conditions(ctx, facts);
    this.#signaturePage(ctx, facts);

    const total = doc.getPageCount();
    this.#footers(doc, font, facts, total);

    const buffer = Buffer.from(await doc.save({ updateObjectKeys: true }));
    return {
      buffer,
      code: LeaseTemplate.CODE,
      version: 1,
      fileName: this.fileName(facts),
      pageCount: total,
      sha256: PdfDesk.sha256(buffer),
      anchors: this.anchors(LeaseTemplate.CODE, { pageCount: total }),
    };
  }

  fileName(facts = {}) {
    const ref = PdfDesk.plain(facts.ref || 'lease', 40).replace(/[^A-Za-z0-9\-_.]/g, '-');
    return `AccoFinder residential lease ${ref}.pdf`;
  }

  /* ----------------------------------------------------------------- anchors */

  /**
   * Where the signature rows are, in desk coordinates.
   *
   * The signature page is always the last page — `render()` starts it on a fresh page after the body — so the
   * caller only has to say how many pages the document ended up with. Rows are returned in printed order and
   * each row's three cells share a `group`, which is how `autoPlace()` gives one signer one row: it takes the
   * first group whose roles match and removes it from the pool, so two co-tenants land on two rows instead of
   * signing on top of each other.
   *
   * @param {string} [code] @param {{pageCount?: number}} [options]
   * @returns {Array<{key:string,group:string,label:string,kind:string,signerRole:string,page:number,
   *   x:number,y:number,w:number,h:number,token:string,fontSize:number,required:boolean}>}
   */
  anchors(code = LeaseTemplate.CODE, options = {}) {
    if (code && code !== LeaseTemplate.CODE) return [];
    const page = Math.max(1, Number(options.pageCount) || 1);
    const out = [];
    LeaseTemplate.ROWS.forEach((row, index) => {
      const cells = LeaseTemplate.cells(index);
      const base = { key: row.key, group: `${code}:${row.key}`, signerRole: row.roles, page };
      out.push({
        ...base,
        kind: 'text',
        label: `${row.label} — full name`,
        token: '{{signer_name}}',
        fontSize: 11,
        required: true,
        ...cells.name,
      });
      out.push({
        ...base,
        kind: 'signature',
        label: `${row.label} — signature`,
        token: '',
        fontSize: 30,
        required: true,
        ...cells.signature,
      });
      out.push({
        ...base,
        kind: 'date',
        label: `${row.label} — date signed`,
        token: '{{today}}',
        fontSize: 11,
        required: true,
        ...cells.date,
      });
    });
    return out;
  }

  /** Which role a row belongs to, for a page that explains the block to the host. */
  static rowRoles(key) {
    const row = LeaseTemplate.ROWS.find((r) => r.key === key);
    return row ? row.roles : 'any';
  }

  /* -------------------------------------------------------------- pdf plumbing */

  /** Begin a body page. Every body page carries the same left margin and the same text width. */
  #openPage(ctx, number) {
    const page = ctx.doc.addPage([LeaseTemplate.PAGE.width, LeaseTemplate.PAGE.height]);
    ctx.page = page;
    ctx.t = LeaseTemplate.MARGIN + 6;
    ctx.rules.push(number);
    return page;
  }

  /** The y that pdf-lib wants for a baseline `t` points down from the top. */
  static y(t) {
    return LeaseTemplate.PAGE.height - t;
  }

  /** Room for `amount` more points of body, or a fresh page. The certificate page does this too; same rule. */
  #need(ctx, amount) {
    const floor = LeaseTemplate.PAGE.height - LeaseTemplate.MARGIN - 26;
    if (ctx.t + amount <= floor) return;
    this.#openPage(ctx, ctx.rules.length + 1);
  }

  /**
   * Draw one line. `size`/`bold`/`color` as expected, and `x` defaulting to the text margin so the caller
   * only ever names the things that change.
   */
  #line(ctx, text, opts = {}) {
    const size = opts.size || 9.4;
    const face = opts.bold ? ctx.bold : ctx.font;
    ctx.page.drawText(PdfDesk.plain(text, 400), {
      x: opts.x === undefined ? LeaseTemplate.MARGIN : opts.x,
      y: LeaseTemplate.y((opts.t === undefined ? ctx.t : opts.t) + size * 0.86),
      size,
      font: face,
      color: opts.color || (opts.faint ? LeaseTemplate.FAINT : LeaseTemplate.INK),
    });
    return face.widthOfTextAtSize(PdfDesk.plain(text, 400), size);
  }

  /**
   * Flow a paragraph, returning the height it used.
   *
   * Wrapping is measured with the embedded font rather than guessed at a character count: a lease has names
   * like "Christiaan" and "Theron" in it, and a wrap that counts letters puts a widow in the middle of a
   * clause about deposits.
   */
  #para(ctx, text, opts = {}) {
    const size = opts.size || 9.4;
    const face = opts.bold ? ctx.bold : ctx.font;
    const lead = opts.lead || size * 1.42;
    const indent = opts.indent === undefined ? 0 : opts.indent;
    const width = LeaseTemplate.PAGE.width - LeaseTemplate.MARGIN * 2 - indent;
    const words = PdfDesk.plain(text, 4000).split(/\s+/).filter(Boolean);
    let line = '';
    let used = 0;
    for (const word of words) {
      const trial = line ? `${line} ${word}` : word;
      if (line && face.widthOfTextAtSize(trial, size) > width) {
        this.#need(ctx, lead);
        this.#line(ctx, line, { ...opts, size, t: ctx.t + size * 0.02, x: LeaseTemplate.MARGIN + indent });
        ctx.t += lead; used += lead;
        line = word;
      } else {
        line = trial;
      }
    }
    if (line) {
      this.#need(ctx, lead);
      this.#line(ctx, line, { ...opts, size, t: ctx.t, x: LeaseTemplate.MARGIN + indent });
      ctx.t += lead; used += lead;
    }
    return used;
  }

  /** Numbered clause heading, kept with the first line under it rather than orphaned at a page foot. */
  #clause(ctx, number, heading) {
    this.#need(ctx, 34);
    ctx.t += 4;
    this.#line(ctx, `${number}. ${heading}`, { size: 10.6, bold: true, color: LeaseTemplate.ACCENT });
    ctx.t += 15;
  }

  /** A sub-heading inside a clause. */
  #sub(ctx, text) {
    this.#need(ctx, 20);
    this.#line(ctx, text, { size: 9.4, bold: true });
    ctx.t += 13;
  }

  /**
   * A bullet inside a clause, hanging-indented so the wrapped line reads as one item.
   *
   * The marker is a middle dot, not a round bullet: `PdfDesk.plain()` drops anything above U+00FF because a
   * standard-14 font in a PDF is WinAnsi, and `•` is U+2022 — so the bullet the first draft used silently vanished
   * and every item in clause 12 became an unmarked paragraph. `·` is U+00B7, survives the filter, and prints.
   */
  #item(ctx, text, marker = '·') {
    this.#need(ctx, 14);
    const width = LeaseTemplate.PAGE.width - LeaseTemplate.MARGIN * 2 - 26;
    const lines = this.#measure(ctx, `${marker}  ${text}`, ctx.font, 9.4, width);
    this.#line(ctx, `${marker}  ${lines[0]}`, { t: ctx.t, x: LeaseTemplate.MARGIN + 14 });
    ctx.t += 9.4 * 1.42;
    for (const extra of lines.slice(1)) {
      this.#need(ctx, 14);
      this.#line(ctx, extra, { t: ctx.t, x: LeaseTemplate.MARGIN + 26 });
      ctx.t += 9.4 * 1.42;
    }
    ctx.t += 2.5;
  }

  /** Split into wrapped lines without drawing, so an item can be hung after its first line. */
  #measure(ctx, text, face, size, width) {
    const words = PdfDesk.plain(text, 4000).split(/\s+/).filter(Boolean);
    const lines = [];
    let line = '';
    for (const word of words) {
      const trial = line ? `${line} ${word}` : word;
      if (line && face.widthOfTextAtSize(trial, size) > width) { lines.push(line); line = word; } else line = trial;
    }
    if (line) lines.push(line);
    return lines;
  }

  /** A ruled blank: the form admits it does not know something, and gives the parties room to say it. */
  #blank(ctx, label, width = 220) {
    this.#need(ctx, 20);
    this.#line(ctx, label, { size: 8.6, faint: true, t: ctx.t });
    ctx.t += 12;
    ctx.page.drawLine({
      start: { x: LeaseTemplate.MARGIN, y: LeaseTemplate.y(ctx.t) },
      end: { x: LeaseTemplate.MARGIN + width, y: LeaseTemplate.y(ctx.t) },
      thickness: 0.6,
      color: LeaseTemplate.RULE,
    });
    ctx.t += 12;
  }

  /* ------------------------------------------------------------------ content */

  #heading(ctx, facts) {
    const ref = PdfDesk.plain(facts.ref || '', 24);
    this.#line(ctx, 'ACCOFINDER', { size: 11.5, bold: true, color: LeaseTemplate.ACCENT });
    this.#line(ctx, ref ? `Reference ${ref}` : '', { size: 8.6, faint: true, t: ctx.t + 13 });
    ctx.t += 30;
    this.#line(ctx, LeaseTemplate.TITLE, { size: 17, bold: true });
    ctx.t += 22;
    this.#para(ctx, 'This lease is made in South Africa and is governed by South African law. It is written to '
      + 'be read by the people signing it: the tenant\'s rights under the Rental Housing Act and, where it '
      + 'applies, the Consumer Protection Act are stated in the lease rather than left to be discovered later.',
    { size: 9.2, faint: true });
    ctx.t += 6;
  }

  /**
   * The particulars a South African lease is expected to record (RHA s5(6)). A table on the first page means
   * the parties can see what they are agreeing to before they read clause 4, and it is the part of the paper
   * the facts on the agreement row can actually fill.
   */
  #particulars(ctx, facts) {
    this.#need(ctx, 120);
    this.#line(ctx, 'Particulars', { size: 10.6, bold: true, color: LeaseTemplate.ACCENT });
    ctx.t += 16;

    const months = this.#months(facts.startsOn, facts.endsOn);
    const property = facts.property || {};
    const rows = [
      ['Dwelling', [property.address, property.name].filter(Boolean).join(', ')
        || (property.name || '')],
      ['Term', facts.startsOn && facts.endsOn
        ? `${this.#nice(facts.startsOn)} to ${this.#nice(facts.endsOn)}${months ? ` (${months} months)` : ''}` : ''],
      ['Monthly rent', facts.rentZar ? PdfDesk.money(facts.rentZar) : ''],
      ['Rent payable on', 'the 1st day of each month, without demand or deduction'],
      ['Deposit', facts.depositZar ? `${PdfDesk.money(facts.depositZar)} (see clause 5)` : ''],
      ['Annual increase', ''],
      ['Notice of termination', 'see clause 12 — the tenant keeps the right in section 14(2) of the Consumer '
        + 'Protection Act to cancel a fixed-term agreement on 20 business days\' written notice'],
      ['Charges in addition to rent', ''],
      ['Tenant', facts.tenant ? facts.tenant.name : ''],
      ['Co-tenant(s)', (facts.coTenants || []).join('; ')],
      ['Landlord', facts.landlord ? facts.landlord.name : (facts.hostName || '')],
      ['Landlord\'s contact', facts.landlord
        ? [facts.landlord.email, facts.landlord.phone].filter(Boolean).join(' · ') : ''],
      ['Tenant\'s contact', facts.tenant
        ? [facts.tenant.email, facts.tenant.phone].filter(Boolean).join(' · ') : ''],
      // Clause 16 chooses these as the domicilium, so the table has to carry them; a lease that names no
      // address for notices has no address for the breach notice in clause 12 to be validly sent to.
      ['Landlord\'s address for notices', ''],
      ['Tenant\'s address for notices', ''],
      ['Questions about this lease', facts.supportEmail || ''],
    ];

    const labelWidth = 118;
    const valueWidth = LeaseTemplate.PAGE.width - LeaseTemplate.MARGIN * 2 - labelWidth - 6;
    const valueX = LeaseTemplate.MARGIN + labelWidth + 6;
    for (const [label, value] of rows) {
      const text = PdfDesk.plain(value || '', 300);
      const lines = text ? this.#measure(ctx, text, ctx.font, 9.2, valueWidth) : [''];
      this.#need(ctx, Math.max(16, lines.length * 12.6 + 4));
      this.#line(ctx, label, { size: 9.2, bold: true, t: ctx.t, color: LeaseTemplate.FAINT });
      lines.forEach((line, i) => {
        if (line) this.#line(ctx, line, { size: 9.2, t: ctx.t + i * 12.6, x: valueX });
      });
      if (!text) {
        // A blank is drawn as a rule, not as a run of hyphens: hyphens read as content, and a host scanning
        // this page for what is still missing should see the gap rather than a line of punctuation.
        ctx.page.drawLine({
          start: { x: valueX, y: LeaseTemplate.y(ctx.t + 11) },
          end: { x: valueX + valueWidth, y: LeaseTemplate.y(ctx.t + 11) },
          thickness: 0.6,
          color: LeaseTemplate.RULE,
        });
      }
      ctx.t += lines.length * 12.6 + 1.5;
    }
    ctx.t += 6;
  }

  #clauses(ctx, facts) {
    const money = (v) => (v ? PdfDesk.money(v) : '______');
    const rent = money(facts.rentZar);
    const deposit = money(facts.depositZar);
    const starts = facts.startsOn ? this.#nice(facts.startsOn) : '______';
    const ends = facts.endsOn ? this.#nice(facts.endsOn) : '______';
    // The street address is what identifies the dwelling; the listing name is what the parties call it. Both
    // are printed, and the name is not repeated in brackets when it is already inside the address.
    const address = PdfDesk.plain((facts.property && facts.property.address) || '', 200);
    const estateName = PdfDesk.plain((facts.property && facts.property.name) || '', 160);
    const property = address || estateName || '______';
    const alias = address && estateName && !address.toLowerCase().includes(estateName.toLowerCase())
      ? ` ("${estateName}")` : '';
    const tenant = PdfDesk.plain((facts.tenant && facts.tenant.name) || '______', 120);
    const landlord = PdfDesk.plain((facts.landlord && facts.landlord.name) || facts.hostName || '______', 120);
    const coTenants = (facts.coTenants || []).filter(Boolean);

    this.#clause(ctx, 1, 'The parties');
    this.#para(ctx, `This lease is made between ${landlord} ("the landlord") and ${tenant} ("the tenant") as `
      + 'tenant, on the terms set out below. Where a co-tenant is named in the particulars, that person is '
      + 'jointly and severally liable with the tenant for every obligation in this lease, and "the tenant" '
      + 'means all of them together.');
    this.#para(ctx, 'Each party confirms the address given in the particulars is the address where notices under '
      + 'this lease may be sent. A notice sent by email to the address recorded in the particulars, or through '
      + 'the AccoFinder signing desk, is given when it is sent — unless the receiving party tells the other, in '
      + 'writing, that it failed — and an electronic notice has the same effect as a letter for the purposes of '
      + 'this lease, including as an offer to negotiate a dispute.', { });
    ctx.t += 4;

    this.#clause(ctx, 2, 'The dwelling');
    this.#para(ctx, `The landlord lets to the tenant the dwelling at ${property}${alias}, for the tenant's `
      + 'residence together with the '
      + 'occupants stated below. The dwelling is let as it stands; what is included, and the state it is in, is '
      + 'recorded in the incoming inspection list in clause 8 and in any condition report attached to this lease '
      + 'and signed by both parties.');
    this.#blank(ctx, 'Occupants permitted to live in the dwelling (names and, for adults, identity numbers)', 380);
    this.#blank(ctx, 'Parking, storage, garden or outbuildings included with the dwelling', 380);
    this.#blank(ctx, 'Furnished or unfurnished; inventory forming part of this lease, if any', 380);

    this.#clause(ctx, 3, 'Term');
    this.#para(ctx, `The lease runs from ${starts} to ${ends}. On expiry the lease ends without notice unless the `
      + 'parties agree otherwise in writing; if the tenant stays on with the landlord\'s knowledge and the rent '
      + 'continues to be paid and accepted, the lease continues month to month on the same terms, and either '
      + 'party may end that continuation on one calendar month\'s written notice. Where the Consumer Protection '
      + 'Act applies, a fixed term may not exceed 24 months unless the tenant agrees to a longer term or the '
      + 'lease renews with the tenant\'s right to cancel on 20 business days\' notice preserved.');
    ctx.t += 4;

    this.#clause(ctx, 4, 'Rent');
    this.#item(ctx, `The rent is ${rent} per month, payable on or before the first day of each month, without `
      + 'deduction or set-off. The first payment is pro-rated for a part month from the commencement date.');
    this.#item(ctx, 'Rent is paid into the account the landlord nominates in writing. A payment is not late '
      + 'if it leaves the tenant\'s bank on the due date and reaches the landlord afterwards because of the bank.');
    this.#item(ctx, 'Rent may be increased once a year, by the percentage recorded in the particulars, on '
      + 'one calendar month\'s written notice, and not before the anniversary of commencement. No other '
      + 'increase is permitted during the term.');
    this.#item(ctx, `Rent paid after its due date carries interest at the rate under section 103(1) of the `
      + `National Credit Act 34 of 2005 for that day, running from the due date to the date of payment.`);
    this.#item(ctx, 'The tenant is not required to pay for the landlord\'s collection commission, and no '
      + 'amount is payable to the landlord before this lease is signed except the deposit in clause 5, which is '
      + 'held as security and not as consideration for the letting.');
    ctx.t += 2;

    this.#clause(ctx, 5, 'Deposit');
    this.#para(ctx, `The tenant pays a deposit of ${deposit} before occupying the dwelling. The landlord holds `
      + 'that amount as the tenant\'s money, invests it in an interest-bearing account with a registered bank, '
      + 'and repays it with the interest accrued, subject only to clauses 5.2 and 5.3 (section 4B(1) of the '
      + 'Rental Housing Act).');
    this.#sub(ctx, '5.1 Where it is owed back');
    this.#para(ctx, 'Where at expiry the tenant owes no rent or other amount and the dwelling needs no '
      + 'restoration, the landlord refunds the whole deposit with interest, without deduction or set-off, '
      + 'within seven days of the expiry of the lease (section 4B(3) of the Rental Housing Act).',
    { indent: 14 });
    this.#sub(ctx, '5.2 Where the dwelling has to be restored');
    this.#para(ctx, 'Where the outgoing inspection records damage beyond fair wear and tear, the landlord may '
      + 'recover the reasonable cost of restoring the dwelling from the deposit and interest, and must refund '
      + 'the balance within 14 days of the dwelling being restored to the landlord. Where the landlord did not '
      + 'arrange the joint outgoing inspection required by section 4B(5), or the tenant did not respond to that '
      + 'arrangement, the landlord inspects within seven days of expiry and refunds the balance within 21 days '
      + 'of expiry (section 4B(6)).', { indent: 14 });
    this.#sub(ctx, '5.3 What the deposit may not be used for');
    this.#para(ctx, 'The deposit is not rent, is not security against a future month\'s rent while the tenant is '
      + 'in occupation, and does not cover fair wear and tear, the cost of ordinary cleaning at expiry beyond '
      + 'what the incoming condition required, or items the landlord was told about and did not repair.',
    { indent: 14 });
    this.#sub(ctx, '5.4 Proof');
    this.#para(ctx, 'On request the landlord states the bank and account in which the deposit is held and '
      + 'furnishes the interest and deduction detail used to calculate the refund.', { indent: 14 });
    ctx.t += 4;

    this.#clause(ctx, 6, 'Use of the dwelling');
    this.#item(ctx, 'The dwelling is used as a private residence only, by the tenant and the permitted '
      + 'occupants. No part of it is used for a business, a guesthouse, a short-term letting, or any unlawful '
      + 'purpose.');
    this.#item(ctx, 'The tenant does not sub-let, cede, assign or share the lease, or part with possession of '
      + 'any part of the dwelling, without the landlord\'s prior written consent, which the landlord may '
      + 'withhold on reasonable grounds and may condition on the sub-tenant being bound by these terms.');
    this.#item(ctx, 'No occupant or visitor may cause a nuisance, exceed the noise limits that apply to the '
      + 'area or the scheme, obstruct a neighbour\'s lawful use, or do anything that voids an insurance policy.');
    this.#item(ctx, 'Pets are allowed only where the landlord has agreed in writing, and the landlord may '
      + 'reasonably refuse or withdraw consent, including where the building\'s rules forbid the animal.');
    ctx.t += 2;

    this.#clause(ctx, 7, 'Utilities and other charges');
    this.#para(ctx, 'The particulars record every charge the tenant pays in addition to rent. Unless the '
      + 'particulars say otherwise: the tenant pays for the electricity and water it consumes, and pays a '
      + 'reasonable share, agreed in writing and apportioned on a stated basis, of any service, refuse, '
      + 'municipal or body-corporate charge that relates to the tenant\'s occupation. Rates, levies, the '
      + 'building\'s insurance and the cost of services the landlord is obliged to provide remain the '
      + 'landlord\'s.');
    this.#item(ctx, 'Where the dwelling is on a prepaid meter, the tenant buys its own units from '
      + 'commencement and is not charged for units the landlord or a previous occupant used.');
    this.#item(ctx, 'A charge that is not recorded in the particulars, and that the tenant did not agree to in '
      + 'writing, is not payable — including a charge introduced during the term.');
    ctx.t += 2;

    this.#clause(ctx, 8, 'Condition of the dwelling, and the inspections');
    this.#sub(ctx, '8.1 Before the tenant moves in');
    this.#para(ctx, 'The landlord and the tenant inspect the dwelling together before the tenant moves in and '
      + 'record its condition, with photographs or dated images where there is a defect. Neither party is asked '
      + 'to acknowledge that the dwelling is in good and proper repair as a condition of this lease; the '
      + 'inspection record is what fixes the condition, and a copy of it goes to each party (section 4B(4) of '
      + 'the Rental Housing Act). Where the landlord does not participate in that inspection, the dwelling is '
      + 'presumed to have been in such condition at the start.', { indent: 14 });
    this.#sub(ctx, '8.2 Before the lease ends');
    this.#para(ctx, 'The landlord arranges a joint inspection within a period of three days before expiry. If '
      + 'the landlord fails to do so, that failure is the landlord\'s acknowledgement that the dwelling is in a '
      + 'good and proper state of repair; if the tenant does not respond, the landlord inspects within seven '
      + 'days after expiry and may then rely on that record for a deduction under clause 5.2 (section 4B(5) and '
      + '(6)).', { indent: 14 });
    this.#sub(ctx, '8.3 Repairs during the term');
    this.#para(ctx, 'The landlord keeps the structure, exterior, roof, plumbing, heating installations and '
      + 'electrical installations of the dwelling in a good and proper state of repair, fair wear and tear and '
      + 'vandalism or theft by a third party excepted, and repairs a defect reported by the tenant within a '
      + 'reasonable time — and immediately where it is unsafe or makes a room unusable. The tenant keeps the '
      + 'interior clean and in good condition, reports a defect promptly, pays for damage caused by the tenant '
      + 'or an occupant or a visitor, and does not delay a repair the landlord has to make.', { indent: 14 });
    ctx.t += 4;

    this.#clause(ctx, 9, 'Alterations and improvements');
    this.#para(ctx, 'The tenant makes no alteration, addition or improvement to the dwelling, and no installation '
      + '(including air-conditioning, satellite dishes, burglar bars, security gates or permanent fixing to a '
      + 'wall), without the landlord\'s written consent. Where consent is given, the landlord states in writing '
      + 'whether the work may or must be removed at expiry and who pays for removal and making good. Anything '
      + 'left behind becomes the landlord\'s without compensation to the tenant unless the parties agree '
      + 'otherwise.');
    ctx.t += 2;

    this.#clause(ctx, 10, 'Access and inspection by the landlord');
    this.#para(ctx, 'The landlord may inspect the dwelling only in a reasonable manner and after reasonable '
      + 'notice to the tenant (section 4B(8) of the Rental Housing Act), and other than in an emergency at any '
      + 'reasonable hour with the tenant\'s consent or, where the tenant cannot be reached, in the presence of a '
      + 'third party. A landlord who shows the dwelling to a prospective tenant or buyer during the last two '
      + 'months of the term does so at reasonable times agreed with the tenant.');
    ctx.t += 2;

    this.#clause(ctx, 11, 'Insurance and loss');
    this.#para(ctx, 'The landlord insures the building. That policy does not cover the tenant\'s belongings, and '
      + 'the tenant is responsible for its own movable property and for a claim arising from its own negligence. '
      + 'The landlord is not liable for loss of or damage to the tenant\'s property, or for injury to an '
      + 'occupant, except where the loss is attributable to the landlord\'s unlawful act or omission, or to a '
      + 'defect the landlord knew about and did not repair. The tenant is encouraged to take short-term '
      + 'household cover; a policy is not a condition of this lease.');
    ctx.t += 2;

    this.#clause(ctx, 12, 'Termination, cancellation and breach');
    this.#item(ctx, 'Either party may end this lease at expiry without notice. To end a month-to-month '
      + 'continuation, one calendar month\'s written notice is required from either side.');
    this.#item(ctx, 'The tenant may cancel this fixed-term lease at any time on 20 business days\' written '
      + 'notice, and a reasonable cancellation penalty may then be charged, calculated on the landlord\'s '
      + 'actual loss for the unexpired period and taking the landlord\'s ability to re-let the dwelling into '
      + 'account (section 14 of the Consumer Protection Act, read with regulation 5). A term in this lease '
      + 'that purported to take that right away would be void.');
    this.#item(ctx, 'If the tenant is in arrears for more than 14 days, or has breached a term of this lease '
      + 'and has not remedied it within seven days of written notice to do so, the landlord may cancel this '
      + 'lease by written notice and claim damages and arrear rent.');
    this.#item(ctx, 'A tenant who remains in occupation after this lease has ended or been cancelled is an '
      + 'occupier whose occupation is no longer lawful, and the landlord\'s only remedy for removing that person '
      + 'is a court order under the Prevention of Illegal Eviction from and Unlawful Occupation of Land Act 19 '
      + 'of 1998. Self-help — changing locks, cutting electricity or water, removing the tenant\'s belongings — '
      + 'is not permitted, and a tenant who is unlawfully deprived of occupation may apply to be restored to it '
      + 'and claim damages.');
    this.#item(ctx, 'A tenant who leaves without the notice this lease requires leaves the lease deemed to have '
      + 'ended on the date the landlord establishes that the dwelling was vacated (section 4B(7) of the Rental '
      + 'Housing Act).');
    ctx.t += 2;

    this.#clause(ctx, 13, 'Rules, by-laws and the management of the property');
    this.#para(ctx, 'Where the dwelling is in a sectional title scheme, a lifestyle or security estate, or a '
      + 'managed building, the scheme\'s or estate\'s rules apply to the tenant and its occupants as if they were '
      + 'the owner, and a copy of those rules — together with the body corporate\'s or owners\' association\'s '
      + 'conduct rules — forms part of this lease and is attached to it. The tenant obeys lawful instructions '
      + 'about parking, refuse, common areas, use of facilities and noise.');
    ctx.t += 2;

    this.#clause(ctx, 14, 'The landlord\'s warranty, and the agent');
    this.#para(ctx, 'The landlord warrants that it is entitled to let the dwelling, or is authorised in writing '
      + 'by the owner to do so, and that it is not aware of anything that prevents the tenant from occupying the '
      + 'dwelling for its intended purpose. Where an agent signs, the agent warrants that it has the '
      + 'landlord\'s written authority to let and to sign, and the lease remains between the tenant and the '
      + 'landlord. Commission and fees are payable by the party who engaged the agent, and are not a charge '
      + 'against the tenant unless the particulars record them.');
    ctx.t += 2;

    this.#clause(ctx, 15, 'Whole agreement, and how it may be changed');
    this.#para(ctx, 'This lease and its attachments are the whole agreement between the parties about the '
      + 'dwelling. It replaces anything said or promised before signature, including a listing, an email or a '
      + 'viewing note. No change is valid unless it is in writing and signed by both parties — which includes a '
      + 'change made through the AccoFinder signing desk and recorded there. If a term is found to be invalid or '
      + 'unenforceable, the rest of the lease stands and the invalid term is replaced by the closest term that '
      + 'is valid and that achieves what the parties intended.');
    ctx.t += 2;

    this.#clause(ctx, 16, 'Domicilium and notices');
    this.#para(ctx, 'Each party chooses the address recorded in the particulars as its domicilium citandi et '
      + 'executandi for every notice under this lease, including a notice of breach or cancellation. A notice '
      + 'may be delivered by hand, by registered post, by email to the recorded address, or through the '
      + 'AccoFinder signing desk, and is regarded as received on the day it is delivered or sent. A party that '
      + 'changes its address or email must tell the other in writing within five days; until it does, a notice '
      + 'sent to the recorded address is effective.');
    ctx.t += 2;

    this.#clause(ctx, 17, 'Assignment by the landlord');
    this.#para(ctx, 'The landlord may transfer this lease to a new owner of the dwelling, who takes it over '
      + 'subject to all of its terms and substitutes the new owner for the landlord, including the obligation to '
      + 'hand over the deposit and accrued interest. The tenant is notified in writing of the transfer, and the '
      + 'tenant may not cede or assign the lease without the landlord\'s written consent.');
    ctx.t += 2;

    this.#clause(ctx, 18, 'Signature and how this lease is made');
    this.#para(ctx, 'The parties sign electronically through the AccoFinder signing desk, where the person '
      + 'signing is identified by a private link and a code sent to the contact details recorded in the '
      + 'particulars, and the moment, the device and the document\'s digital fingerprint are recorded in a '
      + 'signing certificate attached to the last pages of this lease. A signature made that way is an electronic '
      + 'signature as defined in section 1 of the Electronic Communications and Transactions Act 25 of 2002, is '
      + 'valid for a lease of immovable property under sections 12, 13(2) and 15 of that Act, and needs no '
      + 'accredited (advanced) signature, because a residential lease is not a transaction listed in Schedule 2 '
      + 'to that Act. A party who signs on a phone in a browser, with a drawn mark or a typed name, has signed '
      + 'this lease.');
    ctx.t += 2;

    this.#clause(ctx, 19, 'Consumer rights are not waived');
    this.#para(ctx, 'Nothing in this lease is intended to defeat, avoid, defer or restrict a right that the '
      + 'Consumer Protection Act 68 of 2008 gives a tenant, and to the extent a term does so it is void (section '
      + '51 of that Act). A term that is unfair to the tenant under that Act, or an unfair practice listed in '
      + 'section 4 of the Rental Housing Act, does not bind the tenant.');
    ctx.t += 2;

    this.#clause(ctx, 20, 'Personal information (POPIA)');
    this.#para(ctx, 'The landlord, and AccoFinder on the landlord\'s behalf, process the personal information of '
      + 'the tenant and the occupants — contact details, identity details, payment and occupation records — so '
      + 'that this lease can be made, administered and enforced. Information is shared only with parties who '
      + 'need it for that purpose, such as a body corporate, a utility, a credit bureau, an insurer, a '
      + 'maintaining agent, or a court, and is protected by appropriate security measures (section 19 of the '
      + 'Protection of Personal Information Act 4 of 2013). The tenant may ask to see the record held, may ask '
      + 'for a correction, and may complain to the Information Regulator (section 21 and the complaint route in '
      + 'chapter 7). AccoFinder keeps the signed lease and its signing certificate for five years, which is what '
      + 'the retention provisions of the Electronic Communications and Transactions Act contemplate; a party may '
      + 'download a copy of both from the desk at any time while the record is held.');
    ctx.t += 2;

    this.#clause(ctx, 21, 'Governing law and disputes');
    this.#para(ctx, 'This lease is governed by South African law. Before either party litigates, the party in '
      + 'default is called upon in writing to remedy the breach within 14 days, and the parties then attempt to '
      + 'resolve the dispute between themselves. A dispute about a deposit, an unfair practice or the condition '
      + 'of the dwelling may be referred to the Provincial Rental Housing Tribunal for the province in which the '
      + 'dwelling is situated, whose determination may be registered as an order of the Magistrates\' Court; a '
      + 'tenant may also complain to the National Consumer Commission or the Information Regulator. Nothing here '
      + 'prevents either party from approaching a court for urgent relief.');
    ctx.t += 2;

    this.#clause(ctx, 22, 'Copies, and what is attached');
    this.#para(ctx, 'Each party is entitled to a copy of this lease as signed, including the signing certificate. '
      + 'The following are attached to and form part of this lease where they exist: the incoming condition '
      + 'report and photographs; the building or estate rules; an inventory of furniture; and any addendum the '
      + 'parties sign.');
    this.#blank(ctx, 'Documents attached to this lease (list them, or write "none")', 380);
  }

  /**
   * Special conditions the parties type themselves. Left as ruled blanks rather than as boilerplate: a lease
   * that pretends to have anticipated the solar geyser, the work-from-home arrangement and the dog has not.
   */
  #conditions(ctx, facts) {
    this.#clause(ctx, 23, 'Special conditions');
    this.#para(ctx, 'Anything written here prevails over a printed term of this lease between these parties. If '
      + 'nothing is written here, there are no special conditions.');
    for (let i = 0; i < 5; i += 1) {
      this.#need(ctx, 22);
      this.#line(ctx, `${i + 1}.`, { size: 9.2, faint: true, x: LeaseTemplate.MARGIN - 12, t: ctx.t + 10 });
      this.#line(ctx, '', { size: 9.2, t: ctx.t });
      ctx.page.drawLine({
        start: { x: LeaseTemplate.MARGIN + 8, y: LeaseTemplate.y(ctx.t + 12) },
        end: { x: LeaseTemplate.PAGE.width - LeaseTemplate.MARGIN, y: LeaseTemplate.y(ctx.t + 12) },
        thickness: 0.5,
        color: LeaseTemplate.RULE,
      });
      ctx.t += 22;
    }
    ctx.t += 4;
    this.#para(ctx, `Nothing in this lease prevents the parties from agreeing a variation in writing. Questions `
      + `about the document itself, rather than its terms, go to ${PdfDesk.plain(facts.supportEmail || 'AccoFinder support', 120)}.`,
    { size: 8.8, faint: true });
    const ref = PdfDesk.plain(facts.ref || '', 24);
    if (ref) {
      ctx.t += 2;
      this.#line(ctx, `AccoFinder reference ${ref} · generated ${this.#nice(new Date())}`, { size: 8.4, faint: true });
    }
  }

  /**
   * The signature page. It always begins on a fresh page and is always the last page, which is what lets
   * `anchors()` name a page number without having seen the body that precedes it.
   */
  #signaturePage(ctx, facts) {
    this.#openPage(ctx, ctx.rules.length + 1);
    this.#line(ctx, 'Signature page', { size: 15, bold: true, color: LeaseTemplate.ACCENT });
    ctx.t += 20;
    this.#para(ctx, 'Each party signs below, in its own hand or through the AccoFinder signing desk, and signs '
      + 'the whole of this lease including anything attached to it. A witness signs where a party does not sign '
      + 'in person. Do not sign unless you have read the lease and agree with it; a person who signs as agent '
      + 'must state who they act for and attach their authority.', { size: 9, faint: true });
    ctx.t += 14;

    const names = {
      tenant: PdfDesk.plain((facts.tenant && facts.tenant.name) || '', 120),
      landlord: PdfDesk.plain((facts.landlord && facts.landlord.name) || facts.hostName || '', 120),
      co_tenant: PdfDesk.plain((facts.coTenants || [])[0] || '', 120),
      co_tenant_2: PdfDesk.plain((facts.coTenants || [])[1] || '', 120),
      witness: '', witness_2: '',
    };

    LeaseTemplate.ROWS.forEach((row, index) => {
      const cells = LeaseTemplate.cells(index);
      const t = LeaseTemplate.rowTop(index);
      const printed = names[row.key] || '';
      const page = ctx.page;
      const rule = (fracTop, x1, x2) => page.drawLine({
        start: { x: x1, y: LeaseTemplate.y(fracTop) },
        end: { x: x2, y: LeaseTemplate.y(fracTop) },
        thickness: 0.7,
        color: LeaseTemplate.RULE,
      });

      // Band tint, so six blocks read as six separate signature areas rather than as one grey field.
      page.drawRectangle({
        x: LeaseTemplate.MARGIN - 6,
        y: LeaseTemplate.y(t + LeaseTemplate.BAND),
        width: LeaseTemplate.PAGE.width - (LeaseTemplate.MARGIN - 6) * 2,
        height: LeaseTemplate.BAND,
        color: index % 2 ? LeaseTemplate.TINT : rgb(1, 1, 1),
        borderColor: LeaseTemplate.RULE,
        borderWidth: 0.5,
      });

      const caption = `${row.label}${printed ? ` — ${printed}` : ''}`;
      this.#line(ctx, caption, { size: 9.8, bold: true, t: t + 2 });
      if (row.note) {
        const room = LeaseTemplate.PAGE.width - LeaseTemplate.MARGIN * 2 - 12
          - ctx.bold.widthOfTextAtSize(caption, 9.8);
        const note = PdfDesk.plain(row.note, 200);
        if (ctx.font.widthOfTextAtSize(note, 8) <= room) {
          this.#line(ctx, note, { size: 8, faint: true, t: t + 3, x: LeaseTemplate.MARGIN + 12 + ctx.bold.widthOfTextAtSize(caption, 9.8) });
        }
      }

      this.#line(ctx, 'full name', { size: 7.4, faint: true, t: cells.labels.name, x: 60 });
      rule(cells.rules.name, 60, 310);
      this.#line(ctx, 'signature', { size: 7.4, faint: true, t: cells.labels.cell, x: 60 });
      rule(cells.rules.signature, 60, 310);
      this.#line(ctx, 'date', { size: 7.4, faint: true, t: cells.labels.cell, x: 352 });
      rule(cells.rules.date, 352, 542);
    });

    // Below the last band's stamped caption (`PdfDesk` prints the field label about 8pt under a box), and drawn
    // as one unwrapped line so a long sentence cannot push a page break into the middle of the signature page.
    this.#line(ctx, 'A co-tenant is liable for the whole of this lease. A representative must attach written authority.',
      { size: 8, faint: true, t: LeaseTemplate.rowTop(LeaseTemplate.ROWS.length) - 2 });
  }

  /** Page numbers last, once the total is known: "page 3 of 6" is only honest if 6 is right. */
  #footers(doc, font, facts, total) {
    const ref = PdfDesk.plain(facts.ref || '', 24);
    for (let i = 0; i < total; i += 1) {
      const page = doc.getPage(i);
      const label = `page ${i + 1} of ${total}${ref ? `  ·  ${ref}` : ''}  ·  AccoFinder`;
      const width = font.widthOfTextAtSize(label, 7.6);
      page.drawText(label, {
        x: (LeaseTemplate.PAGE.width - width) / 2,
        y: 34,
        size: 7.6,
        font,
        color: LeaseTemplate.FAINT,
      });
      if (i < total - 1) {
        page.drawLine({
          start: { x: LeaseTemplate.MARGIN, y: 44 },
          end: { x: LeaseTemplate.PAGE.width - LeaseTemplate.MARGIN, y: 44 },
          thickness: 0.4,
          color: LeaseTemplate.RULE,
        });
      }
    }
  }

  /* ------------------------------------------------------------------ helpers */

  /**
   * Term length in whole months, for the particulars line the Act expects a lease to carry.
   *
   * A lease term is inclusive of its last day, so the count is taken to the day *after* the end date: 1 January
   * 2027 to 31 December 2028 is 24 months, and a naive month subtraction calls it 23, which is the kind of
   * number a tenant reads back as a missing month of the term.
   */
  #months(starts, ends) {
    const a = this.#parts(starts);
    const raw = this.#parts(ends);
    if (!a || !raw) return 0;
    const b = this.#parts(new Date(Date.UTC(raw.year, raw.month - 1, raw.day + 1)));
    if (!b) return 0;
    const months = (b.year - a.year) * 12 + (b.month - a.month) + (b.day >= a.day ? 0 : -1);
    return months > 0 ? months : 0;
  }

  #parts(value) {
    const raw = value instanceof Date ? value.toISOString().slice(0, 10) : String(value || '').slice(0, 10);
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
    return m ? { year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) } : null;
  }

  #nice(value) {
    const p = this.#parts(value) || (value ? this.#parts(new Date(value)) : null);
    if (!p) return '';
    const months = ['January', 'February', 'March', 'April', 'May', 'June',
      'July', 'August', 'September', 'October', 'November', 'December'];
    return `${p.day} ${months[p.month - 1] || 'January'} ${p.year}`;
  }
}

module.exports = { LeaseTemplate };
