/* Listing photo gallery: the server renders the big photo plus thumbnails; this
   only swaps the hero when a thumb is clicked (and keeps the no-JS first photo). */
(function () {
  'use strict';
  if (!window.CF) return;

  const hero = document.getElementById('cf-hero-photo');
  if (!hero) return;

  CF.on('.cf-thumb', 'click', function (e, btn) {
    e.preventDefault();
    const full = btn.dataset.full;
    if (!full) return;
    document.querySelectorAll('.cf-thumb').forEach(function (b) { b.classList.remove('selected'); });
    btn.classList.add('selected');
    hero.src = full;
    hero.onerror = function () { hero.alt = 'This photo could not be loaded'; };
  });
})();
