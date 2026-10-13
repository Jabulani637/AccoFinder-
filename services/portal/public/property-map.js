/* L3's pin card — a landlord's map, in the one place a pin is born.
   (brief: "the landlord will create a listing, geocoding connects address to latitude
   and longitude")

   Two ways to place a pin and one number to show it: type a place and pick it, or click
   (or drag the marker) on the map. Both write the same two hidden fields the form already
   posts, so the server-side save path is untouched and a browser with JavaScript off keeps
   the "Use this address" button it always had.

   Nothing is saved here. A pin the landlord did not press Save for is a pin that never
   existed, which is also why moving a pin needs no cache to be cleared: the seeker's
   amenity panel is keyed on the coordinates it was measured from. */
(function () {
  'use strict';

  const CDN = 'https://api.mapbox.com/mapbox-gl-js/v3.15.0';
  const MIN_TERM = 3;
  const TYPE_DELAY_MS = 320;

  const mount = document.querySelector('[data-cf-property-map]');
  const latField = document.querySelector('[data-cf-pin-lat]');
  const lngField = document.querySelector('[data-cf-pin-lng]');
  const readout = document.querySelector('[data-cf-pin-readout]');
  const clear = document.querySelector('[data-cf-clear-pin]');
  if (!mount || !latField || !lngField) return;

  const note = mount.querySelector('[data-cf-map-note]');
  const markerBox = mount.querySelector('[data-cf-pin-marker]');
  let live = null;
  let marker = null;

  /* ---------- the two numbers everything else reads ---------- */
  function setPin(lat, lng, label) {
    const at = Number(lat).toFixed(5);
    const lngText = Number(lng).toFixed(5);
    latField.value = at;
    lngField.value = lngText;
    if (readout) {
      readout.textContent = label ? `${at}, ${lngText} — ${label}` : `${at}, ${lngText}`;
    }
    if (clear) clear.hidden = false;
    if (marker) marker.setLngLat([Number(lng), Number(lat)]);
    else if (markerBox) {
      markerBox.hidden = false;
      markerBox.textContent = label ? label.slice(0, 40) : 'Pin';
    }
  }

  function currentPin() {
    const lat = Number(latField.value);
    const lng = Number(lngField.value);
    return Number.isFinite(lat) && Number.isFinite(lng) && latField.value !== '' ? { lat, lng } : null;
  }

  if (clear) {
    clear.addEventListener('click', function () {
      latField.value = '';
      lngField.value = '';
      if (readout) readout.textContent = 'No pin on this property yet.';
      clear.hidden = true;
      if (marker) marker.remove();
      else if (markerBox) markerBox.hidden = true;
      if (note) note.textContent = 'Click the map, or pick a place above, to place the pin.';
    });
  }

  /* ---------- the map ---------- */
  function loadLibrary() {
    if (window.mapboxgl) return Promise.resolve(window.mapboxgl);
    if (loadLibrary.failed) return Promise.reject(new Error('mapbox-gl already failed to load'));
    loadLibrary.loading = loadLibrary.loading || new Promise(function (resolve, reject) {
      const css = document.createElement('link');
      css.rel = 'stylesheet';
      css.href = CDN + '/mapbox-gl.css';
      document.head.appendChild(css);
      const script = document.createElement('script');
      script.src = CDN + '/mapbox-gl.js';
      script.onload = function () {
        if (window.mapboxgl) resolve(window.mapboxgl);
        else { loadLibrary.failed = true; reject(new Error('mapbox-gl loaded without a global')); }
      };
      script.onerror = function () { loadLibrary.failed = true; reject(new Error('mapbox-gl could not be fetched')); };
      document.head.appendChild(script);
      setTimeout(function () {
        if (!window.mapboxgl) { loadLibrary.failed = true; reject(new Error('mapbox-gl did not arrive in 8 s')); }
      }, 8000);
    });
    return loadLibrary.loading;
  }

  function drawMap() {
    const token = mount.dataset.mapToken;
    if (!token) return;
    const start = currentPin();
    // A surface, not a hole in the page: the note is the fallback until the tiles arrive.
    const surface = document.createElement('div');
    surface.className = 'cf-map-surface';
    mount.insertBefore(surface, mount.firstChild);
    loadLibrary().then(function (mapboxgl) {
      mapboxgl.accessToken = token;
      live = new mapboxgl.Map({
        container: surface,
        style: mount.dataset.mapStyle || 'mapbox://styles/mapbox/outdoors-v12',
        center: start ? [start.lng, start.lat] : [25.0, -29.0],
        zoom: start ? 15 : 5,
      });
      live.addControl(new mapboxgl.NavigationControl({ showCompass: false }), 'top-right');
      mount.classList.add('has-map');
      // The landlord's own building: this pin is deliberately exact, unlike the one a seeker sees.
      marker = new mapboxgl.Marker({ draggable: true, color: '#0b60c5' })
        .setLngLat(start ? [start.lng, start.lat] : [25.0, -29.0])
        .addTo(live);
      if (!start) marker.getElement().style.opacity = '0.35';
      marker.on('dragend', function () {
        const at = marker.getLngLat();
        marker.getElement().style.opacity = '1';
        setPin(at.lat, at.lng, 'dragged here');
        if (note) note.textContent = 'Pin moved — press Save to keep it.';
      });
      live.on('click', function (event) {
        const at = event.lngLat;
        setPin(at.lat, at.lng, null);
        marker.setLngLat([at.lng, at.lat]);
        marker.getElement().style.opacity = '1';
        if (note) note.textContent = 'Pin placed on the map — press Save to keep it.';
      });
      if (note) note.textContent = start
        ? 'Drag the marker, or click anywhere, to move the pin.'
        : 'Click the map to place the pin, then press Save.';
    }).catch(function (err) {
      surface.remove();
      mount.classList.remove('has-map');
      live = null;
      marker = null;
      if (note) note.textContent = 'The map could not be drawn (' + err.message
        + '). Pick a place above or use “Use this address” — both still place the pin.';
    });
  }

  drawMap();

  /* ---------- the typeahead ---------- */
  const box = document.querySelector('[data-cf-place-input]');
  const picks = document.querySelector('[data-cf-place-picks]');
  if (!box || !picks || !window.cfApi) return;

  let timer = null;
  let seq = 0;

  function hide() {
    picks.hidden = true;
    picks.innerHTML = '';
  }

  function line(place, askedFor) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cf-place-pick';
    const label = document.createElement('span');
    label.textContent = place.label;
    const meta = document.createElement('small');
    meta.textContent = [place.kind, place.lat.toFixed(4) + ', ' + place.lng.toFixed(4)].filter(Boolean).join(' · ');
    btn.appendChild(label);
    btn.appendChild(meta);
    btn.addEventListener('click', function () {
      if (live) live.easeTo({ center: [place.lng, place.lat], zoom: 15 });
      setPin(place.lat, place.lng, askedFor);
      if (marker) marker.setLngLat([place.lng, place.lat]);
      if (marker) marker.getElement().style.opacity = '1';
      if (note) note.textContent = 'Pin placed from “' + askedFor + '” — press Save to keep it.';
      hide();
    });
    const li = document.createElement('li');
    li.appendChild(btn);
    return li;
  }

  function render(data, askedFor) {
    // A late answer for an earlier word must not replace the list the landlord is reading.
    if (box.value.trim() !== askedFor) return;
    const list = (data && data.places) || [];
    picks.innerHTML = '';
    picks.hidden = false;
    if (!list.length) {
      const p = document.createElement('p');
      p.className = 'cf-place-none';
      p.textContent = 'No place matched that yet. Type more of the name, or add the suburb after it.';
      picks.appendChild(p);
      return;
    }
    const ul = document.createElement('ul');
    list.forEach(function (place) { ul.appendChild(line(place, askedFor)); });
    picks.appendChild(ul);
  }

  box.addEventListener('input', function () {
    clearTimeout(timer);
    const term = box.value.trim();
    if (term.length < MIN_TERM) { hide(); return; }
    const askedFor = term;
    const call = ++seq;
    timer = setTimeout(function () {
      window.cfApi('/api/addresses/search?q=' + encodeURIComponent(term))
        .then(function (data) { if (call === seq) render(data, askedFor); })
        .catch(function (err) {
          if (call !== seq) return;
          picks.hidden = false;
          picks.innerHTML = '';
          const p = document.createElement('p');
          p.className = 'cf-place-none';
          p.textContent = err.message || 'Places could not be looked up right now.';
          picks.appendChild(p);
        });
    }, TYPE_DELAY_MS);
  });

  box.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') hide();
  });

  document.addEventListener('click', function (event) {
    if (!picks.contains(event.target) && event.target !== box) hide();
  });
})();
