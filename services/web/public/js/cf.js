/* AccoFinder web — shared browser helpers (progressive enhancement only).
   Everything here improves a page that already works without JavaScript: forms
   have real actions, filters are real links. Loaded first, as /assets/js/cf.js. */
(function () {
  'use strict';

  const CF = {};

  CF.esc = function (value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  };

  CF.on = function (selector, event, handler, root) {
    (root || document).addEventListener(event, function (e) {
      const el = e.target.closest(selector);
      if (el && (root || document).contains(el)) handler(e, el);
    });
  };

  CF.formData = function (form) {
    const out = {};
    new FormData(form).forEach(function (value, key) {
      if (key in out) out[key] = [].concat(out[key], value);
      else out[key] = value;
    });
    return out;
  };

  /** Same-origin JSON call with the CSRF header CONVENTIONS requires. */
  CF.post = function (url, body, method) {
    return fetch(url, {
      method: method || 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'fetch' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          const err = new Error((data && data.error && data.error.message) || 'Request failed');
          err.status = res.status;
          err.code = data && data.error ? data.error.code : null;
          err.data = data;
          throw err;
        }
        return data;
      });
    });
  };

  CF.get = function (url) {
    return fetch(url, { credentials: 'same-origin', headers: { accept: 'application/json' } })
      .then(function (r) { return r.ok ? r.json() : null; })
      .catch(function () { return null; });
  };

  CF.toast = function (message) {
    if (typeof window.cfToast === 'function') return window.cfToast(message);
    let t = document.querySelector('.cf-toast');
    if (!t) {
      t = document.createElement('div');
      t.className = 'cf-toast';
      document.body.appendChild(t);
    }
    t.textContent = message;
    t.classList.add('show');
    clearTimeout(t._h);
    t._h = setTimeout(function () { t.classList.remove('show'); }, 2600);
  };

  CF.showErrors = function (form, errors) {
    const box = document.querySelector('#cf-apply-error') || form.querySelector('.cf-form-error');
    const messages = errors ? Object.keys(errors).map(function (k) { return errors[k]; }) : [];
    if (box) box.textContent = messages.join(' ') || 'Something went wrong.';
  };

  CF.storage = {
    read: function (key, fallback) {
      try {
        const raw = window.localStorage.getItem(key);
        return raw ? JSON.parse(raw) : fallback;
      } catch (e) { return fallback; }
    },
    write: function (key, value) {
      try { window.localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* private mode */ }
    },
  };

  CF.currentSearch = function () {
    const params = new URLSearchParams(window.location.search);
    const term = (params.get('q') || '').trim();
    const city = (params.get('city') || '').trim();
    const cat = (params.get('cat') || '').trim();
    const type = (params.get('type') || '').trim();
    const min = params.get('min');
    const max = params.get('max');
    const bits = [];
    if (term) bits.push('"' + term + '"');
    if (city) bits.push('in ' + city);
    if (type) bits.push(type.replace(/-/g, ' '));
    else if (cat) bits.push(cat.replace(/-/g, ' '));
    if (min || max) bits.push('R' + (min || 0) + (max ? '–R' + max : '+'));
    return {
      label: bits.join(' ') || (window.location.pathname === '/search' ? 'All listings' : ''),
      href: window.location.pathname + window.location.search,
    };
  };

  window.CF = CF;
})();
