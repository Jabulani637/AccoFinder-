'use strict';
const { HttpError } = require('../core/HttpError');
const { Validators } = require('../core/Validators');
const { Logger } = require('../core/Logger');
const { IdentityClient } = require('../core/IdentityClient');
const { AcceptanceLetter } = require('./AcceptanceLetter');
const { PricingTier } = require('../models/PricingTier');

/**
 * NegotiationService — the offer state machine of docs/hybrid-pricing-brief.md §4, and the only
 * place in this service that writes `applications.negotiation` or `applications.offer`.
 *
 * What it owns, in the brief's own order: the private floor, the automatic rules that run before
 * any human turn, the three-round counter path, the reply clock, the price lock into the
 * application, and the holding fee an agreed price triggers. What it deliberately does NOT own is
 * the tenancy decision: an agreed price and an accepted applicant are two separate facts in two
 * separate tables, and collapsing them is how a landlord ends up committed to a tenant they only
 * ever committed to a number with.
 *
 * Three structural choices worth knowing before reading the methods:
 *
 * - **Every write is one transaction** (`db.tx`), and every user-facing side effect — the bell, the
 *   chat card, the payment — happens after it commits, best-effort. That is the rule
 *   `ApplicationService.decide()` already runs: a landlord's answer is a fact once it is stored,
 *   and a peer being down must not turn it into a 502 they did not get.
 * - **Expiry is evaluated on read**, never by a job. `#fresh()` settles a lapsed thread the moment
 *   anybody looks at it, and `advance()`'s status guard means only the first reader wins the right
 *   to send the notice. A B1 App Service sleeps between requests and has no cron.
 * - **The applicant's side arrives over HTTP** from services/web through portal's internal routes.
 *   Nothing here trusts the pairing it is handed: the application is re-read by (listing,
 *   applicant), and the landlord id always comes from the listing rather than from a body.
 */
class NegotiationService {
  /**
   * Suggested offers are rounded to this, so a hint reads as a number and not as an algorithm.
   * The *bottom* of the hint is no longer a constant: brief §3 makes it the tier's own negotiation
   * window, and `PricingTier.suggestedLow` is where those percentages now live. What §2's rule
   * still forbids is building the hint from the floor — a hint that quotes a private floor teaches a
   * seeker exactly how low to bid.
   */
  static SUGGESTED_STEP = 50;

  /** Whose turn each live status names. */
  static TURNS = { awaiting_landlord: 'landlord', awaiting_applicant: 'applicant' };

  /** A thread is open while one of the two is being asked. Same pair as the partial unique index. */
  static LIVE = ['awaiting_landlord', 'awaiting_applicant'];

  /**
   * A closed thread's status, named by which button closed it. Both automatic rules are listed:
   * an offer that walks into one is inserted already closed (see `open`), so a status the map does
   * not name would leave an offer the machine declined sitting on the landlord's desk as a thread
   * awaiting them — and block that seeker from ever offering there again.
   */
  static OUTCOME_STATUS = {
    accepted: 'accepted', auto_accepted: 'accepted', rejected: 'rejected',
    auto_rejected: 'rejected', withdrawn: 'withdrawn', expired: 'expired',
  };

  /** The reply each side may give, in the words the platform uses: landlord declines, seeker withdraws. */
  static ACTIONS = {
    landlord: { accept: 'accepted', decline: 'rejected', counter: 'countered' },
    applicant: { accept: 'accepted', withdraw: 'withdrawn', counter: 'countered' },
  };

  constructor({ db, negotiations, applications, events, notify, chat, pay = null, identity, config,
    listingService = null }) {
    this.db = db;
    this.negotiations = negotiations;
    /** Read-only, for the ownership join the landlord's decision page already uses. */
    this.applications = applications;
    this.events = events;
    this.notify = notify;
    this.chat = chat;
    /** Payments is optional: an accepted thread with no peer stays accepted and simply unread. */
    this.pay = pay;
    this.identity = identity;
    this.config = config;
    /**
     * Pricing settings are written through `ListingService.save`, the only path that knows the
     * §edits review rule. A thread can be negotiated without it (nothing here needs a save), but a
     * pricing screen that is not wired is a misconfiguration and says so rather than half-saving.
     */
    this.listingService = listingService;
  }

  /** The two keys of §9's rollout: `CF_HYBRID_PRICING` names the build, the list names the accounts. */
  enabledFor(landlordId) {
    return this.config.hybridPricingFor(landlordId);
  }

  // ============================================================ pricing settings

  /**
   * The hybrid-pricing half of a listing save. It deliberately runs through the whole listing
   * validator rather than writing its own columns: the brief's "a `live` unit's rent rise goes back
   * for review" is §edits' rule, and a pricing screen that skipped it would be a second set of
   * rules for staff to be surprised by.
   *
   * `price` is the history row's own words — `{reason: 'suggestion', note}` when §6's tool applied a
   * figure. It is *forwarded*, never read or defaulted here: `ListingService.save` is the one writer of
   * `rent_zar` and the one place that decides whether a rent that did not move earns a row, so this
   * method's job is to not lose the reason on its way past.
   *
   * §3's tier is answered here, in this order, before anything is written:
   *
   * 1. **Is the tier allowed to be claimed?** Premium is conditional ("needs a verified landlord and
   *    good photos"), so a save that claims it without the two is refused with the tier's own
   *    sentence. Only a save that *sets* a tier is asked — the pricing screen always posts one, and a
   *    staff PATCH of the floor alone leaves the row's existing tier standing.
   * 2. **Does the tier fill the landlord's blanks?** Only when the form explicitly posts
   *    `tier_defaults`. Filling from absence would make every save on this screen rewrite a floor the
   *    landlord cleared on purpose, and would let a staff `PUT` land numbers nobody typed.
   * 3. **What did it land?** `tier_applied` names each filled number in words for the page, because a
   *    floor that appeared in a box the landlord left empty is a promise the platform just made on
   *    their behalf and they are entitled to see it spelled out.
   *
   * @returns {Promise<{listing: object, errors: object, requeued: object|null,
   *                    tier_applied: string[], tier_note: string}>}
   */
  async savePricing(landlordId, listingId, payload, { actor = null, price = null } = {}) {
    if (!this.listingService) {
      throw HttpError.conflict('Pricing cannot be saved here: the listing module is not wired');
    }
    // Read through the listing module, not `#owned`: this save has to carry the fields the pricing
    // screen never shows, and the row the edit page reads is the one that has all of them.
    const listing = await this.listingService.get(landlordId, listingId);
    // Offer-taking needs both halves of the gate. A landlord off the allowlist can still save the
    // rest of the listing — the form is one record — but the mode is forced back to `fixed`, so a
    // build that switched the flag off mid-edit cannot leave a listing asking for offers nobody
    // will answer.
    if (!this.enabledFor(landlordId)) payload = { ...payload, pricing_mode: 'fixed' };
    // The landlord's own form posts only this section, so the asking price travels with it: the
    // floor's "not above the asking price" rule needs the number the seeker reads, and a save that
    // wrote nothing else about the rent cannot trip the review rule.
    if (payload.rent_zar === undefined || payload.rent_zar === null || payload.rent_zar === '') {
      payload = { ...payload, rent_zar: listing.rent_zar };
    }
    const mode = payload.mode === 'full' ? 'full' : 'draft';
    // `full` is the listing form posting its own whole record. `draft` is this screen posting one
    // section — and a draft save still writes every column the listing validator lands on, so the
    // rest of the unit is carried in from the row rather than defaulted away under the landlord.
    const body = mode === 'full'
      ? payload
      : { ...NegotiationService.carryFields(listing), ...payload };

    // ---- §3: the tier, claimed and asked about before the save.
    const tier = PricingTier.normalize(
      Object.prototype.hasOwnProperty.call(payload, 'pricing_tier') ? payload.pricing_tier : listing.pricing_tier,
    );
    const claimsTier = Object.prototype.hasOwnProperty.call(payload, 'pricing_tier');
    // The account half of Premium's condition is only readable on the path that has a session.
    // `identity.user()` answers with a public card — name, role, avatar — and the account service
    // keeps verification off it on purpose, so a staff save cannot see the landlord's flag from
    // here. Refusing Premium to staff would be a rule the brief does not state; granting it in
    // silence would be a claim nobody checked. It is answered as the third thing: checked where it
    // can be, and said out loud where it cannot.
    //
    // "staff path" is the grant plus the ownership question (`actsAsStaff`), not the role word (#59): an
    // administrator whose row says `admin` was on the checked branch and refused on a claim this service could
    // not read, while a back-office member whose own listing this is was not — the sentence below is only true
    // of a save made on somebody else's behalf.
    const isStaff = IdentityClient.actsAsStaff(actor, landlordId);
    const check = PricingTier.eligibility(tier, {
      verified: isStaff ? true : !!(actor && actor.is_verified === true),
      photos: Number(listing.photo_count) || 0,
    });
    if (claimsTier && !check.ok) {
      return {
        listing: null, errors: { pricing_tier: check.message }, warnings: {}, review: null, mode,
        tier_applied: [], tier_note: check.message,
      };
    }
    const tierNote = claimsTier && isStaff && PricingTier.of(tier).requiresVerification
      ? `Premium was saved on a staff path, where this service cannot read the landlord's `
        + 'verification from the account service. The photographs were checked.'
      : '';

    // Fill the blanks the landlord left, but only on their explicit ask — see the docblock.
    const wantsDefaults = claimsTier && NegotiationService.flag(body.tier_defaults);
    const filled = wantsDefaults
      ? PricingTier.applyDefaults({
        asking: Number(body.rent_zar),
        floor: Object.prototype.hasOwnProperty.call(body, 'price_floor_zar') ? body.price_floor_zar : null,
        cap: Object.prototype.hasOwnProperty.call(body, 'price_cap_zar') ? body.price_cap_zar : null,
        tier,
      })
      : { applied: [] };
    // Written back as numbers the validator will see, so §2's own cross-checks ("no floor above the
    // asking price", "auto-accept at or above the floor") run on the final figure rather than on the
    // box the landlord left empty. A field the fill declined to answer is left out of the body, so it
    // stays out of the write instead of becoming an explicit NULL under the landlord.
    const priced = { ...body };
    if (filled.price_floor_zar !== null && filled.price_floor_zar !== undefined && filled.price_floor_zar !== '') {
      priced.price_floor_zar = filled.price_floor_zar;
    }
    if (filled.price_cap_zar !== null && filled.price_cap_zar !== undefined && filled.price_cap_zar !== '') {
      priced.price_cap_zar = filled.price_cap_zar;
    }

    const saved = await this.listingService.save(landlordId, priced, { mode, listingId, actor, price });
    return { ...saved, tier_applied: filled.applied, tier_note: tierNote };
  }

  /**
   * A checkbox, from either transport: HTML posts `on` and omits the key when the box is clear, and
   * a JSON client sends a real boolean or a string. Anything else — including `''` and `off` — reads
   * as "not asked", because a default that lands on a refusal is a default the landlord never gave.
   */
  static flag(value) {
    if (value === true) return true;
    const raw = String(value ?? '').trim().toLowerCase();
    return raw === 'on' || raw === 'true' || raw === '1' || raw === 'yes';
  }


  /**
   * The fields a section save must bring with it — and, just as deliberately, the fields it must
   * not. A draft save writes every column the listing validator lands on, so anything the validator
   * defaults has to be carried or it is wiped under the landlord: an omitted title is refused, but
   * an omitted description, address, city, map pin, period or acceptance letter is written as
   * nothing at all, and an omitted `type_id` is written as NULL.
   *
   * Three fields are left out because the validator only touches them when the key is present, so
   * silence is safe and speech is not: `available_from` (a live unit advertised from last month
   * would make the §L4 date gate refuse a pricing save that changed nothing about the date),
   * `property_id` and `approval_channels`. The same reason keeps `amenities`, `photos` and `status`
   * out: the row also carries them, and a pricing form that posted them back would rewrite the
   * gallery, the review log and the amenities from a screen that has no business with any of them.
   */
  static CARRY_FIELDS = ['title', 'description', 'address', 'city', 'lat', 'lng', 'capacity',
    'rooms', 'bathrooms', 'area_sqm', 'deposit_zar', 'period', 'type_id', 'approval_letter'];

  static carryFields(listing) {
    const carry = {};
    for (const key of NegotiationService.CARRY_FIELDS) {
      if (listing[key] !== undefined) carry[key] = listing[key];
    }
    return carry;
  }

  /**
   * What a listing offers, in the shape `services/web` needs for the card and the offer form.
   *
   * `can_offer` is the answer to three questions at once — the flag, the allowlist, and the
   * landlord's own mode — because a card that asks a seeker for a number the machine will refuse is
   * worse than a card that says "Apply".
   *
   * @returns {{mode: string, asking_zar: number, suggested: {low: number, high: number}, ...}}
   */
  pricingFor(listing) {
    const rules = this.rules(listing);
    const asking = rules.asking;
    const offerable = String(listing.pricing_mode || 'fixed') !== 'fixed'
      && this.enabledFor(listing.landlord_id);
    return {
      mode: String(listing.pricing_mode || 'fixed'),
      tier: String(listing.pricing_tier || 'standard'),
      asking_zar: asking,
      period: String(listing.period || 'month'),
      deposit_zar: NegotiationService.moneyOrNull(listing.deposit_zar),
      min_lease_months: Number(listing.min_lease_months) || 0,
      can_offer: offerable,
      suggested: offerable ? {
        low: NegotiationService.suggestedFloor(asking, listing.pricing_tier),
        high: asking,
      } : null,
      max_rounds: rules.maxRounds,
      turn_hours: rules.turnHours,
      // §4's reply style, in the shape web renders its promises from: 0 is "every offer comes to me",
      // any other number is the hours a seeker's offer will sit unexamined. Without it the listing
      // page would keep saying "the landlord answers within 24 hours" over a 48-hour collection.
      collect_hours: rules.collectHours,
    };
  }

  /**
   * R2 400 rather than R2 333.33: the hint is a round number a person would type.
   *
   * The window is the tier's (§3), so a `flexible` unit is hinted from further back than a `premium`
   * one — which is what a landlord choosing that tier is agreeing to. `PricingTier.FALLBACK` stands in
   * for a row that never set one, and the asking price is the only input, never the floor.
   */
  static suggestedFloor(asking, tier = null) {
    return PricingTier.suggestedLow(asking, tier || PricingTier.FALLBACK,
      { step: NegotiationService.SUGGESTED_STEP });
  }

  /**
   * A listing's pricing, read straight from the unit rather than from a thread.
   *
   * This is what `services/web` asks before it decides a card says "Apply at R6 500" or
   * "Make an offer": the answer needs the listing's own landlord, because the rollout allowlist is
   * a property of the account and not of the row.
   *
   * @returns {Promise<{listing: object, pricing: object}>}
   */
  async pricingOfListing(listingId) {
    const listing = await this.#owned(listingId);
    return { listing, pricing: this.pricingFor(listing) };
  }

  // ============================================================ opening a thread

  /**
   * A seeker's first offer, which is also the moment a thread exists.
   *
   * @param {{listingId: number| string, applicantId: number, applicationId?: number,
   *          payload: object, seekerArea?: string}} input
   *   `applicationId` is what `services/web` passed back from its own application insert: the
   *   thread must point at the row the landlord decides, and the seeker's flow is the only place
   *   that knows whether it was made just now or three weeks ago.
   * @returns {Promise<{thread: object, outcome: string, decided_by: string, charge: object|null}>}
   */
  async open({ listingId, applicantId, applicationId = null, payload = {}, seekerArea = '' }) {
    const listing = await this.#owned(listingId);
    if (!this.enabledFor(listing.landlord_id)) {
      throw HttpError.forbidden('This landlord is not taking offers right now');
    }
    if (String(listing.pricing_mode || 'fixed') === 'fixed') {
      throw HttpError.conflict('That listing is priced at a fixed rent, so there is nothing to offer');
    }
    const { values, errors } = Validators.offer(payload);
    this.#checkLease(values, listing, errors);
    if (Object.keys(errors).length) throw HttpError.validation(errors, 'The offer could not be sent');

    // A thread hangs off a real application row. Reusing the pair's existing one is the duplicate
    // guard web already had; making a bare pending row is the offer-only case, and its personal
    // details arrive through the disclosure token the same flow already issued.
    const existing = applicationId
      ? await this.#applicationFor(applicantId, applicationId)
      : await this.applications.findForPair(applicantId, listingId);
    // A seeker whose application this landlord has already answered cannot open a second one by
    // offering: `UNIQUE (listing_id, applicant_id)` means one row per pair for ever, so an offer on
    // a declined place would be a negotiation whose application can never be accepted. Said plainly,
    // because "your application was declined" and "you cannot offer here" read as two different
    // refusals to the person who just got a no.
    if (existing && existing.status !== 'pending') {
      throw HttpError.conflict(
        `Your application for this listing is already ${existing.status}, `
        + 'so there is nothing left to offer on it.',
      );
    }
    // An agreed rent is agreed. The application behind it deliberately stays `pending` (brief §2:
    // the landlord still approves or declines the person on their own list), so the check above
    // cannot see this state, and `negotiation_one_live_per_pair` only blocks a second *live*
    // thread. Without this read a seeker who was answered yes could bid again, and one listing
    // would hold two numbers claiming to be that applicant's price.
    const settled = await this.negotiations.agreedForPair(listingId, applicantId);
    if (settled) {
      throw HttpError.conflict(
        'You already have an agreed rent on this listing, so there is nothing left to offer on it. '
        + 'The landlord still has to approve the application itself, and the agreed price is on '
        + 'your offer page.',
      );
    }
    // `DO NOTHING` rather than an upsert: a double press loses the race and re-reads the row that
    // won it, which is the same application the first press attached to.
    const target = existing
      || await this.applications.createFromOffer(applicantId, Number(listingId), {
        message: values.message || '',
        moveInDate: values.move_in_date || null,
      })
      || await this.applications.findForPair(applicantId, listingId);
    if (!target) throw HttpError.conflict('That offer could not be attached to an application');

    const cap = Number(this.config.pricing.maxOpenOffers) || 5;
    const open = await this.negotiations.openCountForApplicant(applicantId);
    if (open >= cap && !(await this.negotiations.liveForPair(listingId, applicantId))) {
      throw HttpError.conflict(
        `You already have ${open} open negotiations, and the platform caps it at ${cap}. `
        + 'Answer or withdraw one to start another.',
      );
    }

    const rules = this.rules(listing);
    // §4's other reply style, decided before the automatic rules get a say: a landlord who is
    // collecting offers has not asked to be answered yet, so a number that clears auto-accept waits
    // for the window like everybody else. Running the rule at the first press would accept this
    // seeker's R9,000 while four better offers are still on their way in, and the brief's "collect
    // offers for 48 hours and choose the best" would be a sentence about a form field that does
    // nothing. The window is evaluated on read once it passes — see `#endCollection`.
    const collectUntil = NegotiationService.collectsUntil(rules.collectHours);
    const auto = collectUntil ? null : NegotiationService.autoDecision(values.rent_zar, rules);

    const written = await this.db.tx(async (client) => {
      // A rule's yes still has to win the room: if another seeker's agreement is already on this
      // unit, this thread opens rejected rather than becoming a second accepted row and a second
      // holding fee. The lock is taken before the read so the race is decided, not sampled.
      const taken = auto === 'auto_accepted'
        ? await this.#agreedElsewhere(client, listingId, target.id)
        : null;
      const decision = taken ? 'auto_rejected' : auto;
      const status = decision ? NegotiationService.OUTCOME_STATUS[decision] : 'awaiting_landlord';
      const { id, created } = await this.negotiations.insert({
        listingId, applicantId, landlordId: listing.landlord_id, applicationId: target.id,
        seekerArea, status,
        // A collecting thread is deliberately left with no turn clock: a 24-hour deadline that dies
        // inside a 48-hour window would expire the offer while the landlord is still, correctly,
        // waiting for more of them to arrive. The window is the clock until it passes.
        turnExpiresAt: decision || collectUntil ? null : NegotiationService.expiresAt(rules.turnHours),
        collectUntil,
      }, client);
      if (!created) return { id, duplicate: true };

      const offer = await this.negotiations.insertOffer({
        negotiationId: id, round: 1, authorRole: 'applicant', authorId: applicantId,
        rentZar: values.rent_zar, depositZar: values.deposit_zar, leaseMonths: values.lease_months,
        moveInDate: values.move_in_date, message: values.message,
        outcome: decision || 'open',
      }, client);
      // `quoted` is the number the seeker opened on. It is written before anything else so §6's
      // dispute — "what did they see when they applied" — has an answer even if the thread is
      // never agreed, and `price_source` stays `listed` until a number is actually agreed.
      // An offer the rule accepted at the first press IS agreed, though: the same lock the human
      // accept writes has to land here too, or an acceptance letter quotes the listing's rent while
      // the seeker is holding a price the machine said yes to.
      await this.negotiations.lockPrice(target.id, decision === 'auto_accepted'
        ? { quoted: values.rent_zar, agreed: values.rent_zar }
        : { quoted: values.rent_zar }, client);
      await this.events.record('offer.created', applicantId, {
        negotiation_id: String(id), listing_id: String(listingId), listing_title: listing.title,
        landlord_id: String(listing.landlord_id), applicant_id: String(applicantId),
        offer_id: String(offer.id), round: 1, rent_zar: values.rent_zar,
        auto: decision || null, status,
        // Which of §4's two reply styles this offer walked into, in the log the staff page reads:
        // `null` says the landlord wanted answers as they arrived, a timestamp says it deferred them
        // all to this instant. Without it a staff member cannot tell "the rule said no" apart from
        // "nobody has asked the rule yet".
        collect_until: collectUntil ? collectUntil.toISOString() : null,
      }, client);
      return { id, duplicate: false, offer, decision, status, taken: taken !== null };
    });

    if (written.duplicate) {
      // A retry of an offer that already landed is not an error to show a seeker: the thread exists
      // and says the same thing. They get the live thread and the flag, and the UI stops there.
      const again = await this.negotiations.find(written.id);
      return {
        thread: await this.#present(again, { forRole: 'applicant' }), outcome: again.status,
        decided_by: 'applicant', charge: null, duplicate: true,
      };
    }

    Logger.info(`negotiation ${written.id} opened on listing ${listingId} at R${values.rent_zar} `
      + `${written.decision ? `(${written.decision})` : collectUntil ? '(collecting offers)' : '(awaiting landlord)'}`);
    // The fee is the first thing an auto-accept needs, and it runs after the commit: a down
    // payments service must not undo the agreement the seeker just got. `written.decision` is the
    // one taken under the listing lock, so a thread that lost the room raises no fee.
    const charge = written.decision === 'auto_accepted' ? await this.chargeHoldingFee(written.id) : null;
    // Read again, after the money, for one reason: `advance` returns the raw `negotiation` row and
    // the fee stamp lives there, while the shape both the page and web render is the joined one.
    // Cheaper than assembling a partial row by hand, and it cannot present a thread whose listing
    // was re-priced in the meantime as the listing the seeker offered on.
    const thread = await this.negotiations.find(written.id);
    // The words follow the money when there is money to follow: `offer.accepted` quotes the fee, so
    // the notice carries the checkout link instead of a sentence about a fee nobody can pay.
    await this.#announce(thread, written.decision || 'received', {
      // A rule's yes that found the room already taken says so in the same words the collection
      // sweep uses, because it is the same fact: somebody else agreed first.
      note: written.taken ? NegotiationService.TAKEN_NOTE : '',
      amount: values.rent_zar,
      payUrl: (charge && charge.charge ? charge.charge.url : '') || '',
      // An offer the rule answered never appears as the thread's open offer, so the number the
      // seeker wrote travels with the notice instead of being read back off a row that has moved on.
      offer: written.offer,
    });
    return {
      thread: await this.#present(thread, { forRole: 'applicant' }),
      outcome: written.status,
      decided_by: written.decision ? 'auto' : 'landlord',
      charge: charge ? charge.charge : null,
    };
  }

  // ============================================================ reading a thread

  /**
   * Rows grouped per listing for the landlord's offers page: newest thread first per unit.
   *
   * The threads come out already in `toApi` shape, because the page needs `can_counter` and
   * `hours_left` and the brief's rule is that an interface renders what the machine computed rather
   * than re-deriving it. A row that has been settled no longer has an open offer, so its number
   * comes from the application's agreed price — which is the same fact the API hands a phone.
   *
   * Each group is then annotated with Phase 4's comparison (`compareOffers`), because a landlord who
   * chose "choose the best" has to be able to see what the best was: the sweep answers a unit's
   * offers from a queue the page never shows, so without this the queue would look like N unrelated
   * threads that happened to be answered in a different order than the landlord reads them.
   */
  async groupedForLandlord(landlordId, { status = null, listingId = null } = {}) {
    const rows = await this.forLandlord(landlordId, { status, listingId });
    const byListing = new Map();
    for (const row of rows) {
      const key = String(row.listing_id);
      if (!byListing.has(key)) {
        byListing.set(key, {
          listing_id: row.listing_id,
          listing_title: row.listing_title,
          listing_city: row.listing_city,
          listing_rent: row.listing_rent,
          listing_status: row.listing_status,
          pricing_mode: row.pricing_mode,
          threads: [],
        });
      }
      byListing.get(key).threads.push(this.toApi(row, { forRole: 'landlord' }));
    }
    const groups = [...byListing.values()];
    for (const group of groups) group.comparison = NegotiationService.compareOffers(group.threads);
    return { groups, total: rows.length };
  }

  /**
   * The number a thread is standing on, in the order the platform already uses for it: the offer on
   * the table while the thread is live, the agreed rent once it reached one, and the number the
   * seeker opened on after that — §6 keeps `quoted_rent_zar` even when the thread dies, which is why
   * a declined comparison can still be listed with its own figure instead of a blank.
   *
   * `amount_zar` is the same reading done once in `toApi`, and is used whenever the thread came
   * through `toApi`: the desk and the sentence have to print the figure the other one ranked by, and
   * two orders of `??` in two places is how they would stop agreeing.
   */
  static offerNumber(thread) {
    const open = thread.amount_zar
      ?? (thread.open_offer && thread.open_offer.rent_zar);
    const value = open ?? thread.application?.agreed_rent_zar ?? thread.application?.quoted_rent_zar;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  /**
   * The order Phase 4's sweep decides in, spelled once so the queue the landlord reads and the
   * decision the rule took name the same winner: highest number on the table, then the offer that
   * has been waiting longest, then the thread id.
   *
   * `dueForListing` writes this in SQL and `bestFirst` writes it here against `toApi` shapes — the
   * two are kept in step by `test/best-offer.test.js`, which runs both over the same rows and
   * compares the answers. A page that ranked them differently would be a page that contradicts the
   * machine about which offer it should have taken, which is worse than no ranking at all.
   *
   * The SQL half orders on the open offer alone; this half falls back to §6's remembered number, so
   * a desk can list a thread that has already been answered rather than leaving a hole in the queue.
   * The two still pick the same winner, because a thread that is due an answer is by definition
   * `awaiting_landlord` with a live offer on it: every path that settles an offer moves the thread's
   * status in the same write, so no thread the sweep reads is one the fallback would have to reach
   * for. Where they could disagree is exactly where the sweep is not allowed to speak.
   *
   * @returns {number} negative when `a` is the better offer
   */
  static bestFirst(a, b) {
    const rent = (t) => NegotiationService.offerNumber(t) || 0;
    const at = (t) => (t.open_offer && t.open_offer.created_at
      ? new Date(t.open_offer.created_at).getTime() : Number.MAX_SAFE_INTEGER);
    if (rent(b) !== rent(a)) return rent(b) - rent(a);
    if (at(a) !== at(b)) return at(a) - at(b);
    return Number(a.id) - Number(b.id);
  }

  /**
   * What was compared, in the words the landlord's queue prints, computed from the rows already in
   * hand — no second read, because a number the page fetched itself is a number it can be wrong
   * about a minute later.
   *
   * Returns null for a unit with one thread (there is nothing to compare, and a page that invents a
   * ranking for one row reads like a rule nobody explained) and never names the floor, another
   * seeker's identity in the sentence, or a holding fee: the same rules the notices follow. When the
   * desk is filtered — `?status=awaiting_landlord` hides the thread that was agreed — the sentence is
   * still true of the offers it counts, because it counts only the ones in view.
   *
   * @param {object[]} threads the `toApi` shape, as the group holds it
   */
  static compareOffers(threads) {
    if (threads.length < 2) return null;
    const numbered = threads.filter((thread) => NegotiationService.offerNumber(thread) !== null);
    if (!numbered.length) return null;
    const waiting = threads.filter((thread) => thread.live && thread.open_offer);
    const ranked = [...numbered].sort(NegotiationService.bestFirst);
    const best = ranked[0];
    const agreed = threads.find((thread) => thread.status === 'accepted');
    // The marker is a label on the row, not a second decision: the sweep has already answered (or
    // not) by the time a page renders, and a landlord who sees "highest" on the second row learns
    // that the rule did not take it — which is the difference between a queue and a refusal nobody
    // explained.
    for (const thread of threads) {
      thread.is_best_offer = NegotiationService.offerNumber(thread) !== null
        && String(thread.id) === String(best.id);
    }
    const head = waiting.length
      ? `${waiting.length} of ${numbered.length} offers on this unit `
        + `${waiting.length === 1 ? 'is' : 'are'} still waiting on an answer`
      : `${numbered.length} offers were collected on this unit`;
    // When the agreement and the best offer are the same row — which is what the sweep is for — the
    // second figure would repeat the first word for word ("R7 500 is the highest, and R7 500 has
    // already been agreed"). A landlord reading that twice is left wondering whether two numbers were
    // weighed, so the same fact is said once. They diverge only when the landlord answered a different
    // thread by hand, and then naming both figures is the whole point.
    const agreedMoney = agreed ? AcceptanceLetter.money(NegotiationService.offerNumber(agreed)) : '';
    const sameRow = Boolean(agreed) && String(agreed.id) === String(best.id);
    return {
      waiting: waiting.length,
      offers: numbered.length,
      threads: threads.length,
      still_collecting: threads.filter((thread) => thread.collecting).length,
      best_negotiation_id: best.id,
      best_rent_zar: NegotiationService.offerNumber(best),
      agreed_negotiation_id: agreed ? agreed.id : null,
      agreed_rent_zar: agreed ? NegotiationService.offerNumber(agreed) : null,
      // Highest first, so the desk can list the offers in the order they were weighed rather than
      // the order the threads were last touched.
      ranked: ranked.map((thread) => ({
        negotiation_id: thread.id,
        applicant_name: thread.applicant?.name || '',
        rent_zar: NegotiationService.offerNumber(thread),
        status: thread.status,
        waiting: Boolean(thread.live && thread.open_offer),
      })),
      sentence: `${head}. ${AcceptanceLetter.money(NegotiationService.offerNumber(best))}`
        + ' is the highest'
        + (agreed ? (sameRow ? ', and it' : `, and ${agreedMoney}`)
          + ' has already been agreed' : '')
        + '.',
    };
  }

  async forLandlord(landlordId, { status = null, listingId = null } = {}) {
    const rows = await this.#settleAll(
      await this.negotiations.listForLandlord(landlordId, { status, listingId }),
    );
    return this.#hydrate(rows, 'landlord');
  }

  async getForLandlord(landlordId, negotiationId) {
    const row = await this.negotiations.findOwned(landlordId, negotiationId);
    if (!row) throw HttpError.notFound('That negotiation is not on one of your listings');
    return this.#present(await this.#fresh(row), { forRole: 'landlord' });
  }

  /** The applicant's own list, which `services/web` renders from this data rather than a copy. */
  async forApplicant(applicantId, { status = null } = {}) {
    const rows = await this.#settleAll(await this.negotiations.listForApplicant(applicantId, { status }));
    return this.#hydrate(rows, 'applicant');
  }

  async getForApplicant(applicantId, negotiationId) {
    const row = await this.negotiations.findForApplicant(applicantId, negotiationId);
    if (!row) throw HttpError.notFound('You have no negotiation with that id');
    return this.#present(await this.#fresh(row), { forRole: 'applicant' });
  }

  async pendingSummary(landlordId) {
    return this.negotiations.pendingSummary(landlordId);
  }

  /**
   * §5's "landlord reply time" for a page of units, answered in one call.
   *
   * This is a shape rather than a decision. The arithmetic is the repository's grouped read (every
   * seeker who ever offered here, measured from their first offer to the landlord's first own move),
   * and the *words* belong to `services/web`, because the page that prints them ranks this signal
   * against two others and that weighting is a seeker-facing choice, not something the machine that
   * answered the offers should decide. A pass-through also keeps the one honest sentence available: an
   * id missing from the map means "nobody has offered on this unit", which is a fact about the data.
   *
   * @param {Array<number|string>} listingIds
   * @returns {Promise<Map<string, object>>} keyed by listing id
   */
  async responseTimes(listingIds) {
    return this.negotiations.responseTimes(listingIds);
  }

  /** The cap and the current count, for a web form that has to say "you are at your limit" first. */
  async openCount(applicantId) {
    const count = await this.negotiations.openCountForApplicant(applicantId);
    return { count, cap: Number(this.config.pricing.maxOpenOffers) || 5 };
  }

  // ============================================================ replying

  /**
   * The landlord's answer to a seeker's offer, from the portal's own page.
   * @param {{id: string, role: string}} actor
   */
  async landlordDecide(landlordId, negotiationId, payload, actor) {
    const thread = await this.negotiations.findOwned(landlordId, negotiationId);
    if (!thread) throw HttpError.notFound('That negotiation is not on one of your listings');
    await this.#fresh(thread);
    if (thread.status !== 'awaiting_landlord') {
      throw HttpError.conflict(thread.status === 'awaiting_applicant'
        ? 'That thread is waiting on the applicant, not on you'
        : `That negotiation is already ${thread.status}`);
    }
    const action = NegotiationService.action(payload.action ?? payload.decision);
    if (action === 'counter') return this.counter(negotiationId, 'landlord', landlordId, payload);
    return this.#close(thread, 'landlord', action === 'accept' ? 'accepted' : 'rejected', actor, payload);
  }

  /**
   * The applicant's answer, reached only over the internal API: `services/web` renders the seeker's
   * page, portal keeps the machine.
   * @param {{id: string, role: string}} actor the seeker, as account's grant names them
   */
  async applicantRespond(applicantId, negotiationId, payload, actor) {
    const thread = await this.negotiations.findForApplicant(applicantId, negotiationId);
    if (!thread) throw HttpError.notFound('You have no negotiation with that id');
    await this.#fresh(thread);
    const action = NegotiationService.action(payload.action ?? payload.decision);
    // Walking away is not an answer to whoever holds the turn, so it is not gated on the turn. The
    // open-offer cap is why: its own message tells a seeker to "answer or withdraw one", and a
    // withdraw that had to wait for the landlord's turn is a door that only opens from the other
    // side — the cap would be a trap the platform cannot let its way out of. Accept and counter do
    // answer a number on the table, so they stay on-turn, and a closed thread refuses either way.
    if (action === 'withdraw') {
      if (!NegotiationService.LIVE.includes(thread.status)) {
        throw HttpError.conflict(`That negotiation is already ${thread.status}`);
      }
    } else if (thread.status !== 'awaiting_applicant') {
      throw HttpError.conflict(thread.status === 'awaiting_landlord'
        ? 'That thread is waiting on the landlord, not on you'
        : `That negotiation is already ${thread.status}`);
    }
    if (action === 'counter') return this.counter(negotiationId, 'applicant', applicantId, payload);
    return this.#close(thread, 'applicant',
      action === 'accept' ? 'accepted' : 'withdrawn', actor, payload);
  }

  /**
   * A new number on the table, from either chair. The round cap is the first thing checked, because
   * the database's `UNIQUE (negotiation_id, round)` is the backstop rather than the message: a
   * seeker who has run out of rounds deserves to be told to accept or walk, not shown a constraint.
   *
   * A seeker's counter that lands at or above auto-accept is answered by the rule immediately —
   * that is the whole point of setting one, and a landlord who said "accept anything at R6 500"
   * should not be woken by a R6 500 offer. A landlord's own counter is never auto-accepted: the
   * rule answers an offer, not the number they chose to put on the table themselves.
   */
  async counter(negotiationId, role, userId, payload) {
    const thread = role === 'landlord'
      ? await this.negotiations.findOwned(userId, negotiationId)
      : await this.negotiations.findForApplicant(userId, negotiationId);
    if (!thread) throw HttpError.notFound('That negotiation is not yours to answer');
    const listing = await this.#owned(thread.listing_id, role === 'landlord' ? userId : null);
    const rules = this.rules(listing);
    const { values, errors } = Validators.offer(payload, { allowPastDate: true });
    this.#checkLease(values, listing, errors);
    if (Object.keys(errors).length) throw HttpError.validation(errors, 'The counter could not be sent');

    const round = Number(thread.rounds) + 1;
    if (round > rules.maxRounds) {
      throw HttpError.conflict(
        `That was the last round. Accept ${AcceptanceLetter.money(thread.offer_rent_zar)} `
        + 'or withdraw — this thread has no counter left in it.',
      );
    }
    const auto = role === 'applicant' ? NegotiationService.autoDecision(values.rent_zar, rules) : null;
    if (auto === 'auto_rejected') {
      throw HttpError.conflict('A lower number than that is outside the range this landlord will take');
    }
    const written = await this.db.tx(async (client) => {
      // A counter that clears auto-accept is still answered by the room, not only by the rule: if
      // another seeker's agreement is already on this unit, this thread closes rejected instead of
      // becoming a second accepted row with a second holding fee behind it.
      const taken = auto === 'auto_accepted'
        ? await this.#agreedElsewhere(client, thread.listing_id, thread.application_id)
        : null;
      const decision = taken ? 'auto_rejected' : auto;
      const status = decision === 'auto_accepted' ? 'accepted'
        : decision ? NegotiationService.OUTCOME_STATUS[decision] : NegotiationService.NEXT_TURN[role];
      const open = await this.negotiations.openOffer(negotiationId, client);
      if (open) await this.negotiations.settleOffer(open.id, 'countered', client);
      const offer = await this.negotiations.insertOffer({
        negotiationId, round,
        authorRole: role, authorId: userId,
        rentZar: values.rent_zar, depositZar: values.deposit_zar, leaseMonths: values.lease_months,
        moveInDate: values.move_in_date || open?.move_in_date || null,
        message: values.message, outcome: decision || 'open',
      }, client);
      const moved = await this.negotiations.advance(negotiationId, {
        to: status, from: NegotiationService.LIVE, round,
        expiresAt: decision === 'auto_accepted' ? null : NegotiationService.expiresAt(rules.turnHours),
        accepted: decision === 'auto_accepted',
      }, client);
      if (!moved.row) throw HttpError.conflict('That thread moved on while you were replying');
      if (decision === 'auto_accepted') {
        await this.negotiations.lockPrice(moved.row.application_id,
          { agreed: values.rent_zar }, client);
      }
      await this.events.record('offer.countered', userId, {
        negotiation_id: String(negotiationId), listing_id: String(moved.row.listing_id),
        // The raw row `advance` returns carries no joined columns, so the title in the staff-facing
        // outbox line comes from the thread this reply was written against.
        listing_title: thread.listing_title, landlord_id: String(moved.row.landlord_id),
        applicant_id: String(moved.row.applicant_id), offer_id: String(offer.id),
        round, rent_zar: values.rent_zar, by: role,
        auto: decision || null, status: moved.row.status,
      }, client);
      return { offer, status: moved.row.status, decision, taken: taken !== null };
    });

    Logger.info(`negotiation ${negotiationId} round ${round} from ${role} at R${values.rent_zar}`);
    // Money before words, and the thread re-read after both: the notice an auto-accept sends quotes
    // the holding fee and carries its checkout link, and neither exists until payments has answered.
    const charge = written.decision === 'auto_accepted' ? await this.chargeHoldingFee(negotiationId) : null;
    const after = await this.negotiations.find(negotiationId);
    await this.#announce(after, written.decision || 'countered', {
      note: written.taken ? NegotiationService.TAKEN_NOTE : '',
      amount: values.rent_zar, by: role,
      payUrl: (charge && charge.charge ? charge.charge.url : '') || '',
      offer: written.offer,
    });
    return {
      thread: await this.#present(after, { forRole: role }),
      outcome: written.status,
      decided_by: written.decision ? 'auto' : role === 'landlord' ? 'applicant' : 'landlord',
      charge: charge ? charge.charge : null,
    };
  }

  /**
   * Accept, decline or withdraw — the three answers that close a thread, and the only path that
   * locks a price.
   *
   * The settlement is a compare-and-set: `advance` writes only while the row is still in the status
   * this caller read it in. That is what makes a double-click one decision and a concurrent
   * auto-rule the winner, rather than two `accepted_at` timestamps and two holding fees.
   *
   * `accepted` is read off the *status* the outcome maps to rather than off its word. §4's automatic
   * rules answer with `auto_accepted`, and a thread that reached an agreement by rule needs the same
   * timestamp and the same cleared clock as one that reached it by hand; testing the word instead
   * would write `status = 'accepted'` with `accepted_at` still NULL, which is an agreement no
   * acceptance letter can quote.
   */
  async #close(thread, role, outcome, actor, payload = {}) {
    const status = NegotiationService.OUTCOME_STATUS[outcome];
    const accepted = status === 'accepted';
    let note = String(payload.note ?? payload.message ?? '').trim();
    const written = await this.db.tx(async (client) => {
      let decision = outcome;
      let finalStatus = status;
      let acceptedNow = accepted;
      let taken = false;
      if (accepted) {
        // One agreement per room. The listing row is locked before the read, so a human accept
        // that arrives after another seeker's agreement sees it; a rule's yes is downgraded to a
        // rejection (no fee, no second accepted row), while a human is told to decline instead.
        const holder = await this.#agreedElsewhere(client, thread.listing_id, thread.application_id);
        if (holder) {
          if (!outcome.startsWith('auto_')) {
            throw HttpError.conflict(
              'Another seeker has already agreed a rent on this unit, so this offer cannot be '
              + 'accepted. Decline it instead.',
            );
          }
          decision = 'auto_rejected';
          finalStatus = NegotiationService.OUTCOME_STATUS[decision];
          acceptedNow = false;
          taken = true;
          if (!note) note = NegotiationService.TAKEN_NOTE;
        }
      }
      const open = await this.negotiations.openOffer(thread.id, client);
      if (open) {
        // The offer keeps the word the answer was given under, so §4's trail can still tell a rule's
        // yes apart from a human's after the thread has moved on.
        await this.negotiations.settleOffer(open.id,
          acceptedNow ? decision : decision === 'withdrawn' ? 'withdrawn' : 'rejected', client);
      }
      const moved = await this.negotiations.advance(thread.id, {
        to: finalStatus, from: NegotiationService.LIVE, expiresAt: null, accepted: acceptedNow,
      }, client);
      if (!moved.row) {
        throw HttpError.conflict('That negotiation moved on while you were deciding');
      }
      if (acceptedNow) {
        // The number that is agreed is the open offer's — not the listing's, which the landlord is
        // free to re-price tomorrow, and not the seeker's first, which the counters have moved.
        await this.negotiations.lockPrice(moved.row.application_id, {
          agreed: open ? Number(open.rent_zar) : Number(moved.row.offer_rent_zar),
        }, client);
      }
      // The event is named for the state the thread reached, not for the word that got it there, and
      // `auto` says who decided: that is how `open()` and `counter()` already write it, so a rule's
      // yes accepted after §4's collection window sits in the same outbox stream as a human's and is
      // still told apart by the payload rather than by a kind nobody filters on.
      await this.events.record(`offer.${finalStatus}`, String(actor?.id ?? thread.applicant_id), {
        negotiation_id: String(thread.id), listing_id: String(thread.listing_id),
        listing_title: thread.listing_title, landlord_id: String(thread.landlord_id),
        applicant_id: String(thread.applicant_id),
        offer_id: open ? String(open.id) : null,
        rent_zar: open ? open.rent_zar : null,
        by: role, auto: decision.startsWith('auto_') ? decision : null,
        from: thread.status, to: finalStatus, note: note || null,
      }, client);
      // The offer that was just answered travels out of the transaction, because the row that carries
      // its number stops being `open` the moment this closes: every read after this point sees a
      // thread with no open offer, and a notice that says "declined" without a rent in it — or a chat
      // card with an empty payload — reads like a bug to the person who just made a decision.
      return { row: moved.row, offer: open || null, accepted: acceptedNow, decision, taken };
    });

    Logger.info(`negotiation ${thread.id} ${thread.status} -> ${written.row.status} by ${role}`);
    // Money first, then the words, then one fresh read of the whole thread: `advance` returns the raw
    // `negotiation` row, while both the page and `services/web` are handed the joined shape. The fee
    // follows the decision taken under the lock, not the word the caller asked for.
    const charge = written.accepted ? await this.chargeHoldingFee(thread.id) : null;
    const after = await this.negotiations.find(thread.id);
    await this.#announce(after, written.decision, {
      note,
      amount: NegotiationService.moneyOrNull(written.offer && written.offer.rent_zar)
        ?? thread.offer_rent_zar,
      payUrl: (charge && charge.charge ? charge.charge.url : '') || '',
      offer: written.offer,
    });
    return {
      thread: await this.#present(after, { forRole: role }),
      outcome: written.row.status,
      decided_by: role,
      charge: charge ? charge.charge : null,
    };
  }

  // ============================================================ the automatic rules

  /**
   * The landlord's numbers as one object, with the two documented fallbacks applied: no
   * auto-accept means the asking price (an offer at the number on the page needs no discussion),
   * and no auto-reject means the floor.
   *
   * @returns {{asking: number, floor: number|null, autoAccept: number, autoReject: number|null,
   *            maxRounds: number, turnHours: number, collectHours: number}}
   */
  rules(listing) {
    const asking = Number(listing.rent_zar ?? listing.listing_rent) || 0;
    const floor = NegotiationService.moneyOrNull(listing.price_floor_zar);
    const accept = NegotiationService.moneyOrNull(listing.auto_accept_zar);
    const reject = NegotiationService.moneyOrNull(listing.auto_reject_zar);
    return {
      asking,
      floor,
      autoAccept: accept === null ? asking : accept,
      autoReject: reject === null ? floor : reject,
      maxRounds: Number(listing.max_offer_rounds) || 3,
      turnHours: Number(listing.offer_turn_hours) || 24,
      // §4's reply style, stored as the listing's own hours: 0 is "reply as offers arrive" and any
      // other number is "collect for this long and then choose the best". Clamped by the schema's
      // CHECK (0..72); `|| 0` here also covers a row read from a database that predates the column.
      collectHours: Math.max(0, Number(listing.offer_collect_hours) || 0),
    };
  }

  /**
   * Which rule an offer walks into, in the brief's precedence: refuse first, then accept, then ask
   * a human. Order matters twice over — an offer under the floor must never auto-accept even if it
   * clears auto-accept (the CHECK constraint makes that impossible while it exists, and a rule that
   * leans on a constraint is a rule that breaks on the deploy that forgets it), and an offer the
   * landlord called unacceptable should not also be tested against their generosity.
   *
   * @returns {'auto_rejected'|'auto_accepted'|null}
   */
  static autoDecision(rent, rules) {
    const n = Number(rent);
    if (!Number.isFinite(n) || n <= 0) return null;
    if (rules.floor !== null && n < rules.floor) return 'auto_rejected';
    if (rules.autoReject !== null && n < rules.autoReject) return 'auto_rejected';
    if (rules.autoAccept > 0 && n >= rules.autoAccept) return 'auto_accepted';
    return null;
  }

  // ============================================================ the clock

  /** The wall-clock deadline for a turn, in the caller's local terms so the page can subtract it. */
  static expiresAt(hours) {
    return new Date(Date.now() + Math.max(1, Number(hours) || 24) * 3600000);
  }

  /**
   * The instant §4's collection window ends, stamped at opening and never moved afterwards.
   *
   * The window is the listing's setting, but the deadline is the thread's: a landlord who shortens
   * `offer_collect_hours` tomorrow must not lengthen or shorten the 48 hours a seeker was told about
   * when the offer landed. `null` is the only answer a non-collecting listing gets, because a thread
   * with a timestamp on it is a promise about when somebody looks.
   */
  static collectsUntil(hours) {
    const n = Number(hours) || 0;
    return n > 0 ? new Date(Date.now() + n * 3600000) : null;
  }

  static hoursLeft(expiresAt) {
    if (!expiresAt) return 0;
    const at = new Date(expiresAt).getTime();
    return at > Date.now() ? Math.max(1, Math.ceil((at - Date.now()) / 3600000)) : 0;
  }

  /**
   * Turn a lapsed thread into an `expired` one, once. `settled` is what says so: a second reader
   * that arrives mid-expiry gets the closed row and sends nothing, which is why the notice below
   * the transaction and not inside it.
   *
   * A thread whose collection window has passed takes the other branch at the top of the method: it
   * is not lapsing, it is finally being looked at.
   */
  async #fresh(row) {
    if (!row) return row;
    if (!NegotiationService.LIVE.includes(row.status)) return row;
    // §4's collection window is a second clock on the same row, and it is owed its answer before the
    // turn clock means anything: an offer that sat out a 48-hour collection has just met the automatic
    // rules, and the row in this reader's hands is stale the instant that happens.
    if (NegotiationService.collectOver(row)) return this.#endCollection(row);
    if (!NegotiationService.expired(row)) return row;
    const lapsedTurn = NegotiationService.TURNS[row.status];
    const closed = await this.db.tx(async (client) => {
      const open = await this.negotiations.openOffer(row.id, client);
      if (open) await this.negotiations.settleOffer(open.id, 'expired', client);
      const moved = await this.negotiations.advance(row.id, {
        to: 'expired', from: NegotiationService.LIVE, expiresAt: null,
      }, client);
      if (!moved.row) return null;
      await this.events.record('offer.expired', String(moved.row.landlord_id), {
        negotiation_id: String(row.id), listing_id: String(moved.row.listing_id),
        // `advance` hands back the raw row, which has no joined columns on it: the title the staff
        // log reads comes from the joined row this expiry started from.
        listing_title: row.listing_title, landlord_id: String(moved.row.landlord_id),
        applicant_id: String(moved.row.applicant_id), offer_id: open ? String(open.id) : null,
        rent_zar: open ? open.rent_zar : null,
        from: row.status, to: 'expired', who: lapsedTurn,
      }, client);
      return { offer: open || null };
    });
    // Whoever lost the race still has to return a row that says `expired`, so the joined read is
    // repeated rather than the stale one handed back to the page — and the winner reads it too,
    // because the settle above wiped the open offer this thread's numbers came from.
    const thread = await this.negotiations.find(row.id);
    if (closed) {
      Logger.info(`negotiation ${row.id} expired on the ${lapsedTurn}'s turn`);
      await this.#announce(thread, 'expired', {
        who: lapsedTurn,
        amount: NegotiationService.moneyOrNull(closed.offer && closed.offer.rent_zar)
          ?? row.offer_rent_zar,
        offer: closed.offer,
      });
    }
    Object.assign(row, thread || {});
    return row;
  }

  /** `turn_over` is the SQL half of this answer; the JS half is a missing deadline. */
  static expired(row) {
    if (Number(row.turn_over) === 1) return true;
    if (row.turn_expires_at === null || row.turn_expires_at === undefined) return false;
    return new Date(row.turn_expires_at).getTime() <= Date.now();
  }

  /**
   * `collect_due` is the SQL half of this answer; the JS half is the same three facts: a landlord's
   * turn, a window that has passed, and no deadline started behind it.
   *
   * The third is what keeps this from firing every time the page reloads. Once the window has been
   * evaluated the thread owns a turn clock — either the landlord's 24 hours to choose, or nothing,
   * because the automatic rules closed the thread instead — and a row with a clock on it is a row
   * somebody has already answered.
   */
  static collectOver(row) {
    if (Number(row.collect_due) === 1) return true;
    if (row.status !== 'awaiting_landlord' || !row.collect_until) return false;
    if (row.turn_expires_at !== null && row.turn_expires_at !== undefined) return false;
    return new Date(row.collect_until).getTime() <= Date.now();
  }

  /**
   * What the seeker whose number lost the comparison is told. Three things it does not say: the other
   * person's name, their rent, or the landlord's floor — §2 keeps a private limit private, and a
   * declined seeker who is told "R7 500 beat you" has been handed the number to bid next time. The
   * `offer.rejected` template puts this after "They said:", so it is written in the landlord's voice
   * rather than as a system message, and it stays true whether the rule answered or a person did.
   */
  static NOT_BEST_NOTE = 'this unit was offered to the strongest of the offers collected';

  /**
   * What a seeker is told when the sweep found the unit already agreed with somebody else. Names no
   * person and no number, because there is nothing honest to name: the other seeker's rent is their
   * own agreement, and the fee they paid is not this seeker's business.
   */
  static TAKEN_NOTE = 'this unit has already been agreed with another seeker';

  /**
   * The comparison, for the event log rather than for a notice. `#close` already says `by: 'auto'`,
   * and Phase 4 adds the one fact a rule's yes could not previously state — how many offers were
   * standing when it spoke — so a staff read of the trail can tell a cross-thread decision apart.
   *
   * A single offer gets no sentence at all. One-thread listings are the common case, and the trail
   * they write has to read exactly as it did before this phase; otherwise every ordinary auto-accept
   * carries comparison language about a comparison that never happened.
   */
  static bestOfNote(count) {
    const n = Number(count) || 0;
    return n > 1 ? `the best of ${n} collected offers on this unit` : '';
  }

  /**
   * Answer one thread whose claim this pass already holds, and swallow only the race that matters:
   * `#close` refuses a thread that moved while it was being decided, and inside a sweep that is not
   * an outage but a seeker who withdrew or a landlord who clicked decline in the last few
   * milliseconds. Any other error is this caller's to fail on — a sweep that caught a broken notice
   * client would quietly stop telling anybody about anything.
   */
  async #answer(thread, outcome, note = '') {
    try {
      await this.#close(thread, 'auto', outcome, { id: thread.landlord_id }, { note });
      return true;
    } catch (err) {
      if (err instanceof HttpError && err.status === 409) {
        Logger.info(`negotiation ${thread.id} was answered while the collection sweep was deciding`);
        return false;
      }
      throw err;
    }
  }

  /**
   * Give each of the remaining threads in the queue the same answer, one claim at a time.
   *
   * The claims are per thread rather than assumed from the queue, because the queue was read before
   * the winner was answered: anything that happened in between — a withdrawal, a landlord's own
   * decline, a second sweep that got there first — has to be discovered by the write, not by a
   * remembered list. A thread whose claim does not land is a thread nobody should be told about
   * twice, and its own `#close` would refuse it anyway.
   *
   * This is deliberately not one transaction. The answers are independent, any one of them can lose
   * its race, and a sweep that rolled the winner's agreement back because the third decline went
   * wrong would be worse than the notices it might drop.
   */
  async #answerSet(threads, outcome, note = '') {
    let answered = 0;
    for (const thread of threads) {
      // eslint-disable-next-line no-await-in-loop
      const claimed = await this.negotiations.startTurnAfterCollection(
        thread.id, NegotiationService.expiresAt(this.rules(thread).turnHours),
      );
      if (!claimed.settled) continue;
      // eslint-disable-next-line no-await-in-loop
      if (await this.#answer(thread, outcome, note)) answered += 1;
    }
    return answered;
  }

  /**
   * Run what §4's collection style deferred, exactly once, on the read that noticed the window had
   * passed. There is no scheduler to do this on a B1 App Service, so the first person to look at the
   * thread is the one who evaluates the queue — which is why the claim is a compare-and-set rather
   * than a read-then-write.
   *
   * Phase 4 moved the decision from the row that happened to be read to the unit it belongs on. A
   * landlord who chose the collection style chose, in §4's words, to "collect offers for 48 hours and
   * **choose the best**", and a per-thread rule can only ever answer the one number it is standing
   * on. So the sweep reads every thread on this listing whose window has closed — `dueForListing`,
   * best offer first — and gives the set one answer. Windows are still per thread (two seekers an
   * hour apart are due an answer an hour apart), which means the sweep runs at each of those instants
   * and compares whatever has arrived by then.
   *
   * Four outcomes, in the brief's precedence:
   *
   * 1. the unit is already agreed with somebody else, so the whole queue is declined. Nothing in the
   *    schema stops two accepted threads on one listing — `negotiation_one_live_per_pair` only blocks
   *    a second *live* thread for the same *pair* — so this read is the guard, and it is the only
   *    one. Without it, two seekers an hour apart could both be agreed to one room and both charged a
   *    holding fee for it;
   * 2. the best offer clears auto-accept, and the rule answers it now through the same `#close` a
   *    human answer takes, so the holding fee, the price lock, the event and both notices are the ones
   *    §4 already specifies rather than a second implementation of them. The rest of the queue is
   *    declined in the same pass, in the landlord's own words and with no second fee;
   * 3. the *best* number misses the landlord's refuse line, which means every number in the queue
   *    does: the set is one comparison, so it gets §4's one refusal, and no sentence names the floor;
   * 4. the numbers are in the landlord's range, so it is *their* turn on all of them. Each thread is
   *    claimed, gets its ordinary 24-hour clock, and is asked once. A thread still inside its own
   *    window cannot be claimed at all — `COLLECT_DUE_SQL` is in the claim's WHERE — so a sweep can
   *    never start a countdown the seeker was not told about;
   *
   * and, underneath all four: whoever loses the claim on the winner sends nothing and changes
   * nothing. The winner is chosen by a deterministic order, so racing readers name the same row and
   * that row's compare-and-set is what makes the listing-wide decision happen once. The row a losing
   * reader hands back is the row as it stood when its own read ran, so a page can briefly render
   * `awaiting_landlord` while the winner is still writing the agreement — the accepted cost of doing
   * this without a scheduler, and the next read of that thread shows the answer.
   *
   * Reusing `#close` costs a joined re-read it does not strictly need; a window is answered once per
   * thread, and the alternative was two code paths that have to agree about money forever.
   */
  async #endCollection(row) {
    const due = await this.negotiations.dueForListing(row.listing_id);
    // No queue means the sweep has already answered this unit: every thread it found now owns an
    // answer deadline or a closed status, which is what takes `collect_due` off them. This is the
    // branch that stops `#settleAll` re-running the rules once the first row of a page has spoken.
    if (!due.length) {
      Object.assign(row, await this.negotiations.find(row.id) || {});
      return row;
    }
    const winner = due[0];
    const rest = due.slice(1);
    // Claim before deciding, and claim the *winner* rather than the row this reader came for. That is
    // what lets a per-thread claim settle a per-listing decision: `dueForListing` orders the queue by
    // three fixed keys, so every reader standing at this instant names the same row, one of them wins
    // its claim, and the losers walk away without touching anybody's thread.
    const claimed = await this.negotiations.startTurnAfterCollection(
      winner.id, NegotiationService.expiresAt(this.rules(winner).turnHours),
    );
    // Re-read either way, and read the *joined* row rather than the raw one the claim returns: the
    // page that triggered this is about to render `collecting`, `hours_left` and the whole offer trail
    // off this row, and the claim has just changed the clock every one of those is measured against.
    Object.assign(row, await this.negotiations.find(row.id) || {});
    if (!claimed.settled) return row;

    const agreed = await this.negotiations.agreedForListing(row.listing_id);
    if (agreed) {
      // The winner is answered directly because this pass holds its claim; the rest each claim
      // themselves on the way out.
      await this.#answer(winner, 'rejected', NegotiationService.TAKEN_NOTE);
      const declined = 1 + await this.#answerSet(rest, 'rejected', NegotiationService.TAKEN_NOTE);
      Logger.info(`negotiation ${winner.id} collection window closed on a unit already agreed with `
        + `applicant ${agreed.applicant_id}: ${declined} offer(s) declined`);
      Object.assign(row, await this.negotiations.find(row.id) || {});
      return row;
    }

    const decision = NegotiationService.autoDecision(winner.offer_rent_zar, this.rules(winner));
    if (decision) {
      // The comparison is only ever *said* on a yes. `#close`'s one `note` becomes both the event's
      // note and the notice's reason, and a refusal already has §4's sentence — "outside the
      // landlord's range" — which a line about how many offers were weighed would have buried.
      await this.#answer(winner, decision, decision === 'auto_accepted'
        ? NegotiationService.bestOfNote(due.length) : '');
      // The queue lost to its own best offer, so what it is told depends on why it lost: an
      // out-of-range number gets §4's existing refusal, an in-range one gets the comparison. Either
      // way the fee stays singular, because only the thread that reached a number raises one.
      const declined = 1 + await this.#answerSet(rest,
        decision === 'auto_accepted' ? 'rejected' : 'auto_rejected',
        decision === 'auto_accepted' ? NegotiationService.NOT_BEST_NOTE : '');
      Logger.info(`negotiation ${winner.id} collection window closed on ${due.length} offer(s): `
        + `${winner.offer_rent_zar} answered by rule ${decision}, ${declined} declined`);
      Object.assign(row, await this.negotiations.find(row.id) || {});
      return row;
    }

    Logger.info(`negotiation ${winner.id} collection window closed: `
      + `${due.length} offer(s) on this unit for the landlord to choose between`);
    for (const thread of due) {
      // The winner's clock is the one this pass already started; the others are asked for their own
      // claim, and one that does not land has been answered by somebody else in the meantime.
      if (Number(thread.id) !== Number(winner.id)) {
        // eslint-disable-next-line no-await-in-loop
        const other = await this.negotiations.startTurnAfterCollection(
          thread.id, NegotiationService.expiresAt(this.rules(thread).turnHours),
        );
        if (!other.settled) continue;
      }
      // eslint-disable-next-line no-await-in-loop
      await this.#announce(await this.negotiations.find(thread.id), 'collect_closed');
    }
    Object.assign(row, await this.negotiations.find(row.id) || {});
    return row;
  }

  /**
   * Settle the list a page is about to render. One pass over the rows, and the same `#fresh` each
   * detail page uses, so an expired badge can never be a lie because nobody looked at the thread
   * closely enough.
   */
  async #settleAll(rows) {
    for (const row of rows) {
      // Sequential on purpose: settling is a write, and a page of ten threads all racing each other
      // for the same compare-and-set is ten queries that produce one notice anyway.
      // eslint-disable-next-line no-await-in-loop
      await this.#fresh(row);
    }
    return rows;
  }

  // ============================================================ the holding fee

  /**
   * The holding fee a price agreement triggers (brief §5). `services/payments` owns the row; this
   * only names it on the thread, so there is exactly one place money is created and one place that
   * says which negotiation it belongs to.
   *
   * Best-effort in both directions: a thread that is agreed stays agreed when payments is down,
   * and a thread that already has a charge never gets a second one — a seeker paying twice for the
   * same weekend is the failure this method exists to avoid.
   *
   * @returns {Promise<{thread: object, charge: object|null}>}
   */
  async chargeHoldingFee(negotiationId) {
    const thread = await this.negotiations.find(negotiationId);
    if (!thread) return { thread: null, charge: null };
    if (thread.holding_fee_charge_id) {
      return { thread, charge: { id: String(thread.holding_fee_charge_id), reused: true } };
    }
    if (!this.pay) {
      Logger.warn(`payments is not wired, so negotiation ${negotiationId} is agreed with no fee`);
      return { thread, charge: null };
    }
    const amount = Number(this.config.pricing.holdingFeeZar) || 0;
    if (amount <= 0) return { thread, charge: null };
    const rent = NegotiationService.moneyOrNull(thread.agreed_rent_zar) ?? thread.offer_rent_zar;
    const result = await this.pay.hold({
      userId: thread.applicant_id,
      listingId: thread.listing_id,
      amountZar: amount,
      // The thread is the request: payments keeps the id on the ledger row, so a seeker who says
      // "I never agreed to this fee" has one number that leads back to the negotiation that raised it.
      requestId: Number(thread.id),
      metadata: {
        negotiation_id: Number(thread.id),
        application_id: Number(thread.application_id),
        agreed_rent_zar: Number(rent) || 0,
      },
    });
    if (!result || !result.ok) {
      Logger.warn(`holding fee charge refused for negotiation ${negotiationId}: `
        + `${(result && result.problem) || 'payments did not answer'}`);
      return { thread, charge: null };
    }
    const stamped = await this.db.tx(async (client) => {
      const moved = await this.negotiations.advance(negotiationId, {
        to: 'accepted', from: ['accepted'], chargeId: result.chargeId,
      }, client);
      if (!moved.row) return null;
      await this.events.record('holding_fee.charge.created', String(thread.applicant_id), {
        negotiation_id: String(negotiationId), listing_id: String(moved.row.listing_id),
        landlord_id: String(moved.row.landlord_id), applicant_id: String(moved.row.applicant_id),
        charge_id: String(result.chargeId), amount_zar: amount, checkout_url: result.checkoutUrl || null,
      }, client);
      return moved.row;
    });
    // The receipt belongs to the moment the money actually clears, which is services/payments'
    // webhook and its `payment.holding.paid` notice — not to this call, which only created an
    // unpaid charge. What portal does own is the `offer.accepted` notice that follows, and it is
    // sent after this returns so the checkout link can be inside it.
    Logger.info(`negotiation ${negotiationId} holding fee charge ${result.chargeId} made`);
    return {
      thread: stamped || thread,
      charge: {
        id: String(result.chargeId), url: result.checkoutUrl || null,
        amount_zar: amount,
      },
    };
  }

  // ============================================================ what each moment says

  /**
   * The §8 table, one method. Every moment says the same thing twice — a bell for the person whose
   * turn it now is, and a card in the conversation they already share — and both are best-effort,
   * because the decision that caused them has committed.
   *
   * The names are resolved over HTTP by the identity API, and a failure there is a notice with a
   * generic word in it rather than no notice at all.
   */
  async #announce(thread, moment, {
    note = '', who = null, amount = null, by = null, payUrl = '', offer = null,
  } = {}) {
    if (!thread) return;
    // The offer this moment is about. A thread that has just been settled no longer has an *open*
    // offer, so the joined read that carries the fee stamp has nothing left to say about the number,
    // the deposit or the note the answer was given to — the caller that settled it hands the row over
    // instead, and an open thread needs nobody to hand anything.
    const last = offer || NegotiationService.offerFrom(thread);
    const cards = await this.#cards([thread.applicant_id, thread.landlord_id]);
    const seeker = IdentityClient.displayName(cards.get(String(thread.applicant_id)), thread.applicant_id);
    const owner = IdentityClient.displayName(cards.get(String(thread.landlord_id)), thread.landlord_id);
    const rent = AcceptanceLetter.money(amount ?? last?.rent_zar ?? thread.agreed_rent_zar);
    const agreed = AcceptanceLetter.money(thread.agreed_rent_zar ?? last?.rent_zar);
    const fee = AcceptanceLetter.money(this.config.pricing.holdingFeeZar);
    const maxRounds = Number(thread.max_offer_rounds) || 3;
    const round = Number(last?.round ?? thread.rounds) || 1;
    const hours = NegotiationService.hoursLeft(thread.turn_expires_at);
    // §4's collection window, in the same words. A collecting thread has no turn deadline on
    // purpose, so `hours` is 0 here and the only clock worth telling anybody about is the window's.
    const windowHours = NegotiationService.hoursLeft(thread.collect_until);
    const collecting = Number(thread.collecting) === 1 || windowHours > 0;
    const turns = `${round} of ${maxRounds}`;
    const landlordLink = `/negotiations/${thread.id}`;
    const seekerLink = `${this.config.urls.web}/negotiations/${thread.id}`;
    const ownerUser = thread.landlord_id;

    const notices = [];
    const vars = {
      applicant_name: seeker, landlord_name: owner, listing_title: thread.listing_title,
      offer_rent: rent, agreed_rent: agreed, holding_fee: fee, round, max_rounds: maxRounds,
      // Empty, not "0 h", when there is no deadline: the catalog appends "You have ${hours_left} to
      // respond" only if this is a sentence, and a thread whose landlord is still collecting offers
      // has a window, not a countdown. A truthy "0 h" told a seeker they had no time at all.
      hours_left: hours > 0 ? `${hours} h` : '',
      window_closes: collecting ? `${windowHours} h` : '',
      reason: note, other_party_name: seeker,
      // Where to tap after the bell. A seeker who has been agreed is being asked for the holding
      // fee, so the moment a charge exists its checkout link wins over the negotiation page —
      // `notify` renders `vars.pay_url` as the notice's own link when the caller did not set one.
      pay_url: payUrl || seekerLink,
    };
    if (moment === 'received') {
      notices.push(['landlord', this.notify.send({
        recipient: ownerUser, owner: ownerUser, kind: 'offer.received', vars, link: landlordLink,
      })]);
    } else if (moment === 'collect_closed') {
      // One notice per thread, because the windows are per thread: §4's collection style stamps each
      // offer's own 48 hours at opening, so two seekers who offered an hour apart are due an answer an
      // hour apart. The listing-wide view — "3 of 5 offers collected, 2 still arriving" — is the
      // landlord's page to say, from the groups `groupedForLandlord` already builds, and it is the
      // one thing a bell fired from inside one thread could not know honestly.
      notices.push(['landlord', this.notify.send({
        recipient: ownerUser, owner: ownerUser, kind: 'offer.collect_closed', vars,
        link: landlordLink,
      })]);
    } else if (moment === 'countered') {
      // The counter went to the chair the other one now sits in.
      const toSeeker = by === 'landlord';
      notices.push([toSeeker ? 'applicant' : 'landlord', this.notify.send({
        recipient: toSeeker ? thread.applicant_id : ownerUser, owner: ownerUser,
        kind: toSeeker ? 'offer.countered' : 'offer.received',
        vars: { ...vars, counter_rent: rent, other_party_name: toSeeker ? owner : seeker },
        link: toSeeker ? seekerLink : landlordLink,
      })]);
    } else if (moment === 'accepted' || moment === 'auto_accepted') {
      // A seeker who has been agreed is being asked to pay the holding fee, so the bell takes them
      // straight to checkout when payments produced one. Without a charge the thread page is the
      // only honest destination: it says "agreed" and shows the fee as unavailable, rather than
      // pointing at a payment that was never made.
      notices.push(['applicant', this.notify.send({
        recipient: thread.applicant_id, owner: ownerUser, kind: 'offer.accepted', vars,
        link: payUrl || seekerLink,
      })]);
      notices.push(['landlord', this.notify.send({
        recipient: ownerUser, owner: ownerUser, kind: 'offer.accepted',
        vars: { ...vars, other_party_name: seeker }, link: landlordLink,
      })]);
    } else if (moment === 'rejected' || moment === 'auto_rejected') {
      // Neither sentence names the floor. §2's rule is that a private limit stays private, and
      // "outside the landlord's range" is the only answer an under-floor offer ever gets.
      notices.push(['applicant', this.notify.send({
        recipient: thread.applicant_id, owner: ownerUser,
        kind: 'offer.rejected',
        vars: { ...vars, reason: note || (moment === 'auto_rejected' ? 'outside the landlord\u2019s range' : '') },
        link: seekerLink,
      })]);
    } else if (moment === 'withdrawn') {
      notices.push(['landlord', this.notify.send({
        recipient: ownerUser, owner: ownerUser, kind: 'offer.rejected',
        vars: { ...vars, reason: note || `${seeker} withdrew the offer` }, link: landlordLink,
      })]);
    } else if (moment === 'expired') {
      // Only the party who was waiting to be answered is told: the one who let the clock run has
      // just closed their own thread and needs no reminder of it.
      const told = who === 'landlord' ? thread.applicant_id : ownerUser;
      notices.push([who === 'landlord' ? 'applicant' : 'landlord', this.notify.send({
        recipient: told, owner: ownerUser, kind: 'offer.expired',
        vars: { ...vars, who: who === 'landlord' ? 'the landlord' : 'the applicant' },
        link: who === 'landlord' ? seekerLink : landlordLink,
      })]);
    }

    const sent = await Promise.all(notices.map((entry) => entry[1]));
    const dropped = sent.filter((r) => r && r.ok === false).length;
    if (dropped) Logger.warn(`negotiation ${thread.id} ${moment}: ${dropped} notice(s) dropped`);

    const body = {
      // `collect_closed` is deliberately absent: a landlord's window ending is housekeeping rather
      // than something either party said, and chat's offer cards are keyed to an outcome. The answer
      // that follows it is the card worth having, and `#close` sends that one.
      received: `${seeker} offered ${rent} for ${thread.listing_title} — round ${turns}. `
        + (hours > 0 ? `Reply within ${hours} h.` : `Collecting offers for another ${windowHours} h.`),
      countered: `${by === 'landlord' ? owner : seeker} came back with ${rent} — round ${turns}. `
        + `Reply within ${hours} h.`,
      accepted: `Agreed at ${agreed} for ${thread.listing_title}. ${fee} holding fee to secure it.`,
      auto_accepted: `Accepted automatically at ${agreed} for ${thread.listing_title}. `
        + `${fee} holding fee to secure it.`,
      rejected: `The ${rent} offer for ${thread.listing_title} was declined.`
        + (note ? ` ${note}` : ''),
      auto_rejected: `The ${rent} offer for ${thread.listing_title} is outside the range `
        + 'this landlord will take.',
      withdrawn: `${seeker} withdrew their ${rent} offer for ${thread.listing_title}.`,
      expired: `Nobody answered the ${rent} offer for ${thread.listing_title} in time, `
        + 'so the thread closed.',
    }[moment];
    if (body) {
      await this.#card(thread, moment, body, {
        by: by || (moment === 'expired' ? who : null), amount, offer: last,
      });
    }
  }

  /**
   * The offer card in the pair's own conversation, best-effort twice over: a thread with no
   * conversation yet has nowhere to be put (a first offer does not create one — chat owns that
   * route, not this service), and a chat service that is down must not undo the decision it was
   * written after.
   *
   * The payload carries the offer's own numbers rather than a sentence about them, because the
   * browser renders a card from data and a text transcript stays readable when it does not.
   */
  async #card(thread, moment, line, { by = null, amount = null, offer = null } = {}) {
    if (!this.chat || typeof this.chat.addOfferMessage !== 'function') return;
    const role = moment === 'countered' ? by
      : moment === 'received' ? 'applicant'
        : moment === 'withdrawn' ? 'applicant'
          : moment === 'expired' ? by
            : moment === 'rejected' || moment === 'auto_rejected' ? 'landlord' : by;
    const outcome = {
      received: 'open', countered: 'countered', accepted: 'accepted', auto_accepted: 'auto_accepted',
      rejected: 'rejected', auto_rejected: 'auto_rejected', withdrawn: 'withdrawn', expired: 'expired',
    }[moment];
    const open = offer || {};
    // The card speaks as the person who did the thing. An expired thread has nobody who acted, so it
    // speaks as the party whose own turn ran out — chat refuses a sender who is not in the
    // conversation, and it would read worse still to put words in the mouth of the one who waited.
    const sender = role === 'landlord' ? thread.landlord_id : thread.applicant_id;
    const result = await this.chat.addOfferMessage({
      listingId: thread.listing_id,
      // The pair is read off the thread, never from a body: chat's own conversation is keyed by
      // (listing, participants), so naming two strangers here answers 404 and changes nothing.
      participantIds: [Number(thread.applicant_id), Number(thread.landlord_id)],
      senderId: sender,
      kind: outcome === 'open' || outcome === 'countered' ? 'offer' : 'offer_outcome',
      body: line,
      payload: {
        negotiation_id: Number(thread.id),
        offer_id: open.id === null || open.id === undefined ? null : Number(open.id),
        round: Number(open.round ?? thread.rounds) || 1,
        rent_zar: Number(amount ?? open.rent_zar ?? thread.agreed_rent_zar ?? thread.listing_rent) || 0,
        deposit_zar: NegotiationService.moneyOrNull(open.deposit_zar),
        lease_months: NegotiationService.moneyOrNull(open.lease_months) === null
          ? null : Number(open.lease_months),
        move_in_date: Validators.dateOnly(open.move_in_date || '') || null,
        message: open.message || '',
        outcome,
        by_role: role === 'landlord' ? 'landlord' : 'applicant',
      },
    });
    if (result && result.ok === false) {
      Logger.warn(`negotiation ${thread.id} card not delivered: ${result.problem || 'chat refused'}`);
    }
  }

  // ============================================================ shaping rows

  /** A landlord may only ever reach a thread on their own listing; a seeker, their own rows. */
  async #owned(listingId, landlordId = null) {
    const row = await this.negotiations.findListing(listingId, landlordId);
    if (!row) {
      throw HttpError.notFound(landlordId
        ? 'You have no listing with that id' : 'No listing with that id');
    }
    return row;
  }

  async #applicationFor(applicantId, applicationId) {
    const row = await this.applications.findForApplicant(applicantId, applicationId);
    if (!row) throw HttpError.notFound('That application is not yours');
    return row;
  }

  /**
   * Inside the caller's transaction: has somebody *else* already agreed a rent on this room?
   *
   * `lockListing()` comes first and is the whole point. A plain read at READ COMMITTED sees the
   * state from before another acceptance committed, which is how two seekers could be auto-accepted
   * on one unit and charged two holding fees. Locking the listing row serialises every path that
   * can reach `accepted` — `open()`, `counter()` and `#close()` all call this before writing.
   *
   * `applicationId` is the application whose thread is being accepted; a retry of that same
   * agreement is not "somebody else", so it may proceed.
   *
   * @returns {Promise<object|null>} the other agreement, or null when this one may proceed
   */
  async #agreedElsewhere(client, listingId, applicationId) {
    await this.negotiations.lockListing(listingId, client);
    const agreed = await this.negotiations.agreedForListing(listingId, client);
    if (!agreed) return null;
    return Number(agreed.application_id) === Number(applicationId) ? null : agreed;
  }

  /**
   * The thread plus its whole offer history, in the shape both the page and the API read.
   * @param {object} row the joined thread row
   * @param {{forRole?: string}} [options] whose chair is reading: `landlord` gets the private floor and
   *   the landlord's own buttons, `applicant` gets the seeker's, and nobody gets both.
   */
  async #present(row, { forRole = null } = {}) {
    if (!row) return null;
    const offers = await this.negotiations.offers(row.id);
    // A detail page has nobody else to ask for the two names on it: the list pages run `#hydrate`
    // over every row at once, and this one resolves both sides of the pair it is about. The identity
    // client caches, so a page that came from a list costs nothing extra.
    const cards = await this.#cards([row.applicant_id, row.landlord_id]);
    const seeker = cards.get(String(row.applicant_id));
    const owner = cards.get(String(row.landlord_id));
    return this.toApi({
      ...row,
      applicant_name: IdentityClient.displayName(seeker, row.applicant_id),
      applicant_avatar: seeker ? seeker.avatar_seed : '',
      applicant_city: seeker ? seeker.city : '',
      landlord_name: IdentityClient.displayName(owner, row.landlord_id),
      offers,
      hours_left: NegotiationService.LIVE.includes(row.status)
        ? NegotiationService.hoursLeft(row.turn_expires_at) : 0,
      expired: NegotiationService.LIVE.includes(row.status) && NegotiationService.expired(row),
    }, { forRole });
  }

  /**
   * Applicant names come from the identity API for a landlord's list and landlord names for a
   * seeker's, in one cached round trip per page. `who` says which side is reading, because a
   * seeker's own row does not need itself looked up.
   */
  async #hydrate(rows, who = 'landlord') {
    if (!rows || !rows.length) return rows || [];
    const ids = who === 'applicant'
      ? rows.map((row) => row.landlord_id)
      : Array.from(new Set(rows.map((row) => row.applicant_id)));
    const cards = await this.#cards(ids);
    return rows.map((row) => {
      const seeker = who === 'applicant' ? null : cards.get(String(row.applicant_id));
      const owner = who === 'applicant' ? cards.get(String(row.landlord_id)) : null;
      return {
        ...row,
        applicant_name: IdentityClient.displayName(seeker, row.applicant_id),
        applicant_avatar: seeker ? seeker.avatar_seed : '',
        applicant_city: seeker ? seeker.city : '',
        landlord_name: IdentityClient.displayName(owner, row.landlord_id),
      };
    });
  }

  async #cards(ids) {
    try {
      return await this.identity.users(Array.from(new Set(ids.map(Number))));
    } catch (err) {
      Logger.warn(`offer names could not be read: ${err.message}`);
      return new Map();
    }
  }

  /**
   * A row is turned into the API and page shape here, in one place: the landlord's page, the
   * seeker's page and `services/web` all read the same field names, so the third interface the
   * platform adds later has one definition of `can_counter` to agree with.
   *
   * The private floor is in `listing` for the landlord's own pricing screen and is deliberately NOT
   * in `open_offer` or anywhere the seeker's shape is built from.
   */
  toApi(row, { forRole = null } = {}) {
    const status = String(row.status || '');
    const live = NegotiationService.LIVE.includes(status);
    const round = Number(row.rounds) || 1;
    const maxRounds = Number(row.max_offer_rounds) || 3;
    const money = (v) => (v === null || v === undefined ? null : Number(v));
    const turnRole = NegotiationService.TURNS[status] || null;
    const reader = forRole || (turnRole ? null : 'landlord');
    const leaseFloor = Number(row.min_lease_months ?? row.listing_min_lease_months) || 0;
    return {
      id: String(row.id),
      listing_id: String(row.listing_id),
      application_id: String(row.application_id),
      status,
      live,
      // The number this thread stands on, in the order the platform already uses for it: the offer on
      // the table, then §6's agreed rent, then the figure the seeker opened on. It is a field rather
      // than something each page works out because a settled thread has no open offer by definition —
      // a template that prints `open_offer.rent_zar` alone shows R 0 for every declined offer the
      // moment Phase 4 starts ranking a unit's whole queue, and R 0 reads as an offer of nothing.
      amount_zar: money(row.offer_rent_zar ?? row.agreed_rent_zar ?? row.quoted_rent_zar),
      rounds: round,
      max_rounds: maxRounds,
      rounds_left: Math.max(0, maxRounds - round),
      // Whose chair the answer is in, in the words the page prints.
      waiting_on: turnRole === 'landlord' ? 'the landlord'
        : turnRole === 'applicant' ? 'the applicant' : null,
      turn_expires_at: row.turn_expires_at ? new Date(row.turn_expires_at).toISOString() : null,
      hours_left: live ? NegotiationService.hoursLeft(row.turn_expires_at) : 0,
      expired: live && NegotiationService.expired(row),
      // §4's second reply style, as the thread's own two facts rather than the listing's setting:
      // the window a seeker was promised does not move when the landlord edits the form tomorrow.
      // `collecting` comes from the database's clock, so a page rendered an hour later says a
      // different true thing without this process knowing anything about time zones.
      collect_until: row.collect_until ? new Date(row.collect_until).toISOString() : null,
      collecting: live && Number(row.collecting) === 1,
      collect_hours_left: live ? NegotiationService.hoursLeft(row.collect_until) : 0,
      your_turn: reader ? turnRole === reader : null,
      can_counter: live && round < maxRounds && (!reader || turnRole === reader),
      can_accept: live && (!reader || turnRole === reader),
      accepted_at: row.accepted_at ? new Date(row.accepted_at).toISOString() : null,
      seeker_area: row.seeker_area || '',
      holding_fee: {
        amount_zar: Number(this.config.pricing.holdingFeeZar) || 0,
        charge_id: row.holding_fee_charge_id ? String(row.holding_fee_charge_id) : null,
        paid: Boolean(row.holding_fee_charge_id),
      },
      listing: {
        id: String(row.listing_id),
        title: row.listing_title,
        city: row.listing_city,
        status: row.listing_status,
        rent_zar: money(row.listing_rent),
        period: row.listing_period || 'month',
        deposit_zar: money(row.listing_deposit_zar ?? row.listing_deposit),
        min_lease_months: leaseFloor,
        available_from: Validators.dateOnly((row.listing_available_from ?? row.available_from) || ''),
        pricing_mode: row.pricing_mode || 'fixed',
        pricing_tier: row.pricing_tier || 'standard',
        ...(forRole === 'landlord' ? {
          price_floor_zar: money(row.price_floor_zar),
          auto_accept_zar: money(row.auto_accept_zar),
          auto_reject_zar: money(row.auto_reject_zar),
        } : {}),
      },
      applicant: {
        id: String(row.applicant_id),
        name: row.applicant_name || '',
        avatar_seed: row.applicant_avatar || '',
        city: row.applicant_city || '',
      },
      landlord: { id: String(row.landlord_id), name: row.landlord_name || '' },
      // The application is what the landlord still has to decide, and §6's two numbers are its
      // own: a re-priced listing must not rewrite what was quoted or agreed.
      application: {
        id: String(row.application_id),
        status: row.application_status || 'pending',
        occupants: Number(row.application_occupants) || 1,
        move_in_date: Validators.dateOnly(row.application_move_in_date || ''),
        quoted_rent_zar: money(row.quoted_rent_zar),
        agreed_rent_zar: money(row.agreed_rent_zar),
        price_source: row.price_source || 'listed',
        price_locked_at: row.price_locked_at ? new Date(row.price_locked_at).toISOString() : null,
      },
      open_offer: row.offer_id === null || row.offer_id === undefined ? null : {
        id: String(row.offer_id),
        round: Number(row.offer_round) || round,
        author_role: row.offer_author_role,
        rent_zar: money(row.offer_rent_zar),
        deposit_zar: money(row.offer_deposit_zar),
        lease_months: row.offer_lease_months === null || row.offer_lease_months === undefined
          ? null : Number(row.offer_lease_months),
        move_in_date: Validators.dateOnly(row.offer_move_in_date || ''),
        message: row.offer_message || '',
        created_at: row.offer_created_at,
      },
      offer_count: Number(row.offer_count) || (Array.isArray(row.offers) ? row.offers.length : 0),
      offers: (Array.isArray(row.offers) ? row.offers : []).map((offer) => ({
        id: String(offer.id),
        round: Number(offer.round),
        author_role: offer.author_role,
        rent_zar: money(offer.rent_zar),
        deposit_zar: money(offer.deposit_zar),
        lease_months: offer.lease_months === null || offer.lease_months === undefined
          ? null : Number(offer.lease_months),
        move_in_date: Validators.dateOnly(offer.move_in_date || ''),
        message: offer.message || '',
        outcome: offer.outcome,
        created_at: offer.created_at,
      })),
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  /** The button's word, in either house's vocabulary: `decline` and `reject` are the same one. */
  static action(raw) {
    const text = String(raw ?? '').trim().toLowerCase();
    if (['accept', 'counter', 'decline', 'reject', 'withdraw'].includes(text)) {
      return text === 'reject' ? 'decline' : text;
    }
    throw HttpError.badRequest('Choose accept, decline or counter');
  }

  static moneyOrNull(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  /**
   * The open offer out of a joined thread row, in the same shape `applications.offer` arrives in.
   *
   * `#announce` needs one object to talk about whichever offer a moment concerns, and the two
   * sources differ: a live thread carries the open offer on its own columns, while a thread that has
   * just been settled carries nothing (its only offer stopped being `open` inside the transaction
   * that closed it) and has to be handed the row the caller settled. Both arrive here.
   */
  static offerFrom(row) {
    if (!row || row.offer_id === null || row.offer_id === undefined) return null;
    return {
      id: row.offer_id,
      round: row.offer_round,
      author_role: row.offer_author_role,
      rent_zar: row.offer_rent_zar,
      deposit_zar: row.offer_deposit_zar,
      lease_months: row.offer_lease_months,
      move_in_date: row.offer_move_in_date,
      message: row.offer_message,
    };
  }

  /** Where a counter hands the turn to. */
  static NEXT_TURN = { landlord: 'awaiting_applicant', applicant: 'awaiting_landlord' };

  /**
   * A lease shorter than the unit's own minimum is not an offer, it is a different product, and the
   * listing says so. Checked here rather than in `Validators.offer` because the minimum belongs to
   * the listing and the validator has no database: the same message the listing form uses comes back
   * as a field error on the offer form, so a seeker is refused in one screen instead of two.
   */
  #checkLease(values, listing, errors) {
    const floor = Number(listing.min_lease_months ?? listing.listing_min_lease) || 0;
    if (values.lease_months !== undefined && values.lease_months !== null
      && floor > 0 && values.lease_months < floor) {
      errors.lease_months = `This place asks for at least ${floor} months`;
    }
    return errors;
  }
}

module.exports = { NegotiationService };
