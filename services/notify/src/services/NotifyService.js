'use strict';
const { NotifyRequest } = require('../models/NotifyRequest');
const { Templates } = require('../models/Templates');
const { Quota } = require('../models/Quota');
const { DeliveryPolicy } = require('../models/DeliveryPolicy');
const { Preferences } = require('../models/Preferences');
const { ChannelMessage } = require('../transports/Transport');
const { HttpError } = require('../core/HttpError');
const { Validators } = require('../core/Validators');

/**
 * NotifyService — the engine every other AccoFinder service calls instead of sending
 * mail itself (docs/CONTRACTS.md §4 `POST /api/notify` + §6, Phase 5 brief §5).
 *
 * One trigger = TWO transactions, deliberately:
 *
 *   txn 1  notification row + one delivery row per requested channel +
 *          `notification.raised` in the outbox — COMMIT.
 *   dispatch  email/SMS through TransportRegistry, with NO transaction open
 *             (in-app needs no dispatch — storing it IS delivering it, §5).
 *   txn 2  delivery status flips + usage_log rows for accepted premium sends +
 *          `notification.delivered` events — COMMIT.
 *
 * Why the split: a notification the landlord can already see in the bell must not
 * vanish because an SMTP relay timed out (docs/ARCHITECTURE.md §9.1 "degrade, never
 * cascade"), and holding a DB transaction open across an external call would pin a
 * pool connection for the whole timeout. A crash between the two commits leaves
 * honest `queued` rows — visible in the outbox as never delivered, not silent.
 *
 * The gate runs BEFORE txn 1, as four checks resolved into one
 * `DeliveryPolicy` (models/DeliveryPolicy.js): the kind's channel policy, the
 * OWNER's entitlement (premium?), the RECIPIENT's preferences (opt-out?), and the
 * plan's monthly allowance measured against `usage_log`. A refused channel still
 * produces a full audit trail: an in-app row plus `skipped` rows carrying the reason,
 * exactly as the contract prescribes.
 */
class NotifyService {
  constructor({ db, config, logger, notifications, usage, events, contacts, preferences, entitlementService, transports }) {
    this.db = db;
    this.config = config;
    this.logger = logger;
    this.notifications = notifications;
    this.usage = usage;
    this.events = events;
    this.contacts = contacts;
    this.preferences = preferences;
    this.entitlements = entitlementService;
    this.transports = transports;
    this.counters = { triggered: 0, premium_sent: 0, premium_skipped: 0, premium_failed: 0 };
  }

  /** Relative links still have to be clickable inside an email or SMS. */
  absoluteLink(link) {
    const raw = String(link || '').trim();
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw)) return raw;
    return `${this.config.webUrl}${raw.startsWith('/') ? '' : '/'}${raw}`;
  }

  // ------------------------------------------------------------------ trigger

  /**
   * @param {object} input body of POST /api/notify
   * @param {{actor?:{service:string,userId:number|null}}} [ctx]
   * @returns {Promise<object>} `{notification_id, delivery:[{channel,status}], …}`
   */
  async trigger(input = {}, ctx = {}) {
    const { request, errors } = NotifyRequest.build(input, ctx);
    if (!request) throw HttpError.validation('The notification request is not valid', errors);

    const copy = request.rendered();
    const ownerUserId = request.ownerUserId || request.recipientUserId;
    const entitlement = await this.entitlements.forOwner(ownerUserId);
    const targets = await this.#targets(request);
    const preferences = await this.#preferencesFor(request.recipientUserId);
    const wantsPremium = request.channels.some((c) => DeliveryPolicy.isPremium(c));
    // §52: a transactional kind is the recipient's own money record. It is not plan traffic, so the
    // allowance is not read (a quota read that fails closed must not be able to withhold a receipt)
    // and the send is not metered to anybody. The DeliveryPolicy gate list says exactly which two
    // refusals that removes; consent and a resolvable address are untouched.
    const transactional = Templates.transactional(request.kind);
    const { quota, usage, quotaProblem, periodStart, periodEnd } = await this.#meter(ownerUserId, entitlement, wantsPremium && !transactional);
    const policy = new DeliveryPolicy({ kind: request.kind, entitlement, preferences, quota, usage, targets });
    const actor = ctx.actor || { service: 'unknown', userId: null };

    // ---- txn 1: the durable decision, before anything touches the network
    const plan = await this.db.withTransaction(async (tx) => {
      const notification = await this.notifications.insert({
        recipientUserId: request.recipientUserId,
        kind: request.kind,
        title: copy.title,
        body: copy.body,
        link: copy.link,
        ownerUserId,
      }, { target: tx });

      const deliveries = [];
      for (const channel of request.channels) {
        const decision = quotaProblem && DeliveryPolicy.isPremium(channel)
          ? { status: 'skipped', reason: 'quota_unavailable', skipped: 'quota_unavailable', quota: null, target: targets[channel] || '' }
          : policy.decide(channel);
        // In-app is delivered by existing in the table (Phase 5 §5).
        const status = channel === 'inapp' ? 'delivered' : (decision.reason ? 'skipped' : 'queued');
        // eslint-disable-next-line no-await-in-loop — one tx, ordered rows
        const row = await this.notifications.insertDelivery({
          notificationId: notification.id,
          channel,
          status,
          skipReason: decision.reason,
        }, { target: tx });
        deliveries.push({
          notification_id: notification.id,
          channel,
          status: row.status,
          skipped: row.skip_reason || decision.reason,
          provider_ref: row.provider_ref,
          quota: decision.quota || null,
          target: channel === 'inapp' ? 'inbox' : (targets[channel] || ''),
        });
      }

      await this.events.insert('notification.raised', {
        actor: actor.userId ? `user:${actor.userId}` : `service:${actor.service}`,
        payload: {
          notification_id: notification.id,
          recipient_user_id: request.recipientUserId,
          owner_user_id: ownerUserId,
          kind: request.kind,
          channels: request.channels,
          delivery: deliveries.map((d) => ({ channel: d.channel, status: d.status, skipped: d.skipped })),
          premium_reason: entitlement.premiumReason,
          recipient_preferences: preferences.toJSON(),
          quota: quota.describe(usage),
          source: actor.service,
        },
      }, { target: tx });

      return { notification, deliveries };
    });

    this.counters.triggered += 1;
    this.counters.premium_skipped += plan.deliveries.filter((d) => d.status === 'skipped').length;
    if (this.logger) {
      this.logger.info(`notify #${plan.notification.id} kind=${request.kind} recipient=${request.recipientUserId} `
        + `owner=${ownerUserId} channels=${request.channels.join(',')} premium=${entitlement.premiumReason} `
        + `recipient_optout=${preferences.emailMuted || preferences.smsMuted ? 'yes' : 'no'} `
        + `metered=${usage.email}e/${usage.sms}s of ${quota.email || 'uncapped'}e/${quota.sms || 'uncapped'}s `
        + `actor=${actor.service} state=${plan.deliveries.map((d) => `${d.channel}:${d.status}${d.skipped ? `(${d.skipped})` : ''}`).join(' ')}`);
    }

    // ---- dispatch outside any transaction, then txn 2 for the outcomes
    const final = await this.#dispatch({ plan, request, copy, ownerUserId, targets });

    // "What does the meter say now?" is the useful answer, and it is exactly what
    // txn 2 wrote into usage_log: the count at the start of this trigger plus the
    // premium sends this trigger actually got accepted.
    const metered = { email: usage.email, sms: usage.sms };
    for (const d of final) {
      if ((d.status === 'sent' || d.status === 'delivered') && metered[d.channel] !== undefined) metered[d.channel] += 1;
    }

    // `channels` above echoes what the caller ASKED FOR (contract §4 keeps that name
    // and meaning). `effective_channels` is the additive answer to "what was actually
    // used?", so a blocked premium send reads as channels:["inapp"] + its reason.
    const USED = ['delivered', 'sent', 'queued'];
    const effective_channels = final.filter((d) => USED.includes(d.status)).map((d) => d.channel);

    return {
      notification_id: String(plan.notification.id),
      recipient_user_id: request.recipientUserId,
      owner_user_id: ownerUserId,
      kind: request.kind,
      title: copy.title,
      channels: request.channels,
      effective_channels,
      delivery: final,
      skipped: (final.find((d) => d.skipped) || {}).skipped || null,
      entitlement: { premium_available: entitlement.premiumAvailable, premium_reason: entitlement.premiumReason },
      recipient_preferences: preferences.toJSON(),
      quota: {
        ...quota.describe(metered),
        plan_code: entitlement.planCode || null,
        period_start: periodStart.toISOString(),
        period_end: periodEnd.toISOString(),
        ...(quotaProblem ? { problem: quotaProblem } : {}),
      },
    };
  }

  /**
   * The recipient's own consent. A read failure fails OPEN (deliver): losing an
   * email the user never muted is worse than the reverse, and txn 1 must not be
   * held hostage by an optional lookup. `explicit:false` in the response tells the
   * caller this is the default, not a recorded choice.
   */
  async #preferencesFor(recipientUserId) {
    if (!this.preferences) return Preferences.defaults(recipientUserId);
    try {
      const row = await this.preferences.find(recipientUserId);
      return row ? Preferences.fromRow(row) : Preferences.defaults(recipientUserId);
    } catch (err) {
      if (this.logger) this.logger.warn(`preference lookup failed user=${recipientUserId}: ${err.message}`);
      return Preferences.defaults(recipientUserId);
    }
  }

  /**
   * How much of the plan allowance is already spent. Fails CLOSED for premium
   * channels (reason `quota_unavailable`): metering is the one place where guessing
   * costs a real person money, and the in-app row is unaffected either way.
   */
  async #meter(ownerUserId, entitlement, wantsPremium) {
    const quota = Quota.forOwner(this.config, entitlement.planCode);
    const periodStart = Quota.periodStart(quota.period);
    const periodEnd = Quota.periodEnd(periodStart, quota.period);
    const none = { quota, periodStart, periodEnd, usage: { email: 0, sms: 0 }, quotaProblem: null };
    // Uncapped everywhere (the dev default) or no paid channel asked for: nothing to count.
    if (!wantsPremium || (quota.email === null && quota.sms === null)) return none;
    try {
      const usage = await this.usage.monthTotals({ ownerUserId, from: periodStart, to: periodEnd });
      return { quota, periodStart, periodEnd, usage, quotaProblem: null };
    } catch (err) {
      if (this.logger) this.logger.error(`quota read failed owner=${ownerUserId}: ${err.message}`);
      return { ...none, quotaProblem: err.message };
    }
  }

  /** Where email/SMS actually go: a caller override first, then our contact snapshot. */
  async #targets(request) {
    const out = { email: '', sms: '', name: '' };
    const overrideEmail = Validators.email(request.to && request.to.email).value;
    const overridePhone = Validators.phone(request.to && request.to.phone).value;
    let snapshot = null;
    try {
      snapshot = await this.contacts.find(request.recipientUserId);
    } catch (err) {
      // Contact resolution is an optimisation, never a blocker: txn 1 still records
      // `no_channel_target` if we end up with no address.
      if (this.logger) this.logger.warn(`contact lookup failed user=${request.recipientUserId}: ${err.message}`);
    }
    out.email = overrideEmail || (snapshot && snapshot.email) || '';
    out.sms = overridePhone || (snapshot && snapshot.phone) || '';
    out.name = (snapshot && snapshot.full_name) || '';

    // A one-off address a caller hands us is worth remembering — that is how the
    // engine can notify the same person next time without PII being re-sent.
    const freshEmail = overrideEmail && !(snapshot && snapshot.email === overrideEmail);
    const freshPhone = overridePhone && !(snapshot && snapshot.phone === overridePhone);
    if (freshEmail || freshPhone) {
      Promise.resolve(this.contacts.remember(request.recipientUserId, {
        email: overrideEmail, phone: overridePhone, name: out.name, source: 'trigger',
      })).catch((err) => { if (this.logger) this.logger.warn(`contact remember failed: ${err.message}`); });
    }
    return out;
  }

  /** Attempt every queued premium channel, then persist the outcomes. */
  async #dispatch({ plan, request, copy, ownerUserId, targets }) {
    /* Read here, not from `trigger()`: line 311 below asks this same question and this method is a separate scope,
       so the word was never in hand and every accepted premium send died in the catch at the end of this block —
       "post-dispatch bookkeeping failed: transactional is not defined", which the shadow notify threw on
       2026-12-21 while delivering a signing request. The message still left, and the response stayed honest, which
       is why nothing upstream ever noticed; what was missing was the usage row. */
    const transactional = Templates.transactional(request.kind);
    const queued = plan.deliveries.filter((d) => d.status === 'queued');
    if (!queued.length) return plan.deliveries;

    const attempts = [];
    for (const entry of queued) {
      const message = new ChannelMessage({
        channel: entry.channel,
        to: targets[entry.channel],
        recipient: { id: request.recipientUserId, name: targets.name || `User #${request.recipientUserId}` },
        subject: copy.title,
        text: entry.channel === 'sms'
          ? copy.sms
          : `${copy.body}${copy.link ? `\n\nOpen it here: ${this.absoluteLink(copy.link)}` : ''}\n\nAccoFinder`,
        link: this.absoluteLink(copy.link),
        kind: request.kind,
        notificationId: plan.notification.id,
        owner: { id: ownerUserId },
      });
      // eslint-disable-next-line no-await-in-loop — serial on purpose: one gateway at a time
      const receipt = await this.transports.send(message);
      attempts.push({ entry, receipt });
    }

    const finalised = attempts.map(({ entry, receipt }) => {
      // A gateway whose circuit is open refused to be dialled (TransportRegistry
      // answers `{ok:false,status:'skipped'}`): that is not a failed send, and it
      // must not be metered — it is the same degrade the entitlement gate does.
      const gatewayDown = !receipt.ok && receipt.status === 'skipped';
      return {
        entry,
        receipt,
        status: receipt.ok ? (receipt.status === 'delivered' ? 'delivered' : 'sent') : (gatewayDown ? 'skipped' : 'failed'),
        skipped: gatewayDown ? 'transport_down' : null,
        cost: receipt.ok ? (this.config.costs[entry.channel] || 0) : 0,
      };
    });

    try {
      await this.db.withTransaction(async (tx) => {
        for (const item of finalised) {
          await this.notifications.markDelivery({
            notificationId: plan.notification.id,
            channel: item.entry.channel,
            status: item.status,
            providerRef: item.receipt.provider_ref,
            skipReason: item.skipped,
          }, { target: tx });

          // Billable trail: one row per accepted premium send (Phase 5 §5) — except a transactional
          // one, which bills nobody: a guest's receipt is not something the guest or their landlord
          // subscribed to, and a usage row against the recipient's id would surface as a charge on
          // the day that guest becomes a landlord.
          if (item.receipt.ok && !transactional) {
            await this.usage.insert({
              ownerUserId,
              channel: item.entry.channel,
              notificationId: plan.notification.id,
              costMinor: item.cost,
            }, { target: tx });
          }
        }
        await this.events.insert('notification.delivered', {
          actor: 'notify',
          payload: {
            notification_id: plan.notification.id,
            owner_user_id: ownerUserId,
            recipient_user_id: request.recipientUserId,
            attempts: finalised.map((i) => ({
              channel: i.entry.channel,
              status: i.status,
              provider_ref: i.receipt.provider_ref,
              cost_minor: i.cost,
              error: i.receipt.error,
            })),
          },
        }, { target: tx });
      });
    } catch (err) {
      // The notification is already in the bell and the message already left — the
      // bookkeeping can be re-run. Say so loudly, answer honestly, never 500.
      if (this.logger) this.logger.error(`post-dispatch bookkeeping failed for #${plan.notification.id}: ${err.message}`);
    }

    for (const item of finalised) {
      if (item.receipt.ok) this.counters.premium_sent += 1; else this.counters.premium_failed += 1;
    }

    return plan.deliveries.map((d) => {
      const done = finalised.find((i) => i.entry.channel === d.channel);
      if (!done) return d;
      return {
        ...d,
        status: done.status,
        skipped: done.skipped || d.skipped,
        provider_ref: done.receipt.provider_ref || d.provider_ref,
        error: done.receipt.error,
        cost_minor: done.cost,
      };
    });
  }

  // ------------------------------------------------------------- small reads

  /** Catalog of `kind` values a caller may send (integration convenience). */
  get kinds() { return Templates.KINDS; }

  /** kind → channels that kind may use, straight from the template catalog. */
  get channelPolicy() { return Templates.channelPolicy(); }

  /** Counts the README's verification section and /internal/engine quote. */
  get stats() {
    return {
      ...this.counters,
      transports: this.transports.stats,
      quota: Quota.forOwner(this.config).describe(),
    };
  }
}

module.exports = { NotifyService };
