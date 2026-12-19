'use strict';

const fs = require('fs');
const path = require('path');

/**
 * Typed configuration for the maps service.
 * Reads services/maps/.env once (real process env wins), exposes absolute paths.
 *
 * This service is the only place a map vendor's credential is held. The browser is
 * given the Mapbox public token for the map itself; every geocoding, places and
 * routing call it makes goes through here instead, so a token that bills per request
 * is never in a page's source.
 */
class Config {
  static #instance = null;

  /** @param {string} serviceRoot absolute path of services/maps */
  static load(serviceRoot) {
    if (!Config.#instance) Config.#instance = new Config(serviceRoot);
    return Config.#instance;
  }

  static get current() {
    if (!Config.#instance) throw new Error('Config.load() must run before Config.current');
    return Config.#instance;
  }

  /** Minimal .env parser (no dotenv dependency): KEY=value, # comments, optional quotes. */
  static parseEnvFile(file) {
    const out = {};
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8'); } catch { return out; }
    for (const lineRaw of raw.split(/\r?\n/)) {
      const line = lineRaw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq === -1) continue;
      const key = line.slice(0, eq).trim();
      let value = line.slice(eq + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      out[key] = value;
    }
    return out;
  }

  constructor(serviceRoot) {
    const envFile = Config.parseEnvFile(path.join(serviceRoot, '.env'));
    const pick = (key, fallback) => {
      const v = process.env[key] ?? envFile[key] ?? fallback;
      return v === '' || v === undefined ? fallback : String(v);
    };

    this.serviceRoot = path.resolve(serviceRoot);
    this.repoRoot = path.resolve(this.serviceRoot, '..', '..');

    this.service = pick('CF_SERVICE', 'maps');
    /*
     * An allow-list, not "anything but prod". maps has no cookie domain and no peer origin
     * to read a host off — it is a proxy to map vendors and an internal-only app — so the
     * only signal here is whether the environment was declared at all. Undeclared therefore
     * counts as production, which is the direction that keeps `internalSecret` locked: the
     * dev stack and services/maps/test both declare CF_ENV=development, so the local desk
     * and the suite keep working while a forgotten App Setting cannot leave the published
     * dev token answering callers.
     */
    const declaredEnv = String(pick('CF_ENV', '') || process.env.NODE_ENV || '').toLowerCase();
    this.isProd = !['dev', 'development', 'local', 'test'].includes(declaredEnv);
    // Reported by /api/health, so it says what this process actually behaves as rather than
    // what the missing setting defaulted to.
    this.env = declaredEnv || (this.isProd ? 'production' : 'development');
    /* CF_PORT wins when an operator sets it. PORT is next because Azure App Service hands the
       container its only routable port there and it cannot be moved; the service number is the
       local stack default. Without the PORT step every service binds a port the platform does
       not route to, which shows up as a silent 502 rather than an error. */
    this.port = Number(pick('CF_PORT', Number.parseInt(process.env.PORT, 10) || 3600));
    this.host = pick('CF_HOST', '127.0.0.1');

    /** Shared secret for every internal call (CONTRACTS §8) — the same value the other
     *  services send as X-Internal-Token. No value is committed as its default: a literal
     *  printed in a public repository is not a secret, it merely looks like one. A host that
     *  sets nothing gets an empty string, and MapsApp's guard answers 503 on an empty secret
     *  instead of accepting a caller, so the misconfiguration is loud rather than permissive. */
    this.internalSecret = pick('CF_INTERNAL_SECRET', '');

    /** The token that already exists for services/web. Grants the map, geocoding,
     *  places-by-proximity and directions. */
    this.mapboxToken = pick('CF_MAPBOX_ACCESS_TOKEN', '');
    /** Optional. When it exists, address search and place discovery prefer Google —
     *  the vendor the brief names for property discovery. */
    this.googleKey = pick('CF_GOOGLE_MAPS_API_KEY', '');

    /** `auto` prefers Google for discovery and Mapbox for routing and display.
     *  Forcing one provider is how an operator pins behaviour during an incident. */
    this.providerPreference = pick('CF_MAPS_PROVIDER', 'auto');

    /** Biases and filters vendor results to the market this platform serves. */
    this.focusCountry = pick('CF_MAPS_COUNTRY', 'za');

    /** Free, keyless geocoder — the lane that keeps the landlord's pin button working
     *  when no vendor token is configured (the same endpoint services/portal used first). */
    this.nominatimSearchUrl = pick('CF_GEOCODE_URL', 'https://nominatim.openstreetmap.org/search');
    this.nominatimUserAgent = pick('CF_GEOCODE_USER_AGENT', 'accofinder-maps/1.0 (internal geocoding)');

    /** §9.1.2: a map call may not take longer to fail than a page is worth waiting for. */
    this.upstreamTimeoutMs = Number(pick('CF_MAPS_TIMEOUT_MS', 3000));
    /** A listing's nearby-amenity panel is stable enough to reuse for a day — the same
     *  quota-safety window db/schema.sql budgets for `applications.listing_nearby_cache`. */
    this.cacheTtlMs = Number(pick('CF_MAPS_CACHE_TTL_MS', 86400000));
    this.cacheMaxEntries = Number(pick('CF_MAPS_CACHE_MAX_ENTRIES', 500));
    /** Upper bound on any list of places handed to another service. */
    this.maxPlaces = Number(pick('CF_MAPS_MAX_PLACES', 8));

    this.mapboxBaseUrl = pick('CF_MAPBOX_BASE_URL', 'https://api.mapbox.com');
    this.googleBaseUrl = pick('CF_GOOGLE_BASE_URL', 'https://maps.googleapis.com');

    this.logLevel = pick('CF_LOG_LEVEL', this.isProd ? 'info' : 'debug');
  }

  /** @returns {boolean} */
  get hasMapbox() { return Boolean(this.mapboxToken); }
  get hasGoogle() { return Boolean(this.googleKey); }
  /** Nominatim needs nothing, so it is always available as the geocoding floor. */
  get hasNominatim() { return Boolean(this.nominatimSearchUrl); }

  /** Origin of the nominatim endpoints, so /search and /reverse come from one setting. */
  get nominatimOrigin() {
    try {
      return new URL(this.nominatimSearchUrl).origin;
    } catch {
      return 'https://nominatim.openstreetmap.org';
    }
  }

  /** What /api/health reports: which vendor is answering each capability. */
  describe() {
    return {
      provider: this.providerPreference,
      mapbox: this.hasMapbox,
      google: this.hasGoogle,
      nominatim: this.hasNominatim,
      country: this.focusCountry,
      timeout_ms: this.upstreamTimeoutMs,
    };
  }

  /** Never dump secrets — used by the boot log. */
  redacted() {
    return {
      env: this.env,
      port: this.port,
      provider: this.providerPreference,
      mapbox_token: this.hasMapbox ? '****' : '(empty)',
      google_key: this.hasGoogle ? '****' : '(empty)',
      nominatim: this.nominatimSearchUrl,
      country: this.focusCountry,
      internal_secret: this.internalSecret ? '****' : '(empty)',
    };
  }
}

module.exports = Config;
