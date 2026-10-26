import { api } from './config';

/**
 * One fetch wrapper for both services.
 *
 * Two rules come from the backend's own contract and are not negotiable here:
 * - every request carries `X-Requested-With: fetch`, because the mutating endpoints
 *   treat that header as the CSRF check alongside the SameSite=Lax cookie (the PHP
 *   service rejects anything but that exact value);
 * - the session is the `cf_session` cookie the identity service sets. React Native's
 *   fetch keeps cookies in the platform jar (OkHttp / NSURLSession), so a login on
 *   :8001 is readable by :3021 on the same host. Nothing is stored, parsed or
 *   replayed by this app, which is what keeps the HttpOnly flag meaningful.
 */

export class ApiError extends Error {
  constructor(status, code, message, envelope) {
    super(message || code || `Request failed (${status})`);
    this.name = 'ApiError';
    this.status = status;
    this.code = code || 'unknown';
    const source = envelope && typeof envelope === 'object' ? envelope : {};
    this.details = source.details || null;
    this.fields = source.fields || null;
    // The identity service spells a refusal's way forward in the envelope: retry_after is
    // the seconds left on its own clock and next_step the door (verify, wait). Screens that
    // guess either of these tell the member something the server did not say.
    this.retryAfter = Math.max(0, Number(source.retry_after) || 0);
    this.nextStep = source.next_step || null;
  }

  get isAuth() {
    return this.status === 401 || this.code === 'unauthenticated';
  }

  get isForbidden() {
    return this.status === 403;
  }

  /**
   * field => message, for the forms that paint errors next to their inputs.
   * The two services spell the same thing differently: the Node web service puts the
   * per-field map in `error.details`, the PHP identity service in `error.fields`.
   */
  get fieldErrors() {
    const source = [this.details, this.fields].find((candidate) => candidate && typeof candidate === 'object');
    if (!source) return {};
    const out = {};
    for (const [key, value] of Object.entries(source)) {
      if (typeof value === 'string') out[key] = value;
      else if (Array.isArray(value) && typeof value[0] === 'string') out[key] = value[0];
    }
    return out;
  }
}

function query(params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params || {})) {
    if (value === undefined || value === null || value === '') continue;
    search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `?${qs}` : '';
}

async function request(base, path, { method = 'GET', params, body, timeout = 12000 } = {}) {
  if (!api.ready) {
    throw new ApiError(0, 'no_host', 'This phone does not know where the server is yet.');
  }
  const url = `${base}${path}${query(params)}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let response;
  try {
    response = await fetch(url, {
      method,
      headers: {
        Accept: 'application/json',
        'X-Requested-With': 'fetch',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal,
      credentials: 'include',
    });
  } catch (err) {
    const why = err && err.name === 'AbortError' ? 'took too long' : 'refused the connection';
    throw new ApiError(0, 'network', `The server at ${base} ${why}.`);
  } finally {
    clearTimeout(timer);
  }

  const text = await response.text();
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  if (!response.ok) {
    const envelope = (payload && payload.error) || {};
    throw new ApiError(response.status, envelope.code, envelope.message || text.slice(0, 160), envelope);
  }
  return payload;
}

/**
 * The one thing a request needs before anything else: which service to dial.
 *
 * The three origins are read here, at call time, because `api.host` can change between a
 * screen mounting and its button being pressed (the Diagnostics screen writes a new address
 * into the running app). A mutation names its service by key for the same reason — the URL
 * is built from the live origin, never from a value captured earlier.
 */
function origin(service) {
  if (service === 'web') return api.web;
  if (service === 'account') return api.account;
  if (service === 'portal') return api.portal;
  throw new ApiError(0, 'no_service', `The app only talks to web, account and portal, not "${service}".`);
}

export const web = (path, options) => request(origin('web'), path, options);
export const account = (path, options) => request(origin('account'), path, options);
/** The landlord interfaces run on services/portal — same cookie, same rules, different port. */
export const portal = (path, options) => request(origin('portal'), path, options);
export const post = (service, path, body, options) => request(origin(service), path, { ...options, method: 'POST', body });
export const put = (service, path, body, options) => request(origin(service), path, { ...options, method: 'PUT', body });
export const del = (service, path, options) => request(origin(service), path, { ...options, method: 'DELETE' });

/**
 * A phone cannot follow the site's signed-out redirect, so the app asks the identity
 * service directly: 401 is the normal answer for a guest, not an error to surface.
 */
export const currentUser = () => account('/api/me').then((r) => r.user).catch((err) => {
  if (err.isAuth) return null;
  throw err;
});

export const listings = (params) => web('/api/listings', { params });
export const listing = (id) => web(`/api/listings/${encodeURIComponent(id)}`);
export const taxonomy = () => web('/api/taxonomy');
export const notifications = () => web('/api/notifications');
export const applications = () => web('/api/applications');
export const tenantProfile = () => web('/api/tenant-profile');
export const profile = () => web('/api/profile');

export const applyTo = (id, body) => post('web', `/api/listings/${encodeURIComponent(id)}/apply`, body, { timeout: 20000 });
/** The shortlist's real destination: one body, up to 20 listing ids (ApplicationService.MAX_BULK). */
export const bulkApply = (body) => post('web', '/api/listings/bulk-apply', body, { timeout: 40000 });
export const withdraw = (id) => post('web', `/api/applications/${encodeURIComponent(id)}/withdraw`, {});
export const markNotificationsRead = () => post('web', '/api/notifications/read', {});

export const login = (body) => post('account', '/api/login', body);
export const register = (body) => post('account', '/api/register', body);
export const verifyCode = (body) => post('account', '/api/verify', body);
export const resendCode = (body) => post('account', '/api/verify/resend', body);
export const logout = () => post('account', '/api/logout', {});
/** The identity service answers the same way for an unknown address, so this is safe to call. */
export const forgotPassword = (body) => post('account', '/api/password/forgot', body);
