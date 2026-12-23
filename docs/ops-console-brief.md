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
`services/account`, validated in `IdentityClient`, and that stays).

**As built (2026-12-21), one clause of that paragraph was never true.** As written on 2026-12-20 it ended *"…; MFA
enrolment is forced before any staff route opens."* Nothing forces it, so the clause is gone rather than left standing.
The table exists as described (`db/schema.sql:2792-2813`, plus two columns this
brief did not ask for: `role_bundle CHECK (role_bundle IN ('moderator','support','accounts'))` and
`ended_reason TEXT`, and a partial unique guard so two live people cannot share a work mailbox:
`staff_account_work_email_live … WHERE status <> 'ended'`), the invite path is built, and the factor step is not: the
string `mfa` does not occur anywhere in `services/ops/src` (measured `grep -rni mfa src`, 0 hits, JS and EJS alike), so
an invited person reaches the desk at the same factor strength their account already had. That is
`docs/ops-stage-3-staff-register.md` §9 and owner decision §10.9, not an oversight in this sentence.

### 3.1 Permission tokens replace the role word

The code already knows a desk is a grant, not a word (`release-desk-model.md` §2.1), and it already has one
primitive asking that question — `core/Grants.js`, born because ops grew the tier question five times in four files,
with the vocabularies configurable as `CF_OPS_BOARD_CAPABILITIES` / `CF_OPS_ADMIN_CAPABILITIES`. That module is not
replaced. It answers a **standing** question — may this account stand in this portal, at the desk, board or admin
tier — and it keeps doing exactly that.

What is missing is the **per-desk** question: a Support person and a Moderator both hold `staff`, so `Grants` says
yes to both, and until 2026-12-21 the only thing that separated their tabs was `user.role`. So add a second axis
rather than a new door — which is what was built. Tokens with two tiers, `.read` and `.act`:

`people`, `members`, `applications`, `listings`, `providers`, `agencies`, `money`, `support`, `content`, `health`,
`audit` — **plus `inbox`, making twelve tokens and 24 words** (`src/core/staffDesks.js:37-39`, `allWords()` at
`:173-177`). The twelfth is not a redesign: the approvals inbox of §4 was built first, and once a seat could exist that
must not see it, the desk needed a word of its own.

Four actions are `owner`-only regardless of token: change a role or grant, release a payout, erase or delete a
person's data, and revoke another staff account. As built these are eight refused paths under four verbs
(`staffDesks.js:129-138`), refused by path rather than by a list a seat can edit; of the eight, seven exist as routes
and one — `^/admin/payouts/\d+/release$` — is reserved for Stage 4 (`payouts` appears 0 times in `src/core/Router.js`,
measured).

The token array is stored in **`ops.staff_account`, not in `account.users`**, and that placement buys something for
free. `release-desk-model.md` §10 lists "revocation not instant (60 s identity cache)" as a known weakness, because a
capability lives in the account service and ops reads it through `IdentityClient`'s cached session card. Employment
permissions read from ops's own schema on every request, so withdrawing a tab takes effect on the next click — and it
keeps `services/account` out of a concern that is not identity, which is what "one schema per service, writes only to
your own" is for.

**Measured, not asserted (2026-12-21).** Through a `CF_STAFF_GATE=enforce` shadow console: five clicks on one desk
before a `paused` write, three after (`transcript-gates.txt` G10, ten requests as the instrumented client counts them) —
`200×5 → 403×3`, and **18 identity calls out of ops before the pause, 18 after**, while the cached card still
reported `card TTL 60000 ms` (so none had expired) and the row still listed all five of its tokens. The click changed
because the seat is read uncached (`CF_STAFF_SEAT_TTL_MS` defaults to `0`, `Config.js:160`), not because anything
about identity did. Numbers and the driver's transcript are in
`docs/ops-stage-3-staff-register.md` §8.6.

| Principal | Reads | Acts | Needs owner approval |
|---|---|---|---|
| **Owner** — the base account | everything | everything | — |
| **Moderator** | listings, applications, providers, members | approve/reject a desk application, listing edit or refund refusal, decide tenant reviews | role changes, bans |
| **Support** | support, members, applications | answer and close tickets, resend OTP, unlock a throttle, escalate | suspensions, refunds |
| **Accounts** | money, statements | raise and reconcile, run dunning, prepare a payout batch | **releasing** a payout batch |

**What the build did with those three rows.** Each becomes a starting token list an operator then edits — that is what
`role_bundle` means in the DDL — and where a cell cannot be honoured the bundle leaves the word out and says so on the
page rather than pretending the row was reproduced faithfully (`staffDesks.js:149-164`, `BUNDLES` + `BUNDLE_GAPS`):

- `moderator` = `listings.read/.act`, `applications.read/.act`, `providers.read/.act`, `members.read`, `inbox.read/.act`
- `support` = `support.read/.act`, `applications.read`, `members.read`, `inbox.read`
- `accounts` = `money.read/.act`, `agencies.read`, `audit.read`

Three of this table's cells have nothing to grant against, and the build measured each rather than shipping the
silence. *"Resend OTP" and "unlock a throttle"* are not console verbs: `UserAdminService.js:50` declares
`static ACTIONS = ['suspend', 'unsuspend', 'set_role', 'verify', 'unverify']` and there is no sixth. The words do occur
in `src`, in places that are not a desk action — `CF_SIGNING_CODE_RESEND_MS` for the signing code
(`Config.js:182`) and the signer's `unlocked_at` stamp (`AgreementRepo.js:270`, `AgreementService.js:63`) — so the
honest statement is *no admin route*, not *no such string*. Honouring that cell anyway would mean `people.act`, which
also buys suspensions — an act this same table puts behind owner approval — so Support simply does not hold the word.
*"Decide tenant reviews"* has no queue to decide from: `housing.tenant_review` carries `rating`, `comment`,
`created_at` and no moderation column (§4 above). *"Money, statements"* is one
`POST /agencies/statements/raise` route scoped to a property the account must hold, until Stage 4 builds the batch.

**Necessary, not sufficient — the finding an owner must read before hiring against this table.** The token axis
decides the **door**. Three platform desks then ask their own older question again *inside* themselves, on the standing
tier, after the gate has already said yes. Hand one seat all 24 words and sweep:

```
   /admin/users 200 · /admin/staff 200 · /admin/review 200 · /admin/providers 200 · /admin/audit 200 · /admin/inbox 200
   /admin/applications 403 · /admin/agencies 403 · /support 403
   /agencies/statements/raise 404   ← a GET against a route mounted POST-only
```

`/admin/applications` calls `assertAdmin()` (`ApplicationQueueService.js:192-193`), `/support` calls `assertStaff()`
(`SupportService.js:33-34`), `/admin/agencies` checks in its controller and four service methods
(`AgencyController.js:28`, `AgencyService.js:73, 90, 202, 242`). So a Moderator seat holding `applications.read` **and**
`applications.act` is refused the applications desk, and a Support seat holding `support.read`/`support.act` is refused
the desk its bundle is named after. Counted honestly it is **five of the nine desks a route consults**: nine tokens
answer `live` or `thin` in `staffDesks.js`, `members` is scoped to a landlord's building and `content`/`health` govern
no platform page; of the nine, five opened, three refused from inside themselves, and `money` is one POST that needs a
property before it can be reached. (The driver's own summary line, `6 of 10 desks`, counted probes rather than desks and
called that 404 a refusal; the correction is recorded in `docs/ops-stage-3-staff-register.md` §8.8.) The axis is still
worth exactly what this section claims — it is what makes a tab withdrawable per person — but it is not yet the whole
answer to "who can see this desk", and §8.2's rule holds at the door rather than in the room. Whether the three
interiors move onto the token axis is owner decision `docs/ops-stage-3-staff-register.md` §10.10; the recommendation
there is *not yet*, because routing a desk's interior onto tokens widens what a seat can reach, which is the one
direction this stage was built not to do.

### 3.2 Offboarding

Set `ended` + end date; revoke sessions immediately (mind the 60-second identity cache noted in
`release-desk-model.md` §10); reassign their open tickets and claimed inbox items. The row and their audit history
are kept forever. This is why the base account being unique matters: *everyone else is ended, only it is
permanent.*

**As built (2026-12-21): two of those clauses hold exactly, one is wired but was never watched working, and two are not
built.**

*Set `ended` + end date* and *the row is kept forever* hold: `StaffAccountRepo.end()` writes
`status = 'ended', end_date = current_date, ended_reason = …` behind a `status <> 'ended'` guard, so a double click is
a null rather than a second ending (`StaffAccountRepo.js:205-210`), and there is no `DELETE FROM` anywhere in
`StaffAccountRepo.js` or `StaffInviteRepo.js` (measured). An ended seat stays visible to the gate on purpose — the row
leaves the register's *live seat* read but not the door's, because an ended seat the gate cannot see is an ended seat
back inside every desk its role word opens (`StaffRegisterService.js:524-526`).

*Reassign claimed inbox items* is built, and it needed two arms rather than one: `end()` calls
`releaseClaimsHeldBy({ staffId, name })` (`PendingItemRepo.js:235-242`), which matches on `claimed_by = $id` **or** on
`claimed_by IS NULL AND claimed_name = $name`, because a claim written by the base account lands with no staff id at
all (`PendingItemRepo.js:196-202`). An id-only match would leave every one of those claims held by someone who no
longer works here. What is *not* proven is the SQL itself. The register's tests fake the queue —
`staff-register.test.js:733` asserts `end()` passes the seat id and name, `:748` asserts a throwing queue still ends
the seat — and no row in this run was held by an ended seat, so the release detail never appears in an audit line: the
row reads `staff_end | ok=t | seat #76 Register Probe · stage 3 live proof: the seat this run created, retired after
the run` (`.scratch/stage3-live-2026-12-21/audit-full.txt:14`). The release arm is wired and reasoned, not watched.

*Revoke sessions immediately* is **not** built, and it cannot be built in ops: ops mints no session, so it has nothing
to revoke — `cf_session` is the account service's to end. What the token axis delivers instead is narrower and is
measured: the seat's desks close on the **next click** (§3.1's 18 → 18 numbers). A route outside the token vocabulary
is still decided by the standing card alone, because the gate is wired into the four `requireOpsPage()`-family door
bodies and not into the admin doors (`SessionAuth.js:309, 336`).

*Reassign their open tickets* is **not** built either: the string `ticket` does not occur in `StaffRegisterService.js`
(measured), and `support.ticket.assigned_to` is written in exactly one place — the support desk's own assign action,
`SupportRepo.js:162` (`UPDATE support.ticket SET assigned_to = $2 …`), never by an offboarding. So ending a Support
person leaves their open tickets assigned to them until somebody edits each one by hand. This is not a gap Stage 2
closed and Stage 3 reopened: measured 2026-12-21, `grep -rn reassign docs/` finds the word only in this brief and in
`docs/ops-stage-3-staff-register.md`, which now records it in its §9.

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
`open | claimed | done | void`. **As built (2026-12-20), nothing writes it from a deciding request.** The first draft
said "written by the same request that changes the underlying state", and those requests live in other services —
`account`, `listings`, `maintenance`, `support` — none of which may write `ops.*` (the house rule above).
So the queue is a derived cache instead: a reconciler runs every `CF_INBOX_INTERVAL_MS` (60000; `0` turns the timer
off and leaves the *Recount now* button) and rebuilds each kind from the predicate its owning desk already uses,
collected in one file — `services/ops/src/services/inboxSources.js`.

The cost is drift bounded by one interval rather than zero. It is paid for visibly: every item carries
`last_seen_at`, a kind whose read failed keeps its previous rows and is labelled *could not be read* instead of
*nothing waiting*, and `age_anchor` is copied from the source row so an item's age survives a rebuild. A source that
errors voids nothing — the queue must not go quiet in the same moment the platform is in trouble. The whole
add → appear → void → reopen cycle was watched on the running local console rather than argued; the numbers are in
`docs/ops-stage-2-approvals-inbox.md` §6.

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
| Support ticket | `support.ticket`, ref `AF-S-######`, priority `low…urgent` (`2026-12-03-platform-support.sql:31`) | **as built: three open states** — `SupportRepo.js:29` `OPEN_STATUSES` is `open`, `in_progress`, `waiting`, not the two an earlier draft of this table assumed. Plus `interaction`, `follow_up` |
| **Stuck desk-sync** | `ops.desk_sync` in **`owed`, `failed`** | a failed sync is a decision that owes someone an outcome. Today it is invisible unless someone opens the table. **`pending_decision` is deliberately *not* queued** (the first draft listed it): `DeskSyncRepo.js:20` treats it as a status the *drain* still acts on, and `SETTLE_SECONDS = 10` leaves the row to the request that wrote it — queueing it would put a machine-owned row that resolves in seconds into a human queue. `owed` is the retry still owed; `failed` is the give-up the drain will never ask about again, so only a person can |
| Payment / subscription failure | `charge`, `subscription.past_due`, `gateway_event`, `payout` | dunning is work. Readable by `acco_service` today (measured), but ops has no money page to link an item to — `payout` appears nowhere in `src/` — so these kinds arrive with Stage 4 rather than being queued into a desk that does not exist |

Seeker→host applications (`application`, `negotiation`, `offer`) are **not** in this inbox — a host decides those.
Only their disputes come to the platform. That boundary is the point of the console split in §1.

---

## 5. Moving the property desks out

Order matters: the base account and staff layer first, the split second, so nothing is unreachable in between.

The cut is by data ownership, not by page. `ops.*` holds both kinds today.

- **Stays with ops (platform data):** `agency`, `agency_member`, `mandate`, `lead`, `commission_statement`,
  `desk_sync`, `ticket`, `interaction`, `follow_up`, plus new `staff_account`, `pending_item`, and — built 2026-12-21,
  so this list is short without it — `staff_invite` (`2026-12-20-staff-register.sql`).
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
**Observed 2026-12-21, locally** (`docs/ops-stage-3-staff-register.md` §8; the stage doc numbers itself Stage 3 for
the labelling reason below, and nothing here was run against production). Three of the four clauses hold and one had to
be narrowed:

- *Signs in* — invite `#40` accepted through the account service, seat `#76` attached on `staff_accept`. Ops still
  mints no session.
- *A named refusal on* `/admin/users` — quoted from the served HTML rather than paraphrased (`transcript-quotes.txt`):

  > **Not your desk** — Your account is in the AccoFinder back office, but the seat it holds does not open *Member
  > register*. It needs `people.read`. Your seat is **#76**, and it does not hold that token. An owner of AccoFinder can
  > add it on the *staff register*.
- *Her audit row names her* — `staff_accept` writes `admin_id = 100, target_id = 100`: the new person is both the
  subject and the actor of her own acceptance, so the register never attributes an account's first act to the owner
  who invited her.
- *Sees the desk tabs her tokens allow* — **true at the door, not the whole way in.** The tab list and the gate agree,
  but hand one seat all 24 words and three platform desks still refuse it on the standing tier inside themselves
  (§3.1 above, §8.8). Also: this stage's tokens were **added beside** `Grants`, not **replacing** the flat list, which
  is §8.2's decision honoured rather than the harsher reading of the sentence above.

**Stage 3 — the approvals inbox.** `ops.pending_item`, the six surviving sources (the stage doc's §2.4 dropped
`tenant_review` and the money kinds), age and claim, one page. Built behind the existing doors rather than on staff
tokens — read, recount, claim and release at **board**, void and prune at **admin** (`Router.js:251-256`) — because
that §2.5 measured `ops.staff_account.permissions` to have zero references in `services/ops/src`: the token half of
Stage 2 is still open, and the stage doc numbers itself "Stage 2" for that reason. The numbering is a labelling
question for the owner, not a missing desk.
**Changed by the token build (2026-12-21):** that sentence is now historical. `permissions` is read — 26 matching lines
across five JS files (`StaffAccountRepo.js` 9, `StaffRegisterService.js` 9, `StaffInviteRepo.js` 4,
`StaffRegisterController.js` 2, `staffDesks.js` 2), reached from the doors through `SessionAuth.js`'s four gate calls —
and the inbox is a governed desk of its own — the twelfth token — `inbox.read` for the page, `inbox.act` for a claim
(`staffDesks.js:99-106`, `want: 'read'` on *Recount now* at `:105`). The doors did not move: the token question is
asked **after** board/admin pass, so both layers hold. Measured on the running console, a seat holding `inbox.read` and
no `.act` word got 303 on `POST /admin/inbox/recount` and 403 naming the desk on `POST /admin/inbox/1/claim`
(stage doc §8.4, `transcript.txt` P8).
*Proof:* the inbox count equals the sum of the per-desk pending counts read independently from each desk, and a
`failed` `ops.desk_sync` row appears in the inbox within one reconcile.
**Observed 2026-12-20, locally** — `tools/verify-inbox-counts.mjs` exits 0 with all six kinds matching on the dev
database, and a hand-inserted `failed` row appeared in one recount, voided to `void` on deletion, and reopened under
the same id on re-insertion. See `docs/ops-stage-2-approvals-inbox.md` §6. Not observed against production, which no
part of this stage touched.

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

*Status of the last sentence as built (2026-12-21):* it is the target, not the present. The rule holds at every door
the token axis governs — the four `#deskGate()` call sites in `SessionAuth.js:210, 233, 265, 289`, behind a single
`#deskGate()` at `:169` — and it does **not** yet hold inside three desks, which consult `Grants` again after the gate
has said yes (§3.1's sweep, `docs/ops-stage-3-staff-register.md` §8.8). Making the interiors obey is owner decision
§10.10, and the reason it is still open rather than a slip is that converting an interior assertion from
`Grants.administrator` to `support.act` **widens** what a seat can reach, which is the one thing this axis was built
never to do.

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
6. **The stage numbering does not match between this brief and the stage docs.** Brief Stage 2 is staff and
   permissions; the file that built it is `docs/ops-stage-3-staff-register.md`, because the inbox was built first and
   took the Stage 2 label in its own doc. Either renumber the docs to this brief or move the brief's labels to the
   build order. It is a naming decision with a real cost: a reviewer told "Stage 2 is done" currently has to know
   which document they are being pointed at.
7. **Does the token axis finish its own job inside the desks?** §3.1's sweep says a seat holding all 24 words is still
   refused `/admin/applications`, `/admin/agencies` and `/support`. Either those three interiors move onto tokens
   — which widens reach, so it needs its own proof line — or the brief's "the token becomes the truth" (§8.2) is
   rewritten to say *at the door*. Detail in `docs/ops-stage-3-staff-register.md` §10.10.
8. **Who owns forced MFA for staff routes?** §3 above now states the sentence as not implemented. The decision is
   whether the identity card gains a field or ops gains a read, and which service enrolls the factor
   (`docs/ops-stage-3-staff-register.md` §10.9).
