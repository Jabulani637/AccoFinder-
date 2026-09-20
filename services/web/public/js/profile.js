/* My profile — the fetch() version of a form that already works without it
   (its action posts urlencoded to /profile, which answers with a flash). */
(function () {
  'use strict';
  if (!window.CF) return;

  const form = document.querySelector('[data-cf-profile]');
  if (!form) return;

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    const button = form.querySelector('[type=submit]');
    const errorBox = form.querySelector('.cf-form-error');
    if (errorBox) errorBox.textContent = '';
    if (button) { button.disabled = true; button.textContent = 'Saving…'; }

    CF.post(form.dataset.endpoint, CF.formData(form))
      .then(function () {
        CF.toast('Profile saved.');
        if (button) button.textContent = 'Save';
      })
      .catch(function (err) {
        if (button) { button.disabled = false; button.textContent = 'Save'; }
        if (err.status === 401) { window.location.assign('/'); return; }
        if (err.status === 400 && err.data && err.data.error && err.data.error.details) {
          CF.showErrors(form, err.data.error.details);
          return;
        }
        CF.showErrors(form, { error: err.message });
      });
    }, false);
})();
