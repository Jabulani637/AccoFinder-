/* Listing-card action row: quick apply + share link copy. Progressive
   enhancement — without this file the Apply slot is a normal link to the
   listing's own apply form and View/Share still resolve to real pages. */
(function () {
  'use strict';
  if (!window.CF) return;

  const OPEN = '.cf-modal-backdrop';

  function prefill(link) {
    const title = link.dataset.title || 'this listing';
    const city = link.dataset.city ? ' in ' + link.dataset.city : '';
    return 'Hello, I would like to apply for ' + title + city
      + '. I am looking for a long-term rental and am happy to share references and arrange a viewing.';
  }

  function dialog(link) {
    const wrap = document.createElement('div');
    wrap.className = 'cf-modal-backdrop';
    wrap.innerHTML = [
      '<div class="cf-modal" role="dialog" aria-modal="true" aria-label="Apply for this listing">',
      '<div class="cf-modal-head"><strong>Quick apply</strong>',
      '<button type="button" class="cf-modal-x" aria-label="Close">✕</button></div>',
      '<div class="cf-modal-body">',
      '<div class="cf-modal-card"><span class="cf-truncate">',
      '<strong>' + CF.esc(link.dataset.title || '') + '</strong>',
      '<span class="small muted"> · ' + CF.esc(link.dataset.city || '') + '</span></span>',
      '<span class="cf-price">' + CF.esc(link.dataset.price || '') + '</span></div>',
      '<form novalidate>',
      '<label class="cf-label" for="qa-message">Message to the landlord</label>',
      '<textarea id="qa-message" class="cf-textarea" name="message" maxlength="2000" required',
      ' placeholder="e.g. I am a contract developer moving for work in November. Two adults, no car."></textarea>',
      '<label class="cf-label" for="qa-move">Preferred move-in date</label>',
      '<input id="qa-move" class="cf-input" type="date" name="move_in_date">',
      '<label class="cf-label" for="qa-occ">Occupants</label>',
      '<input id="qa-occ" class="cf-input" type="number" name="occupants" min="1" max="20" value="1" required>',
      '<p class="cf-form-error" aria-live="polite"></p>',
      '<button class="cf-btn cf-btn-primary cf-btn-block" type="submit">Send application</button>',
      '<p class="small muted">By applying you agree your details are shared with this landlord and our review team.</p>',
      '</form></div></div>',
    ].join('');

    const form = wrap.querySelector('form');
    form.elements.message.value = prefill(link);
    if (/^\d{4}-\d{2}-\d{2}$/.test(link.dataset.moveIn || '')) {
      form.elements.move_in_date.min = link.dataset.moveIn;
      form.elements.move_in_date.value = link.dataset.moveIn;
    }
    return wrap;
  }

  let current = null;
  let opener = null;

  function close() {
    if (!current) return;
    current.remove();
    current = null;
    document.removeEventListener('keydown', onKey, true);
    if (opener && opener.isConnected) opener.focus();
    opener = null;
  }

  function onKey(e) {
    if (e.key === 'Escape') close();
  }

  function markApplied(link, status) {
    const done = document.createElement('a');
    done.className = 'cf-act cf-act-applied';
    done.href = '/applications';
    done.rel = 'nofollow';
    done.title = 'Your application for this listing is ' + (status || 'pending');
    done.innerHTML = '<span class="cf-act-ic" aria-hidden="true">✓</span>'
      + '<span class="cf-act-label">' + CF.esc({ pending: 'Applied', accepted: 'Accepted', declined: 'Declined', withdrawn: 'Withdrawn' }[status] || 'Applied') + '</span>';
    link.replaceWith(done);
  }

  function openFor(link) {
    close();
    opener = link;
    current = dialog(link);
    document.body.appendChild(current);
    document.addEventListener('keydown', onKey, true);

    const first = current.querySelector('#qa-message');
    if (first) { first.focus(); first.setSelectionRange(first.value.length, first.value.length); }

    current.addEventListener('click', function (e) {
      if (e.target === current || e.target.closest('.cf-modal-x')) close();
    });

    current.querySelector('form').addEventListener('submit', function (e) {
      e.preventDefault();
      const form = e.target;
      const body = CF.formData(form);
      const errorBox = form.querySelector('.cf-form-error');
      const button = form.querySelector('[type=submit]');
      errorBox.textContent = '';
      if (!body.message || body.message.trim().length < 20) {
        errorBox.textContent = 'Tell the landlord a little more — at least 20 characters.';
        return;
      }
      button.disabled = true;
      button.textContent = 'Sending…';

      CF.post(link.dataset.endpoint, body)
        .then(function (data) {
          close();
          markApplied(link, data && data.status);
          CF.toast((data && data.fixture)
            ? 'Application sent (demo listing — nothing was written to the database).'
            : 'Application sent — the landlord will see it in their portal.');
        })
        .catch(function (err) {
          if (!current) return;
          button.disabled = false;
          button.textContent = 'Send application';
          if (err.code === 'profile_incomplete') {
            const details = err.data && err.data.error && err.data.error.details;
            const labels = (details && details.missing_labels) || [];
            errorBox.innerHTML = 'Your profile is not ready yet. Still needed: '
              + CF.esc(labels.join(', ') || 'your details') + '. '
              + '<a href="/profile">Fill in my profile</a> — nothing was sent.';
            return;
          }
          if (err.status === 409) {
            close();
            markApplied(link, err.data && err.data.error && err.data.error.details && err.data.error.details.status);
            CF.toast('You already applied for this listing.');
            return;
          }
          if (err.status === 401 || err.status === 403) {
            close();
            window.location.assign(link.getAttribute('href'));
            return;
          }
          const details = err.data && err.data.error && err.data.error.details;
          errorBox.textContent = (details && (details.message || details.occupants || details.move_in_date))
            || err.message || 'Could not send the application.';
        });
    }, false);
  }

  CF.on('[data-cf-quick-apply]', 'click', function (e, link) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; // let the browser open the real link
    e.preventDefault();
    openFor(link);
  });

  // ---- Share: copy the listing's public link ------------------------------
  function copy(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () { return true; }, function () { return legacy(text); });
    }
    return Promise.resolve(legacy(text));
  }

  function legacy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', 'readonly');
    ta.className = 'cf-visually-hidden';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    ta.remove();
    return ok;
  }

  CF.on('[data-cf-share]', 'click', function (e, button) {
    e.preventDefault();
    const url = new URL(button.dataset.cfShare, window.location.href).href;
    if (navigator.share) {
      navigator.share({ title: button.dataset.title || 'AccoFinder listing', url: url })
        .then(function () { CF.toast('Thanks for sharing.'); }, function () { /* dismissed */ });
      return;
    }
    copy(url).then(function (ok) {
      CF.toast(ok ? 'Link copied — paste it anywhere.' : 'Copy this link: ' + url);
    });
  });
})();
