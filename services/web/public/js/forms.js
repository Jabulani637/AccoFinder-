/* Apply / withdraw / report — the fetch() versions of forms that already work
   without JavaScript (their action attributes point at the HTML fallbacks). */
(function () {
  'use strict';
  if (!window.CF) return;

  // ---- the apply sheet ----------------------------------------------------
  /* The page is usable without this: "Apply now" is a real link to ?apply=1 and the
     server then renders the dialog with `open`, so the form is simply on screen.
     With JavaScript the same state becomes a modal, and the trigger never navigates. */
  const sheet = document.getElementById('cf-apply-sheet');
  if (sheet && typeof sheet.showModal === 'function') {
    CF.on('[data-cf-apply-open]', 'click', function (e) {
      e.preventDefault();
      sheet.showModal();
    });
    CF.on('[data-cf-apply-close]', 'click', function (e) {
      e.preventDefault();
      sheet.close();
    });
    if (sheet.open) { sheet.close(); sheet.showModal(); }
  }

  // ---- apply for a listing ------------------------------------------------
  const applyForm = document.querySelector('[data-cf-apply]');
  if (applyForm) {
    applyForm.addEventListener('submit', function (e) {
      const body = CF.formData(applyForm);
      const next = body.next || '/applications';
      delete body.next;
      if (!body.message || String(body.message).trim().length < 20) return; // let native validation speak
      e.preventDefault();

      const button = applyForm.querySelector('[type=submit]');
      const errorBox = document.getElementById('cf-apply-error');
      if (errorBox) errorBox.textContent = '';
      if (button) { button.disabled = true; button.textContent = 'Sending…'; }

      CF.post(applyForm.dataset.endpoint, body)
        .then(function (data) {
          CF.toast('Application sent.');
          const target = (data && data.fixture)
            ? '/applications?fixture=1'
            : (data && data.status_url ? data.status_url + '?new=1' : next);
          window.location.assign(target);
        })
        .catch(function (err) {
          if (button) { button.disabled = false; button.textContent = 'Send application'; }
          if (err.code === 'profile_incomplete') {
            const labels = (err.data && err.data.error && err.data.error.details && err.data.error.details.missing_labels) || [];
            if (errorBox) {
              errorBox.innerHTML = 'Your profile is not ready yet. Still needed: '
                + CF.esc(labels.join(', ') || 'your details') + '. '
                + '<a href="/profile">Fill in my profile</a> — nothing is sent or shared until you do.';
            }
            return;
          }
          if (err.status === 409) {
            CF.toast('You already applied for this listing.');
            window.setTimeout(function () { window.location.reload(); }, 900);
            return;
          }
          if (err.status === 401) {
            window.location.assign(applyForm.dataset.login || '/');
            return;
          }
          if (err.status === 403) {
            CF.showErrors(applyForm, { gate: err.message });
            return;
          }
          if (err.status === 400 && err.data && err.data.error && err.data.error.details) {
            CF.showErrors(applyForm, err.data.error.details);
            return;
          }
          CF.showErrors(applyForm, { error: err.message });
        });
    }, false);
  }

  // ---- withdraw an application -------------------------------------------
  CF.on('[data-cf-withdraw]', 'submit', function (e, form) {
    e.preventDefault();
    const button = form.querySelector('[type=submit]');
    if (button) { button.disabled = true; button.textContent = 'Withdrawing…'; }
    CF.post(form.getAttribute('action'), {})
      .then(function () { window.location.assign('/applications'); })
      .catch(function (err) {
        if (button) { button.disabled = false; button.textContent = 'Withdraw'; }
        CF.toast(err.message || 'Could not withdraw that application.');
        window.setTimeout(function () { window.location.reload(); }, 1200);
      });
  });

  // ---- report a listing (stub endpoint, nothing is stored) ----------------
  CF.on('[data-cf-report]', 'submit', function (e, form) {
    e.preventDefault();
    CF.post(form.dataset.endpoint, CF.formData(form))
      .then(function (data) { CF.toast((data && data.message) || 'Report accepted (stub).'); })
      .catch(function (err) { CF.toast(err.message || 'Could not send the report.'); });
  });
})();
