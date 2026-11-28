'use strict';
const { HttpError } = require('../core/HttpError');

/**
 * All SQL for the negotiation thread and its offers (docs/hybrid-pricing-brief.md §4).
 *
 * Two rules shape every statement here.
 *
 * 1. A landlord's reads are scoped through `listings.listing.landlord_id` and a seeker's through
 *    `negotiation.applicant_id` — never by trusting an id that arrived in a body. The internal
 *    routes web calls pass a user id, and those callers are scoped by the same columns, so a
 *    guessed negotiation id reads nothing rather than somebody else's thread.
 *
 * 2. Expiry is not a job. `turn_over` is computed by the same statement that reads the row,
 *    because a B1 App Service sleeps between requests and has no cron: "has this turn died" must
 *    be answerable from the data at any moment (the reason `turn_expires_at` is a column at all).
 *
 * `applications.application` rows are written by services/web, and only `lockPrice()` touches one
 * from here: the agreed number is the one fact this state machine owns about the application.
 */
class NegotiationRepository {
  /** The statuses a thread can still be acted on in — the same pair the partial unique index uses. */
  static LIVE = ['awaiting_landlord', 'awaiting_applicant'];

  /**
   * The same two words, written into SQL rather than bound.
   *
   * `turn_over` needs this list in every read, and binding it as a parameter made each read carry an
   * extra argument whose position had to agree with the filter's — one placeholder short of that and
   * `= ANY($2)` receives a listing id and the query fails at the database instead of here. It is a
   * constant string with no user input in it, so inlining it is the smaller risk. `LIVE` above stays
   * the JS half of the same fact, and the two lists are kept in step by the test in
   * `test/negotiation-sql.test.js`.
   */
  static LIVE_SQL = `'{awaiting_landlord,awaiting_applicant}'::text[]`;

  /**
   * §4's collection style, in the one form the database is asked in: a landlord's turn, a window
   * that has passed, and no answer deadline started behind it.
   *
   * This is a constant rather than three conditions written out in each statement because there are
   * now three statements that have to mean exactly the same thing — the `collect_due` flag every read
   * computes, the listing-wide sweep that gathers the threads owed an answer (Phase 4: the decision
   * is about a *unit*, so it has to see all of them), and the compare-and-set that hands one reader
   * the right to answer (`startTurnAfterCollection`). If those three ever disagree about what "due"
   * means, the sweep reads a thread the claim then refuses, or a reader claims a thread the flag
   * never offered — and both of those are a decision nobody is told about. The third condition is the
   * one that matters: opening a collecting thread deliberately leaves `turn_expires_at` NULL (a
   * 24-hour turn inside a 48-hour window would expire the seeker's offer while the landlord is still,
   * correctly, waiting for more of them), so a clock on the row is the data's own way of saying
   * "somebody has already looked at this window".
   */
  static COLLECT_DUE_SQL = `n.status = 'awaiting_landlord'
            AND n.collect_until IS NOT NULL AND n.collect_until <= now()
            AND n.turn_expires_at IS NULL`;

  /**
   * The thread with its listing's pricing rules, its application, and the one open offer on it.
   * The open offer is a LATERAL with a LIMIT 1 rather than a plain join: `offer` has no unique
   * index on (negotiation_id, outcome='open'), so a state that somehow held two open offers would
   * duplicate the thread row in every list page instead of showing the newest one.
   *
   * `min_lease_months` is read under both names on purpose: the listing block of the page shape
   * reads `min_lease_months`, and `NegotiationService.#checkLease` reads the `listing_`-prefixed
   * one it gets from `findListing`. One column, two readers.
   *
   * The two collection flags are the same trick as `turn_over`, applied to §4's other reply style.
   * `collecting` is a window still running; `collect_due` is a window that has ended with the
   * automatic rules still owed their answer, and it is `COLLECT_DUE_SQL` — written once, so the sweep
   * that answers a whole unit's offers reads exactly the threads the compare-and-set is later willing
   * to let one reader claim. The database's clock, not this process's, decides when a landlord's
   * 48 hours are up.
   */
  static SELECT_SQL = `
    SELECT n.id, n.listing_id, n.applicant_id, n.landlord_id, n.application_id, n.status,
           n.rounds, n.turn_expires_at, n.collect_until, n.holding_fee_charge_id, n.seeker_area,
           n.accepted_at, n.created_at, n.updated_at,
           l.title AS listing_title, l.city AS listing_city, l.status AS listing_status,
           l.rent_zar AS listing_rent, l.period AS listing_period, l.deposit_zar AS listing_deposit,
           l.min_lease_months, l.min_lease_months AS listing_min_lease,
           l.available_from AS listing_available_from, l.suburb AS listing_suburb,
           l.pricing_mode, l.pricing_tier, l.price_floor_zar, l.auto_accept_zar, l.auto_reject_zar,
           l.max_offer_rounds, l.offer_turn_hours, l.offer_collect_hours,
           a.status AS application_status, a.occupants AS application_occupants,
           a.move_in_date AS application_move_in_date, a.disclosure_token AS disclosure_token,
           a.quoted_rent_zar, a.agreed_rent_zar, a.price_source, a.price_locked_at,
           o.id AS offer_id, o.round AS offer_round, o.author_role AS offer_author_role,
           o.author_id AS offer_author_id, o.rent_zar AS offer_rent_zar,
           o.deposit_zar AS offer_deposit_zar, o.lease_months AS offer_lease_months,
           o.move_in_date AS offer_move_in_date, o.message AS offer_message,
           o.created_at AS offer_created_at,
           (n.status = ANY(${NegotiationRepository.LIVE_SQL})
             AND n.turn_expires_at IS NOT NULL AND n.turn_expires_at <= now())::int AS turn_over,
           -- §4's collect-for-48-hours style, same rule as turn_over: derived from Postgres's clock.
           (n.status = ANY(${NegotiationRepository.LIVE_SQL})
             AND n.collect_until IS NOT NULL AND n.collect_until > now())::int AS collecting,
           (${NegotiationRepository.COLLECT_DUE_SQL})::int AS collect_due,
           (SELECT count(*) FROM applications.offer oc
             WHERE oc.negotiation_id = n.id)::int AS offer_count
      FROM applications.negotiation n
      JOIN listings.listing l ON l.id = n.listing_id
      JOIN applications.application a ON a.id = n.application_id
      LEFT JOIN LATERAL (
        SELECT oo.* FROM applications.offer oo
         WHERE oo.negotiation_id = n.id AND oo.outcome = 'open'
         ORDER BY oo.round DESC LIMIT 1
      ) o ON true`;

  constructor(db) {
    this.db = db;
  }

  // -------------------------------------------------------------- reads

  /** One thread, only if it hangs off one of this landlord's listings. */
  async findOwned(landlordId, negotiationId) {
    return this.db.one(
      `${NegotiationRepository.SELECT_SQL} WHERE n.landlord_id = $1 AND n.id = $2`,
      [landlordId, negotiationId],
    );
  }

  /** One thread, only if this seeker is the applicant on it (the internal route's scope). */
  async findForApplicant(applicantId, negotiationId) {
    return this.db.one(
      `${NegotiationRepository.SELECT_SQL} WHERE n.applicant_id = $1 AND n.id = $2`,
      [applicantId, negotiationId],
    );
  }

  /** Any thread, for the writer that already holds a locked row and needs the fresh one back. */
  async find(negotiationId) {
    return this.db.one(`${NegotiationRepository.SELECT_SQL} WHERE n.id = $1`, [negotiationId])
      .then((row) => row || null);
  }

  /**
   * A landlord's threads, newest-acting first: live ones above settled ones, then most recently
   * touched. The list page gets the open offer and the offer count in the same round trip, so a
   * page of thirty threads is one query, not thirty-one.
   */
  async listForLandlord(landlordId, { status = null, listingId = null, limit = 200 } = {}) {
    const params = [landlordId];
    let where = 'WHERE n.landlord_id = $1';
    if (status) { params.push(status); where += ` AND n.status = $${params.length}`; }
    if (listingId) { params.push(listingId); where += ` AND n.listing_id = $${params.length}`; }
    params.push(limit);
    return this.db.all(
      `${NegotiationRepository.SELECT_SQL} ${where}`
      + ` ORDER BY (n.status = ANY(${NegotiationRepository.LIVE_SQL})) DESC, n.updated_at DESC`
      + ` LIMIT $${params.length}`,
      params,
    );
  }

  async listForApplicant(applicantId, { status = null, limit = 50 } = {}) {
    const params = [applicantId];
    let where = 'WHERE n.applicant_id = $1';
    if (status) { params.push(status); where += ` AND n.status = $${params.length}`; }
    params.push(limit);
    return this.db.all(
      `${NegotiationRepository.SELECT_SQL} ${where}`
      + ` ORDER BY (n.status = ANY(${NegotiationRepository.LIVE_SQL})) DESC, n.updated_at DESC`
      + ` LIMIT $${params.length}`,
      params,
    );
  }

  /**
   * The thread that is still open for this seeker on this listing, if any (brief §4's one-per-pair).
   * A full row rather than a handful of columns, because the duplicate path in
   * `NegotiationService.open()` hands what it finds straight to the page shape.
   */
  async liveForPair(listingId, applicantId) {
    return this.db.one(`
      ${NegotiationRepository.SELECT_SQL}
       WHERE n.listing_id = $1 AND n.applicant_id = $2
         AND n.status = ANY(${NegotiationRepository.LIVE_SQL})
       ORDER BY n.id DESC LIMIT 1`, [listingId, applicantId]);
  }

  /**
   * The pair's thread that a rent was already agreed on, or null. `open()` reads this before it
   * writes: the brief's §2 deliberately leaves the *application* undecided when a negotiation is
   * accepted (the landlord still approves or declines the person on their own list), and
   * `negotiation_one_live_per_pair` only blocks a second *live* thread — so without this read a
   * seeker could bid again on a unit whose rent is already locked, and two numbers would then
   * claim to be that unit's price for one applicant.
   */
  async agreedForPair(listingId, applicantId) {
    return this.db.one(`
      SELECT n.id, n.accepted_at, n.application_id, a.agreed_rent_zar, a.price_source
        FROM applications.negotiation n
        JOIN applications.application a ON a.id = n.application_id
       WHERE n.listing_id = $1 AND n.applicant_id = $2 AND n.status = 'accepted'
       ORDER BY n.id DESC LIMIT 1`, [listingId, applicantId]);
  }

  /**
   * Every thread on this unit whose collection window has closed and whose rules are still owed an
   * answer — the landlord's own view of "the offers that arrived", in the order the decision is made
   * in. Phase 4 needs the whole set rather than one row because a collection style is a statement
   * about a *unit* ("collect offers for 48 hours and choose the best") while each seeker was told
   * their own window: the threads on one listing are due at different instants, so the sweep runs on
   * each of those instants and compares whatever is due by then.
   *
   * The order is the choice, not a presentation detail, so it is decided in SQL and by the same
   * three keys every time: the highest number on the table wins; the offer that has been waiting
   * longest wins a tie; and `n.id` breaks whatever is left, so two readers standing at the same
   * instant always name the same winner. That is what lets a *per-thread* claim settle a
   * *per-listing* decision — every racing reader converges on one row, and the row's own
   * compare-and-set picks the one that gets to run the rules.
   *
   * `NULLS LAST` is not decoration: a live thread with no open offer is possible (a counter that was
   * settled by a race), and Postgres sorts NULLs first on a DESC by default, which would make an
   * offer that does not exist the best offer on the unit.
   */
  async dueForListing(listingId, { limit = 50 } = {}) {
    return this.db.all(`
      ${NegotiationRepository.SELECT_SQL}
       WHERE n.listing_id = $1
         AND (${NegotiationRepository.COLLECT_DUE_SQL})
       ORDER BY offer_rent_zar DESC NULLS LAST, offer_created_at ASC NULLS LAST, n.id ASC
       LIMIT $2`, [listingId, limit]);
  }

  /**
   * A rent already agreed on this *unit*, by anybody — or null. Phase 4's collection sweep reads
   * this before it accepts anything, and it is the only guard a cross-thread decision has:
   * `negotiation_one_live_per_pair` stops one seeker bidding twice on one unit, and `agreedForPair`
   * stops that same seeker reopening a thread whose price is locked, but neither of them says
   * anything about *another* seeker. Without this read, two collection windows on one unit could
   * each find their own best offer and agree two different people to two different rents, with two
   * holding fees and one room.
   *
   * Pass the transaction's `client` when the answer decides a write, and take `lockListing()`
   * first: a plain read at READ COMMITTED cannot see a row another transaction is about to commit,
   * so the guard alone was what let two auto-accepted threads race each other.
   */
  async agreedForListing(listingId, client = null) {
    const row = await this.db.one(`
      SELECT n.id, n.applicant_id, n.application_id, n.accepted_at, n.holding_fee_charge_id,
             a.agreed_rent_zar, a.price_source
        FROM applications.negotiation n
        JOIN applications.application a ON a.id = n.application_id
       WHERE n.listing_id = $1 AND n.status = 'accepted'
       ORDER BY n.id DESC LIMIT 1`, [listingId], client);
    return row || null;
  }

  /**
   * Serialise decisions about one unit.
   *
   * Every path that can reach `accepted` takes this row lock inside its transaction before it
   * reads `agreedForListing()`: two seekers racing on one room are then answered one after the
   * other, and the loser sees the winner's row instead of a snapshot taken before it committed.
   */
  async lockListing(listingId, client) {
    await this.db.query('SELECT id FROM listings.listing WHERE id = $1 FOR UPDATE', [listingId], client);
  }

  /**
   * Every offer this unit has ever had, counted by how it ended — §9's "offer acceptance rate", as one
   * grouped read rather than a page that walks threads.
   *
   * The join is the listing's, not the thread's: an offer belongs to a negotiation and the negotiation
   * belongs to a unit, and the measure a landlord is being shown is about the unit. `outcome` is the
   * whole CHECK list and nothing else, because a count that silently dropped a word would change the
   * rate it prints while looking exactly like the same query.
   *
   * The fold is a fixed-key object for the same reason `ListingRepository.statusCounts` is one: a
   * listing with no offers answers `{}`, and a page that then prints `undefined / 0` as `NaN%` is a
   * page that shows a landlord a number the database never said. Missing keys are filled with 0 here
   * so the caller's arithmetic is always over real counts.
   *
   * @returns {Promise<object>} each `offer.outcome` word with its count, plus `decided` (every offer
   *   that is not still `open`), `agreed` (`accepted` + `auto_accepted`) and `listed` (all of them)
   */
  async offerSummary(listingId) {
    const rows = await this.db.all(`
      SELECT o.outcome, count(*)::int AS n
        FROM applications.offer o
        JOIN applications.negotiation n ON n.id = o.negotiation_id
       WHERE n.listing_id = $1
       GROUP BY o.outcome`, [listingId]);
    const out = {
      open: 0, accepted: 0, countered: 0, rejected: 0, withdrawn: 0,
      auto_accepted: 0, auto_rejected: 0, expired: 0,
    };
    for (const row of rows) {
      // An outcome the CHECK list does not know is a bug in the schema or in this fold, and either way
      // it must not be dropped: it lands under its own key so `decided` still counts it.
      out[row.outcome] = (Number(out[row.outcome]) || 0) + Number(row.n);
    }
    out.decided = Object.entries(out).filter(([key]) => key !== 'open')
      .reduce((sum, [, n]) => sum + Number(n), 0);
    out.agreed = out.accepted + out.auto_accepted;
    out.listed = out.decided + out.open;
    return out;
  }

  /**
   * The threads on this unit that reached an agreement, newest first, with both numbers each one
   * ended on — §9's "gap between final and list price", from the rows that already exist.
   *
   * `quoted_rent_zar` is read alongside `agreed_rent_zar` because they answer two different questions
   * and only one of them is §9's: the gap to the *asking* price needs `accepted_at` to be measured
   * against the rent that stood on the price trail that day (`ListingRepository.rentHistory`, which
   * the insight service resolves in one pass rather than one read per thread), while the gap to the
   * *figure the seeker was shown* is already on this row. A thread agreed off a promotion's struck-
   * through price has a different answer for each, and §7's "show how every price was worked out" is
   * the reason both are carried instead of the more flattering one.
   *
   * Deliberately no seeker: the measure is about the unit's price, and a landlord who wants the person
   * has the application's own page.
   *
   * @returns {Promise<object[]>}
   */
  async agreementsOnListing(listingId, { limit = 50 } = {}) {
    return this.db.all(`
      SELECT n.id, n.accepted_at, n.application_id, n.rounds,
             a.agreed_rent_zar, a.quoted_rent_zar, a.price_source
        FROM applications.negotiation n
        JOIN applications.application a ON a.id = n.application_id
       WHERE n.listing_id = $1 AND n.status = 'accepted'
       ORDER BY n.accepted_at DESC NULLS LAST, n.id DESC
       LIMIT $2`, [listingId, Math.min(200, Math.max(1, Number(limit) || 50))]);
  }

  /**
   * How long this unit's landlord takes to answer an offer — brief §5's "landlord reply time", counted
   * over every seeker who has ever put a number on the table here.
   *
   * Four decisions are written into this statement, and each is the reason it is one grouped read
   * rather than a page that walks threads:
   *
   * - **The clock starts at the seeker's first offer** (`round = 1`: the instant they named a number)
   *   and stops at the landlord's *first own move* — a counter of their own, the instant a rent was
   *   agreed, or the stamp on a decline. `LEAST` ignores NULLs, so a thread answers with whichever of
   *   those it has, and the earliest of them is the reply the seeker actually waited for.
   * - **An automatic rule's answer counts.** §4's auto-accept and auto-reject reply within seconds, and
   *   they are the landlord's own thresholds doing what they were told; from the seeker's chair the
   *   offer got an answer. Splitting the rule out is §9's job — that page is showing a landlord their
   *   own habits — and a seeker comparing four units is not being shown somebody's settings.
   * - **A decline is read from `updated_at`**, because nothing else on the row says when it happened:
   *   an `offer` keeps its outcome but has no outcome timestamp, and a closed thread cannot be written
   *   again (`advance()`'s compare-and-set only accepts a live status). So for a thread whose last
   *   status is `rejected`, that column is the answer and no later write can move it.
   * - **A thread nobody answered is not folded into the median.** `awaiting` carries the ones still on
   *   the landlord's desk, and a lapsed or withdrawn thread contributes nothing: "nobody answered three
   *   of these" is the sentence a seeker needs, and a smaller average is a lie about it.
   *
   * `answered` counts only threads whose answer can be *measured* — both instants exist and the second
   * is not before the first — so `answered <= asked` always holds and no hour is worked out of a row
   * that cannot support it.
   *
   * Deliberately no person and no money: no `applicant_id`, no name, no rent. §5 asks what a landlord's
   * habit is, and the smallest fact that answers that is the one worth sending over a boundary.
   *
   * @param {Array<number|string>} listingIds
   * @returns {Promise<Map<string, {threads: number, asked: number, answered: number, awaiting: number,
   *   median_hours: number|null, avg_hours: number|null}>>} keyed by listing id. An id with no threads
   *   is absent from the map, which is "nobody has offered here yet" — different from a peer that did
   *   not answer, and the page says the two apart.
   */
  async responseTimes(listingIds) {
    const ids = NegotiationRepository.positiveIds(listingIds);
    if (!ids.length) return new Map();
    const rows = await this.db.all(`
      WITH threads AS (
        SELECT n.id, n.listing_id, n.status, n.accepted_at, n.updated_at
          FROM applications.negotiation n
         WHERE n.listing_id = ANY($1::bigint[])
      ),
      first_ask AS (
        SELECT o.negotiation_id, min(o.created_at) AS asked_at
          FROM applications.offer o
          JOIN threads t ON t.id = o.negotiation_id
         WHERE o.author_role = 'applicant' AND o.round = 1
         GROUP BY o.negotiation_id
      ),
      first_answer AS (
        SELECT t.id AS negotiation_id,
               LEAST(landlord.answered_at, t.accepted_at,
                     CASE WHEN t.status = 'rejected' THEN t.updated_at END) AS answered_at
          FROM threads t
          LEFT JOIN LATERAL (
            SELECT min(o.created_at) AS answered_at
              FROM applications.offer o
             WHERE o.negotiation_id = t.id AND o.author_role = 'landlord'
          ) landlord ON TRUE
      ),
      replies AS (
        SELECT t.listing_id,
               a.asked_at IS NOT NULL AS asked,
               t.status = 'awaiting_landlord' AS awaiting,
               -- The hours between the two instants, or nothing. The float8 cast is because EXTRACT
               -- returns a numeric, and a numeric arrives over the wire as a string.
               CASE WHEN ans.answered_at IS NOT NULL AND ans.answered_at >= a.asked_at
                    THEN (EXTRACT(EPOCH FROM (ans.answered_at - a.asked_at)) / 3600.0)::float8
               END AS hours
          FROM threads t
          LEFT JOIN first_ask a ON a.negotiation_id = t.id
          LEFT JOIN first_answer ans ON ans.negotiation_id = t.id
      )
      SELECT r.listing_id, r.threads, r.asked, r.awaiting, m.answered,
             m.median_hours, m.avg_hours
        FROM (SELECT listing_id, count(*)::int AS threads,
                     count(*) FILTER (WHERE asked)::int AS asked,
                     count(*) FILTER (WHERE awaiting)::int AS awaiting
                FROM replies GROUP BY listing_id) r
        LEFT JOIN (SELECT listing_id, count(*)::int AS answered,
                          percentile_cont(0.5) WITHIN GROUP (ORDER BY hours) AS median_hours,
                          avg(hours) AS avg_hours
                     FROM replies WHERE hours IS NOT NULL GROUP BY listing_id) m
               ON m.listing_id = r.listing_id
       ORDER BY r.listing_id`, [ids]);
    const num = (value) => {
      const n = Number(value);
      return value === null || value === undefined || !Number.isFinite(n) ? null : n;
    };
    const out = new Map();
    for (const row of rows) {
      const hours = (value) => {
        const n = num(value);
        return n === null ? null : Math.round(n * 100) / 100;
      };
      out.set(String(row.listing_id), {
        threads: num(row.threads) || 0,
        asked: num(row.asked) || 0,
        awaiting: num(row.awaiting) || 0,
        // The join's half-row: nothing measurable on this unit answers NULL, and 0 is the honest count.
        answered: num(row.answered) || 0,
        median_hours: hours(row.median_hours),
        avg_hours: hours(row.avg_hours),
      });
    }
    return out;
  }

  /** Ids a statement may be asked about: positive integers only, deduplicated, capped. */
  static positiveIds(value, cap = 50) {
    const list = Array.isArray(value) ? value : [value];
    const out = [];
    for (const raw of list) {
      const n = Number(raw);
      if (Number.isInteger(n) && n > 0 && !out.includes(n)) out.push(n);
      if (out.length >= cap) break;
    }
    return out;
  }

  /**
   * The thread that produced this application, newest first, or null when the unit was let straight
   * off its listed price. An acceptance reads this only to stamp `lease.negotiation_id`, so a rent
   * on the host's ledger can be traced back to the rounds that agreed it. No thread is not an error:
   * the stay is opened without the link.
   */
  async threadIdForApplication(applicationId) {
    const row = await this.db.one(`
      SELECT id FROM applications.negotiation
       WHERE application_id = $1
       ORDER BY id DESC LIMIT 1`, [applicationId]);
    return row ? row.id : null;
  }

  /** How many threads this seeker has open across the platform — the cap web's form reads too. */
  async openCountForApplicant(applicantId) {
    const row = await this.db.one(`
      SELECT count(*)::int AS n FROM applications.negotiation
       WHERE applicant_id = $1 AND status = ANY($2)`, [applicantId, NegotiationRepository.LIVE]);
    return row ? Number(row.n) : 0;
  }

  /**
   * The landlord's offer counts by status — the sidebar's badge and the pricing screen's
   * "3 waiting for you". `open` is the number that still needs an answer from anybody.
   *
   * `collecting` is §4's reply style read back out of the same rows: threads the landlord asked to be
   * collected rather than answered, still inside their window. It is a subset of
   * `awaiting_landlord`, not a status of its own — the thread genuinely is waiting on the landlord,
   * and the page says so in different words — and it is counted by Postgres's clock for the same
   * reason `collect_due` is: nobody is going to run a job to move these numbers.
   */
  async pendingSummary(landlordId) {
    const rows = await this.db.all(`
      SELECT n.status, count(*)::int AS n,
             count(*) FILTER (WHERE n.status = 'awaiting_landlord'
                                  AND n.collect_until IS NOT NULL
                                  AND n.collect_until > now())::int AS collecting
        FROM applications.negotiation n
       WHERE n.landlord_id = $1
       GROUP BY n.status`, [landlordId]);
    const out = {
      awaiting_landlord: 0, awaiting_applicant: 0, accepted: 0,
      rejected: 0, withdrawn: 0, expired: 0, total: 0, collecting: 0,
    };
    for (const row of rows) {
      out[row.status] = row.n;
      out.collecting += row.collecting;
      out.total += row.n;
    }
    out.open = out.awaiting_landlord + out.awaiting_applicant;
    return out;
  }

  // -------------------------------------------------------------- the listing side

  /**
   * The listing a negotiation is about, with its pricing rules. `landlordId` scopes the read for a
   * landlord; the internal routes pass null and the service re-checks the allowlist, because a
   * seeker is allowed to offer on somebody else's unit — they are not allowed to name which one.
   */
  async findListing(listingId, landlordId = null) {
    const params = [listingId];
    let sql = `
      SELECT l.id, l.property_id, l.landlord_id, l.title, l.description, l.city, l.suburb,
             l.status, l.rent_zar, l.deposit_zar, l.period, l.min_lease_months, l.capacity,
             l.available_from, l.pricing_mode, l.pricing_tier, l.price_floor_zar,
             l.auto_accept_zar, l.auto_reject_zar, l.max_offer_rounds, l.offer_turn_hours,
             l.offer_collect_hours
        FROM listings.listing l
       WHERE l.id = $1`;
    if (landlordId) { params.push(landlordId); sql += ' AND l.landlord_id = $2'; }
    return this.db.one(sql, params);
  }

  // -------------------------------------------------------------- writes

  /**
   * Open a thread. The conflict target is the partial unique index itself, and `DO NOTHING` is
   * what makes a seeker's double press idempotent: the retry reads the thread that already exists
   * instead of becoming a second one or a 500.
   *
   * `status` is the caller's because an offer that walks straight into an automatic rule is not
   * awaiting anybody: it is inserted already closed, and its first round is written in the same
   * transaction with a matching outcome.
   *
   * `collectUntil` is §4's second reply style: a timestamp means the landlord is collecting offers
   * and no automatic rule runs until it passes, and with it the turn clock is left NULL on purpose —
   * a 24-hour turn that expires inside a 48-hour window would tell the seeker the landlord let the
   * clock run when the landlord never asked to be asked yet. NULL means reply-as-they-arrive.
   * @returns {Promise<{id: string, created: boolean}>}
   */
  async insert({ listingId, applicantId, landlordId, applicationId, seekerArea = '',
    status = 'awaiting_landlord', rounds = 1, turnExpiresAt = null, collectUntil = null }, client = null) {
    const row = await this.db.one(`
      INSERT INTO applications.negotiation
        (listing_id, applicant_id, landlord_id, application_id, seeker_area, status, rounds,
         turn_expires_at, collect_until, accepted_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, CASE WHEN $6 = 'accepted' THEN now() ELSE NULL END)
      ON CONFLICT (listing_id, applicant_id)
        WHERE status IN ('awaiting_landlord','awaiting_applicant')
        DO NOTHING
      RETURNING id`,
    [listingId, applicantId, landlordId, applicationId, seekerArea, status, rounds, turnExpiresAt,
      collectUntil], client);
    if (row) return { id: row.id, created: true };
    const existing = await this.liveForPair(listingId, applicantId);
    if (!existing) throw HttpError.conflict('This negotiation could not be opened, please try again');
    return { id: existing.id, created: false };
  }

  /**
   * Add one offer to a thread. `round` comes from the caller, and the table's
   * UNIQUE (negotiation_id, round) is the backstop that makes a forgotten cap check impossible to
   * ship — a fourth offer in a three-round thread has nowhere to be written.
   */
  async insertOffer({ negotiationId, round, authorRole, authorId, rentZar, depositZar = null,
    leaseMonths = null, moveInDate = null, message = '', outcome = 'open' }, client = null) {
    try {
      return await this.db.one(`
        INSERT INTO applications.offer
          (negotiation_id, round, author_role, author_id, rent_zar, deposit_zar, lease_months,
           move_in_date, message, outcome)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        RETURNING *`,
      [negotiationId, round, authorRole, authorId, rentZar, depositZar, leaseMonths,
        moveInDate, message, outcome], client);
    } catch (err) {
      if (err && err.code === '23505') throw HttpError.conflict('This round has already been offered');
      throw err;
    }
  }

  /** Close the offer a reply is answering. Only an open one can be closed, so a double press loses. */
  async settleOffer(offerId, outcome, client = null) {
    const rows = await this.db.all(
      `UPDATE applications.offer SET outcome = $2 WHERE id = $1 AND outcome = 'open' RETURNING id`,
      [offerId, outcome], client,
    );
    return rows.length > 0;
  }

  /**
   * Move a live thread on, one statement, with the live guard inside it.
   * `settled` is how the caller knows it won the race against a concurrent reader that was about
   * to do the same thing — and therefore whether the notice and the chat card are its to send.
   *
   * `accepted` owns the clock and the timestamp: a thread that reached an agreement has no turn to
   * expire, so the statement that stamps `accepted_at` also clears `turn_expires_at` — and the
   * caller's `expiresAt` is ignored rather than written twice, because two assignments to the same
   * column in one UPDATE is an error Postgres refuses rather than a last-one-wins.
   */
  async advance(negotiationId, { from = NegotiationRepository.LIVE, to, round = null,
    expiresAt = undefined, chargeId = undefined, accepted = false }, client = null) {
    const params = [negotiationId, to];
    let sql = `UPDATE applications.negotiation SET status = $2, updated_at = now()`;
    if (round !== null) { params.push(round); sql += `, rounds = $${params.length}`; }
    if (expiresAt !== undefined && !accepted) {
      params.push(expiresAt); sql += `, turn_expires_at = $${params.length}`;
    }
    if (chargeId !== undefined) { params.push(chargeId); sql += `, holding_fee_charge_id = $${params.length}`; }
    if (accepted) sql += ', accepted_at = now(), turn_expires_at = NULL';
    params.push(from);
    sql += ` WHERE id = $1 AND status = ANY($${params.length}) RETURNING *`;
    const row = await this.db.one(sql, params, client);
    return row ? { row, settled: true } : { row: null, settled: false };
  }

  /**
   * Close §4's collection window, once, by starting the landlord's turn on it.
   *
   * This is `advance`'s trick applied to the clock instead of the status, and the predicate is
   * `COLLECT_DUE_SQL` — the same three facts `dueForListing` selected the queue with, so a thread the
   * sweep was told about can never be a thread the sweep is refused. The write only lands while the
   * row is still a live `awaiting_landlord` thread whose window has passed and which has no turn
   * deadline yet; that last condition is the whole point, because it is what makes the row's own data
   * say "nobody has evaluated this window". Two readers of the same expired window race, one wins,
   * and the rules run once rather than twice. Running them twice would be two notices and, on the
   * accepting branch, two holding fees.
   *
   * Phase 4 makes this claim do more than mark one thread: the decision is now taken across a unit's
   * threads, so the sweep claims the row it intends to answer *before* it answers anything, and a
   * reader that loses the claim walks away without touching anybody. The claim is still per row —
   * what makes the listing-wide decision safe is that its winner is chosen by a deterministic order
   * (`dueForListing`), so racing readers are all claiming the same row.
   *
   * The caller that loses gets `settled: false` and re-reads: the winner's answer is already in the
   * row, and a page does not need to know which of the two of it wrote it.
   */
  async startTurnAfterCollection(negotiationId, expiresAt, client = null) {
    const row = await this.db.one(`
      UPDATE applications.negotiation n
         SET turn_expires_at = $2, updated_at = now()
       WHERE n.id = $1
         AND (${NegotiationRepository.COLLECT_DUE_SQL})
      RETURNING *`,
    [negotiationId, expiresAt], client);
    return row ? { row, settled: true } : { row: null, settled: false };
  }

  /**
   * The price lock (brief §6): the number a negotiation ended on belongs to the application, not
   * to the listing, because a landlord is allowed to re-price the unit tomorrow.
   *
   * `quoted` is written the moment the seeker's first offer exists — what they saw and answered,
   * kept even if the thread dies. `price_source` only becomes `offer` once a number is actually
   * agreed, so a lapsed negotiation cannot quietly re-price the application it hung off.
   */
  async lockPrice(applicationId, { quoted = null, agreed = null }, client = null) {
    const sets = ['price_locked_at = now()'];
    const params = [applicationId];
    if (agreed !== null) {
      params.push(agreed);
      sets.push(`agreed_rent_zar = $${params.length}`);
      sets.push('price_source = \'offer\'');
    }
    if (quoted !== null) {
      params.push(quoted);
      sets.push(`quoted_rent_zar = $${params.length}`);
    }
    return this.db.one(
      `UPDATE applications.application SET ${sets.join(', ')} WHERE id = $1 RETURNING *`,
      params, client,
    );
  }

  // -------------------------------------------------------------- offer reads

  /** The whole history of a thread, oldest round first — §4 asks for the trail, not the last number. */
  async offers(negotiationId) {
    return this.db.all(`
      SELECT id, negotiation_id, round, author_role, author_id, rent_zar, deposit_zar, lease_months,
             move_in_date, message, outcome, created_at
        FROM applications.offer
       WHERE negotiation_id = $1
       ORDER BY round`, [negotiationId]);
  }

  async openOffer(negotiationId, client = null) {
    return this.db.one(`
      SELECT * FROM applications.offer
       WHERE negotiation_id = $1 AND outcome = 'open'
       ORDER BY round DESC LIMIT 1`, [negotiationId], client);
  }
}

module.exports = { NegotiationRepository };
