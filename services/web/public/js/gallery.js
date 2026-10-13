/* Listing photo gallery: the server renders the big photo plus the two tiles beside
   it (and a thumb strip past the third); this only swaps the hero when another photo
   is clicked, so the no-JS page still shows the first photo. */
(function () {
  'use strict';
  if (!window.CF) return;

  const hero = document.getElementById('cf-hero-photo');
  if (!hero) return;

  CF.on('.cf-thumb, .cf-gallery-tile[data-cf-full]', 'click', function (e, btn) {
    e.preventDefault();
    const full = btn.dataset.full || btn.dataset.cfFull;
    if (!full) return;
    document.querySelectorAll('.cf-thumb').forEach(function (b) { b.classList.remove('selected'); });
    if (btn.classList.contains('cf-thumb')) btn.classList.add('selected');
    hero.src = full;
    hero.onerror = function () { hero.alt = 'This photo could not be loaded'; };
  });
})();
