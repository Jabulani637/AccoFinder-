'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * WebhookController — the ONLY way money state changes in this service (CONTRACTS §5),
 * and the reason a UI click can never mark anything paid.
 *
 *   POST /api/webhooks/paystack  public URL, authenticated by the gateway itself:
 *                                HMAC-SHA512 over the RAW body vs X-Paystack-Signature.
 *   POST /api/webhooks/stub      dev only, mounted only while StubGateway is active, and
 *                                guarded by X-Internal-Token (§8) — the simulated
 *                                checkout page and the E2E script deliver through it.
 *
 * Both hand the delivery to the same WebhookService.ingest() and both answer 200 for a
 * delivery we simply do not act on. That matters: a non-2xx answer makes Paystack retry
 * for hours, and an event about a transaction that is not ours will never become ours.
 */
class WebhookController {
  constructor({ config, logger, webhook }) {
    this.config = config;
    this.logger = logger.child ? logger.child('webhook-route') : logger;
    this.webhook = webhook;
    this.paystack = this.paystack.bind(this);
    this.stub = this.stub.bind(this);
  }

  /** POST /api/webhooks/paystack */
  async paystack(req, res, next) {
    try {
      const result = await this.webhook.ingest({
        body: req.body,
        rawBody: req.rawBody || req.rawBodyText || JSON.stringify(req.body || {}),
        signature: String(req.get('x-paystack-signature') || ''),
        actor: 'webhook',
      });
      res.json(result);
    } catch (err) {
      if (err && err.code === 'signature_invalid') {
        // Address-free on purpose, twice over. `req.ip` here is the rotating ARR hop rather than the
        // sender (release report F11), so one replay source would spread across a hundred lines; and
        // every field of an *unverified* body is attacker-typed text, which has no business in a log
        // line at all. The refusal and its timestamp are the signal — a signed delivery that fails
        // verification is a secret-rotation problem, and a delivery is traced through the reference
        // inside the verified payload and the ledger row it writes, not through a peer address.
        this.logger.warn('unsigned webhook delivery rejected');
      }
      next(err);
    }
  }

  /** POST /api/webhooks/stub — behind the §8 internal-token guard, stub adapter only. */
  async stub(req, res, next) {
    try {
      if (!this.config.stubGatewayActive()) {
        throw HttpError.forbidden('The live Paystack adapter is active — simulated deliveries are refused');
      }
      const actor = req.internal && req.internal.actor ? req.internal.actor : 'service:stub';
      const result = await this.webhook.ingest({
        body: req.body,
        internalTokenMatches: true,
        // actorFor() appends the `+stub` transport marker; appending it here too wrote
        // "service:peer+stub+stub" into money_history.by_actor.
        actor,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  }
}

module.exports = { WebhookController };
