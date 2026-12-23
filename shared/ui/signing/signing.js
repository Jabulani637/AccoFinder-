/* AccoFinder lease signing — one file, two surfaces (docs/ops-lease-signing.md §5).
 *
 *    #cf-desk-data   the host's desk: place, drag, resize and remove boxes on a PDF.
 *    #cf-sign-data   the signer's ceremony: read the paper, pass the factor, draw a mark.
 *
 * Which one runs is decided by which JSON block the page carried, so a single cached file serves both and neither
 * page has to know the other exists.
 *
 * It lives here, in `shared/ui`, rather than under one service's `public/` because the desk is rendered by two
 * services now — the ops console and the portal's host desk — from the same views in `shared/ui/views/leases`.
 * A second copy of this script would drift within a month, and drift between the two desks is a host placing a
 * box on one screen and seeing it somewhere else on the other. Every service that mounts `shared/ui` at `/static`
 * therefore serves it, and the page tells it where its routes are through the seed block rather than assuming.
 *
 * Four rules this file keeps, because the rest of the service depends on them:
 *
 *  1. **Every write goes to the JSON API with `X-Requested-With: fetch`.** `App.xhrOnly()` refuses anything else,
 *     and the desk's HTML forms below the canvas stay the way a coarse action happens without this script. Geometry
 *     is the only thing that needs coordinates, so geometry is the only thing that needs the API.
 *  2. **Coordinates are fractions of the displayed page, y from the top** — the same convention `AgreementRepo`
 *     stores and `PdfDesk` converts for the PDF. Nothing here converts to PDF points; the browser already knows how
 *     tall the sheet is on this screen, and that is the number the next screen has to agree with.
 *  3. **pdf.js is vendored at /static/signing/pdfjs, not fetched from a CDN.** A signing page that depends on a
 *     third party is a signing page that fails during somebody else's outage. If the module still fails to load,
 *     the page degrades to the server-rendered boxes plus the plain "Open the PDF" link — placement stops, reading
 *     does not. The path is only a fallback: the page states it in `data-pdfjs`, because which static root carries
 *     the viewer is the rendering service's business, not this script's.
 *  4. **Nothing here is trusted.** Every call re-reads the record on the server; the box the host dragged is
 *     clamped again by `AgreementService.#box`, and the answers typed here are checked against the field list the
 *     database holds. A modified script can annoy its own user and nothing else.
 */
(function () {
  'use strict';

  var sheet = document.getElementById('cf-pages');
  var desk = readBlock('cf-desk-data');
  var sign = readBlock('cf-sign-data');
  if (!sheet || (!desk && !sign)) return;

  var pdfjsBase = sheet.getAttribute('data-pdfjs') || '/static/signing/pdfjs';
  var sourceUrl = sheet.getAttribute('data-source') || '';

  /* ------------------------------------------------------------ tiny utilities */

  function readBlock(id) {
    var el = document.getElementById(id);
    if (!el) return null;
    try { return JSON.parse(el.textContent || 'null'); } catch (e) { return null; }
  }

  function pages() {
    return Array.prototype.slice.call(sheet.querySelectorAll('.cf-doc-page'));
  }

  function pct(v) { return (Number(v) * 100).toFixed(3) + '%'; }

  function clamp(v, lo, hi) { return Math.min(Math.max(v, lo), hi); }

  function say(el, message, kind) {
    if (!el) return;
    el.textContent = message || '';
    el.hidden = !message;
    if (kind) el.setAttribute('data-kind', kind);
  }

  /**
   * One shape for a box, whichever way it arrived.
   *
   * The page's JSON block spells the party `signerId` because it was built by the view, and the API spells it
   * `signer_id` because it was built by `AgreementRepo.field`, which returns the row. A desk that read one of the
   * two would paint boxes with no owner, and the host would only find out when a party was sent a document with
   * nothing on it — so both are folded here, at the one place the script accepts a box from outside itself.
   */
  function normField(f) {
    if (!f) return null;
    return {
      id: Number(f.id),
      signerId: Number(f.signerId != null ? f.signerId : f.signer_id) || 0,
      page: Number(f.page) || 0,
      kind: f.kind,
      label: f.label || '',
      required: f.required === undefined || !!f.required,
      x: Number(f.x), y: Number(f.y), w: Number(f.w), h: Number(f.h),
      preset: f.preset || '',
      value: f.value || '',
    };
  }

  /** POST JSON the way the guards want it, and turn the platform's error envelope into one sentence. */
  function send(url, body) {
    return fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-Requested-With': 'fetch', 'Accept': 'application/json', 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var msg = (data && data.error && data.error.message) || data.message || ('The server answered ' + res.status);
          var err = new Error(msg);
          err.code = (data && data.error && data.error.code) || '';
          err.status = res.status;
          throw err;
        }
        return data;
      });
    });
  }

  function get(url) {
    return fetch(url, { credentials: 'same-origin', headers: { 'Accept': 'application/json' } })
      .then(function (r) { return r.json(); });
  }

  /* ------------------------------------------------------------- pdf.js, once */

  var libPromise = null;
  var docPromise = null;

  function loadLib() {
    if (libPromise) return libPromise;
    libPromise = import(pdfjsBase + '/pdf.min.js').then(function (mod) {
      var lib = mod && mod.GlobalWorkerOptions ? mod : (mod && mod.default) || {};
      if (!lib.getDocument) throw new Error('pdf viewer did not load');
      lib.GlobalWorkerOptions.workerSrc = pdfjsBase + '/pdf.worker.min.js';
      return lib;
    });
    return libPromise;
  }

  function loadDoc() {
    if (docPromise) return docPromise;
    if (!sourceUrl) { docPromise = Promise.reject(new Error('no document')); return docPromise; }
    docPromise = loadLib().then(function (lib) {
      return lib.getDocument({
        url: sourceUrl,
        cMapUrl: pdfjsBase + '/cmaps/',
        cMapPacked: true,
        standardFontDataUrl: pdfjsBase + '/standard_fonts/',
        wasmUrl: pdfjsBase + '/wasm/',
        isEvalSupported: false,
      }).promise;
    });
    return docPromise;
  }

  /**
   * Paint every page the server already listed.
   *
   * The sheet's own ratio is written onto the element, because a scanned A5 condition report inside an A4 frame
   * would otherwise stretch the image and move every box the host placed. Setting it here is geometry from the file,
   * not styling from the script.
   */
  function renderPdf() {
    var pending = pages().filter(function (el) { return !el.querySelector('canvas'); });
    if (!pending.length || !sourceUrl) return Promise.resolve();
    return loadDoc().then(function (doc) {
      var chain = Promise.resolve();
      pending.forEach(function (el) {
        chain = chain.then(function () {
          var n = Number(el.getAttribute('data-page')) || 0;
          if (n < 1 || n > doc.numPages) return;
          return doc.getPage(n).then(function (page) {
            var wide = el.clientWidth || 640;
            var base = page.getViewport({ scale: 1 });
            var scale = clamp(wide / base.width, 0.4, 2.4);
            var view = page.getViewport({ scale: scale * (window.devicePixelRatio || 1) });
            var wait = el.querySelector('.cf-page-wait');
            if (wait) wait.remove();
            var cv = document.createElement('canvas');
            cv.width = Math.floor(view.width);
            cv.height = Math.floor(view.height);
            cv.setAttribute('aria-hidden', 'true');
            el.style.aspectRatio = Math.round(base.width) + ' / ' + Math.round(base.height);
            el.insertBefore(cv, el.firstChild);
            return page.render({ canvasContext: cv.getContext('2d'), viewport: view }).promise;
          }).catch(function () { /* one page failing must not hide the others */ });
        });
      });
      return chain;
    }).catch(function () {
      pages().forEach(function (el) {
        if (el.querySelector('.cf-page-wait')) return;
        var note = document.createElement('p');
        note.className = 'cf-page-wait small muted';
        note.textContent = 'The page image could not be drawn on this device. The boxes below are still placed, and '
          + 'the PDF itself is one link away.';
        el.appendChild(note);
      });
    });
  }

  /*
   * Paint the paper, and repaint when the column changes width.
   *
   * Nothing waits for it. A box is a fraction of the sheet, so a placement made while page 4 is still rendering lands
   * in exactly the right place once it does — which is why a slow phone loses the picture and keeps the desk.
   */
  renderPdf();
  if (window.ResizeObserver) {
    var idle = null;
    new ResizeObserver(function () {
      clearTimeout(idle);
      idle = setTimeout(renderPdf, 400);
    }).observe(sheet);
  }

  /* =============================================================== the desk */

  if (desk && desk.agreement && desk.agreement.canEdit) initDesk();

  function initDesk() {
    var fields = (desk.fields || []).map(normField);
    var parties = desk.parties || [];
    var maxMarks = Number(desk.agreement.maxMarks) || 400;
    var tool = 'signature';
    var selected = 0;
    var bar = document.getElementById('cf-kinds');
    var hint = document.getElementById('cf-kind-hint');
    var target = document.getElementById('cf-target');
    var help = desk.kindHelp || {};
    var complainTo = document.getElementById('cf-desk-error');
    var boxCount = document.getElementById('cf-box-count');

    function fail(e) { say(complainTo, (e && e.message) || 'That did not reach the server. Nothing was changed.'); }
    function who(id) {
      var hit = parties.filter(function (p) { return Number(p.id) === Number(id); })[0];
      return hit ? (hit.position + '. ' + hit.name + (hit.roleLabel ? ' — ' + hit.roleLabel : '')) : 'nobody yet';
    }

    var SIZE = {
      signature: { w: 0.30, h: 0.075 },
      initials: { w: 0.10, h: 0.05 },
      date: { w: 0.16, h: 0.045 },
      text: { w: 0.24, h: 0.04 },
      checkbox: { w: 0.035, h: 0.028 },
    };

    sheet.setAttribute('data-editable', '1');
    rebuild();

    /* --- the toolbar --- */
    if (bar) {
      bar.querySelectorAll('[data-kind]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          tool = btn.getAttribute('data-kind') || 'signature';
          bar.querySelectorAll('[data-kind]').forEach(function (other) {
            other.setAttribute('aria-pressed', other === btn ? 'true' : 'false');
          });
          if (hint) hint.innerHTML = '<strong>' + esc(tool) + '</strong> — ' + esc(help[tool] || 'Click where it belongs.');
        });
      });
      var clearBtn = bar.querySelector('[data-tool="clear"]');
      if (clearBtn) clearBtn.addEventListener('click', function () {
        if (!window.confirm('Remove every box from this document?')) return;
        clearBtn.disabled = true;
        send(desk.api.clear, {}).then(refresh).catch(fail).then(function () { clearBtn.disabled = false; });
      });
      var autoBtn = bar.querySelector('[data-tool="auto"]');
      if (autoBtn) autoBtn.addEventListener('click', function () {
        autoBtn.disabled = true;
        say(complainTo, '');
        send(desk.api.auto, target && target.value ? { signerId: Number(target.value) } : {})
          .then(function (out) {
            return refresh().then(function () {
              say(complainTo, 'Fitted ' + Number((out && out.placed) || 0) + ' box' + (Number((out && out.placed) || 0) === 1 ? '' : 'es')
                + ' to the signature lines it could find. Check them before you send.', 'ok');
            });
          })
          .catch(fail)
          .then(function () { autoBtn.disabled = false; });
      });
    }

    function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }

    /* --- clicking a page places a box --- */
    sheet.addEventListener('click', function (ev) {
      var pageEl = ev.target.closest ? ev.target.closest('.cf-doc-page') : null;
      if (!pageEl) return;
      if (ev.target.closest('.cf-box') || ev.target.closest('.cf-cell')) return;
      var party = target && target.value ? Number(target.value) : 0;
      if (!party) { say(complainTo, 'Choose who the box belongs to first — a box with no party is a box nobody is asked to sign.', 'bad'); return; }
      if (fields.length >= maxMarks) { say(complainTo, 'This document already has the maximum of ' + maxMarks + ' boxes.', 'bad'); return; }
      var n = Number(pageEl.getAttribute('data-page')) || 1;
      var box = pageEl.getBoundingClientRect();
      var size = SIZE[tool] || SIZE.text;
      var x = clamp((ev.clientX - box.left) / box.width - size.w / 2, 0, 1 - size.w);
      var y = clamp((ev.clientY - box.top) / box.height - size.h / 2, 0, 1 - size.h);
      say(complainTo, '');
      send(desk.api.field, { kind: tool, page: n, x: x, y: y, w: size.w, h: size.h, signerId: party, required: true })
        .then(function (out) {
          // Paint the server's answer, not the click: `AgreementService.#box` clamps what it stored, and a box that
          // looked placed at the edge but was saved inside it is a box the host would then sign in the wrong place.
          fields.push(normField(out.field));
          rebuild();
          return refresh();
        })
        .catch(fail);
    });

    /* --- the boxes --- */
    function rebuild() {
      pages().forEach(function (el) {
        Array.prototype.slice.call(el.querySelectorAll('.cf-box')).forEach(function (b) { b.remove(); });
        fields.filter(function (f) { return Number(f.page) === Number(el.getAttribute('data-page')); })
          .forEach(function (f) { el.appendChild(boxEl(f)); });
      });
      if (boxCount) boxCount.textContent = fields.length + (fields.length === 1 ? ' box placed' : ' boxes placed');
      paintChips();
    }

    /**
     * The chips under each party, and the count under the document: the same boxes listed two other ways.
     *
     * They are server-rendered too, so this only has to agree with what the view would have printed — which is why it
     * reads `fields` rather than trusting what the click was aiming at.
     */
    function paintChips() {
      parties.forEach(function (p) {
        var host = document.querySelector('[data-party="' + p.id + '"]');
        if (!host) return;
        var mine = fields.filter(function (f) { return Number(f.signerId) === Number(p.id); });
        var strip = host.querySelector('.cf-party-fields');
        var none = host.querySelector('[data-no-boxes]');
        if (strip) {
          strip.hidden = mine.length === 0;
          strip.innerHTML = mine.map(function (f) {
            return '<span class="cf-chip cf-chip-muted">' + esc(f.kind) + ' p' + Number(f.page) + '</span>';
          }).join('');
        }
        if (none) none.hidden = mine.length > 0;
      });
    }

    /**
     * Ask the server what the desk looks like now and write its answer onto the page.
     *
     * This is what keeps the "Before it can be sent" list and the disabled Send button honest: readiness is a
     * question about the row (`AgreementService.readiness`), and a browser that answered it for itself would be
     * guessing at figures it has never seen. One small GET after each edit, and the page cannot disagree with the
     * database it came from.
     */
    function refresh() {
      if (!desk.api || !desk.api.show) return Promise.resolve();
      return get(desk.api.show).then(function (out) {
        if (!out || !out.fields) return;
        fields = out.fields.map(normField);
        rebuild();
        var list = document.querySelector('.cf-check-list');
        if (list && Array.isArray(out.blockers)) {
          list.innerHTML = out.ready
            ? '<li data-ok="1"><span class="cf-check-mark" aria-hidden="true">✓</span><span>Everything is in place.</span></li>'
            : out.blockers.map(function (b) {
              return '<li data-ok="0"><span class="cf-check-mark" aria-hidden="true">•</span><span>' + esc(b) + '</span></li>';
            }).join('');
        }
        var sendBtn = document.querySelector('form[action$="/send"] button[type="submit"]');
        if (sendBtn) sendBtn.disabled = !out.ready;
      }).catch(function () { /* the boxes on the paper are already the truth; the checklist waits for a reload */ });
    }

    function boxEl(f) {
      var el = document.createElement('div');
      el.className = 'cf-box';
      el.setAttribute('data-field', f.id);
      el.setAttribute('data-kind', f.kind);
      el.setAttribute('data-signer', f.signerId || '');
      el.setAttribute('data-required', f.required ? '1' : '0');
      el.setAttribute('data-selected', Number(selected) === Number(f.id) ? '1' : '0');
      el.setAttribute('data-live', '1');
      el.style.left = pct(f.x);
      el.style.top = pct(f.y);
      el.style.width = pct(f.w);
      el.style.height = pct(f.h);
      el.title = who(f.signerId) + ' · page ' + f.page + ' · drag to move, pull the corner to size it';
      el.textContent = f.kind;
      var label = document.createElement('small');
      label.textContent = f.label || '';
      el.appendChild(label);
      var x = document.createElement('button');
      x.type = 'button';
      x.className = 'cf-box-x';
      x.setAttribute('aria-label', 'Remove this box');
      x.textContent = '×';
      x.addEventListener('click', function (ev) {
        ev.stopPropagation();
        send(desk.api.fieldRemove + f.id + '/remove', {}).then(function () {
          fields = fields.filter(function (g) { return Number(g.id) !== Number(f.id); });
          rebuild();
          return refresh();
        }).catch(fail);
      });
      el.appendChild(x);
      var grip = document.createElement('span');
      grip.className = 'cf-box-r';
      grip.setAttribute('aria-hidden', 'true');
      el.appendChild(grip);
      /*
       * One pointerdown per box, and the grip decides the mode by being the thing that was hit. Registering a second
       * handler inside the resize path was the earlier shape, and it leaked: every drag added another pointerdown
       * listener, so a box tugged three times moved *and* resized on the fourth, and the extra listeners kept the old
       * field objects alive. Move handlers are added for the gesture and dropped when the pointer lifts.
       */
      el.addEventListener('pointerdown', function (ev) {
        if (ev.button !== 0) return;
        dragify(el, f, !!(ev.target && ev.target.classList.contains('cf-box-r')), ev);
      });
      el.addEventListener('click', function (ev) {
        ev.stopPropagation();
        selected = f.id;
        el.parentNode.querySelectorAll('.cf-box').forEach(function (b) { b.setAttribute('data-selected', b === el ? '1' : '0'); });
      });
      return el;
    }

    /** One gesture for both moves and resizes; the server re-clamps whatever comes back. */
    function dragify(el, f, resize, ev) {
      var host = el.parentNode;
      var box = host.getBoundingClientRect();
      var start = { x: ev.clientX, y: ev.clientY, fx: f.x, fy: f.y, fw: f.w, fh: f.h };
      var moved = false;
      if (el.setPointerCapture) el.setPointerCapture(ev.pointerId);
      ev.preventDefault();

      function move(e) {
        var dx = (e.clientX - start.x) / box.width;
        var dy = (e.clientY - start.y) / box.height;
        if (!moved && Math.abs(dx) + Math.abs(dy) < 0.004) return;
        moved = true;
        if (resize) {
          f.w = clamp(start.fw + dx, 0.02, 1 - start.fx);
          f.h = clamp(start.fh + dy, 0.015, 1 - start.fy);
        } else {
          f.x = clamp(start.fx + dx, 0, 1 - f.w);
          f.y = clamp(start.fy + dy, 0, 1 - f.h);
        }
        el.style.left = pct(f.x);
        el.style.top = pct(f.y);
        el.style.width = pct(f.w);
        el.style.height = pct(f.h);
      }

      function up() {
        el.removeEventListener('pointermove', move);
        el.removeEventListener('pointerup', up);
        el.removeEventListener('pointercancel', up);
        if (!moved) return;
        send(desk.api.fieldMove + f.id + '/move', { x: f.x, y: f.y, w: f.w, h: f.h })
          .then(function () { return refresh(); })
          .catch(function (e) { fail(e); rebuild(); });
      }

      el.addEventListener('pointermove', move);
      el.addEventListener('pointerup', up);
      el.addEventListener('pointercancel', up);
    }

    /* A host who tabs away, changes the document in another window, and comes back should not be placing boxes on a
       page that has quietly gone stale. This is the only place the desk asks unprompted. */
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden) refresh();
    });
  }

  /* =========================================================== the ceremony */

  if (sign && document.getElementById('cf-act')) initCeremony();

  function initCeremony() {
    var path = window.location.pathname.replace(/\/+$/, '');
    var urls = {
      code: path + '/code', verify: path + '/verify', sign: path,
      decline: path + '/decline', status: path + '/status',
    };
    var act = document.getElementById('cf-act');
    var factor = document.getElementById('cf-factor');
    var factorError = document.getElementById('cf-factor-error');
    var signError = document.getElementById('cf-sign-error');
    var answers = {};
    var mode = 'drawn';
    var pad = document.getElementById('cf-pad');
    var padWrap = document.getElementById('cf-pad-wrap');
    var unlocked = !!sign.unlocked;

    /* --- the factor step --- */
    if (factor) {
      var senders = Array.prototype.slice.call(factor.querySelectorAll('[data-act="send-code"]'));
      senders.forEach(function (btn) {
        btn.addEventListener('click', function () {
          var channel = btn.getAttribute('data-channel') || 'email';
          senders.forEach(function (b) { b.disabled = true; });
          say(factorError, '');
          send(urls.code, { channel: channel }).then(function (out) {
            var shown = (sign.code || {}).where || '';
            var where = document.getElementById('cf-code-where');
            if (where) {
              where.textContent = 'Sent ' + (shown ? 'to ' + shown : (channel === 'sms' ? 'by SMS' : 'by email'))
                + '. It expires in ' + (Number(out.minutes) || Number(sign.code && sign.code.minutes) || 10)
                + ' minutes, and it works once.';
            }
            countdown(senders, Number(out.resendAfterMs) || 30000);
            var input = document.getElementById('cf-code-input');
            if (input) input.focus();
          }).catch(function (e) {
            say(factorError, e.message);
            senders.forEach(function (b) { b.disabled = false; });
          });
        });
      });
      /* A code that is already live has a cooldown on it, and the page should say so before a second press finds out
         the hard way. `#codeState` reports the remaining window in milliseconds. */
      if (sign.code && sign.code.issued && Number(sign.code.resendAfterMs) > 0) countdown(senders, Number(sign.code.resendAfterMs));

      var unlock = act.querySelector('[data-act="unlock"]');
      if (unlock) {
        unlock.addEventListener('click', function () {
          say(factorError, '');
          var body = {};
          if (sign.factor === 'code') body.code = valueOf('cf-code-input');
          if (sign.factor === 'identity') body.id_number = valueOf('cf-id-input');
          if ((sign.factor === 'code' || sign.factor === 'identity') && !Object.keys(body).some(function (k) { return body[k]; })) {
            say(factorError, sign.factor === 'code' ? 'Type the 6 digits first.' : 'Type the number first.');
            return;
          }
          unlock.disabled = true;
          send(urls.verify, body).then(function (out) {
            /* The grant lives on the row, so the only honest refresh is the page itself: it re-reads `open()` and
               arrives at Step 3 with the boxes to fill. */
            say(factorError, (out && out.minutes ? 'Confirmed for ' + out.minutes + ' minutes. Opening the document…' : 'Confirmed. Opening the document…'), 'ok');
            window.location.reload();
          }).catch(function (e) { say(factorError, e.message); unlock.disabled = false; });
        });
      }
    }

    /** The resend cooldown, on every send button at once — a second code would replace the first one anyway. */
    function countdown(btns, ms) {
      var left = Math.max(1, Math.round(ms / 1000));
      var labels = btns.map(function (b) { return b.textContent; });
      btns.forEach(function (b) { b.disabled = true; });
      var timer = setInterval(function () {
        left -= 1;
        if (left > 0) {
          btns.forEach(function (b, i) { b.textContent = labels[i] + ' (' + left + 's)'; });
          return;
        }
        clearInterval(timer);
        btns.forEach(function (b, i) { b.disabled = false; b.textContent = labels[i]; });
      }, 1000);
    }

    function valueOf(id) { var el = document.getElementById(id); return el ? String(el.value || '').trim() : ''; }

    /* --- the fill-in boxes, drawn over the page --- */
    if (unlocked && (sign.fields || []).length) {
      pages().forEach(function (el) {
        var n = Number(el.getAttribute('data-page'));
        (sign.fields || []).filter(function (f) {
          return Number(f.page) === n && f.kind !== 'signature' && f.kind !== 'initials';
        }).forEach(function (f) { el.appendChild(cellEl(f)); });
      });
    }

    /**
     * The box on the page, for one field the party has to answer.
     *
     * A field the host filled from the record is printed, not typed: `AgreementService.sign` substitutes the preset
     * itself and ignores whatever the browser sends for it, so an editable box there would invite an answer that
     * changes nothing. What the party can do about a wrong figure is refuse, which is what the sentence under it in
     * the list says.
     */
    function cellEl(f) {
      var wrap = document.createElement('div');
      wrap.className = 'cf-cell';
      wrap.setAttribute('data-cell', f.id);
      wrap.setAttribute('data-kind', f.kind);
      wrap.style.left = pct(f.x);
      wrap.style.top = pct(f.y);
      wrap.style.width = pct(f.w);
      wrap.style.height = pct(f.h);
      var shown = f.value || f.preset || '';
      if (f.locked) {
        wrap.setAttribute('data-locked', '1');
        var text = document.createElement('span');
        text.className = 'cf-static';
        text.textContent = shown;
        wrap.appendChild(text);
        answers[f.id] = '';
        return wrap;
      }
      var input;
      if (f.kind === 'checkbox') {
        input = document.createElement('input');
        input.type = 'checkbox';
        input.className = 'cf-check';
        input.checked = /^(true|yes|on|x)$/.test(String(shown).toLowerCase());
      } else {
        input = document.createElement('input');
        input.type = 'text';
        input.maxLength = 200;
        input.value = shown;
        if (f.kind === 'date') input.placeholder = 'today';
      }
      input.setAttribute('data-onpage', f.id);
      input.setAttribute('aria-label', f.label || f.kind);
      answers[f.id] = textOf(input);
      input.addEventListener('input', function () { sync(f.id, input); });
      input.addEventListener('change', function () { sync(f.id, input); });
      wrap.appendChild(input);
      return wrap;
    }

    /** A tick is worth the word "true"; an untick is worth nothing at all, which is what makes a required one tickable. */
    function textOf(el) {
      if (!el) return '';
      if (el.type === 'checkbox') return el.checked ? 'true' : '';
      return String(el.value == null ? '' : el.value).trim();
    }

    /**
     * One field, two controls: the box on the paper and its line in the list below.
     *
     * Both write the same entry in `answers`, so a party can use whichever they find first. `#cf-fields` is
     * server-rendered and is the accessible path — the overlay exists so the answer appears where it will be printed,
     * not because a keyboard user has to hunt for a box on an image.
     */
    function sync(id, from) {
      var raw = textOf(from);
      answers[id] = raw;
      mirror('[data-answer="' + id + '"]', from, raw);
      mirror('[data-onpage="' + id + '"]', from, raw);
      var item = document.querySelector('.cf-field-item[data-field="' + id + '"]');
      if (item && raw) item.removeAttribute('data-missing');
    }

    function mirror(selector, from, raw) {
      document.querySelectorAll(selector).forEach(function (other) {
        if (other === from) return;
        if (other.type === 'checkbox') other.checked = (raw === 'true');
        else other.value = raw;
      });
    }

    /* The list's own inputs, which exist whether or not this script ran. */
    document.addEventListener('input', function (ev) {
      var el = ev.target;
      if (el && el.getAttribute && el.hasAttribute('data-answer')) sync(Number(el.getAttribute('data-answer')), el);
    });
    document.addEventListener('change', function (ev) {
      var el = ev.target;
      if (el && el.getAttribute && el.hasAttribute('data-answer')) sync(Number(el.getAttribute('data-answer')), el);
    });

    /* --- the pad --- */
    if (pad && pad.getContext) {
      var ctx = pad.getContext('2d');
      ctx.lineWidth = 2.4;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.strokeStyle = '#101828';
      var drawing = false;
      var last = null;

      function point(ev) {
        var r = pad.getBoundingClientRect();
        return { x: (ev.clientX - r.left) * (pad.width / r.width), y: (ev.clientY - r.top) * (pad.height / r.height) };
      }
      pad.addEventListener('pointerdown', function (ev) {
        drawing = true;
        last = point(ev);
        pad.setPointerCapture && pad.setPointerCapture(ev.pointerId);
        ev.preventDefault();
      });
      pad.addEventListener('pointermove', function (ev) {
        if (!drawing) return;
        var at = point(ev);
        ctx.beginPath();
        ctx.moveTo(last.x, last.y);
        ctx.lineTo(at.x, at.y);
        ctx.stroke();
        last = at;
        if (padWrap) padWrap.setAttribute('data-empty', '0');
      });
      ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (t) {
        pad.addEventListener(t, function () { drawing = false; });
      });

      var clear = act.querySelector('[data-act="clear-pad"]');
      if (clear) clear.addEventListener('click', function () {
        ctx.clearRect(0, 0, pad.width, pad.height);
        if (padWrap) padWrap.setAttribute('data-empty', '1');
      });
    }

    document.querySelectorAll('.cf-tab').forEach(function (tab) {
      tab.addEventListener('click', function () {
        mode = tab.getAttribute('data-tab') || 'drawn';
        document.querySelectorAll('.cf-tab').forEach(function (t) { t.setAttribute('aria-selected', t === tab ? 'true' : 'false'); });
        var drawn = document.getElementById('cf-pad-wrap');
        var typed = document.getElementById('cf-typed');
        if (drawn) drawn.hidden = mode !== 'drawn';
        if (typed) typed.hidden = mode !== 'typed';
      });
    });

    /* --- sign --- */
    var signBtn = act.querySelector('[data-act="sign"]');
    var note = document.getElementById('cf-sign-note');
    if (signBtn) {
      signBtn.addEventListener('click', function () {
        say(signError, '');
        document.querySelectorAll('.cf-field-item[data-missing]').forEach(function (it) { it.removeAttribute('data-missing'); });
        var consent = document.getElementById('cf-consent');
        if (consent && !consent.checked) { say(signError, 'Tick the statement above first — it is what makes the mark yours.'); return; }

        /*
         * The blanks are pointed at before anything is sent, because "Answer \"Tenant address\" before signing" is a
         * sentence that means nothing to a person who cannot see which box it came from. `sign()` checks this again —
         * it has to, since this list is only the browser's opinion of the row — and an answer the host filled from
         * the record is excluded because the server substitutes that one itself. A date is excluded for the same
         * reason in the other direction: an empty date box is not a blank the signer forgot, it is the day they sign,
         * and `AgreementService.sign()` stamps it.
         */
        var blanks = (sign.fields || []).filter(function (f) {
          return f.required && !f.locked && f.kind !== 'signature' && f.kind !== 'initials'
            && f.kind !== 'date' && !answers[f.id];
        });
        if (blanks.length) {
          blanks.forEach(function (f) {
            var item = document.querySelector('.cf-field-item[data-field="' + f.id + '"]');
            if (item) item.setAttribute('data-missing', '1');
          });
          say(signError, 'Fill in ' + blanks.length + (blanks.length === 1 ? ' box' : ' boxes') + ' marked below, then sign.');
          return;
        }

        var body = { fields: answers, signatureKind: mode };
        if (mode === 'drawn') {
          if (!pad || (padWrap && padWrap.getAttribute('data-empty') === '1')) {
            say(signError, 'Draw your signature, or choose “Type your name”.');
            return;
          }
          body.signature = pad.toDataURL('image/png');
        } else {
          body.typedName = valueOf('cf-typed-name');
          if (!body.typedName) { say(signError, 'Type your full name exactly as it is printed above.'); return; }
        }

        signBtn.disabled = true;
        say(note, 'Recording your signature…');
        send(urls.sign, body).then(function (out) {
          say(note, (out && out.completed) ? 'That was the last signature. Loading your copy…' : 'Signed. This page is refreshing…');
          window.location.reload();
        }).catch(function (e) {
          signBtn.disabled = false;
          say(note, 'Nothing was signed. Fix what it says below and try again.');
          say(signError, e.message);
          if (e.code === 'missing_answer') {
            var want = String(e.message).replace(/^[^"]*"/, '').replace(/".*$/, '');
            document.querySelectorAll('.cf-field-item').forEach(function (item) {
              var label = item.querySelector('.cf-field-label');
              if (label && String(label.textContent).trim().indexOf(want) === 0) item.setAttribute('data-missing', '1');
            });
          }
        });
      });
    }

    var declineBtn = act.querySelector('[data-act="decline"]');
    if (declineBtn) {
      declineBtn.addEventListener('click', function () {
        var reason = window.prompt('Why are you not signing? The host sees this sentence.', '');
        if (reason === null) return;
        declineBtn.disabled = true;
        send(urls.decline, { reason: reason }).then(function () { window.location.reload(); })
          .catch(function (e) { say(signError, e.message); declineBtn.disabled = false; });
      });
    }

    /* --- while the other parties work --- */
    if (sign.stage === 'signed') poll();

    /**
     * The waiting poll, a quarter-minute apart.
     *
     * It only ever rewrites a chip using the words and classes this page was rendered with (`sign.labels`,
     * `sign.tones`), so a script cannot invent a status the legend has no colour for. Anything bigger than a chip —
     * the last signature arriving, the host voiding the document, the links expiring — reloads instead of
     * paraphrasing, because those change what the page *is* and not just what it says about somebody else.
     */
    function poll() {
      setTimeout(function () {
        get(urls.status).then(function (out) {
          if (!out || !out.parties) { poll(); return; }
          if (out.stage !== sign.stage || out.executed) { window.location.reload(); return; }
          out.parties.forEach(function (p) {
            var li = document.querySelector('#cf-queue li[data-position="' + p.position + '"]');
            if (!li || li.getAttribute('data-status') === p.status) return;
            li.setAttribute('data-status', p.status);
            var chip = li.querySelector('.cf-chip');
            if (!chip) return;
            chip.className = 'cf-chip ' + ((sign.tones || {})[p.status] || 'cf-chip-muted');
            chip.textContent = (sign.labels || {})[p.status] || p.status;
          });
          /* The page told this party somebody signs before them. When the last of those names is signed, the screen
             they are looking at is no longer true, and a chip update cannot say so — reload, and let the server
             render the step they have actually reached. */
          if ((sign.wait || []).length) {
            var stillBehind = out.parties.some(function (p) {
              return sign.wait.indexOf(Number(p.position)) >= 0 && p.status !== 'signed';
            });
            if (!stillBehind) { window.location.reload(); return; }
          }
          poll();
        }).catch(function () { poll(); });
      }, 15000);
    }
  }
}());
