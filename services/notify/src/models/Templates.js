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
 *
 * A money entry may also carry `transactional: true` (§52): the notice is a record of the
 * recipient's own payment, bill or debit rather than a perk, so `Templates.transactional()`
 * is what DeliveryPolicy and the usage meter consult before treating a send as plan traffic.
 */
class Templates {
  static SMS_MAX = 480;

  static CATALOG = {
    'application.new': {
      premium: ['email'],
      title: () => 'New application received',
      body: (v) => `${v.applicant_name || 'A resident'} applied for ${v.listing_title || 'your listing'}.`,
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
      body: (v) => `${v.landlord_name || 'An accommodation provider'} assigned ${v.request_title || 'a maintenance job'} to you.${v.scheduled_for ? ` Scheduled for ${v.scheduled_for}.` : ''}`,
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
    // The public "Questions and comments" block on a listing: a verified seeker asks, the
    // landlord and other seekers answer. Two kinds rather than one, because the two readers do
    // different jobs — the landlord decides whether to answer, the asker wants the answer —
    // and the bell's grouping is the reader, not the URL.
    'question.new': {
      premium: ['email'],
      title: () => 'New question on your listing',
      body: (v) => `${v.asker_name || 'A resident'} asked about ${v.listing_title || 'your listing'}: ${Templates.clip(v.body || '', 160)}`,
    },
    'question.reply': {
      premium: ['email'],
      title: (v) => `${v.author_name || 'Someone'} answered your question`,
      body: (v) => `${v.listing_title ? `On ${v.listing_title}: ` : ''}${Templates.clip(v.body || '', 160)}`,
    },
    // The negotiation family (docs/hybrid-pricing-brief.md §2/§4): portal raises one of these
    // per offer state change and payments raises the holding-fee receipt, so the engine is the
    // only copy writer. A body names at most one first name and the listing title — the ceiling
    // `application.new` holds itself to — because §4 keeps the seeker's exact address on the
    // offer card while §7 puts the money in front of both parties. Amounts arrive the way the
    // schema holds them (`offer.rent_zar` is NUMERIC), so they go through money(): the catalog
    // writes the R, a caller never has to format prose.
    'offer.received': {
      premium: ['email', 'sms'],
      title: () => 'New offer on your listing',
      body: (v) => `${v.applicant_name || 'A resident'} offered ${Templates.money(v.offer_rent, 'a rent')} for ${v.listing_title || 'your listing'} — round ${v.round || 1} of ${v.max_rounds || 3}.`
        + `${v.hours_left ? ` You have ${v.hours_left} to respond.` : ''}`
        // §4's collection style: the landlord who asked for 48 hours is told the window, not a
        // countdown, and portal sends `hours_left` empty on exactly those threads.
        + `${v.window_closes ? ` You are collecting offers — this window closes in ${v.window_closes}.` : ''}`,
    },
    'offer.collect_closed': {
      premium: ['email', 'sms'],
      title: () => 'Collection window closed — answer this offer',
      // The figure is named as the offer's own, and only when it arrived: a settled thread has no
      // open offer row, so a caller that reads the number off the thread rather than passing it
      // would otherwise print "R " in a landlord's bell.
      body: (v) => `The collection window on ${v.applicant_name ? `${v.applicant_name}’s ` : 'an '}`
        + `offer${Templates.money(v.offer_rent, '') ? ` of ${Templates.money(v.offer_rent)}` : ''} `
        + `for ${v.listing_title || 'your listing'} has closed.`
        + `${v.hours_left ? ` Accept, counter or decline it — you have ${v.hours_left}.` : ' Accept, counter or decline it.'}`,
    },
    'offer.countered': {
      premium: ['email', 'sms'],
      title: () => 'The accommodation provider countered your offer',
      body: (v) => `For ${v.listing_title || 'that listing'} the accommodation provider came back with ${Templates.money(v.counter_rent, 'a new rent')} against ${v.offer_rent ? `your ${Templates.money(v.offer_rent)} offer` : 'your offer'} — round ${v.round || 1} of ${v.max_rounds || 3}.`
        + `${v.hours_left ? ` You have ${v.hours_left} to respond.` : ''}`,
    },
    'offer.accepted': {
      premium: ['email'],
      title: () => 'Offer accepted — pay the holding fee',
      body: (v) => `You and ${v.other_party_name || 'the other party'} agreed on ${Templates.money(v.agreed_rent, 'the rent')} for ${v.listing_title || 'the listing'}.`
        + `${v.holding_fee ? ` Pay the ${Templates.money(v.holding_fee)} holding fee to secure it.` : ''}`,
    },
    'offer.rejected': {
      premium: ['email'],
      title: () => 'Your offer was declined',
      body: (v) => `The accommodation provider declined ${v.offer_rent ? `your ${Templates.money(v.offer_rent)} offer` : 'your offer'} for ${v.listing_title || 'that listing'}.`
        + `${v.reason ? ` They said: ${v.reason}` : ''}`,
    },
    'offer.expired': {
      premium: ['email'],
      title: () => 'Offer window closed',
      body: (v) => `${v.who || 'The response window'} ran out on ${v.offer_rent ? `the ${Templates.money(v.offer_rent)} offer` : 'the offer'} for ${v.listing_title || 'that listing'}, so the negotiation is closed.`,
    },
    'payment.received': {
      premium: ['email', 'sms'],
      transactional: true,
      title: () => 'Payment received',
      body: (v) => `We received ${Templates.money(v.amount, 'a payment')}${v.label ? ` for ${v.label}` : ''}.`
        + `${v.reference ? ` Receipt ${v.reference}.` : ''}${v.detail ? ` ${v.detail}` : ''}`,
    },
    'payment.holding.paid': {
      premium: ['email', 'sms'],
      transactional: true,
      title: () => 'Holding fee received',
      body: (v) => `We received your${v.amount ? ` ${Templates.money(v.amount)}` : ''} holding fee${v.listing_title ? ` for ${v.listing_title}` : ''}.`
        + `${v.agreed_rent ? ` The rent was agreed at ${Templates.money(v.agreed_rent)}.` : ''}${v.reference ? ` Receipt ${v.reference}.` : ''}`,
    },
    // ------------------------------------------------------- the signing family
    //
    // A lease signature is the recipient's own legal record, in the same sense as a receipt: the
    // person who has to sign it is not being marketed to, and the copy they get is the document that
    // binds them. So `transactional: true` here for the same reason §52 gives it to `payment.received`
    // — a tenant whose landlord is on the free plan must still be able to sign their lease, and the
    // alternative is a tool that works only for paying customers.
    //
    // `agreement.code` carries the one-time code in the body, which means a code also sits in
    // `notify.notification` for as long as notifications do. That is the trade, and it is a narrow one:
    // the code is only the second factor *inside* a ceremony that already requires the unguessable
    // link (`signing.signer.token_hash`), it expires in ten minutes, and the copy says so — which is
    // what makes an old row worthless rather than merely leaked.
    'agreement.signed_request': {
      premium: ['email', 'sms'],
      transactional: true,
      title: (v) => `Your signature is needed on ${v.title || 'an agreement'}`,
      body: (v) => `${v.owner_name || 'Your landlord'} has sent you a document to sign on AccoFinder`
        + `${v.property ? ` for ${v.property}` : ''}. Open the signing link and enter the code we send you`
        + `${v.deadline ? `. The request expires on ${v.deadline}` : ''}.`,
    },
    'agreement.code': {
      premium: ['email', 'sms'],
      transactional: true,
      title: () => 'Your AccoFinder signing code',
      body: (v) => `${v.code || ''} is your AccoFinder signing code`
        + `${v.minutes ? `, valid for ${v.minutes} minutes` : ''}.`
        + ' It signs nothing on its own: enter it on the signing page you already opened.'
        + ' Ignore this message if you did not ask to sign a document.',
    },
    'agreement.executed': {
      premium: ['email'],
      transactional: true,
      title: (v) => `${v.title || 'Your agreement'} is fully signed`,
      body: (v) => `Everyone has signed${v.reference ? ` (${v.reference})` : ''}. `
        + 'Your copy, with the signing certificate attached, is on the link — keep it, it is the version that binds you.',
    },
    'agreement.progress': {
      premium: ['email'],
      // The prose above ("So `transactional: true` here") was always meant to cover this one too, and leaving it
      // out was a real consequence, not a cosmetic slip: `DeliveryPolicy` reads the flag to let a message past the
      // landlord-plan gate, so a host on the free plan was told nothing when a tenant signed, and `NotifyService`
      // metered every one of those notices against a quota the host does not pay for. The recipient is the owner of
      // the document being signed — the same class of fact as `payment.received` below.
      transactional: true,
      title: (v) => `${v.signer_name || 'A party'} signed ${v.title || 'your agreement'}`,
      body: (v) => `${v.signer_name || 'A party'} signed${v.position ? ` as number ${v.position} of ` : ' '}`
        + `${v.title || 'your agreement'}.`
        + ` ${v.remaining ? `${v.remaining} signature${v.remaining === 1 ? '' : 's'} still outstanding.` : 'It is now fully signed.'}`,
    },
    // ---------------------------------------------------------- the money family (§52)
    //
    // These are records of the RECIPIENT'S OWN money moving, so each one carries
    // `transactional: true`: DeliveryPolicy lets them past the landlord-plan gate and NotifyService
    // meters nobody for them. The rule lives on the flag rather than in per-entry prose because the
    // alternative is absurd — a guest who paid their rent on time would not get their receipt because
    // the person who owns the flat does not subscribe to landlord_pro.
    //
    // Recipient split, and why: the payer gets the receipt (`payment.received`), the owner gets the
    // update about money coming in (`bill.paid` / `bill.partial`), and the obligation is announced to
    // whoever owes it (`bill.issued`). Nobody receives the same fact twice under two kinds.
    'payment.failed': {
      premium: ['email', 'sms'],
      transactional: true,
      title: () => 'Payment did not go through',
      body: (v) => `Your ${Templates.money(v.amount, 'payment')}${v.label ? ` for ${v.label}` : ''} did not go through`
        + `${v.reason ? `: ${v.reason}` : ''}. Nothing was charged, so you can try again from your billing page.`,
    },
    'payment.refunded': {
      premium: ['email'],
      transactional: true,
      title: () => 'Refund on its way',
      body: (v) => `We refunded ${Templates.money(v.amount, 'the payment')}${v.label ? ` for ${v.label}` : ''}`
        + `${v.reference ? ` (receipt ${v.reference})` : ''}. It goes back to the account you paid from.`,
    },
    'payout.received': {
      premium: ['email', 'sms'],
      transactional: true,
      title: () => 'Payout reached your account',
      body: (v) => `${Templates.money(v.net, 'The money')} is in your account${v.job ? ` for job ${v.job}` : ''}.`
        + `${v.gross ? ` ${Templates.money(v.gross)} was billed and ${Templates.money(v.fee, 'the platform fee')} was kept as the AccoFinder fee.` : ''}`
        + `${v.reference ? ` Bank reference ${v.reference}.` : ''}`,
    },
    'payout.reversed': {
      premium: ['email', 'sms'],
      transactional: true,
      title: () => 'Payout reversed by the bank',
      body: (v) => `The bank returned your ${Templates.money(v.amount, 'payout')}${v.reference ? ` (reference ${v.reference})` : ''}`
        + `${v.reason ? `: ${v.reason}.` : '. The account details may not have matched.'}`
        + ' Check your banking details on your service professional profile, then contact support.',
    },
    'bill.issued': {
      premium: ['email', 'sms'],
      transactional: true,
      title: (v) => `Bill for ${v.period || 'this month'}`,
      body: (v) => `Your bill for ${v.period || 'this period'}${v.listing_title ? ` on ${v.listing_title}` : ''}`
        + ` is ${Templates.money(v.amount, 'ready to pay')}${v.due_date ? `, due ${v.due_date}` : ''}.`
        + ' Pay it from your AccoFinder billing page, or by direct debit if you set one up.',
    },
    'bill.paid': {
      premium: ['email'],
      transactional: true,
      title: () => 'Rent settled',
      body: (v) => `${Templates.money(v.amount, 'A payment')} settled the bill for ${v.period || 'this month'}`
        + `${v.listing_title ? ` on ${v.listing_title}` : ''}. Nothing is owed for that period.`,
    },
    'bill.partial': {
      premium: ['email'],
      transactional: true,
      title: () => 'Part payment received',
      body: (v) => `${Templates.money(v.amount, 'A payment')} arrived towards the bill for ${v.period || 'this month'}`
        + `${v.listing_title ? ` on ${v.listing_title}` : ''}.`
        + `${v.balance ? ` ${Templates.money(v.balance)} is still owing.` : ''}`,
    },
    'mandate.granted': {
      premium: ['email', 'sms'],
      transactional: true,
      title: () => 'Direct debit is active',
      body: (v) => `Direct debit is now active${v.listing_title ? ` for ${v.listing_title}` : ''}: ${Templates.money(v.amount, 'the rent')}`
        + `${v.day ? ` on day ${v.day} of each month` : ''}.${v.reference ? ` Mandate reference ${v.reference}.` : ''}`
        + ' You can stop it any time from your billing page.',
    },
    'mandate.cancelled': {
      premium: ['email'],
      transactional: true,
      title: () => 'Direct debit cancelled',
      body: (v) => `Direct debit${v.listing_title ? ` for ${v.listing_title}` : ''} is cancelled${v.by ? `: ${v.by}.` : '.'}`
        + `${v.listing_title ? ` Bills for ${v.listing_title}` : ' Bills for the rest of your stay'} will need to be paid from your AccoFinder billing page.`,
    },
    'collection.failed': {
      premium: ['email', 'sms'],
      transactional: true,
      title: () => 'The bank did not take the rent',
      body: (v) => `We could not collect ${Templates.money(v.amount, 'the scheduled amount')} for ${v.period || 'this month'}`
        + `${v.date ? ` on ${v.date}` : ''}${v.reason ? `: ${v.reason}.` : '.'}`
        + `${v.balance ? ` ${Templates.money(v.balance)} is still owing.` : ' The amount is still owing.'}`
        + ' Pay it from your billing page, or fix your debit order before it is tried again.',
    },
    // NOT `transactional`, and that is the one deliberate exception in this family. A lapsed landlord
    // still gets the money fact by email — `payment.failed` is transactional and is what the failed
    // plan debit produces — so these two are the perk status that the lapse caused, and a perk is what
    // the entitlement gate exists to switch off. Making them transactional would send the same failure
    // twice under two kinds and quietly widen the bypass to anything with a plan_code on it.
    'subscription.past_due': {
      premium: ['email'],
      title: (v) => `${v.plan || 'Your plan'} payment failed`,
      body: (v) => `Your ${v.plan || 'landlord'} plan is past due${v.detail ? `: ${v.detail}` : ''}.`
        + ' Premium email and SMS pause until the next successful charge.',
    },
    'subscription.renewed': {
      premium: ['email'],
      title: () => 'Plan active again',
      body: (v) => `Your ${v.plan || 'landlord'} plan is active again${v.until ? ` until ${v.until}` : ''}.`,
    },
    'provider.verified': {
      premium: ['email'],
      title: () => 'Your service professional profile is verified',
      body: () => 'Staff verified your service professional profile — you now rank in the accommodation provider directory.',
    },
    /*
     * §7 of roles-applications-contracts-brief: the four moves on a host↔provider agreement. They are
     * catalogued here rather than left as caller-defined slugs for one concrete reason — an uncatalogued
     * kind makes `title` a required field (NotifyRequest.build), and the maintenance service sends an event
     * and its variables, not copy. Every contract notice it raised was therefore answered 422 and dropped.
     * Each of these reads from whichever side receives it: `#tell` only ever sends to the other party.
     */
    'contract.invited': {
      premium: ['email'],
      title: (v) => `${v.host_name || 'A host'} wants you on their properties`,
      body: (v) => `${v.host_name || 'A host'} invited you to work on ${v.property_label || 'their properties'}`
        + `${v.rate_note ? `, on these terms: ${v.rate_note}` : '.'}`
        + ' Answer it from the invitations on your desk.',
    },
    'contract.accepted': {
      premium: ['email'],
      title: () => 'Your provider accepted',
      body: (v) => `${v.provider_name || 'The service professional'} accepted your invitation and can now be`
        + ` assigned work on ${v.property_label || 'your properties'}.`,
    },
    'contract.declined': {
      premium: ['email'],
      title: () => 'Invitation declined',
      body: (v) => `${v.provider_name || 'That service professional'} declined your invitation`
        + `${v.decision_note ? `: ${v.decision_note}` : '.'} You can still assign them a single job.`,
    },
    'contract.revoked': {
      premium: ['email'],
      title: () => 'Agreement ended',
      body: (v) => `The agreement between ${v.host_name || 'the host'} and ${v.provider_name || 'the service professional'}`
        + ` for ${v.property_label || 'those properties'} has ended`
        + `${v.decision_note ? `: ${v.decision_note}` : '.'} Jobs already raised are not affected.`,
    },
    /*
     * The issue thread (db/migrations/2026-12-18-issue-thread.sql). Same lesson as the contract family above:
     * `services/provider`'s IssueThreadService sends an event and its variables, so a kind that is not
     * catalogued here would be refused by NotifyRequest.build for want of a title, and a resident's report
     * would reach the host's queue with no bell rung for it. Two kinds, because the two moments need different
     * answers from the reader — a report is "decide whether to send someone", a post is "someone answered".
     */
    'issue.reported': {
      premium: ['email'],
      title: (v) => v.place_label
        ? `Issue reported at ${v.place_label}`
        : `New maintenance report${v.request_title ? `: ${v.request_title}` : ''}`,
      body: (v) => `${v.tenant_name || 'A resident'} reported "${v.request_title || 'a problem'}"`
        + `${v.urgency && v.urgency !== 'standard' ? ` (${v.urgency})` : ''}`
        + `${Templates.mediaNote(v)}. Open it on your desk to approve it and answer`,
    },
    'issue.post': {
      premium: ['email'],
      title: (v) => `${v.sender_name || 'Someone'} replied${v.request_title ? ` to “${v.request_title}”` : ''}`,
      body: (v) => `${v.author_role === 'landlord' ? 'Your accommodation provider'
        : v.author_role === 'provider' ? 'The service professional' : 'The resident'} says: ${Templates.clip(v.body || 'They added files.', 160)}${Templates.mediaNote(v)}`,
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
    'offer.received': 'i-file',
    'offer.countered': 'i-messages',
    'offer.accepted': 'i-check',
    'offer.rejected': 'i-close',
    'offer.expired': 'i-settings',
    'offer.collect_closed': 'i-file',
    'payment.received': 'i-wallet',
    'payment.holding.paid': 'i-wallet',
    'payment.failed': 'i-close',
    'payment.refunded': 'i-wallet',
    'payout.received': 'i-wallet',
    'payout.reversed': 'i-close',
    'bill.issued': 'i-file',
    'bill.paid': 'i-check',
    'bill.partial': 'i-file',
    'mandate.granted': 'i-shield-check',
    'mandate.cancelled': 'i-close',
    'collection.failed': 'i-close',
    'subscription.past_due': 'i-settings',
    'subscription.renewed': 'i-check',
    'provider.verified': 'i-shield-check',
    'contract.invited': 'i-file',
    'contract.accepted': 'i-check',
    'contract.declined': 'i-close',
    'contract.revoked': 'i-close',
    'issue.reported': 'i-wrench',
    'issue.post': 'i-messages',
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
   * ZAR for a body — `R` in front of the figure the caller sends, the way
   * `payment.received` has always written it. Portal and payments hold a rent in a NUMERIC
   * column (`offer.rent_zar`, `application.agreed_rent_zar`), so the value that arrives here
   * is often a bare amount: the catalog adds the currency rather than trusting every caller
   * to have remembered it. A value that already names its currency ('R6 100') passes through
   * untouched, because this is a copy writer and not a money formatter — notify has no cents
   * class and should not grow one. A missing figure gives back prose, never `undefined`.
   */
  static money(value, fallback = '') {
    const raw = String(value === undefined || value === null ? '' : value).trim();
    if (!raw) return fallback;
    return /^R[\s\d]/i.test(raw) ? raw : `R ${raw}`;
  }

  /**
   * " · 2 photos, 1 clip" for the two thread kinds, and nothing at all when no file came.
   * A notice about a report is worth more with the evidence named: the host who reads "3 photos"
   * opens the report, the one who reads "a problem" puts it off.
   */
  static mediaNote(vars = {}) {
    const photos = Number(vars.photos || 0);
    const videos = Number(vars.videos || 0);
    const parts = [];
    if (photos > 0) parts.push(`${photos} ${photos === 1 ? 'photo' : 'photos'}`);
    if (videos > 0) parts.push(`${videos} ${videos === 1 ? 'clip' : 'clips'}`);
    return parts.length ? ` · ${parts.join(' and ')}` : '';
  }

  /**
   * Is this kind a record of the recipient's own money — a receipt, a bill, a failed debit?
   *
   * `true` moves it past two of the five gates in DeliveryPolicy: the owner's landlord-plan
   * entitlement and the monthly premium quota (and NotifyService then meters nobody for the send).
   * The other three still apply, because they are about the person rather than the plan: the kind's
   * own channel set, the recipient's opt-out, and whether we have an address to send to at all.
   *
   * The list is deliberately narrow. A plan-status email is a landlord perk and stays gated;
   * everything flagged here is something the recipient would otherwise have to be *billed* to learn.
   */
  static transactional(kind) {
    const template = Templates.CATALOG[String(kind)];
    return !!(template && template.transactional);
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
    // A caller-supplied link wins; otherwise a catalog kind that carries a payment
    // URL in its vars (offer.accepted) puts it on the notification's link, so the
    // bell and the email "Open it here" both land on the pay page without the
    // caller repeating it.
    const link = String(override.link || '').trim() || String(safeVars.pay_url || '').trim();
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
