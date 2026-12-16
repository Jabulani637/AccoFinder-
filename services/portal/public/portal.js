/* AccoFinder portal browser behaviour. Progressive enhancement only: every control here has a
   working no-JS fallback (plain form posts to the HTML endpoints). API calls go to the /api
   flavours with the X-Requested-With header shared/ui/navbar.js's cfApi() sends. */
(function () {
  'use strict';

  /** Step 1 category -> step 2 type picker, with the type description as helper text. */
  class TaxonomyPicker {
    constructor(root) {
      this.root = root;
      this.categories = root.querySelector('[data-portal="categories"]');
      this.types = root.querySelector('[data-portal="types"]');
      this.help = root.querySelector('[data-portal="type-help"]');
      this.endpoint = root.dataset.taxonomyUrl || '/api/taxonomy';
      this.selectedType = root.dataset.selectedType || '';
      this.tree = [];
    }

    async start() {
      if (!this.categories || !this.types) return;
      this.bind();
      this.describe();
      try {
        const data = await window.cfApi(this.endpoint);
        this.tree = data.categories || [];
        this.cacheDescriptions();
        this.filter();
      } catch (err) {
        // The server-rendered <optgroup> list still works without the API.
        if (window.cfToast) window.cfToast('Taxonomy API unavailable — all types are listed.');
      }
    }

    bind() {
      this.categories.addEventListener('change', () => this.filter());
      this.types.addEventListener('change', () => this.describe());
    }

    /** Keep every option, with its description, so filtering never loses data. */
    cacheDescriptions() {
      const map = new Map();
      this.tree.forEach((category) => (category.types || []).forEach((type) => {
        map.set(String(type.id), { description: type.description, name: type.name, category: category.slug });
      }));
      this.byId = map;
      Array.prototype.forEach.call(this.types.options, (option) => {
        if (!option.value) return;
        const hit = map.get(option.value);
        if (hit) option.dataset.category = hit.category;
      });
    }

    filter() {
      const category = this.categories.value;
      Array.prototype.forEach.call(this.types.options, (option) => {
        if (!option.value) { option.hidden = false; return; }
        option.hidden = !!category && option.dataset.category && option.dataset.category !== category;
      });
      Array.prototype.forEach.call(this.types.querySelectorAll('optgroup'), (group) => {
        const visible = Array.prototype.filter.call(group.options, (o) => o.value && !o.hidden);
        group.hidden = !!category && visible.length === 0;
      });
      if (category && this.types.selectedOptions[0] && this.types.selectedOptions[0].dataset.category
        && this.types.selectedOptions[0].dataset.category !== category) {
        this.types.value = '';
      }
      this.describe();
    }

    describe() {
      const option = this.types.selectedOptions && this.types.selectedOptions[0];
      const text = option && option.value ? (option.dataset.description || (this.byId && this.byId.get(option.value) || {}).description || '') : '';
      if (!this.help) return;
      this.help.textContent = option && option.value
        ? `${option.textContent}: ${text || 'No description recorded for this type.'}`
        : 'Pick a category to narrow the types.';
    }
  }

  /** Amenity checkboxes rendered as .cf-chip pills — keep the pill in sync with the box. */
  class AmenityChips {
    constructor(root) {
      root.querySelectorAll('input[type="checkbox"][name="amenities"]').forEach((box) => {
        const chip = box.closest('.cf-chip');
        const sync = () => { if (chip) chip.classList.toggle('selected', box.checked); };
        box.addEventListener('change', sync);
        sync();
      });
    }
  }

  /** Multi-file upload to the JSON API; the plain form post is the fallback. */
  class Uploader {
    constructor(form) {
      this.form = form;
      this.input = form.querySelector('input[type="file"]');
      this.status = form.querySelector('[data-portal="upload-status"]');
      this.error = form.querySelector('[data-portal="upload-error"]');
    }

    start() {
      this.form.addEventListener('submit', (event) => {
        if (!window.cfApi || !this.input || !this.input.files || !this.input.files.length) return;
        event.preventDefault();
        this.send();
      });
    }

    async send() {
      const body = new FormData();
      Array.prototype.forEach.call(this.input.files, (file) => body.append('photos', file, file.name));
      this.error.textContent = '';
      const total = this.input.files.length;
      this.status.textContent = `Uploading 0/${total}…`;
      try {
        const data = await window.cfApi(this.form.dataset.endpoint, {
          method: 'POST',
          headers: { 'X-Requested-With': 'fetch' },
          body,
        });
        this.status.textContent = `Added ${data.created.length} photo(s) — refreshing the gallery…`;
        setTimeout(() => window.location.reload(), 400);
      } catch (err) {
        this.error.textContent = err.message || 'Upload failed';
        this.status.textContent = 'Upload failed — nothing was stored.';
        if (window.cfToast) window.cfToast(err.message || 'Upload failed');
      }
    }
  }

  /** Accept / Decline posts to PUT /api/applications/:id/decision, then reloads the list. */
  class Decisions {
    constructor(form) {
      this.form = form;
      this.chosen = null;
      form.querySelectorAll('button[name="decision"]').forEach((button) => {
        button.addEventListener('click', () => { this.chosen = button.value; });
      });
    }

    start() {
      this.form.addEventListener('submit', (event) => {
        if (!window.cfApi) return;
        event.preventDefault();
        this.send();
      });
    }

    async send() {
      const decision = this.chosen || (this.form.querySelector('button[name="decision"]') || {}).value;
      const match = this.form.action.match(/\/applications\/(\d+)\/decision/);
      if (!match || !decision) { this.form.submit(); return; }
      const note = (this.form.querySelector('textarea[name="note"]') || {}).value || '';
      // The acceptance form's bed picker travels with the decision; the no-JS post carries it in the
      // same form. Absent means "the only free bed", which the server accepts.
      const bed = (this.form.querySelector('select[name="bed_id"]') || {}).value || '';
      try {
        const data = await window.cfApi(`/api/applications/${match[1]}/decision`, {
          method: 'PUT',
          body: { decision, note, bed_id: bed || undefined },
        });
        if (window.cfToast) window.cfToast(`Application ${data.to}.`);
        setTimeout(() => window.location.reload(), 350);
      } catch (err) {
        if (window.cfToast) window.cfToast(err.message || 'Decision failed');
      }
    }
  }

  class Confirmations {
    constructor() {
      document.addEventListener('click', (event) => {
        const form = event.target.closest ? event.target.closest('[data-portal="confirm"]') : null;
        if (!form) return;
        if (!window.confirm(form.dataset.confirm || 'Are you sure?')) event.preventDefault();
      });
      document.addEventListener('click', (event) => {
        const button = event.target.closest ? event.target.closest('[data-dismiss-flash]') : null;
        if (button) button.closest('[data-flash]').remove();
      });
    }
  }

  /**
   * L4's property block: the chips under the select are the chosen building's own address, city and
   * pin, carried on each <option> by the server, so picking a different building updates what the
   * landlord reads without a round trip. Without JS the chips show the stored building and the save
   * still re-renders them — the enhancement never changes what is written.
   */
  class PropertyInheritance {
    constructor(root) {
      this.select = root.querySelector('select[name="property_id"]');
      this.block = root.querySelector('[data-portal="inherited"]');
      if (!this.select || !this.block) return;
      this.chips = {
        address: this.block.querySelector('[data-inherited="address"]'),
        city: this.block.querySelector('[data-inherited="city"]'),
        pin: this.block.querySelector('[data-inherited="pin"]'),
      };
      this.links = this.block.querySelector('[data-inherited="links"]');
      this.edit = this.block.querySelector('[data-inherited="edit"]');
      this.calendar = this.block.querySelector('[data-inherited="calendar"]');
      this.ownNote = this.block.querySelector('[data-inherited="own-note"]');
      this.pickNote = this.block.querySelector('[data-inherited="pick-note"]');
    }

    start() {
      if (!this.select || !this.block || !this.chips) return;
      this.select.addEventListener('change', () => this.show());
    }

    show() {
      const option = this.select.selectedOptions && this.select.selectedOptions[0];
      const id = option ? option.value : '';
      if (!id) {
        this.chips.address.textContent = 'No building chosen';
        this.chips.city.textContent = 'no city yet';
        this.chips.pin.textContent = 'no map pin';
        if (this.links) this.links.hidden = true;
        if (this.ownNote) this.ownNote.hidden = true;
        if (this.pickNote) this.pickNote.hidden = false;
        return;
      }
      const pin = option.dataset.lat && option.dataset.lng
        ? `pin ${Number(option.dataset.lat).toFixed(5)}, ${Number(option.dataset.lng).toFixed(5)}`
        : 'no map pin';
      this.chips.address.textContent = option.dataset.address || 'no address recorded';
      this.chips.city.textContent = option.dataset.city || 'no city recorded';
      this.chips.pin.textContent = pin;
      if (this.links) this.links.hidden = false;
      if (this.ownNote) this.ownNote.hidden = false;
      if (this.pickNote) this.pickNote.hidden = true;
      if (this.edit) this.edit.setAttribute('href', `/properties/${id}/edit`);
      if (this.calendar) this.calendar.setAttribute('href', `/availability?property_id=${id}`);
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    const form = document.querySelector('[data-portal="listing-form"]');
    if (form) {
      new TaxonomyPicker(form).start();
      new AmenityChips(form);
      new PropertyInheritance(form).start();
    }
    document.querySelectorAll('[data-portal="uploader"]').forEach((node) => new Uploader(node).start());
    document.querySelectorAll('[data-portal="decision"]').forEach((node) => new Decisions(node).start());
    new Confirmations();
  });
})();
