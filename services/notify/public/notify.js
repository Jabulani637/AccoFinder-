/* AccoFinder notification engine — browser behaviour for the inbox, settings and
   usage pages. Progressive: every page is fully rendered server-side, this file only
   adds the mark-read / toggle / unread-poll interactions.
   All writes go through window.cfApi (shared/ui/navbar.js), which sends the
   `X-Requested-With: fetch` header the CSRF rule requires (docs/CONVENTIONS.md). */
(function () {
  'use strict';

  // --- the shared navbar has no `notify` entry yet, so supply our own links ----
  // The sidebar is rendered server-side and already knows the role, so it decides
  // whether the owner-only pages appear in the top bar too.
  const owner = !!document.querySelector('.nf-nav a[href="/settings"]');
  const NAV_LINKS = [['/', 'Notifications']].concat(owner ? [['/settings', 'Channels'], ['/usage', 'Usage']] : []);
  const navLinks = document.querySelector('.cf-nav-links');
  if (navLinks) {
    const page = location.pathname;
    const isActive = (href) => (href === '/' ? page === '/' : page.indexOf(href) === 0);
    navLinks.innerHTML = NAV_LINKS
      .map(([href, label]) => `<a href="${href}" class="${isActive(href) ? 'active' : ''}">${label}</a>`)
      .join('');
  }

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));

  function toast(message) {
    if (typeof window.cfToast === 'function') return window.cfToast(message);
    return undefined;
  }

  function fail(err) {
    toast((err && err.message) || 'Something went wrong — try again');
    if (window.console) console.warn(err);
  }

  // -------------------------------------------------------------- unread badge
  const badge = $('#nf-live-unread');
  const sideCount = $('#nf-side-unread');

  function setUnread(count) {
    const n = Number(count) || 0;
    if (badge) badge.textContent = `${n.toLocaleString('en-ZA')} unread`;
    if (sideCount) sideCount.textContent = n.toLocaleString('en-ZA');
    document.title = (n > 0 ? `(${n}) Notifications` : 'Notifications') + ' · AccoFinder notifications';
    const markAll = $('#nf-mark-all');
    if (markAll) markAll.disabled = n === 0;
  }

  // ----------------------------------------------------------------- mark read
  async function markRead(ids) {
    const data = await window.cfApi('/api/mine/read', { method: 'POST', body: { ids } });
    setUnread(data.unread);
    $$('.nf-item', document)
      .filter((li) => ids.indexOf(String(li.dataset.id)) !== -1)
      .forEach((li) => {
        li.classList.remove('is-unread');
        li.classList.add('is-read');
        const button = $('.nf-read', li);
        if (button) button.replaceWith(Object.assign(document.createElement('span'), { className: 'small muted', textContent: 'Read' }));
      });
    toast(data.updated === 1 ? 'Marked as read' : `${data.updated} marked as read`);
    return data;
  }

  $$('.nf-read').forEach((button) => {
    button.addEventListener('click', () => markRead([button.dataset.id]).catch(fail));
  });

  const markAllButton = $('#nf-mark-all');
  if (markAllButton) {
    markAllButton.addEventListener('click', async () => {
      markAllButton.disabled = true;
      try {
        const unread = $$('.nf-item.is-unread').map((li) => li.dataset.id);
        if (!unread.length) { toast('Nothing to mark'); markAllButton.disabled = false; return; }
        await markRead(unread);
      } catch (err) {
        markAllButton.disabled = false;
        fail(err);
      }
    });
  }

  // ------------------------------------------------------- premium channel save
  const saveButton = $('#nf-save');
  if (saveButton) {
    const emailBox = $('#nf-email');
    const smsBox = $('#nf-sms');
    const state = $('#nf-save-state');
    saveButton.addEventListener('click', async () => {
      saveButton.disabled = true;
      if (state) state.textContent = 'Saving…';
      try {
        const data = await window.cfApi('/api/mine/entitlements', {
          method: 'PUT',
          body: { email_enabled: !!emailBox.checked, sms_enabled: !!smsBox.checked },
        });
        const ent = data.entitlement || {};
        if (state) {
          state.textContent = `Saved · premium ${ent.premium_available ? 'on' : 'off'} (${ent.premium_reason || 'n/a'})`;
        }
        toast('Channel settings saved');
      } catch (err) {
        if (state) state.textContent = err && err.code === 'subscription_required'
          ? 'Needs an active landlord Pro subscription — nothing was changed'
          : 'Could not save — try again';
        fail(err);
      } finally {
        saveButton.disabled = false;
      }
    });
  }

  // --------------------------------------------- live unread count on the inbox
  if (badge || sideCount) {
    const poll = async () => {
      if (document.hidden) return;
      try {
        const data = await window.cfApi('/api/mine/inbox?limit=1');
        setUnread(data.unread);
      } catch (err) {
        /* a silent poll failure must never interrupt reading (ARCHITECTURE §9.3) */
      }
    };
    setInterval(poll, 30000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) poll(); });
  }
}());
