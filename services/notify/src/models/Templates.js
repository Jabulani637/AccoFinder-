'use strict';

/**
 * Templates — the kind→copy catalog the trigger API renders from, so calling
 * services send an event and a few variables instead of marketing copy
 * (docs/CONTRACTS.md §4 `kind`, §6).
 *
 * Every entry may be overridden per call by passing `title`/`body`: the engine is a
 * delivery pipeline, not a CMS, so a caller that already wrote the message wins.
 * Each entry also declares its `premium` channel set — the kinds that may go out by
 * email, and the smaller set that may also go out by SMS ("inapp + email, and sms
 * where the kind allows", Phase 5 brief §5). A kind that is NOT in the catalog is a
 * caller-defined slug and is allowed both premium channels: the calling service knows
 * its own traffic better than this catalog does.
 * `render()` always returns { title, body, link, sms } with strings, and SMS text is
 * truncated to the 480-char gateway-safe length (Phase 5 §5: SMS has no read state
 * and no rich content).
 */
class Templates {
  static SMS_MAX = 480;

  static CATALOG = {
    'application.new': {
      premium: ['email'],
      title: () => 'New application received',
      body: (v) => `${v.applicant_name || 'A seeker'} applied for ${v.listing_title || 'your listing'}.`,
    },
    'application.decision': {
      premium: ['email', 'sms'],
      title: (v) => `Application ${v.decision === 'accepted' ? 'accepted' : 'declined'}`,
      body: (v) => `Your application for ${v.listing_title || 'that listing'} was ${v.decision || 'updated'}.`,
    },
    'listing.status': {
      premium: ['email'],
      title: (v) => ({
        live: 'Your listing is on the marketplace',
        rejected: 'Your listing was rejected',
        deactivated: 'Staff took your listing down',
        submitted: 'Your listing is awaiting review',
      }[v.status] || 'Your listing was updated'),
      body: (v) => `${v.listing_title || 'Your listing'} is now "${v.status || 'updated'}".`
        + `${v.reason ? ` Staff said: ${v.reason}` : ''}`,
    },
    'job.assigned': {
      premium: ['email', 'sms'],
      title: () => 'New job assigned to you',
      body: (v) => `${v.landlord_name || 'A landlord'} assigned ${v.request_title || 'a maintenance job'} to you.${v.scheduled_for ? ` Scheduled for ${v.scheduled_for}.` : ''}`,
    },
    'job.status': {
      premium: ['email', 'sms'],
      title: (v) => `Job ${Templates.word(v.status)}`,
      body: (v) => `${v.request_title || 'Your job'} is now "${Templates.word(v.status)}".`,
    },
    'request.approved': {
      premium: ['email'],
      title: () => 'Maintenance request approved',
      body: (v) => `Your maintenance request${v.request_title ? ` “${v.request_title}”` : ''} was approved.`,
    },
    'message.new': {
      premium: ['email'],
      title: (v) => `New message from ${v.sender_name || 'your counterpart'}`,
      body: (v) => Templates.clip(v.body || '', 160),
    },
    'payment.received': {
      premium: ['email', 'sms'],
      title: () => 'Payment received',
      body: (v) => `We received ${v.amount ? `R ${v.amount}` : 'a payment'}${v.reference ? ` for ${v.reference}` : ''}.`,
    },
    'provider.verified': {
      premium: ['email'],
      title: () => 'Your provider profile is verified',
      body: () => 'Staff verified your provider profile — you now rank in the landlord directory.',
    },
    generic: {
      premium: ['email'],
      title: () => 'AccoFinder notification',
      body: (v) => String(v.body || v.message || 'You have a new notification.'),
    },
  };

  /** Channel defaults per kind (Phase 5 §4: in-app is always free, premium is opt-in). */
  static DEFAULT_CHANNELS = ['inapp'];

  /** Sprite icon names for the bell/in-app list — the shared web bell renders `{icon,…}`. */
  static ICONS = {
    'application.new': 'i-file',
    'application.decision': 'i-check',
    'listing.status': 'i-house',
    'job.assigned': 'i-wrench',
    'job.status': 'i-settings',
    'request.approved': 'i-thumb',
    'message.new': 'i-mail',
    'payment.received': 'i-wallet',
    'provider.verified': 'i-shield-check',
    generic: 'i-bell',
  };

  static get KINDS() { return Object.keys(Templates.CATALOG); }

  static icon(kind) { return Templates.ICONS[String(kind)] || Templates.ICONS.generic; }

  static has(kind) { return Object.prototype.hasOwnProperty.call(Templates.CATALOG, String(kind)); }

  static lookup(kind) { return Templates.CATALOG[kind] || Templates.CATALOG.generic; }

  static clip(value, max) {
    const s = String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim();
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  }

  /** A status column is machine prose (`in_progress`); a notice is people prose. */
  static word(status) {
    return String(status || 'updated').replace(/_/g, ' ');
  }

  /**
   * Which premium channels this kind may use. A kind that is not in the catalog is
   * caller-defined, so both are allowed — the calling service knows its own traffic.
   * @returns {string[]} subset of ['email','sms']
   */
  static premiumFor(kind) {
    const template = Templates.CATALOG[String(kind)];
    if (!template) return ['email', 'sms'];
    return template.premium || ['email'];
  }

  /** The Phase 5 §5 rule "in-app + email, and sms where the kind allows". */
  static kindAllows(kind, channel) {
    if (channel === 'inapp') return true;
    return Templates.premiumFor(kind).includes(channel);
  }

  /** kind → allowed premium channels, for `GET /api/notify/kinds`. */
  static channelPolicy() {
    return Object.keys(Templates.CATALOG).reduce((acc, kind) => {
      acc[kind] = ['inapp', ...Templates.premiumFor(kind)];
      return acc;
    }, {});
  }

  /**
   * @param {string} kind catalog key
   * @param {object} vars template variables
   * @param {{title?:string, body?:string, link?:string}} [override] caller-supplied copy
   * @returns {{title:string, body:string, link:string, sms:string}}
   */
  static render(kind, vars = {}, override = {}) {
    const template = Templates.lookup(kind);
    const safeVars = vars && typeof vars === 'object' ? vars : {};
    const title = String(override.title || '').trim() || template.title(safeVars);
    const body = String(override.body || '').trim() || template.body(safeVars);
    const link = String(override.link || '').trim();
    const sms = Templates.clip(`${title} — ${body}`, Templates.SMS_MAX);
    return {
      title: Templates.clip(title, 140) || 'AccoFinder notification',
      body: body || 'Open AccoFinder to see the details.',
      link,
      sms,
    };
  }
}

module.exports = { Templates };
