# Hybrid pricing — Phase 2 and Phase 3 handover

What §8's second and third rows of `docs/hybrid-pricing-brief.md` ("tiers and promotions", "landlord
price suggestions") turned into, plus §4's second reply style and §6's demand half, which the brief
never gives a phase of its own. Written for whoever picks this up next, in the same shape as
`docs/hybrid-pricing-phase-1.md`, because that document is the one to read first: this phase is built
on its columns, its rollout keys and its money path.

**Nothing here is deployed, and nothing here is committed.** The tree at `C:\Users\hp\Desktop\ACCOFINDER`
is over 190 paths of working-tree changes on top of `eb829df`. The Phase 2/3 schema is applied to the
local development database and **not** to the Azure one — the same §7 situation as Phase 1, and it is
worse there, because Azure has none of Phase 1 either. See §7.

One deliberate exception to "behind the flag": the **seeker's view and save capture is not gated**.
§6's suggestion tool is only honest over months of accumulated attention, so the rows have to start
being written before any landlord is allowed to read a number from them. The *display* of a discount
and every *write* a landlord makes are gated; recording that a signed-in seeker opened a page is not.

---

## 1. What shipped

| Surface | Files | What it is |
|---|---|---|
| Schema | `db/schema.sql` — `price_cap_zar` + `listing_price_band_check` from line 317, `listing_price_history` (341), `promotion` (369), `listing_demand_event` (413), the backfill (442), `application_price_source_check` widened (616-618) | Where a ceiling, a price trail, a scheduled window and a seeker's attention are stored |
| The machine | `services/portal/src/models/{PricingTier,Promotion,PriceSuggestion}.js` (203 / 255 / 471 lines, new), `services/portal/src/services/PromotionService.js` (460 lines) and `PriceSuggestionService.js` (180), `src/repositories/{PromotionRepository,DemandRepository}.js` (new), `src/controllers/PromotionController.js` (new), `NegotiationService.js` (now 1465 lines; Phase 1 left it at 1232), `ListingService.js` + `ListingRepository.js` (the price trail) | Tier defaults, the honesty rule, the suggestion arithmetic, the collection clock, and the only writer of `rent_zar` |
| Landlord UI | `services/portal/src/views/{pricing,promotions}.ejs` (373 / 241 lines), routes at `Portal.js:498, 531, 533, 536-537, 587-590, 595-596` and the two internal reads at `624-625` | The pricing screen with its tier tick and its suggestion panel, and the promotions desk |
| Seeker side | `services/web/src/services/{DemandService,PromotionService}.js` + `src/repositories/DemandRepository.js` (new), `src/models/Listing.js` (advertised getters 120-235, `toJSON` 411-460), `src/core/PortalClient.js:85-143`, attach points in `HomeController.js:31`, `SearchController.js:42`, `ApiListingController.js:36,60`, `ListingController.js:53,62-68,137,284-304`, `OfferController.js:50`, `ApplicationService.js:65-71,155-158,208,256,353`, `views/partials/listing-card.ejs:60-77`, `public/js/cards.js:192-236`, routes `WebApp.js:177,209` | The heart that now has a table behind it, the price a card prints, and the figure a discounted Apply freezes |
| Verification | `services/portal/scripts/check-promotions.js` (542 lines, new), portal `test/{pricing-tier,promotions,price-suggestion,collect-window,collect-window-page}.test.js` (16/35/36/14/4), web `test/{demand-capture,promo-price,collect-window-copy}.test.js` (38/54/3) | 200 tests and 48 database-side checks, all green |
| Notices | `services/notify/src/models/Templates.js` — one new kind, `offer.collect_closed` (84, icon at 265) | The landlord is told a collection window ended. There is **no promotion notice kind**; see §6 |

Phase 4 of §8 (automation and ranking) is now built too — see `docs/hybrid-pricing-phase-4.md` for the
cross-thread choice this document's §6 records as open, §9's insight panel, and §5's comparison page. The
auto-accept and auto-reject rules it names already existed from Phase 1; what Phase 4 added is the queue
decision on top of them and the two reader-facing surfaces.

## 2. Where each rule of the brief is enforced

The brief's section numbers are in brackets.

- **A tier per listing, with real defaults behind the name [§3]** — `models/PricingTier.js`:
  `TIERS` (32) and the `SPECS` table (44-66) carry the brief's four postures as five rows
  (Premium and Standard are separated, because §3's "needs a verified landlord and good photos" applies
  to the pair and eligibility is checked per tier). `applyDefaults` (123) is what the pricing screen's
  tick writes: the floor steps down and the cap steps up from the asking rent by each tier's
  `floorPct`/`capPct`, and it **never overwrites a number the landlord typed** — a blank the landlord
  cleared stays a blank when the tier has nothing to give (`test/pricing-tier.test.js`, and
  `NegotiationController.js:293` feeds the page what the tick would write *before* anyone presses Save).
  `eligibility` (166) is the "verified landlord and good photos" sentence made a refusal, and a staff
  save can still carry Premium while saying out loud which half it could not check. A tier never sets
  `pricing_mode`: mode is the seeker-facing decision and §3 does not mention it, so the mapping stays
  `MODE_HINT` (78) plus a fallback.
- **Discounts belong to the Promotion tier [§3]** — `PromotionService.TIER_REQUIRED` (36) and
  `PricingTier.allowsPromotion` (184). Scheduling a window on any other tier is refused in words that
  say where to switch it on (`promotions.test.js`: "§3 gives discounts to the Promotion tier, and the
  refusal says where to switch it on"), and the promotions screen tells a landlord on the wrong tier
  before they fill a form in.
- **A struck-through price only if it was genuinely charged before [§3]** —
  `Promotion.strike` (159) requires the crossed-out figure to be the listing's own asking rent, to be
  above the promo price, and to have stood as that price for `GENUINE_MIN_DAYS` (39, = 7) days before
  the window opened. The third fact is read from `listing_price_history`: `PromotionService.decorate`
  (86) is handed the open row's `valid_from` — from `ListingRepository.openRent`/`openRents` (146/163) —
  and nothing else can license a strike. `services/web` cannot fabricate one: the licence arrives as
  `strike.show` on the internal payload, and `Listing.wasPrice` (`web/src/models/Listing.js:203`) prints
  a `was` only when `isDiscounted` and the figure came with it. Two tests hold the line from opposite
  directions: `promotions.test.js` "a rent raised the day before a window opens cannot be used as a
  'was' price", and `promo-price.test.js` "no licence, no struck-through price — even when a figure came
  with it".
- **The asking price is not what a discount changes [§3, §6]** — a window never touches
  `listings.listing.rent_zar`. `Promotion.price` (133) computes the advertised figure from the rent and
  the window, and `PromotionService.shown` (180) is the only shape that leaves the portal for a browser.
  This is what makes the previous bullet checkable: the line goes through a number the platform can
  prove was charged, not through a number raised for the occasion.
- **A window is a calendar fact, evaluated on read [§3]** — `Promotion.state` (83) answers
  `none|cancelled|scheduled|live|ended` from `starts_on`/`ends_on`/`cancelled_at` compared as **days**,
  and `cancelled_at` is the only state the row stores, for the Phase 1 reason: this deployment is one
  sleeping B1 instance with no cron, so a `status` column nobody's job is to update would be wrong the
  morning after a quiet weekend. The live read is `PromotionRepository.platformForListings` (136) /
  `platformForListing` (145), one batch query for a page of cards.
- **Landlords choose a style: reply as offers arrive, or collect for 48 hours [§4]** —
  `NegotiationService.rules.collectHours` (763) reads the listing's own `offer_collect_hours`; `0` is the
  default and the old behaviour exactly. When it is not zero, `open` (378) stamps `collect_until`,
  **suppresses** `autoDecision` (379) and leaves the turn clock unset (389) — a thread must not expire
  inside its own collection window. `#fresh` (819) notices a passed window through
  `collectOver` (879) and runs `#endCollection` (908), which claims the thread with
  `startTurnAfterCollection` (compare-and-set in `NegotiationRepository.js:364-374`) so the window closes
  **once** however many pages read it. Inside the window a thread is drawn as a window; the seeker's own
  copy is promised the truth (`web/test/collect-window-copy.test.js`), and the landlord's desk separates
  what waits on them from what is still arriving (`collect-window-page.test.js`). See §6 for the half of
  §4's sentence this does not implement.
- **Dynamic pricing is a landlord-side suggestion tool, not a surge [§6]** —
  `models/PriceSuggestion.js`: three named factors, each a documented table that is printed. Demand
  weights (57) and bands (58-64) over `WINDOW_DAYS` = 28 (39); vacancy (72-77) as four steps down to a
  7-day −1%; season (84-99) per calendar month, with October at +3% ("the peak month for the next
  academic year"). `of()` (207) returns `{current, suggested, changed, percent, factors, clamps, lines,
  signal, inputs, band}`, and `lines` is the working in the order it happened. The tool **never** writes
  a price by itself: `apply()` (99) recomputes before it acts — a landlord who left the page open over a
  weekend applies what the tool says today or is told it moved — and hands the figure to
  `NegotiationService.savePricing` with `price.reason = 'suggestion'` and a note built by the service
  (`noteOf`, 162), never from the browser.
- **Clamped between the landlord's floor and cap, with a maximum change per week [§6]** — the clamp
  order in `of()` is deliberate: the tier's `maxUpliftPct` ceiling, then `price_cap_zar`, then
  ±`MAX_WEEKLY_CHANGE_PCT` (42, = 10) of the rent that stood seven days ago, then the floor **last**, so
  the private minimum is the fact that wins and is named when it does. The weekly rule is a limiter and
  never a maker of a move (`price-suggestion.test.js`), and a quiet unit gets no rise from the calendar
  alone — a zero demand score zeroes the positive factors, while a vacancy drop it earned still goes
  through. `weekAgoRent` comes from `ListingRepository.rentOn` (188), i.e. from the same history table
  that licenses a strike. When a clamp set the figure, the answer says which one and to what number,
  because "clamped" is not a number a landlord can act on.
- **Views, saves and applications, and what they cannot mean [§6]** — the capture is
  `services/web/src/services/DemandService.js` + `repositories/DemandRepository.js`, and the read is
  `portal/src/repositories/DemandRepository.js` (`forListing` for one unit, `forListings` for a page,
  `views` windowed by `CURRENT_DATE`, `saves` as a state, plus the real `applications.application`
  count). Anonymous visitors are not recorded, because `listing_demand_event.user_id` is NOT NULL and a
  figure that counts refreshes is worse than none — a landlord is going to change a price because of it.
  The limitation is printed next to the number (`portal/src/views/pricing.ejs:270`).
- **Every seeker sees one price at a time, and it is locked once they apply [§6, §2]** —
  `ApplicationService.priceSnapshot` (`web:65-71`) freezes the figure the seeker was actually **shown**
  (`listing.shownRentZar`, so the discount while a window runs) into `quoted_rent_zar`, with
  `price_source = 'promotion'` when `isDiscounted` and `'listed'` otherwise; one statement writes the
  quote, the source and the lock (`ApplicationRepository.insertIfAbsent`, columns at 17, the CASE at
  55-56). A POA unit quotes nothing rather than a frozen zero. Precedence afterwards is
  `agreed_rent_zar ?? quoted_rent_zar ?? listing rent`, implemented once (`Application.js:136-152` and
  `AcceptanceLetter.rentOf()`), so the letter, the tracker and the success page cannot disagree. The
  seeker's page says so only when the unit has actually moved
  (`priceStillStanding`, `Application.js:149`).
- **Show how every price was worked out [§7]** — three separate answers. A seeker reads the promo
  figure, its label and the day the window closes, and the struck price only with its licence. A
  landlord reads the suggestion's whole arithmetic (`lines`, printed on the pricing screen beside the
  rent) and the price trail in `listing_price_history`, with the reason each figure moved. And the
  honesty rule itself is printed on the promotions screen **before** anybody schedules a discount
  (`promotions.test.js`: "the screen prints the honesty rule before anyone writes a discount").
- **The lowest price stays private [§4, §6]** — unchanged doctrine, extended: `PromotionService.shown`
  keeps `advertised_reason`, `shows_reason` and the floor-naming `warning` in the portal, where the
  landlord's page reads them, and the browser-facing payload carries price, window and licence only.
  `check-promotions.js` asserts that a floor sentence does not cross the wire.

## 3. How to run it and how to check it

Local stack unchanged: web 3020, portal 3100, notify 3400, payments 3500, chat 4000, account 8000;
Postgres on `127.0.0.1:5433`, database `accofinder`.

```bash
cd services/portal   && node --test --test-concurrency=1 "test/*.test.js"
cd services/web      && node --test --test-concurrency=1 "test/*.test.js"
```

Re-run just now, both green: **portal 406, web 268** (`--test-concurrency=1` still matters on this
machine — parallel Node can exhaust commit space and die across whole files, which reads like a broken
feature and is not; and never pass a bare directory, which is a fake `MODULE_NOT_FOUND`). The three
services this phase touches only at its edges were re-measured in the same sitting and are green too:
**notify 34, payments 184, chat 39** (`python -m pytest tests -q`), so the whole stack is 931 tests with
no failures. Phase 4 has since raised those counts — the current measurement is **portal 466, web 336** and
1 150 JavaScript tests across the stack, in `docs/hybrid-pricing-phase-4.md` §3 — and the 406/268 pair above
is kept as this phase's own measurement rather than overwritten.

Against the real database, read-only where it counts and rolled back where it writes:

```bash
cd services/portal && node scripts/check-promotions.js
node tools/db-apply.js --check --schema listings,applications   # 0 statement(s) not yet applied
```

`check-promotions.js` is the part the offline suites structurally cannot prove: that the CHECKs, the
partial unique indexes and the grants exist **in this database**, and that the honesty rule is driven by
a stored date rather than by an argument. It printed **48 checks, 0 failures, 8 findings** on three
consecutive runs. The checks worth reading in the output are: the strike refusal flipping to an
allow when the same run back-dates the unit's own open price-history row by eight days ("the only thing
that moved was the date"); the five raw database refusals (`promotion_amount_check` for both-off and
90%-off, `promotion_window_check`, `promotion_listing_id_fkey`, `listing_price_history_one_open`,
`listing_price_band_check`); and the landlord-level doors through the **real**
`PromotionService.save()`/`cancel()` — the tier door, the below-floor door, the overlap guard naming the
first window, and the event landing on the same transaction as the row.

How it stays non-destructive: every write happens inside one `db.tx(client)`, and the transaction's
last statement throws a private `ROLLBACK` sentinel, which `Db.tx` unwinds and rethrows, and the script
swallows only if it is that sentinel. There is no `DELETE` cleanup path to fail. The final two checks
read the counts back: `promotion 0→0, history 10→10, demand 0→0`, and
`the unit itself came out of the transaction as it went in — standard tier, rent R8500.00, floor null`.

What the run reports about the development data, because it shapes any manual testing:
`CF_HYBRID_PRICING=true` with **0 landlord ids allowlisted**, so the fail-closed read answers
`state: none` for every unit on this box; **0 promotions, 0 demand rows, and 0 open price-history rows
older than 7 days** — which means no unit here can currently show a struck price without first dating
its own history row, exactly as §3 intends. To see a discount by hand you need
`CF_HYBRID_LANDLORD_IDS=<that landlord's user id>` in **both** `services/web/.env` and
`services/portal/.env`, a restart of both, and the unit moved to the Promotion tier on the pricing
screen.

The script does read `Config.load()` with the real config for the fail-closed checks and a stand-in
`hybridPricingFor: () => true` for the discount arithmetic, because `.env` on this box admits nobody.
That substitution is printed as a finding, not hidden.

## 4. What the verification caught, and what it is now

Some of these were bugs on the way; the rest are hazards that only a check against the real database or a
second caller would have turned into bugs. Each is stated with the guard that holds it now, because a
shape nobody has to re-derive is the only reason a guard survives a rewrite. Numbers 5 and 6 are **not**
fixed — they are documented, and both are one caller away from mattering.

1. **An absent figure was about to become R0.** `Number(null)` is `0`, so an optional rand amount read
   straight off the wire turns "the portal refused this window against its floor" into "this unit is
   free". Both `web` classes now normalise through `static amount(value)`
   (`web/src/services/PromotionService.js:123`): `null`, `''` and NaN become `null`, a real `0` stays
   `0`. Held by `promo-price.test.js` — "a live window with no figure is a portal that refused the
   floor, not a rent of zero" and "an absent `off` stays absent instead of becoming a zero saving".
2. **A Postgres `DATE` stringifies as an instant in UTC**, two hours behind SAST, so a window's closing
   day could render as yesterday on a card. `PromotionService.dayText` (442) formats the two dates
   **before** they cross the wire, and `web` treats them as opaque text. `check-promotions.js` asserts
   `2026-10-16 → 2026-10-25` rather than trusting a `toISOString`.
3. **A batch read had an unbounded path.** `PromotionController.MAX_BATCH` (297) **slices** the id list
   at 100 rather than 400-ing a search page: a card deck that asked for 300 units is a normal request,
   and an error the seeker sees is the wrong answer to a pager. Non-integer ids are dropped before any
   SQL sees them (`promotions.test.js`: "the ids a search page sends are filtered before any SQL sees
   them"), and `internalBatch` answers only for what it found, so absence means absence.
4. **The floor-naming sentences were on their way to a browser.** A window that fell below a landlord's
   floor produces a `warning` for the landlord and nothing at all for the seeker; keeping that
   distinction inside `shown()` rather than at each call site is what makes it survive the next surface.
   The run asserts that `advertised_reason` and `warning` are absent from the raw internal payload **and**
   that the floor's own figure appears nowhere in its JSON — not just that a rendered page looks clean,
   which was Phase 1's test. `shown()` builds its payload field by field, so `shows_reason` cannot ride
   along on a shape change either.
5. **`DemandRepository.forListings` keys its Map by number.** It pre-seeds every id it was handed
   (`portal/src/repositories/DemandRepository.js:110`), which is the right behaviour — a quiet unit must
   answer zeros rather than be missing — but the ids are coerced first (`84-86`), so the keys are
   **numbers**, and `out.set(id, …)` stores the number. A caller that reaches for
   `map.get(String(id))` gets `undefined` and reads a unit nobody has looked at as a unit it knows
   nothing about. `check-promotions.js` hit this first, and the script now asks with a number and says so
   in its own detail line. Nothing in `portal/src` calls `forListings` yet — the single-unit path is used
   — so this is a shape waiting for its second caller, and it is documented rather than silently
   patched.
6. **The coverage sentence exists twice.** `DemandService.COVERAGE_NOTE` (`web:178`) is defined and
   asserted by a test, and printed by no view; the landlord's panel in
   `portal/src/views/pricing.ejs:270` spells the same limitation in its own words. Two sentences that
   nothing keeps in step is how a disclaimer goes stale, so whoever adds the seeker-facing coverage line
   should read §5 before writing a third.

## 5. Contracts the next service must not quietly change

- **The internal promotion payload is the whole contract, and its state words are part of it.**
  `GET /internal/listings/:id/promotions` and `GET /internal/promotions?ids=…` answer
  `{state, promotion:{id,kind,label,starts_on,ends_on}, price:{price,off,label},
  strike:{show,was,reason}}`, with `state` in `none|cancelled|scheduled|live|ended`
  (`Promotion.state`). `web` turns anything that is not `live` into no banner and only draws a struck
  price from `strike.show`. A new consumer must not infer "expired" from the dates, and must not read
  `reason` on a seeker surface — that string is written for a landlord.
- **A promotion never moves `rent_zar`.** If anything ever discounts by rewriting the rent, the
  struck-through figure stops being provable and §3's honesty rule becomes decoration. The advertised
  figure is computed (`Promotion.price`), and `ListingRepository.recordRent` (131) stays the only writer
  of the price trail, inside the transaction of the only method that writes `listing.rent_zar`:
  `ListingService.save()` (`ListingService.js:216-228`, which deliberately writes no history row when the
  rent did not move). `NegotiationService.savePricing` goes through it — `this.listingService.save(…)` at
  `NegotiationService.js:196` — which is why §6's apply can pass `{reason:'suggestion', note}` and land in
  the same trail as a hand-typed rent. A second rent writer that skipped `save()` would not be a
  duplicate column, it would be a listing that can never show a struck price again.
- **One open price-history row per listing is enforced by the database**
  (`listing_price_history_one_open`), and every pre-existing listing was backfilled (442) so a unit
  cannot arrive with no history — a listing with no history can never show a struck price. Any new path
  that changes a rent must close the open row and insert through `recordRent`, with a `reason` from
  `listed|landlord|staff|suggestion`.
- **`price_source` is a three-word vocabulary** — `('listed','offer','promotion')`
  (`db/schema.sql:616-618`, mirrored in `web/src/models/Application.js:17` and
  `ApplicationRepository.js:23`). Portal's `lockPrice` writes `'offer'`; web's discounted Apply writes
  `'promotion'`; and an unknown word is **relabelled `listed` before the insert**
  (`ApplicationRepository.js:49`) rather than being sent to the CHECK — a seeker must not lose an
  application over a label, and the page then honestly says "the listed rent" for a figure the platform
  cannot explain. A new surface should extend the vocabulary in the schema first, or it will silently
  lose the distinction it came to record.
- **Dates cross the portal→web boundary as `YYYY-MM-DD` text.** `dayText` is not cosmetic; see §4/2.
- **Demand's deduplication is the two partial unique indexes, not application code.**
  `listing_demand_view_once_per_day` on `(listing_id, user_id, day) WHERE kind = 'view'` and
  `listing_demand_save_once` on `(listing_id, user_id) WHERE kind = 'save'`. `web`'s writes name those
  targets in `ON CONFLICT … DO NOTHING` (`web/src/repositories/DemandRepository.js:42-62`) — Postgres
  only infers a partial index when the target says so — and **never sends `day` from JavaScript**, or a
  seeker in another timezone would decide what "today" means. A save is a state: un-saving deletes the
  row.
- **Expiry on read, again.** `Promotion.state`, `NegotiationService.collectOver` and `#endCollection`'s
  compare-and-set all exist because there is no scheduler here. Adding a cron that marks rows would be
  a second source of truth; adding a `collecting` boolean column would be a worse one.
- **The collection window leaves the turn clock unset on purpose.** A thread cannot carry both a
  collection deadline and a turn deadline, and starting the turn before the window ends makes the queue
  expire inside itself. Whatever reads `collecting` must go through `#fresh`.
- **The rollout is read twice, and now covers more than offers.** `CF_HYBRID_PRICING`/
  `CF_HYBRID_LANDLORD_IDS` decide both the seeker's banner (`web/src/core/Config.js:150`,
  `PromotionService.allowedFor` at 49) and every landlord write
  (`portal/src/core/Config.js:299`, read by `PromotionService.enabledFor` 47 and
  `PriceSuggestionService.enabledFor` 42). A landlord outside the build reads no discount and gets an
  explanation, not an error. **Demand capture is the one surface that is not gated**, so do not "tidy"
  `if (this.demand)` in `web/src/controllers/ListingController.js:62` into the flag — the suggestion
  tool needs history that has been accumulating since before it was allowed to speak.
- **Reads degrade; writes report.** A portal outage costs a seeker a banner and not a page
  (`PromotionService.#read` returns `null`; `promo-price.test.js` proves home, search, detail and the API
  all still render the asking rent). `recordView` never throws for the same reason — a statistics row is
  not allowed to cost a room listing.

## 6. What is deliberately still open

- **"Collect for 48 hours and choose the best" was half of §4; it is the whole of it now.** The window
  Phase 2/3 built deferred the automatic rules to the moment it closed, and `#endCollection` then ran
  `autoDecision` on **that thread's single offer**, so two seekers whose offers both cleared auto-accept
  both got accepted. Phase 4's first stage replaced that with a decision about the unit: the queue on one
  listing is read best-offer-first, one reader claims the closing on a compare-and-set, and the strongest
  offer is the one the landlord's rule answers while the rest are declined in the same pass with a sentence
  that names the set rather than a person. `docs/hybrid-pricing-phase-4.md` §2 has the four outcomes and
  §3 has them proved against this machine's threads. What stayed as Phase 2/3 left it: the landlord is
  still shown the threads for one unit grouped into what is ready and what is still arriving
  (`views/negotiations.ejs:72-88`), and `offer.collect_closed` is still catalogued in notify
  (`Templates.js:84`) for the window a human answers by hand.
- **§5's house condition is unbuilt, by decision.** A grep for `house_condition`/`houseCondition`
  across `services`, `db`, `shared` and `apps` returns nothing. The brief asks for a landlord checklist,
  verified photos, a staff inspection badge and tenant reviews; §5's "checkable" half is the one item the
  user agreed to defer and note rather than invent. The rest of §5 **is** built, as Phase 4's comparison
  page: earliest move-in date, landlord reply time and commute time are measured and ranked, the four
  weights are printed on the page with the reason each exists, and the three signals no table can answer
  (rating, house condition, next viewing slot) are named as absences instead of estimated. See
  `docs/hybrid-pricing-phase-4.md` §2 and §5.
- **The advertised figure is not what search sorts or bands on.** `web/src/repositories/ListingRepository.js`
  binds `l.rent_zar` for `price_asc`/`price_desc` (23-24), the min/max filters (114-115) and the price
  band counts (166, 246). A unit at R8 075 under a live window sorts and filters as R8 500. Sorting on a
  figure that is computed per landlord and per day is a different query, and a seeker who filtered
  "under R8 200" and then reads R8 500 on the card has been lied to by the platform — this is the most
  likely thing to surface as a user-visible bug at launch.
- **Nobody is told a discount exists, in writing.** There is no promotion notice kind: a grep for
  `promotion` in `services/notify/src` and `services/payments/src` returns nothing. The event log has
  `listing.promotion.changed` (proven by `check-promotions.js`), and that is the whole trail. Phase 1
  shipped five `offer.*` templates and `payment.holding.paid` for exactly this reason.
- **The mobile app consumes neither half.** `apps/mobile/src` has no reader for `advertised`,
  `shown_rent_zar` or the demand save state — the only `saved` hits are a shortlist label and diagnostics
  text. So a seeker who saves on the web does not see the heart filled in the app, and the app still
  prints the asking rent beside a live window. Phase 1 already recorded that there is no `GET /api/offers`
  for the same class of gap.
- **Two docblocks lied. They no longer do.** `PromotionService.js:25` described a method called
  `advertised()`; it now names the three that exist (`advertisedFor`, `advertisedOfListing`,
  `advertisedBatch`) and says the batch reaches the same `decorate()`/`shown()` fold rather than implying a
  shared entry point it does not have. `Promotion.strike`'s JSDoc documented a `floor` fact its own
  destructure ignored; the parameter is gone from both, and the docblock says why the floor is not this
  decision's business — `PromotionService.save()` refuses a window that would advertise below it before any
  row reaches a strike.
- **The suggestion tool still has no cross-unit view, and §9's insights did not add one.** Phase 4's
  insight read answers §9's five measures for *one* of this landlord's units, and prints them in the panel
  beside the suggestion on portal's own pricing screen (`GET /listings/:id/pricing` →
  `src/views/pricing.ejs`'s `price-insights` card), because the ownership door worth trusting is the
  per-unit one `ListingService.get()` already enforces. A landlord with fourteen units who wants their
  measures side by side still has to open fourteen pages; that screen is unbuilt and is now the honest
  scope of "price insights" for a later phase.
- **§10's open question is still open** (short stays), **§7's legal review has not happened**, and
  **nothing is committed**. The rename pass to host/guest that the payments rail was finished for is
  still waiting on a committed baseline.

## 7. What deployment still needs

Unchanged from Phase 1's §7, plus one item. **None of it has been run.**

1. **The schema on Azure.** `accofinder`'s Azure database has none of Phase 1 **or** Phase 2/3: no
   `applications.negotiation`/`offer`, no pricing columns, no `listing_price_history`, no `promotion`, no
   `listing_demand_event`, no widened `price_source`/`charge kind` checks. Locally
   `node tools/db-apply.js --check --schema listings,applications` prints `0 statement(s) not yet
   applied`, which is the evidence that the file is right, not that Azure is. The apply is the Phase 1
   command, and it still re-issues each section's grants at the end because `GRANT … ON ALL TABLES IN
   SCHEMA` only covers tables that exist when it runs:
   ```
   CF_DB_HOST=<azure fqdn> CF_DB_PORT=5432 \
   CF_MIGRATE_DB_USER=acco_admin CF_MIGRATE_DB_PASSWORD=<typed into the portal, never shared> \
   node tools/db-apply.js --allow-remote --schema listings,applications,chat,payments
   ```
2. **The flag, on two apps, spelled `true`.** `CF_HYBRID_PRICING` and the identical
   `CF_HYBRID_LANDLORD_IDS` on both `acco-web` and `acco-portal` — Phase 1's §7/3 for the reasons,
   including portal's `bool()` comparing the literal string `'true'` where web's `getBool` accepts `1`.
   The keys now gate more surfaces than they did in Phase 1: the offer button, the offer write, the
   promo banner, the promotions desk and the suggestion tool.
3. **`CF_PAY_INTERNAL` on `acco-portal`** (Phase 1's §7/1) — unchanged, and still the one that breaks
   quietly.
4. **New optional knobs, only if the defaults are wrong for launch:** nothing added this phase is
   configured by environment. Tier percentages, the 7-day honesty floor, `MAX_OFF_PCT` 50,
   `MAX_WINDOW_DAYS` 180, `MIN_VACANCY_DAYS` 30, the 28-day demand window, the ±10% weekly cap and the
   R50 rounding step are **constants in code** (`PricingTier.SPECS`, `Promotion`, `PriceSuggestion`).
   That was a choice, not an oversight: a number a landlord's discount depends on should change with a
   commit and a test, not with a settings edit nobody reviewed. If a launch needs them as `CF_` keys, the
   tests that assert the tables (`pricing-tier.test.js`, `promotions.test.js`,
   `price-suggestion.test.js`) have to become fixtures that receive them, or they will keep passing
   against defaults while the service reads something else.
5. **Phase 2/3 cannot be exercised on Azure yet regardless** — `acco-web`, `acco-portal`, `acco-pay` and
   `acco-notify` have never been deployed; only `acco-account` and `acco-maps` are live.

## 8. What Phase 1's handover now gets wrong

`docs/hybrid-pricing-phase-1.md` was written before this work. Three of its statements stopped being true
when Phase 2/3 landed, and they have now been corrected **in that file** — this is the record of what was
changed, so a reader who diffed the two documents can tell which version they are holding.

- §1 ended "Phases 2-4 of §8 … are not started. The columns they will need are there; the behaviour is
  not." Now says Phases 2 and 3 are built and points here. Phase 4 has since been built as well, and that
  sentence now reads so in both documents — see `docs/hybrid-pricing-phase-4.md`.
- §8's first bullet, "**`offer_collect_hours` is inert**", is superseded by §2's collect-window bullet
  above. The column is consumed: `rules.collectHours` reads it, `open` honours it, `#endCollection`
  closes it. What §8 predicted ("wiring it means deferring `autoDecision` until the window closes, and
  that interacts with the turn deadline") is exactly the shape that was built, including the unset turn
  clock inside a running window — so the bullet now says it *was* inert there. Its remaining half ("what
  §4 still does not do is choose the best across threads") was superseded twice over: Phase 2/3's own §6
  kept it open, and Phase 4 built it.
- §3's test totals ("portal 202, web 164, notify 20, payments 18, chat 39") are kept as the Phase 1
  measurement and followed by the current one (**portal 406, web 268, notify 34, payments 184, chat 39**),
  attributed to the rent rail and this phase rather than overwriting history. Its §3 closing warning
  about the two pre-fix processes on :3020 and :3100 still applies to this phase too: restart both before
  any manual pass.

Phase 1's §5 contracts, §6 pre-existing defects (the `street` leak in
`TenantProfileService.php:239`, and `ApplicationService.js:136-140` deciding outside its transaction) and
§4's three fail-open fixes all still stand unchanged, and none of them is a Phase 2/3 bug to fix here.
