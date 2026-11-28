/* AccoFinder map — Mapbox GL JS, loaded only when a page says it may be.
   (task: integrate maps on the find page and the listing page)

   Everything a seeker needs to decide is already in the HTML: the pills in the panel are
   real links to the listings, and the panel below them is the fallback. This module does
   one thing: it replaces the flat panel with a real map when the platform has a Mapbox
   public token, and draws the same places at their real coordinates.

   Two rules keep it honest:
    - the token in the page is a `pk.` public token, which Mapbox only ever intends a
      browser to hold. The geocoding and routing keys are not here — those calls go
      through services/web (CONTRACTS §7), so a visitor cannot spend the platform's quota.
    - if the library, the token or the network is missing, nothing is removed. The map
      mount keeps the server-rendered panel, and the page still lists every place. */
(function () {
  'use strict';

  const CDN = 'https://api.mapbox.com/mapbox-gl-js/v3.15.0';
  const LOAD_TIMEOUT_MS = 12000;

  const CF = window.CF || {};
  const state = { loading: null, failed: false };

  // What the page paints when it was handed no style at all. One name, used both as the
  // default and as Mapbox's own fallback, so the two can never drift apart in the dark.
  const BASE_STYLE = 'mapbox://styles/mapbox/light-v11';

  function tokenOf(mount) {
    return mount && mount.dataset.mapToken ? String(mount.dataset.mapToken) : '';
  }

  function styleOf(mount) {
    return (mount && mount.dataset.mapStyle) || BASE_STYLE;
  }

  /**
   * The pin this map is about. The Find page names the point the seeker searched from;
   * a listing names the property itself. Both are read from the mount, so a page never has
   * to hold its coordinates twice and get the two out of step.
   * @returns {{lat:number,lng:number}|null}
   */
  function centreOf(mount) {
    if (!mount || !mount.dataset) return null;
    const pair = String(mount.dataset.mapCenter || '').split(',');
    const fromCenter = pair.length === 2;
    const lat = Number(fromCenter ? pair[0] : mount.dataset.lat);
    const lng = Number(fromCenter ? pair[1] : mount.dataset.lng);
    return Number.isFinite(lat) && Number.isFinite(lng) ? { lat: lat, lng: lng } : null;
  }

  /** The marker's own list: read off the pills, so one number is never held twice. */
  function placesFrom(mount) {
    const pins = Array.prototype.slice.call(mount.querySelectorAll('[data-lat][data-lng]'));
    return pins.map(function (pin) {
      return {
        el: pin,
        lat: Number(pin.dataset.lat),
        lng: Number(pin.dataset.lng),
        title: pin.dataset.title || '',
        price: pin.dataset.price || '',
        spec: pin.dataset.spec || '',
        href: pin.dataset.href || pin.getAttribute('href') || '',
        km: pin.dataset.km === undefined || pin.dataset.km === '' ? null : Number(pin.dataset.km),
        photo: pin.dataset.photo || '',
      };
    }).filter(function (p) {
      return Number.isFinite(p.lat) && Number.isFinite(p.lng);
    });
  }

  /** One script tag, once, for every map on the page. */
  function loadLibrary() {
    if (window.mapboxgl) return Promise.resolve(window.mapboxgl);
    if (state.loading) return state.loading;
    if (state.failed) return Promise.reject(new Error('mapbox-gl already failed to load'));

    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = CDN + '/mapbox-gl.css';
    document.head.appendChild(css);

    state.loading = new Promise(function (resolve, reject) {
      const script = document.createElement('script');
      script.src = CDN + '/mapbox-gl.js';
      const timer = setTimeout(function () {
        state.failed = true;
        reject(new Error('mapbox-gl did not arrive within ' + LOAD_TIMEOUT_MS + 'ms'));
      }, LOAD_TIMEOUT_MS);
      script.onload = function () {
        clearTimeout(timer);
        if (window.mapboxgl) resolve(window.mapboxgl);
        else { state.failed = true; reject(new Error('mapbox-gl loaded without a global')); }
      };
      script.onerror = function () {
        clearTimeout(timer);
        state.failed = true;
        reject(new Error('mapbox-gl could not be fetched'));
      };
      document.head.appendChild(script);
    });
    return state.loading;
  }

  /* An <img> that 404s inside a popup is worse than no image: a broken icon next to a
     price looks like the listing is broken. So a photo is only offered if it loads. */
  function photoHtml(src) {
    if (!src) return '';
    return '<img src="' + CF.esc(src) + '" alt="" loading="lazy" '
      + 'onerror="this.remove()">';
  }

  function popupHtml(place) {
    const rows = [place.spec, place.km !== null ? CF.km(place.km) + ' from your pin' : '']
      .filter(Boolean).join(' · ');
    return '<div class="cf-map-popup">'
      + (place.photo ? '<span class="cf-map-popup-photo">' + photoHtml(place.photo) + '</span>' : '')
      + '<a class="cf-map-popup-title" href="' + CF.esc(place.href) + '">' + CF.esc(place.title) + '</a>'
      + '<span class="cf-map-popup-price">' + CF.esc(place.price) + '</span>'
      + (rows ? '<span class="cf-map-popup-meta">' + CF.esc(rows) + '</span>' : '')
      + '<a class="cf-btn cf-btn-sm cf-btn-primary" href="' + CF.esc(place.href) + '">View this place</a>'
      + '</div>';
  }

  /** A panel that is not a map must not keep a map's instructions. */
  function asPanel(mount, why) {
    mount.dataset.mapState = 'panel';
    const note = mount.querySelector('[data-cf-map-note]');
    if (note) note.textContent = why;
  }

  /**
   * Turns one mount into a real map.
   * @param {HTMLElement} mount  carries data-map-token, and the pills that carry the places
   * @param {{onFocus: function, center: {lat,lng}|null, zoom: number}} [opts]
   * @returns {Promise<object>} the map, or null when it must stay a panel
   */
  function render(mount, opts) {
    const options = opts || {};
    const token = tokenOf(mount);
    const places = placesFrom(mount);
    if (!token || state.failed || !places.length && !options.center) {
      asPanel(mount, 'No live map here, so the pins are placed against each other as a spread of these results.');
      return Promise.resolve(null);
    }

    return loadLibrary().then(function (mapboxgl) {
      mapboxgl.accessToken = token;
      // The panel's own markup was the map's stand-in; a real map cannot share its box.
      const surface = document.createElement('div');
      surface.className = 'cf-map-surface';
      surface.setAttribute('aria-hidden', 'true');
      mount.classList.add('has-real-map');
      mount.appendChild(surface);

      const all = places.slice();
      if (options.center) all.push({ lat: options.center.lat, lng: options.center.lng });
      const bounds = all.reduce(function (b, p) { return b.extend([p.lng, p.lat]); },
        new mapboxgl.LngLatBounds([all[0].lng, all[0].lat], [all[0].lng, all[0].lat]));

      const map = new mapboxgl.Map({
        container: surface,
        style: styleOf(mount),
        // A branded style is the reason Mapbox is here at all; a studio style URL that the
        // account has not published must not leave a blank box, so the fallback is explicit.
        fallback: BASE_STYLE,
        // With no searched-from pin the map opens on the middle of its own markers. This must
        // not mention `map` — reading the binding while it is still being declared throws, and
        // the catch below would quietly turn every pin-less search page back into a panel.
        center: options.center ? [options.center.lng, options.center.lat] : bounds.getCenter(),
        zoom: options.zoom || 11,
        attributionControl: true,
      });

      map.on('error', function (e) {
        // A style or a tile that will not load is the one failure a seeker should hear about,
        // because otherwise the box simply looks empty and the page says nothing.
        if (mount.dataset.mapState === 'live') {
          mount.dataset.mapState = 'degraded';
          const note = mount.querySelector('[data-cf-map-note]');
          if (note) note.textContent = 'The map tiles could not load, so the list below is the reliable view.';
        }
        if (e && e.error && map.getContainer()) map.resize();
      });

      map.on('load', function () {
        mount.dataset.mapState = 'live';
        if (!options.single && (places.length > 1 || !options.center)) {
          map.fitBounds(bounds, { padding: 44, maxZoom: 15, duration: 0 });
        }

        let openPopup = null;
        places.forEach(function (place) {
          // v3 removed Marker#setMap; addTo is the only way to put a marker on the map.
          new mapboxgl.Marker({ element: place.el, anchor: 'center' })
            .setLngLat([place.lng, place.lat])
            .addTo(map);
          place.el.addEventListener('click', function (event) {
            event.preventDefault();
            // Without this the same click reaches the map container, Mapbox reads it as a click
            // on empty ground, and closes the popup in the instant that opened it.
            event.stopPropagation();
            // One popup at a time: a fifth card is unreadable behind the four still open.
            if (openPopup) openPopup.remove();
            openPopup = new mapboxgl.Popup({ closeButton: true, maxWidth: '320px', offset: 18 })
              .setLngLat([place.lng, place.lat])
              .setHTML(popupHtml(place))
              .addTo(map);
            openPopup.on('close', function () { openPopup = null; });
            if (options.onFocus) options.onFocus(place);
          });
        });

        if (options.center && options.centerPin !== false) {
          const searchPin = document.createElement('span');
          searchPin.className = 'cf-search-pin';
          searchPin.title = 'Where you searched from';
          new mapboxgl.Marker({ element: searchPin, anchor: 'center' })
            .setLngLat([options.center.lng, options.center.lat])
            .addTo(map);
        }
        if (options.onReady) options.onReady(map);
      });

      mount.mapboxMap = map;
      return map;
    }).catch(function () {
      state.failed = true;
      // A half-built map is worse than the panel: an empty box the seeker trusts for nothing.
      const surface = mount.querySelector('.cf-map-surface');
      if (surface) surface.remove();
      mount.classList.remove('has-real-map');
      asPanel(mount, 'The map could not be loaded, so the pins are placed against each other as a spread of these results.');
      return null;
    });
  }

  if (!CF.km) {
    CF.km = function (value) {
      const km = Number(value);
      if (!Number.isFinite(km)) return '';
      if (km < 1) return Math.max(0, Math.round(km * 1000)) + ' m';
      return km.toFixed(km < 10 ? 1 : 0) + ' km';
    };
  }

  /**
   * Draw a route on a map that has already loaded. Kept here so Mapbox's layer API is
   * spoken to in one file: a page hands over the vendor's GeoJSON line and gets a polyline.
   * @param {object} line {type:'LineString', coordinates:[[lng,lat],…]}
   * @returns {boolean} false when there is no map to draw on
   */
  function drawRoute(mount, line) {
    const map = mount && mount.mapboxMap;
    const gl = window.mapboxgl;
    const coords = line && Array.isArray(line.coordinates) ? line.coordinates : null;
    if (!map || !gl || !coords || coords.length < 2) return false;
    const data = { type: 'Feature', geometry: { type: 'LineString', coordinates: coords } };
    const source = map.getSource('cf-route');
    if (source) source.setData(data);
    else {
      map.addSource('cf-route', { type: 'geojson', data });
      map.addLayer({
        id: 'cf-route', type: 'line', source: 'cf-route',
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#0b60c5', 'line-width': 4, 'line-opacity': 0.85 },
      });
    }
    const bounds = coords.reduce(function (b, pair) { return b.extend(pair); },
      new gl.LngLatBounds(coords[0], coords[0]));
    map.fitBounds(bounds, { padding: 56, maxZoom: 15, duration: 400 });
    return true;
  }

  /** Pan to a place the seeker clicked in the amenities list. */
  function focus(mount, lat, lng, zoom) {
    const map = mount && mount.mapboxMap;
    if (!map || !Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) return false;
    map.flyTo({ center: [Number(lng), Number(lat)], zoom: zoom || 14.2, duration: 500 });
    return true;
  }

  /* ---------- the places around a pin ----------

     A listing's own markers come out of the page's pills. These are different: the map
     service measured what sits near the pin — a taxi rank, a mall, a clinic — and the
     seeker reads them off the map instead of leaving the site to find out. Each group is
     kept under its bucket so a chip can switch one kind off without touching the others,
     and every popup is built here, from our own text, with no link out. */

  /** @returns {object} bucket → markers, created once per mount. */
  function placeRegistry(mount) {
    if (!mount.__cfPlaces) mount.__cfPlaces = {};
    return mount.__cfPlaces;
  }

  function placePopupHtml(group, place) {
    const key = String(group.bucket || 'place').replace(/[^a-z0-9-]/gi, '').slice(0, 20) || 'place';
    const straight = CF.km(place.km);
    const rows = [
      group.label || group.bucket || '',
      place.kind || '',
      straight ? straight + ' as the crow flies' : '',
    ].filter(Boolean);
    return '<div class="cf-poi-popup">'
      + '<span class="cf-poi-key is-' + CF.esc(key) + '" aria-hidden="true">'
      + CF.esc((group.letter || (group.label || '·').charAt(0)) .toUpperCase()) + '</span>'
      + '<div class="cf-poi-body">'
      + '<strong class="cf-poi-name">' + CF.esc(place.label || 'A place nearby') + '</strong>'
      + (rows.length ? '<span class="cf-poi-meta">' + CF.esc(rows.join(' · ')) + '</span>' : '')
      + '</div></div>';
  }

  /**
   * Put one measured group on the map. Safe to call twice for the same bucket: the previous
   * pins for it are removed first, which is what a chip being switched off and on again means.
   * @param {{bucket:string,label:string,letter?:string,places:object[]}} group
   * @returns {number} how many pins went on, so the page can say "three taxi stops" honestly
   */
  function addPlaces(mount, group) {
    const map = mount && mount.mapboxMap;
    const gl = window.mapboxgl;
    if (!map || !gl || !group || !Array.isArray(group.places)) return 0;
    removePlaces(mount, group.bucket);

    const registry = placeRegistry(mount);
    const markers = [];
    const bounds = new gl.LngLatBounds();

    group.places.forEach(function (place) {
      const lat = Number(place.lat);
      const lng = Number(place.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'cf-poi-pin is-' + String(group.bucket || '').slice(0, 20);
      el.textContent = (group.letter || (group.label || '·').charAt(0)).toUpperCase();
      el.setAttribute('aria-label', place.label + ' — ' + (group.label || 'nearby'));
      const marker = new gl.Marker({ element: el, anchor: 'center' })
        .setLngLat([lng, lat])
        .addTo(map);
      el.addEventListener('click', function (event) {
        event.preventDefault();
        // Same trap as the price pills: the click that opens a popup must not reach the map,
        // which would read it as empty ground and close the card again in the same instant.
        event.stopPropagation();
        if (registry.popup) registry.popup.remove();
        registry.popup = new gl.Popup({ closeButton: true, maxWidth: '280px', offset: 16 })
          .setLngLat([lng, lat])
          .setHTML(placePopupHtml(group, place))
          .addTo(map);
        registry.popup.on('close', function () { registry.popup = null; });
        // The map says where the place is; the page says how to get there. Hand it the click
        // rather than drawing a second answer here, so one place has one recommendation.
        mount.dispatchEvent(new CustomEvent('cf:place', {
          detail: { bucket: group.bucket, label: group.label || group.bucket, place: place },
        }));
      });
      markers.push(marker);
      bounds.extend([lng, lat]);
    });

    registry[group.bucket] = markers;
    if (markers.length) {
      // Widen to take in what was just switched on, but never pull the map away from the
      // listing the seeker is reading: the centre they searched from stays inside the box.
      const centre = centreOf(mount);
      if (centre) bounds.extend([centre.lng, centre.lat]);
      map.fitBounds(bounds, { padding: 56, maxZoom: 14, duration: 400 });
    }
    return markers.length;
  }

  /** Switch one bucket off again. An unknown bucket is not an error — the chip may never have loaded. */
  function removePlaces(mount, bucket) {
    const registry = mount && mount.__cfPlaces;
    if (!registry || !bucket || !registry[bucket]) return 0;
    const removed = registry[bucket].splice(0);
    removed.forEach(function (marker) { marker.remove(); });
    if (registry.popup) { registry.popup.remove(); registry.popup = null; }
    return removed.length;
  }

  window.CFMap = {
    render: render,
    placesFrom: placesFrom,
    drawRoute: drawRoute,
    focus: focus,
    addPlaces: addPlaces,
    removePlaces: removePlaces,
    centre: centreOf,
    /** A page that has no token does not even try to fetch a 300 KB library. */
    wants: function (mount) { return Boolean(tokenOf(mount)); },
  };
}());
