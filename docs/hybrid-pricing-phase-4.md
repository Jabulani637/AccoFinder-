# Hybrid pricing — Phase 4 handover

What §8's fourth row of `docs/hybrid-pricing-brief.md` ("automation and ranking — auto-accept rules,
comparison view refinements, price insights") turned into. It is three stages, in the order they were
built: the cross-thread offer decision that §4's collection style always promised and Phase 2/3 left
half-done, §9's success measures as a landlord-readable panel, and §5's comparison as a seeker-readable
page. Read `docs/hybrid-pricing-phase-1.md` first and `docs/hybrid-pricing-phase-2-3.md` second — this
phase is built on Phase 1's offer state machine and auto-accept rules, on Phase 2/3's collection window
and demand capture, and on nothing else.

**Nothing here is deployed, and nothing here is committed.** The tree at `C:\Users\hp\Desktop\ACCOFINDER`
is just over 200 paths of working-tree changes on top of `eb829df` (204 at the time of writing), and the
Phase 2/3 §7 situation is unchanged: the schema for Phases 1-4 is applied to the local development database
and **not** to the Azure one. See §7.

Two decisions were taken before this phase started, and every section below is shaped by them.

- **All three halves, automation first.** Not a thin slice of "ranking": the queue decision, the insights
  and the comparison page are all built.
- **Only provable signals are ranked.** §5 asks cards to show price, rating, house condition, location and
  an "ETA" that means earliest move-in date, landlord reply time, next viewing slot and commute time. Four
  of those can be measured from rows that exist. Three cannot — there is no rating table, no inspection or
  condition table, and no appointment table anywhere on this platform — so they are printed **as named
  absences with the reason each is absent**, and no star, badge or slot is estimated. A rank built on an
  invented signal would be a paid placement with nobody paying.

Line numbers are as of this writing; the files grew during this phase and the earlier documents' numbers
have drifted (Phase 2/3 cites `rules.collectHours` at 763; it is at 899 now). Grep for the name, not the
number.

---

## 1. What shipped

| Surface | Files | What it is |
|---|---|---|
| Stage 1 — the queue decision | `services/portal/src/services/NegotiationService.js` (now 1753 lines; `#endCollection` 1141, `collectOver` 1015, `#answer` 1059, `#answerSet` 1085, the three sentences at 1029/1036/1047), `src/repositories/NegotiationRepository.js` (684; `dueForListing` 218, `agreedForListing` 236, `startTurnAfterCollection` 627, `COLLECT_DUE_SQL`) | The collection window now closes with a decision about the **unit**, not about the one thread a page happened to read |
| Stage 2 — §9 insights | `src/models/PriceInsights.js` (464, new), `src/services/PriceInsightService.js` (115, new), repo reads `offerSummary` (264) and `agreementsOnListing` (304), `src/controllers/NegotiationController.js` (262 `#renderPricing`, 286-287 the read, 305-310 the payload), `src/views/pricing.ejs` (389 the `price-insights` card), `src/Portal.js` (244-251 wiring, 337 injection, route 516) | Five measures from the platform's own rows, each with a data floor, each saying whether it is measured, thin or not measurable at all |
| Stage 3a — reply times | `src/repositories/NegotiationRepository.js` `responseTimes` (351), `src/controllers/NegotiationController.js` `internalResponseTimes` (455) with `MAX_BATCH` (32) and `batchIds` (39), route `Portal.js:653` | One grouped read over every thread a unit has ever had, answering "how long does this landlord take", with no person and no money in its rows |
| Stage 3b — the seeker's page | `services/web/src/models/Compare.js` (502, new), `src/services/CompareService.js` (259, new), `src/controllers/CompareController.js` (50), `src/WebApp.js` (149, 229), `src/core/PortalClient.js` (161), `views/compare.ejs` (191), `public/js/compare.js` (110), `views/profile.ejs` (the row that opens it) | `GET /compare`: the seeker's own saved places, ranked on the four measurable signals, with the weights, the arithmetic of every score and the three gaps printed on the page |
| Verification | `services/portal/scripts/check-comparison.js` (655, new), portal `test/best-offer.test.js` (13), `test/response-times.test.js` (5), `test/price-insights.test.js` (30), web `test/compare-view.test.js` (68) | 116 new tests and 41 database-side checks, all green |

No schema change, no new notice kind, no new environment key. Phase 4 is arithmetic over tables Phase 1-3
already put there — which is also why nothing here needs a migration before it can run (§7).

## 2. Where each rule of the brief is enforced

The brief's section numbers are in brackets.

- **"Collect offers for 48 hours and choose the best" [§4]** — this is the sentence Phase 2/3 shipped only
  half of: the window existed, and `#endCollection` used to run `autoDecision` on the single offer of the
  thread that happened to be read, so two seekers whose numbers both cleared auto-accept were both accepted.
  The sweep now reads the whole queue on the unit — `dueForListing` (218), "every thread whose window has
  closed and whose rules are still owed an answer", ordered by three fixed keys — and gives that set one
  answer. Four outcomes, in the brief's own precedence (`#endCollection`, 1141-1213):
  1. **the unit is already agreed** with somebody else, so the whole queue is declined with `TAKEN_NOTE`.
     This read is the only guard: `negotiation_one_live_per_pair` blocks a second *live* thread for the same
     *pair* and says nothing about a different seeker, so without `agreedForListing` two windows an hour
     apart could each find their own best offer and agree two people to two rents with two holding fees for
     one room.
  2. **the best offer clears auto-accept**, and the rule answers it through the same `#close` a human answer
     takes — so the price lock, the holding fee, the event and both notices are Phase 1's, not a second
     implementation of them. The rest of the queue is declined in the same pass.
  3. **the best number is below the refuse line**, which means every number in the queue is: one comparison
     yields §4's one refusal, and the rest are declined as out-of-range rather than as out-competed.
  4. **the numbers are inside the landlord's range**, so it is *their* turn on all of them: each thread is
     claimed, gets its ordinary 24-hour clock, and is announced once as `collect_closed` — the same notice
     Phase 2/3 built for a one-thread window, now sent once per thread in the set (`test/collect-window.test.js`
     holds the single-thread case, `test/best-offer.test.js` the three-of-three case at 255-263).
  Underneath all four: **whoever loses the claim sends nothing**. The order is deterministic (highest rent,
  then longest-waiting, then `n.id`), so every reader standing at that instant names the same row, and that
  row's compare-and-set (`startTurnAfterCollection`, with `COLLECT_DUE_SQL` inside its WHERE) makes the
  listing-wide decision happen exactly once. There is still no scheduler — the first seeker or landlord to
  look at a thread is the one who evaluates the queue, which is a deliberate continuation of Phase 1's
  "evaluated on read" doctrine.
- **The automatic rules still run first, and the lowest price stays private [§4]** — unchanged rule, now
  applied to a set. What Phase 4 added to the privacy half is the wording of the three sentences, and each
  is written to say nothing it must not: `NOT_BEST_NOTE` ("this unit was offered to the strongest of the
  offers collected") names no person, no rival rent and no floor — a declined seeker told "R7 500 beat you"
  has been handed the number to bid next time; `TAKEN_NOTE` names nobody because there is nobody it is
  honest to name; `bestOfNote(count)` states how many offers were weighed and is attached **only to a yes**
  (a refusal already has §4's "outside the landlord's range", and a count would bury it) and **only when a
  comparison actually happened** (one thread gets no sentence at all, so the ordinary auto-accept trail
  reads exactly as it did before this phase).
- **An accepted price is locked, shown with its history, used in the letter [§4]** — untouched, because the
  sweep reaches it by reusing `#close` rather than by reimplementing it. One consequence worth knowing: the
  fee stays singular by construction, since only the thread that reached an agreed number raises one, and
  `#answerSet` declines the losers without touching payments.
- **§9's success measures, as a landlord-readable panel** — `models/PriceInsights.js`. Three of §9's six
  measures are computed from real rows, exactly as §9 words them: **days vacant** (`vacant` 263, through Phase
  3's own `PriceSuggestion.vacantDays`, with a 30-day watch flag), **offer acceptance rate** (`acceptance` 198,
  off `offerSummary`, plus the split between what the landlord answered and what their rule answered) and **gap
  between final and list price** (`gap` 74, off `agreementsOnListing` against the unit's own price history). Two
  more cards are next to them for the same reason: `decisions` (302), the share of **filed** applications that
  have reached a decision, and §6's demand read reused as `interest` (339) — a landlord who cannot see the views
  and saves cannot judge the other figures. §9's three asks that no table on this platform can answer are
  printed beside them **by name, with the reason each is absent** (`absent` 368): **disputes and complaints**
  (`listings.review_log` is staff moderation of listing content, and nothing records a dispute between two
  people), **landlord satisfaction** (nothing asks it, so no star average is shown and none is inferred from how
  their offers went), and **application completion rate** — the honest version of that one is worth reading
  twice: an `applications.application` row is written when a seeker *files* the form, so a form opened and
  abandoned is recorded nowhere, "share of starts that finished" has no denominator, and the page shows the
  share of filings that got decided instead of inventing the other number.
  Every measure has a **data floor stated as a constant** (`MIN_DECIDED_OFFERS` 5, `MIN_AGREEMENTS` 3,
  `MIN_APPLICATIONS` 5) and, below its floor, the field is the platform's em dash rather than a small
  sample's average — and for acceptance and decisions the percentage is withheld from the *sentence* too, so
  a page cannot leak back the figure the field withheld. `price_floor_zar` and the two automatic rule amounts
  never enter this file at all: §9's measures are about asking prices and outcomes, and a landlord showing a
  panel is not showing themselves their own private minimum.
  It is a **read, never a write, and never a fetch of the private floor** (`PriceInsightService.forListing`,
  70; each of its five reads goes through `#read`, 100, which logs and degrades to an empty answer so one
  broken count cannot take the pricing screen down with it). It sits on the per-unit pricing screen because
  the ownership door worth trusting is the one `ListingService.get()` already enforces.
- **§5's comparison, on the signals that exist** — `services/web/src/models/Compare.js`. The four ranked
  signals are the rent the seeker is actually shown (`shownRentZar`, so a live discount counts — the page
  ranks on the figure §6 promises a seeker sees one at a time), **earliest move-in date** (`days_until`,
  with a past date meaning "ready now", not a negative wait), **landlord reply time** (the median hours from
  `responseTimes`, and only from `MIN_REPLY_ANSWERS` = 3 answered threads up — two answers are a count, not
  a habit) and **commute time** (the map service's car minutes to the destination the seeker chose, walking
  only when the road did not answer). `WEIGHTS` (56) is 40/20/20/20 with a `why` sentence per entry,
  `WEIGHT_TOTAL` is 100, `NOTE` (102) says the best of these four scores 100 whether or not it is anybody's
  first choice in the city, and `GUARDRAIL` (107) is §5's "no hidden paid placement" in one line: the ranking
  is arithmetic over those four signals and nothing else, and the price used is the one every seeker is
  shown for that unit. `ABSENT` (82) names rating, house condition and next viewing slot with the reason each
  is absent — including the trap in the middle one: `listings.review_log` is staff moderation of a listing's
  own text, which is not a condition report, and is not used.
- **"Show how every price was worked out" [§7], extended to a score** — `scoreOf` (337) normalises each
  signal between the best and worst *measurable* value on the page, and `scoreLine` (388) prints the sum a
  score is: the four fractions, the earned-over-used total, and the missing weight spelled out when a row
  could not be measured on everything ("the average is over the 80 weight points that could be measured, not
  the full 100, so 20 point(s) are left out of both halves of this sum rather than scored as though they
  were won"). The printed fractions add to the printed total by construction (`share_text` is emitted with
  the number, not recomputed by the template) and a test asserts that every printed fraction adds up (§4/3).
- **Nothing about the person is an input** — the page's payload carries no seeker field, no landlord name,
  and no query text beyond the destination's own label, which is scrubbed to one line of 120 characters,
  printed back, and **never** sent to a provider (`test/compare-view.test.js`: "the label never reaches a
  provider call"). `Compare.WEIGHTS` has no `rating` key precisely so a later hand cannot add one and leave
  the disclosure sentence lying about what the score reads.

## 3. How to run it and how to check it

Local stack unchanged: web **3020**, portal **3100**, notify 3400, payments 3500, chat 4000, account 8000;
Postgres on `127.0.0.1:5433`, database `accofinder`. `services/web/.env` points at
`CF_PORTAL_INTERNAL=http://127.0.0.1:3100`.

```bash
cd services/portal && node --test --test-concurrency=1 "test/*.test.js"
cd services/web    && node --test --test-concurrency=1 "test/*.test.js"
```

Re-run just now, both green: **portal 466, web 336**, and in the same sitting **payments 184, provider 88,
notify 34, maps 23, staff 19** — 1 150 JavaScript tests — plus **chat 39** (`python -m pytest tests -q`).
`--test-concurrency=1` still matters on this machine: parallel Node can exhaust commit space and die across
whole files, which reads like a broken feature and is not. Never pass a bare directory, which is a fake
`MODULE_NOT_FOUND`. The four Phase 4 files alone are 116 tests:

```bash
cd services/portal && node --test --test-concurrency=1 "test/best-offer.test.js" \
  "test/response-times.test.js" "test/price-insights.test.js"     # 48
cd services/web    && node --test --test-concurrency=1 "test/compare-view.test.js"   # 68
```

Against the real database — read-only for four parts, rolled back for the fifth:

```bash
cd services/portal && node scripts/check-comparison.js            # or --listing=8, or --quiet
node tools/db-apply.js --check --schema listings,applications      # 0 statement(s) not yet applied
```

`check-comparison.js` is the part the offline suites structurally cannot prove: that the columns the reply-time
statement is built out of exist **in this database**, that its grouped answer is right about real rows, that the
sweep decides correctly on real threads, and that nothing private crosses the internal boundary. It runs **41
checks over five questions** and finishes `Phase 4: every check answered`. The five parts, and the one thing
each is there for:

1. **The columns and constraints.** `collect_until`, `accepted_at`, `updated_at`, `offer.author_role`,
   `offer.round`, `offer.outcome`, and `listing_offer_collect_hours_check` — a schema apply that predates
   Phase 1 would otherwise make every comparison page say "nobody has offered here yet", which is a silence
   shaped like a fact. The bound check accepts both spellings Postgres uses, because this box has seen both
   (§4/5).
2. **The grouped read, cross-checked against a second, independent answer.** `responseTimes` is compared with
   a JavaScript recount over the plain rows — same `percentile_cont(0.5)` interpolation, done by hand — for
   **every listing in the database**, not only the ones with data, so a join that drops threads shows up as a
   mismatch rather than as a plausible small number.
3. **The wire, built by the real controller over real rows.** The response body is captured through the actual
   `internalResponseTimes`, then searched for `applicant_id`, `full_name`, `email`, `phone`, `street`,
   `rent_zar`, `price_floor_zar`, `auto_accept_zar`, `auto_reject_zar`. Plus the empty-batch refusal and the
   `MAX_BATCH` slice.
4. **§9's five measures over this unit's real threads** — the read path is the service's own, with the real
   `ListingService` as its ownership door: an id that belongs to another landlord is answered **404** before a
   single count runs.
5. **The sweep, on this unit's own threads, inside one transaction that is undone deliberately.** The run
   takes up to three distinct seekers' opening offers **as they already stand** on the listing, sets their
   windows due (`collect_until` in the past, their round-1 `offer.outcome` back to `open`) and then decides.
   What it proves on real rows: `dueForListing`'s best-first ordering, one reader claiming a due thread and a
   second reader at the same instant losing the claim and changing nothing, **branch 1** (a thread settled as
   accepted first, then the whole queue declined, no second agreement on the unit, and a declined queue raising
   no money), **branch 2** (the listing's `auto_accept_zar` moved to the best existing number, so the rule
   answers it and the rest are declined with at most one fee attempt, both seekers told the set's answer, and
   the decision landing in `platform.events`), and the window a reader is **not** yet owed — `collect_until` two
   hours ahead leaves the queue untouched. **Branch 3 and branch 4 are held offline** by
   `test/best-offer.test.js` ("a best offer under the refuse line declines the whole queue in the same words",
   211, and "three in-range offers all become the landlord's turn, each asked once", 241), which is the honest
   split: those two need a landlord who does not answer, and this machine's rows are better spent proving the
   two branches that move money. Each probe runs under its own `SAVEPOINT`, because in Postgres one raised
   constraint aborts a transaction and would silence every check after it.

How it stays non-destructive: everything in part 5 is inside one `db.tx(client)` whose last statement throws a
private `ROLLBACK` sentinel; parts 1-4 are reads. The closing checks re-count the tables — on this box they
printed `negotiation 14→14, offer 20→20, offer.* events 30→30` — and re-read the unit's pricing rules to prove
the window the run set is gone with it.

What the run reports about the development data, because it shapes any manual testing:

- Every unit here belongs to **landlord 3**, so the ownership door is proved by asking as an id that owns
  nothing (`900003` on this box) rather than by finding a foreign unit — the check says so in its own detail.
- **Listings 2 and 8 carry 7 threads each.** Listing 2 is the useful one: 7 asked, 4 answered, 1 awaiting,
  `median 0 h`; listing 8 has 3 answers. `offer_collect_hours` is `0` on both, so no window is open on this
  box unless a landlord sets one on the pricing screen — which is how the sweep was watched by hand.
- Listing 2's rules are `auto_accept 5200 / auto_reject 4500 / collect 0 h`, and its own opening offers stand
  at **R5 200, R4 950 and R4 800** on three different seekers — so the queue the run decides is real data, and
  the numbers were never invented for the check: it moves `collect_until`, an `offer.outcome` and, for branch 2,
  the listing's own thresholds.
- **`CF_HYBRID_PRICING=true` with 0 landlord ids allowlisted**, so the fail-closed reads answer "off" for
  everyone here. The insight panel and the discount surfaces are gated by that flag; the comparison page is
  not, because §5's ranking reads only what is on the row. To see a discounted rent inside a score you need
  `CF_HYBRID_LANDLORD_IDS=<that landlord's user id>` in **both** `.env` files and a restart of both.
- The insights page on listing 2 today prints: **vacant measured** (available 2026-09-25, 21 days),
  **acceptance measured** (2 of 10 decided offers agreed = 20%, one by the landlord and one by their
  auto-accept line; 4 countered, 1 refused by the refuse line, 1 ran out, 2 withdrawn, 2 open), **gap thin**
  (2 agreements, one agreed R 210 under asking; the average is `—` because three agreements are the floor),
  **decisions measured** (0 of 6 applications filed, 6 pending), **interest recorded** (0 view-days, 0 saves,
  6 applications, 11 offers) — and three named absences.

Restart both services before any manual pass: the two processes that were up while this phase was written are
running code that has since changed, and Phase 1's §3 warning about that has already cost a false report once.

## 4. What the verification caught, and what it is now

Four of these were defects on the way, each now held by a named test. Two are hazards the check script found
in its own construction, recorded because the next script written the same way will find them again.

1. **The page's own cap was about to be reported as a landlord's takedown.** A seeker with six saved places
   and this page's `MAX_UNITS = 4` would have been told two of them had gone. `forUser` (158-159) now splits
   the two counts — `withdrawn` is measured against the rows that came back standing, and `beyond` is the cap
   coming off before anything is called withdrawn. Held by "a page past its own cap blames the cap, not the
   landlords", "a saved place that was taken down is counted, not dropped in silence", and "every place taken
   down leaves an honest empty page".
2. **`wordsOf` was going to crown a leader that had no score.** With nothing measurable about any unit, the
   first row is still `rows[0]`, and "X leads these four" would have been said about a place with no score at
   all. `wordsOf` (427-433) now answers that case with "None of these could be measured on any of the four
   signals, so there is no ranking here", and a partial leader says **out of what** it leads. Held by "a set
   nobody could measure is not said to be led by anybody" and "a partial leader says out of what it leads".
3. **An unmeasured row printed a fraction of zero.** A row with no signal measured has `weight_used === 0`, and
   "scored out of 0" reads as "out of nothing, so worthless" — while `score_text` for the same row had to stay
   `—` rather than `0`. `scoreOf` (366-376) returns `score: null` when nothing was measurable, and the page
   prints the two numbers every score is made of whenever they differ. Held by "a row nothing could be measured
   about prints a gap, never a fraction of zero", "a place with nothing measurable has no score rather than a
   zero", "the two numbers a score is made of are both shown, so a 100 cannot read as a verdict", and "every
   printed fraction adds up to the printed sum".
4. **`null` coerced to 0 in both tie-breaks.** A unit priced on application has no rent, `null` sorts as `0`,
   and `0` is the *best* rent on a comparison page — so the unpriced room would win every tie against a R1
   room. `rankRent` (474) now sends an absent rent to `Infinity` and `rankScore` (479) sends an absent score to
   `-1`, each in the direction that loses rather than wins. Held by "price on application is not a rent of
   zero, and does not win the tie" and, on the reply side, "a missing median is missing, and is not read as nil
   hours" — the same class, one field over.
5. **Postgres does not store a `BETWEEN`.** The first version of check 1 looked for
   `offer_collect_hours BETWEEN 0 AND 72` in `pg_get_constraintdef` and failed: this box answers
   `offer_collect_hours >= 0 AND offer_collect_hours <= 72`. The check now normalises the text and accepts both
   spellings — and if a future CHECK is written in the other form it still passes, which is the point of
   asserting a bound rather than a string.
6. **`percentile_cont` interpolates, and a recount that rounds to the nearest element is a weaker second
   opinion than it sounds.** The first version of part 2 disagreed with Postgres on every even-length sample
   until it was made to do the same half-index arithmetic (`0.5 * (n - 1)`, the gap between the two neighbours).
   A cross-check must implement the same contract, not a plausible one.

Two things that looked like defects and are not, recorded so nobody "fixes" them: an **instant answer is a real
answer** (a landlord with an auto-accept line replies in seconds, and that is their habit — the page shows the
median and the counts so a seeker can see a set of one, held by "an answer that arrived instantly is not a
landlord who took nought minutes"); and `gap`'s thin branch **does** quote a percentage in its sentence while
`acceptance`'s and `decisions`' do not — because §9's gap question cannot be answered by *counting agreements*
and one observed difference is a fact rather than a rate. That exemption is stated in the code comment, in the
check's own label ("a thin offer or application count keeps its percentage out of the sentence as well as the
field"), and in the passing detail line.

## 5. Contracts the next service must not quietly change

- **`responseTimes`' Map keeps two absences apart, and the page says them as two sentences.** An id **absent
  from the Map** means "nobody has made an offer on this unit" — `CompareService.NO_THREADS` (112) is the
  frozen row that spells it. A whole call of **`null`** means "the peer did not answer", which is AccoFinder's
  gap and not a landlord's (`#replies`, 215). Read the second as the first and the page invents an outage into
  a fact about a person; read the first as the second and every unoffered room on the page gets a warning
  instead of a fact. Held by "a unit that is not in portal's map has no offers, which is not the same as no
  answer", "portal not answering leaves every row unscored on reply time and ranked on the rest", and "a
  portal that throws is the same gap as a portal that says nothing".
- **The reply-time SQL's four decisions are the definition of "reply time" on this platform**, and they are
  in the statement, not in a comment beside it (318-349): the clock starts at the seeker's **first offer**
  (`author_role = 'applicant' AND round = 1`) and stops at the landlord's **first own move** (a counter of
  their own, the agreed instant, or the stamp on a decline, joined with `LEAST`); **an automatic rule's answer
  counts**, because it is the landlord's own threshold doing what it was told — splitting it out belongs to the
  landlord's own §9 panel, which does exactly that; **a decline's instant is read from `updated_at`**, the only
  column that holds it, safe because a closed thread cannot be written again; and **a thread nobody answered is
  not folded into the median** — it is carried in `awaiting` and stated as a count. `answered <= asked` always
  holds. No `applicant_id`, no name, no rent is in the statement, and a consumer must not ask for one.
- **`GET /internal/response-times` is the whole contract.** `?ids=` of at most `MAX_BATCH` = **24**, non-positive
  ids dropped before SQL, an empty or unusable list refused before a statement is built, and six fields per
  unit: `threads, asked, awaiting, answered, median_hours, avg_hours` — keyed as `String(listing_id)`. A new
  consumer must not infer "slow landlord" from an absent id, and must not add a person field to the payload
  because its own page would find it convenient; check-comparison part 3 fails when private names or numbers
  appear in the body.
- **`dueForListing`'s ORDER BY *is* the decision.** The three keys (highest rent, then longest waiting, then
  `n.id`) are what lets a per-thread claim settle a per-listing choice: every racing reader converges on one
  row. Changing the order — or dropping `NULLS LAST`, which a live thread with no open offer would otherwise
  win by Postgres sorting NULLs first on DESC — changes which seeker gets the unit, silently. If a landlord
  ever wants a different notion of "best", it needs to be a stated rule with tests, not a sort tweak.
- **One settlement, one fee, one claim per thread.** `startTurnAfterCollection` is a compare-and-set whose
  WHERE includes `COLLECT_DUE_SQL`, so a sweep can never start a countdown on a thread still inside its own
  window, and a losing reader returns without touching anything. `#answerSet` claims per thread rather than
  trusting the queue it read earlier, and is deliberately **not** one transaction: the answers are independent,
  and rolling a winner's agreement back because a third decline went wrong is worse than a dropped notice. Only
  the thread that reaches an agreed number raises a holding fee.
- **The three sentences are user-facing text with a privacy job.** `NOT_BEST_NOTE`, `TAKEN_NOTE` and
  `bestOfNote` (§2's bullet) are what a declined seeker reads; the notify `offer.rejected` template puts the
  note after "They said:", so they are written in the landlord's voice. None may gain a rival's rent, a rival's
  name, or the landlord's floor. `bestOfNote` stays empty when a single offer was collected.
- **§9's floors are constants in the model, and the dash is part of the measure.** `MIN_DECIDED_OFFERS`,
  `MIN_AGREEMENTS`, `MIN_APPLICATIONS`, `VACANCY_WATCH_DAYS` (43-52) are printed in the sentences they
  enforce, so a page cannot pick its own threshold for "enough evidence". `percent()` and `rate()` return the
  em dash for `null`/`undefined`/`''` and never `0%` — "not enough evidence" and "nobody accepted an offer"
  are two different decisions a landlord would make. Insights write nothing, and `price_floor_zar` plus
  `auto_accept_zar`/`auto_reject_zar` must not enter `PriceInsights.js` — that file's whole privacy claim is
  in its header.
- **`Compare.WEIGHTS`, `WEIGHT_TOTAL = 100`, `MIN_REPLY_ANSWERS = 3` and `MAX_UNITS = 4` are all printed.**
  They are not tuning constants: the page shows each weight with its `why`, the total so a seeker can check the
  arithmetic, and the cap so the "these four" phrasing matches the table. A fifth signal changes `WEIGHT_TOTAL`,
  every `why`, `scoreLine`'s sentence and `GUARDRAIL`'s claim about "these four"; a test asserts that a signal
  is either in the weights or in `ABSENT`, never both (135).
- **`services/web` never reads negotiation SQL.** It calls portal. If a reply-time figure ever needs to come
  from somewhere else, it comes from a new portal read behind the same internal token — not from a second
  implementation of `LEAST(landlord.answered_at, …)` in a web repository, which is how two pages start
  disagreeing about what "answered" means.
- **Expiry and settlement on read, again.** `collectOver`/`#endCollection` exist because there is no scheduler
  on this deployment. A cron that marks windows closed would be a second source of truth; a `collecting`
  boolean column would be a worse one, because it would be wrong between the write and the read that fixes it.

## 6. What is deliberately still open

- **Three §5 signals have no table, and no number was invented for them.** *Rating* — nothing on the platform
  rates a place, a landlord or a seeker, and an average of a silence is still a silence. *House condition* —
  §5 asks for a landlord checklist, verified photos, a staff inspection badge and tenant reviews;
  `grep house_condition` across `services`, `db`, `shared` and `apps` still returns nothing, and
  `listings.review_log` is staff moderation of a listing's own text, which is a different thing. *Next viewing
  slot* — viewings are arranged in chat and no table records an appointment, so there is no earliest slot to
  compare for these four places or any other. All three are printed on the comparison page by name, with those
  reasons.
- **There is still no scheduler, so the sweep stays read-driven.** A collection window closes when somebody
  looks at a thread inside it. The accepted cost is stated in `#endCollection`: a reader that loses the claim
  can briefly render `awaiting_landlord` while the winner is still writing the agreement, and the next read
  shows the answer. A landlord who never opens the desk and whose seekers never reload a thread has a queue
  that sits due forever.
- **`read_failed` cannot see one outage.** `DemandService.shortlist` (`web/src/services/DemandService.js:179-191`)
  catches its own database error and returns `[]`, so a failed read of the seeker's own bookmarks arrives at
  `CompareService.#marks` as an empty list and the page says "you have not saved anything yet". The distinction
  the page is careful to draw everywhere else is undone one layer down. The fix belongs to `shortlist`'s
  callers that need it — a throwaway `null` for a comparison page — and `#marks` already treats a non-array as
  a failure, so it is a one-line change with a caller that does not exist yet. Recorded rather than patched
  under a card page that relies on `[]`.
- **The comparison page has no nav pill.** It is reached from the profile row ("Compare saved places"), which is
  the door Phase 2/3 opened. A seventh pill breaks the nav at its ~1100px label breakpoint, and
  `test/rent-link.test.js:179` asserts the bar's exact six labels (`Home, Find, Community, Messages,
  Applications, Rent`) by name, so adding one is a design decision with a test to rewrite rather than a markup
  edit.
- **§9's measures are per unit only.** A landlord with fourteen units still opens fourteen pages to compare
  them; the every-units-at-once screen that "price insights" suggests is unbuilt, and Phase 2/3's §6 note about
  the suggestion tool is now true of the insights too.
- **The mobile app reads none of Phase 4.** No `Compare` payload, no insight fields, no reply-time consumer in
  `apps/mobile/src` — the same gap Phase 2/3 recorded for advertised prices and the save state, and the same
  reason there is still no `GET /api/offers`.
- **Search still sorts and bands on `rent_zar`**, not on the advertised figure — Phase 2/3's §6 entry, unchanged
  by this phase and still the most likely launch bug. The comparison page ranks on the *shown* rent, so a
  seeker can now see a discount change a ranking while a search order ignores it.
- **Up to four routing calls per comparison render.** `#trip` asks `MapsClient.route()` once per pinned unit,
  in parallel, with no batching and no cache; a page of four units is four provider requests per load, per
  seeker. Fine behind a flag for four landlords, and the first thing to change if this page becomes a default
  surface.

## 7. What deployment still needs

Unchanged from Phase 1's §7 and Phase 2/3's §7, plus one ordering note. **None of it has been run**, and
nothing here is committed.

1. **The schema on Azure.** It has none of Phases 1-4. Phase 4 itself adds **no** schema, so it cannot be
   deployed before its own prerequisites, and its prerequisites are the whole negotiation, pricing, promotion
   and demand set. `node tools/db-apply.js --check --schema listings,applications` prints `0 statement(s) not
   yet applied` **on this box** — evidence that the file is right, not that Azure is. The apply command is
   Phase 1's, with the same "re-issue each section's grants at the end" caveat.
2. **Portal before web, and both restarted.** Stage 3b's page asks portal for reply times; a `acco-web` running
   against a portal that lacks `/internal/response-times` does not break — `#replies` returns `null` and every
   row is unscored on reply time and ranked on the rest, which is the behaviour the tests pin — but it means a
   half-deployed pair is a page silently missing a fifth of its arithmetic. Deploy portal first, confirm the
   route answers, then web.
3. **`CF_MAPS_INTERNAL` on `acco-web`.** The commute weight is the only Phase 4 surface that reaches a service
   other than portal, and `acco-maps` is one of the two apps that is actually live. A web app without that key
   gets `{reason: 'unreachable'}` on every row and says so — a degraded page, not a wrong one.
4. **The flag, on both apps, spelled `true`.** `CF_HYBRID_PRICING` + identical `CF_HYBRID_LANDLORD_IDS` on
   `acco-web` and `acco-portal`, for Phase 1's reasons (portal's `bool()` compares the literal `'true'` where
   web's `getBool` accepts `1`). The insights panel is behind it; the cross-thread sweep is not, because it is
   the enforcement of a rule the landlord set on their own listing — a listing with `offer_collect_hours = 0`
   never enters it.
5. **No new knobs.** Nothing Phase 4 added is configured by environment. The weights, `MAX_UNITS`, the reply-time
   `MIN_REPLY_ANSWERS`, the three §9 floors, the `MAX_BATCH` of 24 and the queue order are constants in code,
   for the Phase 2/3 reason: a number a seeker's ranking depends on should change with a commit and a test, not
   with a settings edit nobody reviewed. If launch needs any of them as `CF_` keys, the tests that assert the
   printed figures (`compare-view.test.js`, `price-insights.test.js`) must become fixtures that receive them or
   they will keep passing against defaults while the service reads something else.
6. **Phase 4 cannot be exercised on Azure yet regardless** — `acco-web`, `acco-portal`, `acco-pay` and
   `acco-notify` have never been deployed; only `acco-account` and `acco-maps` are live.

## 8. What the earlier handovers now get wrong

Phase 4 made five statements in those two documents false. Each has been corrected **in the file**, and this is
the record of what changed, so a reader who diffed them can tell which version they are holding.

- `docs/hybrid-pricing-phase-1.md` §1 ended "Phases 2-4 of §8 … are not started." It said 2 and 3 after the
  last phase; it now says all of 2-4 are built, points at both later documents, and adds the sentence this
  phase lives under: **built here means on this machine, tested and proved against the dev database — none of
  it is committed or deployed.** Phase 1's §8 bullet 1 ("`offer_collect_hours` is inert") likewise no longer
  stops at Phase 2/3's window; it now names the cross-thread choice as Phase 4's first stage and points here.
- `docs/hybrid-pricing-phase-2-3.md` §1 ("Phase 4 … is not started") and its §6 bullet that described the
  collection style as **half of §4** are both superseded: that bullet now says so, keeps the two things that
  stayed as written (the grouped landlord view, `offer.collect_closed` in notify's catalogue and in the
  single-thread send), and records that the fourth outcome is what makes that notice fire for a whole set.
- The same §6's §5 bullet ("§5's house condition is unbuilt, by decision") still stands for house condition and
  now says plainly that the **rest** of §5 is built: three provable signals, disclosed weights, three named
  absences, pointing here.
- That document's "Two docblocks lie" bullet is now "They no longer do", because this phase fixed both files it
  named: `PromotionService.js:25` advertises the three entry points that exist (`advertisedFor`,
  `advertisedOfListing`, `advertisedBatch`) instead of a `advertised()` that never did, and
  `Promotion.strike`'s JSDoc stopped advertising a `floor` fact its own parameter list ignores — the docblock
  says why the floor is not that decision's business, since `PromotionService.save()` refuses a below-floor
  window before any row reaches a strike.
- **`services/web/views/profile.ejs`'s "Payment methods / Not open yet" row said something false about this
  platform**, and Phase 4 was the moment it was noticed: the sentence claimed "AccoFinder does not take rent or
  a deposit through the site", which stopped being true when the rent rail shipped. It now reads "Nothing saved
  here — you pay by a link, not a stored card", with the reason in the `title`: no card or bank details are kept
  here, a charge is paid through a one-time secure link, and direct-debit rent collection is genuinely not open
  (no `CF_DEBICHECK_PROVIDER`, so a mandate cannot be set on a lease — backlog #47). The row stays shut because
  it belongs to the payments handover, not to §5.

Phase 2/3's §4 items 5 and 6 — `DemandRepository.forListings` keying its Map by number, and the coverage
sentence existing twice — are both still exactly as recorded, and neither is a Phase 4 bug to fix here. Its
§5 contracts all still hold, including the two this phase depends on: a promotion never moves `rent_zar`, and
dates cross the portal→web boundary as `YYYY-MM-DD` text.
