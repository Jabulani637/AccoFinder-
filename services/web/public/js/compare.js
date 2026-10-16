/* Compare page (brief §5) — the destination picker, and nothing else.
   The score is worked out on the server: `Compare` normalises the four signals across exactly the
   rows on this page, so a second implementation in a browser would be a second answer to one
   question. What JavaScript adds here is only the step that turns a typed word into a pin: without
   it the page still ranks the three signals that need no choosing, and the button simply reloads the
   page with the pins already in the URL. */
(function () {
  'use strict';

  const form = document.querySelector('[data-cf-dest]');
  if (!form || !window.CF) return;

  const input = form.querySelector('[data-cf-dest-q]');
  const list = form.querySelector('[data-cf-dest-list]');
  const lat = form.querySelector('[data-cf-dest-lat]');
  const lng = form.querySelector('[data-cf-dest-lng]');
  const label = form.querySelector('[data-cf-dest-label]');
  const go = form.querySelector('[data-cf-dest-go]');
  const note = form.querySelector('[data-cf-dest-note]');
  if (!input || !list || !lat || !lng || !label) return;

  let timer = null;
  let seq = 0;

  /** A pin only exists once a place has been picked, so the button waits for one. */
  function ready(on) {
    if (go) go.disabled = !on;
  }

  function hide() {
    list.hidden = true;
    list.innerHTML = '';
  }

  function choose(place) {
    lat.value = String(place.lat);
    lng.value = String(place.lng);
    label.value = String(place.label || '').slice(0, 120);
    input.value = String(place.label || '').slice(0, 120);
    hide();
    if (note) note.textContent = 'Measuring to ' + label.value + '. Press the button to score the trips.';
    ready(true);
  }

  function draw(data, askedFor) {
    if (input.value.trim() !== askedFor) return;
    const places = (data && data.places) || [];
    list.innerHTML = '';
    list.hidden = false;
    if (!places.length) {
      const p = document.createElement('p');
      p.className = 'cf-place-none';
      p.textContent = data && data.places ? 'No place matched that.'
        : 'Places could not be looked up right now.';
      list.appendChild(p);
      return;
    }
    const ul = document.createElement('ul');
    ul.className = 'cf-place-list';
    places.forEach(function (place) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'cf-place-pick';
      const span = document.createElement('span');
      span.className = 'cf-place-label';
      span.textContent = place.label;
      btn.appendChild(span);
      const meta = [place.kind, place.city].filter(Boolean).join(' · ');
      if (meta) {
        const small = document.createElement('span');
        small.className = 'cf-place-meta';
        small.textContent = meta;
        btn.appendChild(small);
      }
      btn.addEventListener('click', function () { choose(place); });
      li.appendChild(btn);
      ul.appendChild(li);
    });
    list.appendChild(ul);
  }

  // The word is only a question for the map service; the pins are what the page is scored on, so a
  // typed word that was never picked clears them rather than leaving yesterday's destination on.
  input.addEventListener('input', function () {
    clearTimeout(timer);
    ready(false);
    lat.value = '';
    lng.value = '';
    label.value = '';
    const term = input.value.trim();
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
    if (!form.contains(e.target)) hide();
  });

  // A page that already carries a destination can be re-measured as it stands; one that does not has
  // nothing to submit until a place is picked.
  ready(Boolean(lat.value && lng.value));
})();
