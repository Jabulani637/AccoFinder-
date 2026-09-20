/* Recent searches (right rail) — stored in this browser only.
   The brief deliberately leaves "save search" out of scope server-side, so this
   is the honest stub: last five searches, click to replay, clear to forget. */
(function () {
  'use strict';
  if (!window.CF) return;

  const KEY = 'cf:recent-searches';
  const mount = document.getElementById('cf-recent-searches');
  if (!mount) return;

  const current = CF.currentSearch();
  let items = CF.storage.read(KEY, []);

  if (current.label && window.location.pathname !== '/') {
    items = items.filter(function (i) { return i.href !== current.href; });
    items.unshift(current);
    items = items.slice(0, 5);
    CF.storage.write(KEY, items);
  }

  const emptyNote = document.querySelector('.cf-recent-empty');

  function render(list) {
    if (!list.length) {
      mount.hidden = true;
      if (emptyNote) emptyNote.hidden = false;
      return;
    }
    if (emptyNote) emptyNote.hidden = true;
    mount.hidden = false;
    mount.innerHTML = '<ul>' + list.map(function (i) {
      return '<li><div class="row spread"><a href="' + CF.esc(i.href) + '">' + CF.esc(i.label) + '</a>'
        + '<button type="button" data-forget="' + CF.esc(i.href) + '" title="Remove">✕</button></div></li>';
    }).join('') + '</ul>'
      + '<div class="row"><button type="button" class="cf-recent-clear small muted" data-clear="1">Clear all</button></div>';
  }

  render(items);

  CF.on('[data-forget]', 'click', function (e, btn) {
    e.preventDefault();
    items = items.filter(function (i) { return i.href !== btn.dataset.forget; });
    CF.storage.write(KEY, items);
    render(items);
  });

  CF.on('[data-clear]', 'click', function (e) {
    e.preventDefault();
    CF.storage.write(KEY, []);
    render([]);
  });
})();
