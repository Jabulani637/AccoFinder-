# AccoFinder — Hybrid pricing and negotiation

Transcribed from the product brief you supplied as
`C:\Users\hp\Desktop\PROJECT-DESIGN\AccoFinder-pricing-feature-brief.pdf`
(*Product brief | AccoFinder | Draft v1 | 10 October 2026*). It is in the repository because the
code cites it: comments in `db/schema.sql`, `services/portal/src/services/NegotiationService.js` and
`services/web/src/services/OfferService.js` say "brief §4" and that reference has to resolve
somewhere a reader can open. Wording is the brief's; the two tables in §2 and §3 are rebuilt as
markdown from the PDF's layout, and the §8 build plan carries the implementation decisions that came
out of building Phase 1.

---

## 1. Goal

Let each landlord price a listing the way that suits them (fixed, negotiable, or both) and let each
seeker either apply at the listed price or make an offer. Places fill faster at prices both sides
accept, and every agreed price is explained and locked.

## 2. How it works

- The landlord picks a pricing mode and a tier for each listing.
- The seeker taps **Apply** at the listed price or **Make an offer** (rent, lease length, move-in
  date, optional deposit).
- The landlord sees an offer card with the price and the seeker's commute area, and can accept,
  reject or counter. The seeker can accept, counter or decline.
- When one side accepts, the price is locked into the application and the holding fee is paid.

| Mode | Landlord sets | Seeker sees |
|---|---|---|
| **Fixed** | Base rent. Optional smart adjustments inside a floor and cap. | "Apply at R6,500" |
| **Negotiable** | List price, a private lowest price, auto-accept and auto-reject limits, up to 3 rounds, 24 hours per turn. | "Make an offer" with a suggested range |
| **Both** | All of the above. | "Apply at R6,500 now" or "Make an offer" |

## 3. Listing tiers

| Tier | Position | Default settings |
|---|---|---|
| **Premium / Standard** | Mid to high price | Firm price, small negotiation window (about 5%), demand uplift allowed up to the cap. Needs a verified landlord and good photos. |
| **Budget / Flexible** | Cheapest base price | Negotiable by default, lower private floor, flexible lease lengths. |
| **Budget to low / Promo** | Frequent discounts | Scheduled promotions: move-in specials, long-vacancy discounts, student-season deals. A struck-through price is only shown if it was genuinely charged before. |

## 4. Negotiation rules

- Maximum 3 rounds, each turn expires after 24 hours. One live negotiation per seeker per listing,
  and a cap on offers a seeker can have open at once.
- Automatic rules run first: at or above the auto-accept amount the offer is accepted, below the
  auto-reject amount it is declined. The lowest price stays private to the landlord.
- Landlords choose a style: reply as offers arrive, or collect offers for 48 hours and choose the
  best.
- Landlords see the seeker's commute area or suburb, never the exact home address.
- An accepted price is locked, shown with its history, and used in the acceptance letter.

## 5. How seekers compare places

Cards show the price (list, offer or promo), rating, house condition, location and "ETA". ETA means
earliest move-in date, landlord reply time, next viewing slot and commute time to the seeker's saved
place. House condition must be checkable: a landlord checklist, verified photos, a staff inspection
badge and tenant reviews. Ranking weights are disclosed, with no hidden paid placement.

## 6. Dynamic pricing, kept fair

Dynamic pricing is a landlord-side suggestion tool, not a surge that seekers watch happen. Suggested
price = base rent adjusted for demand (views, saves, applications), vacancy time and season, clamped
between the landlord's floor and cap, with a maximum change per week. Every seeker sees one price at
a time, and it is locked for 48 hours once they apply.

## 7. Guardrails

- Show how every price was worked out, and show all fees up front.
- No personalised pricing from personal characteristics. Differences between people come only from
  explicit, visible offers.
- Keep payments inside the platform to prevent advance-fee scams, and moderate negotiation messages.
- Get legal review before launch: South African rental rules, the Consumer Protection Act and POPIA.

## 8. Build plan

| Phase | Scope | Main work |
|---|---|---|
| 1 | Negotiation and price lock | Tables for listing pricing and offers; offer state machine in the portal service; offer cards in chat; notify events; holding-fee charge on accept. |
| 2 | Tiers and promotions | Tier defaults, promotion rules and schedules, promo badges. |
| 3 | Landlord price suggestions | Rule-based suggestions from views, saves, applications and vacancy time. |
| 4 | Automation and ranking | Auto-accept rules, comparison view refinements, price insights. |

## 9. Success measures

Days a place sits vacant. Offer acceptance rate. Gap between final and list price. Application
completion rate. Disputes and complaints. Landlord satisfaction.

## 10. Assumptions and open question

Assumed: long-term leases of 6 to 12 months for students and workers, rolled out behind a flag to a
small group of landlords first. Open question: will short stays (days or weeks) also be supported? If
yes, surge-style pricing becomes more suitable and the rules above need a second set of limits.

---

## How Phase 1 reads this document

Four decisions were taken while building §8's phase 1, and they are recorded here rather than only in
code because each one chose between two readings of a sentence above:

- **"up to 3 rounds" counts offers, not exchanges.** `round` increments on every offer written, so
  the default cap of 3 gives seeker → landlord counter → seeker counter and no more. The cap is a
  `UNIQUE (negotiation_id, round)` index, so a bug in the code's own check cannot ship a fourth
  offer; the code still checks it first, because the index's error is not a sentence a landlord can
  act on. (§4)
- **"the price is locked into the application" uses the application row that already exists.** A
  negotiation is created alongside a real `applications.application` — it does not replace one — so
  the consent freeze, the duplicate guard, the landlord's list and the acceptance letter all keep
  working. The lock is `application.agreed_rent_zar` with `price_source = 'offer'`. (§2)
- **A negotiation is separate from the tenancy decision.** Agreeing a price is not agreeing the
  tenancy: after the price is agreed the landlord still accepts or declines the application on its
  merits, and the letter quotes the agreed figure. This is why "accept" on an offer card does not
  mark the application `accepted`. (§2's "when one side accepts", read against §4's letter rule)
- **The holding fee is a new charge kind, not a second deposit.** A deposit is refundable damage
  cover handed to the landlord; a holding fee is what the seeker pays to take the place off the
  market. They are different promises and a ledger that cannot tell them apart cannot answer §7's
  "show all fees up front".

Expiry is evaluated on read, not by a job: the deployment is one sleeping B1 App Service instance
with no scheduler, so "expired" has to be a question the data can answer at any moment.

Rollout is `CF_HYBRID_PRICING=true` plus `CF_HYBRID_LANDLORD_IDS` (a comma-separated allowlist), read
by `portal` and `web`. Default off. That is §10's "behind a flag to a small group of landlords".

Still open from §10: **short stays are not implemented and the negotiation rules above assume a
monthly rent.** `period` can already be `week` on a listing, and an offer's rent is in the listing's
own period, so the state machine does not care — but if short stays come, §6's "not a surge that
seekers watch happen" needs re-reading, and the floor/cap/round limits become per-period.
