/* Applying for a desk — the fetch() face of the forms whose action is /become-host or /become-provider.
 *
 * That fallback is the real thing: the same multipart body, the same fields, the same rules on the server.
 * What this script buys is a submit that does not throw away a long form when one field is wrong. The refusal
 * comes back as {error: {details: {field: sentence}}} and is printed under the field it names, which is the
 * one reason the page is worth upgrading.
 *
 * Deliberately absent: validation. A required field is marked in the HTML so the browser can say "fill this
 * in" before sending, but nothing here decides whether an ID number is well formed or whether a document type
 * fits a capacity — services/account/src/Models/RoleApplication.php decides that, and a second opinion from
 * the browser is how the two drift apart. The only local check is the file size, because a 40 MB photo of a
 * title deed costs a phone its signal before anybody can say no.
 */
(function () {
  'use strict';
  if (!window.CF) return;

  const form = document.querySelector('[data-cf-desk]');
  if (!form) return;

  const summary = form.querySelector('[data-desk-summary]');
  const progress = form.querySelector('[data-desk-progress]');
  const endpoint = form.dataset.endpoint || '/api/desk-applications/host';

  function slot(name) {
    return document.getElementById('cf-desk-' + name + '-err');
  }

  /**
   * The control a refusal is about. account names its refusals by the key it reads, which for a box group
   * is the plain `services` even though the inputs carry the array spelling (`services[]`) that PHP needs to
   * receive more than one tick — so both spellings are tried before giving up on the field.
   */
  function controlOf(name) {
    const clean = String(name).replace(/"/g, '');
    return form.querySelector('[name="' + clean + '"]') || form.querySelector('[name="' + clean + '[]"]');
  }

  function clear() {
    Array.prototype.forEach.call(form.querySelectorAll('.cf-field-error'), function (box) {
      box.hidden = true;
      box.textContent = '';
    });
    Array.prototype.forEach.call(form.querySelectorAll('[aria-invalid]'), function (control) {
      control.removeAttribute('aria-invalid');
    });
    if (summary) { summary.hidden = true; summary.textContent = ''; }
  }

  /** One message, in the place it belongs: the field if it is on this page, the box at the top if not. */
  function show(name, message) {
    const box = slot(name);
    if (box) {
      box.textContent = message;
      box.hidden = false;
      const control = controlOf(name);
      if (control) control.setAttribute('aria-invalid', 'true');
      return;
    }
    if (summary) {
      summary.hidden = false;
      summary.textContent = (summary.textContent ? summary.textContent + ' ' : '') + message;
    }
  }

  // ---- a document that will not fit is said so before the upload starts -----------------------------
  Array.prototype.forEach.call(form.querySelectorAll('input[type=file]'), function (input) {
    const max = Number(input.dataset.maxBytes || 0);
    if (!max) return;
    input.addEventListener('change', function () {
      const file = input.files && input.files[0];
      const name = input.getAttribute('name');
      if (file && file.size > max) {
        input.value = '';
        show(name, 'That file is ' + Math.round(file.size / 1048576) + ' MB. Ten or less, please — a photo of a document is not a scan at 600 dpi.');
        return;
      }
      const box = slot(name);
      if (box) { box.hidden = true; box.textContent = ''; }
      const note = form.querySelector('[data-desk-file-note]');
      if (note && file) note.textContent = 'Ready to send: ' + file.name + ' (' + Math.max(1, Math.round(file.size / 1024)) + ' kB).';
    });
  });

  // ---- the two fields that answer to another choice --------------------------------------------------
  /* `data-show-if` hides a field that only applies to one answer; `data-follows` + `data-accepts` grey out
     the documents that cannot prove the capacity that was picked. Both are conveniences: without this script
     every field is visible, and account still refuses the combination that does not work. */
  Array.prototype.forEach.call(form.querySelectorAll('[data-show-if]'), function (wrap) {
    const driver = form.querySelector('[name="' + wrap.dataset.showIf + '"]');
    if (!driver) return;
    const except = (wrap.dataset.showUnless || '').split(',').filter(Boolean);
    const sync = function () {
      const value = driver.value;
      wrap.hidden = except.length ? except.indexOf(value) !== -1 : value === '';
    };
    driver.addEventListener('change', sync);
    sync();
  });

  Array.prototype.forEach.call(form.querySelectorAll('select[data-accepts]'), function (select) {
    let table = null;
    try { table = JSON.parse(select.dataset.accepts); } catch (e) { return; }
    const driver = form.querySelector('[name="' + select.dataset.follows + '"]');
    if (!driver) return;
    const labels = {};
    Array.prototype.forEach.call(select.options, function (option) { labels[option.value] = option.textContent; });
    const sync = function () {
      const allowed = table[driver.value];
      Array.prototype.forEach.call(select.options, function (option) {
        if (!option.value) return;
        const ok = !allowed || allowed.indexOf(option.value) !== -1;
        option.disabled = !ok;
        option.textContent = labels[option.value] + (ok ? '' : ' — not accepted for this choice');
      });
      if (select.value && allowed && allowed.indexOf(select.value) === -1) select.value = '';
    };
    driver.addEventListener('change', sync);
    sync();
  });

  // ---- send ------------------------------------------------------------------------------------------
  form.addEventListener('submit', function (e) {
    const submitter = e.submitter;
    const isDraft = (submitter && submitter.name === 'save')
      || (submitter && (submitter.formAction || '').indexOf('save=draft') !== -1);
    e.preventDefault();
    clear();

    const buttons = form.querySelectorAll('[type=submit]');
    Array.prototype.forEach.call(buttons, function (b) { b.disabled = true; });
    const button = submitter || buttons[buttons.length - 1];
    const wasLabel = button ? button.textContent : '';
    if (button) button.textContent = isDraft ? 'Saving…' : 'Sending…';
    if (progress) progress.hidden = !isDraft;

    const url = endpoint + (isDraft ? (endpoint.indexOf('?') === -1 ? '?save=draft' : '&save=draft') : '');
    fetch(url, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-Requested-With': 'fetch', accept: 'application/json' },
      body: typeof FormData === 'function' ? new FormData(form, submitter) : null,
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          const err = new Error((data.error && data.error.message) || 'Could not send your application.');
          err.status = res.status;
          err.details = data.error && (data.error.details || data.error.fields);
          throw err;
        }
        return data;
      });
    }).then(function (data) {
      const status = (data.application || {}).status;
      if (CF.toast) {
        CF.toast(isDraft
          ? 'Saved. Nothing has been sent yet.'
          : (status === 'approved' ? 'Approved — your desk is open.' : 'Sent. A person is going to read it.'));
      }
      window.location.assign(form.dataset.statusUrl || '/desk-applications');
    }).catch(function (err) {
      if (progress) progress.hidden = true;
      Array.prototype.forEach.call(buttons, function (b) { b.disabled = false; });
      if (button) button.textContent = wasLabel;

      if (err.status === 401) { window.location.assign('/profile'); return; }
      if (err.status === 409) {
        show('form', err.message);
        return;
      }
      if (err.details && typeof err.details === 'object') {
        let first = null;
        Object.keys(err.details).forEach(function (name) {
          show(name, err.details[name]);
          if (!first) first = name;
        });
        const control = first && form.querySelector('[name="' + first.replace(/"/g, '') + '"]');
        if (control && control.focus) control.focus();
        if (control && control.scrollIntoView) control.scrollIntoView({ block: 'center', behavior: 'smooth' });
        return;
      }
      show('form', err.message);
    });
  }, false);
})();
