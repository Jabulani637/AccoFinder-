/* Bulk apply — the search results page is a real <form method="post" action="/bulk-apply">;
   this file only keeps the live count honest and keeps the member on the page long enough to
   see which place got what. With JavaScript off the same tick-boxes post to the same answer. */
(function () {
  'use strict';
  if (!window.CF) return;

  const form = document.querySelector('[data-cf-bulk]');
  if (!form) return;

  const ticks = Array.prototype.slice.call(form.querySelectorAll('[data-cf-bulk-tick]'));
  const countBox = form.querySelector('[data-cf-bulk-count]');
  const plural = form.querySelector('[data-cf-bulk-plural]');
  const errorBox = form.querySelector('[data-cf-bulk-error]');
  const sendBtn = form.querySelector('[type=submit]');

  function chosen() {
    return ticks.filter(function (box) { return box.checked; });
  }

  function repaint() {
    const n = chosen().length;
    if (countBox) countBox.textContent = String(n);
    if (plural) plural.textContent = n === 1 ? '' : 's';
    /* Pattern library 06 rule 5: a disabled control says why. Only this script disables it —
       with scripting off the button is always live and the server still answers "tick one". */
    if (sendBtn) {
      sendBtn.disabled = n === 0;
      if (n === 0) sendBtn.title = 'Tick at least one place below to send an application.';
      else sendBtn.removeAttribute('title');
    }
  }

  ticks.forEach(function (box) {
    box.addEventListener('change', repaint);
  });
  repaint();

  /** Each tick's card becomes its outcome, so a partly-failed run reads as a list, not a guess. */
  function showOutcomes(results) {
    results.forEach(function (row) {
      const box = ticks.filter(function (b) { return b.value === String(row.listing_id); })[0];
      if (!box) return;
      const label = box.closest('.cf-act').querySelector('.cf-act-label');
      if (!label) return;
      const text = row.outcome === 'applied' ? 'Sent'
        : row.outcome === 'already_applied' ? 'Already applied'
          : 'Not available';
      label.textContent = text;
      box.closest('.cf-act').classList.add('cf-act-' + row.outcome);
      box.disabled = true;
    });
  }

  function fail(message, linkHref, linkText) {
    if (!errorBox) return;
    errorBox.textContent = '';
    errorBox.appendChild(document.createTextNode(message + ' '));
    if (linkHref) {
      const a = document.createElement('a');
      a.href = linkHref;
      a.textContent = linkText;
      errorBox.appendChild(a);
    }
  }

  form.addEventListener('submit', function (e) {
    if (errorBox) errorBox.textContent = '';
    const picked = chosen();
    if (!picked.length) {
      e.preventDefault();
      fail('Tick at least one place above before you send.');
      return;
    }

    const body = CF.formData(form);
    if (!body.message || String(body.message).trim().length < 20) {
      e.preventDefault();
      fail('Tell the accommodation providers a little more — at least 20 characters.');
      return;
    }

    e.preventDefault();
    const button = form.querySelector('[type=submit]');
    const wasOn = button ? button.textContent : '';
    if (button) { button.disabled = true; button.textContent = 'Sending…'; }

    CF.post('/api/listings/bulk-apply', body)
      .then(function (data) {
        const results = (data && data.results) || [];
        const sent = (data && data.applied) || 0;
        showOutcomes(results);
        repaint();
        CF.toast(sent
          ? sent + (sent === 1 ? ' application sent.' : ' applications sent.')
          : 'Nothing was sent — you had already applied to those places.');
        window.setTimeout(function () {
          window.location.assign((data && data.redirect_url) || '/applications');
        }, 1100);
      })
      .catch(function (err) {
        if (button) { button.disabled = false; button.textContent = wasOn || 'Send applications'; }
        if (err.code === 'profile_incomplete') {
          const details = err.data && err.data.error && err.data.error.details;
          const labels = (details && details.missing_labels) || [];
          fail('Your profile is not ready yet. Still needed: ' + (labels.join(', ') || 'your details') + '.',
            '/profile', 'Fill in my profile');
          return;
        }
        if (err.status === 401) { window.location.assign('/'); return; }
        fail(err.message || 'Could not send those applications.');
      });
  }, false);
})();
