/* AccoFinder payments engine behaviour.
   Every form on every page is progressive-enhanced by data attributes only, so the
   markup stays readable without JavaScript. Writes go to the JSON API with
   `X-Requested-With: fetch` + a JSON body (docs/CONVENTIONS.md CSRF rule); a local
   pmApi() is used instead of the navbar's cfApi() because it also surfaces the
   per-field `details` of a 422 validation_failed response.

   What a browser may send is an id, a checkbox, a plan price (staff only), or — on a rent row — a number
   SMALLER than the balance the server already read off that bill. The amount owed always comes back from
   the server: `RentService.payBill` caps any figure typed here at the bill's own outstanding balance. */
(function () {
  async function pmApi(path, { method = 'POST', body } = {}) {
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
  window.pmApi = pmApi;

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

  function statusOf(form) {
    return form.querySelector('[data-form-status]');
  }

  function fail(form, err) {
    if (!showErrors(form, err.details)) {
      const banner = statusOf(form);
      if (banner) { banner.className = 'cf-error-text'; banner.textContent = err.message || 'Could not save.'; }
      else if (window.cfToast) window.cfToast(err.message || 'Could not save.');
    }
    if (err.status === 401 || err.code === 'unauthenticated') window.setTimeout(() => { window.location.href = '/'; }, 900);
  }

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
    const method = (form.dataset.method || 'POST').toUpperCase();
    clearErrors(form);
    const banner = statusOf(form);
    const button = form.querySelector('button[type="submit"]');
    const label = button ? button.innerHTML : '';
    if (button) { button.disabled = true; button.innerHTML = 'Working…'; }
    try {
      const out = await pmApi(path, { method, body: bodyOf(form) });
      const message = out && out.message ? out.message : 'Done.';
      if (window.cfToast) window.cfToast(message);
      if (banner) { banner.className = 'cf-success'; banner.textContent = message; }
      form.dispatchEvent(new CustomEvent('pm-saved', { detail: out, bubbles: true }));
      const redirect = form.dataset.redirect || (out && out.redirect);
      // A gateway-hosted URL leaves this service; a relative one reloads the ledger.
      if (redirect && redirect !== '.') window.setTimeout(() => { window.location.href = redirect; }, 900);
    } catch (err) {
      fail(form, err);
    } finally {
      if (button) { button.disabled = false; button.innerHTML = label; }
    }
  }

  /** The stub checkout page: outcome buttons are one form each, POSTing to /simulate. */
  function bindSimulate() {
    document.querySelectorAll('[data-simulate]').forEach((btn) => {
      btn.addEventListener('click', async (e) => {
        e.preventDefault();
        const form = btn.closest('form') || document;
        clearErrors(form);
        const banner = statusOf(form);
        const label = btn.innerHTML;
        btn.disabled = true;
        btn.innerHTML = 'Contacting gateway…';
        try {
          const out = await pmApi(btn.dataset.simulate, { method: 'POST', body: { outcome: btn.dataset.outcome || 'success' } });
          if (window.cfToast) window.cfToast(out.message || 'Done.');
          if (banner) { banner.className = 'cf-success'; banner.textContent = out.message || 'Done.'; }
          if (out.status) {
            const pill = document.querySelector('[data-status-pill]');
            if (pill) { pill.textContent = out.status.replace('_', ' '); pill.className = pill.className.replace(/cf-status-\S+/, `cf-status-${out.status}`); }
          }
          if (out.redirect) window.setTimeout(() => { window.location.href = out.redirect; }, 1100);
        } catch (err) {
          fail(form, err);
        } finally {
          btn.disabled = false;
          btn.innerHTML = label;
        }
      });
    });
  }

  /** Receipt "copy reference" — cheap, and people do paste it into support tickets. */
  function bindCopy() {
    document.querySelectorAll('[data-copy]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const text = btn.dataset.copy;
        try {
          await navigator.clipboard.writeText(text);
          if (window.cfToast) window.cfToast('Reference copied');
        } catch (err) {
          if (window.cfToast) window.cfToast(text);
        }
      });
    });
  }

  document.addEventListener('DOMContentLoaded', () => {
    document.querySelectorAll('form[data-api]').forEach((form) => {
      form.addEventListener('submit', (e) => { e.preventDefault(); submit(form); });
    });
    bindSimulate();
    bindCopy();
    document.querySelectorAll('[data-click-row]').forEach((row) => {
      row.addEventListener('click', (e) => {
        if (e.target.closest('a,button')) return;
        window.location.href = row.dataset.clickRow;
      });
    });
  });

  // Ask before a destructive money action (cancel plan, remove card, refund).
  document.addEventListener('click', (e) => {
    const trigger = e.target.closest('[data-confirm]');
    if (trigger && !window.confirm(trigger.dataset.confirm)) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
})();
