'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { PDFDocument, StandardFonts, rgb, degrees } = require('pdf-lib');
const fontkit = require('@pdf-lib/fontkit');

/**
 * PdfDesk — the byte half of lease signing: read a PDF, draw marks on it, append the certificate.
 *
 * It deliberately knows nothing about agreements, signers, sessions or the database. It takes a
 * buffer and a list of marks and returns a buffer. That boundary is what makes the whole feature
 * testable without a browser and what keeps a legal artefact's generation in one file that can be
 * read end to end.
 *
 * ## The coordinate rule, and why it is not points
 *
 * A mark arrives as `x`, `y`, `w`, `h` in **fractions of the displayed page**, with `y` measured
 * from the TOP, which is what a person clicking on a picture of a page means. The PDF's origin is
 * the bottom-left of the *unrotated* media box, and `/Rotate` says how far the viewer turns the
 * page before a human looks at it. So the conversion is a rotation, not a subtraction, and it is
 * done here in one place: `PdfDesk.place()`. Store points instead and a placement made on a phone
 * at one zoom would land somewhere else on the paper; store bottom-origin and every field would
 * print upside down relative to where it was clicked.
 *
 * On a page carrying `/Rotate 90` or `270` (a scanned lease photographed sideways) the mapped
 * rectangle is exact and the mark is drawn rotated so it reads across the displayed page, but the
 * anchor is the rectangle's corner rather than a baseline-tuned position. Marks on rotated pages
 * therefore land in the right place to within a few points. That is stated rather than hidden
 * because a signature a centimetre off its line is still on the page, and refusing to sign a
 * photographed lease would be the worse failure.
 *
 * ## What it refuses
 *
 * A PDF whose first bytes are not `%PDF`, and a mark whose page number is not in the file. Both are
 * loud: a signed document is not a place to be tolerant.
 *
 * ## The text rule
 *
 * `plain()` runs on every string that reaches a standard-14 font. Helvetica in a PDF is WinAnsi:
 * a curly quote, an en dash or a stray `&nbsp;` becomes a box or a wrong letter on a legal page,
 * and — worse — a template that renders `&amp;` as words puts markup in the contract. So entities
 * are decoded, Windows-1252 punctuation is folded to ASCII, and anything still outside WinAnsi is
 * dropped rather than drawn.
 */
class PdfDesk {
  /** A4 portrait, the size the certificate page and the generated lease are built at. */
  static A4 = { width: 595.28, height: 841.89 };

  static MAX_MARKS = 400;

  static ROTATIONS = [0, 90, 180, 270];

  static #WINANSI_KEEP = new Set([0x0a, 0x0d, 0x09]);

  constructor({ config, logger = console } = {}) {
    this.config = config;
    this.logger = logger;
    this.fontPath = config ? (config.signingFontPath || config.signatureFontPath || '') : '';
    this.fontBytes = null;
  }

  static sha256(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
  }

  /** First four bytes are `%PDF`; the extension and the browser's claim are not evidence. */
  static isPdf(buffer) {
    return !!buffer && buffer.length > 1024
      && buffer[0] === 0x25 && buffer[1] === 0x50 && buffer[2] === 0x44 && buffer[3] === 0x46;
  }

  /**
   * The character filter for a page that must survive printing.
   * @param {unknown} value
   * @param {number} [max]
   */
  static plain(value, max = 400) {
    let text = String(value === null || value === undefined ? '' : value);
    text = text
      .replace(/\r\n?/g, '\n')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;|&rsquo;|&lsquo;/gi, "'")
      .replace(/&mdash;|&ndash;/gi, '-')
      .replace(/<[^>]{1,80}>/g, ' ')
      .replace(/[\u2018\u2019\u201b\u201a]/g, "'")
      .replace(/[\u201c\u201d\u201e\u201f]/g, '"')
      .replace(/[\u2013\u2014\u2015\u2212]/g, '-')
      .replace(/\u2026/g, '...')
      .replace(/[\u00a0\u2000-\u200b\ufeff]/g, ' ');
    let out = '';
    for (const ch of text) {
      const code = ch.codePointAt(0);
      if (code === 10 || code === 13 || code === 9) { out += ch === '\r' ? '\n' : ch; continue; }
      if (code < 32) continue;
      // WinAnsi covers Latin-1 plus a handful of substitutions; anything past that would print as
      // a box, and a box on a lease is a word nobody can read.
      if (code <= 0xff) out += ch;
      else if (code === 0x20ac) out += 'E';      // euro
      else if (code === 0x2192) out += '->';
      else continue;
    }
    out = out.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    return max > 0 && out.length > max ? `${out.slice(0, max - 1)}…`.replace('…', '...') : out;
  }

  /** `R12 500` — the estate's money shape, and the one a lease reads. */
  static money(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return '';
    const rounded = Math.round(n * 100) / 100;
    const [whole, fraction] = String(Math.abs(rounded)).split('.');
    const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
    return `${rounded < 0 ? '-' : ''}R ${grouped}.${(fraction || '').padEnd(2, '0').slice(0, 2)}`;
  }

  static stampDate(value) {
    const d = value instanceof Date ? value : new Date(value || Date.now());
    if (Number.isNaN(d.getTime())) return '';
    return d.toISOString().slice(0, 10);
  }

  static stampTime(value) {
    const d = value instanceof Date ? value : new Date(value || Date.now());
    if (Number.isNaN(d.getTime())) return '';
    return `${d.toISOString().slice(0, 10)} ${d.toISOString().slice(11, 19)} UTC`;
  }

  /* ------------------------------------------------------------------ read -- */

  /**
   * What the desk needs before anybody can place a field: how many pages, how big each one is
   * displayed, and how it is rotated. `width`/`height` here are the **displayed** size, so the
   * browser's render and these numbers agree without either of them thinking about `/Rotate`.
   *
   * @param {Buffer} buffer
   * @returns {Promise<{pageCount:number, pages:Array<{page:number,width:number,height:number,rotation:number}>}>}
   */
  async inspect(buffer) {
    if (!PdfDesk.isPdf(buffer)) throw new Error('The file is not a readable PDF');
    const doc = await PDFDocument.load(buffer, { ignoreEncryption: true, updateMetadata: false });
    const pages = doc.getPages().map((page, index) => {
      const angle = ((page.getRotation().angle % 360) + 360) % 360;
      const rotation = PdfDesk.ROTATIONS.includes(angle) ? angle : 0;
      const width = page.getWidth();
      const height = page.getHeight();
      const turned = rotation === 90 || rotation === 270;
      return {
        page: index + 1,
        // The displayed box, which is what the browser rasterises and what a person clicks on.
        width: Number((turned ? height : width).toFixed(2)),
        height: Number((turned ? width : height).toFixed(2)),
        rotation,
        // The mediabox itself. `stamp` needs this rather than the displayed size: the drawing space
        // is the unrotated page, and `/Rotate` only tells the viewer how to turn it. Swapping the two
        // puts every field on a photographed lease in the wrong place by the difference between the
        // page's width and its height.
        paperWidth: Number(width.toFixed(2)),
        paperHeight: Number(height.toFixed(2)),
      };
    });
    if (!pages.length) throw new Error('The PDF has no pages');
    if (pages.length > (this.config ? this.config.signingMaxPages : 200)) {
      throw new Error(`The PDF has ${pages.length} pages; the limit is ${this.config.signingMaxPages}`);
    }
    return { pageCount: pages.length, pages };
  }

  /* ------------------------------------------------------------- placement -- */

  /**
   * Displayed fractions -> a point in the PDF's own bottom-left space.
   *
   * The page content lives in the unrotated mediabox `W x H`. `/Rotate R` means the viewer turns it
   * **clockwise** by R before a person looks at it, so a point the eye sees at `(dx, dy)` from the
   * displayed top-left came from PDF space as follows: R=0 keeps the axes; R=90 makes the displayed
   * x run up the PDF y axis; R=180 reverses both; R=270 makes the displayed x run down the PDF y
   * axis. Inverting those four maps is the whole function. `width`/`height` must be the **mediabox**
   * size (`paperWidth`/`paperHeight` from `inspect()`), never the displayed size, or a 90° page
   * loses the difference between them.
   *
   * @param {number} rotation 0 | 90 | 180 | 270
   * @param {number} u fraction from the displayed left edge
   * @param {number} v fraction from the displayed top edge
   * @param {number} width unrotated (mediabox) page width in points
   * @param {number} height unrotated (mediabox) page height in points
   */
  static place(rotation, u, v, width, height) {
    const cu = Math.min(1, Math.max(0, Number(u) || 0));
    const cv = Math.min(1, Math.max(0, Number(v) || 0));
    const W = Number(width) || 0;
    const H = Number(height) || 0;
    switch (rotation) {
      case 90: return { x: cv * W, y: cu * H };
      case 180: return { x: (1 - cu) * W, y: cv * H };
      case 270: return { x: (1 - cv) * W, y: (1 - cu) * H };
      default: return { x: cu * W, y: (1 - cv) * H };
    }
  }

  /** Which way "right along the displayed page" points in PDF space, for a mark's text run. */
  static along(rotation) {
    return { 90: [0, 1], 180: [-1, 0], 270: [0, -1] }[rotation] || [1, 0];
  }

  /** Which way "down the displayed page" points in PDF space, for a line below a mark. */
  static down(rotation) {
    return { 90: [1, 0], 180: [0, 1], 270: [-1, 0] }[rotation] || [0, -1];
  }

  /**
   * The rectangle a mark occupies, in PDF points, from its displayed fractions. All four corners are
   * mapped and bounded rather than one corner plus a size, because a rotation swaps the axes.
   */
  static rect(mark, rotation, width, height) {
    const w = Number(mark.w) || 0;
    const h = Number(mark.h) || 0;
    const corners = [
      PdfDesk.place(rotation, mark.x, mark.y, width, height),
      PdfDesk.place(rotation, mark.x + w, mark.y, width, height),
      PdfDesk.place(rotation, mark.x, mark.y + h, width, height),
      PdfDesk.place(rotation, mark.x + w, mark.y + h, width, height),
    ];
    const xs = corners.map((c) => c.x);
    const ys = corners.map((c) => c.y);
    return {
      minX: Math.min(...xs), maxX: Math.max(...xs),
      minY: Math.min(...ys), maxY: Math.max(...ys),
    };
  }

  /** Where a run of text starts, and which way it goes, for this page's rotation. */
  static anchor(rotation, rect) {
    switch (rotation) {
      case 90: return { x: rect.maxX, y: rect.minY, rotate: 90, along: rect.maxY - rect.minY, across: rect.maxX - rect.minX };
      case 180: return { x: rect.maxX, y: rect.maxY, rotate: 180, along: rect.maxX - rect.minX, across: rect.maxY - rect.minY };
      case 270: return { x: rect.minX, y: rect.maxY, rotate: 270, along: rect.maxY - rect.minY, across: rect.maxX - rect.minX };
      default: return { x: rect.minX, y: rect.minY, rotate: 0, along: rect.maxX - rect.minX, across: rect.maxY - rect.minY };
    }
  }

  /**
   * The four corners of a box drawn on the displayed page, in PDF points.
   *
   * `alongLen` runs right across what the person sees and `downLen` runs towards its bottom edge, so
   * a caller can describe a shape the way it was clicked rather than worrying about `/Rotate`. The
   * result carries the origin plus both unit vectors so a tick or a rule can be laid out inside the
   * same frame.
   */
  static box(rotation, u, v, width, height, alongLen, downLen) {
    const origin = PdfDesk.place(rotation, u, v, width, height);
    const along = PdfDesk.along(rotation);
    const down = PdfDesk.down(rotation);
    const corners = [origin].map((c) => ({ ...c }));
    for (const [a, d] of [[0, 0], [alongLen, 0], [0, downLen], [alongLen, downLen]]) {
      corners.push({
        x: origin.x + along[0] * a + down[0] * d,
        y: origin.y + along[1] * a + down[1] * d,
      });
    }
    const xs = corners.map((c) => c.x);
    const ys = corners.map((c) => c.y);
    return {
      origin, along, down,
      minX: Math.min(...xs), maxX: Math.max(...xs),
      minY: Math.min(...ys), maxY: Math.max(...ys),
    };
  }

  /** The script face a typed name is set in, loaded once per process. */
  async scriptFont(doc) {
    if (!this.fontPath || !fs.existsSync(this.fontPath)) return null;
    if (!this.fontBytes) {
      try { this.fontBytes = new Uint8Array(fs.readFileSync(this.fontPath)); } catch { return null; }
    }
    doc.registerFontkit(fontkit);
    return doc.embedFont(this.fontBytes);
  }

  /* ---------------------------------------------------------------- stamp -- */

  /**
   * Draw the marks and return the bytes.
   *
   * @param {Buffer} source the unsigned document
   * @param {Array<object>} marks each one `{page,x,y,w,h,kind,text,image,size,rotate,caption,boxOnly}`
   *   in displayed fractions; `kind` is `text`, `signature`, `initials`, `date`, `checkbox`.
   * @param {Array<object>} pages what `inspect()` returned, so the rotation is read once
   * @returns {Promise<{bytes:Buffer, sha256:string, drawn:number, skipped:Array<string>}>}
   */
  async stamp({ source, marks = [], pages = [] }) {
    if (!PdfDesk.isPdf(source)) throw new Error('The document to sign is not a readable PDF');
    if (marks.length > PdfDesk.MAX_MARKS) throw new Error('Too many marks on one document');
    const doc = await PDFDocument.load(source, { ignoreEncryption: true, updateMetadata: false });
    const byPage = new Map((pages.length ? pages : await this.inspect(source).then((r) => r.pages))
      .map((p) => [p.page, p]));
    // embedFont is asynchronous in pdf-lib; without the await the "font" handed to drawText is a
    // Promise and the first field of the first lease crashes.
    const helvetica = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    let script = null;
    const ink = rgb(0.05, 0.08, 0.15);
    const faint = rgb(0.42, 0.45, 0.5);
    let drawn = 0;
    const skipped = [];

    for (const mark of marks) {
      const info = byPage.get(Number(mark.page));
      const index = Number(mark.page) - 1;
      // A field pointing at a page that is not in the file is refused per-mark, not per-document:
      // somebody edited the lease after the fields were placed, and the remaining signatures still
      // have to be drawn. pdf-lib throws out of getPage(), so the bound is checked here first.
      const page = index >= 0 && index < doc.getPageCount() ? doc.getPage(index) : null;
      if (!info || !page) { skipped.push(`page ${mark.page} is not in the document`); continue; }
      const W = Number(info.paperWidth) || info.width;
      const H = Number(info.paperHeight) || info.height;
      const rect = PdfDesk.rect(mark, info.rotation, W, H);
      const at = PdfDesk.anchor(info.rotation, rect);
      const side = Math.min(at.across, at.along, 14);

      if (mark.kind === 'signature' || mark.kind === 'initials' || mark.image) {
        if (mark.image) {
          try {
            const png = await doc.embedPng(mark.image);
            const fit = PdfDesk.#fitAspect(png.width, png.height, at.along, at.across);
            page.drawImage(png, {
              x: mark.imageAnchor === 'right' ? at.x - fit.width : at.x,
              y: at.rotate === 180 || at.rotate === 270 ? at.y - fit.height : at.y,
              width: fit.width, height: fit.height,
              rotate: degrees(at.rotate), opacity: 1,
            });
            drawn += 1;
          } catch (err) {
            skipped.push(`${mark.label || 'signature'}: ${err.message}`);
            continue;
          }
        } else if (mark.text) {
          script = script || await this.scriptFont(doc) || helvetica;
          if (!script.widthOfTextAtSize) script = helvetica;
          let size = Number(mark.size) || (mark.kind === 'initials' ? 26 : 30);
          size = PdfDesk.#fitSize(script, mark.text, at.along, size, 12);
          page.drawText(PdfDesk.plain(mark.text, 120), {
            x: at.x, y: at.y + size * 0.16, size, font: script, color: ink, rotate: degrees(at.rotate),
          });
          drawn += 1;
        } else {
          skipped.push(`${mark.label || 'signature'}: nothing was drawn by that signer`);
          continue;
        }
      } else if (mark.kind === 'checkbox') {
        const box = PdfDesk.box(info.rotation, mark.x, mark.y, W, H, side, side);
        page.drawRectangle({
          x: box.minX, y: box.minY,
          width: box.maxX - box.minX, height: box.maxY - box.minY,
          borderColor: ink, borderWidth: 0.9, color: rgb(1, 1, 1),
        });
        if (mark.checked) {
          // The tick is described in the box's own frame (along = right on the page the person saw,
          // down = towards its bottom edge) so it stays a tick on a photographed lease.
          const tick = (a, b) => ({
            x: box.origin.x + box.along[0] * a + box.down[0] * b,
            y: box.origin.y + box.along[1] * a + box.down[1] * b,
          });
          page.drawLine({ start: tick(side * 0.18, side * 0.52), end: tick(side * 0.42, side * 0.22), thickness: 1.6, color: ink });
          page.drawLine({ start: tick(side * 0.42, side * 0.22), end: tick(side * 0.86, side * 0.78), thickness: 1.6, color: ink });
        }
        drawn += 1;
      } else {
        const text = PdfDesk.plain(mark.text || '', 220);
        if (!text) { skipped.push(`${mark.label || 'field'}: no value to draw`); continue; }
        const font = mark.bold ? bold : helvetica;
        let size = Number(mark.size) || 11;
        size = PdfDesk.#fitSize(font, text, at.along, size, 6);
        page.drawText(text, {
          x: at.x, y: at.y + (mark.baseline || size * 0.2), size, font, color: ink, rotate: degrees(at.rotate),
        });
        drawn += 1;
      }

      if (mark.caption) {
        // The small label under a field. Placed by walking the same rotation maths rather than by
        // assuming "below" is minus-y: on a page photographed sideways, below is +x.
        const line = PdfDesk.plain(mark.caption, 160);
        const size = 6;
        const [dx, dy] = PdfDesk.down(info.rotation);
        const off = size * 1.15 + 1.6;
        page.drawText(line, {
          x: at.x + dx * off,
          y: at.y + dy * off,
          size, font: helvetica, color: faint, rotate: degrees(at.rotate),
        });
      }
    }

    const bytes = Buffer.from(await doc.save({ updateObjectKeys: true }));
    return { bytes, sha256: PdfDesk.sha256(bytes), drawn, skipped };
  }

  /** Shrink a run of text until it fits the space it was placed in, down to a floor. */
  static #fitSize(font, text, along, size, floor) {
    let s = Math.max(floor, size);
    for (let i = 0; i < 8 && along > 0; i += 1) {
      let width = 0;
      try { width = font.widthOfTextAtSize(String(text), s); } catch { return s; }
      if (width <= along - 2) break;
      s = Math.max(floor, Math.floor(s * 0.82));
    }
    return s;
  }

  /** Keep a drawn signature proportional inside its box. */
  static #fitAspect(iw, ih, along, across) {
    if (!iw || !ih || along <= 0 || across <= 0) return { width: along, height: across };
    const scale = Math.min(along / iw, across / ih);
    return { width: iw * scale, height: ih * scale };
  }

  /* --------------------------------------------------------- certificate -- */

  /**
   * Append the certificate pages. Data first, PDF second: the same object the desk renders on
   * screen is what the parties hold in the file, so the two cannot drift.
   *
   * @param {Buffer} bytes the signed document, certificate not yet attached
   * @param {object} certificate the assembled record (`{ref, lines, signers, ...}`)
   * @returns {Promise<{bytes:Buffer, sha256:string, docDigest:string, pages:number}>}
   */
  async appendCertificate({ bytes, certificate }) {
    const doc = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false });
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const bold = await doc.embedFont(StandardFonts.HelveticaBold);
    const ink = rgb(0.05, 0.08, 0.15);
    const faint = rgb(0.42, 0.45, 0.5);
    const rule = rgb(0.82, 0.84, 0.88);
    const margin = 46;
    const width = PdfDesk.A4.width;
    const height = PdfDesk.A4.height;
    let page = doc.addPage([width, height]);
    let y = height - margin;

    const need = (amount) => {
      if (y - amount >= margin + 18) return;
      page = doc.addPage([width, height]);
      y = height - margin;
    };
    const write = (text, opts = {}) => {
      const size = opts.size || 9.5;
      need(size + 4);
      page.drawText(PdfDesk.plain(text, 300), {
        x: margin, y: y - size, size,
        font: opts.bold ? bold : font,
        color: opts.faint ? faint : ink,
      });
      y -= size + (opts.gap === undefined ? 5 : opts.gap);
    };
    const gap = (amount = 10) => { y -= amount; };
    const hr = () => {
      need(12);
      page.drawLine({ start: { x: margin, y }, end: { x: width - margin, y }, thickness: 0.7, color: rule });
      y -= 10;
    };

    write('Signing certificate', { size: 16, bold: true });
    write('AccoFinder · electronic signature record under Act 25 of 2002 (ECTA)');
    write(`${PdfDesk.stampTime(certificate.completedAt)} · ${certificate.ref}`, { faint: true, gap: 14 });
    hr();

    write(`Document: ${certificate.title}`, { bold: true });
    if (certificate.property) write(`Property: ${certificate.property}`);
    if (certificate.term) write(`Period: ${certificate.term}`);
    if (certificate.rent) write(`Rent: ${certificate.rent}${certificate.deposit ? `   Deposit: ${certificate.deposit}` : ''}`);
    write(`Kind: ${certificate.kindLabel || 'lease agreement'} · prepared by ${certificate.ownerName || 'the host'}`);
    write(`Unsigned document SHA-256: ${certificate.sourceSha256 || 'not recorded'}`, { faint: true });
    write(`Signed document SHA-256 (before this certificate): ${certificate.docDigest}`, { faint: true, gap: 14 });
    hr();

    write('Parties and the moment each one signed', { size: 11.5, bold: true, gap: 8 });
    for (const signer of certificate.signers || []) {
      need(74);
      gap(2);
      write(`${signer.position}. ${signer.name} - ${signer.roleLabel}`, { bold: true });
      write(`${signer.statusLine}`);
      if (signer.contact) write(`Contact given: ${signer.contact}`);
      write(`Consent: ${signer.consent}`, { faint: true });
      write(`Identity: ${signer.identity}`, { faint: true });
      write(`Network: ${signer.network}   Device: ${signer.device}`, { faint: true });
      write(`Signature SHA-256: ${signer.signatureSha256}`, { faint: true });
      hr();
    }

    write('What this record is', { size: 11.5, bold: true, gap: 8 });
    for (const line of certificate.about || PdfDesk.CERTIFICATE_NOTES) {
      write(line, { faint: true });
    }
    gap(12);
    write(`Verification code ${certificate.verifyCode} - quote it to ${certificate.supportEmail || 'AccoFinder support'} with any question about this record.`, { faint: true, size: 8.5 });

    const out = Buffer.from(await doc.save({ updateObjectKeys: true }));
    return {
      bytes: out,
      sha256: PdfDesk.sha256(out),
      docDigest: certificate.docDigest,
      pages: doc.getPageCount(),
    };
  }

  static CERTIFICATE_NOTES = [
    'Each party was shown the whole document before signing it, and each confirmed the signing',
    'request with a code sent to the contact details recorded above.',
    'The marks above are electronic signatures as defined in section 1 of the Electronic',
    'Communications and Transactions Act 25 of 2002. A residential lease is not one of the',
    'transactions listed in Schedule 2 of that Act, so no advanced (accredited) signature is',
    'required for it to be valid. This record is not an accredited signature and is not offered',
    'as one.',
    'The two SHA-256 values fix the paper. The signed digest was taken after the last mark was',
    'drawn and before this certificate was attached; a later change to the body of the agreement',
    'would not reproduce it.',
    'AccoFinder keeps this record, the codes, and the document for five years, which is the',
    'retention period section 17 of the ECTA and section 14 of POPIA contemplate.',
  ];
}

module.exports = { PdfDesk };
