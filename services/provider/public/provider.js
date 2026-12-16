/* AccoFinder provider portal behaviour.
   Every form on every page is progressive-enhanced by data attributes only, so the
   markup stays readable without JavaScript. Writes go to the JSON API with
   `X-Requested-With: fetch` + JSON body (docs/CONVENTIONS.md CSRF rule); a local
   pfApi() is used instead of the navbar's cfApi() because it also surfaces the
   per-field `details` of a 422 validation_failed response. */
(function () {
  /** One reader for both write paths: the platform's `{"error":{…}}` becomes a thrown Error. */
  async function settle(res) {
    const text = await res.text();
    let data = {};
    if (text) { try { data = JSON.parse(text); } catch (err) { data = { raw: text.slice(0, 200) }; } }
    if (!res.ok) {
      const error = new Error((data && data.error && data.error.message) || 'Request failed');
      error.status = res.status;
      error.code = data && data.error && data.error.code;
      error.details = data && data.error && data.error.details;
      throw error;
    }
    return data;
  }

  async function pfApi(path, { method = 'POST', body } = {}) {
    const res = await fetch(path, {
      method,
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return settle(res);
  }
  window.pfApi = pfApi;

  /**
   * Multipart write (Q2). Same CSRF header, and deliberately NO Content-Type: the browser has to
   * fill in the boundary, and anything we type over it makes the body unreadable on the server.
   */
  async function pfUpload(path, formData, { method = 'POST' } = {}) {
    const res = await fetch(path, {
      method,
      credentials: 'include',
      headers: { 'X-Requested-With': 'fetch' },
      body: formData,
    });
    return settle(res);
  }
  window.pfUpload = pfUpload;

  function clearErrors(form) {
    form.querySelectorAll('.cf-error-text[data-for]').forEach((el) => { el.textContent = ''; });
    form.querySelectorAll('.cf-input-error').forEach((el) => el.classList.remove('cf-input-error'));
    const banner = form.querySelector('[data-form-status]');
    if (banner) { banner.className = 'cf-hint'; banner.textContent = ''; }
  }

  function showErrors(form, errors) {
    if (!errors || typeof errors !== 'object' || Array.isArray(errors)) return false;
    let shown = 0;
    for (const [field, message] of Object.entries(errors)) {
      const slot = form.querySelector(`.cf-error-text[data-for="${field}"]`);
      const input = form.querySelector(`[name="${field}"]`);
      if (slot) { slot.textContent = String(message); shown += 1; }
      if (input) input.classList.add('cf-input-error');
    }
    if (!shown) return false;
    const banner = form.querySelector('[data-form-status]');
    if (banner) { banner.className = 'cf-error-text'; banner.textContent = 'Fix the highlighted fields.'; }
    return true;
  }

  function fail(form, err) {
    if (err.status === 409 || err.status === 404) { if (r4(form, err)) return; }
    if (!showErrors(form, err.details) && form) {
      const banner = form.querySelector('[data-form-status]');
      if (banner) { banner.className = 'cf-error-text'; banner.textContent = err.message || 'Could not save.'; }
    }
    if (err.status === 401 || err.code === 'unauthenticated') window.setTimeout(() => { window.location.href = '/'; }, 900);
  }

  /* R4 — the window between reading the page and pressing the button. A 409/404 on a job write
     means the row moved under us, so the app's job is to survive the gap by re-reading, not by
     guessing: ask the API for the job, stop every control that can now only fail, keep what the
     provider typed, and say once what happened. Deliberately NOT done here: rendering a new
     button from JavaScript. The action bars come from the server's `shape()` flags, so the
     sentence links to the page that re-renders them for the new status. */
  const R4_COPY = {
    in_progress: (id) => ({ text: 'This job is already in progress — your notes were not sent.', link: `/jobs/${id}#complete`, linkLabel: 'Open it to mark complete' }),
    completed: () => ({ text: 'This job is already marked complete. The accommodation provider has not confirmed it yet — nothing was changed.' }),
    confirmed: () => ({ text: 'The accommodation provider confirmed this job while you were writing. Your notes were not sent.' }),
    approved: () => ({ text: 'That job is back with the accommodation provider, so it is not on your list. Nothing was changed.', link: '/jobs?state=open', linkLabel: 'See your open jobs' }),
    declined: () => ({ text: 'That job was declined by the accommodation provider. It left your list.' }),
    cancelled: () => ({ text: 'That job was cancelled. It left your list.' }),
    assigned: (id) => ({ text: 'This job is waiting for you to accept it again — nothing was changed.', link: `/jobs/${id}`, linkLabel: 'Open the job' }),
  };

  async function r4(form, err) {
    const path = form && form.dataset ? form.dataset.api : '';
    const match = /^\/api\/jobs\/(\d+)\//.exec(path || '');
    if (!match) return false;
    const jobId = match[1];
    const banner = form.querySelector('[data-form-status]');
    // Every control for this job on this page is now unproven: disable, then let the re-read decide.
    document.querySelectorAll(`form[data-api^="/api/jobs/${jobId}/"] button[type="submit"]`)
      .forEach((b) => { b.disabled = true; b.dataset.stale = '1'; });
    let copy = { text: err.message || 'The job changed while this page was open — nothing was sent.' };
    try {
      const out = await pfApi(`/api/jobs/${jobId}`, { method: 'GET' });
      const job = out && out.job;
      const built = job && R4_COPY[job.status];
      if (built) copy = built(job.id);
    } catch (reRead) {
      // The detail read 404s exactly when the row is no longer ours (a hand-back in another tab).
      if (reRead.status === 404) copy = R4_COPY.approved(jobId);
    }
    if (banner) {
      banner.className = 'cf-error-text';
      banner.textContent = copy.text;
      if (copy.link) {
        const a = document.createElement('a');
        a.href = copy.link;
        a.textContent = copy.linkLabel || 'Open the job';
        banner.appendChild(document.createTextNode(' '));
        banner.appendChild(a);
      }
    }
    return true;
  }

  /** Collect a form into a JSON body (multi-chip pickers live in hidden inputs as CSV). */
  function bodyOf(form) {
    const data = new FormData(form);
    const body = {};
    for (const [key, value] of data.entries()) {
      if (body[key] === undefined) body[key] = value;
      else if (Array.isArray(body[key])) body[key].push(value);
      else body[key] = [body[key], value];
    }
    form.querySelectorAll('input[type="checkbox"][data-bool]').forEach((box) => {
      body[box.name] = box.checked;
    });
    return body;
  }

  async function submit(form) {
    const path = form.dataset.api;
    if (!path) return;
    const method = (form.dataset.method || form.getAttribute('method') || 'POST').toUpperCase();
    clearErrors(form);
    const banner = form.querySelector('[data-form-status]');
    const button = form.querySelector('button[type="submit"]');
    const label = button ? button.innerHTML : '';
    if (button) { button.disabled = true; button.innerHTML = 'Saving…'; }
    try {
      const out = await pfApi(path, { method, body: bodyOf(form) });
      const message = out && out.message ? out.message : 'Saved.';
      if (window.cfToast) window.cfToast(message);
      if (banner) { banner.className = 'cf-success'; banner.textContent = message; }
      const redirect = form.dataset.redirect || (out && out.redirect);
      if (redirect && redirect !== '.') window.setTimeout(() => { window.location.href = redirect; }, 700);
      form.dispatchEvent(new CustomEvent('cf-saved', { detail: out, bubbles: true }));
    } catch (err) {
      fail(form, err);
    } finally {
      if (button) {
        button.innerHTML = label;
        // A stale refusal (r4) locked every control for this job; the round trip ending must
        // not unlock it again, or a second press sends words against a row I no longer own.
        if (button.dataset.stale !== '1') button.disabled = false;
      }
    }
  }

  /** .pf-chips picker: chips toggle, the hidden input keeps the CSV of picked ids. */
  function bindChips() {
    document.querySelectorAll('[data-chips]').forEach((wrap) => {
      const scope = wrap.closest('form') || document;
      const target = wrap.dataset.chipsTarget ? scope.querySelector(wrap.dataset.chipsTarget) : scope.querySelector('input[type="hidden"]');
      const sync = () => {
        if (!target) return;
        target.value = Array.from(wrap.querySelectorAll('.cf-chip.selected'))
          .map((chip) => chip.dataset.value).filter(Boolean).join(',');
      };
      wrap.addEventListener('click', (e) => {
        const chip = e.target.closest('.cf-chip');
        if (!chip) return;
        chip.classList.toggle('selected');
        sync();
      });
      sync();
    });
  }

  /** The availability switch writes immediately: PUT /api/mine/availability. */
  function bindSwitches() {
    document.querySelectorAll('input[data-switch]').forEach((box) => {
      box.addEventListener('change', async () => {
        try {
          const out = await pfApi(box.dataset.switch, { method: 'PUT', body: { available: box.checked } });
          if (window.cfToast) window.cfToast(out.message || 'Saved.');
          const label = box.closest('.pf-switch');
          const text = label && label.querySelector('[data-switch-label]');
          if (text) text.textContent = box.checked ? 'Available for work' : 'Not taking jobs right now';
          // Keep the profile form's hidden copy in step, so "Save profile" can never
          // silently flip availability back to what the page was rendered with.
          const form = box.closest('form');
          const hidden = form && form.querySelector('input[type="hidden"][name="available"]');
          if (hidden) hidden.value = box.checked ? 'true' : 'false';
        } catch (err) {
          box.checked = !box.checked;
          if (window.cfToast) window.cfToast(err.message || 'Could not update availability');
        }
      });
    });
  }

  /* Evidence (Q2) — the one card on the desk that is not a JSON form. A photo is posted on its own,
     so a single oversized file cannot take three good ones down with it, and every state the card
     can be in after a response is drawn from the server's own payload: which photos exist, who may
     delete them, whether the window (R5) is still open, and the sentence that says why not.
     Deliberately absent: a fake progress bar, and any control the payload did not grant. */
  const PHOTO_CONFIRM = 'Delete this photo? The accommodation provider reads a job’s evidence as it was sent.';

  function evidenceCard(el) {
    return el.closest('[data-evidence-job]');
  }

  function photoItem(photo) {
    const li = document.createElement('li');
    li.className = 'pf-evidence-item';
    li.dataset.photoId = photo.id;
    const link = document.createElement('a');
    link.href = photo.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    const img = document.createElement('img');
    img.src = photo.url;
    img.loading = 'lazy';
    img.alt = `Photo added ${photo.added_at_label} by ${photo.added_by_name}`;
    link.appendChild(img);
    const meta = document.createElement('div');
    meta.className = 'pf-evidence-meta';
    const when = document.createElement('span');
    when.className = 'small muted';
    when.textContent = photo.added_at_label;
    const who = document.createElement('span');
    who.className = 'small muted';
    who.textContent = photo.added_by_name;
    meta.append(when, who);
    if (photo.can_delete) {
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'cf-btn cf-btn-sm cf-btn-danger';
      del.dataset.photoDelete = photo.delete_url;
      del.dataset.confirm = PHOTO_CONFIRM;
      del.textContent = 'Delete';
      meta.appendChild(del);
    }
    li.append(link, meta);
    return li;
  }

  /** Redraw the card from a photo response. The payload is the only source of what is allowed. */
  function renderEvidence(card, payload) {
    if (!card || !payload || !payload.photos) return;
    const strip = card.querySelector('[data-evidence-strip]');
    if (strip) strip.replaceChildren(...payload.photos.map(photoItem));
    const count = card.querySelector('[data-evidence-count]');
    if (count) count.textContent = payload.count_label || '';
    const note = card.querySelector('[data-evidence-note]');
    if (note) {
      note.textContent = payload.note || '';
      note.hidden = !payload.note;
      note.classList.toggle('is-empty', payload.photos.length === 0);
      note.classList.remove('is-error');
    }
    const form = card.querySelector('form[data-upload]');
    if (!form) return;
    // Closed window or full cap: the control goes, exactly as the server-rendered card omits it.
    if (!payload.window_open || payload.remaining <= 0) { form.remove(); return; }
    const label = form.querySelector('[data-evidence-label]');
    if (label && payload.add_label) label.textContent = payload.add_label;
  }

  async function refreshEvidence(card) {
    const url = `/api/jobs/${card.dataset.evidenceJob}/photos`;
    try { renderEvidence(card, await pfApi(url, { method: 'GET' })); }
    catch (err) { /* the page is already wrong about something else; the press will say which */ }
  }

  /** "4 of 6 uploaded — 1 too large, 1 not an image" (3-states/01 §Writes). */
  function uploadSummary(added, total, refusals, notSent) {
    const parts = [];
    if (refusals.length) {
      const tally = new Map();
      for (const line of refusals) tally.set(line, (tally.get(line) || 0) + 1);
      parts.push(Array.from(tally, ([line, n]) => (n > 1 ? `${n} refused: ${line}` : line)).join('; '));
    }
    if (notSent) parts.push(`${notSent} not sent`);
    return `${added} of ${total} uploaded${parts.length ? ` — ${parts.join('; ')}` : ''}`;
  }

  async function uploadPhotos(form) {
    const card = evidenceCard(form);
    const path = form.dataset.upload;
    const input = form.querySelector('input[type="file"]');
    const status = form.querySelector('[data-form-status]');
    const button = form.querySelector('button[type="submit"]');
    const files = Array.from((input && input.files) || []);
    const say = (className, text) => { if (status) { status.className = className; status.textContent = text; } };
    if (!files.length) { say('cf-error-text', 'Choose a photo first.'); return; }

    // One press, one request per file: the desk budgets 1.5-2 s for a page, and an upload is
    // neither a page nor a mistake to repeat — so the control stays dead until the last answer.
    if (button) button.disabled = true;
    const refusals = [];
    let added = 0;
    let notSent = 0;
    let last = null;
    let stop = false;
    for (const file of files) {
      if (stop) { notSent += 1; continue; }
      say('cf-hint', `Uploading ${added + refusals.length + 1} of ${files.length} — ${file.name}`);
      const body = new FormData();
      body.append('photos', file, file.name);
      try {
        last = await pfUpload(path, body);
        added += 1;
      } catch (err) {
        refusals.push(err.message || 'refused');
        // 415/413 are about this file, so the next one may still land. 409/422 are about the job:
        // its window closed or its cap is full, and every remaining file would hear the same.
        if (err.status === 409 || err.status === 422) stop = true;
      }
    }

    const line = uploadSummary(added, files.length, refusals, notSent);
    if (added) {
      if (input) input.value = '';
      if (window.cfToast) window.cfToast(line);
    }
    say(refusals.length ? 'cf-error-text' : 'cf-success', line);
    if (last) renderEvidence(card, last);
    // A state refusal means the page is behind the row: re-read the card rather than guess it.
    if (stop) await refreshEvidence(card);
    if (button && button.isConnected) button.disabled = false;
  }

  async function deletePhoto(button) {
    const card = evidenceCard(button);
    button.disabled = true;
    try {
      const out = await pfApi(button.dataset.photoDelete, { method: 'DELETE' });
      renderEvidence(card, out);
      if (window.cfToast) window.cfToast(out.message || 'Photo removed.');
    } catch (err) {
      button.disabled = false;
      if (err.status === 409 || err.status === 404) await refreshEvidence(card);
      const note = card && card.querySelector('[data-evidence-note]');
      if (note) {
        note.hidden = false;
        note.textContent = err.message || 'Could not delete that photo.';
        note.classList.add('is-error');
      } else if (window.cfToast) window.cfToast(err.message || 'Could not delete that photo.');
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    document.querySelectorAll('form[data-api]').forEach((form) => {
      form.addEventListener('submit', (e) => { e.preventDefault(); submit(form); });
    });
    document.querySelectorAll('form[data-upload]').forEach((form) => {
      form.addEventListener('submit', (e) => { e.preventDefault(); uploadPhotos(form); });
    });
    // The server-rendered Delete buttons predate any upload, so photoItem() never touched them.
    // Stamp the same sentence here — one source (PHOTO_CONFIRM) for both the static and redrawn strip.
    document.querySelectorAll('[data-photo-delete]').forEach((button) => {
      if (!button.dataset.confirm) button.dataset.confirm = PHOTO_CONFIRM;
    });
    bindChips();
    bindSwitches();
    document.querySelectorAll('tr[data-click-row], [data-click-row]').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('a,button')) return;
        window.location.href = row.dataset.clickRow;
      });
    });
  });

  // Ask before handing a job back to the landlord (destructive-ish, one click away).
  document.addEventListener('click', (e) => {
    const trigger = e.target.closest('[data-confirm]');
    if (trigger && !window.confirm(trigger.dataset.confirm)) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  /** Photo delete, by delegation: the strip is redrawn from responses, so its buttons are new nodes. */
  document.addEventListener('click', (e) => {
    const button = e.target.closest('[data-photo-delete]');
    if (!button || e.defaultPrevented) return;
    e.preventDefault();
    deletePhoto(button);
  });
})();
