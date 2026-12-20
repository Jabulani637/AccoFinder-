# AccoFinder — the ops console

**What this file is.** The design brief for `ops.accofinder.com` as the console that runs AccoFinder the company,
decided 2026-12-20. It is a plan, not a record: nothing described here is built or deployed yet. Where it names an
existing table, route or setting, that was read from this repository on 2026-12-20; where it proposes one, it says
*add*.

Complements `docs/roles-applications-contracts-brief.md` (decision 4: "Where does administration live?
`ops.accofinder.com`… ops is temporarily two products. Phase 5 splits them properly") and
`docs/release-desk-model.md` §2 ("Operations is the only back office"). This brief is that Phase 5, made concrete,
plus the account layer neither doc covers.

Stage 1 is specified line by line in `docs/ops-stage-1-base-account.md`. Where that file and this one disagree, that
file is later and better informed — §2.1 and §2.5 below were corrected against it on 2026-12-20.

---

## 1. Four decisions

**Decision A — ops is the platform console only.** A host's property work (rooms, arrivals, turn-down, cash-up)
does not belong in the same console as platform administration. Today it is one app with both, and the guard that
separates them is a flat role list. Ops keeps the platform's data and its decision surfaces; the property desks go
to `portal.accofinder.com`, which is already a 32,000-line host console with `properties`, `listings`, `housing`,
`maintenance`, `rent`, `providers`, `support` and `contracts` views. Rationale: the base account in §2 is only
meaningful if no non-AccoFinder person can ever reach a platform route.

**Decision B — the base account is interactive, with compulsory MFA.** It is a login the owner uses, not a vaulted
emergency credential. A principal nobody can use is not protection, and this platform already has the tables the
stronger variant needs (`account.user_mfa`, `account.passkeys`). Paired with the recovery kit in §2.5, because an
account no one may change is also an account no one may rescue.

**Decision C — design the permission layer for four principals, wire up the ones that exist.** Owner, Moderator,
Support, Accounts (§3). Offboarding-safe from the first day: accounts are ended, never deleted, so an audit row
keeps naming a real person after they leave.

**Decision D — the first desk after the foundation is the approvals inbox** (§4), because "what is waiting for me"
is the question the console currently cannot answer at all.

---

## 2. The base account

One account for AccoFinder itself. It cannot be removed, suspended, demoted or renamed by anyone, including the
signed-in holder through the UI. Every other ops account can be.

### 2.1 The invariant lives in Postgres, not in a controller

Add `is_system BOOLEAN NOT NULL DEFAULT FALSE` to `account.users`, then:

- a **partial unique index** `(is_system) WHERE is_system` — the database guarantees there is exactly one, which is
  the same shape the estate already uses for the single platform agency (`agency_one_platform`,
  `db/migrations/2026-12-02-platform-agency.sql`).
- a `BEFORE UPDATE OR DELETE` trigger that refuses, **unconditionally**, any delete of that row and any change to
  its `role`, `is_suspended` or `is_system`. Error text names the cause, per the house rule that a refusal must say
  which check failed.

The trigger deliberately does not ask who is acting. It has to permit nothing — a holder who wants to change their
own password or address goes through the existing password and reset paths, which already gate on the current
credential — and a check that never consults an actor cannot be talked into answering wrongly. That matters
specifically here because `services/account` connects as `acco_owner` both locally and on Azure
(`docs/auth-account-recovery.md` §9), so the role that would have to be trusted to declare the actor is the role that
can declare anything.

An app-level check would be enough for a hostile user and not enough for a bad deploy. The trigger protects against
both, and against `psql`, and it also aborts any cascading delete that reaches the row.

### 2.2 What it may do that nothing else may

Create, invite, grant, revoke, suspend or end any other platform account; issue or revoke the `owner` permission;
approve a payout batch; carry out an erasure request; and undo any of the three. That is the whole list. It is not
a daily desk — see §2.4.

### 2.3 The gap this closes, measured 2026-12-20

There is currently **no path that produces an admin**. `POST /api/register` hardcodes `role => 'seeker'` and
ignores a posted role (`services/account/src/Services/AuthService.php:104`); the only role-bearing creation path is
`POST /api/internal/users` → `createInvitedUser()`, restricted to `User::INVITED_ROLES = ['manager','housekeeper',
'agency']`; `db/seeds/` holds `landlord.sql`, `provider.sql`, `taxonomy.sql` and no staff row. `adminSetRole`
(`AuthService.php:1961`) checks only that the new role is a valid word — no last-admin check, no self-demotion
check. So one signed-in admin can demote every admin, including themselves, and the estate's only back office
becomes unreachable with no supported way back in. §2.1 is the fix; the bootstrap in §2.5 is the other half.

### 2.4 Attribution rule

The base account is never used to do work. Every moderation, approval, suspension and payout is performed by a
named staff account; where an action needs owner authority, the staff account *requests* it and the base account
*approves* it. Two rows, two names, in `ops.user_admin_log` / `review_log`. If this rule is broken the audit log
stops being evidence, which is the only reason to have one.

### 2.5 Bootstrap and recovery

- **Creation is a one-shot internal endpoint that closes behind itself**, not a raw SQL insert. Passwords here are
  argon2id at `m=19456 KiB, t=2, p=1` (`docs/auth-account-recovery.md` §5) and that hashing lives in the account
  service; a hand-written row would carry a digest no login can satisfy and would skip `account.profiles`, the MFA
  row and the audit entry. `POST /api/internal/system-account` requires the existing `X-Internal-Token`, a second
  secret `CF_OPS_BOOTSTRAP_TOKEN` with no committed default, and that no `is_system` row exists yet — so the call is
  unusable from the moment it succeeds. It is driven by `tools/ops-base.mjs` (`bootstrap --yes`), which takes the
  mailbox from `CF_OPS_BASE_EMAIL` rather than from a constant, keeps every credential out of the argument list, and
  reads nothing from a file, for the reason `tools/deploy/apply-2026-12-18.sh` records.
- **A recovery kit is minted at creation**: ten single-use codes (`RecoveryCodeRepository::KIT_SIZE`, a constant so a
  setting cannot quietly shrink the sheet), built exactly like reset tokens (sixteen hex characters from eight random
  bytes, `sha256` stored, raw value in no log line), shown once to be printed or kept outside this machine. A code is
  not a scoped credential: spending it answers the second-factor challenge, cancels that sign-in's outstanding OTP,
  and mints a step-up session from which the ordinary password and MFA paths are then used. The spend writes one
  ERROR line, shows in the console's spent-in-the-last-24-h count, and **mails a notice**: to the account's own
  address, plus `CF_RECOVERY_ALERT_EMAIL` when that key is set, carrying the remaining count and the two different
  instructions for "this was me" and "this was not me" — never a code, a token or a link. A failed send is an ERROR
  line and does not undo the sign-in, on the same rule the password-change notice follows.
- **Second factor, stated accurately.** This estate has no TOTP. `account.user_mfa` carries
  `default_channel IN ('email','sms')` and `docs/test-urls.md` §6 says SMS is a stub on Azure, so the order is:
  email OTP, then the printed codes. A **passkey** is the right answer and is not available yet — `account.passkeys`
  stores a credential, but `CF_PASSKEYS_ENABLED` ships false (403 `passkeys_disabled`) and `verifyPasskeyLogin()`
  throws 501 `passkey_login_unavailable`, because no WebAuthn assertion verifier exists. Until one does, no runbook
  may describe the base account as device-bound.
- **The honest limit.** The real root of trust is the Postgres admin credential, not this account. Whoever holds it
  can drop the trigger. §2.1 defends the platform against staff, mistakes and a hijacked staff login; it does not
  defend against the database owner. Write down who that is, where that credential lives, and what proving
  ownership to Azure would require if that person were unavailable.

---

## 3. Members who work for AccoFinder

**Not the same population as `ops.member` or `ops.agency_member`** — those are a landlord's property team
(`admin|manager|housekeeper` and `manager|agent|housekeeper` respectively, `db/schema.sql:2333`, `:2528`).
Conflating them is how a landlord's manager reaches a platform route.

Add `ops.staff_account`: user id, full name, work email, title, department, reports-to, start date, end date,
status `invited | active | paused | ended`, and a permission array. Invited by the base account; the invitee sets
their own password through the account service (ops still mints no session — `cf_session` comes only from
`services/account`, validated in `IdentityClient`, and that stays); MFA enrolment is forced before any staff route
opens.

### 3.1 Permission tokens replace the role word

The code already knows a desk is a grant, not a word (`release-desk-model.md` §2.1), and it already has one
primitive asking that question — `core/Grants.js`, born because ops grew the tier question five times in four files,
with the vocabularies configurable as `CF_OPS_BOARD_CAPABILITIES` / `CF_OPS_ADMIN_CAPABILITIES`. That module is not
replaced. It answers a **standing** question — may this account stand in this portal, at the desk, board or admin
tier — and it keeps doing exactly that.

What is missing is the **per-desk** question: a Support person and a Moderator both hold `staff`, so `Grants` says
yes to both, and today the only thing that separates their tabs is `user.role`. So add a second axis rather than a
new door. Tokens with two tiers, `.read` and `.act`:

`people`, `members`, `applications`, `listings`, `providers`, `agencies`, `money`, `support`, `content`, `health`,
`audit`. Four actions are `owner`-only regardless of token: change a role or grant, release a payout, erase or
delete a person's data, and revoke another staff account.

The token array is stored in **`ops.staff_account`, not in `account.users`**, and that placement buys something for
free. `release-desk-model.md` §10 lists "revocation not instant (60 s identity cache)" as a known weakness, because a
capability lives in the account service and ops reads it through `IdentityClient`'s cached session card. Employment
permissions read from ops's own schema on every request, so withdrawing a tab takes effect on the next click — and it
keeps `services/account` out of a concern that is not identity, which is what "one schema per service, writes only to
your own" is for.

| Principal | Reads | Acts | Needs owner approval |
|---|---|---|---|
| **Owner** — the base account | everything | everything | — |
| **Moderator** | listings, applications, providers, members | approve/reject a desk application, listing edit or refund refusal, decide tenant reviews | role changes, bans |
| **Support** | support, members, applications | answer and close tickets, resend OTP, unlock a throttle, escalate | suspensions, refunds |
| **Accounts** | money, statements | raise and reconcile, run dunning, prepare a payout batch | **releasing** a payout batch |

### 3.2 Offboarding

Set `ended` + end date; revoke sessions immediately (mind the 60-second identity cache noted in
`release-desk-model.md` §10); reassign their open tickets and claimed inbox items. The row and their audit history
are kept forever. This is why the base account being unique matters: *everyone else is ended, only it is
permanent.*

---

## 4. The approvals inbox

One table, one page: every decision AccoFinder owes somebody, with its age. Not a rebuild of each desk — a queue
that links out.

**Constraint that shapes the design:** the house rule is one schema per service, writes only to your own, shared
identity reached over HTTP (`docs/CONVENTIONS.md`, "Service boundaries"). So the inbox may **aggregate** but must
not **decide**: it reads pending state, links to the desk that owns the decision, and the decision travels by the
existing route. This is consistent with what ops already does — `SupportRepo.js:64` and `AgencyRepo.js:161` read
other schemas directly today.

Add `ops.pending_item`: kind, subject id, actor (who is waiting), age anchor, priority, claimed_by, state
`open | claimed | done | void`. Written by the same request that changes the underlying state, so it cannot drift
far, and reconciled by a periodic count-check the way `ops.desk_sync` reconciles `pending_decision` against the
peer that made the decision.

Sources, as the first draft listed them. Measured on 2026-12-20 against `db/schema.sql`: the eight *tables* all
exist, but six of the eight have a pending state an inbox can read and a route to link back to — the money row has no
ops page to link to (its desk is Stage 4) and the tenant-review row has no moderation column at all:

| Kind | Where the work lives | Notes |
|---|---|---|
| Host / provider desk application | `account.role_application` (`2026-12-15-role-grants.sql`) | already `/admin/applications` |
| Listing moderation | `listings.listing` + `review_log` (`schema.sql:1742`) | already `/admin/review` |
| Provider verification | `maintenance.provider_profile.verification` | already `/admin/providers` |
| Tenant reviews | `housing.tenant_review` (`2026-12-08-tenant-reviews.sql`) | **measured 2026-12-20: nothing to queue.** The table has `rating`, `comment`, `created_at` and no moderation column, and `staff.review_log` is keyed `listing_id NOT NULL`, so no review is ever *awaiting* a decision. Either moderation gets a state (a write into `housing`, a product decision) or this row leaves the list — see `docs/ops-stage-2-approvals-inbox.md` §2. |
| Agency mandate awaiting signature | `ops.mandate` (`2026-12-01-agency-mandates.sql`) | a lead only reaches `signed` through an ACTIVE mandate |
| Support ticket | `support.ticket`, ref `AF-S-######`, priority `low…urgent` (`2026-12-03-platform-support.sql:31`) | plus `interaction`, `follow_up` |
| **Stuck desk-sync** | `ops.desk_sync` in `pending_decision`, `owed`, `failed` | a failed sync is a decision that owes someone an outcome. Today it is invisible unless someone opens the table |
| Payment / subscription failure | `charge`, `subscription.past_due`, `gateway_event`, `payout` | dunning is work. Readable by `acco_service` today (measured), but ops has no money page to link an item to — `payout` appears nowhere in `src/` — so these kinds arrive with Stage 4 rather than being queued into a desk that does not exist |

Seeker→host applications (`application`, `negotiation`, `offer`) are **not** in this inbox — a host decides those.
Only their disputes come to the platform. That boundary is the point of the console split in §1.

---

## 5. Moving the property desks out

Order matters: the base account and staff layer first, the split second, so nothing is unreachable in between.

The cut is by data ownership, not by page. `ops.*` holds both kinds today.

- **Stays with ops (platform data):** `agency`, `agency_member`, `mandate`, `lead`, `commission_statement`,
  `desk_sync`, `ticket`, `interaction`, `follow_up`, plus new `staff_account`, `pending_item`.
- **Moves to portal (host data):** `member`, `guest`, `booking`, `folio_line`, `payment`, `housekeeping`, `supply`,
  `lost_property`, `fault`, `document`, `cashup`. Portal already renders property, housing, maintenance and rent,
  and has the step-up endpoint the sensitive ones need (`/api/internal/session/step-up`,
  `2026-12-16-host-step-up.sql`).

The decision to make before starting: portal takes **ownership** of those tables (rename `ops.*` → a portal schema,
one migration, ops loses the screens) or portal calls ops over `/internal/*` while ops keeps the schema. The first
is honest and the second leaves the platform console owning landlords' guest registers, which contradicts §1.
Recommend the first.

Redirects follow `release-desk-model.md`'s 301/410 table pattern. `docs/deploy-azure.md` §11N notes the
`staff.accofinder.com → ops.accofinder.com` host redirect is still not made; settle that in the same pass.

---

## 6. Stages, each with a proof line

A stage is done when its proof line is observed on the running site, not when the code is written.

**Stage 1 — the account layer.** `is_system` + index + trigger; the base account migration; forced MFA; recovery
kit.
*Proof:* signing into `ops.accofinder.com` succeeds today (it cannot — there is no admin to sign in as); from a
second admin account, `set-role` and `suspend` against the base account are refused with a message naming the
trigger; `DELETE FROM account.users WHERE is_system` in `psql` errors.

**Stage 2 — staff and permissions.** `ops.staff_account`, invites, tokens replacing the flat capability list in
`SessionAuth`/`Grants`, offboarding.
*Proof:* an invited Moderator signs in, sees the desk tabs her tokens allow, gets a named refusal on
`/admin/users`, and her audit row names her — not the owner.

**Stage 3 — the approvals inbox.** `ops.pending_item`, the eight sources, age and claim, one page.
*Proof:* the inbox count equals the sum of the per-desk pending counts read independently from each desk, and a
`failed` `ops.desk_sync` row appears in the inbox within one reconcile.

**Stage 4 — money desk.** Payout batch run with proof, refund approvals, dunning, gateway-to-ledger reconciliation.
*Proof:* a batch prepared by Accounts will not release without an owner approval recorded against it.

**Stage 5 — trust and POPIA.** Report queue, banned entities, consent records, access and erasure requests.
*Proof:* an erasure request produces a redacted export and a refusal on the base account unless it approves its own.

**Stage 6 — the split (§5).** *Proof:* a host's manager can complete a check-in on portal and no portal URL
resolves to a platform route.

**Stage 7 — platform health and insight.** App status, last deploy, cert/domain/DNS expiry, Azure credit against
the spending limit, queue retries, secret rotation calendar, KPI home.
*Proof:* the day `Azure subscription 1` stopped answering DNS, this page would have had to be red first.

---

## 7. What ops deliberately does not do

No card data — gateway tokens only. No customer login path; ops mints no `cf_session`. No raw SQL console for any
principal. No landlord's staff member reachable on a platform route. No shared credential after the base account
exists, and no routine work done as it.

---

## 8. Decisions on the questions this brief left open

Resolved 2026-12-20, each with the reason, so they are not silently reopened later.

**8.1 Portal takes ownership of the host-data tables; it does not read them from ops.** An internal-read design would
leave the platform console holding landlords' guest registers and folios with no screens over them — a data service
with the UI cut out, which contradicts Decision A more thoroughly than the current mess does. Mechanism: portal-first.
Build the screens where the data will land, cut over with the 301/410 pattern `release-desk-model.md` already carries,
then retire the ops routes in the same release. Which destination schema is not guessed here: portal already writes
`housing.*` (rooms, allocations, tenants) and `maintenance.*` (jobs, faults), so the eleven tables land beside their
domain, decided from portal's repositories at the start of Stage 6.

**8.2 `admin` survives as the mirror; the token becomes the truth.** `User::capabilities()` already publishes
`staff` and `admin` as tokens side by side, and `User::DEFAULT_ROLE`'s own comment says the eventual win is deleting
the constant, not the column, because every legacy gate still reads it. `Grants` keeps answering the standing tier
question from that vocabulary; `ops.staff_account.permissions` answers which desk and which action. The word stops
being consulted anywhere a token exists, which is the same rule `IdentityClient`/`Grants.states()` already enforces.

**8.3 An unapproved payout batch voids rather than waits.** If no owner approval lands within
`CF_PAYOUT_APPROVAL_HOURS` (48 to start), the batch voids itself and re-enters the inbox for Accounts with its
original age and a `voided` reason. An owner who happens to be offline must not become a queue, and an auto-release
would defeat the two-person rule that made the wait worth having. Voiding is the safe direction to fail: nobody is
paid twice, and nobody is paid who should not be.

**8.4 Recovery codes are re-minted only by the signed-in base account, never by a password change.** A change that
silently invalidated the outstanding kit would let anyone who reaches the reset path disarm the owner's only way back
in — sabotage dressed as hygiene, which is precisely the failure the kit exists to survive. So: an explicit
"issue a new kit" action, which voids the old set and mails the holder and the audit log the moment it runs. Codes
burn individually as they are used.

**8.5 A retention schedule, as numbers.** POPIA fixes no period; it says keep records no longer than needed, plus as
long as another law requires — so the anchor is the South African tax record period, five years, and everything else
is shorter. A starting schedule to be confirmed before Stage 5, not legal advice: identity and contact details 5
years after an account ends; leases, mandates, invoices, statements and payout records 5 years; support transcripts 24
months; housekeeping, supply and folio detail 12 months after checkout; listing media 12 months after a listing
closes; `usage_log` and throttle buckets 12 months; application answers for a *declined* desk 12 months. Erasure
requests delete or anonymise inside the statutory 30 days and leave a record that they happened.

---

## 9. Still genuinely open

1. Which address is the base account. It outlives every mailbox you own today, so it should not be a personal
   inbox — and whoever controls that mailbox controls the platform.
2. Who holds the printed recovery kit, and where. Two copies in two places is the minimum that survives a fire.
3. Whether `CF_PAYOUT_APPROVAL_HOURS` is 48 or 24 once real payouts exist, and who may void a batch early.
4. Whether Stage 6's split waits on the portal screens or ships as a redirect to a not-yet-built page. The first is
   slower; the second leaves hosts without a desk for a release.
5. `docs/` has no ARCHITECTURE.md although `deploy-azure.md` cites "ARCHITECTURE §9.1.2". Either restore it or fix
   the citation.
