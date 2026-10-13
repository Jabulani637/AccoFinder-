import * as Client from '../api/client';

/**
 * "N places" for a filter set.
 *
 * The JSON API has no facet endpoint, so the count of an area or a property type is that
 * same query's `pagination.total` — the number the website's own search header prints.
 * Promises are cached per filter set because Home, the area sheet and the type tiles all
 * ask for the same numbers during one visit.
 */

const cache = new Map();

export function placeCount(filters) {
  const key = JSON.stringify(filters);
  if (!cache.has(key)) {
    cache.set(
      key,
      Client.listings({ ...filters, page: 1 })
        .then((result) => Number(result.pagination.total) || 0)
        .catch(() => {
          cache.delete(key);
          return null;
        }),
    );
  }
  return cache.get(key);
}

/** Distinct values of one listing field, from the newest page the app has read. */
export function distinct(listings, pick, limit = 24) {
  const seen = new Map();
  for (const listing of listings || []) {
    const value = pick(listing);
    if (value && !seen.has(value)) seen.set(value, true);
    if (seen.size >= limit) break;
  }
  return [...seen.keys()];
}
