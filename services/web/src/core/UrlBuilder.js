'use strict';

/**
 * UrlBuilder — every URL the views emit is made here, so no page hardcodes a
 * subdomain and the "browser only ever sees accofinder.localhost" rule holds:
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

  get myApplications() { return '/applications'; }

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

  /** Same-origin asset (our own css/js). */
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
