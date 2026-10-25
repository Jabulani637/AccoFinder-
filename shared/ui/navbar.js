(function () {
  const mount = document.getElementById('cf-nav');
  if (!mount) return;
  const app = mount.dataset.app || 'web';
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  /**
   * Cross-service links are absolute and the bar must not guess a subdomain, so a host
   * prints the origins it wants linked to on its own mount (`data-portal-url="…"`).
   * An attribute rather than a `window.CF_NAV` script: the Node services serve
   * `script-src 'self'`, which would block an inline bootstrap.
   */
  const origins = {};
  for (const [key, value] of Object.entries(mount.dataset)) {
    if (key !== 'app' && key !== 'role' && key.endsWith('Url') && value) {
      origins[key.slice(0, -3).toLowerCase()] = value;
    }
  }

  /**
   * Icon per nav label, from the shared sprite (`/static/icons.svg`). The bar is built
   * here rather than in each portal's markup, so a label with no entry here would render
   * as a bare word — `i-person` is the fallback, not an error.
   */
  const ICONS = {
    Home: 'i-home', Find: 'i-find', Search: 'i-find', Community: 'i-community',
    Messages: 'i-messages', Applications: 'i-applications', Notifications: 'i-bell',
    Profile: 'i-person', Portal: 'i-door', Dashboard: 'i-graph', 'Review queue': 'i-list',
    'All listings': 'i-list', Maintenance: 'i-wrench', Jobs: 'i-briefcase',
    'My jobs': 'i-briefcase', Market: 'i-community', 'Find work': 'i-community',
    'My profile': 'i-person', Users: 'i-person', Inbox: 'i-mail', Billing: 'i-wallet',
    Rent: 'i-wallet',
    // A ranking is not a list, and `i-list` is already the word for a queue of rows to work through.
    Compare: 'i-sort',
    Settings: 'i-gear', Usage: 'i-graph', Providers: 'i-community', Listings: 'i-list',
  };
  const SPRITE = '/static/icons.svg';
  const icon = (label) => `<svg class="cf-ic" aria-hidden="true"><use href="${SPRITE}#${ICONS[label] || 'i-person'}"></use></svg>`;

  /**
   * A link is `[href, label]`; an `{owner}/path` prefix means "that service's origin",
   * and a link whose origin was never supplied is dropped rather than pointed at a
   * same-origin path that does not exist.
   */
  const LINKS = {
    web: {
      // /community is services/web's own placeholder page, so the Community pill the hi-fi screens
      // draw links to it; the feed it promises is what the community build replaces.
      //
      // Rent is the billing service's page, not ours: the word is the same one the host's own
      // sidebar uses for the figures beside it, because the two sides of one stay must not learn
      // two names for the same money. It is offered to every signed-in guest, including one whose
      // application is still pending: that page answers "No stay is billing rent to you yet"
      // rather than a 404, and a guest who has just been approved finds it already sitting there.
      seeker: [['/', 'Home'], ['/search', 'Find'], ['/community', 'Community'], ['/messages', 'Messages'], ['/applications', 'Applications'], ['{pay}/', 'Rent']],
      landlord: [['/', 'Home'], ['/search', 'Find'], ['{notify}/', 'Notifications'], ['{portal}/', 'Portal']],
      provider: [['/', 'Home'], ['/search', 'Find'], ['{provider}/jobs', 'Jobs'], ['{provider}/directory', 'Market'], ['{notify}/', 'Notifications'], ['{provider}/', 'Portal']],
      staff: [['/', 'Home'], ['/search', 'Find'], ['{staff}/', 'Portal']],
      // Anonymous browsing: the marketplace is open, the member surfaces are behind sign-in.
      '*': [['/', 'Home'], ['/search', 'Find'], ['/applications', 'Applications']],
    },
    portal: { '*': [['/', 'Dashboard'], ['/listings', 'Listings'], ['/applications', 'Applications'], ['/maintenance', 'Maintenance'], ['/providers', 'Providers']] },
    staff: { '*': [['/', 'Dashboard'], ['/review', 'Review queue'], ['/listings', 'All listings'], ['/maintenance', 'Maintenance'], ['/users', 'Users']] },
    provider: { '*': [['/', 'Jobs'], ['/jobs', 'My jobs'], ['/profile', 'My profile'], ['/directory', 'Find work']] },
    chat: { '*': [['/', 'Messages']] },
    payments: { '*': [['/', 'Billing']] },
    notify: {
      seeker: [['/', 'Inbox']],
      '*': [['/', 'Inbox'], ['/settings', 'Settings'], ['/usage', 'Usage']],
    },
  };
  /** Apps with a page at /profile — the avatar menu offers it only where it exists. */
  const PROFILE_PATH = { web: '/profile' };
  /**
   * Pills that stay in the top bar on a phone. Below 700px the bottom tab bar owns Home,
   * Find and Account, so those pills are dropped there; Messages is not — hi-fi B1 draws it
   * as the chat glyph in the top bar and the four-tab bar has no slot for it.
   */
  const MOBILE_LINKS = ['Messages'];
  /** The search pill only renders where a search page exists (services/web). */
  const SEARCH_PATH = { web: '/search' };
  const SEARCH_PLACEHOLDER = 'Search places, people, suburbs';
  /** The same words the sign-up form asks with (CONTRACTS §2); the slug stays internal. */
  const ROLE_WORD = {
    seeker: 'A tenant', landlord: 'A property owner', provider: 'A service provider',
    staff: 'Staff', admin: 'Staff',
  };

  function resolve(href) {
    const m = /^\{(\w+)\}(.*)$/.exec(href);
    if (!m) return href;
    const origin = origins[m[1]];
    if (!origin) return null;
    return String(origin).replace(/\/+$/, '') + (m[2] || '/');
  }

  function linksFor(role) {
    const table = LINKS[app] || { '*': [['/', 'Home']] };
    const rows = table[role] || table['*'] || [];
    return rows.map(([href, label]) => {
      const url = resolve(href);
      return url ? { url, label } : null;
    }).filter(Boolean);
  }

  /** `/messages` on www is a 302 to chat, so highlight it on both hosts. */
  function isActive(url) {
    if (url.indexOf('/') !== 0) {
      try { return new URL(url).origin === location.origin && new URL(url).pathname === location.pathname; } catch (e) { return false; }
    }
    return location.pathname === url;
  }

  let currentRole = mount.dataset.role || '';

  /** §9 one bell: a host opts in, and the engine behind it owns what is unread. */
  const bellOn = Boolean(mount.dataset.bell);
  const BELL_FEED = mount.dataset.notificationsUrl || '/api/notifications';
  const BELL_READ = mount.dataset.notificationsReadUrl || '/api/notifications/read';
  /** Only services/web has a page for the whole feed; other surfaces live in notify's own inbox. */
  const BELL_PAGE = mount.dataset.notificationsPage || '';
  const BELL_MS = 20000;
  const bellMarkup = `
        <div class="cf-bell">
          <button type="button" class="cf-bell-btn" id="cf-bell-btn" aria-label="Notifications" aria-haspopup="true">${icon('Notifications')}</button>
          <div class="cf-bell-menu" id="cf-bell-menu" role="menu"></div>
        </div>`;

  function render(role) {
    currentRole = role || '';
    const links = linksFor(currentRole);
    mount.className = 'cf-nav';
    mount.innerHTML = `
      <a class="cf-logo" href="/">
        <span class="cf-logo-mark">A</span><span class="cf-logo-word">AccoFinder</span>
      </a>
      ${SEARCH_PATH[app] ? `
      <form class="cf-nav-search" method="get" action="${SEARCH_PATH[app]}" role="search">
        ${icon('Search').replace('cf-ic', 'cf-ic cf-search-ic')}
        <label class="cf-sr" for="cf-nav-q">Search AccoFinder</label>
        <input id="cf-nav-q" type="search" name="q" placeholder="${SEARCH_PLACEHOLDER}" maxlength="120" autocomplete="off">
      </form>` : ''}
      <nav class="cf-nav-links">${links
        .map(({ url, label }) => `<a class="cf-nav-link${isActive(url) ? ' active' : ''}" href="${esc(url)}"${label === 'Messages' ? ' data-nav-count="messages"' : ''}${MOBILE_LINKS.includes(label) ? ' data-cf-mobile' : ''}>${icon(label)}<span>${esc(label)}</span></a>`).join('')}</nav>
      <div class="cf-nav-actions">
        ${bellOn ? bellMarkup : ''}
        <div id="cf-user-slot" class="row">
          <a class="cf-btn cf-btn-primary cf-btn-sm" href="http://account.accofinder.localhost/login?next=${encodeURIComponent(location.href)}">Log in</a>
        </div>
      </div>
      <div id="cf-user-menu" class="cf-menu">
        <div class="row cf-menu-head"><div class="cf-avatar" id="cf-menu-avatar"></div>
          <div><div class="cf-strong" id="cf-menu-name"></div><div class="small muted" id="cf-menu-role"></div></div></div>
        <hr>
        ${PROFILE_PATH[app] ? `<a href="${PROFILE_PATH[app]}">${icon('Profile')}My profile</a>` : ''}
        <button id="cf-logout">${icon('Settings')}Log out</button>
      </div>`;
  }

  render(currentRole);

  function initials(n) { return String(n || '?').trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase(); }

  /**
   * The bell's own half. Deliberately re-reads its nodes on every tick: render() runs
   * again whenever /api/me repaints the bar, and a component that cached a detached
   * button would silently stop updating. A failed read paints nothing at all rather
   * than an error — a missing badge is not worth breaking the page under it.
   */
  let bellStarted = false;
  function startBell() {
    if (!bellOn || bellStarted) return;
    bellStarted = true;

    const paint = (data) => {
      const menu = document.getElementById('cf-bell-menu');
      const button = document.getElementById('cf-bell-btn');
      if (!menu || !button) return;
      const items = (data && data.items) || [];
      menu.innerHTML = items.length
        ? '<div class="cf-bell-head"><span>Notifications</span><span class="cf-bell-head-actions">'
          + (BELL_PAGE ? `<a href="${esc(BELL_PAGE)}">View all</a>` : '')
          + '<button type="button" class="small muted" data-bell-read="1">Mark all read</button></span></div>'
          + items.map((n) => `<a class="cf-bell-item${n.unread ? ' unread' : ''}" data-id="${esc(n.id)}" href="${esc(n.href)}">`
            + `<span aria-hidden="true"><svg class="cf-ic cf-ic-sm"><use href="/static/icons.svg#${esc(n.icon || 'i-bell')}"></use></svg></span>`
            + `<span class="cf-bell-body"><span class="cf-bell-title">${esc(n.title)}</span>`
            + `<span class="cf-bell-snip">${esc(n.body)}</span>`
            + `<span class="small muted">${esc(n.ago || '')}</span></span></a>`).join('')
        : '<div class="cf-bell-empty">Nothing yet. Apply for a listing or chat with a landlord to get something here.</div>';
      let badge = button.querySelector('.cf-bell-count');
      const unread = Number((data && data.unread) || 0);
      // The same count the bell carries, mirrored onto the Messages pill (hi-fi 04).
      const pill = document.querySelector('[data-nav-count="messages"]');
      if (pill) {
        let pillBadge = pill.querySelector('.cf-nav-count');
        if (!unread) { if (pillBadge) pillBadge.remove(); }
        else {
          if (!pillBadge) { pillBadge = document.createElement('span'); pillBadge.className = 'cf-nav-count'; pill.appendChild(pillBadge); }
          pillBadge.textContent = unread > 9 ? '9+' : String(unread);
        }
      }
      if (!unread) { if (badge) badge.remove(); return; }
      if (!badge) { badge = document.createElement('span'); badge.className = 'cf-bell-count'; button.appendChild(badge); }
      badge.textContent = unread > 9 ? '9+' : String(unread);
    };

    let offSurface = false;
    const tick = () => {
      if (offSurface) return;
      fetch(`${BELL_FEED}?limit=12`, { credentials: 'include' })
        .then((r) => {
          // Not a member of this surface at all: say nothing rather than "nothing yet".
          if (r.status === 401 || r.status === 403) { offSurface = true; hideBell(); return null; }
          return r.ok ? r.json() : null;
        }).then(paint).catch(() => {});
    };

    document.addEventListener('click', (e) => {
      const menu = document.getElementById('cf-bell-menu');
      const button = document.getElementById('cf-bell-btn');
      if (!menu || !button) return;
      if (e.target.closest('#cf-bell-btn')) {
        e.stopPropagation();
        menu.classList.toggle('open');
        return;
      }
      const markAll = e.target.closest('[data-bell-read]');
      if (markAll) {
        e.preventDefault();
        const ids = Array.from(menu.querySelectorAll('.cf-bell-item')).map((a) => a.dataset.id).filter(Boolean);
        if (!ids.length) return;
        fetch(BELL_READ, {
          method: 'POST', credentials: 'include',
          headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
          body: JSON.stringify({ ids }),
        }).then(tick).catch(() => {});
        return;
      }
      if (!menu.contains(e.target)) menu.classList.remove('open');
    });

    tick();
    window.setInterval(tick, BELL_MS);
  }

  /** No session, no bell: an empty 🔔 nobody can open is worse than no 🔔 at all. */
  function hideBell() {
    const bell = document.querySelector('.cf-bell');
    if (bell) bell.remove();
  }

  fetch('/api/me', { credentials: 'include' }).then((r) => (r.ok ? r.json() : null)).then((u) => {
    if (!u || !u.user) { hideBell(); return; }
    if (u.user.role && u.user.role !== currentRole) render(u.user.role);
    const slot = document.getElementById('cf-user-slot');
    slot.innerHTML = `<button class="cf-avatar" id="cf-avatar-btn" title="${esc(u.user.full_name)}">${esc(initials(u.user.full_name))}</button>`;
    document.getElementById('cf-menu-name').textContent = u.user.full_name;
    document.getElementById('cf-menu-role').textContent = ROLE_WORD[u.user.role] || u.user.role;
    document.getElementById('cf-menu-avatar').textContent = initials(u.user.full_name);
    const menu = document.getElementById('cf-user-menu');
    document.getElementById('cf-avatar-btn').onclick = () => menu.classList.toggle('open');
    document.addEventListener('click', (e) => { if (!menu.contains(e.target) && e.target.id !== 'cf-avatar-btn') menu.classList.remove('open'); });
    document.getElementById('cf-logout').onclick = async () => {
      await fetch('/api/logout', { method: 'POST', credentials: 'include' });
      location.href = 'http://account.accofinder.localhost/login';
    };
    startBell();
  }).catch(hideBell);

  window.cfToast = function (msg) {
    let t = document.querySelector('.cf-toast');
    if (!t) { t = document.createElement('div'); t.className = 'cf-toast'; document.body.appendChild(t); }
    t.textContent = msg; t.classList.add('show');
    clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove('show'), 2600);
  };
  window.cfApi = async function (path, opts = {}) {
    const r = await fetch(path, { credentials: 'include', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(d?.error?.message || 'Request failed'), { status: r.status, code: d?.error?.code });
    return d;
  };
})();
