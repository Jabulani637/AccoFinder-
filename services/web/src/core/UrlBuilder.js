'use strict';

/**
 * UrlBuilder — every URL the views emit is made here, so no page hardcodes a
 * subdomain and the "browser only ever sees accofinder.test" rule holds:
 * internal links are relative, cross-service links are absolute from Config.
 */
class UrlBuilder {
  /** @param {{config: import('./Config')}} deps */
  constructor({ config }) {
    this.config = config;
  }

  listing(id) {
    return `/listing/${encodeURIComponent(String(id))}`;
  }

  /**
   * Every room a property has on the market, with each one's own photo and availability.
   * The listing page links here; the page itself is the building's front door.
   */
  property(id) {
    return `/property/${encodeURIComponent(String(id))}`;
  }

  get myApplications() { return '/applications'; }

  /**
   * §5's comparison of the places a seeker saved. The destination a seeker measures trips to travels in
   * the query string, so a shared link is the same page they saw — the same four units and the same
   * numbers, because the score is worked out on the server from what is in this URL.
   */
  compare(params = {}) {
    const qs = UrlBuilder.qs(params);
    return qs ? `/compare?${qs}` : '/compare';
  }

  applicationConversation(id) {
    return `/applications/${encodeURIComponent(String(id))}/conversation`;
  }

  reportListing(id) {
    return `/listing/${encodeURIComponent(String(id))}/report`;
  }

  /** /search with only the meaningful params set; page 1 stays clean. */
  search(params = {}) {
    const qs = UrlBuilder.qs({ ...params });
    return qs ? `/search?${qs}` : '/search';
  }

  /** Home feed, optionally pre-filtered (budget chips / category links). */
  home(params = {}) {
    const qs = UrlBuilder.qs(params);
    return qs ? `/?${qs}` : '/';
  }

  loginUrl(next) { return this.config.loginUrl(next); }
  registerUrl(next) { return this.config.registerUrl(next); }

  get portalUrl() { return this.config.portalUrl; }
  get providerUrl() { return this.config.providerUrl; }
  /** The engine's loopback origin is ours to POST to; a browser link needs its gateway host. */
  get notifyUrl() { return this.config.notifyPublicUrl; }
  get chatUrl() { return this.config.chatPublicUrl; }
  get staffUrl() { return this.config.staffUrl; }
  /**
   * Where administration lives (brief §1, §8): `ops.accofinder.com`. Spelled `opsUrl` so the nav mount's
   * `data-ops-url`, the origin key `navbar.js` derives from it and the `{ops}` link token stay one word.
   * Until an operator sets `CF_OPS` this is empty, and the bar's staff pill falls back to the staff desk.
   * The `|| ''` is what keeps it empty rather than the word `undefined`: a mount attribute printed from
   * `undefined` becomes a link to `undefined/`, and an origin the bar was never handed must be absent.
   */
  get opsUrl() { return this.config.opsUrl || ''; }
  /**
   * The billing site as a browser sees it, spelled `payUrl` here so the nav mount's
   * `data-pay-url`, the origin key `navbar.js` derives from it, and the `{pay}` link token in its
   * table are one word rather than three. A guest signs in once — `cf_session` is written for the
   * whole domain and services/payments validates it against the account service like we do — so
   * this link is a jump, not a second login.
   */
  get payUrl() { return this.config.paymentsUrl; }

  /** Chat pages are absolute: the browser jumps to another service. */
  chatConversation(id) {
    return `${this.config.chatPublicUrl}/conversation/${encodeURIComponent(String(id))}`;
  }

  /**
   * Listing photos are owned by services/portal (CONTRACTS §7). §8.1: the `url` the API
   * hands us is already absolute, so it loads verbatim — only an older/cached payload with
   * just the DB-relative value (`photos/<uuid>.jpg`) still needs resolving against a base.
   */
  photo(ref) {
    const raw = String(ref || '').trim();
    if (!raw || raw.includes('..')) return '';
    if (/^https?:\/\//i.test(raw)) return raw;
    return `${this.config.mediaBaseUrl}/media/${raw.replace(/^\/+/, '')}`;
  }

  /**
   * Same-origin asset (our own css/js).
   *
   * It does NOT carry the cache-busting tag. `/assets` is served with `max-age=3600` in production
   * (`WebApp.js:110`), so a <link> or <script> built here would keep a browser on yesterday's file for
   * an hour after a deploy. Rendered pages use `h.asset()`, which is `Template.asset()` and appends
   * `?v=<sha256 prefix>`; keep any new view on that path.
   */
  static asset(p) { return `/assets/${String(p).replace(/^\/+/, '')}`; }

  /** Shared design-system file served from `shared/ui` at /static. */
  static shared(p) { return `/static/${String(p).replace(/^\/+/, '')}`; }

  /** Query-string builder that drops empty values and page=1. */
  static qs(params = {}) {
    const parts = [];
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined || value === null || value === '') continue;
      if (key === 'page' && String(value) === '1') continue;
      parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    }
    return parts.join('&');
  }
}

module.exports = UrlBuilder;
