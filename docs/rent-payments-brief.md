# AccoFinder — rent, accommodation charges and the platform fee

This is the brief for the money feature, written down because the code cites it: `db/schema.sql`,
`services/payments/src/core/Money.js`, `services/payments/src/models/Charge.js` and two payments tests
say "docs/rent-payments-brief.md", and `services/portal/src/core/PayClient.js` says
"docs/rent-payments-brief.md **§2**". A reference a reader cannot open is a comment that has already
gone stale.

The request it serves, in the words it was given in:

> rent and accommodation payments (tenants pay rent and other agreed accommodation charges online and
> receive a payment confirmation). booking and deposit and application fees. landlord can see amount
> paid, outstanding rent, transaction history, receipt, payment status. maintain service payment
> (landlord can choose service provider and pay them via the platform …). accofinder as a platform will
> take a service fee when payments go through … also support of debicheck too such that tenant can agree
> to be billed from their accounts auto or they can pay themselves.

Four decisions were put and answered, and they are §3, §5, §6 and §7 below. Nothing in this file is a
proposal: every named route, column and env key is in the tree as it stands.

---

## 1. Goal

Rent and agreed accommodation charges are collected online, both sides read the same figures, and the
platform earns a fee on money that flows through it. A guest can pay themselves or authorise a debit
order; a host can see what has been billed, what has arrived, what is outstanding, and the receipt for
every payment; and a service provider gets paid through the platform rather than in cash behind it.

## 2. Where a rent is born: the lease

**This is the §2 the code points at.**

An acceptance is the moment, not a payment. When a host accepts an application, portal asks payments to
open a stay:

```
POST <CF_PAY_INTERNAL>/internal/leases        (X-Internal-Token, X-Acting-User: the host)
  { listing_id, resident_user_id, host_user_id, negotiation_id,
    base_rent_zar, period, start_date, end_date, billing_day, collect }
→ 201 { lease, bill }      or 200/201 { lease, bill, existing: true }
```

- `payments.lease` is the only place a rent amount exists. Portal never writes a money row and never
  adds an outstanding balance to one (CONTRACTS §8.4: other services create money, they never move it).
- The number billed is the number the two of them reached, in this order: `agreed_rent_zar` (what the
  negotiation struck), then `quoted_rent_zar` (what the application was made at), then
  `listing.rent_zar`. Never a figure typed into the page the host just clicked.
- `collect` is `'manual'` on every opening. Nothing is debited from anybody's bank until that person has
  consented, on the billing site, in their own session — a host's checkbox is not a guest's mandate.
- `billing_day` comes from the move-in day and is capped at 28; a start on the 29th-31st bills on the 1st,
  because a 29th would skip three months a year.
- The call is **idempotent on `UNIQUE (listing_id, resident_user_id)`**, so pressing the button twice
  produces one stay and one first bill. It is also **best-effort and non-throwing**: the decision and its
  acceptance letter have already committed, so a payments outage leaves `rent_ledger: {ok: false,
  problem}` on the response and a visible retry on `/applications/:id` (`POST
  /applications/:id/lease`) rather than a 502 that tempts a host to accept the same applicant twice.
- From the lease, `POST /internal/rent/pass` (nightly) raises one `bill` per period, and a bill's lines
  are the rent plus every active standing `lease_line` (water, a levy, cleaning) that is not already
  covered by the mandate.

## 3. Vocabulary: host, guest, resident

The brief said to stop writing "landlord" and "tenant". The chosen pair, with the one exception:

| Word | Where it is used | Why |
|---|---|---|
| **host** | every user-facing screen, this document, and the money rails (`/internal/rent/host/:user_id`) | the owner side; "landlord" carried a legal weight the product page does not need |
| **guest** | everything a person who is looking for, or living in, a place reads | "tenant" reads as a contract; the same person is a seeker before they move in and a guest after |
| **resident** | the column `payments.lease.resident_user_id`, and the code that means *the person legally occupying this unit* | a lease has to name one occupant precisely; "guest" would be wrong in that sentence, and the column is already stored |

The rename of the remaining user-facing "landlord"/"tenant" strings is deliberately **not** part of this
build: it is a separate pass, run after the payments feature lands, on a committed baseline. One
exception is permanent — the AES-GCM additional-authenticated-data string
`accofinder.tenant_id_number` in the account service is never touched, because changing it makes every
stored ID number unreadable.

## 4. Money doctrine

- Amounts are `NUMERIC(12,2)` rand in the database and integer **cents** only inside the arithmetic
  (`Money.centsOf`, `Money.split`, `Money.surcharge`). Cents are never rendered: a page prints rand.
- One service owns each sum. A host's outstanding figure is payments' sum over
  `payment_allocation` rows, handed to portal as the same statement object the guest's own page renders,
  so two screens cannot tell two stories about one month.
- Outstanding is floored at zero per line. An overpayment stays visible on the charge and in the
  unallocated amount; it is never printed as a negative rent.
- Every state change writes `payments.money_history` naming the actor, so a disputed month has a trace.
- A figure that is not a number prints as "—", not "R 0,00". On a rent page "R 0,00" is the sentence
  "nobody owes you anything", and that sentence must never be the result of a read that failed.

## 5. The service fee, by payment type

The decision: **split by payment type**, because "take a fee when a payment goes through" means opposite
things depending on whose money it is. One percentage, two mechanisms, and the kind chooses:

| Policy | Kinds | What happens | Who sees it |
|---|---|---|---|
| `commission` | `invoice` (host → service provider), **`rent`** (guest → host) | the fee is carved **out of** what the payee receives: `Money.split(gross, pct)` | the guest pays exactly their rent; the host's settlement is short by the fee and the receipt shows both lines |
| `surcharge` | `booking_fee` (guest → host, a confirmed stay) | the fee rides **on top**: `Money.surcharge(face, pct)` | the payer is shown face and fee as two lines before confirming, and the host still receives the full face |
| `none` | `application_fee`, `deposit`, `holding_fee`, `plan`, `usage` | the platform is the payee, so there is no carve-out to compute | `plan` and `usage` are the platform's own money and book the whole amount as revenue; `application_fee` too. The two **held** kinds (`deposit`, `holding_fee`) book none: `Charge.isHeld()` marks money the platform is looking after and may hand back, which is why they stay separate kinds instead of sharing one "fee" row |

`CF_PLATFORM_FEE_PCT` is the single knob (default **10**, parsed once in `payments/src/core/Config.js`).
There is no fee column: `charge` is not ours to redesign, so the split is recorded in the existing
`receipt` JSONB under `fee` and published on every outbox event, which is how any service can render the
breakdown without re-deriving it. `Charge.collectCents()` is the only place that decides what the gateway
is asked for, so the stored amount, the webhook comparison and the receipt cannot disagree about what
"the amount" was.

A rent payment therefore never costs a guest more than the rent they agreed — the brief's "fee
accumulates on top of checkout" is honoured where the payer is buying something (a booking), and reversed
where the payer is settling a debt they did not choose the platform into.

## 6. Getting paid: Paystack for checkout, DebiCheck through Stitch for mandates

Two rails, chosen for South African reality, and one of them is not interchangeable with the other:

- **Paystack** stays the hosted checkout (`/pay/checkout/:id`, `/api/webhooks/paystack`). It is what a
  card or an Instant EFT payment goes through, the integration is already built and tested, and its
  webhooks are the only thing that may mark money as arrived.
- **Stitch** is chosen for the DebiCheck rail. DebiCheck is the protocol, not a vendor: a guest
  authenticates a consent at their own bank, and after that a debit is a **file** — a daily action file
  delivered over SFTP and a settlement answer that comes back later, which is not the shape of a
  checkout API. Stitch's mandate/DebiCheck product covers that flow and its payouts, so it is the rail;
  the file-handling discipline (batch reference, awaiting-answer state, retry after a failure) is ours in
  `payments`, not somebody else's problem.
- The rail is a **capability, not a flag**. `CF_DEBICHECK_PROVIDER` unset means: the mandate grant route
  does not exist, `collect='mandate'` answers 409 with the custody reason, and the collection pass
  reports `disabled: mandate_rail_not_available` instead of quietly scheduling nothing. The reason is
  custody: until a provider confirms split settlement, the platform would be holding a host's rent in its
  own account.
- Bank account details are never posted to us. A page that submits an account number is refused with
  "the provider holds them; we keep only its reference", and the stored row keeps `masked_account`,
  `bank_id`, `account_type` and the provider's own `mandate_ref` / `provider_consent_ref`.
- **A collection result has one implementation and one dev door.** `RentService.applyCollectionResult` answers
  "the bank came back": it walks `scheduled → submitted → success|failed` through the machine (so an answer
  for a file we never managed to mark submitted still lands, two hops at once), parks the settlement on the
  row with `submitted_at`/`settled_at`/`failure_reason`, and books a confirmed debit as a `rent` charge
  **inside the same transaction** — §4's rule that only a charge can settle a line is what decides that shape,
  because `payment_allocation.charge_id` is NOT NULL. An answer that contradicts the row (`failed`, and now
  the bank says it took it) is refused and logged at error rather than obeyed, and the refusal is reported in
  the body instead of as a 4xx: a provider that is told "no" by an HTTP error retries it forever. The three
  facts are outbox rows — `collection.scheduled`, `collection.succeeded`, `collection.failed` — and because
  `money_history`'s CHECK cannot name a `mandate_collection` row, that event plus the two timestamps *is* the
  collection's audit trail. `POST /internal/collections/:id/result` exists only while the debit rail is the
  stub, and `RentController.collectionResult` re-checks that in the handler, because a route table is not a
  security boundary. #47's webhook is the intended production caller and passes the delivery's `tx`, which is
  the mode in which the notices come back on the result instead of being sent (§7.1).
- Keys that exist decide the adapter (`CF_PAYSTACK_SECRET_KEY`, `CF_STITCH_SECRET_KEY`,
  `CF_STITCH_PRODUCT_ID`, `CF_STITCH_SFTP_HOST|USER|DIR`, forced by `CF_GATEWAY`). With no keys the
  **stub** gateway and stub mandate provider run the whole flow offline, which is how every check in §9
  passes on a developer's machine. Live credentials are an operator onboarding step, not a code change.

## 7. What each side sees

**Guest** (the billing site, `CF_PAY_URL`, payments' own session): `/` lists every period they owe with
its lines and the amount actually outstanding; `/api/mine/rent/pay` starts a checkout for a chosen
period; `/api/mine/rent/mandate` authorises a debit order for their own stay; `/invoices/:id` and
`/api/mine/invoices/:id` are the receipt, and a receipt opens for its payer only — naming somebody
else's bill id is a 404, not a payment form.

Ending a consent is the other half of giving one. `/api/mine/rent/mandate/cancel` takes a `lease_id` and
nothing else: the reason is fixed to `by_guest` whatever the body says, because the browser door is the
guest speaking, and the reason is what the next person reads when they wonder who stopped it. One
transaction then ends the consent, recalls every debit still sitting in our queue, and puts the stay back
on self-service collection — but leaves a `submitted` attempt alone, because that one is in a file the bank
already holds and overwriting it would make our ledger disagree with theirs. `declined` and `expired` are
terminal: they cannot be "cancelled", and saying so is a 409 with the transition in the words. Pressing the
button twice answers `already: true` and writes nothing further.

An ended consent is not allowed to become invisible. The page says `Your debit order ended (you cancelled
it here) on 15 Oct 2026`, in the model's own reason wording, and every period stays on the page as a bill
to pay there until the guest consents again.

**Host** (`portal /rent`, and `/api/rent` with the same figures as JSON): stays with what was billed,
what has arrived, what is outstanding, the next due date, and how many periods are late. Per period the
lines, what has been paid against each, and a status pill; a late period is printed as `overdue` rather
than `partial` because the thing to act on is not the same as the fact about the money. Nothing here is
editable: an extra is added as a standing charge on the stay, and the next periods carry it.
`Money in your account` goes to `CF_PAY_URL` — the billing site as a browser sees it, which defaults to
the dev origin payments uses and is empty only when a portal was built with no config at all, in which
case the link is not drawn: portal never points a host at a page it has not been given the origin of.

**What `partial` means, because a DebiCheck month makes it non-obvious.** A bill's status is rolled up from
its lines in exactly one place — `Bill.rollup` — and the question it answers is "has any money arrived", not
"is some line partly paid". A mandate covers the fixed rent and never the water, so a successful debit settles
the rent line to the cent and leaves every extra untouched: the lines read `paid` and `open`, none reads
`partial`, and a roll-up that looked only for a partly-paid line would leave that month on the host's ledger
as though the bank had not paid a cent. The ledger, the guest's billing page and the `open`/`partial` pair
that every payable query uses all ask the flatter question, so all three now say the same thing — rent in,
extras owing, month `partial`.

**A stay that never opened** is visible on both pages, with a retry button on the application, because an
acceptance whose money call failed leaves a person living in a unit with no bills.

Under an outstanding period the host is told *which rail pays it* — `the bank collects it` when
`leases.collect` is `mandate`, `the guest pays each period` otherwise. That line is a comparison against the
spelling the column actually stores (`Lease.COLLECT`); it used to read `'debit_order'`, which matched
nothing, so every host saw "the guest pays each period" on a stay the bank was debiting monthly.

### 7.1 Money notices: the kind, the recipient, the channel

Every notice this rail sends is a **catalogued `notify` kind plus facts**, never a sentence payments wrote
and dropped on a slug no catalog can hold. `WebhookService` keeps the mapping in tables at the top of the
file — `CHARGE_NOTICE_BY_TARGET`, widened per kind by `CHARGE_NOTICE_BY_KIND`, plus
`PAYOUT_NOTICE_BY_TARGET` and `SUBSCRIPTION_NOTICE_BY_TARGET` — and `test/money-notice-kinds.test.js` calls
the builders and proves every kind they can emit is a key of
`services/notify/src/models/Templates.CATALOG`.

| What happened | Kind | Who receives it | Channels the kind allows |
| --- | --- | --- | --- |
| a charge cleared | `payment.received` | the payer | in-app, email, SMS |
| a holding fee cleared | `payment.holding.paid` | the guest | in-app, email, SMS |
| a card charge failed | `payment.failed` | the payer | in-app, email, SMS |
| money came back | `payment.refunded` | the payer | in-app, email |
| a transfer landed / bounced | `payout.received` / `payout.reversed` | the provider or host being paid | in-app, email, SMS |
| a bill was raised | `bill.issued` | the guest who owes it | in-app, email, SMS |
| a bill settled, in part | `bill.paid` / `bill.partial` | the host who owns it | in-app, email |
| a debit order started / ended | `mandate.granted` / `mandate.cancelled` | the guest whose bank is debited | in-app, email, SMS / in-app, email |
| the bank did not take the rent | `collection.failed` | the guest | in-app, email, SMS |
| the bank took the rent | `payment.received` then `bill.paid` / `bill.partial` | the guest (their own receipt), then the host | as those kinds allow |
| a plan payment lapsed or recovered | `subscription.past_due` / `subscription.renewed` | the landlord who owns the plan | in-app, email |

Two rules the table encodes, and why they are not accidents:

- **A notice about the recipient's own money is `transactional`**, and `DeliveryPolicy` lets it past the
  landlord-premium entitlement gate and the monthly allowance. A guest who paid their rent on time must not
  lose their receipt because the person who owns the flat does not subscribe to landlord_pro. Kind policy,
  consent and address resolution still decide it — a person who muted `payment.received` gets no email — and
  `NotifyService` meters nobody for these sends, so a guest's receipt cannot appear on a landlord's bill.
  `subscription.*` is the deliberate exception: it is a perk state, not a receipt, and the money fact behind
  it already arrived as a transactional `payment.failed`.
- **Nobody receives the same fact twice.** The payer gets the receipt, the owner gets the settlement update,
  the person who owes gets the obligation. A payout notice quotes the **net** the bank moved, never the gross
  bill in `payout.amount_zar`, because a reversal that named the gross would refund the platform fee in prose.

Delivery is fire-and-forget after the money transaction commits (`#announce`), through a breaker, and it
cannot throw: a dead notification engine must never roll back or hide a payment.

**The rent rail speaks too, now, and by the same rules.** `RentService` takes the same `NotifyClient` the
webhook uses (one breaker, one public origin) and builds its six facts in `billNotice` / `grantNotice` /
`cancelNotice` / `settlementNotice` / `collectionFailureNotice` / `collectionReceiptNotice` — facts, never
copy. The details worth knowing before changing one:

- **A bill announced inside a transaction is returned, not sent.** `#raiseBill` hands its notice back on the
  bill descriptor and `issueBills` announces it after that bill's own transaction commits, so a pass that
  rolled back has not told a guest they owe something nobody recorded. `settleCharge` is the same rule taken
  further: it runs *inside the webhook's* transaction, so it hands the host's notice back on the result and
  `WebhookService.noticesOf` sends it — the guest's `payment.received` first, then the host's
  `bill.paid`/`bill.partial`. One debit, two recipients, one order.
- **A bank answer is two notices, in a fixed order, and only one of them is the receipt.** Success returns
  `payment.received` for the guest whose account was pulled — `collectionReceiptNotice`, the same kind and
  shape a card payment produces, so one template covers both rails — followed by the host's
  `settlementNotice` (`bill.paid` or `bill.partial`). Refusal returns `collection.failed` to the guest, and it
  is built from facts the rail already has: `vars.reason` carries `Collection.failureMessage(reason)` rather
  than the provider's slug, because the slug belongs in a dispute file and a sentence belongs in an email,
  and `vars.balance` is the bill's own outstanding figure read **in the same transaction** that wrote the
  failure, so a guest's email and their billing page can never quote different arrears. When the refusal also
  ends the consent, `cancelNotice` goes second, carrying the mapped reason (`at_bank` / `expired`) rather than
  the `by_guest` the guest's own cancel would put there — the wording has to say who actually stopped it.
- **A refusal ends the mandate only when it names the consent.** `RentService.MANDATE_DEATH_REASONS` is the
  whole rule — `accountstopped` ends it as `at_bank`, `mandateexpired` and `mandatetenureexpired` as
  `expired` — and the slug is normalised (lowercased, letters only) before the lookup, so a provider that
  spells it `ACCOUNT_STOPPED` still gets the right answer. Anything else, including `forbidden` and a plain
  insufficient-funds decline, leaves the consent live, because the guest has withdrawn nothing and next
  month's debit is still owed. Ending one is `#endMandate`, the same three writes the guest's own cancel
  makes, run inside the result transaction; it is pinned in tests that `forbidden` does **not** do it.
- **Silence is designed, not incidental.** A zero-total bill gets a row and no email ("your bill is R 0,00"
  is not an obligation); a redelivered grant returns `already_granted` and says nothing; a second press of
  cancel returns `already: true` and says nothing; a declined payment is told to the payer only, because the
  host has not been paid.
- **`listing_title` is never sent.** payments has no read of another service's schema (CONTRACTS §1), so it
  cannot know what the property is called; the catalog's copy degrades to "Bill for October 2026" rather than
  naming a flat we are guessing at. A weekly lease's grant notice carries no `day` either — naming a day for
  a weekly debit order would promise a monthly collection that never happens.
- **A rail with no `notify` wired still bills, still grants, still settles** and simply says nothing
  afterwards. That is what lets the monthly pass and every check script run with no notification engine
  listening.
- Notices link only to pages payments actually serves: `/` for an obligation, `/invoices/<id>` for a receipt.

### 7.2 The outbox feed: what a peer is allowed to ask for

Every event above is also an outbox row (`payments.events`, written in the same transaction as the money
change), and other services pull it over `GET /api/events?after_id=N&type=…` with their own checkpoint. The
`type` filter is a whitelist — `EventRepo.PUBLISHED_TYPES` — and it now carries the whole rent family:
`lease.opened` plus one name per state `Lease.machine` has, `bill.issued`, `bill.paid`, `bill.partial`,
`mandate.granted`, `mandate.cancelled`, and all three collection facts — `collection.scheduled`,
`collection.succeeded`, `collection.failed`.

It did not, and the way that failed is worth stating because it is not the way anybody expects a whitelist to
fail. `Validators.eventQuery` drops a requested type it does not recognise, a request whose every term was
dropped ends up with an empty filter, and an empty filter means `tail()` adds no `WHERE` clause. So portal or
staff asking for `?type=mandate.cancelled` was answered with the **entire event stream** and no signal that
its question had been ignored — a consumer that thinks it is following cancellations is following everything.

The list is therefore derived rather than remembered: `test/outbox-types.test.js` scans the service's own
`insertEvent` call sites, expands the `lease.${to}` template against the model's real state list and the
`*EventType` helper tables, and compares in both directions. A written name missing from the whitelist fails;
so does a whitelisted name nothing writes any more — an advertised event type that can never produce a row is
a checkpoint a consumer waits on forever. That second direction is why `collection.failed` was deliberately
*out* of the list until the bank had a door into this service (§6), and why it and `collection.succeeded` are
in it now: `applyCollectionResult` writes both, and the test counts the sites so a third `collection.*` name
cannot be advertised on intent alone.

## 8. Build state, honestly

Built and green locally: the schema, `lease`/`bill`/`bill_item`/`payment_allocation`/`mandate`/
`mandate_collection` repositories and services, the fee split, the nightly bill pass, the collection
pass, the guest's pay-and-authorise rails, the way back out of a consent (both doors and the page's answer
in §7), the host's rent ledger and its retry, the receipts, the bank's answer to a debit — both a refusal and
a confirmed pull, with the charge, the allocation and the two notices they produce (§6, §7.1), the host
paying a provider through the platform and the provider's transfer trail (`scripts/check-job-payout.js` runs
the whole of it against the dev database), the payment-confirmation notices (§7.1), and the rent rail's own
bill / mandate / settlement notices — builders, emissions, silences and outages, proved against real rows by
`scripts/check-notices.js`.

**Not built** (each has its own task): the Stitch adapter itself. `StubMandateAdapter` and §6's file
discipline stand in for it — which is how every check in §9 runs on a machine with no credentials — so #47 is
an integration exercise, not a design one: the mandate endpoints, the SFTP action file and the settlement
delivery all have to be verified against a real account before a production rail goes live. What that adapter
would *call* already exists. `RentService.applyCollectionResult` is the single implementation of "the bank
came back", `POST /internal/collections/:id/result` is its stub-only dev face, and a real webhook should be a
thin translation of a delivery into `{ collectionId, or provider + collectionRef, outcome, reason, actor }`
plus the delivery's `tx` — passing `tx` is what makes the two notices come back **on the result** instead of
being sent from inside a transaction that may still roll back (§7.1). A confirmed debit needs no separate
path: it is booked as a `rent` charge through `ChargeService.create` inside that same transaction, which is
also the only shape §4's "only a charge can settle a line" rule allows.

Not built either: the guest-facing rails that would *raise* an `application_fee`, a `deposit` or a
`booking_fee`. The charge kinds, their fee treatment and their receipt wording all exist (§5), the
`holding_fee` flow is built and running from portal's negotiation service, and payments will happily settle
any of these kinds if something creates one — but no page or acceptance path asks it to yet. That is a
product gap rather than a payments gap, and it is deliberately kept out of this feature's scope.
Payment confirmations from a gateway delivery are built and green (§7.1): the old
`payments.<kind>.<target>` interpolation is gone, replaced by catalogued kinds and vars, and the notices
now ask for all three channels instead of in-app only, which is what had been keeping a guest's email
receipt from ever existing.
Then the rename pass (§3), which is a separate commit on a committed baseline.

**One asymmetry to know about.** With no provider named, `rail === 'off'` and the billing page hides the
whole debit-order block — including the cancel control. So a guest holding a consent from *before* a
deployment switched its provider off cannot end it from the page; only `POST /internal/mandates/:id/cancel`
can, and that door is mounted in every process because ending a consent is never a capability. A deployment
changing DebiCheck providers is the situation that produces the stranded consent. Not fixed here: the fix is
to render the ended-consent block with its cancel control when `rail === 'off'` and a live mandate exists,
which needs its own page check rather than a one-line branch.

Nothing in this feature has been committed, and nothing has been deployed. The Azure database has none
of this schema yet — the rent tables exist only in `db/schema.sql` and the local development cluster.

## 9. How this is verified, and what each layer can actually see

```bash
# portal, no database and no HTTP: the arithmetic, the late rule, the page, the retry, the route table
node --test --test-concurrency=1 \
  services/portal/test/rent-ledger.test.js services/portal/test/rent-page.test.js \
  services/portal/test/application-lease.test.js services/portal/test/route-table.test.js

# payments, the same offline style: fee by kind, the period calendar, mandate arithmetic
node --test --test-concurrency=1 services/payments/test/*.test.js

# the real database, each of these boots its own service and deletes what it wrote
node services/portal/scripts/check-host-rent.js     # 33 checks: portal's PayClient against a payments
                                                   # process, over the wire; routes on a fresh portal
node services/payments/scripts/check-billing-page.js # 60: the guest's page, checkout, receipt, mandate,
                                                   # and ending a consent from that same page
node services/payments/scripts/check-rent-routes.js  # 53: the rail over HTTP, webhooks, rail-off answers,
                                                   # and the peer's cancel door with its reason rule
node services/payments/scripts/check-rent-pass.js    # 56: periods, standing charges, the host ledger
node services/payments/scripts/check-rent-rail.js    # 41: collections, batches, failures, retries
node services/payments/scripts/check-collection-result.js # 59: the bank's answer on the dev door — a refusal
                                                   # that names its reason and the arrears it left and ends
                                                   # the consent only when the reason says the consent is
                                                   # dead; a debit that becomes a rent charge, one allocation
                                                   # on the rent line and a bill that rolls up as `partial`;
                                                   # the guest's receipt then the host's settlement update;
                                                   # a redelivered answer that writes nothing twice
node services/payments/scripts/check-notices.js      # 54: every notice the rail and a delivery send — once,
                                                   # to the right person, with the bill's own numbers, and
                                                   # silent when the engine refuses, dies, or is not wired
```

The division is deliberate. A unit fake proves a shape, and it will happily prove a shape **payments
stopped sending** — so `check-host-rent.js` compares, field by field, what portal made of the rail's
answer against the same JSON fetched straight off the wire. That is also where the trap this feature
keeps falling into is pinned: `POST /applications/:id(\\d+)/lease` needs **two** backslashes in the
source to be `(\d+)` at runtime, and with one it silently matches the letter `d` and 404s every real
application. `route-table.test.js` scans the file's own bytes for it; `check-host-rent.js` proves the
route answers on a process that booted after the change — which is how that run found that a dev portal
started earlier still 404s `/rent`, and why a restart is part of "it works".

The collection-result work is the sharpest example of that division, because a fake did not just fail to
catch the defect — it **defended** it. `Bill.rollup` decided a month's status by looking for a line that was
partly paid, and a DebiCheck mandate covers the fixed rent and never the water: the debit settles the rent
line to the cent and leaves every extra at zero, so no line was partly paid and the roll-up said `open`.
`test/bill-mandate-collection.test.js` pinned exactly that, with the comment "rent settled but the extras are
not — the bill is not paid", which is a true sentence about the wrong question. `check-collection-result.js`
found it by doing what a fake cannot: booking a real debit against real rows and then reading the bill back,
where the status column said the bank had paid nothing, no `money_history` hop existed for the bill, and the
only reason the host's notice still read `bill.partial` is that `settlementNotice` asks the flatter question
of the statement's balance. The rule and both tests now say the same thing (§7).

`test/page-url-routes.test.js` is the offline half of the same idea, and it is worth knowing exactly what
it can and cannot see. It reads `src/core/Router.js` as **text** — the route table rather than a booted
Express app, so no port, database or cookie is needed — then asks, for every URL the service builds for a
human (`${publicUrl}/…` in a service file, every `link:` in a notice, and now every
`<form data-api="…">` on a page), whether some registered handler answers it, honouring each pattern's own
constraint segment by segment. That is the layer where a "Cancel debit order" button would otherwise be
found: a wrong path in markup renders a perfect page, returns 404 inside a red banner, and passes every
test that never looks at the two together. Its limits are its own: a templated slot becomes `1`, so it
proves a path's *shape* and not that a real id fits it; a verb list is only as complete as the scan
(the file has to know PUT and DELETE exist, or it passes for the wrong reason); and a form whose path is
built in JavaScript rather than written in the page is invisible to it. The `EXPECTED` pairs in that test
are what stops a silently-blind scan from reporting success: if a form leaves the markup, or the scan
stops seeing forms at all, the named door goes missing and the assertion says which one.
