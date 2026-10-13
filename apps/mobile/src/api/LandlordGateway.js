import { api } from './config';
import * as Client from './client';

/**
 * The landlord's own calls, all against services/portal.
 *
 * There is no second login here and no second token: the portal reads the same `cf_session`
 * cookie the seeker screens use and validates it against the account service, and its rule is
 * `role === 'landlord' AND NOT is_suspended` — the same rule that already gates the browser
 * portal. A landlord's phone therefore gets exactly what their browser gets, or the same 401/403
 * the browser would get.
 *
 * Nothing in this file computes a platform rule. `next_free`, the block verdict and the
 * advertised date all arrive from the portal, because the calendar's chain is one implementation
 * shared by the browser, the phone and the seeker's search (that sameness is P2's acceptance
 * criterion, not a convenience).
 */

export const ready = () => api.ready;
export const origin = () => api.portal;

/** L1's aggregate read: the stat tiles and the attention band, as the portal counts them. */
export const dashboard = () => Client.portal('/api/dashboard');

/** L1 — every building with its unit counts and the dates the calendar derived. */
export const properties = () => Client.portal('/api/properties');

/** L2 — one building and its units. */
export const property = (id) => Client.portal(`/api/properties/${encodeURIComponent(id)}`);

/** L5/M4 — one building's lanes for a month window (`?month=YYYY-MM`, else the service's window). */
export const propertyCalendar = (id, { month } = {}) => (
  Client.portal(`/api/properties/${encodeURIComponent(id)}/availability`, { params: { month } })
);

/** M4 — one unit's month, the same fields and the same maths as the property grid. */
export const unitCalendar = (id, { month } = {}) => (
  Client.portal(`/api/listings/${encodeURIComponent(id)}/availability`, { params: { month } })
);

/** Draw a block. A refusal names the existing block or the applicant standing in the way. */
export const saveBlock = (listingId, { starts_on, ends_on, reason, note }) => (
  Client.post('portal', `/api/listings/${encodeURIComponent(listingId)}/blocks`, {
    starts_on, ends_on, reason, note,
  }, { timeout: 20000 })
);

export const removeBlock = (blockId) => Client.del('portal', `/api/blocks/${encodeURIComponent(blockId)}`);

/** L5's stale strip: publish the date the calendar actually supports. */
export const publishUnit = (listingId) => (
  Client.post('portal', `/api/listings/${encodeURIComponent(listingId)}/availability/publish`, {}, { timeout: 20000 })
);

/** M2 — the landlord's applications, optionally filtered. */
export const applications = ({ status, listing } = {}) => (
  Client.portal('/api/applications', { params: { status, listing } })
);

/**
 * M5 — one unit's own record, including who took it down. `GET /api/listings/:id` answers the
 * whole row, so the price the sheet edits is the price the portal holds, not a stale list value.
 */
export const unit = (id) => Client.portal(`/api/listings/${encodeURIComponent(id)}`);

/** M5's photos count — the number on the row. Choosing a file stays on the web (§"not on the phone"). */
export const photoCount = async (id) => {
  const r = await Client.portal(`/api/listings/${encodeURIComponent(id)}/photos`);
  return (r.photos || []).length;
};

/** Pause a live unit. The portal's own sentence comes back in the body, so nothing is retyped here. */
export const deactivate = (id) => (
  Client.post('portal', `/api/listings/${encodeURIComponent(id)}/deactivate`, {}, { timeout: 20000 })
);

/** Put a paused unit back live — refused by the portal when staff took it down. */
export const reactivate = (id) => (
  Client.post('portal', `/api/listings/${encodeURIComponent(id)}/reactivate`, {}, { timeout: 20000 })
);

/**
 * Change the rent: one field, at the top level of the body.
 *
 * `ListingController.update` merges whatever the phone sends over the stored row, so the app holds
 * no copy of the fourteen fields it is not touching and cannot get any of them out of date. The
 * fields have to sit at the top level, though, because `Validators.listing` reads `payload.listing`
 * *instead of* `payload` whenever that key holds an object — it is written for the web's edit form,
 * which posts all fourteen at once. Wrap the rent in `{ listing: { … } }` and the validator is
 * handed a bare `{rent_zar}`: the portal answers 422 with "A title is required", "City is required"
 * and eight more complaints about fields that are perfectly filled in.
 *
 * `mode: 'full'` is what a JSON PUT defaults to anyway; saying it names the contract being asked for.
 * The body shape is pinned by tools/app-api-check.js, which requires a refused rent to name
 * `rent_zar` and nothing else.
 */
export const changeRent = (id, rent_zar) => (
  Client.put('portal', `/api/listings/${encodeURIComponent(id)}`, { rent_zar, mode: 'full' }, { timeout: 25000 })
);

/** M3 — one application, its unit, and what the calendar says about the day they asked for. */
export const application = (id) => Client.portal(`/api/applications/${encodeURIComponent(id)}`);

/** The rental details the applicant handed over for this unit, or an explicit reason why not. */
export const identity = (id) => Client.portal(`/api/applications/${encodeURIComponent(id)}/identity`);

/** Accept or decline. The portal runs the landlord's own letter and channel choice. */
export const decide = (id, { decision, note }) => (
  Client.put('portal', `/api/applications/${encodeURIComponent(id)}/decision`, { decision, note }, { timeout: 25000 })
);
