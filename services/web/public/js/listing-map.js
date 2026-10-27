/* A listing's own map — the detailed view behind the search page's marker.
   (task: view the property location, check proximity, see the travel it costs)

   Three jobs, in the order a seeker does them: where is this place (the pin), what is
   around it (the amenities the maps service measured), and what would the trip cost
   (walking and driving from here to a campus or workplace they name).

   Nothing here invents an answer. With no Mapbox token the pin stays on the flat panel it
   was drawn on; with no map service the amenity line says it could not be looked up and
   keeps the addresses the seeker can still read. */
(function () {
  'use strict';

  const CF = window.CF || {};
  /** Longer than this and the honest answer is "you would drive", not a walking time. */
  const WALKABLE_KM = 3;
  /** A problem arriving from the proxy is a sentence or an {code,message} — print whichever it is. */
  function whyOf(problem) {
    if (!problem) return null;
    return typeof problem === 'string' ? problem : (problem.message || problem.code || null);
  }
  /* map.js is loaded first (same defer order the page asks for); if it is not there, every
     map call below answers "no map" rather than throwing at the first click. */
  const CFMap = window.CFMap || {
    wants: function () { return false; },
    focus: function () { return false; },
    drawRoute: function () { return false; },
  };

  const mount = document.querySelector('[data-cf-listing-map]');
  if (!mount) return;

  const lat = Number(mount.dataset.lat);
  const lng = Number(mount.dataset.lng);
  const nearbyBox = document.querySelector('[data-cf-nearby]');
  const id = Number(nearbyBox && nearbyBox.dataset.listing);
  mount.setAttribute('aria-label', 'Map of ' + (mount.dataset.title || 'this listing'));

  /* ---------- the panel the map replaces ---------- */
  function panelPin() {
    const pin = mount.querySelector('.cf-location-pin');
    if (!pin || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
    // The same projection the server-drawn panel used: a place on the map, not a scale.
    pin.style.left = (18 + ((lng + 180) / 360) * 64).toFixed(2) + '%';
    pin.style.top = (18 + ((90 - lat) / 180) * 64).toFixed(2) + '%';
  }

  /* ---------- amenities ---------- */
  function placeRow(place) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = place.label;
    li.appendChild(name);
    if (place.distance) {
      const km = document.createElement('strong');
      km.textContent = place.distance;
      li.appendChild(km);
    }
    if (Number.isFinite(Number(place.lat))) {
      li.className = 'cf-nearby-clickable';
      li.tabIndex = 0;
      li.title = 'Show this on the map';
      function show() { CFMap.focus(mount, place.lat, place.lng); }
      li.addEventListener('click', show);
      li.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); show(); } });
    }
    return li;
  }

  function drawGroups(nearby, radiusKm) {
    const panel = document.querySelector('[data-cf-nearby]');
    if (!panel) return;
    const pending = panel.querySelector('[data-cf-nearby-pending]');
    if (pending) pending.remove();
    (nearby || []).forEach(function (group) {
      if (!group.places || !group.places.length) return;
      const box = document.createElement('div');
      box.className = 'cf-nearby-group';
      const head = document.createElement('h3');
      head.textContent = group.label || group.bucket;
      if (group.provider) {
        const from = document.createElement('span');
        from.className = 'cf-nearby-from';
        from.textContent = group.provider;
        head.appendChild(from);
      }
      box.appendChild(head);
      const ul = document.createElement('ul');
      ul.className = 'cf-nearby-places';
      group.places.forEach(function (place) { ul.appendChild(placeRow(place)); });
      box.appendChild(ul);
      panel.appendChild(box);
    });
    if (!panel.querySelector('.cf-nearby-group')) return;
    const note = document.createElement('p');
    note.className = 'cf-nearby-note';
    note.textContent = 'Straight-line distances from this pin, measured up to '
      + (radiusKm || 10) + ' km around it.';
    panel.appendChild(note);
  }

  async function loadAmenities() {
    const panel = document.querySelector('[data-cf-nearby]');
    if (!panel || !id || panel.querySelector('.cf-nearby-group')) return;
    const pending = panel.querySelector('[data-cf-nearby-pending]');
    const data = await CF.get('/api/maps/listings/' + id + '/nearby');
    if (data && data.nearby && data.nearby.length) {
      drawGroups(data.nearby, data.radius_km);
      return;
    }
    if (pending) {
      const why = whyOf(data && data.problem);
      pending.textContent = why
        ? 'The places around this listing could not be looked up right now (' + why + '). The pin is still exact.'
        : 'No university, transport or shop was found within the measured distance of this pin.';
    }
  }

  /* ---------- the trip ---------- */
  function chip(label, value, kind) {
    const span = document.createElement('span');
    span.className = 'cf-commute-chip' + (kind ? ' is-' + kind : '');
    const strong = document.createElement('strong');
    strong.textContent = value;
    span.appendChild(document.createTextNode(label + ' '));
    span.appendChild(strong);
    return span;
  }

  function renderRoutes(out, chosen) {
    const box = document.querySelector('[data-cf-commute-out]');
    if (!box) return;
    box.hidden = false;
    box.innerHTML = '';
    const head = document.createElement('p');
    head.className = 'cf-commute-head';
    head.textContent = 'From this listing to ' + (out.to_label || 'the place you picked') + ':';
    box.appendChild(head);

    const rows = document.createElement('div');
    rows.className = 'cf-commute-chips';
    const walking = out.routes && out.routes.walking;
    const driving = out.routes && out.routes.driving;
    if (walking && walking.ok) {
      if (Number(walking.km) <= WALKABLE_KM) {
        rows.appendChild(chip('Walk', walking.minutes + ' min (' + walking.km + ' km)', 'walk'));
      } else {
        rows.appendChild(chip('Walk', Math.round(walking.km) + ' km — too far to walk', 'far'));
      }
    }
    if (driving && driving.ok) rows.appendChild(chip('Drive', driving.minutes + ' min (' + driving.km + ' km)', 'drive'));
    if (!rows.childNodes.length) {
      const none = document.createElement('span');
      none.className = 'cf-commute-none';
      none.textContent = whyOf(out.problem) || 'No route could be found between those two points.';
      rows.appendChild(none);
    }
    box.appendChild(rows);

    // The drawn line follows whichever mode the chips are about.
    const route = (out.routes || {})[chosen];
    if (route && route.ok && route.geometry && !CFMap.drawRoute(mount, route.geometry)) {
      const p = document.createElement('p');
      p.className = 'cf-commute-map-note small muted';
      p.textContent = 'That trip is measured, but there is no map here to draw it on.';
      box.appendChild(p);
    }
  }

  function wireCommute() {
    const form = document.querySelector('[data-cf-commute]');
    const input = document.querySelector('[data-cf-commute-input]');
    const picks = document.querySelector('[data-cf-commute-picks]');
    if (!form || !input || !picks || !id) return;
    let timer = null;
    let seq = 0;

    function hide() { picks.hidden = true; picks.innerHTML = ''; }

    function askRoute(place) {
      hide();
      input.value = place.label;
      const out = document.querySelector('[data-cf-commute-out]');
      if (out) { out.hidden = false; out.innerHTML = '<p class="small muted">Measuring the trip…</p>'; }
      CF.get('/api/maps/listings/' + id + '/route?to_lat=' + encodeURIComponent(place.lat)
        + '&to_lng=' + encodeURIComponent(place.lng)).then(function (data) {
        if (!data) {
          if (out) out.innerHTML = '<p class="cf-commute-none">The route could not be measured right now.</p>';
          return;
        }
        renderRoutes({
          routes: data.routes, problem: data.problem,
          to_label: place.label,
        }, data.routes && data.routes.walking && data.routes.walking.ok
          && Number(data.routes.walking.km) <= WALKABLE_KM ? 'walking' : 'driving');
      });
    }

    function draw(data, askedFor) {
      if (input.value.trim() !== askedFor) return;
      const list = (data && data.places) || [];
      picks.innerHTML = '';
      picks.hidden = false;
      if (!list.length) {
        const p = document.createElement('p');
        p.className = 'cf-place-none';
        p.textContent = data ? 'No place matched that.' : 'Places could not be looked up right now.';
        picks.appendChild(p);
        return;
      }
      const ul = document.createElement('ul');
      ul.className = 'cf-place-list';
      list.forEach(function (place) {
        const li = document.createElement('li');
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'cf-place-pick';
        const label = document.createElement('span');
        label.className = 'cf-place-label';
        label.textContent = place.label;
        btn.appendChild(label);
        const meta = [place.kind, place.city].filter(Boolean).join(' · ');
        if (meta) {
          const small = document.createElement('span');
          small.className = 'cf-place-meta';
          small.textContent = meta;
          btn.appendChild(small);
        }
        btn.addEventListener('click', function () { askRoute(place); });
        li.appendChild(btn);
        ul.appendChild(li);
      });
      picks.appendChild(ul);
    }

    input.addEventListener('input', function () {
      const term = input.value.trim();
      clearTimeout(timer);
      if (term.length < 3) { hide(); return; }
      const askedFor = term;
      const mine = ++seq;
      timer = setTimeout(function () {
        CF.get('/api/maps/places?q=' + encodeURIComponent(term)).then(function (data) {
          if (mine === seq) draw(data, askedFor);
        });
      }, 320);
    });

    input.addEventListener('keydown', function (e) { if (e.key === 'Escape') hide(); });
    form.addEventListener('submit', function (e) { e.preventDefault(); });
    document.addEventListener('click', function (e) {
      if (!picks.hidden && !picks.contains(e.target) && e.target !== input) hide();
    });
  }

  /* ---------- the kinds of place a seeker switches onto the map ---------- */

  /**
   * One bucket per ask, because the sweep is up to four vendor queries per bucket on a
   * geocoder that answers about one a second — a seeker who wants clinics should not wait
   * through five kinds to see them.
   * @returns {Promise<object|null>} the measured group, or null when nothing answered
   */
  async function loadPlacesBucket(bucket) {
    const data = await CF.get('/api/maps/listings/' + id + '/nearby?buckets=' + encodeURIComponent(bucket));
    if (!data || !data.nearby) return null;
    const group = data.nearby.filter(function (g) { return g.bucket === bucket; })[0];
    return group || { bucket: bucket, places: [] };
  }

  function placeKeys() {
    const row = document.querySelector('[data-cf-poi-keys]');
    if (!row || !window.CFPlaces) return;
    CFPlaces.build(row, mount, {
      load: loadPlacesBucket,
      radiusKm: 10,
      hint: 'Tap a kind to put it on the map around this pin.',
    });
  }

  /* ---------- go ---------- */
  if (window.CFMap && CFMap.wants(mount) && Number.isFinite(lat) && Number.isFinite(lng)) {
    const placeholder = mount.querySelector('.cf-location-map-surface');
    if (placeholder) placeholder.remove();
    CFMap.render(mount, {
      center: { lat: lat, lng: lng },
      zoom: 14,
      single: true,
      centerPin: false,
      onFocus: function () {},
    }).then(function (liveMap) {
      if (!liveMap) panelPin();
      else placeKeys();
      wireCommute();
      loadAmenities();
    });
  } else {
    panelPin();
    loadAmenities();
  }
}());
