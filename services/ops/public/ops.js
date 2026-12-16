/* AccoFinder ops portal behaviours. Progressive: every page works without JS;
   the only enhancement is the copy button beside an invite link. */
(function () {
  document.querySelectorAll('[data-copy]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const value = btn.getAttribute('data-copy') || '';
      try {
        await navigator.clipboard.writeText(value);
        const old = btn.textContent;
        btn.textContent = 'Copied';
        setTimeout(() => { btn.textContent = old; }, 1500);
      } catch (err) {
        const input = btn.parentElement && btn.parentElement.querySelector('input');
        if (input) { input.select(); document.execCommand('copy'); }
      }
    });
  });
})();
