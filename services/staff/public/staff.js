/* AccoFinder staff portal behaviours (progressive: the queue and audit pages work
   without JS; submitting a decision needs JS because the review API is a
   JSON endpoint guarded by the X-Requested-With header).
   Uses window.cfApi / window.cfToast from shared/ui/navbar.js. */
(function () {
  const MIN_REJECT_REASON = 10;

  // --- clickable table rows: <tr data-href="/review/12"> ---------------------
  document.querySelectorAll('tr[data-href]').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('a,button,input,textarea,select')) return;
      window.location.href = row.getAttribute('data-href');
    });
  });

  // --- photos the portal cannot serve yet -----------------------------------
  document.querySelectorAll('img[data-fallback]').forEach((img) => {
    const fail = () => {
      const box = document.createElement('div');
      box.className = 'cf-photo-broken';
      box.textContent = 'photo not served by the portal yet';
      img.replaceWith(box);
    };
    img.addEventListener('error', fail, { once: true });
    if (img.complete && img.naturalWidth === 0) fail();
  });

  // --- moderation forms: approve / reject / takedown / restore ---------------
  document.querySelectorAll('form[data-decision]').forEach((form) => {
    const decision = form.getAttribute('data-decision');
    const listingId = form.getAttribute('data-listing');
    const after = form.getAttribute('data-after') || '/review';
    const needsReason = form.getAttribute('data-reason') === 'required';
    const minReason = Number(form.getAttribute('data-min-reason')) || MIN_REJECT_REASON;
    const errorEl = form.querySelector('.cf-error-text');
    const submit = form.querySelector('button[type="submit"]');

    const show = (msg) => { if (errorEl) { errorEl.textContent = msg; } };

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      show('');
      const field = form.querySelector('[name="reason"]');
      const reason = (field && field.value ? field.value : '').trim();
      if (needsReason && reason.length < minReason) {
        show(`A reason is required for this decision, at least ${minReason} characters — the landlord sees it in the portal.`);
        if (field) field.focus();
        return;
      }
      if (!window.confirm(`Confirm ${decision} of listing #${listingId}?`)) return;

      if (submit) submit.disabled = true;
      try {
        const data = await window.cfApi(`/api/review/${listingId}`, {
          method: 'POST',
          body: { decision, reason },
        });
        window.cfToast(`Listing #${listingId} is now ${data.status}.`);
        window.setTimeout(() => { window.location.href = after; }, 400);
      } catch (err) {
        if (err.status === 409) {
          show('This listing has moved on since this page was opened. Reloading…');
          window.setTimeout(() => { window.location.reload(); }, 1200);
        } else if (err.status === 401) {
          show('Your session expired — sign in again.');
        } else if (err.status === 403) {
          show(err.code === 'invalid_request' ? 'Forbidden request (missing fetch header).' : 'Your account is not allowed to review listings.');
        } else {
          show(err.message || 'The decision could not be saved.');
        }
        if (submit) submit.disabled = false;
      }
    });
  });

  // --- generic staff write: <form data-post action="/api/users/7/suspend"> ---
  document.querySelectorAll('form[data-post]').forEach((form) => {
    const errorEl = form.querySelector('.cf-error-text');
    const submit = form.querySelector('button[type="submit"]');
    const show = (msg) => { if (errorEl) { errorEl.textContent = msg; } };

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      show('');
      const body = {};
      new FormData(form).forEach((value, key) => { body[key] = String(value).trim(); });
      const label = form.getAttribute('data-confirm') || `Post to ${form.action}`;
      if (!window.confirm(label)) return;

      if (submit) submit.disabled = true;
      try {
        await window.cfApi(form.getAttribute('action'), { method: 'POST', body });
        window.cfToast('Saved.');
        window.setTimeout(() => { window.location.reload(); }, 400);
      } catch (err) {
        if (err.status === 401) show('Your session expired — sign in again.');
        else if (err.status === 403) show(err.message || 'Your account is not allowed to do this.');
        else show(err.message || 'The change could not be saved.');
        if (submit) submit.disabled = false;
      }
    });
  });

  // --- live character counter on reject reasons ------------------------------
  document.querySelectorAll('[data-counter]').forEach((textarea) => {
    const target = document.querySelector(textarea.getAttribute('data-counter'));
    const update = () => {
      const len = textarea.value.trim().length;
      const ok = len >= MIN_REJECT_REASON;
      if (target) target.textContent = `${len} / ${MIN_REJECT_REASON} minimum`;
      textarea.classList.toggle('cf-input-error', !ok && len > 0);
    };
    textarea.addEventListener('input', update);
    update();
  });
})();
