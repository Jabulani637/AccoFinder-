'use strict';

const { PriceSuggestion } = require('./PriceSuggestion');

/**
 * PriceInsights — brief §9's success measures, put in front of the one person who can act on them.
 *
 * §9 lists six numbers: *"Days a place sits vacant. Offer acceptance rate. Gap between final and list
 * price. Application completion rate. Disputes and complaints. Landlord satisfaction."* Four of them
 * are arithmetic over rows this platform already writes, and two of them are not recorded by anybody.
 * This file does the four and says plainly, on the page, that the other two have no data — because a
 * screen that shows three measures and quietly omits the two uncomfortable ones is how a dashboard
 * stops being evidence.
 *
 * Five rules:
 *
 * - **Nothing here writes, decides or suggests.** Phase 3's `PriceSuggestion` proposes a rent and a
 *   landlord presses a button. This file answers "what has actually happened to this unit", which is
 *   the question a landlord asks *before* they trust that proposal. It has no clamp, no percentage
 *   that moves a price, and no path to `listings.listing.rent_zar`.
 * - **Every measure has a data floor, and a floor is shown rather than hidden.** A rate off two
 *   offers is a number with no meaning, and a landlord who is shown it will act on it anyway. So
 *   thin samples say `thin`, print what they have, and name the count at which they would become a
 *   rate. The alternative — blanking the row — teaches a landlord that nothing happened when two
 *   things did.
 * - **An absent measure is named with the reason it is absent.** Not "no data" but "no table records
 *   an abandoned application form", so a reader can tell a gap in the product from a gap in the
 *   record. That is §7's "show how every price was worked out" applied to the numbers around a price.
 * - **The private floor stays private.** §9's measures are about asking prices and outcomes.
 *   `price_floor_zar` and the two automatic rules never enter this file, so a landlord showing their
 *   screen to somebody else cannot leak the number they said they would not take.
 * - **One arithmetic, in one place.** The money is `PriceSuggestion.money`, the vacancy is
 *   `PriceSuggestion.vacantDays`, the window is `PriceSuggestion.WINDOW_DAYS` — the same figures the
 *   suggestion beside these measures is measured over, so the two blocks on the page cannot tell a
 *   landlord two stories about one month.
 *
 * The floors are stated as constants because a page that picked its own thresholds would put a
 * different bar on "enough evidence" than the service does, and the whole point of a floor is that
 * nobody can argue with it after seeing the answer.
 */
class PriceInsights {
  /** Offers that have reached an end before a share of them being "accepted" is a rate. */
  static MIN_DECIDED_OFFERS = 5;

  /** Agreements before an average gap is a pattern rather than one person's negotiation. */
  static MIN_AGREEMENTS = 3;

  /** Filed applications before "most seekers finish what they start" is a claim about behaviour. */
  static MIN_APPLICATIONS = 5;

  /** §9's "days a place sits vacant" is a worry at a month, the same line Phase 3 draws. */
  static VACANCY_WATCH_DAYS = 30;

  /**
   * §9's "gap between final and list price", resolved from rows the platform already keeps.
   *
   * A thread that reached an agreement on 4 March has two numbers: what the seeker ended up paying
   * (`applications.application.agreed_rent_zar`) and what the unit was asking that day. The second
   * one is not on the row — `listing.rent_zar` is *today's* asking price, and a landlord who re-priced
   * in June would otherwise have every past agreement measured against a rent that never stood when
   * the deal was struck. So the history is walked once here, over the rows
   * `ListingRepository.rentHistory` already returns, and each agreement keeps the price that was open
   * on the day it was agreed.
   *
   * An agreement whose day no history row covers is counted as unknown and left out of the average.
   * Dropping it silently would make the average a share of a smaller set than the page claims;
   * inventing a price for it would be arithmetic nobody observed.
   *
   * @param {{accepted_at?: string|Date|null, agreed_rent_zar?: number|string|null,
   *          quoted_rent_zar?: number|string|null}[]} agreements newest first, from the repository
   * @param {{rent_zar: number|string, valid_from: string|Date, valid_until?: string|Date|null}[]} history
   * @param {Date} [today]
   */
  static gap(agreements = [], history = [], today = PriceInsights.today()) {
    const rows = (agreements || []).map((thread) => {
      const agreed = Number(thread.agreed_rent_zar);
      const at = thread.accepted_at ? new Date(thread.accepted_at) : null;
      const listed = PriceInsights.listRentOn(history, at);
      const quoted = Number(thread.quoted_rent_zar);
      return {
        negotiation_id: thread.id === undefined ? null : String(thread.id),
        accepted_at: at && !Number.isNaN(at.getTime()) ? at.toISOString() : null,
        agreed_zar: Number.isFinite(agreed) && agreed > 0 ? agreed : null,
        // The figure the seeker was actually shown — §3's discount or §6's lock, whichever applied.
        quoted_zar: Number.isFinite(quoted) && quoted > 0 ? quoted : null,
        listed_zar: listed,
      };
    });
    const usable = rows.filter((row) => row.agreed_zar !== null && row.listed_zar !== null);
    const unknown = rows.length - usable.length;
    const deltas = usable.map((row) => ({
      ...row,
      diff_zar: row.agreed_zar - row.listed_zar,
      pct: Math.round(((row.agreed_zar - row.listed_zar) / row.listed_zar) * 1000) / 10,
    })).map((row) => ({
      ...row,
      pct_text: PriceInsights.percent(row.pct),
      // A rent agreed at the asking price is the finding, and "R 0" would read as a rounding artefact.
      diff_text: row.diff_zar === 0
        ? 'the same figure'
        : `${row.diff_zar > 0 ? '+' : '−'}${PriceSuggestion.money(Math.abs(row.diff_zar))}`,
    }));
    const mean = deltas.length
      ? Math.round((deltas.reduce((sum, row) => sum + row.pct, 0) / deltas.length) * 10) / 10
      : null;
    const measured = deltas.length >= PriceInsights.MIN_AGREEMENTS ? mean : null;
    return {
      state: deltas.length >= PriceInsights.MIN_AGREEMENTS ? 'measured'
        : deltas.length ? 'thin' : 'none',
      agreements: rows.length,
      counted: deltas.length,
      // Threads whose agreed day the price trail does not cover. Named, because "3 of 7" and "3" are
      // different sentences about the same average.
      unknown,
      avg_pct: measured,
      // What the card prints. `null` becomes the dash here rather than in the template, so no page can
      // turn "not enough evidence" into "0% gap" by rendering the measure it was handed.
      avg_text: PriceInsights.percent(measured),
      observed_pct: mean,
      // A unit that has never been negotiated is not a unit that holds its price; it is a unit about
      // which nothing is known, and those two must not print the same sentence.
      holds_price: deltas.length > 0 && deltas.every((row) => row.diff_zar === 0),
      spread: deltas.length
        ? {
          min_pct: Math.min(...deltas.map((row) => row.pct)),
          max_pct: Math.max(...deltas.map((row) => row.pct)),
          avg_diff_zar: Math.round(deltas.reduce((sum, row) => sum + row.diff_zar, 0) / deltas.length),
        }
        : null,
      recent: deltas.slice(0, 3),
      words: PriceInsights.gapWords(deltas, rows.length, unknown),
    };
  }

  /** The asking rent that stood on one instant, from the trail newest-first, or null. */
  static listRentOn(history, at) {
    if (!at || Number.isNaN(new Date(at).getTime())) return null;
    const instant = new Date(at).getTime();
    for (const row of history || []) {
      const from = new Date(row.valid_from).getTime();
      const until = row.valid_until === null || row.valid_until === undefined
        ? Number.POSITIVE_INFINITY : new Date(row.valid_until).getTime();
      if (Number.isNaN(from)) continue;
      if (from <= instant && instant < until) {
        const n = Number(row.rent_zar);
        return Number.isFinite(n) && n > 0 ? n : null;
      }
    }
    return null;
  }

  /** The sentence §9's third measure earns: an average when it is one, a fact when it is not. */
  static gapWords(deltas, agreements, unknown) {
    if (!agreements) {
      return 'Nobody has agreed a rent on this unit through an offer yet, so there is no '
        + 'final-versus-list gap to show.';
    }
    if (!deltas.length) {
      return `${agreements} rent(s) have been agreed on this unit, but the price trail does not cover `
        + 'the day any of them was agreed, so the gap to the asking price cannot be worked out for '
        + 'them yet.';
    }
    const tail = unknown ? ` (${unknown} agreement(s) left out: no price on the trail covers their day)` : '';
    if (deltas.length < PriceInsights.MIN_AGREEMENTS) {
      const only = deltas[0];
      const said = only.diff_zar === 0
        ? `agreed at the asking price, ${PriceSuggestion.money(only.agreed_zar)}`
        : `agreed ${only.diff_zar > 0 ? 'above' : 'under'} the asking price by `
          + `${PriceSuggestion.money(Math.abs(only.diff_zar))} (${only.pct > 0 ? '+' : ''}${only.pct}%)`;
      return `One agreement is not a pattern: the rent agreed here was ${said}${tail}. `
        + `An average needs ${PriceInsights.MIN_AGREEMENTS}.`;
    }
    const avg = Math.round((deltas.reduce((s, r) => s + r.pct, 0) / deltas.length) * 10) / 10;
    const money = Math.round(deltas.reduce((s, r) => s + r.diff_zar, 0) / deltas.length);
    return `${deltas.length} agreements: on average ${avg > 0 ? '+' : ''}${avg}% against the asking `
      + `price of the day they were agreed (${money > 0 ? '+' : money < 0 ? '−' : ''}`
      + `${PriceSuggestion.money(Math.abs(money))}), from `
      + `${Math.min(...deltas.map((r) => r.pct))}% to ${Math.max(...deltas.map((r) => r.pct))}%${tail}.`;
  }

  /**
   * §9's "offer acceptance rate", read as the share of offers that reached an end and were agreed.
   *
   * Three things this deliberately does not do:
   *
   * - **Count an open offer as a refusal.** An offer still on the table has not been answered, and a
   *   denominator that included it would fall every time a seeker bid, which is a rate that measures
   *   popularity rather than decisions. `open` is reported beside the rate instead.
   * - **Split the automatic rules out silently.** `auto_accepted` and `auto_rejected` are the
   *   landlord's own thresholds (§4) doing what they were told, so they belong in the same count as
   *   the answers they gave — and the split is printed, because a landlord whose offers are all
   *   declined by a rule they set years ago needs to see that it was the rule.
   * - **Call a counter a refusal.** A `countered` offer is a negotiation continuing; it is decided and
   *   it is counted, but it is not a decline, and the words say which is which.
   *
   * @param {object} summary `NegotiationRepository.offerSummary`'s folded counts
   */
  static acceptance(summary = {}) {
    const n = (key) => Math.max(0, Number(summary[key]) || 0);
    const counts = {
      open: n('open'), accepted: n('accepted'), auto_accepted: n('auto_accepted'),
      countered: n('countered'), rejected: n('rejected'), auto_rejected: n('auto_rejected'),
      withdrawn: n('withdrawn'), expired: n('expired'),
    };
    const decided = Math.max(0, n('decided'));
    const agreed = n('accepted') + n('auto_accepted');
    const pct = decided ? Math.round((agreed / decided) * 1000) / 10 : null;
    return {
      state: decided >= PriceInsights.MIN_DECIDED_OFFERS ? 'measured' : decided ? 'thin' : 'none',
      ...counts,
      decided,
      agreed,
      // The rule's own share, so a 100% rate earned by an auto-accept threshold nobody remembers set
      // is visible as that rather than looking like a beloved unit.
      by_rule: n('auto_accepted'),
      rate_pct: decided >= PriceInsights.MIN_DECIDED_OFFERS ? pct : null,
      rate_text: PriceInsights.rate(
        decided >= PriceInsights.MIN_DECIDED_OFFERS ? pct : null),
      observed_pct: pct,
      words: PriceInsights.acceptanceWords(counts, decided, agreed, pct),
    };
  }

  static acceptanceWords(counts, decided, agreed, pct) {
    if (!decided) {
      return counts.open
        ? `${counts.open} offer(s) are still on the table and none has reached an end, so nothing has `
          + 'been accepted or declined yet.'
        : 'No offer has ever been made on this unit, so there is no acceptance rate to show.';
    }
    // Below the floor the percentage is left out of the sentence as well as out of `rate_pct`. The card
    // says "a small count" next to a dash; a line beside it that reads "(50%)" would put the very number
    // the floor exists to withhold back on the screen.
    const share = `${agreed} of ${decided} decided offer(s) ended agreed`;
    if (decided < PriceInsights.MIN_DECIDED_OFFERS) {
      return `${share} — under ${PriceInsights.MIN_DECIDED_OFFERS} decisions, this is a set of facts `
        + 'rather than a rate.';
    }
    const withPct = `${share}${pct === null ? '' : ` (${pct}%)`}`;
    const parts = [];
    if (counts.accepted) parts.push(`${counts.accepted} by you`);
    if (counts.auto_accepted) parts.push(`${counts.auto_accepted} by your auto-accept rule`);
    const how = parts.length ? `, ${parts.join(' and ')}` : '';
    const declined = counts.rejected + counts.auto_rejected;
    const other = `${withPct}${how}`
      + `${counts.countered ? `, ${counts.countered} were countered` : ''}`
      + `${declined ? `, ${declined} declined (${counts.rejected} by you, `
        + `${counts.auto_rejected} by your refuse line)` : ''}`
      + `${counts.expired ? `, ${counts.expired} ran out` : ''}`
      + `${counts.withdrawn ? `, ${counts.withdrawn} withdrawn` : ''}`;
    return `${counts.open ? `${counts.open} still open. ` : ''}${other}.`;
  }

  /**
   * §9's "days a place sits vacant", with the caveat attached to the number rather than to a footnote.
   *
   * Phase 3 documents the same limit: portal has no occupancy read, so "vacant" is counted from the
   * unit's own advertised `available_from` — the date the landlord controls and the seeker is shown.
   * A unit let last year and never updated looks vacant here, and the sentence says so, because a
   * landlord who is shown 210 days of vacancy without that caveat is being invited to discount a room
   * that is already earning.
   */
  static vacant(listing = {}, today = PriceInsights.today()) {
    const from = listing.available_from || null;
    const days = PriceSuggestion.vacantDays(from, today);
    const state = !from ? 'no_date' : days === 0 ? 'not_yet' : 'measured';
    return {
      state,
      days,
      // The figure and the dash, decided here: a unit with no move-in date has not been vacant for zero
      // days, and a page that printed "0 day(s)" would say the opposite of what is known.
      days_text: state === 'measured' ? `${days} day(s)` : '—',
      from,
      watch_days: PriceInsights.VACANCY_WATCH_DAYS,
      is_watch: state === 'measured' && days >= PriceInsights.VACANCY_WATCH_DAYS,
      words: state === 'no_date'
        ? 'This unit has no move-in date recorded, so days-vacant has nothing to count from.'
        : state === 'not_yet'
          ? `Its advertised move-in date (${from}) has not arrived, so it is not standing empty yet.`
          : `Advertised as available since ${from}: ${days} day(s) ago. `
            + 'Counted from the date on the listing, because the platform is not told when a place '
            + 'is actually let — a unit that has been occupied since then and never updated would '
            + 'still read as empty here.',
    };
  }

  /**
   * §9's "application completion rate" — and the reason it is *not* shown as a completion rate.
   *
   * A completion rate needs two numbers: applications begun and applications finished. The platform
   * writes an `applications.application` row when a seeker files the form, and nowhere when they open
   * it and walk away, so the denominator §9 asks for does not exist. Saying "100% complete" from the
   * rows that happen to exist would be a invented statistic wearing real column names.
   *
   * What the rows do answer is the landlord's own half of the same worry: of the applications that
   * were filed, how many have reached a decision. That is the figure here, named for what it is, and
   * the missing measure goes in `absent()` with the reason.
   *
   * @param {{pending?: number, accepted?: number, declined?: number, withdrawn?: number,
   *          total?: number}} counts per-status counts for this unit
   */
  static decisions(counts = {}) {
    const n = (key) => Math.max(0, Number(counts[key]) || 0);
    const pending = n('pending');
    const accepted = n('accepted');
    const declined = n('declined');
    const withdrawn = n('withdrawn');
    // `total` is what seekers filed; withdrawn rows are kept in it, because a seeker who applied and
    // then withdrew still completed the form — the measure is about the form, not the outcome.
    const filed = n('total') || (pending + accepted + declined + withdrawn);
    const decided = accepted + declined;
    const pct = filed ? Math.round((decided / filed) * 1000) / 10 : null;
    return {
      state: filed >= PriceInsights.MIN_APPLICATIONS ? 'measured' : filed ? 'thin' : 'none',
      filed, pending, accepted, declined, withdrawn, decided,
      rate_pct: filed >= PriceInsights.MIN_APPLICATIONS ? pct : null,
      rate_text: PriceInsights.rate(filed >= PriceInsights.MIN_APPLICATIONS ? pct : null),
      observed_pct: pct,
      words: !filed
        ? 'No application has been filed on this unit, so there is nothing to report about decisions.'
        : filed < PriceInsights.MIN_APPLICATIONS
          ? `${decided} of ${filed} application(s) filed here have reached a decision. `
            + 'That is a small number of filings, so it is shown as it is rather than as a rate.'
          : pending
            ? `${decided} of ${filed} filed application(s) are decided (${pct}%), and ${pending} still `
              + 'await your answer.'
            : `All ${filed} filed application(s) have been decided (${pct}% accepted, `
              + `${declined} declined).`,
    };
  }

  /**
   * The interest funnel beside the money: seeker-days of views, saves, applications, offers.
   *
   * Views are deduplicated per signed-in seeker per day by `listing_demand_view_once_per_day`, so this
   * is attention rather than page hits — the same convention Phase 3's score is built on, and the same
   * reason a refresh cannot look like demand.
   */
  static interest({ views = 0, saves = 0, applications = 0, offers = 0 } = {}) {
    const n = (v) => Math.max(0, Number(v) || 0);
    const seen = n(views);
    return {
      window_days: PriceSuggestion.WINDOW_DAYS,
      views: seen,
      saves: n(saves),
      applications: n(applications),
      offers: n(offers),
      state: seen || n(saves) || n(applications) || n(offers) ? 'recorded' : 'quiet',
      words: seen || n(saves) || n(applications) || n(offers)
        ? `In the last ${PriceSuggestion.WINDOW_DAYS} days: ${seen} seeker-day(s) of views, `
          + `${n(saves)} save(s), ${n(applications)} application(s) filed, ${n(offers)} offer(s) made.`
        : `Nothing has been recorded from a signed-in seeker on this unit in the last `
          + `${PriceSuggestion.WINDOW_DAYS} days. A quiet unit is not a signal, and this page does `
          + 'not treat it as one.',
    };
  }

  /**
   * §9's two measures the platform cannot compute, and why — so the page can print them as absences
   * instead of leaving a landlord to wonder whether the tool forgot.
   *
   * "Disputes and complaints": `listings.review_log` is staff moderation of a listing's own content
   * and `events` is an audit trail, neither of which is a complaint, and no table in `db/schema.sql`
   * records a dispute between two people. "Landlord satisfaction": there is no survey, no rating of a
   * landlord, and no rating of a unit either — so no star average is being shown here, and none is
   * being estimated from offer counts.
   */
  static absent() {
    return [
      {
        measure: 'Disputes and complaints',
        because: 'No table records a dispute or a complaint between a landlord and a seeker. '
          + '`listings.review_log` is staff moderation of listing content, which is a different thing.',
      },
      {
        measure: 'Landlord satisfaction',
        because: 'Nothing asks it. There is no survey and no rating of a landlord or a unit, so no '
          + 'score is shown here and none is inferred from how their offers went.',
      },
      {
        measure: 'Application completion rate',
        because: 'An application row is written when a seeker files the form; a form they opened and '
          + 'left is recorded nowhere, so "share of starts that finished" has no denominator. What '
          + 'this page does show is the share of filed applications that reached a decision.',
      },
    ];
  }

  /**
   * The whole answer for one unit, in the shape the pricing screen prints.
   *
   * Every input is a row the platform already had: nothing here asks a peer, and a caller that has no
   * demand read or no price trail gets the same structure with the affected measure in its `none`
   * state — a page with a missing peer shows fewer facts, not an error page.
   *
   * @param {object} input
   * @param {object} [input.listing]      the unit's row (only `available_from` is read here)
   * @param {object} [input.summary]      `NegotiationRepository.offerSummary`
   * @param {object[]} [input.agreements] `NegotiationRepository.agreementsOnListing`
   * @param {object[]} [input.history]    `ListingRepository.rentHistory`, newest first
   * @param {object} [input.applications] per-status application counts for this unit
   * @param {object} [input.demand]       `{views, saves, applications}` from `DemandRepository`
   * @param {Date}   [input.today]
   */
  static of(input = {}) {
    const today = input.today instanceof Date ? input.today : new Date(input.today || PriceSuggestion.today());
    const vacant = PriceInsights.vacant(input.listing || {}, today);
    const acceptance = PriceInsights.acceptance(input.summary || {});
    const gap = PriceInsights.gap(input.agreements || [], input.history || [], today);
    const decisions = PriceInsights.decisions(input.applications || {});
    const interest = PriceInsights.interest({
      views: input.demand && input.demand.views,
      saves: input.demand && input.demand.saves,
      applications: input.demand && input.demand.applications,
      offers: input.summary && input.summary.listed,
    });
    return {
      window_days: PriceSuggestion.WINDOW_DAYS,
      today: today.toISOString(),
      vacant,
      acceptance,
      gap,
      decisions,
      interest,
      absent: PriceInsights.absent(),
      lines: [
        vacant.words, acceptance.words, gap.words, decisions.words, interest.words,
      ],
    };
  }

  /** The day every measure is counted from, pinned in one place the way Phase 3 pins its window. */
  static today() {
    return PriceSuggestion.today();
  }

  /**
   * Percent, or the em dash the rest of the platform uses for a figure that does not exist.
   *
   * `null` and `undefined` are checked before the coercion, because `Number(null)` is `0` and a page that
   * printed "0%" for a measure below its data floor would turn "not enough evidence" into "nobody
   * accepted an offer" — the two sentences a landlord acts on differently.
   */
  static percent(value) {
    if (value === null || value === undefined || value === '') return '—';
    const n = Number(value);
    return Number.isFinite(n) ? `${n > 0 ? '+' : ''}${n}%` : '—';
  }

  /**
   * A *share* of something, as opposed to `percent()`'s change against a base: never signed.
   *
   * The distinction is the whole reason both exist. "50% of decided offers ended agreed" and "+50%" are
   * different sentences, and a rate that gained a plus sign would read as a rise somebody did a
   * landlord's arithmetic on. Same dash rule, because a measure below its floor has no share either.
   */
  static rate(value) {
    if (value === null || value === undefined || value === '') return '—';
    const n = Number(value);
    return Number.isFinite(n) ? `${n}%` : '—';
  }
}

module.exports = { PriceInsights };
