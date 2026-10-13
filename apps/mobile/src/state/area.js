import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useState } from 'react';

/**
 * The area chosen on B3.
 *
 * `city` is the only place a listing's location can be filtered by: the web API matches
 * `lower(listings.listing.city) = lower(?)`, so "Cape Town" is a real filter and
 * "Observatory" (a suburb that only appears inside the free-text address) is not. The
 * stored value is therefore a city name, and an empty area means "everywhere".
 */

const KEY = 'accofinder.area';

let cache;
const listeners = new Set();

function publish(value) {
  cache = value;
  listeners.forEach((notify) => notify(value));
}

export async function readArea() {
  if (cache !== undefined) return cache;
  let stored = '';
  try {
    stored = (await AsyncStorage.getItem(KEY)) || '';
  } catch {
    stored = '';
  }
  cache = stored;
  return stored;
}

export async function saveArea(city) {
  const value = String(city || '').trim();
  try {
    if (value) await AsyncStorage.setItem(KEY, value);
    else await AsyncStorage.removeItem(KEY);
  } catch {
    // The in-memory value still applies to this session.
  }
  publish(value);
  return value;
}

export function areaLabel(area) {
  return area || 'All areas';
}

export function useArea() {
  const [area, setArea] = useState(cache || '');
  useEffect(() => {
    const notify = (value) => setArea(value);
    listeners.add(notify);
    readArea().then(setArea);
    return () => {
      listeners.delete(notify);
    };
  }, []);
  return area;
}
