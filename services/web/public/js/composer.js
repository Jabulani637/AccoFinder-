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

  /**
   * Is anything actually chosen? A file input that still holds files is the whole reason this handler exists
   * to be skipped: fetch() with a JSON body drops a <input type=file> without a trace, so the member would
   * press "Post report", see a toast say it worked, and the photographs would never have left the phone. Letting
   * the browser submit the real form sends the same multipart body a no-JavaScript browser sends.
   */
  function hasFiles(node) {
    return Array.prototype.some.call(node.querySelectorAll('input[type=file]'), function (box) {
      return Boolean(box.files && box.files.length);
    });
  }

  function send(e) {
    const node = e.target;
    if (hasFiles(node)) {
      // The native submit carries the bytes; the button is disabled so a second press cannot queue a second
      // report while a 25 MB clip is still going up, and the label says why the page has not moved.
      const submit = node.querySelector('[type=submit]');
      if (submit) {
        submit.disabled = true;
        submit.textContent = 'Uploading…';
      }
      return;
    }
    e.preventDefault();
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

  /*
   * The chosen files, named before they are sent. A member who picked four photographs and a 60 MB clip is
   * looking at a form that will refuse them, and the cheapest moment to say so is the one before the upload
   * rather than the answer after it. The caps come off the input as rendered server-side from provider's own
   * config, so this hint cannot disagree with the service that enforces it; when the page has no caps — the
   * maintenance service was not answering when the feed rendered — only the tally is printed and nothing is
   * claimed about the limit.
   */
  function megabytes(bytes) {
    return (Math.max(0, Number(bytes) || 0) / 1048576).toFixed(1) + ' MB';
  }

  function describe(node, box) {
    const out = node.querySelector('[data-cf-file-list]');
    if (!out) return;
    const files = box.files ? Array.prototype.slice.call(box.files) : [];
    if (!files.length) {
      out.textContent = '';
      out.classList.remove('cf-file-hint-bad');
      return;
    }
    const photoCap = Number(box.dataset.photoBytes) || 0;
    const videoCap = Number(box.dataset.videoBytes) || 0;
    const maxPhotos = Number(box.dataset.maxPhotos) || 0;
    const maxVideos = Number(box.dataset.maxVideos) || 0;
    const complaints = [];
    let photos = 0;
    let videos = 0;
    files.forEach(function (file) {
      const clip = /^video\//.test(file.type || '');
      if (clip) videos += 1; else photos += 1;
      const cap = clip ? videoCap : photoCap;
      if (cap && file.size > cap) {
        complaints.push(file.name + ' is ' + megabytes(file.size) + ', the limit for '
          + (clip ? 'a clip' : 'a photo') + ' is ' + megabytes(cap));
      }
    });
    if (maxPhotos && photos > maxPhotos) complaints.push(photos + ' photos chosen, ' + maxPhotos + ' is the most');
    if (maxVideos && videos > maxVideos) complaints.push(videos + ' clips chosen, ' + maxVideos + ' is the most');
    const total = files.reduce(function (n, f) { return n + f.size; }, 0);
    out.textContent = files.length + (files.length === 1 ? ' file' : ' files') + ' · ' + megabytes(total)
      + (complaints.length ? ' — ' + complaints.join('; ') : '');
    out.classList.toggle('cf-file-hint-bad', complaints.length > 0);
  }

  document.addEventListener('change', function (e) {
    const box = e.target;
    if (!box || box.type !== 'file' || !box.hasAttribute('data-cf-files')) return;
    const node = box.closest('form');
    if (node) describe(node, box);
  }, false);

  // Only the cards that really have a form collapse; the "log in first", "no
  // accepted application yet" and "provider is paused" states keep their markup.
  document.querySelectorAll('.cf-composer').forEach(function (card) {
    if (card.querySelector('.cf-composer-form')) card.classList.add('cf-js');
  });
})();
