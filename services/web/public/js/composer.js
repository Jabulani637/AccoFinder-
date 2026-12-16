/* Issue-report composer — progressive enhancement of
   views/partials/issue-composer.ejs. The form is real markup that posts to /issues;
   this file only lifts that same node into a Facebook-style "Create post" dialog and
   sends it with fetch() so the feed does not reload. Without JavaScript nothing here
   runs and the form still works. */
(function () {
  'use strict';
  if (!window.CF) return;

  let backdrop = null;
  let form = null;
  let home = null;
  let opener = null;
  const bound = new WeakSet();

  function close() {
    if (!backdrop) return;
    backdrop.remove();
    backdrop = null;
    document.removeEventListener('keydown', onKey, true);
    if (form && home) home.insertBefore(form, home.querySelector('.cf-composer-foot'));
    form = null;
    home = null;
    if (opener && opener.isConnected) opener.focus();
    opener = null;
  }

  function onKey(e) {
    if (e.key === 'Escape') close();
  }

  function dialog(card) {
    const wrap = document.createElement('div');
    wrap.className = 'cf-modal-backdrop';
    wrap.innerHTML = [
      '<div class="cf-modal" role="dialog" aria-modal="true" aria-label="Report an issue">',
      '<div class="cf-modal-body"></div>',
      '</div>',
    ].join('');
    return wrap;
  }

  function open(trigger) {
    const card = trigger.closest('.cf-composer');
    const existing = card && card.querySelector('.cf-composer-form');
    if (!card || !existing) return;

    close();
    opener = trigger;
    home = card;
    form = existing;

    backdrop = dialog(card);
    document.body.appendChild(backdrop);
    backdrop.querySelector('.cf-modal-body').appendChild(form);
    document.addEventListener('keydown', onKey, true);

    backdrop.addEventListener('click', function (e) {
      if (e.target === backdrop || e.target.closest('[data-cf-composer-close]')) close();
    });

    const title = form.querySelector('[name=title]');
    if (title) title.focus();

    if (!bound.has(form)) {
      form.addEventListener('submit', send, false);
      bound.add(form);
    }
  }

  function send(e) {
    e.preventDefault();
    const node = e.target;
    const button = node.querySelector('[type=submit]');
    const errorBox = node.querySelector('[data-cf-composer-error]');
    const body = CF.formData(node);

    errorBox.textContent = '';
    if (!body.title || body.title.trim().length < 3) {
      errorBox.textContent = 'Give the issue a short headline (at least 3 characters).';
      return;
    }
    button.disabled = true;
    button.textContent = 'Posting…';

    CF.post(node.dataset.cfEndpoint || '/api/issues', body)
      .then(function (data) {
        const req = data && data.request;
        const id = req && req.id;
        const suffix = req && req.unverified
          ? ' — we could not re-check the property, so staff will confirm it.'
          : ' — your accommodation provider is asked to approve it.';
        node.reset();
        close();
        CF.toast((id ? 'Issue #' + id + ' reported' : 'Issue reported') + suffix);
      })
      .catch(function (err) {
        button.disabled = false;
        button.textContent = 'Post report';
        const details = err.data && err.data.error && err.data.error.details;
        errorBox.textContent = (details && Object.keys(details).map(function (k) { return details[k]; }).join(' '))
          || err.message || 'Could not send the report.';
      });
  }

  CF.on('[data-cf-composer-open]', 'click', function (e, trigger) {
    e.preventDefault();
    open(trigger);
  });

  // Only the cards that really have a form collapse; the "log in first", "no
  // accepted application yet" and "provider is paused" states keep their markup.
  document.querySelectorAll('.cf-composer').forEach(function (card) {
    if (card.querySelector('.cf-composer-form')) card.classList.add('cf-js');
  });
})();
