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

  /* Pattern library 03: five seconds at least, and a Dismiss that works. Nothing here offers
     Undo because no toast in this app removes data — the two that could (withdraw, delete)
     ask in a dialog first and then navigate. */
  CF.toast = function (message) {
    let t = document.querySelector('.cf-toast');
    if (!t) {
      t = document.createElement('div');
      t.className = 'cf-toast';
      t.setAttribute('role', 'status');
      const text = document.createElement('span');
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'cf-toast-x';
      x.setAttribute('aria-label', 'Dismiss');
      x.textContent = '\u2715';
      x.addEventListener('click', function () { clearTimeout(t._h); t.classList.remove('show'); });
      t.appendChild(text);
      t.appendChild(x);
      document.body.appendChild(t);
      t._text = text;
    }
    t._text.textContent = message;
    t.classList.add('show');
    clearTimeout(t._h);
    t._h = setTimeout(function () { t.classList.remove('show'); }, 5000);
  };

  /**
   * Pattern library 02: validate when leaving a field.
   * A control only speaks once it has been touched, so a long form does not greet the
   * member with a wall of errors before they have typed anything. The wording comes from
   * the browser because it already knows the constraint written in the markup
   * (`required`, `minlength`, `type=email`) and it is the same wording the HTML
   * fallback would show, so the two paths cannot disagree.
   */
  function errorSlotFor(control) {
    const field = control.closest('.cf-field');
    if (field) {
      let slot = field.querySelector('.cf-field-error');
      if (!slot) {
        slot = document.createElement('div');
        slot.className = 'cf-field-error';
        field.appendChild(slot);
      }
      return slot;
    }
    const next = control.nextElementSibling;
    if (next && next.classList.contains('cf-field-error')) return next;
    const created = document.createElement('div');
    created.className = 'cf-field-error';
    control.insertAdjacentElement('afterend', created);
    return created;
  }

  CF.validateControl = function (control) {
    if (!control || !control.willValidate) return true;
    const valid = control.checkValidity();
    if (!control.id) return valid;
    const errId = control.id + '-err';
    const described = (control.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
    if (valid) {
      const slot = document.getElementById(errId);
      if (slot && slot.classList.contains('cf-field-error')) slot.remove();
      control.removeAttribute('aria-invalid');
      control.setAttribute('aria-describedby', described.filter(function (d) { return d !== errId; }).join(' '));
      if (!control.getAttribute('aria-describedby')) control.removeAttribute('aria-describedby');
      return true;
    }
    let slot = document.getElementById(errId);
    if (!slot) {
      slot = errorSlotFor(control);
      slot.id = errId;
      slot.setAttribute('aria-live', 'polite');
    }
    slot.textContent = control.validationMessage;
    control.setAttribute('aria-invalid', 'true');
    if (described.indexOf(errId) === -1) control.setAttribute('aria-describedby', described.concat(errId).join(' '));
    return false;
  };

  CF.on('input, select, textarea', 'input', function (e) { e.target._cfTouched = true; });
  CF.on('input, select, textarea', 'focusout', function (e) {
    const control = e.target;
    if (control._cfTouched) CF.validateControl(control);
  });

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

  /**
   * A control that submits its form the moment it changes (the home rail's Area
   * select). Inline `onchange=` is blocked by our own CSP, so the hook lives here.
   */
  CF.on('[data-cf-submit]', 'change', function (e, field) {
    if (field.form) field.form.submit();
  });

  /**
   * A per-element size the server has to state (the profile meter's fill). Our CSP answers
   * `style-src 'self'`, so a style="" attribute in the markup is blocked and the element
   * silently keeps its CSS width. The value crosses as a data attribute and is applied
   * through the CSSOM here, which the policy does not restrict.
   */
  function applyWidths(root) {
    const nodes = (root || document).querySelectorAll('[data-cf-width]');
    Array.prototype.forEach.call(nodes, function (el) {
      el.style.width = el.getAttribute('data-cf-width');
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () { applyWidths(); });
  } else {
    applyWidths();
  }

  /* Installability: the handoff asks for one product on a phone and on the web, and a
     manifest plus a worker is how a website becomes an app icon without an app store.
     /sw.js is served from the root by services/web, so its scope is the whole site.
     A worker is only allowed on a secure context, and loopback counts as one even over
     plain http. The dev domain (`*.accofinder.test`) does not, so installability is
     exercised over https or on 127.0.0.1. Silent on failure: a page that works without
     a worker must not say anything about one.
     Registering from this deferred script rather than from a window 'load' handler: the
     listing photos come off a different origin, and while that service is slow or down the
     load event can sit pending for seconds — and a page that never fires load never
     installs. The DOM is already parsed here, which is all a registration needs. */
  const secureContext = location.protocol === 'https:'
    || /^(127\.0\.0\.1|localhost)$/.test(location.hostname);
  if (secureContext && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(function () {});
  }

  /* The boot cover times itself out in CSS, so a page whose script never arrives still shows
     its content. This only deletes the node once the animation has ended: leaving a
     full-viewport layer in the tree is how the cover can come back when the browser restores
     the page from the back/forward cache. */
  const boot = document.querySelector('[data-cf-boot]');
  if (boot) {
    boot.addEventListener('animationend', function (e) {
      if (e.animationName === 'cf-boot-away') boot.remove();
    });
  }

  window.CF = CF;
})();
