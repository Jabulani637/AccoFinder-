/* AccoFinder provider portal behaviour.
   Every form on every page is progressive-enhanced by data attributes only, so the
   markup stays readable without JavaScript. Writes go to the JSON API with
   `X-Requested-With: fetch` + JSON body (docs/CONVENTIONS.md CSRF rule); a local
   pfApi() is used instead of the navbar's cfApi() because it also surfaces the
   per-field `details` of a 422 validation_failed response. */
(function () {
  async function pfApi(path, { method = 'POST', body } = {}) {
    const res = await fetch(path, {
      method,
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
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
  window.pfApi = pfApi;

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
    if (!showErrors(form, err.details) && form) {
      const banner = form.querySelector('[data-form-status]');
      if (banner) { banner.className = 'cf-error-text'; banner.textContent = err.message || 'Could not save.'; }
    }
    if (err.status === 401 || err.code === 'unauthenticated') window.setTimeout(() => { window.location.href = '/'; }, 900);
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
      if (button) { button.disabled = false; button.innerHTML = label; }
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

  document.addEventListener('DOMContentLoaded', () => {
    document.querySelectorAll('form[data-api]').forEach((form) => {
      form.addEventListener('submit', (e) => { e.preventDefault(); submit(form); });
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
})();
