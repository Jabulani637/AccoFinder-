'use strict';

const EARTH_RADIUS_KM = 6371;

/**
 * Geo — the arithmetic every map answer depends on, kept in one place so a
 * distance quoted on a seeker's page and a distance used by a filter are the
 * same number.
 *
 * There is no PostGIS in this database (db/schema.sql creates only pgcrypto), so
 * proximity is a hand-rolled haversine. That is accurate to well under 0.5% at
 * the distances a renter cares about, and it needs no superuser to install.
 */
class Geo {
  /**
   * A coordinate is only usable if it is a real number inside the map's own range.
   * @returns {{lat: number, lng: number}|null}
   */
  static coordinate(lat, lng) {
    const la = Number(lat);
    const ln = Number(lng);
    if (!Number.isFinite(la) || !Number.isFinite(ln)) return null;
    if (la < -90 || la > 90 || ln < -180 || ln > 180) return null;
    return { lat: la, lng: ln };
  }

  /** Straight-line distance in km — not a travel distance. Callers that need the
   *  road ask for a route. */
  static haversineKm(from, to) {
    const rad = (deg) => (deg * Math.PI) / 180;
    const dLat = rad(to.lat - from.lat);
    const dLng = rad(to.lng - from.lng);
    const a = Math.sin(dLat / 2) ** 2
      + Math.cos(rad(from.lat)) * Math.cos(rad(to.lat)) * Math.sin(dLng / 2) ** 2;
    return EARTH_RADIUS_KM * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  /**
   * The box that certainly contains a radius: an indexable prefilter, so the
   * haversine only runs on the rows that could still be inside it.
   */
  static bbox(center, radiusKm) {
    const spanLat = (radiusKm / EARTH_RADIUS_KM) * (180 / Math.PI);
    const cosLat = Math.max(0.01, Math.cos((center.lat * Math.PI) / 180));
    return {
      minLat: center.lat - spanLat,
      maxLat: center.lat + spanLat,
      minLng: center.lng - spanLat / cosLat,
      maxLng: center.lng + spanLat / cosLat,
    };
  }

  /** Address parts in the order a geocoder reads them, blanks dropped. */
  static query(parts) {
    return (Array.isArray(parts) ? parts : [])
      .map((part) => String(part ?? '').trim())
      .filter(Boolean)
      .join(', ');
  }

  /**
   * Google's encoded polyline → [[lat, lng], …]. Mapbox returns GeoJSON and needs
   * no decoding; this exists so both providers can answer with one LineString shape.
   */
  static polylineDecode(encoded) {
    const raw = String(encoded || '');
    const points = [];
    let index = 0;
    let lat = 0;
    let lng = 0;

    const nextDelta = () => {
      let result = 0;
      let shift = 0;
      let byte;
      do {
        if (index >= raw.length) return null;
        byte = raw.charCodeAt(index) - 63;
        index += 1;
        result |= (byte & 0x1f) << shift;
        shift += 5;
      } while (byte >= 0x20);
      if (result === null) return null;
      return result & 1 ? ~(result >> 1) : result >> 1;
    };

    while (index < raw.length && points.length < 8000) {
      const dLat = nextDelta();
      const dLng = nextDelta();
      if (dLat === null || dLng === null) break;
      lat += dLat;
      lng += dLng;
      points.push([lat / 1e5, lng / 1e5]);
    }
    return points;
  }

  /** Normalised route geometry: a GeoJSON LineString of [lng, lat] pairs. */
  static lineGeometry(pairs) {
    const coordinates = (pairs || [])
      .map((pair) => {
        const [lat, lng] = pair;
        return Geo.coordinate(lat, lng) ? [Number(lng), Number(lat)] : null;
      })
      .filter(Boolean);
    return coordinates.length >= 2 ? { type: 'LineString', coordinates } : null;
  }

  /** ~1 m granularity, so a cache key is not split by float noise. */
  static cacheKey(value) {
    return Number(value).toFixed(5);
  }
}

module.exports = { Geo };
