'use strict';
const { Logger } = require('./Logger');

/**
 * L3's `Use this address` (2-screens/02 §L3, 3-states/01 §Error — geocode).
 *
 * One forward lookup of the address a landlord has just typed, and the rule that shapes the whole
 * module: the pin is optional, so **nothing in here can stop a save**. Every failure — no geocoder
 * configured, no match, the service unreachable, an answer that is not a number — returns the same
 * `{placed: false}` result with a sentence naming that one cause, and the card keeps its empty pin.
 * `Validators.property` already treats lat/lng as optional, so an unfilled pin is a valid row.
 *
 * The response shape is Nominatim's `format=jsonv2` (`[{lat, lon, display_name}]`) because the
 * default endpoint is Nominatim. `lon` rather than `lng` is the one spelling difference, mapped here.
 */
class PropertyGeocode {
  /** Every failure ends on this clause, because none of them is a reason to lose the building. */
  static SAVE_ANYWAY = 'You can save anyway, and add the pin later.';

  constructor(config, { maps = null } = {}) {
    this.config = config;
    /** The shared map service, when this build has one. Optional: the direct lookup below works alone. */
    this.maps = maps;
  }

  /** False when the deployment cleared CF_GEOCODE_URL: the button then says so instead of failing. */
  get configured() {
    return Boolean(this.config.geocode.url);
  }

  /**
   * The one line the lookup is given: exactly what the landlord typed, in the order an address
   * reader expects. Empty parts drop out rather than leaving ", ," in a query.
   */
  static query(values) {
    return [values.address, values.suburb, values.city, values.postal_code]
      .map((part) => String(part ?? '').trim())
      .filter(Boolean)
      .join(', ');
  }

  /**
   * @param {object} values the property form's address fields
   * @returns {Promise<{placed: boolean, lat?: number, lng?: number, label?: string, reason?: string, message: string}>}
   */
  async locate(values) {
    const query = PropertyGeocode.query(values);

    /**
     * The shared map service first, when this build has one: it fails over Mapbox → Nominatim,
     * meters the caller and caches the answer, so a landlord who types the same street twice is
     * not charged the vendor twice. `null` means the service is not there or not answering, and
     * the plain lookup below is the same question asked the old way (§9.1.2 — one feature
     * degrades, not the form). A real answer, even "no such place", is not asked twice.
     */
    if (this.maps && query) {
      const viaMaps = await this.maps.geocode(query);
      if (viaMaps) {
        if (viaMaps.placed) {
          Logger.info(`pin placed by the map service: "${query}" at ${viaMaps.lat.toFixed(5)},${viaMaps.lng.toFixed(5)}`);
          return { placed: true, lat: viaMaps.lat, lng: viaMaps.lng, label: viaMaps.label, message: `Pinned from “${viaMaps.label}”.` };
        }
        return {
          placed: false,
          reason: viaMaps.reason || 'no_answer',
          message: `${viaMaps.message}, so the pin stayed empty. ${PropertyGeocode.SAVE_ANYWAY}`,
        };
      }
    }

    if (!this.configured) {
      return {
        placed: false,
        reason: 'not_configured',
        message: `This build has no address lookup configured (CF_GEOCODE_URL is empty), so nothing was searched. ${PropertyGeocode.SAVE_ANYWAY}`,
      };
    }
    if (!query) {
      return {
        placed: false,
        reason: 'no_address',
        message: `There is no address to look up yet. ${PropertyGeocode.SAVE_ANYWAY}`,
      };
    }

    const url = new URL(this.config.geocode.url);
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('q', query);
    url.searchParams.set('limit', '1');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.geocode.timeoutMs);
    let rows;
    try {
      const response = await fetch(url, {
        // The lookup service's usage policy asks for a real identifying agent, and this is it.
        // A generic node/undici string gets the deployment rate-limited or refused.
        headers: { 'user-agent': this.config.geocode.userAgent, accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) {
        return {
          placed: false,
          reason: 'refused',
          message: `The address lookup answered ${response.status}, so no pin was set. ${PropertyGeocode.SAVE_ANYWAY}`,
        };
      }
      rows = await response.json();
    } catch (err) {
      const timedOut = err && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
      // Spelled the size of the budget: a 4-second wait is "4 s" to a reader, and a tuned-down one
      // is still a real number rather than "within 0 s".
      const budget = this.config.geocode.timeoutMs >= 1000
        ? `${Math.round(this.config.geocode.timeoutMs / 1000)} s`
        : `${this.config.geocode.timeoutMs} ms`;
      return {
        placed: false,
        reason: timedOut ? 'timeout' : 'unreachable',
        message: timedOut
          ? `The address lookup did not answer within ${budget}, so no pin was set. ${PropertyGeocode.SAVE_ANYWAY}`
          : `The address lookup could not be reached (${err.message}), so no pin was set. ${PropertyGeocode.SAVE_ANYWAY}`,
      };
    } finally {
      clearTimeout(timer);
    }

    const hit = Array.isArray(rows) ? rows[0] : null;
    if (!hit) {
      return {
        placed: false,
        reason: 'no_answer',
        message: `Nothing was found at “${query}”, so the pin stayed empty. ${PropertyGeocode.SAVE_ANYWAY}`,
      };
    }

    const lat = Number(hit.lat);
    // jsonv2 spells longitude `lon`; both spellings are read so the module is not tied to one build.
    const lng = Number(hit.lon ?? hit.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
      return {
        placed: false,
        reason: 'bad_answer',
        message: `The address lookup answered coordinates that are not coordinates, so no pin was set. ${PropertyGeocode.SAVE_ANYWAY}`,
      };
    }

    Logger.info(`geocode placed "${query}" at ${lat.toFixed(5)},${lng.toFixed(5)}`);
    return {
      placed: true,
      lat,
      lng,
      label: String(hit.display_name || hit.name || query),
      message: `Pinned from “${hit.display_name || query}”.`,
    };
  }
}

module.exports = { PropertyGeocode };
