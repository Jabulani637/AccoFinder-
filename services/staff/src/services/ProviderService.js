'use strict';
const { HttpError } = require('../core/HttpError');
const { IdentityClient } = require('../core/IdentityClient');

/**
 * ProviderService — the provider-approval queue (docs/CONTRACTS.md §8.2).
 *
 * This is the one staff workflow that is 100% API-only today: the provider service
 * owns maintenance.provider_profile and exposes the review surface, so this portal
 * holds no SQL against `maintenance.*` at all. Reads:
 *
 *   GET  /internal/providers?trade=&area=&q=
 *   GET  /internal/provider-profiles/:user_id
 *   POST /internal/provider-profiles/:user_id/verification {state, by_staff, note}
 *
 * Display names are filled in from the identity service (GET /api/users/:id), because
 * the provider rows only carry a user id — provider "accounts" are never copied here.
 * Each decision is mirrored into staff.user_admin_log so /audit shows the whole
 * back-office story in one feed.
 */
class ProviderService {
  constructor({ providers, identity, adminLog, logger, notify = null, config = null }) {
    this.providers = providers;
    this.identity = identity;
    this.adminLog = adminLog;
    this.logger = logger;
    this.notify = notify;
    this.config = config;
  }

  static STATES = ['all', 'pending', 'verified', 'unverified', 'suspended'];
  static DECISIONS = {
    approve: 'verified',
    suspend: 'suspended',
    reset: 'unverified',
    pending: 'pending',
  };

  normalise({ verification, trade, area, q } = {}) {
    const state = String(verification || 'all').toLowerCase();
    return {
      verification: ProviderService.STATES.includes(state) ? state : 'all',
      trade: String(trade || '').trim().slice(0, 60),
      area: String(area || '').trim().slice(0, 60),
      q: String(q || '').trim().slice(0, 120),
    };
  }

  /** GET /providers — the approval queue, oldest profile first. */
  async queue(params = {}) {
    const opts = this.normalise(params);
    const out = await this.providers.providers(opts);
    const cards = await this.identity.users(out.providers.map((row) => row.user_id));
    const rows = out.providers.map((row) => this.decorate(row, cards));
    // FIFO: the longest-waiting provider is reviewed first.
    rows.sort((a, b) => new Date(a.created_at || 0) - new Date(b.created_at || 0));
    return { ...opts, rows, totals: out.totals, source: out.source };
  }

  decorate(row, cards) {
    const card = cards ? cards.get(String(row.user_id || '')) : null;
    return {
      ...row,
      display_name: row.business_name || row.display_name || IdentityClient.displayName(card, row.user_id),
      user_name: IdentityClient.displayName(card, row.user_id),
      user_email: card && card.email ? card.email : '',
      trade_labels: row.trade_names.length ? row.trade_names : row.trades,
      account_verified: card ? card.is_verified : null,
      account_suspended: card ? card.is_suspended : null,
    };
  }

  async detail(userId) {
    const row = await this.providers.profile(userId);
    if (!row) throw HttpError.notFound('provider profile');
    const cards = await this.identity.users([row.user_id]);
    const history = await this.adminLog.forTarget(row.user_id, 15).catch(() => []);
    return {
      provider: this.decorate(row, cards),
      history,
      source: 'provider-api',
    };
  }

  /**
   * The staff decision. state ∈ verified | suspended | unverified | pending (§5).
   * @returns {Promise<object>} what the provider service now says about the profile
   */
  async decide({ admin, userId, decision = 'approve', state = '', note = '', reason = '' }) {
    const target = String(userId || '').trim();
    if (!/^\d+$/.test(target)) throw HttpError.badRequest('bad_user_id', 'Provider user id must be numeric');

    const wanted = state || ProviderService.DECISIONS[String(decision).toLowerCase()];
    if (!ProviderService.STATES.slice(1).includes(wanted)) {
      throw HttpError.badRequest('bad_state', `state must be one of ${ProviderService.STATES.slice(1).join(', ')}`);
    }
    if (wanted === 'verified' && !String(note || reason || '').trim()) {
      throw HttpError.badRequest('note_required', 'Record what was checked before approving a provider');
    }

    const adminId = admin && admin.id ? Number(admin.id) : 0;
    const comment = String(note || reason || '').slice(0, 500);
    const action = `provider_${wanted}`;

    let result;
    try {
      result = await this.providers.setVerification(target, { state: wanted, byStaff: adminId, note: comment });
    } catch (err) {
      await this.log({ adminId, target, action, ok: false, detail: `${err.code || err.status || 'error'}: ${err.message}` });
      throw err;
    }

    await this.log({ adminId, target, action, ok: true, detail: comment ? `note=${comment}` : '' });
    this.logger.info(`provider_decision ${wanted} user=${target} by=${adminId}`);

    // §6: the provider hears the verdict from the engine, on their own job desk.
    const notice = this.notify && await this.notify.send(wanted === 'verified'
      ? { recipient: target, kind: 'provider.verified', link: `${this.config.maintUrl}/dashboard` }
      : {
        recipient: target,
        kind: 'generic',
        title: `Your provider profile is now "${wanted}"`,
        body: comment || 'A staff member updated your provider verification state.',
        link: `${this.config.maintUrl}/profile`,
      });

    const cards = await this.identity.users([target]);
    return {
      ok: true,
      target_id: target,
      action,
      state: result.provider ? result.provider.verification : wanted,
      provider: result.provider ? this.decorate(result.provider, cards) : null,
      source: result.source,
      notified: !!(notice && notice.ok),
      message: `${IdentityClient.displayName(cards.get(target), target)} marked ${wanted}`,
    };
  }

  async log({ adminId, target, action, ok, detail }) {
    try {
      await this.adminLog.record({ adminId, targetId: target, action, detail, ok });
    } catch (err) {
      this.logger.error(`user_admin_log write failed action=${action} target=${target}: ${err.message}`);
    }
  }
}

module.exports = { ProviderService };
