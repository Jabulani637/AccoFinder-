import AsyncStorage from '@react-native-async-storage/async-storage';

/**
 * "Continue looking" has no server table behind it — nothing on the site records what a
 * visitor opened — so the app keeps that history on the device. It is labelled as such
 * on screen rather than pretending to be an account feature.
 */

const KEY = 'accofinder.recent';
const MAX = 8;

const slim = (listing) => ({
  id: listing.id,
  title: listing.title,
  city: listing.city,
  price_label: listing.price_label,
  rent_zar: listing.rent_zar,
  rooms: listing.rooms,
  bathrooms: listing.bathrooms,
  type: listing.type,
  category: listing.category,
  photos: (listing.photos || []).slice(0, 1),
  seen_at: new Date().toISOString(),
});

export async function readRecent() {
  try {
    const raw = await AsyncStorage.getItem(KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list.slice(0, MAX) : [];
  } catch {
    return [];
  }
}

export async function rememberListing(listing) {
  if (!listing || !listing.id) return;
  const rest = (await readRecent()).filter((item) => String(item.id) !== String(listing.id));
  await AsyncStorage.setItem(KEY, JSON.stringify([slim(listing), ...rest].slice(0, MAX)));
}

export async function clearRecent() {
  await AsyncStorage.removeItem(KEY);
}
