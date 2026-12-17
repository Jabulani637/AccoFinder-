/* AccoFinder staff portal behaviours.
   The moderation and account-write blocks that used to live here went with their routes: a decision form posted
   to `/api/review/:id` and a suspension to `/api/users/:id/suspend`, and since roles brief §8 both of those URLs
   answer 301/410 instead of acting. What is left is the one thing this desk's own pages still need.
   Uses window.cfToast from shared/ui/navbar.js. */
(function () {
  // --- clickable table rows: <tr data-href="/listings"> -----------------------
  // The dashboard's queue preview and the listings browse both send a row to a page, so the whole row is the
  // target. Anchors and buttons inside the row keep their own click.
  document.querySelectorAll('tr[data-href]').forEach((row) => {
    row.addEventListener('click', (e) => {
      if (e.target.closest('a,button,input,textarea,select')) return;
      window.location.href = row.getAttribute('data-href');
    });
  });
})();
