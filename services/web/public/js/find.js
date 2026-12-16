/* Find page (hi-fi 05) — three progressive improvements over the plain HTML:
   the price slider paints its filled stretch and keeps its two handles from
   crossing, changing a filter goes straight back to page 1 instead of waiting
   for the submit button, and the map places each price pill at its listing's
   real coordinates. Every one of these is a decoration: with JavaScript off the
   same form posts the same params and the pills still list every price. */
(function () {
  'use strict';

  function money(n) {
    const rounded = Math.round(Number(n) || 0);
    return 'R' + String(rounded).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  }

  /* ---------- price slider ---------- */
  const range = document.querySelector('[data-cf-range]');
  if (range) {
    const lo = range.querySelector('[data-cf-range-min]');
    const hi = range.querySelector('[data-cf-range-max]');
    const fill = range.querySelector('[data-cf-range-fill]');
    const loOut = range.form && range.form.querySelector('[data-cf-range-lo]');
    const hiOut = range.form && range.form.querySelector('[data-cf-range-hi]');
    const floor = Number(lo.min);
    const ceil = Number(lo.max);
    const span = Math.max(1, ceil - floor);

    function paint() {
      let a = Number(lo.value);
      let b = Number(hi.value);
      if (a > b) {
        if (document.activeElement === lo) b = a; else a = b;
        lo.value = String(a);
        hi.value = String(b);
      }
      const left = ((a - floor) / span) * 100;
      const right = 100 - ((b - floor) / span) * 100;
      if (fill) fill.style.cssText = 'left:' + left + '%;right:' + right + '%';
      if (loOut) loOut.textContent = money(a);
      if (hiOut) hiOut.textContent = money(b);
    }

    range.classList.add('is-js');
    [lo, hi].forEach(function (input) {
      input.addEventListener('input', paint);
      input.addEventListener('change', paint);
    });
    paint();
  }

  /* ---------- auto-submit ---------- */
  const form = document.querySelector('[data-cf-filter-form]');
  if (form) {
    let typed = null;
    function send() {
      clearTimeout(typed);
      typed = null;
      form.submit();
    }
    /* Picking anything — a tick, a chip, a slider handle, a dropdown, a date — applies it at once.
       Read `el.type`, not an [type=…] selector: an input with no type attribute is a text box to
       the DOM but matches none of those selectors. */
    const PICKED = ['radio', 'checkbox', 'range', 'number', 'date'];
    form.addEventListener('change', function (e) {
      const el = e.target;
      if (el.tagName === 'SELECT' || (el.tagName === 'INPUT' && PICKED.includes(el.type))) send();
    });
    /* Typed filters (price, sleeps, keyword, suburb) are sent once the typing pauses, so 1100 is
       never posted as 1, 11, 110 … The "Near a place" box is left out: its own picker owns the
       submit, and a half-typed place name is not a filter. */
    const TYPED = ['number', 'search', 'text'];
    form.addEventListener('input', function (e) {
      const el = e.target;
      if (el.tagName !== 'INPUT' || !TYPED.includes(el.type)) return;
      if (el.matches('[data-cf-place]')) return;
      clearTimeout(typed);
      typed = setTimeout(send, 600);
    });
  }

  /* ---------- map ---------- */
  const map = document.querySelector('[data-cf-map]');
  const pins = map ? Array.prototype.slice.call(map.querySelectorAll('.cf-map-pin')) : [];
  const nearField = document.querySelector('[data-cf-near]');

  /**
   * The panel layout: pills placed against each other at their real coordinates. It is a
   * picture of the spread of the results and nothing more — which is why it only ever runs
   * when a real map is not available, and the note under the panel says as much.
   */
  function panelLayout() {
    const points = pins.map(function (pin) {
      return { lat: Number(pin.dataset.lat), lng: Number(pin.dataset.lng) };
    }).filter(function (p) {
      return Number.isFinite(p.lat) && Number.isFinite(p.lng);
    });

    if (points.length) {
      const box = points.reduce(function (acc, p) {
        return {
          minLat: Math.min(acc.minLat, p.lat), maxLat: Math.max(acc.maxLat, p.lat),
          minLng: Math.min(acc.minLng, p.lng), maxLng: Math.max(acc.maxLng, p.lng),
        };
      }, { minLat: Infinity, maxLat: -Infinity, minLng: Infinity, maxLng: -Infinity });

      // A single place, or a whole result set on one rooftop, has no span to divide by.
      const latSpan = box.maxLat - box.minLat || 1;
      const lngSpan = box.maxLng - box.minLng || 1;
      // Pills stay inside the panel's own padding and above the preview card.
      const X = [10, 90];
      const Y = [8, 74];

      map.classList.add('is-js');
      pins.forEach(function (pin) {
        const lat = Number(pin.dataset.lat);
        const lng = Number(pin.dataset.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
        const x = points.length === 1 ? 50 : X[0] + ((lng - box.minLng) / lngSpan) * (X[1] - X[0]);
        const y = points.length === 1 ? 40 : Y[1] - ((lat - box.minLat) / latSpan) * (Y[1] - Y[0]);
        pin.style.cssText = 'left:' + x.toFixed(2) + '%;top:' + y.toFixed(2) + '%';
      });
    }

    /* Hovering a pill previews that place in the card, the way the design's
       focused pin drives it. The card starts on the first result server-side. */
    const card = map.querySelector('[data-cf-map-card]');
    if (card) {
      const link = card.querySelector('a');
      const title = card.querySelector('[data-cf-map-title]');
      const meta = card.querySelector('[data-cf-map-meta]');
      const tile = card.querySelector('[data-cf-map-tile]');
      pins.forEach(function (pin) {
        function show() {
          pins.forEach(function (p) { p.classList.remove('is-focus'); });
          pin.classList.add('is-focus');
          if (link) link.href = pin.dataset.href;
          if (title) title.textContent = pin.dataset.title;
          if (meta) meta.textContent = [pin.dataset.price, pin.dataset.spec].filter(Boolean).join(' · ');
          if (tile) tile.setAttribute('aria-label', 'Photo of ' + pin.dataset.title);
        }
        pin.addEventListener('mouseenter', show);
        pin.addEventListener('focus', show);
      });
    }
  }

  function showInCard(place) {
    pins.forEach(function (p) { p.classList.toggle('is-focus', p === place.el); });
    const card = map.querySelector('[data-cf-map-card]');
    if (!card) return;
    const link = card.querySelector('a');
    if (link) link.href = place.href;
    const title = card.querySelector('[data-cf-map-title]');
    if (title) title.textContent = place.title;
    const meta = card.querySelector('[data-cf-map-meta]');
    if (meta) meta.textContent = [place.price, place.spec].filter(Boolean).join(' · ');
  }

  /**
   * Search the middle of whatever the seeker has panned to, at the radius they chose.
   * Without a live map there is no new area to ask for, so the pin on the form is used —
   * and with no pin at all the button explains what is missing instead of silently
   * returning the whole city.
   */
  function thisArea(liveMap) {
    if (!form || !nearField) return;
    const center = liveMap && liveMap.getCenter ? liveMap.getCenter() : null;
    if (center) {
      nearField.value = center.lat.toFixed(5) + ',' + center.lng.toFixed(5);
      const place = document.querySelector('[data-cf-place]');
      if (place && !place.value.trim()) place.value = 'the middle of this map';
      form.submit();
      return;
    }
    if (nearField.value) {
      form.submit();
      return;
    }
    const note = map && map.querySelector('[data-cf-map-note]');
    if (note) note.textContent = 'No pin to search from yet — set "Near a place" first, then this button searches around it.';
  }

  /* With a Mapbox public token the pills become real markers at real coordinates
     (public/js/map.js). render() resolves to null when the library, the token or the
     network lets it down — and only then does the panel layout run, so a pin never keeps
     a percentage position Mapbox moved into a marker. */
  /**
   * The kinds of place around the area the seeker is looking at. Asked one at a time, from
   * wherever the map is pointing when the chip is pressed — after a pan or a zoom the
   * middle of the map is a different neighbourhood, and the pins should follow it.
   */
  function placeKeys(liveMap) {
    const row = document.querySelector('[data-cf-poi-keys]');
    if (!row || !window.CFPlaces || !liveMap || !liveMap.getCenter) return;
    CFPlaces.build(row, map, {
      radiusKm: 10,
      hint: 'Tap a kind to see it around this area.',
      load: async function (bucket) {
        const c = liveMap.getCenter();
        const data = await CF.get('/api/maps/places/nearby?lat=' + c.lat.toFixed(5)
          + '&lng=' + c.lng.toFixed(5) + '&buckets=' + encodeURIComponent(bucket));
        if (!data || !data.nearby) return null;
        const group = data.nearby.filter(function (g) { return g.bucket === bucket; })[0];
        return group || { bucket: bucket, places: [] };
      },
    });
  }

  if (window.CFMap && map && window.CFMap.wants(map) && pins.length) {
    const raw = (map.dataset.mapCenter || '').split(',');
    const lat = Number(raw[0]);
    const lng = Number(raw[1]);
    window.CFMap.render(map, {
      center: map.dataset.mapCenter && Number.isFinite(lat) && Number.isFinite(lng) ? { lat: lat, lng: lng } : null,
      onFocus: showInCard,
      onReady: function (liveMap) {
        const button = map.querySelector('[data-cf-map-search]');
        if (button) button.addEventListener('click', function () { thisArea(liveMap); });
      },
    }).then(function (liveMap) {
      if (!liveMap) { panelLayout(); return; }
      placeKeys(liveMap);
    });
  } else if (pins.length) {
    panelLayout();
  }

  /* ---------- "Near a place" typeahead ---------- */
  const placeInput = document.querySelector('[data-cf-place]');
  const picks = document.querySelector('[data-cf-place-picks]');
  if (placeInput && picks && form && nearField) {
    let timer = null;
    let seq = 0;

    function hide() {
      picks.hidden = true;
      picks.innerHTML = '';
    }

    /* A pick sets the pin and submits: the name is only ever a label, and the search the
       server runs is the one on `near`. */
    function draw(data, askedFor) {
      // A late answer for an earlier word must not replace the list the seeker is reading.
      if (placeInput.value.trim() !== askedFor) return;
      const list = (data && data.places) || [];
      picks.innerHTML = '';
      picks.hidden = false;
      if (!list.length) {
        const p = document.createElement('p');
        p.className = 'cf-place-none';
        p.textContent = data
          ? 'No place matched that. Try a suburb, a campus or a street name.'
          : 'Places could not be looked up right now. Typing a full place name and searching still works.';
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
          nearField.value = place.lat + ',' + place.lng;
          placeInput.value = place.label;
          hide();
          form.submit();
        });
        li.appendChild(btn);
        ul.appendChild(li);
      });
      picks.appendChild(ul);
    }

    placeInput.addEventListener('input', function () {
      const term = placeInput.value.trim();
      clearTimeout(timer);
      if (term.length < 3) { hide(); return; }
      const askedFor = term;
      const mine = ++seq;
      timer = setTimeout(function () {
        const radius = form.querySelector('[name=radius]');
        const city = form.querySelector('[name=city]');
        const query = { q: term };
        if (radius && radius.value) query.radius_km = radius.value;
        if (city && city.value) query.city = city.value;
        if (nearField.value) {
          const pin = nearField.value.split(',');
          query.lat = pin[0];
          query.lng = pin[1] || '';
        }
        CF.get('/api/maps/places?' + Object.keys(query).map(function (k) {
          return encodeURIComponent(k) + '=' + encodeURIComponent(query[k]);
        }).join('&')).then(function (data) {
          if (mine === seq) draw(data, askedFor);
        });
      }, 320);
    });

    placeInput.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') hide();
    });

    document.addEventListener('click', function (e) {
      if (!picks.hidden && !picks.contains(e.target) && e.target !== placeInput) hide();
    });

    /* The proximity filter is only honest if the seeker can take it back off. Clearing the
       box clears the pin, so the next search is the whole area again rather than a radius
       around a place they deleted. */
    placeInput.addEventListener('input', function () {
      if (!placeInput.value.trim()) nearField.value = '';
    });
  }
}());
