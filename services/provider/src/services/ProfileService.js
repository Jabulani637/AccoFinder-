'use strict';
const { Validators } = require('../core/Validators');
const { HttpError } = require('../core/HttpError');

/**
 * ProfileService — the provider's own business profile (maintenance.provider_profile)
 * and the directory view of everybody's.
 *
 * Ownership rules (docs/CONTRACTS.md §4, docs/ARCHITECTURE.md §3):
 *  - the provider edits business_name / trades / service_areas / bio / phone_public / available
 *  - `verification` is staff-owned (services/staff POST /api/providers/:id/verify) —
 *    no route in this service can set it, which is why save() never lists that column
 *
 * Display names for other providers come from the account service over HTTP
 * (IdentityClient), never from a JOIN on `account`.
 */
class ProfileService {
  constructor({ profiles, directory, identity, logger }) {
    this.profiles = profiles;
    this.directory = directory;
    this.identity = identity;
    this.logger = logger;
  }

  /** IdentityClient hands back string BIGINT ids; pg wants numbers for = bigint. */
  static toId(user) {
    const id = Number.parseInt(String(user && user.id), 10);
    if (!Number.isFinite(id)) throw HttpError.unauthenticated('Sign in again to continue');
    return id;
  }

  /** Trade picker: every service_category row, flagged with what I already picked. */
  async tradeOptions(userId) {
    const [categories, profile] = await Promise.all([
      this.profiles.categories(),
      this.profiles.find(userId),
    ]);
    const picked = new Set(((profile && profile.trades) || []).map(Number));
    return categories.map((c) => ({ ...c, selected: picked.has(Number(c.id)) }));
  }

  /** Dashboard payload: profile + verification pill + job counters + CTA flags. */
  async summary(user) {
    const id = ProfileService.toId(user);
    const [profile, stats, categories] = await Promise.all([
      this.profiles.find(id),
      this.profiles.stats(id),
      this.profiles.categories(),
    ]);
    const byId = new Map(categories.map((c) => [Number(c.id), c]));
    const trades = ((profile && profile.trades) || []).map(Number);
    const business = String((profile && profile.business_name) || '').trim();
    const areas = (profile && profile.service_areas) || [];
    return {
      profile,
      stats: stats || {
        open_jobs: 0, active_jobs: 0, awaiting_confirm: 0, confirmed_jobs: 0,
        rated_jobs: 0, avg_rating: null, all_jobs: 0,
      },
      verification: (profile && profile.verification) || 'unverified',
      trades,
      tradeNames: trades.map((t) => (byId.get(t) || {}).name || `#${t}`),
      // "Complete your profile" CTA (spec: business_name empty or trades = []).
      needsSetup: business === '' || trades.length === 0,
      // Being visible in the directory is exactly what PUT /api/mine/profile enforces.
      discoverable: business.length >= 3 && trades.length >= 1 && areas.length >= 1,
    };
  }

  /** GET /profile + GET /api/mine/profile. */
  async view(user) {
    const id = ProfileService.toId(user);
    const [profile, trades] = await Promise.all([
      this.profiles.find(id),
      this.tradeOptions(id),
    ]);
    if (!profile) throw HttpError.notFound('Provider profile not created yet');
    return { profile, trades };
  }

  /**
   * PUT /api/mine/profile — validated then written. On a validation failure nothing is
   * touched and the per-field errors go back as 422 validation_failed.
   */
  async update(user, input) {
    const id = ProfileService.toId(user);
    const categories = await this.profiles.categories();
    const { values, errors } = Validators.profile(input || {}, categories);
    if (Object.keys(errors).length > 0) {
      throw HttpError.validation('Check the highlighted fields', errors);
    }
    const profile = await this.profiles.save(id, values);
    if (!profile) throw HttpError.notFound('Provider profile not created yet');
    this.logger.info(`profile saved provider=${id} trades=${values.trades.length} areas=${values.service_areas.length}`);
    return { profile };
  }

  /** PUT /api/mine/availability — the "available for work" tick. */
  async setAvailability(user, input) {
    const id = ProfileService.toId(user);
    const { values } = Validators.availability(input || {});
    const profile = await this.profiles.setAvailability(id, values.available);
    if (!profile) throw HttpError.notFound('Provider profile not created yet');
    return { profile, available: profile.available === true };
  }

  /**
   * GET /directory + GET /api/directory — the ranked provider list, my own row
   * highlighted, and my position among the filtered peers.
   */
  async browse(user, query = {}) {
    const id = ProfileService.toId(user);
    const tradeId = Validators.positiveId(query.trade);
    const area = String(query.area || '').trim().slice(0, 60) || null;

    const [rows, me, totals, areas, categories] = await Promise.all([
      this.directory.search({ tradeId, area }),
      this.directory.rowFor({ userId: id, tradeId, area }),
      this.directory.totals(),
      this.directory.areas(),
      this.profiles.categories(),
    ]);

    const cards = await this.identity.users(rows.map((r) => r.user_id).concat(me ? [me.user_id] : []));
    const decorate = (row) => (row ? {
      ...row,
      display_name: this.identity.displayName(cards.get(String(row.user_id)), row.user_id),
      is_me: String(row.user_id) === String(id),
    } : null);

    return {
      rows: rows.map(decorate),
      me: decorate(me),
      totals,
      filters: { trade: tradeId || null, area },
      options: { areas, categories },
    };
  }
}

module.exports = { ProfileService };
