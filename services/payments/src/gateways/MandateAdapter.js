'use strict';

/**
 * MandateAdapter — the seam for the second money rail: DebiCheck direct debit through Stitch.
 *
 * It is a separate interface from `GatewayAdapter` on purpose. Checkout (Paystack) takes money a guest
 * pushes at the moment they pay; a mandate takes money a guest authorised their own bank to release on a
 * date the platform chooses. The consent is different, the transport is different (collections travel as a
 * batch file over SFTP, because there is no single-collection API), and settlement is different — which is
 * exactly why `collect='mandate'` cannot be switched on with no provider wired: see RentService.setCollect.
 *
 * What this seam holds today is the one call that has to exist before a mandate row can mean anything:
 *
 *   createMandate()  ask the provider to invite the guest to authorise, and come back with the
 *                    consent reference, our mandate reference, and the URL their bank sends them to.
 *
 * The rest of the rail — handing the batch file over, reading the bank's results back as consent/collection
 * signals, and `clientDisbursementCreate` for paying a host out — is the provider's own surface and belongs
 * to the Stitch adapter; it is not declared here as a guess at endpoints that have not been built yet.
 *
 * Nothing in this file touches the database, and no service outside these classes builds a provider URL.
 */
class MandateAdapter {
  constructor({ config, logger } = {}) {
    if (new.target === MandateAdapter) {
      throw new Error('MandateAdapter is an interface — use StubMandateAdapter or the Stitch adapter');
    }
    this.config = config;
    this.logger = logger;
  }

  /** 'stitch' | 'stub' — stored as mandate.provider and mandate_collection.provider. */
  get name() {
    throw new Error('MandateAdapter.name must be implemented');
  }

  /** True only when a real bank can be asked for real money. */
  get isLive() {
    return false;
  }

  /**
   * @param {{mandate:object, lease:object, amountCents:number, returnUrl:string}} request
   * @returns {Promise<{consent_ref:string, mandate_ref:string, authentication_url:?string, status:string, raw?:object}>}
   *   `status` is the adapter's own word for where the consent stands
   *   (`authenticating` while the guest still has to approve in their banking app).
   */
  async createMandate() { // eslint-disable-line no-unused-vars
    throw new Error(`${this.name}: createMandate not implemented`);
  }

  /** For /api/ready: the rail being configured is not the rail being reachable. */
  async availability() {
    return { name: this.name, live: this.isLive, reachable: true, detail: null };
  }

  /**
   * Composition-root helper: the rail exists when the environment says it does, and only then.
   * @param {{config:Config, logger?:object}} deps
   * @returns {MandateAdapter|null} null means direct debit is switched off.
   */
  static create({ config, logger } = {}) {
    const mode = config.resolveMandateProvider();
    if (mode === 'none') return null;
    /* eslint-disable global-require */
    if (mode === 'stitch') {
      try {
        const { StitchAdapter } = require('./StitchAdapter');
        return new StitchAdapter({ config, logger });
      } catch (err) {
        // CF_DEBICHECK_PROVIDER=stitch with keys set, but the adapter is not in this build. Saying so and
        // running with the rail off beats booting a money service that cannot take a consent — and it is
        // louder than silently pretending to be a stub.
        if (logger && logger.error) {
          logger.error(`debit-order rail OFF: CF_DEBICHECK_PROVIDER=stitch but the adapter did not load (${err.message})`);
        }
        return null;
      }
    }
    const { StubMandateAdapter } = require('./StubMandateAdapter');
    return new StubMandateAdapter({ config, logger });
    /* eslint-enable global-require */
  }
}

module.exports = { MandateAdapter };
