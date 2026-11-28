/* Feed rating — the footer's Like button is five stars now. There is no ratings table,
   so nothing is sent to the server: the choice lives in this browser, keyed by listing id,
   the same way recent searches (feed.js) are kept. Without this file the stars are five
   inert marks; with it they are a radiogroup the reader can press. */
(function () {
  'use strict';
  if (!window.CF) return;

  const PREFIX = 'cf:rating:';

  function stars(group) {
    return Array.prototype.slice.call(group.querySelectorAll('[data-cf-rate-value]'));
  }

  /* Draw the group from what this browser remembers. The chosen star (or the first, when
     nothing is chosen yet) is the one stop in the tab order, the way a radio group behaves. */
  function paint(group) {
    const value = Number(CF.storage.read(PREFIX + group.dataset.listingId, 0)) || 0;
    const stop = value || 1;
    stars(group).forEach(function (star) {
      const n = Number(star.dataset.cfRateValue);
      star.classList.toggle('is-on', n <= value);
      star.setAttribute('aria-checked', n === value ? 'true' : 'false');
      star.tabIndex = n === stop ? 0 : -1;
    });
    const note = group.querySelector('[data-cf-rate-note]');
    if (note) note.textContent = value ? value + '/5' : 'Rate';
  }

  document.querySelectorAll('[data-cf-rate]').forEach(paint);

  CF.on('[data-cf-rate-value]', 'click', function (e, star) {
    e.preventDefault();
    const group = star.closest('[data-cf-rate]');
    if (!group) return;
    const n = Number(star.dataset.cfRateValue);
    CF.storage.write(PREFIX + group.dataset.listingId, n);
    paint(group);
    CF.toast('Rated ' + n + ' of 5 — kept in this browser.');
  });

  CF.on('[data-cf-rate-value]', 'keydown', function (e, star) {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const group = star.closest('[data-cf-rate]');
    if (!group) return;
    const list = stars(group);
    const i = list.indexOf(star);
    const step = e.key === 'ArrowRight' ? 1 : list.length - 1;
    e.preventDefault();
    list[(i + step) % list.length].focus();
  });
})();
