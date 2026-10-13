/**
 * Reading the bell's rows.
 *
 * `GET /api/notifications` re-shapes the engine's rows into
 * `{id,type,at,ago,icon,title,body,href,unread}`, where `type` is the engine's dotted
 * kind (see `services/notify/src/models/Templates.js`). The grouping below is that
 * catalog spelled out for an applicant, so a section header never names a kind the
 * engine cannot send.
 */

import { api } from '../api/config';

const GROUPS = [
  { title: 'Application updates', kinds: ['application.new', 'application.decision'] },
  { title: 'Places and listings', kinds: ['listing.status'] },
  { title: 'Messages', kinds: ['message.new'] },
  { title: 'Account and payments', kinds: ['payment.received', 'provider.verified', 'request.approved'] },
  { title: 'Work and services', kinds: ['job.assigned', 'job.status'] },
];

export function groupOf(type) {
  const kind = String(type || '');
  return (GROUPS.find((g) => g.kinds.includes(kind)) || { title: 'Alerts' }).title;
}

/** Groups in catalog order, only the ones that actually have rows. */
export function groupRows(items) {
  const buckets = new Map();
  for (const item of items || []) {
    const title = groupOf(item.type);
    if (!buckets.has(title)) buckets.set(title, []);
    buckets.get(title).push(item);
  }
  const order = [...GROUPS.map((g) => g.title), 'Alerts'];
  return order
    .filter((title) => buckets.has(title))
    .map((title) => ({ title, data: buckets.get(title) }));
}

/**
 * Where tapping a row takes the member. The server hands over the website's own absolute
 * URL — the identical link a member clicks in the desktop bell — so two of them belong to
 * screens this app has: `/applications/12` is the track screen (E7), `/listing/x` the detail
 * (D1). Anything else is a page only a browser has (a receipt on the billing site, the
 * notification centre), and a relative path with no origin we cannot name is not followed.
 *
 * The same path means two different things on the two interfaces, and the origin decides which:
 * `/applications/12` on the website is *my* application, tracked; on the landlord portal it is
 * somebody who applied to *me*, to decide (M3). Sending a landlord to the seeker's track screen
 * would show them an empty or foreign row, so the portal's own name has to be read here — by its
 * `portal.` label (what the gateway gives a browser) or by the address the app dials (what a phone
 * on this network gets).
 */
function fromPortal(href) {
  const origin = /^https?:\/\/([^/]+)/i.exec(String(href || '').trim());
  if (!origin) return false;
  const host = origin[1].split(':')[0];
  if (/^portal\./i.test(host)) return true;
  return /^https?:\/\//i.test(String(href)) && origin[1] === api.portal.replace(/^https?:\/\//, '');
}

export function linkTarget(href) {
  const text = String(href || '').trim();
  if (!text) return null;
  const path = text.replace(/^https?:\/\/[^/]+/i, '');
  const application = /^\/applications\/(\d+)/.exec(path);
  if (application) {
    return fromPortal(text)
      ? { screen: `/landlord/applications/${application[1]}` }
      : { screen: `/applications/${application[1]}` };
  }
  const listing = /^\/listing\/([^/?#]+)/.exec(path);
  if (listing) return { screen: `/listing/${decodeURIComponent(listing[1])}` };
  // The engine's staff-takedown notice points at the portal's units list and carries no unit id,
  // so the app cannot land on M5 for that unit; the units list is the closest real screen, and the
  // notice's own text already names the unit and quotes the staff reason.
  if (fromPortal(text) && /^\/listings\/?($|[?#])/.test(path)) return { screen: '/landlord/units' };
  if (/^https?:\/\//i.test(text)) return { browser: text };
  return null;
}

/**
 * `created_at` is the engine's datetime text, which on iOS does not survive `new Date`
 * unless the space between the date and the time becomes the ISO `T`. A value that still
 * cannot be parsed is reported as nothing rather than as a made-up clock.
 */
export function parseAt(value) {
  if (!value) return null;
  const date = new Date(String(value).trim().replace(' ', 'T'));
  return Number.isNaN(date.getTime()) ? null : date;
}

export function absoluteTime(value) {
  const date = parseAt(value);
  if (!date) return '';
  const pad = (x) => String(x).padStart(2, '0');
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function daysAgo(value) {
  const date = parseAt(value);
  if (!date) return null;
  return (Date.now() - date.getTime()) / 86400000;
}
