'use strict';

const HttpError = require('../core/HttpError');
const Profile = require('../models/Profile');
const TenantProfile = require('../models/TenantProfile');

/**
 * ProfileService — a member's own profile, over HTTP and nothing else.
 *
 * The rows live in `account.users` / `account.profiles`, which belong to
 * services/account, so this class holds no SQL: it forwards the visitor's
 * `cf_session` cookie to `GET`/`POST /api/profile` on the identity service, the
 * same transport IdentityClient already uses for `/api/session/validate` and
 * `/api/logout` (CONTRACTS §1).
 *
 * Rules are checked locally through Profile.validate() and re-checked by account,
 * so a bug here cannot write a bad row. An account outage degrades rather than
 * 500s (ARCHITECTURE §9.3): `load()` answers `available: false`, and the page
 * still renders from the session identity with the editor replaced by a notice.
 */
class ProfileService {
  /** @param {{accountClient: import('../core/HttpClient'), logger?: object}} deps */
  constructor({ accountClient, logger }) {
    if (!accountClient) throw new Error('ProfileService needs an accountClient');
    this.account = accountClient;
    this.logger = logger ? logger.child('profile') : null;
  }

  /**
   * @param {object} user the signed-in session user
   * @param {string} cookie the caller's Cookie header, forwarded verbatim
   * @returns {Promise<{available: boolean, profile: Profile|null}>}
   */
  async load(user, cookie = '') {
    if (!user) return { available: false, profile: null };
    try {
      const res = await this.account.get('/api/profile', { cookie });
      if (res.ok && res.body && res.body.user) {
        return { available: true, profile: Profile.fromAccount(res.body) };
      }
      if (this.logger) this.logger.warn(`account refused the profile read (HTTP ${res.status})`);
      return { available: false, profile: null };
    } catch (err) {
      if (this.logger) this.logger.warn('profile read failed, page degrades', { message: err.message });
      return { available: false, profile: null };
    }
  }

  /**
   * @param {{user: object, body: object, cookie?: string}} input
   * @returns {Promise<Profile>} what account now holds, straight from its reply
   */
  async save({ user, body = {}, cookie = '' }) {
    if (!user) throw HttpError.unauthenticated('Log in to edit your profile.');

    const { ok, errors, values } = Profile.validate(body);
    if (!ok) throw new HttpError(400, 'validation_failed', 'Check the highlighted fields.', errors);

    let res;
    try {
      res = await this.account.post('/api/profile', values, {
        cookie,
        headers: { 'x-requested-with': 'fetch' },
      });
    } catch (err) {
      throw this.upstreamError(null, err.message);
    }
    if (!res.ok) throw this.upstreamError(res);

    const profile = Profile.fromAccount(res.body);
    if (!profile) {
      throw new HttpError(502, 'account_bad_response', 'The identity service replied without a profile.');
    }
    if (this.logger) this.logger.info(`profile saved user_id=${profile.id}`);
    return profile;
  }

  /**
   * The rental application details, from account's own table. Same transport and
   * the same degradation rule as load(): an identity outage costs the form, not
   * the page.
   *
   * @returns {Promise<{available: boolean, tenant: TenantProfile|null}>}
   */
  async tenant(user, cookie = '') {
    if (!user) return { available: false, tenant: null };
    try {
      const res = await this.account.get('/api/tenant-profile', { cookie });
      if (res.ok && res.body && res.body.tenant) {
        return { available: true, tenant: TenantProfile.fromAccount(res.body) };
      }
      if (this.logger) this.logger.warn(`account refused the identity read (HTTP ${res.status})`);
      return { available: false, tenant: null };
    } catch (err) {
      if (this.logger) this.logger.warn('identity read failed, page degrades', { message: err.message });
      return { available: false, tenant: null };
    }
  }

  /**
   * The apply gate: can a landlord assess this member today?
   *
   * The rule itself is account's (`TenantProfileService::REQUIRED`) — the same list
   * that fills the readiness meter on the profile page — so the meter and the gate
   * cannot drift apart. `ready` is only true when account says nothing is missing.
   *
   * An outage answers `available: false` — "cannot tell", which is not the same as
   * "go ahead": the apply that follows reaches share(), which speaks to this same
   * service and answers 502 there. No application is ever filed against a profile
   * nobody could read.
   *
   * @returns {Promise<{available: boolean, ready: boolean, percent: number, missing: string[], missingLabels: string[], defaults: object|null}>}
   */
  async gate(user, cookie = '') {
    const { available, tenant } = await this.tenant(user, cookie);
    if (!available || !tenant) {
      return { available: false, ready: false, percent: 0, missing: [], missingLabels: [], defaults: null };
    }
    return {
      available: true,
      ready: tenant.missing.length === 0,
      percent: tenant.percent,
      missing: tenant.missing,
      missingLabels: tenant.missingLabels,
      // The apply form is the profile's own record in landlord words, so it starts filled.
      // These four are named one by one on purpose: `tenant` also holds the masked ID
      // number and bank account, and neither belongs in a form that posts to a listing.
      defaults: {
        first_name: tenant.first_name,
        occupants: tenant.occupants || 1,
        monthly_income: tenant.monthly_income,
        employment: [tenant.occupation, tenant.employer_name && `at ${tenant.employer_name}`]
          .filter(Boolean).join(' ').trim(),
      },
    };
  }

  /**
   * @param {{user: object, body: object, cookie?: string}} input
   * @returns {Promise<TenantProfile>}
   */
  async saveTenant({ user, body = {}, cookie = '' }) {
    if (!user) throw HttpError.unauthenticated('Log in to edit your details.');

    const { ok, errors, payload } = TenantProfile.validate(body);
    if (!ok) throw new HttpError(400, 'validation_failed', 'Check the highlighted fields.', errors);

    let res;
    try {
      res = await this.account.post('/api/tenant-profile', payload, {
        cookie,
        headers: { 'x-requested-with': 'fetch' },
      });
    } catch (err) {
      throw this.upstreamError(null, err.message);
    }
    if (!res.ok) throw this.upstreamError(res);

    const tenant = TenantProfile.fromAccount(res.body);
    if (!tenant) {
      throw new HttpError(502, 'account_bad_response', 'The identity service replied without a profile.');
    }
    if (this.logger) this.logger.info(`tenant identity saved user_id=${user.id}`);
    return tenant;
  }

  /**
   * The consent act. Applying to a listing is what authorises account to freeze a
   * copy of the seeker's details for that one landlord; account answers with an
   * opaque token that goes on `applications.application.disclosure_token` and
   * nowhere else — it is a grant, so it is never rendered or linked.
   *
   * A failure is not swallowed: an application the landlord cannot assess is not an
   * application, so the caller must not file one.
   *
   * @returns {Promise<string>} the share token
   */
  async share({ user, listingId, landlordUserId, cookie = '' }) {
    if (!user) throw HttpError.unauthenticated('Log in before you apply.');

    let res;
    try {
      res = await this.account.post('/api/tenant-profile/share', {
        listing_id: Number(listingId), landlord_user_id: Number(landlordUserId),
      }, { cookie, headers: { 'x-requested-with': 'fetch' } });
    } catch (err) {
      throw this.upstreamError(null, err.message);
    }
    if (!res.ok) throw this.upstreamError(res);

    const token = res.body && typeof res.body.token === 'string' ? res.body.token : '';
    if (!/^[0-9a-f]{32,}$/.test(token)) {
      throw new HttpError(502, 'account_bad_response', 'The identity service replied without a share token.');
    }
    if (this.logger) this.logger.info(`identity shared with landlord=${landlordUserId} listing=${listingId}`);
    return token;
  }

  /**
   * Account's refusal, translated into what the form can print: 400 with the
   * per-field map at `details` (the shape public/js/cf.js shows inline), 401 so
   * the browser is sent to sign in, and everything upstream-shaped as 502.
   * @param {{status: number, body: any}|null} res
   */
  upstreamError(res, transportMessage = '') {
    const envelope = res && res.body && res.body.error ? res.body.error : {};
    const status = res ? res.status : 0;
    const fields = envelope.details && envelope.details.fields ? envelope.details.fields : null;

    if (status === 401) return HttpError.unauthenticated('Your session has ended — sign in again.');
    if (fields) return new HttpError(400, 'validation_failed', envelope.message || 'Check the highlighted fields.', fields);
    if (status === 403) return HttpError.forbidden(envelope.message || 'Your account cannot edit this profile.', envelope.code || 'forbidden');
    if (status >= 400 && status < 500 && envelope.message) {
      return new HttpError(status, envelope.code || 'bad_request', envelope.message);
    }

    if (this.logger) {
      this.logger.warn('profile write failed upstream', { status, detail: transportMessage || envelope.message || '' });
    }
    return new HttpError(502, 'account_unavailable', 'Your profile could not be saved — the identity service is not answering. Try again in a moment.');
  }
}

module.exports = ProfileService;
