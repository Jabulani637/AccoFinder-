'use strict';
const { MandateAdapter } = require('./MandateAdapter');

/**
 * StubMandateAdapter — the local stand-in for the DebiCheck rail, active only when
 * `CF_DEBICHECK_PROVIDER=stub` is set explicitly (Config.resolveMandateProvider has no dev default).
 *
 * What it simulates is the provider's side of a consent, and nothing else:
 *
 *   1. createMandate() hands back a consent reference and a mandate reference of its own making, and leaves
 *      the mandate `authenticating` — the state a real one sits in until the guest approves in their own
 *      banking app. It cannot return `active`, because a stub that could grant a debit order would be a
 *      code path to an unfaked one.
 *   2. The grant is not this file's job. In dev it comes through the stub-only internal door
 *      (`POST /internal/rent/mandates/:id/grant`), which calls `RentService.grantMandate` — the same method
 *      the real provider's webhook will call in production. So the flow a developer exercises here is the
 *      flow the live rail will follow, not a shortcut around it.
 *
 * There is no network here and no database: an adapter may only answer for the provider.
 */
class StubMandateAdapter extends MandateAdapter {
  constructor({ config, logger } = {}) {
    super({ config, logger });
    this.grants = 0;
  }

  get name() { return 'stub'; }

  /** Nothing here can move money — /api/ready and the billing page say so. */
  get isLive() { return false; }

  /**
   * A deterministic consent, derived from the mandate row: the same mandate asked twice gets the same
   * references, so a dev can re-run a script and still find the row they authorised.
   */
  async createMandate({ mandate, lease, amountCents }) {
    const mandateId = mandate && mandate.id ? Number(mandate.id) : 0;
    const consentRef = `consent_stub_${mandateId}`;
    return {
      consent_ref: consentRef,
      mandate_ref: `MDSTUB${mandateId}`,
      authentication_url: null,
      status: 'authenticating',
      raw: {
        stub: true,
        lease_id: lease && lease.id ? Number(lease.id) : null,
        amount_cents: Number(amountCents) || 0,
        grant_door: `/internal/rent/mandates/${mandateId}/grant`,
        note: 'Dev stand-in: no bank has been asked. Grant it through the stub door to schedule collections.',
      },
    };
  }

  async availability() {
    return {
      name: this.name, live: false, reachable: true,
      detail: 'DebiCheck rail is a local stub — consents are simulated and no batch file is delivered.',
    };
  }
}

module.exports = { StubMandateAdapter };
