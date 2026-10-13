'use strict';

/**
 * Proximity — the distance maths a seeker's search runs on, in one place because the
 * bounding box that picks the rows and the formula that measures them have to agree,
 * and a search that quietly disagrees says "nothing within 5 km" about a place that is
 * 600 m away.
 *
 * The box is not an optimisation nobody needs: Postgres will only use
 * `listings.listing_lat_lng_idx` (and the same index on `listings.property`) for a
 * `BETWEEN` on the two columns. The exact circle is then cut out of the handful of rows
 * the box returned, by the same haversine the amenities panel prints.
 *
 * Degrees per kilometre is not a constant: 1° of longitude shrinks with the cosine of
 * the latitude, and this platform's stock is at 34° south, where a degree of longitude is
 * already 0.83 of a degree of latitude. A box that ignored that would be 20% too narrow
 * east-west — and a seeker who searched west of the pin would get an empty map.
 */
const EARTH_KM = 6371.0088;
const DEG_KM = 111.32;

class Proximity {
  /** @returns {{lat:number,lng:number}|null} a validated pin, or nothing */
  static point(value) {
    if (!value || typeof value !== 'object') return Proximity.pair(value);
    const point = Proximity.coordinate(value.lat, value.lng);
    return point ? { lat: point.lat, lng: point.lng } : null;
  }

  /**
   * "lat,lng" as it travels in a query string. Anything outside ±90/±180 is not a pin on
   * this earth, so it is dropped rather than searched — a typo must widen a search to the
   * whole world, never narrow it to nothing.
   */
  static pair(value) {
    const parts = String(value == null ? '' : value).trim().split(/[,\s]+/).filter(Boolean);
    if (parts.length !== 2) return null;
    return Proximity.coordinate(parts[0], parts[1]);
  }

  static coordinate(lat, lng) {
    const a = Number(lat);
    const b = Number(lng);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
    if (a < -90 || a > 90 || b < -180 || b > 180) return null;
    if (a === 0 && b === 0) return null;
    return { lat: a, lng: b };
  }

  /** Great-circle distance in km, the same formula the maps service prints. */
  static haversineKm(from, to) {
    const a = Proximity.point(from);
    const b = Proximity.point(to);
    if (!a || !b) return null;
    const dLat = Proximity.#rad(b.lat - a.lat);
    const dLng = Proximity.#rad(b.lng - a.lng);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(Proximity.#rad(a.lat)) * Math.cos(Proximity.#rad(b.lat)) * Math.sin(dLng / 2) ** 2;
    return EARTH_KM * 2 * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  /**
   * The square that contains the circle. `Math.cos` of the latitude is what makes the
   * longitude half narrower; at the poles it would divide by zero, which is why the
   * cosine is floored — and no accommodation is booked at 89° south.
   */
  static box(near, radiusKm) {
    const point = Proximity.point(near);
    const km = Number(radiusKm);
    if (!point || !Number.isFinite(km) || km <= 0) return null;
    const halfLat = km / DEG_KM;
    const cos = Math.max(0.01, Math.cos(Proximity.#rad(point.lat)));
    const halfLng = km / (DEG_KM * cos);
    return {
      minLat: point.lat - halfLat,
      maxLat: point.lat + halfLat,
      minLng: point.lng - halfLng,
      maxLng: point.lng + halfLng,
      radiusKm: km,
    };
  }

  static #rad(deg) {
    return (deg * Math.PI) / 180;
  }

  /** `?` placeholders are substituted with `$n` by the repository's `add()`. */
  static BOX_SQL = 'ul.lat BETWEEN ? - ?::float8 AND ? + ?::float8 AND ul.lng BETWEEN ? - ?::float8 AND ? + ?::float8';

  /**
   * The whole proximity predicate, in one call, so the box and the circle cannot drift
   * apart: it returns the values to bind and a function that turns a value's position
   * into the `$n` the repository allocated for it.
   *
   * The repository — not this file — owns numbering, because a filter added earlier in
   * the same search shifts every position. `sql((i) => '$' + n)` is how the two stay
   * honest without either of them guessing.
   *
   * @returns {{values: number[], sql: (place:(index:number)=>string)=>string}|null}
   */
  static filter(near, radiusKm) {
    const point = Proximity.point(near);
    const box = Proximity.box(point, radiusKm);
    if (!box) return null;
    const values = [point.lat, point.lng, box.maxLat - point.lat, box.maxLng - point.lng, box.radiusKm];
    return {
      values,
      sql: (place) => {
        const [lat, lng, halfLat, halfLng, km] = values.map((_, i) => place(i));
        return `ul.lat BETWEEN ${lat} - ${halfLat}::float8 AND ${lat} + ${halfLat}::float8
          AND ul.lng BETWEEN ${lng} - ${halfLng}::float8 AND ${lng} + ${halfLng}::float8
          AND ${Proximity.distanceSql(place)} <= ${km}`;
      },
    };
  }

  /**
   * Exact circle distance in SQL, in km, rounded to 2 dp — the same rounding the panel
   * prints, so "1.6 km" on a marker is "1.6 km" in the card.
   *
   * `LEAST(1, ...)` is not decoration: floating point can hand `acos` 1.0000000000000002
   * for two points that are the same place, and Postgres answers that with an error that
   * would fail the whole search page.
   *
   * `ul` is `listings.unit_location`, so the distance is measured from the pin a unit
   * actually has — its own, or its property's.
   */
  static distanceSql(place) {
    const [lat, lng] = place !== undefined ? [place(0), place(1)] : ['$1', '$2'];
    return `round((6371.0088 * acos(LEAST(1.0, GREATEST(-1.0,
      sin(radians(${lat}::float8)) * sin(radians(ul.lat))
    + cos(radians(${lat}::float8)) * cos(radians(ul.lat)) * cos(radians(${lng}::float8) - radians(ul.lng))
    ))))::numeric, 2)`;
  }
}

module.exports = Proximity;
