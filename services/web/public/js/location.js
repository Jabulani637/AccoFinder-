/* /location — browser geolocation only, by design.
   The next milestone pipes these coordinates over the chat service WebSocket
   (ws://chat.accofinder.localhost/ws) as a versioned `location.update` envelope
   (CONTRACTS §3.3). Nothing is transmitted from this page today.

   The listing's own map is not here: see public/js/listing-map.js. */
(function () {
  'use strict';

  const share = document.getElementById('cf-geo-share');
  const stop = document.getElementById('cf-geo-stop');
  if (!share) return;

  const out = {
    status: document.getElementById('cf-geo-status'),
    lat: document.getElementById('cf-geo-lat'),
    lng: document.getElementById('cf-geo-lng'),
    acc: document.getElementById('cf-geo-acc'),
    src: document.getElementById('cf-geo-src'),
  };

  let watchId = null;

  function set(text) { if (out.status) out.status.textContent = text; }

  function show(pos, kind) {
    const c = pos.coords;
    if (out.lat) out.lat.textContent = c.latitude.toFixed(6);
    if (out.lng) out.lng.textContent = c.longitude.toFixed(6);
    if (out.acc) out.acc.textContent = '±' + Math.round(c.accuracy) + ' m';
    if (out.src) out.src.textContent = kind || (c.accuracy <= 30 ? 'gps' : 'ip');
    set('Sharing in this tab only — the relay to chat is not built yet.');
  }

  function fail(err) {
    set('No fix: ' + (err && err.message ? err.message : 'unknown error') + '. Check the browser location permission for this site.');
    stopWatching();
  }

  function stopWatching() {
    if (watchId !== null && navigator.geolocation) navigator.geolocation.clearWatch(watchId);
    watchId = null;
    share.disabled = false;
    stop.disabled = true;
  }

  share.addEventListener('click', function () {
    if (!navigator.geolocation) {
      set('This browser has no geolocation support.');
      share.disabled = true;
      return;
    }
    share.disabled = true;
    stop.disabled = false;
    set('Asking the browser for permission…');
    watchId = navigator.geolocation.watchPosition(
      function (pos) { show(pos); },
      fail,
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 15000 },
    );
  }, false);

  stop.addEventListener('click', function () {
    stopWatching();
    set('Stopped. Coordinates never left this tab.');
  }, false);
})();
