import { useMemo } from 'react';
import { useColorScheme } from 'react-native';
import { priceOnRequest, statusWords } from '../api/platform';
import { useAppearance } from '../state/appearance';
import { colors, motion, radius, size, space, type } from './tokens';

/**
 * The palette is the handoff's, in two variants. `useTheme()` returns the active one
 * plus the spacing/radii scales, so a screen never writes a hex or a magic padding.
 * Which variant is active follows the Settings choice, falling back to the OS.
 *
 * The two other G3 settings ride along here because every screen already reads them
 * from this hook: `type` arrives multiplied by the text-size choice, and `motion`
 * collapses to zeros when reduce-motion is on, which is what stops the sheets and the
 * screen slides (`Sheet` and the root `Stack` both test `theme.motion.sheetIn`).
 */
export const TEXT_SCALES = { system: 1, large: 1.1, xlarge: 1.25 };
export const TEXT_SIZE_LABELS = { system: 'System', large: 'Large', xlarge: 'Extra large' };

const STILL = Object.fromEntries(Object.entries(motion).map(([key]) => [key, 0]));

function scaledType(factor) {
  if (factor === 1) return type;
  return Object.fromEntries(Object.entries(type).map(([key, styles]) => [
    key,
    { ...styles, fontSize: Math.round(styles.fontSize * factor), lineHeight: Math.round(styles.lineHeight * factor) },
  ]));
}

export function useTheme() {
  const system = useColorScheme();
  const { mode, textSize, reduceMotion } = useAppearance();
  const scheme = mode === 'system' ? (system === 'dark' ? 'dark' : 'light') : mode;
  return useMemo(() => ({
    scheme,
    dark: scheme === 'dark',
    c: colors[scheme],
    space,
    radius,
    size,
    type: scaledType(TEXT_SCALES[textSize] || 1),
    motion: reduceMotion ? STILL : motion,
  }), [scheme, textSize, reduceMotion]);
}

export { colors, motion, radius, size, space, type };

/** R2 800 p.m. — the same shape the web cards print, from the API's own label. */
export function priceText(listing) {
  if (listing?.price_label) return listing.price_label;
  const rent = Number(listing?.rent_zar);
  if (!Number.isFinite(rent)) return priceOnRequest;
  return `R${rent.toLocaleString('en-ZA').replace(/,/g, ' ')} p.m.`;
}

export function initials(name) {
  return String(name || '?').trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase();
}

/** R10 700 — the same thousands separator the site's money format uses. */
export function rand(amount) {
  const value = Number(amount);
  if (!Number.isFinite(value)) return '—';
  return `R${value.toLocaleString('en-ZA').replace(/,/g, ' ')}`;
}

/** "1 Nov 2026" from the API's `YYYY-MM-DD`, or empty when there is no date. */
export function dateLabel(value) {
  const text = String(value || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return '';
  const [year, month, day] = text.split('-').map(Number);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${day} ${months[month - 1]} ${year}`;
}

/**
 * The calendar day a *datetime* falls on for this phone, "5 Oct 2026".
 *
 * `dateLabel` reads a DATE column, which has no clock and so has to be spelled as the day the
 * server wrote. `created_at` and `decided_at` are instants: JSON gives them to the phone in UTC,
 * and taking the first ten characters of that would name yesterday on this side of Greenwich.
 * Here the instant is parsed and read back in local time instead.
 */
export function stampDay(value) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(String(value).trim().replace(' ', 'T'));
  if (Number.isNaN(date.getTime())) return '';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${date.getDate()} ${months[date.getMonth()]} ${date.getFullYear()}`;
}

/** What an applicant reads on a status pill: the web model's own words, not a copy. */
export const STATUS_WORDS = statusWords;
export const STATUS_TONES = { pending: 'warning', accepted: 'success', declined: 'danger', withdrawn: 'neutral' };
