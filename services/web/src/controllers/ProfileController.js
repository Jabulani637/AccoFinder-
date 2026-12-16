'use strict';

const Controller = require('./Controller');
const HttpError = require('../core/HttpError');
const Profile = require('../models/Profile');
const TenantProfile = require('../models/TenantProfile');
const RoleGate = require('../middleware/RoleGate');

/**
 * ProfileController — "my profile" (www.accofinder.test/profile).
 *
 * Three spellings of the same page, matching the rest of the service:
 *  - `index`     GET  /profile       the card + the edit form
 *  - `updateApi` POST /api/profile   fetch() save, per-field errors as JSON
 *  - `updateForm` POST /profile      the no-JavaScript fallback: real <form>, redirect + flash
 *
 * The data is account's, so every read and write goes through ProfileService over
 * HTTP with the visitor's cookie. When account cannot be reached the card still
 * renders from the session identity and `editable` drops the form, because a
 * blind form submit would post empty about/city and wipe what is really there.
 */
class ProfileController extends Controller {
  /** @param {{profileService, applicationService?, config, logger, template, sessionAuth}} deps */
  constructor(deps) {
    super(deps);
    this.profiles = deps.profileService;
    this.applications = deps.applicationService || null;
  }

  async index(req, res) {
    const user = RoleGate.requireUser(req.user);
    const cookie = this.cookieHeader(req);
    const searchQuery = String(req.query.q || '').trim();
    const [{ available, profile }, identity, all] = await Promise.all([
      this.profiles.load(user, cookie),
      this.profiles.tenant(user, cookie),
      this.listApplications(user),
    ]);

    return this.renderProfile(req, res, {
      profile: profile || ProfileController.fromSession(user),
      values: profile ? profile.formValues() : null,
      editable: available,
      tenant: identity.tenant,
      identityEditable: identity.available,
      applications: ProfileController.matchApplications(all, searchQuery),
      searchQuery,
    });
  }

  /**
   * 15-account.png puts a "Search by place or number" box above the history rows. It filters
   * the rows already on this page — the title, the city, the number — so the box is a GET on
   * /profile and works with scripting off. It is not a search of the listings: that is /search.
   */
  static matchApplications(applications, query) {
    const needle = String(query || '').trim().toLowerCase();
    if (!needle) return applications;
    return applications.filter((app) => {
      const hay = [
        app.listingTitle,
        app.listing && app.listing.city,
        app.id,
        `#${app.id}`,
      ].filter((v) => v !== undefined && v !== null).join(' ').toLowerCase();
      return hay.includes(needle);
    });
  }

  /** One set of locals for the page, whether it is a fresh GET or a rejected POST. */
  renderProfile(req, res, { profile, values, editable, tenant, identityEditable, applications, errors = null, searchQuery = '' }) {
    return this.render(req, res, 'profile', {
      title: 'Account — AccoFinder',
      description: 'Who you are, what a landlord needs to see, and the places you have applied for.',
      activeNav: 'profile',
      profile,
      values,
      editable,
      sections: TenantProfile.sections(),
      tenant,
      refereeRows: TenantProfile.refereeRows,
      refereeFields: TenantProfile.refereeFields,
      identityEditable,
      applications,
      searchQuery,
      errors: errors || {},
      scripts: ['profile.js', 'tenant-profile.js'],
    });
  }

  listApplications(user) {
    if (!this.applications) return Promise.resolve([]);
    return this.applications.listForUser(user.id).catch(() => []);
  }

  /** GET /api/profile — the same record as JSON, for the settings panel and other portals. */
  async showApi(req, res) {
    const user = RoleGate.requireUser(req.user);
    const { available, profile } = await this.profiles.load(user, this.cookieHeader(req));
    if (!available || !profile) throw new HttpError(503, 'identity_unavailable', 'The identity service is not answering right now.');
    return this.json(res, profile.toJSON());
  }

  /** POST /api/profile — public/js/profile.js. */
  async updateApi(req, res) {
    const user = RoleGate.requireUser(req.user);
    const profile = await this.profiles.save({ user, body: req.body || {}, cookie: this.cookieHeader(req) });
    return this.json(res, { ok: true, ...profile.toJSON() });
  }

  /** POST /profile — the <form> fallback when fetch() is unavailable. */
  async updateForm(req, res) {
    const user = req.user;
    try {
      await this.profiles.save({ user, body: req.body || {}, cookie: this.cookieHeader(req) });
      req.flash('success', 'Profile saved.');
    } catch (err) {
      if (!(err instanceof HttpError) || (err.status !== 400 && err.status !== 403 && err.status !== 502)) throw err;
      req.flash('error', err.details ? Object.values(err.details).join(' ') : err.message);
    }
    return res.redirect('/profile');
  }

  /** GET /api/tenant-profile — the same record as JSON. */
  async showTenantApi(req, res) {
    const user = RoleGate.requireUser(req.user);
    const { available, tenant } = await this.profiles.tenant(user, this.cookieHeader(req));
    if (!available || !tenant) throw new HttpError(503, 'identity_unavailable', 'The identity service is not answering right now.');
    return this.json(res, tenant.toJSON());
  }

  /** POST /api/tenant-profile — public/js/tenant-profile.js. */
  async updateTenantApi(req, res) {
    const user = RoleGate.requireUser(req.user);
    const tenant = await this.profiles.saveTenant({ user, body: req.body || {}, cookie: this.cookieHeader(req) });
    return this.json(res, { ok: true, ...tenant.toJSON() });
  }

  /** POST /tenant-profile — the <form> fallback when fetch() is unavailable. */
  async updateTenantForm(req, res) {
    const user = req.user;
    const body = req.body || {};
    try {
      await this.profiles.saveTenant({ user, body, cookie: this.cookieHeader(req) });
      req.flash('success', 'Your details are saved. Accommodation Providers see them when you apply.');
      return res.redirect('/profile');
    } catch (err) {
      const fieldErrors = err instanceof HttpError && err.status === 400 && err.details ? err.details : null;
      if (!fieldErrors) {
        if (!(err instanceof HttpError) || (err.status !== 403 && err.status !== 502)) throw err;
        req.flash('error', err.message);
        return res.redirect('/profile');
      }

      // Re-render with what was typed: 31 fields is too many to retype over one typo.
      const { available, profile } = await this.profiles.load(user, this.cookieHeader(req));
      return this.renderProfile(req, res, {
        profile: profile || ProfileController.fromSession(user),
        values: profile ? profile.formValues() : null,
        editable: available,
        tenant: TenantProfile.fromBody(body),
        identityEditable: true,
        applications: await this.listApplications(user),
        errors: fieldErrors,
      });
    }
  }

  /**
   * The card without account: everything the session already carries
   * (`GET /api/session/validate` per CONTRACTS §1), so an identity outage costs
   * the editable fields, not the page.
   */
  static fromSession(user) {
    return new Profile({
      user: {
        id: user.id,
        email: user.email,
        full_name: user.fullName,
        role: user.role,
        is_verified: user.isVerified,
        is_suspended: user.isSuspended,
        avatar_seed: user.avatarSeed,
      },
    });
  }
}

module.exports = ProfileController;
