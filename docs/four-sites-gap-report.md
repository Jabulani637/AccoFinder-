# Four sites — gap report and phase plan

23 December 2026. Measured in the local working copy only. Written as a read-only report; **P0 has
since been carried out** — it added `.gitattributes`, one `.gitignore` rule, two commits and a tag.
Nothing was pushed, deployed or run against production, and no service of yours was restarted.

## 1. The four sites, as the repository has them today

- **www** — `services/web`, "public marketplace site", 80 routes (`src/WebApp.js:151`).
- **portal** — `services/portal`, "landlord portal", 170 routes (`src/Portal.js:550`).
- **staff** — `services/staff`, "staff review portal — listing moderation", 37 routes (`src/core/Router.js:59`).
  The brief wants agencies here. Nothing agency-scoped exists on it.
- **ops** — `services/ops`, "accommodation operations portal", 147 routes (`src/core/Router.js:141`).
  Holds the whole agency desk (`:196-221`) plus the review surfaces that already moved off staff.
- One half of the brief's swap is already done: review moved staff→ops and staff answers the old
  URLs with 301/410 (`services/staff/src/core/Router.js:78-80`, `controllers/MovedController.js:24,53-61`).
  The other half (agency work ops→staff) has not started.

## 2. Exists and works — do not rebuild

- Identity split: only `services/account` mints `cf_session`; every other service validates it
  through `IdentityClient` with `X-Internal-Token`, 60 s cache (`CF_SESSION_CACHE_MS`).
- Register → verify email → sign in: `AuthService.php:141`, gate at `:565`, `confirmVerification` `:1725-1769`.
- Role applications and the grant queue: `RoleApplicationService.php:132-138,173-181`, ops
  `/admin/applications`, web desk-applications.
- Mandate as an object with one active agency per property **enforced in the database**
  (`db/schema.sql:2647-2665`, index `mandate_one_active`).
- Agency register + agency members with an email/token invite: `ops.agency`, `agency_member`
  (`db/schema.sql:2631-2644`).
- Buildings/floors/rooms/beds (`db/schema.sql:823-897`) and the occupancy lifecycle:
  allocation, history, transfer, check-in, check-out (`:1267-1425`).
- Lease signing desk (ops, `Router.js:394-409`, `core/PdfDesk.js`) — written by a concurrent
  author; read, not tested by me.
- Host step-up (second factor on destructive actions) on portal, with its doctrine written down
  (`Portal.js:558-573`).
- Tenant-scope machinery on ops: `core/Scoped.js`, `MembershipService.agencyScope` (`:132-164`).
- Portal ownership discipline: `landlord_id` from the session, never the body
  (`PropertyRepository.js:119-120`).
- Ops staff register + 24 permission tokens (Stage 3, proven locally: ops 273/273, account 63/0).
- Base/root account: `account.users.is_system` with a unique index and a guard trigger that never
  consults the actor; `tools/ops-base.mjs`.
- Money plumbing that any model still needs: charge ledger, refund, payout, receipt, webhook-driven
  settlement (`WebhookService.js:35,40,45,325` → `RentService.js:1521`).
- Member desk on **www** already covers two brief items: problem reports with files and replies
  (`services/web/src/WebApp.js:270,283-286`, `controllers/IssueController.js:103-112`) and messaging
  via the chat service (`:325-326`).

## 3. Partial — finish it

- **One role word per account** (`db/schema.sql:23`, eight values, single value). Brief wants several.
  `User.php:152-173 capabilities()` derives everything from that one word.
- **Invites are pre-verified.** `AuthService.php:222-223` writes `is_verified => true`;
  `User.php:21 INVITED_ROLES = ['manager','housekeeper','agency']`; the refusal text at `:208` is
  stale ("manager or housekeeper"). Brief: never grant from an unverified email.
- **Nothing auto-grants on verification.** `grep -rniE "autoGrant|matchInvite|pendingInvite" services`
  → only `services/notify/src/core/Config.js:117 CF_AUTO_GRANT_PREMIUM`.
- **No host pre-registration** — ops can invite an agency owner, and it mints the account itself
  (`AgencyService.js:127-145`).
- **Mandate has no expiry, no rand decision limit, no host-must-confirm grid** — three words for
  scope and one percentage (`db/schema.sql:2650-2651`).
- **Revocation is next-read, not at once** — the code says so: "a revocation removes the property on
  the next request" (`MembershipService.js:132-134`); `AgencyRepo.js:258-268` touches only the row.
- **Ops agency desk is behind a flat door** — all 16 mounts on `pageGuard()` = `requireOpsPage()`
  (`Router.js:38-40,196-221`), not admin tier, and the token gate defaults to off (`CF_STAFF_GATE`).
- **Tickets** — statuses are `open|in_progress|waiting|resolved|closed` (`db/schema.sql:2939`),
  no `waiting_for_host / waiting_for_agency / approved / declined`, no agency↔host routing, no
  notifications. Thread exists (`interaction` `:2961`); `assigned_to` is written once and never
  changed (`SupportRepo.js:162`).
- **Host confirmation** — portal computes overdue rent and expiring leases (`AttentionCentre.js:264-350`,
  `RentLedger.js:171-211`) but has no confirm-received act.
- **POPIA** — tenant/applicant ID numbers are encrypted with a printable tail
  (`db/schema.sql:340-341,420`) but `ops.guest.id_number` is plaintext (`:2462`).

## 4. Missing — build it

- **Fidelity Fund Certificate**: `grep -rniE "\bffc\b|fidelity" db services --include=*.sql --include=*.js
  --include=*.php --include=*.ejs` → no output. No number, no expiry, no gate on new mandates.
- **Agency workspace** (the brief's staff site): dashboard, screening, allocation, leases, check-in/out,
  invoices, tenant messages, documents — agency-scoped. None of the 37 staff routes is agency-scoped,
  and staff has no scope primitive at all.
- **Agency dashboard figures**: three of five exist host-scoped on portal; empty beds do not —
  portal itself admits it (`PriceInsightService.js:33` "portal has no occupancy read").
- **Host bank details** — actively refused: "AccoFinder does not accept bank account details. The
  provider holds them; we keep only its reference." (`Validators.js:467`).
- **Proof of payment** — `grep -rniE "proof_of_payment|payment_proof|proofOfPayment" services db` → no output.
- **Manual confirmation of receipt** — the ledger forbids it by doctrine: *"Only webhooks move
  charge/payout states … which is why this class has no markPaid()"* (`ChargeService.js:13-14`).
- **Deposit held by the host, interest-bearing account, move-out deductions** — a deposit is a
  platform-held charge (`Charge.js:11,105`); the interest account exists only as lease clause
  text (`LeaseTemplate.js:528-550`); move-out money is a note field (`db/schema.sql:1422`).
- **www lease / invoice / payment pages** — no such routes exist on web (measured against
  `/lease|invoice|rent|billing|payment`: none).
- **Tenant report → ticket conversion** — `maintenance.service_request` already records
  `source IN ('tenant_report','host_request','scheduled')` (`db/schema.sql:1621-1658`) but has no
  path to a ticket.
- **Root-account MFA at sign-in** — enrolled at bootstrap (`AuthService.php:2131-2135`), never
  demanded: `grep -ni mfa services/ops/src/core/SessionAuth.js` → 0 hits; portal is the only service
  with a step-up.

## 5. Conflicts with the brief

- **C1 — money direction.** Brief: rent and deposits go straight to the host, platform never holds.
  Repo: the platform's gateway takes the rent and splits its cut at the gateway, so the fee is carved
  out of the rent rather than invoiced — `Charge.js:66-67`
  `COMMISSION_KINDS = ['invoice','rent']`, `CF_PLATFORM_FEE_PCT` default 10
  (`payments/src/core/Config.js:141`, mirrored `ops/src/core/Config.js:87`), statement columns
  `platform_cut_zar / agency_net_zar / landlord_net_zar` (`db/schema.sql:2691-2720`).
  The repository already knows this is a custody question and says so in the code: a DebiCheck
  collection "settles into the platform's own balance, which makes us holder of a host's rent
  (a PASP question for the SARB)" (`RentService.js:498-503`). Under the brief that whole rail must go,
  and the fee becomes a separate invoice to the host. A doctrine change, not a defect.
- **C2 — what "staff" means.** Brief: agencies. Repo: AccoFinder reviewers, and `ListingController.js:4-7`
  states "Staff never edits". Renaming without moving work would strand agency staff on ops.
- **C3 — verified invites.** See §3. Directly against "never grant access from an unverified email".
- **C4 — root MFA.** Enrolment only. See §4.
- **C5 — the platform as an agent.** A built-in "AccoFinder Hosting" agency at 15%
  (`db/schema.sql:2667-2672`, `2026-12-02-platform-agency.sql:24-26`) — the platform acting as a
  landlord's agent, which the brief's §Rent excludes.
- **C6 — numbering.** This programme's phases collide with the existing `docs/ops-stage-1/2/3-*.md`.

## 6. Every path where the platform collects money (the brief asked for this list)

All in `services/payments/src/core/Router.js` unless named.

- `115 POST /api/webhooks/paystack` — the only settler. **Keep until the last open charge closes.**
- `136 POST /api/mine/checkout` · `123-124 /pay/checkout/:id` · `147 …/simulate` — card collection.
  **Disable for rent; keep for fee invoices.**
- `138 POST /api/mine/subscription` — the host pays AccoFinder. **Keep; matches the brief.**
- `141 POST /api/mine/rent/pay` — a resident pays rent through us. **Disable.**
- `142 /api/mine/rent/mandate` · `146 …/cancel` · `197 /internal/mandates` · `201 …/cancel` ·
  `212 …/grant` — debit-order consents (`MandateRepo.js:52`). **Refuse new grants; keep cancel.**
- `187 POST /internal/rent/pass` — creates the rent bills. **Keep, retarget to EFT + reference.**
- `188 /internal/rent/collections` · `189 batch` · `190 awaiting` · `213 …/result` — the bulk
  collection pass (`CollectionRepo.js:37`). **Disable.**
- `196 POST /internal/bills/:id/pay` — an internal paid write, partial-capable
  (`RentController.js:265-267`). **Repurpose as the confirmation writer.**
- `154-157 /internal/charges*` — called by portal `core/PayClient.js:73,138,182,269` and ops
  `core/PaymentsClient.js:67,98,132` ← `StatementService.js:239,249`. **Keep for fees, refuse rent kinds.**
- `150 POST /api/charges/:id/refund` — staff-tier refund. **Keep.**
- `159-162 /internal/payouts*` — money out, destination taken from the body
  (`Validators.js:177-183` → `PayoutService.js:252`). **Reads stay; new payouts per D2.**
- `164-168 /internal/subscriptions*` · `172-173 /internal/usage*` — platform's own billing. **Keep.**
- `180-185 /internal/leases*` — including `185 /collect`, which sets a per-lease mode of
  `mandate | manual` (`RentService.js:511`). **This flag is the seam the wind-down runs through, and
  the `mandate` rail is already refused while no DebiCheck provider is configured**
  (`RentService.js:512-515`, `Config.js:256` → 'none').
- ops: `Router.js:167 POST /bookings/:id/payment` records cash/card/eft (`BookingRepo.js:181`,
  guard `FrontDeskController.js:14-15`), `188-189 /cashup`. **Already the brief's shape — recorded,
  not collected — but on the wrong site.**
- ops: `206 POST /agencies/statements/raise` → `ops.commission_statement` (`StatementRepo.js:65`).
  **Rebuild: the cut columns are C1's arithmetic.**
- **Already off, not a defect** — the direct-debit rail has no live adapter: `CF_DEBICHECK_PROVIDER`
  defaults to empty (`Config.js:126`), `stitch` needs a secret and product key or resolves to `none`
  (`:256`), and `MandateAdapter.js:68` requires a `./StitchAdapter` that is not in this build, catches
  the failure and runs with the rail off (`:70-72`). So C1's most dangerous rail is closed today.
- Note, do not reuse: `Charge.js:57` declares nine kinds while the `charge.kind` CHECK allows five
  (`db/schema.sql:1866`); `RentService.js:513-515` refuses the mandate rail; no split settlement.

**How to disable safely** — no row deleted, no column dropped:

1. One config gate `CF_RENT_COLLECTION_ENABLED` (default false) checked in the four doors above;
   a closed door answers `409 rent_collection_closed` and points at the host's bank details.
2. New consents refused at request time; existing consents cancelable, and cancel stays open. The
   debit-order half of this is already true for any real provider, so the work is the card rail.
3. Wind down per lease by moving `collect` from `mandate` to `manual` (`RentService.js:511`), so a stay
   in progress finishes the way it started.
4. Webhook, reads, refunds and receipts stay live until the last open charge settles; only then is
   the pass stopped.

## 7. Phase plan

Every phase ends with `docs/release-desk-model.md` §1-§11 written up, then stops.
Migration ⇒ rollback file beside it. Tests ⇒ the refusing attempt is asserted, not just the allowed one.

- **P0 Baseline — DONE 23 December 2026.** Two commits and a tag, nothing pushed.
  `293e346` declares line endings and normalises `tools/deploy/make-settings-plan.mjs` (its 879/872
  diff was line endings; `git diff -w` = 7 real lines, the `CF_OPS_API` setting).
  `57aa157` = **tag `pre-four-sites-baseline`**, 294 paths, 21,469 insertions, 251 new + 43 modified,
  one commit because `ops/src/core/Router.js`, `db/schema.sql`, `Config.js`, `App.js`,
  `SessionAuth.js` and the ops header/footer carry this programme's edits and the lease desk's edits
  in the same hunks. Working tree clean after. Proof on this tree: ops `npm test` **273 / 273 pass,
  0 fail (7 749 ms)**, `npm run check` exit 0, account `tests/run.php` **63 passed, 0 failed in
  310.9 s** (database `accofinder_authtest`, 3 405 queries).
  Found and fixed on the way: `jar-landlord.txt` and `jar-member.txt` were sitting untracked at the
  repository root carrying live `cf_session` values — now ignored by a new `.gitignore` rule, and
  `git log --all -- jar-*.txt` confirms they never entered history. Eleven secret shapes were
  scanned across the staged set; every one returned zero files.
- **P1 Access.** Grants table (several roles per account) read by `capabilities()`; invites land
  unverified; the grant attached to an email and released only by `confirmVerification`; ops pre-
  registers host / agency / agency owner against an unverified email; root MFA demanded at sign-in on
  ops write doors by porting portal's step-up. Migration: grants table + `role` CHECK widened +
  rollback. Proof: an invited-but-unverified agency gets a named 403 at `/admin/agencies` and can
  still browse and apply; the same account verified reaches its own desk; the root account cannot
  reach `/admin/staff` without a fresh factor. Blast radius: `services/account`, ops doors.
- **P2 Agencies and mandates.** `ffc_number`, `ffc_expiry`, `ffc_document_id` on the agency with the
  new-mandate gate in `AgencyService.js:293-309` **and** a database guard; `expires_at`,
  `decision_limit_zar`, `host_confirm_for` on `mandate`; revocation that cuts at once — reuse Stage
  3's uncached seat read shape (`CF_STAFF_SEAT_TTL_MS=0`) instead of the next-read filter.
  Proof: expired certificate refuses a proposal; a revoked mandate makes that agency's own agent get
  403 on that property within the same request; a second agency on a mandated property is refused by
  name. Blast radius: ops agency/lead/mandate paths.
- **P3 Move the agency desk.** Copy `Scoped.js` + `agencyScope` into `services/staff`, migrate the 16
  agency mounts and the agency's day work, answer both sides with 301/410 per
  `docs/release-desk-model.md` §4, add the bed-occupancy read from `housing.allocation` (not a new
  occupancy table — `db/schema.sql:876-881` explains why). Proof: agency A's agent sees her five
  figures; probing agency B's property answers 404; a host's session gets nothing from staff.
  Blast radius: the biggest file movement; no schema change except the occupancy read's index.
- **P4 Money reversal**, three sub-phases.
  **4a** host bank details — host-owned table, step-up to write, notify on every change, no agency
  route at all (this reverses `Validators.js:467` for one table only).
  **4b** EFT invoices — invoice carries the host's bank details and a unique reference; proof upload
  as its own row; `proof ≠ paid` enforced by the schema; host confirms, or agency confirms only if the
  mandate carries the token; partials and reversals; receipt on confirmation naming the confirmer.
  **4c** the §6 disable recipe.
  Proof: an uploaded proof leaves the invoice unpaid; a host confirmation marks it paid and prints a
  receipt; an agency without the mandate token is refused; a second confirmation is refused; partial
  sums reconcile to the bill.
- **P5 Tickets and messaging.** The brief's six statuses on an agency↔host ticket (extend `ticket` or
  add a kind), attachments, notify the other side on every state change, tenant-report → ticket, and
  ticket reassignment (no writer exists today). Proof: a tenant report becomes a ticket, the host's
  approval returns to the agency, both get mail, an unrelated agency gets 404.
- **P6 Statements and reports.** Agency and host statements on the new arithmetic (fee invoiced to the
  host, never deducted), vacancy report, POPIA export and erasure.

## 8. Decisions I need before P1

- **D1 baseline** — **answered and done 23 December**: one commit + tag, whole tree except the
  cookie jars, and the line-ending file as its own commit. See §7 P0.
- **D2 money** — hard stop vs wind-down (recommend wind-down through the `collect` flag).
- **D3 production data** — may I read counts of open bills, live consents and unpaid payouts?
  Recommended yes; without it the wind-down is guesswork. No values in the transcript.
- **D4 agency site** — reuse `services/staff` (recommended) or a new app plus redirects.
- **D5 pre-registration** — create the account unverified now (recommended) or only a pending grant
  that creates it on first sign-up.
- **D6 mandate grid** — two columns now (recommended) or a JSON rules blob.
- **D7 payment confirmation** — host by default, agency only with a mandate token (recommended);
  and the default rand repair limit, which is your number, not mine.
- **D8 cross-agency probe** — 404 on another agency's property (recommended) or 403.
- **D9 `ops.guest.id_number`** — encrypt + tail like the tenant profile (recommended) or erase.
- **D10 "AccoFinder Hosting"** — keep the row for history and refuse new proposals to it (recommended).

## 9. What this report does not claim

- Nothing was run against production; "works" means locally measured or read in code.
- The environment had been reset between sessions: on 23 December every app service was stopped
  (ports 8000, 3700, 3100, 3200, 3020, 3311 all had no listener) and the dev Postgres cluster on
  5433 was down with a stale `postmaster.pid`. It was started for the account suite and is running
  now; **the app services were not started** — no desk has been proven in a browser on this tree.
- Suite totals other than the two above (portal 493, web 464, payments 199, provider 123 declared
  cases) are the 21 December measurement, not a run from today.
- The lease-signing desk in the baseline was written by another author. It is committed because the
  tree cannot be split, not because I tested it — I read it, and did not exercise it.
- D2 through D10 below are still unanswered, so P1 has not begun.
