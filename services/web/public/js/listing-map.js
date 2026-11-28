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
  /** The listing's own words for where it is — the pre-filled "From", and any trip's start. */
  const commuteForm = document.querySelector('[data-cf-commute]');
  const listingLabel = (commuteForm && commuteForm.dataset.fromLabel) || 'this listing';
  mount.setAttribute('aria-label', 'Map of ' + (mount.dataset.title || 'this listing'));

  /* ---------- the panel the map replaces ---------- */
  function panelPin() {
    const pin = mount.querySelector('.cf-location-pin');
    if (!pin || !Number.isFinite(lat) || !Number.isFinite(lng)) return;
    // The same projection the server-drawn panel used: a place on the map, not a scale.
    pin.style.left = (18 + ((lng + 180) / 360) * 64).toFixed(2) + '%';
    pin.style.top = (18 + ((90 - lat) / 180) * 64).toFixed(2) + '%';
  }

  /* ---------- places near a pin ---------- */

  /**
   * One place in the panel's list: its name, how far off it lies in a straight line, and a
   * way to bring it up on the map. Built here so the list and the pins read from one shape.
   */
  function placeRow(place) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = place.label;
    li.appendChild(name);
    const km = place.distance || (CF.km ? CF.km(place.km) : '');
    if (km) {
      const strong = document.createElement('strong');
      strong.textContent = km;
      li.appendChild(strong);
    }
    if (Number.isFinite(Number(place.lat)) && Number.isFinite(Number(place.lng))) {
      li.className = 'cf-nearby-clickable';
      li.tabIndex = 0;
      li.title = 'Show this on the map';
      function show() { CFMap.focus(mount, place.lat, place.lng); }
      li.addEventListener('click', show);
      li.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); show(); } });
    }
    return li;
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

  /**
   * The form of transport to use, and why. Only ever picks between the two the vendor can
   * actually route — walking and driving — rather than guessing at a train nobody scheduled.
   * @returns {{mode:string,text:string,because:string}|null} null when neither answered
   */
  function recommend(routes) {
    const walking = routes && routes.walking;
    const driving = routes && routes.driving;
    const walkOk = walking && walking.ok;
    const driveOk = driving && driving.ok;
    if (walkOk && Number(walking.km) <= WALKABLE_KM) {
      return {
        mode: 'walking',
        text: 'Walk — about ' + walking.minutes + ' min on foot (' + walking.km + ' km).',
        because: 'The trip is close enough to cover on foot, so no car is needed for it.',
      };
    }
    if (driveOk) {
      const because = walkOk
        ? 'On foot it is ' + walking.km + ' km (' + walking.minutes + ' min) — farther than the '
          + WALKABLE_KM + ' km most people walk, so driving is the practical choice.'
        : 'Driving covers it in about ' + driving.minutes + ' min (' + driving.km + ' km).';
      return {
        mode: 'driving',
        text: 'Drive — about ' + driving.minutes + ' min (' + driving.km + ' km).',
        because: because,
      };
    }
    if (walkOk) {
      return {
        mode: 'walking',
        text: 'Walk — about ' + walking.minutes + ' min (' + walking.km + ' km).',
        because: 'No driving route answered, so the walking route is what is measured.',
      };
    }
    return null;
  }

  /**
   * Draw one measured trip: the form of transport to use, why, and the numbers behind it.
   * The standoff between the trip widget and a clicked place is only the heading, so both
   * answers come from here and cannot drift apart.
   * @param {HTMLElement} box      where to put it
   * @param {{routes:object,problem:*}} out  what the proxy answered
   * @param {{head?:boolean, draw?:boolean}} [opts]
   */
  function renderRoutes(box, out, fromLabel, toLabel, opts) {
    const options = opts || {};
    if (!box) return;
    box.hidden = false;
    box.innerHTML = '';
    if (options.head !== false) {
      const head = document.createElement('p');
      head.className = 'cf-commute-head';
      head.textContent = 'From ' + fromLabel + ' to ' + toLabel + ':';
      box.appendChild(head);
    }

    const routes = out.routes || {};
    const reco = recommend(routes);
    if (reco) {
      const card = document.createElement('div');
      card.className = 'cf-commute-reco is-' + (reco.mode === 'walking' ? 'walk' : 'drive');
      const tag = document.createElement('span');
      tag.className = 'cf-commute-reco-tag';
      tag.textContent = 'Suggested';
      card.appendChild(tag);
      const line = document.createElement('p');
      line.className = 'cf-commute-reco-line';
      line.textContent = reco.text;
      card.appendChild(line);
      const why = document.createElement('p');
      why.className = 'cf-commute-reco-why';
      why.textContent = reco.because;
      card.appendChild(why);
      box.appendChild(card);
    }

    const rows = document.createElement('div');
    rows.className = 'cf-commute-chips';
    const walking = routes.walking;
    const driving = routes.driving;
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

    if (options.draw === false) return;
    // The drawn line follows the form of transport being suggested, or whichever answered.
    const chosen = reco ? reco.mode : (walking && walking.ok ? 'walking' : 'driving');
    const route = routes[chosen];
    if (route && route.ok && route.geometry && !CFMap.drawRoute(mount, route.geometry)) {
      const p = document.createElement('p');
      p.className = 'cf-commute-map-note small muted';
      p.textContent = 'That trip is measured, but there is no map here to draw it on.';
      box.appendChild(p);
    }
  }

  /**
   * One type-ahead field over `/api/maps/places`. Reports the place the seeker picks to
   * `onPick`, and reports null the moment they type over a choice — so a half-typed address
   * never routes from a point it no longer names.
   */
  function autocomplete(input, picks, onPick) {
    let timer = null;
    let seq = 0;
    function hide() { picks.hidden = true; picks.innerHTML = ''; }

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
        btn.addEventListener('click', function () {
          input.value = place.label;
          hide();
          onPick(place);
        });
        li.appendChild(btn);
        ul.appendChild(li);
      });
      picks.appendChild(ul);
    }

    input.addEventListener('input', function () {
      const term = input.value.trim();
      clearTimeout(timer);
      onPick(null);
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
    document.addEventListener('click', function (e) {
      if (!picks.hidden && !picks.contains(e.target) && e.target !== input) hide();
    });
  }

  function wireCommute() {
    const form = commuteForm;
    const fromInput = document.querySelector('[data-cf-commute-from]');
    const toInput = document.querySelector('[data-cf-commute-to]');
    const fromPicks = document.querySelector('[data-cf-commute-from-picks]');
    const toPicks = document.querySelector('[data-cf-commute-to-picks]');
    const out = document.querySelector('[data-cf-commute-out]');
    if (!form || !fromInput || !toInput || !fromPicks || !toPicks || !out || !id) return;

    /** Places the seeker picked from a suggestion; a typed field they never picked stays null. */
    let origin = null;
    let destination = null;

    function say(message, className) {
      out.hidden = false;
      out.innerHTML = '';
      const p = document.createElement('p');
      p.className = className || 'small muted';
      p.textContent = message;
      out.appendChild(p);
    }

    /** A field's chosen place, or its typed text placed on the map when nothing was picked. */
    function placeOf(picked, text) {
      const term = String(text || '').trim();
      if (picked || term.length < 3) return Promise.resolve(picked || null);
      return CF.get('/api/maps/places?q=' + encodeURIComponent(term)).then(function (data) {
        const place = data && data.places && data.places[0];
        return place ? { lat: place.lat, lng: place.lng, label: place.label } : null;
      });
    }

    function run(from, to) {
      const query = [
        'to_lat=' + encodeURIComponent(to.lat),
        'to_lng=' + encodeURIComponent(to.lng),
        'mode=walking,driving',
      ];
      if (from) query.push('from_lat=' + encodeURIComponent(from.lat), 'from_lng=' + encodeURIComponent(from.lng));
      CF.get('/api/maps/listings/' + id + '/route?' + query.join('&')).then(function (data) {
        if (!data) { say('The route could not be measured right now.', 'cf-commute-none'); return; }
        renderRoutes(out, data, from ? from.label : listingLabel, to.label);
      });
    }

    // Picking a suggestion only fills the field; the trip is measured when the seeker sends it.
    autocomplete(fromInput, fromPicks, function (place) { origin = place; });
    autocomplete(toInput, toPicks, function (place) { destination = place; });

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      const typedTo = toInput.value.trim();
      if (!destination && !typedTo) { say('Name where you are going, then send it for a recommendation.', 'cf-commute-none'); return; }
      // An edited start that was never picked has to be placed first, or the trip would be
      // measured from the listing while the field reads something else.
      const typedFrom = fromInput.value.trim() === listingLabel ? '' : fromInput.value.trim();
      say('Measuring the trip…');
      Promise.all([placeOf(origin, typedFrom), placeOf(destination, typedTo)]).then(function (ends) {
        if (!ends[1]) { say('That destination could not be placed on the map. Pick one from the list, then send again.', 'cf-commute-none'); return; }
        if (typedFrom && !ends[0]) { say('That starting address could not be placed on the map. Pick one from the list, or clear it to start from the listing.', 'cf-commute-none'); return; }
        origin = ends[0];
        destination = ends[1];
        run(origin, destination);
      });
    });
  }

  /* ---------- what a pressed place costs to reach ----------

     A pin, or a kind of place, answers "where"; the seeker's real question is "how would I
     get there". The map hands a pin press over (map.js dispatches `cf:place`) and the chip
     row hands a kind press over (`onGroup`), so one panel under Location answers both —
     measured by the same proxy and drawn by the same renderer as the trip widget, rather
     than a second bubble that could disagree with it. */

  /** How far the chip row sweeps, so the panel can say what was actually searched. */
  const KIND_RADIUS_KM = 10;
  const placeRecoPanel = document.querySelector('[data-cf-place-reco]');

  function clearPlaceReco() {
    if (!placeRecoPanel) return;
    placeRecoPanel.hidden = true;
    placeRecoPanel.innerHTML = '';
  }

  /**
   * Open the panel on a heading with a dismiss button, and bring it into view.
   * @returns {HTMLElement|null} the panel to write the answer into
   */
  function openPlaceReco(titleText) {
    if (!placeRecoPanel) return null;
    placeRecoPanel.hidden = false;
    placeRecoPanel.innerHTML = '';
    const bar = document.createElement('div');
    bar.className = 'cf-place-reco-head';
    const title = document.createElement('strong');
    title.className = 'cf-place-reco-title';
    title.textContent = titleText;
    bar.appendChild(title);
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'cf-place-reco-close';
    close.setAttribute('aria-label', 'Dismiss this recommendation');
    close.textContent = '×';
    close.addEventListener('click', clearPlaceReco);
    bar.appendChild(close);
    placeRecoPanel.appendChild(bar);
    // A panel that opened off-screen would be the same as no panel at all.
    if (placeRecoPanel.scrollIntoView) placeRecoPanel.scrollIntoView({ block: 'nearest' });
    return placeRecoPanel;
  }

  /** A short line under the heading: what the press was about, and how far off it lies. */
  function leadLine(panel, lead, place) {
    const strapline = document.createElement('p');
    strapline.className = 'cf-place-reco-kind small muted';
    const straight = place && CF.km ? CF.km(place.km) : '';
    strapline.textContent = [lead, straight ? straight + ' away as the crow flies' : '']
      .filter(Boolean).join(' · ') || 'Near this listing';
    panel.appendChild(strapline);
  }

  /** The walk-or-drive answer for one place, measured from this listing. */
  function appendRecommendation(panel, place, nameIt) {
    const toLat = Number(place && place.lat);
    const toLng = Number(place && place.lng);
    if (!Number.isFinite(toLat) || !Number.isFinite(toLng)) return;
    const name = (place && place.label) || 'This place';
    const body = document.createElement('div');
    body.className = 'cf-place-reco-body';
    body.innerHTML = '<p class="small muted">Measuring how to get there…</p>';
    panel.appendChild(body);
    const query = 'to_lat=' + encodeURIComponent(toLat)
      + '&to_lng=' + encodeURIComponent(toLng) + '&mode=walking,driving';
    CF.get('/api/maps/listings/' + id + '/route?' + query).then(function (data) {
      if (!data) {
        body.innerHTML = '<p class="cf-commute-none">How to get there could not be measured right now.</p>';
        return;
      }
      renderRoutes(body, data, listingLabel, name, { head: nameIt === true });
    });
  }

  /**
   * How to reach one place, by the same walk-or-drive rule the trip widget uses.
   * @param {{lat:number,lng:number,label:string,km?:number}} place
   * @param {string} lead  what the place is, or why it is this one
   */
  function showPlaceReco(place, lead) {
    if (!id) return;
    if (!Number.isFinite(Number(place && place.lat)) || !Number.isFinite(Number(place && place.lng))) return;
    const panel = openPlaceReco((place && place.label) || 'This place');
    if (!panel) return;
    leadLine(panel, lead, place);
    appendRecommendation(panel, place, false);
  }

  /** Nothing of that kind was found — say so in the panel the press asked for. */
  function showKindEmpty(label) {
    const panel = openPlaceReco(label);
    if (!panel) return;
    const note = document.createElement('p');
    note.className = 'cf-commute-none';
    note.textContent = 'No ' + String(label).toLowerCase() + ' within ' + KIND_RADIUS_KM
      + ' km of this pin.';
    panel.appendChild(note);
  }

  /**
   * A chip was pressed: name what is around, then suggest how to reach the nearest of them.
   * @param {string} bucket
   * @param {object|null} group  what was measured, or null when the chip went off
   */
  function showKindReco(bucket, group) {
    if (!group) { clearPlaceReco(); return; }
    const label = group.label || (window.CFPlaces && CFPlaces.labelOf(bucket)) || bucket;
    const places = (group.places || []).filter(function (place) {
      return Number.isFinite(Number(place.lat)) && Number.isFinite(Number(place.lng));
    });
    if (!places.length) { showKindEmpty(label); return; }
    // Nearest first, so the list and the suggestion both lead with the one a seeker would use.
    places.sort(function (a, b) { return Number(a.km) - Number(b.km); });
    const panel = openPlaceReco(label);
    if (!panel) return;
    leadLine(panel, places.length + (places.length === 1 ? ' place' : ' places')
      + ' within ' + KIND_RADIUS_KM + ' km'
      + (group.provider ? ' · ' + group.provider : ''), null);
    appendRecommendation(panel, places[0], true);
    const list = document.createElement('ul');
    list.className = 'cf-nearby-places cf-place-reco-list';
    places.forEach(function (place) { list.appendChild(placeRow(place)); });
    panel.appendChild(list);
  }

  function wirePlaceReco() {
    if (!placeRecoPanel || !id) return;
    mount.addEventListener('cf:place', function (event) {
      const detail = (event && event.detail) || {};
      showPlaceReco(detail.place || {}, detail.label || 'Near this listing');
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
      radiusKm: KIND_RADIUS_KM,
      hint: 'Tap a kind to put it on the map around this pin.',
      // A pressed chip answers with the nearest of that kind, so the seeker does not have to
      // read five pins to learn which stop or mall they would actually use.
      onGroup: showKindReco,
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
      else { placeKeys(); wirePlaceReco(); }
      wireCommute();
    });
  } else {
    panelPin();
  }
}());
