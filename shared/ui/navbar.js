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
    Agencies: 'i-community', Recruitment: 'i-person',
    // The two ways a member asks for a door (§5, §6). A home is what hosting is, and a wrench is what providing is.
    'Become a host': 'i-house', 'Offer a service': 'i-wrench',
    // A grant the member does not hold has no pill; a grant they do hold is the platform's business, which is
    // what the shield says. `i-gear` already means "settings" two pills to the right of it.
    Admin: 'i-shield-check',
    // The four admin tabs that moved off the staff desk (§8), plus the rename that came with them: on ops,
    // "Team" is the people who work a property and "Members" is the register of accounts.
    Members: 'i-person', Team: 'i-profile', 'Service providers': 'i-wrench', 'Audit log': 'i-book',
  };
  const SPRITE = '/static/icons.svg';
  const icon = (label) => `<svg class="cf-ic" aria-hidden="true"><use href="${SPRITE}#${ICONS[label] || 'i-person'}"></use></svg>`;

  /**
   * A link is `[href, label]`; an `{owner}/path` prefix means "that service's origin",
   * and a link whose origin was never supplied is dropped rather than pointed at a
   * same-origin path that does not exist. An href that is a **list** is a set of alternates:
   * the first one this deployment was given an origin for is the one that renders.
   */
  const LINKS = {
    /**
     * The two bars a member carries between desks.
     *
     * `web`'s table used to hold one row per role — seeker, landlord, provider — which was coherent only while
     * registration picked one desk per person. Grants stack now (brief §1): the member who was approved to host
     * keeps browsing, applying and messaging, and the member who does both plumbing and letting holds two
     * grants at once. A row chosen by role throws half of that away, so the bar is a base plus one arm per
     * capability, and a door appears only for a desk the account was approved for (brief §4).
     *
     * Rent is the billing service's page, not ours: the word is the same one the host's own sidebar uses for the
     * figures beside it, because the two sides of one stay must not learn two names for the same money. It is
     * offered to every signed-in member, including one whose application is still pending: that page answers "No
     * stay is billing rent to you yet" rather than a 404, and a guest who has just been approved finds it
     * already sitting there.
     */
    web: {
      // /community is services/web's own placeholder page, so the Community pill the hi-fi screens draw links to
      // it; the feed it promises is what the community build replaces.
      member: [['/', 'Home'], ['/search', 'Find'], ['/community', 'Community'], ['/messages', 'Messages'],
        ['/applications', 'Applications'], ['{pay}/', 'Rent']],
      // Anonymous browsing: the marketplace is open, the member surfaces are behind sign-in.
      anon: [['/', 'Home'], ['/search', 'Find'], ['/applications', 'Applications']],
      grants: {
        host: [['{portal}/', 'Portal']],
        provider: [['{provider}/jobs', 'Jobs'], ['{provider}/directory', 'Market'], ['{notify}/', 'Notifications']],
        // Ops is where administration lives (brief §1, §8). Until a deployment is given an ops origin, the staff
        // desk is the same console under its old name, so the pill follows whichever host exists.
        staff: [[['{ops}/', '{staff}/'], 'Admin']],
        ops: [[['{ops}/', '{staff}/'], 'Portal']],
      },
    },
    /**
     * The inbox bar: every member reads their own feed, and the settings the premium plans live under belong to
     * the accounts that can buy them — the same owners `is_owner` decides in notify's own gate.
     */
    notify: {
      member: [['/', 'Inbox']],
      grants: {
        host: [['/settings', 'Settings'], ['/usage', 'Usage']],
        staff: [['/settings', 'Settings'], ['/usage', 'Usage']],
      },
    },
    portal: { '*': [['/', 'Dashboard'], ['/listings', 'Listings'], ['/applications', 'Applications'], ['/housing', 'Housing'], ['/maintenance', 'Maintenance'], ['/support', 'Support'], ['/providers', 'Providers']] },
    // The staff desk kept the intake half of its job and lost the administration half (brief §8). `{ops}` resolves
    // from the data-ops-url the staff header prints, so a tab names the console that now answers the URL — and an
    // old staff bookmark still works, because /review here is a 301 to /admin/review there.
    staff: {
      '*': [['/', 'Dashboard'], ['/listings', 'All listings'], ['/maintenance', 'Maintenance'],
        ['{ops}/admin/review', 'Review queue'], ['{ops}/admin/users', 'Members']],
    },
    provider: { '*': [['/', 'Jobs'], ['/jobs', 'My jobs'], ['/profile', 'My profile'], ['/directory', 'Find work']] },
    // Ops: the owner and manager see the team page; a housekeeper works the board only.
    // These rows are keyed on the *property-team* role the desk's own membership table carries — not on a
    // platform grant — because inside ops the question is which console this person works, not which doors they hold.
    // Only the owner appoints an agency, so Agencies sits on the landlord line; an agency
    // account works its mandated properties and manages its own team under /agencies.
    //
    // `doors` is the other half, and it is keyed on the platform grant instead. `/admin/*` is the administration
    // that moved off the staff desk (brief §8): a manager on ops is refused by `requireBoardPage`, so a tab for it
    // would be a 403 page with a label on it. The word for the property team's own page became **Team**, because
    // in the merged console "Staff" is the name of the *grant*, not of the people who work a property (§8's second
    // bullet — rename it before it collides with the old desk's name a second time).
    //
    // **Leases** goes on every line that already carries `Documents`, and on no others. `/agreements` is scoped by
    // the property's landlord, so the desk roles that work a property's paperwork reach it. It is left off the
    // housekeeper line because signing a lease is not a task the board ever asks of them — and the tab is a
    // convenience, not the boundary: `AgreementService.mayWorkDesk()` refuses the same scope on every desk read and
    // write, in the service rather than in a controller, because a word typed into the address bar has to be refused
    // too. The flag it reads (`isHousekeeper`) is the one the vault, the till and the front desk already use.
    ops: {
      landlord: [['/', 'Dashboard'], ['/bookings', 'Front desk'], ['/housekeeping', 'Housekeeping'], ['/documents', 'Documents'], ['/agreements', 'Leases'], ['/cashup', 'Cash-up'], ['/reports', 'Reports'], ['/staff', 'Team'], ['/agencies', 'Agencies']],
      manager: [['/', 'Dashboard'], ['/bookings', 'Front desk'], ['/housekeeping', 'Housekeeping'], ['/documents', 'Documents'], ['/agreements', 'Leases'], ['/cashup', 'Cash-up'], ['/reports', 'Reports'], ['/staff', 'Team']],
      admin: [['/', 'Dashboard'], ['/bookings', 'Front desk'], ['/housekeeping', 'Housekeeping'], ['/documents', 'Documents'], ['/agreements', 'Leases'], ['/cashup', 'Cash-up'], ['/reports', 'Reports'], ['/staff', 'Team'], ['/support', 'Support'], ['/admin/applications', 'Applications'], ['/admin/agencies', 'Agencies']],
      agency: [['/', 'Dashboard'], ['/bookings', 'Front desk'], ['/housekeeping', 'Housekeeping'], ['/documents', 'Documents'], ['/agreements', 'Leases'], ['/cashup', 'Cash-up'], ['/reports', 'Reports'], ['/agencies', 'Agencies'], ['/agencies/leads', 'Recruitment']],
      housekeeper: [['/', 'Dashboard'], ['/housekeeping', 'Housekeeping']],
      // A member carrying none of the desk words — the plain account + `ops` grant this brief creates, or a platform
      // reviewer whose mirror says `staff` — used to get an empty bar, because the rows above are keyed on the desk
      // role and the desk role lives in `ops.members`, not in the identity payload. One page every holder of the ops
      // door can reach (it renders a "no property yet" panel when the scope is empty) beats a bar of guesses.
      '*': [['/', 'Dashboard']],
      doors: {
        // The inbox leads both tiers because it is the only page that answers "what is owed to anybody, tonight" —
        // and it is the read tier's own door, so a reviewer who cannot void anything can still see the queue and
        // put their name on an item. `/admin/*` stays keyed on the platform grant rather than the property role.
        //
        // `Staff register` follows it for the same reason and with the same caveat the bar cannot solve: this file
        // knows which *door* an account holds, and the register answers a second question the door payload does not
        // carry — whether the account's seat holds `people.read`. So the tab is offered to every holder of the
        // platform grant, and a seat that lacks the word gets the refusal page, which names the token it needed and
        // the seat it was read from rather than a bare 403. Hiding the tab instead would leave an operator with no
        // route to the page that tells them who to ask.
        staff: [['/admin/inbox', 'Inbox'], ['/admin/staff', 'Staff register'], ['/admin/users', 'Members'], ['/admin/review', 'Review queue'], ['/admin/providers', 'Service providers'], ['/admin/audit', 'Audit log']],
        admin: [['/admin/inbox', 'Inbox'], ['/admin/staff', 'Staff register'], ['/admin/users', 'Members'], ['/admin/review', 'Review queue'], ['/admin/providers', 'Service providers'], ['/admin/audit', 'Audit log']],
      },
    },
    chat: { '*': [['/', 'Messages']] },
    payments: { '*': [['/', 'Billing']] },
  };
  /** Apps with a page at /profile — the avatar menu offers it only where it exists. */
  const PROFILE_PATH = { web: '/profile' };
  /**
   * Where a member asks for a desk they do not hold, as `[path, label, capability]`, on the host that serves it.
   *
   * Brief §5 and §6 put both forms on services/web, so no other desk is offered a link it would 404 on. The
   * third entry is what hides the ask once the grant exists — the point of an application is that it ends.
   */
  const APPLY_PATHS = {
    web: [['/become-host', 'Become a host', 'host'], ['/become-provider', 'Offer a service', 'provider']],
  };
  /**
   * Pills that stay in the top bar on a phone. Below 700px the bottom tab bar owns Home,
   * Find and Account, so those pills are dropped there; Messages is not — hi-fi B1 draws it
   * as the chat glyph in the top bar and the four-tab bar has no slot for it.
   */
  const MOBILE_LINKS = ['Messages'];
  /** The search pill only renders where a search page exists (services/web). */
  const SEARCH_PATH = { web: '/search' };
  const SEARCH_PLACEHOLDER = 'Search places, people, suburbs';
  /** What each grant says about the member, in the words the application forms use (brief §5, §6). */
  const CAPABILITY_WORD = {
    host: 'A property owner', provider: 'A service provider', staff: 'Staff', ops: 'A property team member',
  };
  /** The same words the sign-up form asks with (CONTRACTS §2); the slug stays internal. */
  const ROLE_WORD = {
    seeker: 'A tenant', landlord: 'A property owner', provider: 'A service provider',
    staff: 'Staff', admin: 'Staff',
    manager: 'A property manager', housekeeper: 'A housekeeper',
  };
  /** `data-capabilities="host,provider"` — the same list `/api/me` answers with, printed server-side. */
  function readCaps(value) {
    if (Array.isArray(value)) return value.map((c) => String(c).toLowerCase()).filter(Boolean);
    return String(value || '').split(/[,\s]+/).map((c) => c.trim().toLowerCase()).filter(Boolean);
  }
  /**
   * The role word, translated for a deployment that has no grants list to hand the bar yet (brief §3).
   *
   * Every desk applies this same widening server-side — services/web's `User.normaliseCapabilities`, each
   * `IdentityClient.capabilities` — and the bar is the one surface that can be loaded from a service that has not
   * been updated while the identity service has, so it carries the fallback too. Without it a landlord whose desk
   * predates §3 would lose the Portal pill they have always had, which is the opposite of what an additive
   * change is for. Once every host publishes the list this table simply never fires.
   */
  const ROLE_CAPABILITY = {
    landlord: 'host', provider: 'provider', staff: 'staff', admin: 'staff',
    manager: 'ops', housekeeper: 'ops', agency: 'ops',
  };
  function grantsFor(role, caps) {
    const held = (caps || []).slice();
    if (!held.length && ROLE_CAPABILITY[role]) held.push(ROLE_CAPABILITY[role]);
    return held;
  }
  /** The member's own line under their name: every desk they hold, because one account is allowed to be two. */
  function memberWords(role, caps) {
    const words = (caps || []).map((cap) => CAPABILITY_WORD[cap]).filter(Boolean);
    if (words.length) return [...new Set(words)].join(' · ');
    return ROLE_WORD[role] || role;
  }

  function resolve(href) {
    // An alternate list is read in order and the first origin this deployment was given wins, so one label can
    // name a console that has not finished moving hosts yet (brief §8).
    if (Array.isArray(href)) {
      for (const candidate of href) {
        const url = resolve(candidate);
        if (url) return url;
      }
      return null;
    }
    const m = /^\{(\w+)\}(.*)$/.exec(href);
    if (!m) return href;
    const origin = origins[m[1]];
    if (!origin) return null;
    return String(origin).replace(/\/+$/, '') + (m[2] || '/');
  }

  /**
   * The pills for one mount, from the role the page printed and the grants the account holds.
   *
   * A bar that spans desks (web, notify) is built as its base plus every grant's doors, in a fixed order and
   * deduplicated by URL — so a member approved as a host sees the host door appear over the same page they were
   * already reading, and a member holding two grants gets both doors instead of whichever row a role lookup
   * happened to pick. A bar inside one desk (portal, ops, provider, staff, chat, payments) still reads its
   * role-keyed rows, because there the role says which console this person works rather than which doors they hold.
   */
  function linksFor(role, caps, signedIn) {
    const table = LINKS[app] || { '*': [['/', 'Home']] };
    const held = caps && caps.length ? caps : [];
    if (table.grants) {
      const rows = (signedIn || held.length ? table.member : table.anon) || [];
      return dedupe(rows.concat(...held.map((cap) => table.grants[cap] || [])));
    }
    // A bar inside one desk reads its role row, then adds the doors that a platform *grant* opens (brief §8).
    // Ops is the desk that needs both: its role row is the console a property team member works, while `/admin/*`
    // is the staff grant's, and a housekeeper must not be offered a tab that answers 403.
    const rows = (table[role] || table['*'] || []).concat(...held.map((cap) => (table.doors || {})[cap] || []));
    return dedupe(rows);
  }

  /** Resolve every href, drop the ones this deployment has no origin for, and never list a URL twice. */
  function dedupe(rows) {
    const out = [];
    const seen = {};
    for (const [href, label] of rows) {
      const url = resolve(href);
      if (!url || seen[url]) continue;
      seen[url] = true;
      out.push({ url, label });
    }
    return out;
  }

  /** `/messages` on www is a 302 to chat, so highlight it on both hosts. */
  function isActive(url) {
    if (url.indexOf('/') !== 0) {
      try { return new URL(url).origin === location.origin && new URL(url).pathname === location.pathname; } catch (e) { return false; }
    }
    return location.pathname === url;
  }

  let currentRole = mount.dataset.role || '';
  let currentCaps = grantsFor(currentRole, readCaps(mount.dataset.capabilities));
  /** Whether the page itself already knows it is showing a member's bar. */
  let memberBar = Boolean(currentRole || currentCaps.length);

  /** §9 one bell: a host opts in, and the engine behind it owns what is unread. */
  const bellOn = Boolean(mount.dataset.bell);
  /**
   * Where this deployment's sign-in page is, handed over by the page that mounted this bar.
   *
   * What used to be written into the markup below was the literal `http://account.accofinder.test/login`
   * — a development host baked into the one file every desk serves. On the deployed estate that made the
   * "Log in" button aim at a name no public DNS answers, and a sign-out landed the member on a browser
   * error page instead of the form. The identity host is a setting (`CF_ACCOUNT`), so the setting has to
   * arrive from the server that owns it. When a template does not supply it, the fallback below
   * derives it from the host the page is being read from, so the bar still sends the member somewhere
   * that answers instead of a development name baked into markup.
   */
  /** Every desk label this platform puts in front of the apex, from `tools/dev-hosts.ps1`. */
  const DESK_LABEL = /^(?:www|account|portal|staff|provider|ops|chat|notify|pay|maps)\./;
  /**
   * The sign-in page of the deployment this bar is being served from, when the page itself did not
   * say where it is.
   *
   * AccoFinder hosts are siblings everywhere it runs: `<desk>.accofinder.test` in development and
   * `<desk>.accofinder.com` on the estate, with the identity service always at `account.<apex>`. So the
   * apex under the current host is a fact about this request rather than a hostname written into a
   * file, and taking it apart answers the question correctly on both deployments and on any future one.
   *
   * It gives up and returns the relative path when there is no apex to hang `account.` off: an IP
   * address (a phone preview), `localhost`, or a platform host such as `acco-web-588.azurewebsites.net`.
   * A relative path can be wrong, but it is wrong on a site the member can still reach, which beats a
   * name that resolves nowhere.
   */
  function siblingSigninUrl() {
    const host = String(location.hostname || '').toLowerCase();
    if (!host.includes('.') || /^[0-9.]+$/.test(host) || /(^|\.)azurewebsites\.net$/.test(host)) return '/login';
    const port = location.port ? ':' + location.port : '';
    return location.protocol + '//account.' + host.replace(DESK_LABEL, '') + port + '/login';
  }
  const SIGNIN_URL = mount.dataset.signinUrl || siblingSigninUrl();
  const BELL_FEED = mount.dataset.notificationsUrl || '/api/notifications';
  const BELL_READ = mount.dataset.notificationsReadUrl || '/api/notifications/read';
  /** Only services/web has a page for the whole feed; other surfaces live in notify's own inbox. */
  const BELL_PAGE = mount.dataset.notificationsPage || '';
  /**
   * The empty feed is surface-specific: a provider is never told to "apply for a listing",
   * and a landlord is not waiting on their own applications. Only web (seekers/landlords'
   * marketplace side) keeps the original sentence.
   */
  const BELL_EMPTY = {
    provider: 'Nothing yet. A job a landlord assigns to you will show up here.',
    portal: 'Nothing yet. Rental applications and maintenance updates will show up here.',
    staff: 'Nothing yet.',
  }[app] || 'Nothing yet. Apply for a listing or chat with a landlord to get something here.';
  const BELL_MS = 20000;
  const bellMarkup = `
        <div class="cf-bell">
          <button type="button" class="cf-bell-btn" id="cf-bell-btn" aria-label="Notifications" aria-haspopup="true">${icon('Notifications')}</button>
          <div class="cf-bell-menu" id="cf-bell-menu" role="menu"></div>
        </div>`;

  function render(role, caps, asMember) {
    currentRole = role || '';
    currentCaps = caps || [];
    memberBar = Boolean(asMember) || Boolean(currentRole || currentCaps.length);
    const links = linksFor(currentRole, currentCaps, memberBar);
    /**
     * A door the account was not approved for never becomes a tab (brief §4) — but it stays something a member
     * can ask for, and §5/§6 put those forms on services/web, so the way in rides under the avatar with the
     * profile link rather than next to the desks they already hold. A grantless visitor sees neither: the bar
     * offers them the sign-in button, and the application is what the refused desk sends them to after that.
     */
    const apply = memberBar ? (APPLY_PATHS[app] || [])
      .filter(([, , cap]) => !currentCaps.includes(cap))
      .map(([path, label]) => `<a href="${esc(path)}">${icon(label)}${esc(label)}</a>`).join('') : '';
    mount.className = 'cf-nav';
    mount.innerHTML = `
      <a class="cf-logo" href="/">
        <span class="cf-logo-mark">A</span><span class="cf-logo-word">AccoFinder</span>
      </a>
      ${SEARCH_PATH[app] ? `
      <form class="cf-nav-search" method="get" action="${SEARCH_PATH[app]}" role="search">
        <button type="submit" class="cf-nav-search-btn" aria-label="Search">
          ${icon('Search').replace('cf-ic', 'cf-ic cf-search-ic')}
        </button>
        <label class="cf-sr" for="cf-nav-q">Search AccoFinder</label>
        <input id="cf-nav-q" type="search" name="q" placeholder="${SEARCH_PLACEHOLDER}" maxlength="120" autocomplete="off">
      </form>` : ''}
      <nav class="cf-nav-links">${links
        .map(({ url, label }) => `<a class="cf-nav-link${isActive(url) ? ' active' : ''}" href="${esc(url)}"${label === 'Messages' ? ' data-nav-count="messages"' : ''}${MOBILE_LINKS.includes(label) ? ' data-cf-mobile' : ''}>${icon(label)}<span>${esc(label)}</span></a>`).join('')}</nav>
      <div class="cf-nav-actions">
        ${bellOn ? bellMarkup : ''}
        <div id="cf-user-slot" class="row">
          <a class="cf-btn cf-btn-primary cf-btn-sm" href="${esc(SIGNIN_URL + (SIGNIN_URL.includes('?') ? '&' : '?') + 'next=' + encodeURIComponent(location.href))}">Log in</a>
        </div>
      </div>
      <div id="cf-user-menu" class="cf-menu">
        <div class="row cf-menu-head"><div class="cf-avatar" id="cf-menu-avatar"></div>
          <div><div class="cf-strong" id="cf-menu-name"></div><div class="small muted" id="cf-menu-role"></div></div></div>
        <hr>
        ${PROFILE_PATH[app] ? `<a href="${PROFILE_PATH[app]}">${icon('Profile')}My profile</a>` : ''}
        ${apply}
        <button id="cf-logout">${icon('Settings')}Log out</button>
      </div>`;
  }

  render(currentRole, currentCaps, false);

  /**
   * Enter in the search box must search on every keyboard. Implicit form submission covers
   * a desktop Enter, but an on-screen "Go" key is not obliged to, so the one action the box
   * exists for is stated rather than assumed. Delegated from the mount because render() can
   * replace the form while a role is being resolved.
   */
  mount.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !e.target || e.target.id !== 'cf-nav-q') return;
    const form = e.target.form;
    if (!form) return;
    e.preventDefault();
    if (typeof form.requestSubmit === 'function') form.requestSubmit(); else form.submit();
  });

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
        : `<div class="cf-bell-empty">${esc(BELL_EMPTY)}</div>`;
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
    const caps = grantsFor(u.user.role, readCaps(u.user.capabilities));
    // Either half can move while the page is open, and the grants list is the one an approval changes — which is
    // how a member who was just let onto the host desk sees the door appear without signing out first (§12).
    if (u.user.role !== currentRole || caps.join(' ') !== currentCaps.join(' ')) render(u.user.role, caps, true);
    const slot = document.getElementById('cf-user-slot');
    slot.innerHTML = `<button class="cf-avatar" id="cf-avatar-btn" title="${esc(u.user.full_name)}">${esc(initials(u.user.full_name))}</button>`;
    document.getElementById('cf-menu-name').textContent = u.user.full_name;
    document.getElementById('cf-menu-role').textContent = memberWords(u.user.role, caps);
    document.getElementById('cf-menu-avatar').textContent = initials(u.user.full_name);
    const menu = document.getElementById('cf-user-menu');
    document.getElementById('cf-avatar-btn').onclick = () => menu.classList.toggle('open');
    document.addEventListener('click', (e) => { if (!menu.contains(e.target) && e.target.id !== 'cf-avatar-btn') menu.classList.remove('open'); });
    document.getElementById('cf-logout').onclick = async () => {
      // Two things this call had to get right, and got wrong.
      //
      // The header: every desk refuses a state-changing /api/* call that does not carry
      // `X-Requested-With: fetch` (ApiGuard, CONVENTIONS.md CSRF), so this request answered 403 and the
      // session survived the click. The member was sent to the sign-in page still signed in.
      //
      // The navigation: a desk that cannot be reached must not strand the visitor on the page they just
      // asked to leave, so the fetch is allowed to fail and the redirect happens either way. Clearing the
      // cookie is what services/account's own sign-out does when its store is down, for the same reason.
      try {
        await fetch('/api/logout', {
          method: 'POST',
          credentials: 'include',
          headers: { 'X-Requested-With': 'fetch' },
        });
      } catch (e) { /* offline, aborted, 500: the sign-in page is still the right place to land */ }
      location.href = SIGNIN_URL;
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
    // A multipart or binary body must reach fetch untouched: JSON-encoding a FormData
    // turns it into "{}", and multer then reads a request with no file parts at all.
    const { body: raw, headers: extra, ...rest } = opts;
    const carrier = raw instanceof FormData || raw instanceof Blob || raw instanceof URLSearchParams;
    const headers = { 'X-Requested-With': 'fetch', ...(carrier ? {} : { 'Content-Type': 'application/json' }), ...(extra || {}) };
    const body = raw === undefined ? undefined : carrier ? raw : JSON.stringify(raw);
    const r = await fetch(path, { credentials: 'include', ...rest, headers, body });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(d?.error?.message || 'Request failed'), { status: r.status, code: d?.error?.code });
    return d;
  };
})();
