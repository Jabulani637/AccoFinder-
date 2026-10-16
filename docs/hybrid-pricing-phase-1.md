# Hybrid pricing — Phase 1 handover

What §8's first row of `docs/hybrid-pricing-brief.md` ("negotiation and price lock") turned into,
where each rule of the brief now lives, what was verified, and what is deliberately still open.
Written for whoever picks this up next, including a reader who was not in the room while it was
built.

**Nothing here is deployed.** The whole feature sits behind a flag that is off by default in both
services that read it, and no `*_DEPLOY` switch has been touched. The schema change is applied to the
local development database and **not** to the Azure one — see §7.

---

## 1. What shipped

Six surfaces, each in the service that owns its half of §2's sentence:

| Surface | Files | What it is |
|---|---|---|
| Schema | `db/schema.sql` — `listings.listing` pricing columns from line 285, `applications.application` price-lock columns, `applications.negotiation` + `applications.offer` from line 483, `chat.message.kind`/`payload`, `payments.charge`'s kind check dropped and re-added with `holding_fee` (line 860) | Where a mode, a floor, a round, a turn deadline and an agreed price are stored |
| The machine | `services/portal/src/services/NegotiationService.js` (1232 lines, new), `repositories/NegotiationRepository.js` (new), `core/PayClient.js` (new), `core/{Validators,Config}.js` (extended) | Every decision: who may offer, what an offer does, when a turn dies, what is locked, what is charged |
| Landlord UI | `services/portal/src/controllers/NegotiationController.js` (new), `src/views/{pricing,negotiations,negotiation}.ejs` (new), routes at `Portal.js:413-415, 436-437, 483-486`, `views/listings.ejs` + `partials/sidebar.ejs` | The pricing editor per listing and the offer cards to answer |
| Seeker flow | `services/web/src/core/PortalClient.js`, `src/services/OfferService.js`, `src/controllers/OfferController.js` (all new), `views/{offer,offer-thread,offers}.ejs` + `views/partials/offer-form.ejs` (new), the door in `src/controllers/ListingController.js:38-110`, `public/js/forms.js` | "Make an offer" on a card, the offer page, the thread, the list |
| Notices | `services/notify/src/models/Templates.js` (`offer.received` / `countered` / `accepted` / `rejected` / `expired`, `payment.holding.paid`) | What each side is told, in writing |
| Money + chat | `services/payments/src/{models/Charge.js,gateways/GatewayAdapter.js,services/BillingService.js,services/ChargeService.js,views/billing.ejs}`, `services/chat/app/api/internal.py` (new) plus its `models/chat.py`, `repositories/message_repo.py`, `services/chat_hub.py` | A charge kind that is not a deposit, and a structured card in the thread |

Phases 2-4 of §8 (tiers and promotions, landlord price suggestions, automation and ranking): **all three
are now built.** `docs/hybrid-pricing-phase-2-3.md` has the tier defaults, the scheduled discounts and the
honesty rule, the demand capture, the suggestion tool and §4's collection style;
`docs/hybrid-pricing-phase-4.md` has the cross-thread best-offer choice, §9's insight panel and §5's
comparison page. Built here means on this machine, tested and proved against the dev database — none of it
is committed or deployed. The columns named below as "there, behaviour not" are the ones that stayed
unconsumed by Phase 1; several of them are consumed now.

## 2. Where each rule of the brief is enforced

The brief's section numbers are in brackets.

- **A mode per listing, and the private numbers that go with it [§2]** — columns on
  `listings.listing`; edited by `NegotiationController.savePricing` → `NegotiationService.savePricing`
  (line 103) → `Validators.pricing` (281-337), which refuses a floor above the asking price, an
  auto-accept below the floor, and an auto-reject at or above the auto-accept, each in the landlord's
  own words. The last two are also a named table check in the schema, so a hand-edited row cannot
  smuggle them in.
- **Rounds are counted, and the cap is not only code [§4]** — `max_offer_rounds CHECK (1..3)`,
  `offer` has `UNIQUE (negotiation_id, round)`, and `NegotiationService.counter` (line 481) refuses a
  round past the cap *before* the index can, because the index's error is not a sentence a landlord can
  act on. The refusal is a 409 in the landlord's words: "That was the last round. Accept R6 200 or
  withdraw — this thread has no counter left in it."
- **One live thread per seeker per listing, and a cap on a seeker's open offers [§4]** — the partial
  index `negotiation_one_live_per_pair` (`WHERE status IN ('awaiting_landlord','awaiting_applicant')`),
  plus `CF_MAX_OPEN_OFFERS` (default 5) read by `NegotiationService.openCount` (417) and enforced
  again in `web`'s `OfferService.place` so a seeker at the cap is told before anything is filed.
- **Automatic rules run first [§4]** — `NegotiationService.autoDecision` (655), called from `open`
  and `counter`, so an offer at or above the auto-accept settles on arrival and one below the
  auto-reject never becomes a live thread.
- **A turn expires [§4]** — `turn_expires_at` written by `expiresAt` (667) and evaluated **on read**
  by `#fresh` (682) / `expired` (723). There is no scheduler: the deployment is one sleeping B1
  instance, so "expired" has to be a fact the data can answer at any moment. Consequence worth
  knowing: a lapsed thread is still `live`, so the seeker is correctly offered **withdraw** and not
  accept.
- **The floor stays private [§4]** — `toApi(row, { forRole })` (1074) only attaches
  `price_floor_zar`, `auto_accept_zar`, `auto_reject_zar` when the reader is the landlord, and every
  caller inside the service passes a role explicitly. `pricingFor` (165) builds the seeker-facing
  hint from the asking rent alone (`SUGGESTED_LOW_PCT` 80, rounded to 50). `test/offer-views.test.js`
  renders the real EJS with deliberately odd private numbers and fails if they appear anywhere in the
  HTML.
- **The seeker's area, never their address [§4]** — `OfferService.seekerArea` (241) takes suburb,
  falls back to city, caps at 60 characters, and yields `''` when the profile service is not there.
  Portal stores it as `negotiation.seeker_area` and never reads `account.tenant_profiles` (that table
  is revoked from `acco_service`). See §6 for the pre-existing leak this rule sits next to.
- **An agreed price is locked and used in the letter [§2, §4]** — `NegotiationRepository.lockPrice`
  (311) writes `application.agreed_rent_zar` + `price_source = 'offer'` + `price_locked_at`;
  `AcceptanceLetter` quotes `agreed_rent_zar` when it exists and the list price otherwise. Agreeing a
  price does **not** mark the application accepted — that is a decision, not a negotiation, and it is
  pinned by a test on purpose.
- **The holding fee [§2, §5]** — `NegotiationService.chargeHoldingFee` (757) → `PayClient.hold`,
  kind `holding_fee`, `request_id` = the negotiation id, `retries: 0`, and it cannot throw: the
  agreement has already committed, and a payments outage must not become a 502 a seeker retries into a
  second charge. `payments` names the webhook receipt for it `payment.holding.paid` — the catalogued kind
  `WebhookService.CHARGE_NOTICE_BY_KIND` maps a paid `holding_fee` charge to, so the copy notify writes is
  the copy the seeker gets (docs/rent-payments-brief.md §7.1). Before that mapping the notice arrived as an
  invented `payments.holding_fee.paid`, `Templates.lookup` fell through to `generic`, and the engine's
  channel policy, consent rules and transactional bypass decided nothing.
- **One price at a time, locked once they apply [§6]** — `quoted_rent_zar` is captured at filing, so
  a landlord re-pricing the unit afterwards cannot change what an existing application says it was
  offered at.

## 3. How to run it and how to check it

Local stack: web 3020, portal 3100, notify 3400, payments 3500, chat 4000, account 8000; Postgres on
`127.0.0.1:5433`, database `accofinder`.

```bash
cd services/portal   && node --test --test-concurrency=1
cd services/web      && node --test --test-concurrency=1
cd services/notify   && node --test --test-concurrency=1
cd services/payments && node --test --test-concurrency=1
cd services/chat     && python -m pytest tests -q
```

`--test-concurrency=1` matters on this machine: the suites run in parallel by default, and Node can
exhaust commit space and die across whole files, which reads like a broken feature and is not. Do not
use `node --test test` — passing the directory is a fake failure (`MODULE_NOT_FOUND`).

Last full run at the time this was written, all green: **portal 202, web 164, notify 20, payments 18,
chat 39**. Re-measured after the rent rail and Phases 2-3, all green: **portal 406, web 268, notify 34,
payments 184, chat 39** — the growth is the rent-payments work and `docs/hybrid-pricing-phase-2-3.md` §3,
not a change to anything described here. (The rent rail has no handover document of its own yet.)

The negotiation tests are `services/portal/test/negotiation-flow.test.js` (40 tests over the whole
state machine, stubbed peers), `negotiation-sql.test.js` (the SQL the machine writes), and three new
web files: `offer-face.test.js` (35 — what the seeker's side is allowed to promise, with the portal
stubbed), `offer-door.test.js` (29 — the controller and the listing-page door), `offer-views.test.js`
(16 — the real EJS rendered, and a guard that private numbers cannot appear in it).

To exercise it by hand, set in both `services/web/.env` and `services/portal/.env` — one landlord id
in the list is enough:

```
CF_HYBRID_PRICING=true
CF_HYBRID_LANDLORD_IDS=<that landlord's user id>
```

Restart **both** services afterwards. This is not routine advice: the web (:3020) and portal (:3100)
processes that were running while this was built predate the three fixes in §4, so a page served by
them can behave differently from the code on disk. Re-checked after the last edit: both ports are still
LISTENING, so those pre-fix processes are the ones that would answer the next click. (Their start times
could not be read on this machine — every `powershell.exe` call returned its banner and nothing else — so
the evidence here is that they were started earlier in this session and are still up, not a timestamp.)

## 4. Three defects found while verifying, and fixed in the code

All three were found by testing the contract between services rather than the happy path, and all three
were real: each one either turned a fail-closed switch into a fail-open one, or told a seeker something
untrue about their own money.

1. **The allowlist parsed itself open.** `CF_HYBRID_LANDLORD_IDS` was read with a bare
   `parseInt(token, 10)`, so `12x` — what an operator types when they meant `12` and a space — became
   `12`. A typo in an allowlist granted a landlord offers on units nobody reviewed. Both services now
   build the set through an identical `static landlordIds(raw)` (`services/portal/src/core/Config.js`
   and `services/web/src/core/Config.js`): a token counts only when every character is a digit, and the
   result must be a safe positive integer. Proved with the same input in both services:
   `' 3 , 8, , zero, -4, 0, 12x, 9007199254740993 '` → `3, 8` in `web` and `3, 8` in `portal`.
2. **`web` accepted a number it then refused to send.** A seeker typing `R5 800` or `5,800` got a
   form that accepted it — because web's own check was lenient — and then portal's `Validators.offer`
   rejected the string: `"5 800"` → "Rent must be a number". The seeker's number was refused for a
   formatting reason the page could not explain. `OfferService` now normalises through
   `#checkNumber`/`amount`/`normaliseAmount` (lines 249-278) and sends digits: `"5 800"` → `5800`,
   `"7,000"` → `7000`, checked against portal's real validator, which still refuses a genuinely
   non-numeric value by name (`"twelve"`, `""`).
3. **A field error was reported as an outage.** Portal owns the lease rule (`#checkLease`: "This place
   asks for at least 12 months"), and `web` forwards the seeker's number without re-deriving it — so a
   short lease came back from portal as a 422 with a named field, and `OfferService.place()` flattened
   anything that was not a 409 into a **503**: "the landlord service is not answering, try again in a
   moment". The seeker would have retried a number that could never be accepted, and the sentence they
   needed was sitting unopened in `err.details`. `place()` now keeps 409 *and* 422, and both faces join
   portal's generic opener to its field sentences (`OfferService.fieldText` / `refusalSentence`) so the
   no-JavaScript flash, the API body and the form's marked box all say the same thing. The counter path
   in `respond()` needed the same joining, because a refusal there travels as data rather than a throw.

## 5. Contracts the next service must not quietly change

These are the shapes two services already depend on. Each is a decision, not an accident, and each one
has a test.

- **Writes are never retried.** `PortalClient` and `PayClient` are both built with `retries: 0`. One
  `POST /internal/negotiations` is one round of a negotiation, so a timeout that replayed it would
  spend a seeker's third counter twice; one `POST /internal/charges` is one holding fee, and the second
  is a card decline somebody will argue about. Resilience work elsewhere (ARCHITECTURE §9.1.2's one
  retry on a connection error) must not be applied to these two clients by analogy.
- **A read degrades; a write reports.** A portal outage makes `offerFace` return `null`, so the listing
  page loses a button rather than returning a 500. A refused *write* is different: it comes back
  `{ok:false, message}` carrying **portal's** sentence, and `web` prints that sentence instead of
  inventing its own.
- **Statuses are part of the contract.** 422 `validation_failed` carries field names so the form can
  redraw, 409 carries `offer_agreed` / `offer_cap` / `offer_conflict`, and **anything other than a 409
  or a 422 after an application was filed becomes a 503** whose sentence ends "Your application for
  <listing> is filed, so the landlord has you; the offer is not, and you can try it again." That
  includes a 403 `bad_internal_token`: a seeker cannot fix a service credential, but they do need to
  know their application exists. A 422 must stay a 422 — it is the one refusal with a box on the form
  that fixes it.
- **`holding_fee` is not a deposit.** `Charge.isHeld` in `services/payments/src/models/Charge.js`
  groups `deposit` and `holding_fee` under one *policy* (no commission, nothing recognised as platform
  revenue) while they stay two *kinds*, because §7's "show all fees up front" is unanswerable in a
  ledger that cannot tell the two promises apart, and a dispute about "which money comes back" is
  settled by exactly that distinction.
- **Two spellings of the same door.** Every Node service answers a bad `X-Internal-Token` with
  403 `bad_internal_token`; `services/chat` answers 401, and its `app/api/internal.py` docstring says
  so deliberately because its own callers are written against 401. Do not "unify" one of them without
  changing the other in the same commit.
- **A first offer has no conversation to be posted into.** `ChatService.addOfferMessage` (line 60)
  treats chat's 404 as "not delivered" and logs a debug line; the negotiation page, not chat, is the
  system of record for an offer that starts a thread. A future change that makes the card mandatory
  would break the first offer of every seeker.
- **The rollout is read twice, and fails closed.** `CF_HYBRID_PRICING` + `CF_HYBRID_LANDLORD_IDS` are
  read by `web` (which decides the button) and `portal` (which decides the number). Flag on with an
  empty list is *nobody*. The values must match, and one is not a superset of the other.

## 6. Pre-existing defects this phase did not fix

Named here because Phase 1 has to live next to both, and because neither is a negotiation bug.

- **A landlord's shared profile snapshot contains the seeker's street.**
  `services/account/src/Services/TenantProfileService.php:239` puts `'street' => …` into `present()`,
  which is the array `consume()` hands to a landlord who holds a disclosure token. §4's rule says the
  landlord sees the commute area or suburb, never the exact home address. The negotiation path is
  clean — `seeker_area` is built from suburb/city only, and the test asserts the seeker's street is
  absent from the offer page and the letter — but the application-share path is not. Fixing it means
  dropping `street` from the snapshot or splitting a landlord view out of `present()`, which touches
  the consent-freeze wording applicants agreed to; that is an identity-service decision, not a
  side-effect to slip into a pricing branch.
- **A landlord's decision is written outside the transaction that wraps it.**
  `services/portal/src/services/ApplicationService.js:136-140` runs `this.applications.decide(...)`
  inside `db.tx(client)` but never passes `client`, and `ApplicationRepository.decide()` (line 143)
  has no `client` parameter at all — it calls `this.db.all(...)` on the pool. The event insert next to
  it does take a client. So if the event write fails, the rollback does not undo the decision: the
  application is accepted or declined and the outbox row is gone. The correct fix is two-line to write
  and one trap wide: give `decide()` a `client` and pass it to the UPDATE **and** to both `findOwned`
  reads, because a row written on a transaction connection is not visible to a pooled connection
  before commit — pass it to the UPDATE only and `decide()` returns the pre-decision row, which would
  then mislabel the letter and the notification.

## 7. What deployment still needs

Nothing in this section has been run. It is the list, in order, for whoever gives the go-ahead.

1. **`CF_PAY_INTERNAL` on `acco-portal`.** Portal calls payments to raise a holding fee, and that key
   has no second spelling to fall back on — its code default is `http://127.0.0.1:3500`, so without it
   an accepted offer on Azure locks a price and quietly charges nobody. It is now in
   `tools/deploy/make-settings-plan.mjs` (portal's block), and `node tools/deploy/make-settings-plan.mjs
   --check` passes with every key read by the service that receives it. Regenerate with `--write` when
   the other settings are next applied.
2. **The schema on Azure.** `accofinder`'s Azure database does not have `applications.negotiation`,
   `applications.offer`, the `listings.listing` pricing columns, `chat.message.kind`/`payload`, or the
   widened `payments.charge` kind check — none of that has been applied there. The local database has
   all of it: `node tools/db-apply.js --check --schema listings,applications,chat,payments` prints
   `0 statement(s) not yet applied`, and a read-only probe confirms both tables, the two partial
   indexes, the pricing and price-lock columns, `message_kind_check` carrying all three kinds,
   `charge_kind_check` carrying `holding_fee`, and `acco_service` holding
   `SELECT/INSERT/UPDATE/DELETE` on `negotiation` and `offer`. That last part is the reason the apply
   is not a one-off: `GRANT ... ON ALL TABLES IN SCHEMA` only covers tables that exist when it runs, so
   `tools/db-apply.js` re-issues the section's grants at the end of every apply. A `--check` reports
   missing tables and writes nothing — it never gets to the grants.
   ```
   CF_DB_HOST=<azure fqdn> CF_DB_PORT=5432 \
   CF_MIGRATE_DB_USER=acco_admin CF_MIGRATE_DB_PASSWORD=<not typed anywhere shared> \
   node tools/db-apply.js --allow-remote --schema listings,applications,chat,payments
   ```
   (Runbook: `docs/deploy-azure.md` stage 3. `--check` is read-only; the apply is not.)
3. **The flag, on two apps, spelled `true`.** `az webapp config appsettings set -g AccoFinder -n
   acco-web --settings CF_HYBRID_PRICING=true CF_HYBRID_LANDLORD_IDS=<ids>` and the same on
   `acco-portal`. **Both** apps need the identical value: `web` decides which cards show a "Make an
   offer" button, `portal` decides whether a number is accepted, and a mismatch is a button that 409s.
   Spell it `true`, not `1` or `on` — `web`'s `getBool` accepts `1|true|yes|on` but portal's `bool()`
   compares the literal string `'true'`, so `1` reads as *off* in the service that owns the machine.
4. **Phase 1 cannot be exercised on Azure yet regardless of the flag**: only `acco-account` and
   `acco-maps` are live. `acco-web`, `acco-portal`, `acco-pay` and `acco-notify` have never been
   deployed, so the four services this feature runs across are all waiting on deploy decisions. No
   `*_DEPLOY` switch has been turned on.
5. Optional, and only if the defaults are wrong for the launch: `CF_HOLDING_FEE_ZAR` (500) and
   `CF_MAX_OPEN_OFFERS` (5) are portal's; `CF_PORTAL_INTERNAL` (falls back to `CF_PORTAL`) and
   `CF_PORTAL_TIMEOUT_MS` (1500) are web's; `CF_PAY_TIMEOUT_MS` (5000) is portal→payments and is the
   one budget above ARCHITECTURE §9.1.2's 2 s request-path cap, deliberately, because the call cannot
   retry and must not give up early.

## 8. Still open

- **`offer_collect_hours` was inert here; it is not any more.** Phase 1 left the column settable and
  unread: every offer was answered as it arrived, which is the `0` behaviour, and this bullet said wiring
  it "means deferring `autoDecision` until the window closes, and that interacts with the turn deadline".
  That is the shape Phase 2/3 built — `NegotiationService.rules.collectHours` (763) reads it, `open`
  stamps `collect_until` and leaves the turn clock unset inside the window, and `#endCollection` (908)
  evaluates the queue once on the read that notices the deadline passed. What §4 asked for on top of that
  — choosing the best offer **across** the threads one unit collected, rather than answering each thread on
  its own number — is Phase 4's first stage, and it is built: `docs/hybrid-pricing-phase-4.md` §2.
- **No JSON list of a seeker's threads.** `web` has `GET /offers` (HTML) and
  `POST /api/listings/:id/offer` + `POST /api/offers/:id/respond`, but no `GET /api/offers`. The mobile
  app will need one before offers can be listed there.
- **A live thread should change the listing page's call to action.** With an open offer the detail page
  still says "Make an offer"; the honest label is "Answer your open offer". The fact is already in hand
  — `OfferService.offerFace` calls `portal.myThreads` and collapses the result to two booleans
  (`open.count` and `agreed`) at lines 65-70 — so the change is to keep the matching thread instead of
  discarding it, and to print the link. Polish, and still open — Phase 2/3 did not take it.
- **§10's open question is still open**: short stays. `period` can already be `week` and an offer's rent
  is in the listing's own period, so the state machine does not care — but the floor/cap/round limits
  are per-month in the wording, and §6's "not a surge that seekers watch happen" would need re-reading.
- **Legal review before launch (§7)** has not happened, and the brief asks for it specifically on
  South African rental rules, the CPA and POPIA. The holding fee is the item that needs it: a fee that
  takes a unit off the market is exactly the kind of money a rental regulation has opinions about.
- **Nothing is committed.** Every file in §1 is still a working-tree change on this machine.
