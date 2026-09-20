'use strict';
const { Validators } = require('../core/Validators');
const { Templates } = require('./Templates');

/**
 * NotifyRequest — the validated body of `POST /api/notify` (docs/CONTRACTS.md §4
 * services/notify + §6):
 *
 *   { recipient_user_id, kind, title?, body?, link?, channels:["inapp","email","sms"],
 *     owner_user_id?, vars?, to?:{email?,phone?} }
 *
 * `kind` is the template id (see models/Templates.js). `title`/`body` may be omitted
 * when the catalog renders that kind, and win over the catalog when supplied.
 * `owner_user_id` is whose entitlement is checked and whose usage grows — the
 * property owner, which is usually NOT the recipient (a tenant's job update is
 * notified under the landlord's premium email). It defaults to the recipient.
 * `to` is an optional address override for one-off sends.
 */
class NotifyRequest {
  constructor(values) {
    this.recipientUserId = values.recipient_user_id;
    this.kind = values.kind;
    this.title = values.title;
    this.body = values.body;
    this.link = values.link;
    this.channels = values.channels;
    this.ownerUserId = values.owner_user_id;
    this.vars = values.vars;
    this.to = values.to;
    this.actor = values.actor;
  }

  /**
   * @param {object} input raw JSON body
   * @param {{actor?:{service:string,userId:number|null}, channelsFallback?:string[]}} [ctx]
   * @returns {{request: NotifyRequest|null, errors: object}}
   */
  static build(input = {}, ctx = {}) {
    const errors = {};
    const recipient = Validators.id(input.recipient_user_id ?? input.recipient, { required: true, name: 'recipient_user_id' });
    if (recipient.error) errors.recipient_user_id = recipient.error;

    const owner = Validators.id(input.owner_user_id ?? input.owner, { name: 'owner_user_id' });
    if (owner.error) errors.owner_user_id = owner.error;

    const kind = Validators.kind(input.kind ?? input.template, { known: Templates.KINDS });
    if (kind.error) errors.kind = kind.error;

    const channels = Validators.channels(input.channels, {
      fallback: ctx.channelsFallback || Templates.DEFAULT_CHANNELS,
      name: 'channels',
    });
    if (channels.error) errors.channels = channels.error;

    // A catalog kind may stand in for the copy; an unknown one must bring its own title.
    const template = kind.value && Templates.has(kind.value) ? Templates.lookup(kind.value) : null;
    const title = Validators.text(input.title, { max: 140, required: !template, name: 'title', collapse: true });
    if (title.error) errors.title = title.error;
    const body = Validators.text(input.body, { max: 2000, name: 'body' });
    if (body.error) errors.body = body.error;
    const link = Validators.link(input.link);
    if (link.error) errors.link = link.error;

    const email = Validators.email(input.to && (input.to.email || input.to_email), { name: 'to.email' });
    if (email.error) errors['to.email'] = email.error;
    const phone = Validators.phone(input.to && (input.to.phone || input.to_sms), { name: 'to.phone' });
    if (phone.error) errors['to.phone'] = phone.error;

    let vars = input.vars;
    if (typeof vars === 'string') {
      try { vars = JSON.parse(vars); } catch (err) { vars = null; errors.vars = 'vars must be a JSON object.'; }
    }
    if (vars !== undefined && vars !== null && (typeof vars !== 'object' || Array.isArray(vars))) {
      vars = null;
      errors.vars = 'vars must be a JSON object.';
    }

    if (Object.keys(errors).length) return { request: null, errors };

    return {
      request: new NotifyRequest({
        recipient_user_id: recipient.value,
        owner_user_id: owner.value || recipient.value,
        kind: kind.value,
        title: title.value,
        body: body.value,
        link: link.value,
        channels: channels.value,
        vars: vars || {},
        to: { email: email.value, phone: phone.value },
        actor: ctx.actor || { service: 'unknown', userId: null },
      }),
      errors: {},
    };
  }

  /** The copy actually dispatched: caller text wins, the catalog fills the gaps. */
  rendered() {
    return Templates.render(this.kind, this.vars, { title: this.title, body: this.body, link: this.link });
  }

  get premiumChannels() { return this.channels.filter((c) => c === 'email' || c === 'sms'); }

  get wantsInApp() { return this.channels.includes('inapp'); }

  toJSON() {
    return {
      recipient_user_id: this.recipientUserId,
      owner_user_id: this.ownerUserId,
      kind: this.kind,
      channels: this.channels,
    };
  }
}

module.exports = { NotifyRequest };
