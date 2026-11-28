/* The row of place kinds under a map — what a seeker can switch on and read off it.
   (task: put the significant places around a pin on the map, in the site, not off somewhere else)

   One file owns the vocabulary because the same five kinds appear on the Find map and on a
   listing's map, and a seeker who learns that "T" means transport stops on one page must not
   have to relearn it on the other. The pages differ only in where the places come from, so
   that is the one thing they hand in.

   Nothing is invented here: a kind that the map service could not find is reported as not
   found, and a page with no Mapbox token never shows the row at all, because a list of
   switches that switch nothing is worse than no switches. */
(function () {
  'use strict';

  /** So a page can ask for the same words the chips print. */
  const KEYS = [
    { bucket: 'transport', letter: 'T', label: 'Taxi, bus and train stops' },
    { bucket: 'shops', letter: 'M', label: 'Shops and malls' },
    { bucket: 'school', letter: 'S', label: 'Schools' },
    { bucket: 'health', letter: 'H', label: 'Clinics and hospitals' },
    { bucket: 'university', letter: 'U', label: 'Universities' },
  ];

  /**
   * @param {HTMLElement} row      the container the page put in the markup; filled here
   * @param {HTMLElement} mount    the map mount, which carries the pins
   * @param {{load: function(string): Promise<object>, radiusKm?: number, onGroup?: function(string, object|null), hint?: string}} opts
   *        `load(bucket)` resolves to a group — {bucket,label,letter,places:[…]} — or null.
   *        `onGroup(bucket, group)` is told when a chip is switched on (the measured group)
   *        or off (null), so a page can answer the press without owning this row.
   *        Each bucket is asked for on its own, because the map service caps one sweep at
   *        three buckets and the free geocoder answers about one query a second: five chips
   *        fetched at once would be a twenty-second wait for a seeker who only wanted clinics.
   */
  function build(row, mount, opts) {
    const options = opts || {};
    const map = window.CFMap;
    if (!row || !mount || !map || !map.wants(mount) || !map.addPlaces) return null;

    const loaded = {};
    const status = document.createElement('p');
    status.className = 'cf-poi-status';
    status.hidden = true;
    row.hidden = false;
    row.appendChild(status);
    // Before the first press the row is five switches with no clue what pressing one does.
    say(options.hint || '');

    function say(text) {
      status.textContent = text || '';
      status.hidden = !text;
    }

    /** @param {object|null} group a group that was measured, or nothing when it could not be. */
    function describe(bucket, group) {
      const places = group && Array.isArray(group.places) ? group.places : [];
      const count = map.addPlaces(mount, {
        bucket: bucket,
        label: (group && group.label) || labelOf(bucket),
        letter: letterOf(bucket),
        places: places,
      });
      return count;
    }

    function chipFor(meta) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'cf-poi-chip is-' + meta.bucket;
      chip.setAttribute('aria-pressed', 'false');
      const key = document.createElement('span');
      key.className = 'cf-poi-key';
      key.setAttribute('aria-hidden', 'true');
      key.textContent = meta.letter;
      chip.appendChild(key);
      chip.appendChild(document.createTextNode(meta.label));
      const count = document.createElement('span');
      count.className = 'cf-poi-count';
      count.hidden = true;
      chip.appendChild(count);
      row.insertBefore(chip, status);

      let busy = false;
      chip.addEventListener('click', function () {
        if (busy) return;
        const on = chip.getAttribute('aria-pressed') === 'true';
        if (on) {
          map.removePlaces(mount, meta.bucket);
          chip.setAttribute('aria-pressed', 'false');
          count.hidden = true;
          say('');
          if (options.onGroup) options.onGroup(meta.bucket, null);
          return;
        }
        busy = true;
        chip.disabled = true;
        say('Looking for ' + inSentence(meta.bucket) + '…');
        Promise.resolve(options.load(meta.bucket)).then(function (group) {
          // CF.get hands back null for both "the map service was not there" and "it answered
          // that it could not answer". Either way the honest sentence is that the lookup
          // failed — saying "no clinics within 10 km" would report a quiet neighbourhood
          // that was never measured.
          if (!group) {
            chip.setAttribute('aria-pressed', 'false');
            count.hidden = true;
            say(couldNotLookUp(meta.bucket));
            if (options.onGroup) options.onGroup(meta.bucket, null);
            return;
          }
          const shown = describe(meta.bucket, group);
          chip.setAttribute('aria-pressed', 'true');
          count.textContent = String(shown);
          count.hidden = shown === 0;
          // "No … within 10 km of this pin" reads the same whether the kind is one shop or nine,
          // which a verb agreeing with a plural it cannot see would not.
          say(shown ? '' : 'No ' + inSentence(meta.bucket) + ' within '
            + (options.radiusKm || 10) + ' km of this pin.');
          if (options.onGroup) options.onGroup(meta.bucket, group);
        }).catch(function () {
          say(couldNotLookUp(meta.bucket));
          if (options.onGroup) options.onGroup(meta.bucket, null);
        }).then(function () {
          busy = false;
          chip.disabled = false;
        });
      });
    }

    KEYS.forEach(chipFor);

    return {
      keys: KEYS,
      /** Draw a kind the page already has, so a listing's first three do not cost a second ask. */
      show: function (bucket, group) {
        const count = describe(bucket, group);
        const chip = row.querySelector('.cf-poi-chip.is-' + bucket);
        if (chip) {
          chip.setAttribute('aria-pressed', 'true');
          const badge = chip.querySelector('.cf-poi-count');
          if (badge) { badge.textContent = String(count); badge.hidden = count === 0; }
        }
        return count;
      },
      hide: function (bucket) {
        map.removePlaces(mount, bucket);
        const chip = row.querySelector('.cf-poi-chip.is-' + bucket);
        if (chip) {
          chip.setAttribute('aria-pressed', 'false');
          const badge = chip.querySelector('.cf-poi-count');
          if (badge) badge.hidden = true;
        }
      },
    };
  }

  function metaOf(bucket) {
    for (let i = 0; i < KEYS.length; i++) if (KEYS[i].bucket === bucket) return KEYS[i];
    return { bucket: bucket, letter: (bucket || '·').charAt(0).toUpperCase(), label: (bucket || '').replace(/-/g, ' ') };
  }
  function labelOf(bucket) { return metaOf(bucket).label; }
  function letterOf(bucket) { return metaOf(bucket).letter; }
  /** The same words mid-sentence: "Looking for clinics and hospitals…", not "Looking for Clinics…". */
  function inSentence(bucket) {
    const label = labelOf(bucket);
    return label.charAt(0).toLowerCase() + label.slice(1);
  }
  /** A failed lookup says so, and says the map is still fine — the pin never moved. */
  function couldNotLookUp(bucket) {
    return 'Those ' + inSentence(bucket) + ' could not be looked up just now. The map is unaffected.';
  }

  window.CFPlaces = { keys: KEYS, build: build, labelOf: labelOf, letterOf: letterOf };
}());
