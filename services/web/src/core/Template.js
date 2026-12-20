'use strict';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const ejs = require('ejs');
const Money = require('../models/Money');

/**
 * Template — server-side rendering with EJS + a single layout.
 *
 * Every page lives in `views/<name>.ejs` and is rendered *into*
 * `views/layout.ejs` (head + navbar partials come from there, so the SSO nav
 * mount is impossible to forget on a new page). Escaping is EJS's default
 * `<%- %>`-free `<%= %>`; the only raw output is the already-rendered body and
 * the `nl2br()` helper, which escapes first and then inserts `<br>`.
 */
class Template {
  /** @param {{viewsDir: string, cache?: boolean}} opts */
  constructor({ viewsDir, cache = false }) {
    this.viewsDir = viewsDir;
    this.settings = {
      rmWhitespace: false,
      cache: cache || process.env.NODE_ENV === 'production',
    };
  }

  /**
   * @param {string} page   file under views/, without .ejs (may be `partials/x`)
   * @param {object} data   locals, shared with includes by EJS
   * @returns {Promise<string>} full HTML document
   */
  async render(page, data = {}) {
    const body = await this.renderView(page, data);
    return this.renderView('layout', { ...data, body });
  }

  /** Renders a single view file (no layout). @returns {Promise<string>} */
  renderView(view, data = {}) {
    const file = path.join(this.viewsDir, view.endsWith('.ejs') ? view : `${view}.ejs`);
    return new Promise((resolve, reject) => {
      ejs.renderFile(file, Template.locals(data), this.settings, (err, html) =>
        err ? reject(err) : resolve(html));
    });
  }

  /** Locals every view may rely on, so pages never reach for `config` blindly. */
  static locals(data) {
    return {
      title: 'AccoFinder',
      description: 'Find a room, flat or share to rent — AccoFinder.',
      canonical: '',
      activeNav: '',
      user: null,
      h: Template.helpers,
      ...data,
    };
  }

  /** Presentation-only helpers exposed to views as `h`. */
  static helpers = {
    esc: (value) => Template.esc(value),
    nl2br: (value) => Template.nl2br(value),
    initials: (value) => Template.initials(value),
    tileClass: (seed, count) => Template.tileClass(seed, count),
    timeAgo: (value) => Template.timeAgo(value),
    /** "R4 500" — the same ZAR formatting the models use, for views that show a raw amount. */
    money: (amount) => Money.format(amount),
    /** Sprite id for an amenity slug, so "What is included" reads as icons not bullets. */
    amenityIcon: (slug) => Template.AMENITY_ICONS[String(slug || '')] || 'i-check',
    /** "2.4 MB" from a byte count, for the one place a page names a file it is holding on to. */
    bytes: (value) => Template.bytes(value),
    /** A static URL that changes when the file's bytes change. See Template.asset(). */
    asset: (rel) => Template.asset(rel),
  };

  /** rel -> the URL to print for it, computed once per file per process. */
  static ASSET_URLS = new Map();

  /**
   * `/assets/web.css` becomes `/assets/web.css?v=58c34591a584`.
   *
   * WebApp.js serves /assets with `maxAge: '1h'` in production, deliberately: web.css is 119 kB and
   * a member on mobile data should not refetch it on every page. The cost of that hour is that a CSS
   * or JS fix pushed to GitHub is invisible in a browser that already loaded the page, for up to an
   * hour, which is indistinguishable from a deploy that never happened — and it was reported as one
   * on 2026-12-20 while the desk was serving the new bytes (asset digests matched HEAD exactly).
   * Fingerprinting the URL keeps the hour and removes the confusion: new bytes, new URL, immediate.
   *
   * Anything that is not under /assets/ is returned untouched, and a file that cannot be read is
   * returned untouched too. A missing asset must appear as a 404 in the network tab, not as a page
   * that fails to render, and a view must never depend on the filesystem to produce HTML.
   */
  static asset(rel) {
    const clean = String(rel || '');
    if (!clean.startsWith('/assets/')) return clean;
    const known = Template.ASSET_URLS.get(clean);
    if (known !== undefined) return known;
    let url = clean;
    try {
      const body = fs.readFileSync(path.join(__dirname, '..', '..', 'public', clean.slice(7)));
      url = clean + '?v=' + crypto.createHash('sha256').update(body).digest('hex').slice(0, 12);
    } catch (error) {
      url = clean;
    }
    Template.ASSET_URLS.set(clean, url);
    return url;
  }

  /** Kept to two significant-ish digits: a member is comparing a phone photo against a 10 MB ceiling. */
  static bytes(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return '0 kB';
    if (n < 102400) return `${Math.max(1, Math.round(n / 1024))} kB`;
    return `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;
  }

  /** Slugs are `listings.amenity.slug`; an unmapped one still gets a tick. */
  static AMENITY_ICONS = {
    wifi: 'i-wifi', parking: 'i-car', security: 'i-shield-check', water: 'i-drop',
    stove: 'i-stove', fridge: 'i-fridge', furnished: 'i-home', pets: 'i-paw',
    own_entrance: 'i-door', geyser: 'i-bolt', aircon: 'i-snow', balcony: 'i-home',
    garden: 'i-garden', dsm: 'i-bolt', bakkies_share: 'i-car',
  };

  static esc(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /** Escapes, then turns newlines into <br> — safe for descriptions. */
  static nl2br(value) {
    return Template.esc(value).replace(/\r?\n/g, '<br>');
  }

  static initials(name) {
    const words = String(name || '?').trim().split(/\s+/).filter(Boolean);
    const letters = words.slice(0, 2).map((w) => w[0]).join('');
    return (letters || '?').toUpperCase();
  }

  /**
   * Deterministic placeholder gradient bucket (no inline styles, per
   * CONVENTIONS): one of the `.cf-tile-N` classes defined in public/assets/web.css.
   */
  static tileClass(seed, buckets = 8) {
    const text = String(seed || '');
    let sum = 0;
    for (let i = 0; i < text.length; i += 1) sum = (sum + text.charCodeAt(i) * (i + 3)) % 9973;
    return `cf-tile-${sum % buckets}`;
  }

  static timeAgo(value) {
    if (!value) return '';
    const then = new Date(value).getTime();
    if (Number.isNaN(then)) return '';
    const secs = Math.max(1, Math.round((Date.now() - then) / 1000));
    if (secs < 60) return `${secs}s ago`;
    const mins = Math.round(secs / 60);
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.round(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.round(hours / 24);
    if (days < 30) return `${days}d ago`;
    return new Date(then).toISOString().slice(0, 10);
  }
}

module.exports = Template;
