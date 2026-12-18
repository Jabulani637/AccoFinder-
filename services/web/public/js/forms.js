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

  // ---- confirm an acceptance ----------------------------------------------
  /* Two pages carry this button — the list and the tracker — so the redirect comes from the answer rather
     than being guessed here: /api/applications/:id/confirm says which application it wrote, and the tracker
     is where the fourth rail step lights up. The no-JS face posts to the same service call. */
  CF.on('[data-cf-confirm]', 'submit', function (e, form) {
    e.preventDefault();
    const button = form.querySelector('[type=submit]');
    const label = button ? button.textContent : '';
    if (button) { button.disabled = true; button.textContent = 'Confirming…'; }
    CF.post(form.getAttribute('action').replace('/applications/', '/api/applications/'), {})
      .then(function (data) {
        CF.toast(data && data.confirmed === false
          ? 'That acceptance was already confirmed.'
          : 'Confirmed — you are on the residents list.');
        window.location.assign((data && data.redirect_url) || '/applications');
      })
      .catch(function (err) {
        if (button) { button.disabled = false; button.textContent = label; }
        CF.toast(err.message || 'Could not confirm that acceptance.');
      });
  });

  // ---- make an offer (hybrid pricing, brief §2) ---------------------------
  /* The same two faces as applying: this handler posts JSON to /api/listings/:id/offer, and the
     form's own `action` still works with scripting off. Both go to the same service call, so a
     seeker on a phone and a seeker on a 2013 browser cannot end up in two different thread states.
     Nothing about the number is validated here beyond "is there one": range, lease floor and the
     round cap are portal's rules, and a page that guessed them would disagree with the machine. */
  CF.on('[data-cf-offer]', 'submit', function (e, form) {
    const body = CF.formData(form);
    delete body.next;
    if (!body.rent_zar) return; // let native validation speak, as the apply form does
    e.preventDefault();

    const button = form.querySelector('[type=submit]');
    const errorBox = document.getElementById('cf-offer-error');
    if (errorBox) errorBox.textContent = '';
    if (button) { button.disabled = true; button.textContent = 'Sending offer…'; }

    CF.post(form.dataset.endpoint, body)
      .then(function (data) {
        // portal's sentence, not a local constant: whether the number was accepted on the spot or is
        // with the landlord is a fact about the thread, and the two readings must not diverge.
        CF.toast((data && data.message) || 'Offer sent.');
        window.location.assign((data && data.status_url) || '/offers');
      })
      .catch(function (err) {
        if (button) { button.disabled = false; button.textContent = 'Send offer'; }
        if (err.code === 'profile_incomplete') {
          const labels = (err.data && err.data.error && err.data.error.details
            && err.data.error.details.missing_labels) || [];
          if (errorBox) {
            errorBox.innerHTML = 'Your profile is not ready to offer with. Still needed: '
              + CF.esc(labels.join(', ') || 'your details') + '. '
              + '<a href="/profile">Fill in my profile</a> — nothing is sent or shared until you do.';
          }
          return;
        }
        if (err.status === 401) {
          window.location.assign(form.dataset.login || '/');
          return;
        }
        if (err.status === 400 && err.data && err.data.error && err.data.error.details) {
          CF.showErrors(form, err.data.error.details);
          return;
        }
        // 409 (cap spent, mode changed, a thread already open) and everything else: say why and stay
        // put, because the seeker's number is still worth keeping on the screen.
        CF.showErrors(form, { error: err.message || 'That offer could not be sent.' });
      });
  });

  // ---- answer a counter, accept, or withdraw ------------------------------
  /* Three forms, one handler: each carries its own hidden `action`, so `CF.formData` cannot pick
     the wrong button's value the way a shared form with three submit buttons would. */
  CF.on('[data-cf-offer-reply]', 'submit', function (e, form) {
    e.preventDefault();
    const button = form.querySelector('[type=submit]');
    const label = button ? button.textContent : 'Done';
    if (button) { button.disabled = true; button.textContent = 'Sending…'; }

    CF.post(form.dataset.endpoint || form.getAttribute('action'), CF.formData(form))
      .then(function (data) {
        CF.toast((data && data.message) || 'Done.');
        window.location.assign((data && data.status_url) || window.location.pathname);
      })
      .catch(function (err) {
        if (button) { button.disabled = false; button.textContent = label; }
        if (err.status === 401) { window.location.assign('/'); return; }
        if (err.status === 400 && err.data && err.data.error && err.data.error.details) {
          CF.showErrors(form, err.data.error.details);
          return;
        }
        // A 409 here means the turn moved under the seeker — the landlord answered while the page was
        // open. The reload is the point: the page they are looking at is the stale one.
        CF.toast(err.message || 'That answer could not be sent.');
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
