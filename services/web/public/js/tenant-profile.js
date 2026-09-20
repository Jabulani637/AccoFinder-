/* Landlord details — the fetch() version of the form whose action is
   /tenant-profile. That fallback re-renders with per-field messages, so this
   script only saves a page reload; the rules are the same either way
   (src/models/TenantProfile.js locally, services/account always). */
(function () {
  'use strict';
  if (!window.CF) return;

  const form = document.querySelector('[data-cf-tenant]');
  if (!form) return;

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    const button = form.querySelector('[type=submit]');
    const errorBox = form.querySelector('.cf-form-error');
    if (errorBox) errorBox.textContent = '';
    if (button) { button.disabled = true; button.textContent = 'Saving…'; }

    const body = CF.formData(form);
    // An untouched secret field is not an edit: the placeholder is a mask, not a value.
    if (!body.id_number) delete body.id_number;

    CF.post(form.dataset.endpoint, body)
      .then(function (reply) {
        const meter = document.querySelector('.cf-meter');
        const percent = reply && reply.readiness && Number.isFinite(reply.readiness.percent)
          ? reply.readiness.percent : null;
        if (meter && percent !== null) {
          meter.querySelector('span').style.width = percent + '%';
          meter.setAttribute('aria-valuenow', String(percent));
          meter.classList.toggle('cf-meter-full', percent >= 100);
        }
        const badge = document.querySelector('.cf-card-head .cf-status');
        if (badge && percent !== null) badge.textContent = percent + '% ready';
        CF.toast('Your details are saved.');
        if (button) button.textContent = 'Save details';
      })
      .catch(function (err) {
        if (button) { button.disabled = false; button.textContent = 'Save details'; }
        if (err.status === 401) { window.location.assign('/'); return; }
        if (err.status === 400 && err.data && err.data.error && err.data.error.details) {
          const details = err.data.error.details;
          CF.showErrors(form, details);
          // The browser cannot scroll to a message it has not been told about: focus the
          // first field that account refused.
          const first = Object.keys(details)[0];
          const target = form.querySelector('[name="' + first + '"]');
          if (target) target.focus();
          return;
        }
        CF.showErrors(form, { error: err.message });
      });
    }, false);
})();
