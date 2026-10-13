import AsyncStorage from '@react-native-async-storage/async-storage';
import { useEffect, useState } from 'react';

/**
 * The prototype's D3 "Your shortlist" has no server table behind it: `services/web` exposes
 * no save/shortlist route, so the list lives on this device. It is labelled as device-local
 * on every screen that shows it.
 *
 * It is not decorative, though — the shortlist posts for real. `POST /api/listings/bulk-apply`
 * takes the ids plus one shared application body, which is exactly the shape of "review these
 * places, then send one application to all of them". The 20-item cap is that endpoint's own
 * `MAX_BULK`, not a UI choice.
 */

const KEY = 'accofinder.shortlist';
export const SHORTLIST_MAX = 20;

const slim = (listing) => ({
  id: listing.id,
  title: listing.title,
  city: listing.city,
  price_label: listing.price_label,
  rent_zar: listing.rent_zar,
  deposit_zar: listing.deposit_zar ?? null,
  rooms: listing.rooms,
  type: listing.type,
  category: listing.category,
  photos: (listing.photos || []).slice(0, 1),
  move_in_date: '',
  added_at: new Date().toISOString(),
});

let cache = null;
const listeners = new Set();

function publish(next) {
  cache = next;
  listeners.forEach((notify) => notify());
}

export async function readShortlist() {
  if (cache) return cache;
  try {
    const raw = await AsyncStorage.getItem(KEY);
    const list = raw ? JSON.parse(raw) : [];
    cache = Array.isArray(list) ? list.slice(0, SHORTLIST_MAX) : [];
  } catch {
    cache = [];
  }
  return cache;
}

async function persist(list) {
  publish(list);
  try {
    await AsyncStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    // A full or unavailable store costs the session's memory of the list, nothing more.
  }
}

/** Returns `{ ok, full }` so the caller can say why a place was not added. */
export async function addToShortlist(listing, patch = {}) {
  const list = await readShortlist();
  if (list.some((item) => String(item.id) === String(listing.id))) return { ok: true, full: false };
  if (list.length >= SHORTLIST_MAX) return { ok: false, full: true };
  await persist([{ ...slim(listing), ...patch }, ...list]);
  return { ok: true, full: false };
}

export async function removeFromShortlist(id) {
  const list = await readShortlist();
  await persist(list.filter((item) => String(item.id) !== String(id)));
}

/** Used after a send: the places that went out leave the list, the ones that failed stay. */
export async function removeFromShortlistAll(ids) {
  const drop = new Set((ids || []).map(String));
  if (!drop.size) return;
  const list = await readShortlist();
  await persist(list.filter((item) => !drop.has(String(item.id))));
}

export async function setShortlistItem(id, patch) {
  const list = await readShortlist();
  await persist(list.map((item) => (String(item.id) === String(id) ? { ...item, ...patch } : item)));
}

export async function clearShortlist() {
  await persist([]);
  try {
    await AsyncStorage.removeItem(KEY);
  } catch {
    // Already cleared in memory.
  }
}

export function inShortlist(id) {
  return (cache || []).some((item) => String(item.id) === String(id));
}

/** Live view of the list: every screen showing it updates when another screen edits it. */
export function useShortlist() {
  const [items, setItems] = useState([]);

  useEffect(() => {
    const notify = () => {
      readShortlist().then((list) => setItems(list));
    };
    listeners.add(notify);
    notify();
    return () => {
      listeners.delete(notify);
    };
  }, []);

  return {
    items,
    count: items.length,
    totalRent: items.reduce((sum, item) => sum + (Number(item.rent_zar) || 0), 0),
    remove: removeFromShortlist,
    patch: setShortlistItem,
    clear: clearShortlist,
  };
}
