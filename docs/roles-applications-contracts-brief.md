# Roles, applications and contracts — the brief

Decided 2026-12-15. This is the design, not the build: nothing in it has been coded, migrated or deployed.
Four calls were made and are recorded in §1; everything after them follows from them.

## 1. The four decisions

| question | answer | what it costs |
| --- | --- | --- |
| What happens to an account when its owner is approved as a host or a provider? | **Grants stack.** The account stays a member — browsing, applying, messaging — and `host` / `provider` are permissions added on top. | Authorisation moves from one column to a capability lookup. Nine services read it, so it is done by a shim (§3), not a sweep. |
| What is a host approved for first? | **The account, once.** Vetting happens on the person; every property still passes the listing moderation queue that already exists. | No per-building approval screen. Admin load tracks hosts, not supply. |
| What must a host submit? | **SA ID number, one ownership-or-authority document, a mobile number.** Plus the four facts needed to route work (§5). | Phone cannot be *verified* today — SMS transport is `console` (§11). It is collected and marked unverified. |
| Where does administration live? | **`ops.accofinder.com`.** Staff's four admin surfaces move into ops; `staff.accofinder.com` redirects; the landlord operations already on ops move to the host portal in a later phase. | ops is temporarily two products. Phase 5 splits them properly. |

## 2. Registration becomes one thing

Today the register page shows three cards — Seeker, Host, Provider — as hidden radios
(`services/account/templates/register.phtml:33-45`), built from `PageController.php:318-324`, validated against
`User::PUBLIC_ROLES` (`services/account/src/Models/User.php:30`), and stored in
`account.users.role TEXT NOT NULL CHECK (…)` (`db/schema.sql:23`). Staff and admin were never registrable: they
come from the seed console and from property-team invites (`User::INVITED_ROLES`).

After the change:

1. `POST /api/register` carries no role. `AuthService::register()` writes `'seeker'` — the column stays NOT NULL,
   and writing a constant is cheaper than a migration on a live cluster.
2. `User::validateRegistration()` loses the role branch (`User.php:175-178`). `PUBLIC_ROLES` becomes a private
   `['seeker']` or disappears; `INVITED_ROLES` stays for invites.
3. `register.phtml` loses `#role-pick`, its toggle handler (`:123-128`) and its fallback (`:167`);
   `shared/ui/accofinder.css:751-765` loses the card rules.
4. Verification lands on the member home — `www.accofinder.com` — for everybody. `ROLE_LANDING`
   (`PageController.php:296-308`) stops deciding the destination at sign-up; §4 decides it instead.
5. The four dead deep-links that send a blocked visitor to `/register?role=landlord`
   (`services/portal/src/core/SessionAuth.js:83`, `services/portal/src/core/App.js:147`,
   `services/notify/src/core/Config.js:170`, `services/provider/src/core/Config.js:176`) repoint to
   `/become-host` and `/become-provider`. This is the whole point: a member who is refused the host desk is now
   sent somewhere that means something, instead of to a form that cannot grant it.

   The hop has to survive a sign-in to be worth anything, so `services/web` hands account the **whole address**
   rather than a path (`Config.hopBack`, used by `loginUrl()` / `registerUrl()`). Account answers a bare
   `?next=/become-host` with a relative `Location:`, which the browser resolves against *its own* host, and
   `account.accofinder.com/become-host` is a 404 — measured on the live site, where an anonymous visit to
   `/applications` already did this.
6. Applying stops being a seeker-only act. `RoleGate.requireVerifiedSeeker()`
   (`services/web/src/middleware/RoleGate.js:52-63`) becomes `requireVerifiedMember()`: the 403 "Your account is a
   landlord account. Applying needs a seeker account." is deleted, along with `User.canApply`'s role clause
   (`services/web/src/models/User.js:53`).

## 3. Capability, and how nine services learn about it without all changing at once

New table, in the schema that already owns identity:

```sql
CREATE TABLE account.role_application (
  id           BIGSERIAL PRIMARY KEY,
  user_id      BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  kind         TEXT   NOT NULL CHECK (kind IN ('host','provider')),
  status       TEXT   NOT NULL CHECK (status IN ('draft','pending','action_required',
                                                'approved','declined','withdrawn','suspended')),
  answers      JSONB  NOT NULL DEFAULT '{}'::jsonb,   -- the form, verbatim, for the audit trail
  document_path TEXT,                                  -- the ownership proof, object-storage key
  decided_by   BIGINT REFERENCES account.users(id),
  decided_at   TIMESTAMPTZ,
  reason       TEXT,                                   -- shown to the applicant on decline / action_required
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, kind)
);
```

One row carries both the application and the grant, exactly as `ops.mandate` carries propose → active → revoke in
one record (`db/schema.sql:2380`). A grant is `status='approved'`; nothing else counts.

The account service computes, for every session it mints, `capabilities: ['host','provider','staff']` from the
approved rows and puts it in the user payload it already returns to every desk. Each desk's gate then reads the
array. Because that payload travels through the existing identity path, the shim is additive: a desk that has not
been updated still reads `role`, and `role` is still maintained — approving a host sets `role='landlord'` when the
account's role is still `'seeker'`, so no un-migrated check can lock anybody out. The reverse never happens: a
grant is never removed by a role write.

`cf_session` is minted only by `services/account`, so capability changes take effect at the next identity read,
which every desk already performs per request.

## 4. Which desk a person lands on, once one person is three things

`ROLE_LANDING` keyed on a single role cannot survive stacking. It becomes a function of what the account has:

- one grant → that desk, as today;
- more than one → the desk used most recently, stored as `account.users.last_desk`, defaulted to the member home;
- none → `www.accofinder.com`.

The shared navbar shows a tab only for a capability the account holds
(`shared/ui/navbar.js:65,70-73` read `user.role`; they read `user.capabilities`). The sign-in handoff keeps
honouring `?next=`, which is already the rule for a refused desk.

### 4.1 The host second factor is asked at the desk's door, not at the account's

This was §4's open question (#44), decided and built as #64. The rule, because a desk that guesses it will guess
differently from the account service:

* **Signing in never asks for a host code.** `/api/login` demands a second factor only where the member turned one on
  for their own account (`account.user_mfa.is_enabled`), which is a preference, not a desk. An account approved to
  host between two sign-ins meets nothing at the sign-in — and answering a step-up must not write that column either.
  `markStepUpVerified()` records `last_verified_at` and the channel the member used, and leaves the switch alone: an
  earlier draft shared `markVerified()` with the login path, which enrolled every host who answered a desk's code in a
  code of their own at each sign-in afterwards.
* **The Host Portal asks, once, at its boundary.** `SessionAuth.requireStepUp()` runs after the desk check on every
  guarded portal page, form and API route, and asks `GET /api/internal/session/step-up` for
  `{required, verified_at, fresh}`. `required` is the `host` grant re-read at that instant; a member with no desk is
  never sent to a code screen.
* **A successful verification is remembered on the session, and on its family.** It is a column
  (`account.sessions.mfa_verified_at`) not a per-member flag, because the fact being remembered is "this sign-in
  proved possession of the factor", which is what a family of rows — the account host's and a desk host's, from one
  sign-in — shares. A handoff-minted row inherits the stamp. Logout, a password reset and a suspension each take the
  answer away by deleting the rows.
* **Sensitive actions ask again within a window.** `?again=1`, and the portal's `sensitiveForm` routes (contract
  revoke, building/floor/bed delete, allocation cancel), require a verification no older than
  `CF_STEP_UP_FRESH_MINUTES` (default 15, floor 60 seconds). Reading the register works on any answer; destroying a
  building does not.
* **Revocation is immediate where it matters.** Withdrawing the `host` grant makes `required` false on the next read,
  so the guarded pages close even though the marker survives on the row. Nothing asks a marker without asking the
  grant first.

The state read is deliberately **not** cached, unlike the identity read beside it: it changes the moment the member
types a code, and a stale copy would either bounce them off the screen they have just passed or hold a guarded page
open after a sign-out. The residual timing gap is the identity cache on the *grant*, measured on the running desks
(§11O): a revoked `host` grant still opened the portal at t+0 s and t+20 s and closed by t+70 s at the shipped
`CF_SESSION_CACHE_MS` of 60 000, and closed at t+0 s with that set to 0. Same bounded delay every other desk decision
already carries — shortening it is a setting, closing it properly is a cross-desk invalidation push, which the
`ops.desk_sync` outbox is already shaped for.

`CF_MFA_REQUIRED_ROLES` is retired by this decision — it was the setting that keyed a code to the legacy word — and
nothing reads it any more. `services/account/.env.sample` no longer lists it.

## 5. Applying to host — the form, and why each field is there

Page: `www.accofinder.com/become-host` (the member is already there). Record: one `role_application(kind='host')`.

| field | why |
| --- | --- |
| Full name as it appears on your ID — prefilled, editable | the admin compares it against the document; a mismatch is the most common reason to decline |
| SA ID number, or passport + nationality | 13 digits, Luhn-checked in the browser so a typo is caught before submission. Never displayed in the admin queue: the reviewer sees length and last two digits. |
| Mobile, with WhatsApp tick | the provider and the guest need one number that reaches you. Marked `unverified` until SMS transport exists (§11). |
| "Are you the owner, or authorised to let?" → owner / family mandate / managing agent | decides which document is acceptable, and it is the question that distinguishes a real host from someone renting a room they do not control |
| One document: title deed, offer to purchase, a municipal rates account in your name, or a signed let mandate | any one of the four establishes the right to let. Single file, PDF/JPG/PNG, 10 MB — the cap and the multer pipeline already proven at `services/ops/src/controllers/DocumentController.js` |
| Where is it? Suburb + city | drives provider matching (`provider_profile.service_areas`) and the listing's geography later |
| What is it? students' residence / back room / whole flat / guest house / estate unit, and roughly how many units | sets expectations for the reviewer and routes the listing to the right taxonomy |
| Which services will you need? (multi-select over the 14 seeded `maintenance.service_category` rows) | this is what makes the contract invitation in §7 useful rather than a blind directory search |
| One or two lines: how will you manage the place yourself, or who will? | the cheapest signal of whether this host will generate staff work |
| Ticks: host terms, POPIA processing notice, declaration the document is genuine | consent is a record, not a checkbox label — stored inside `answers` so the audit trail is the form |

Outcomes, each one emailing through `services/notify`: **approved** (host desk lights up, one welcome mail with
the first-step link), **needs something else** (the reviewer names the missing item, the applicant returns to the
same form), **declined** (a reason is mandatory — the same rule `staff /review/:id` already holds itself to for
rejected listings).

A declined applicant may reapply after 30 days; a suspended grant cannot reapply without staff contact. Rejected
listing ≠ rejected host: §1 put property review in the existing moderation queue, so a host stays approved while
individual listings fail review.

## 6. Applying to provide a service — mostly plumbing, not new schema

`maintenance.provider_profile` already exists with `business_name`, `trades INT[]`, `service_areas TEXT[]`,
`available`, and `verification CHECK ('unverified','pending','verified','suspended')` (`db/schema.sql:1392-1401`).
The approval screen and endpoint already exist (`services/staff/src/core/Router.js:79,111,113`, audited as
`verify_provider` at `db/schema.sql:1515`). What is missing is the front door: today anyone self-declares the
provider role at registration and no one asks them for anything.

So: the `/become-provider` form writes a `provider_profile` row in `verification='pending'` plus a
`role_application(kind='provider')`, and a provider whose grant is not approved cannot reach
`services/provider` (its gate `ProviderAuth.js:57` checks role today, capability after this). Fields: business or
own name, trades, service areas, mobile + WhatsApp, availability, ID number, company registration and tax
reference (both optional — most plumbers in this market are sole traders), public-liability insurance yes/no plus
a document if yes, two references (name + phone), one line on what they actually do.

Approval sets `verification='verified'` **and** the provider grant in the same transaction, so the directory
ranking at `services/provider/src/repositories/DirectoryRepo.js:36` cannot disagree with the gate. Suspension
already hides a provider from the directory; it must now also revoke the grant (§8).

**Built (2026-12-16).** Two services own the two halves — account holds the grant, provider holds the profile —
and there is no shared transaction across them, so the promise above is kept by an outbox rather than by hope:
`ops.desk_sync`, one row per application carrying only what the *last* decision owed
(`db/migrations/2026-12-16-desk-sync.sql`, `services/ops/src/services/DeskSyncService.js`). The intent is written
before the call to account as `pending_decision`, so a lost approval is merely late; the drain reconciles such a row
by asking account what the application's status is *now* rather than pushing a target nobody granted. States are
`pending_decision → owed → synced | failed | void`; a transport failure or a 5xx keeps the row `owed` and spends a
retry (`base × min(attempts, 6)`, ceiling `CF_DESK_SYNC_MAX_ATTEMPTS=12`), a 4xx parks it `failed` with the peer's
own words for the reviewer to read, and a row whose application turns out not to be an approved provider voids
itself. Only five things may leave ops — `business_name`, `trades`, `service_areas`, `description` → `bio`,
`availability` → `available` (`DeskSyncService.PUBLISHED`, checked again from the other side by the provider's
`Validators.publication`) — and the provider's route fills only columns that are still empty, so a member who wrote
their own profile before approval keeps their words and a replay cannot make a second profile row. An ID number, a
mobile, a company registration, a tax reference, an insurance reference or a reference name is not in that payload
and is not copied anywhere ops owns.

Suspension sets `verification='suspended'` and keeps the row, so the history a house later reads is intact while the
directory drops them. Because a revocation can happen on a screen that never spoke to the provider desk, the
directory additionally cross-checks the live grant on every search (`IdentityClient.grants()`, read column-first from
`can_provider` rather than from the legacy `role` mirror), which hides a profile that drifted to `verified` behind a
revoked grant; when account cannot be reached the rows are kept and the page is told
`filters.grants='unavailable'`, because an unreadable peer is not a denial (§9.1). The timer is one
`setInterval` in `services/ops/src/server.js` (`CF_DESK_SYNC_INTERVAL_MS`, `0` switches it off), each row is pushed
inline as part of the reviewer's click so a normal approval publishes without waiting for a sweep, and
`POST /admin/applications/:id/sync` re-arms a parked row for a human who has fixed the cause. The row waits ten
seconds (`DeskSyncRepo.SETTLE_SECONDS`) after being written before the timer may take it: a reviewer's own request
is still pushing it, and without the floor one approval produced two publication events.

## 7. Host → provider: the contract, and the job under it

The chain that exists today is **tenant-initiated**: a resident reports a fault from the mart
(`services/web/src/controllers/IssueController.js:23` → `IssueService.js:153` → `services/provider/src/core/Router.js:103`),
the host approves it, the host assigns a provider, the provider executes, the host confirms, an invoice raises and
the provider is paid out (`services/portal/src/services/MaintenanceService.js:290`,
`services/payments/src/controllers/InternalController.js:79,166`). What the owner wants is the other direction — a
host originating work at a property — and it is blocked by exactly one column: `service_request.tenant_id` is
`NOT NULL` (`db/schema.sql:1419`) and `MaintenanceService.createRequest` refuses a request without a tenant
(`services/provider/src/services/MaintenanceService.js:178`).

**The contract.** Two dead tables already sketch it: `maintenance.landlord_provider` (`db/schema.sql:1406`,
zero references anywhere) is the shortlist, and `ops.mandate` is the proven lifecycle. New table, modelled on the
mandate:

```sql
CREATE TABLE maintenance.contract (
  id                BIGSERIAL PRIMARY KEY,
  landlord_user_id  BIGINT NOT NULL REFERENCES account.users(id),
  provider_user_id  BIGINT NOT NULL REFERENCES account.users(id),
  property_id       BIGINT REFERENCES listings.property(id),  -- NULL = every property this host has
  trades            INT[] NOT NULL DEFAULT '{}',               -- empty = any trade
  rate_note         TEXT,                                      -- agreed terms, in words, snapshotted
  status            TEXT NOT NULL CHECK (status IN ('proposed','active','declined','revoked')),
  scope_note        TEXT,
  proposed_by       BIGINT, decided_by BIGINT,
  proposed_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at        TIMESTAMPTZ,
  valid_from        DATE, valid_to DATE
);
CREATE UNIQUE INDEX contract_one_active
  ON maintenance.contract (landlord_user_id, provider_user_id, COALESCE(property_id, 0))
  WHERE status = 'active';
```

**The flow.** Host opens a property → *Invite a provider*. The picker is a host-facing view over an endpoint that
already answers: the portal calls `GET /internal/providers` today (`services/portal/src/controllers/MaintenanceController.js:44`)
but only shows it inside the assign step of a tenant's fault. Invitations carry trade, property, rate note and the
dates. The provider desk gains one lane — `jobs.ejs` has open/active/done (`services/provider/src/services/JobService.js:44-49`);
"Invitations" is added, accept or decline with a reason. Accepting makes the contract `active`.

**The job under a contract.** `service_request` gains `contract_id BIGINT`, `property_id BIGINT`, and
`source TEXT CHECK (source IN ('tenant_report','host_request','scheduled'))`; `tenant_id` becomes nullable, and a
`CHECK` keeps exactly one of tenant / property meaningful per row. `raised_by` records who filed it. No new state
machine edge is needed: `pending → approved` already has `actor:'landlord'`
(`services/provider/src/models/RequestTransition.js:46`), so the host approving their own job is the same move the
code already permits. `assigned → in_progress → completed → confirmed`, the quote, the invoice and the payout all
stay exactly as they are.

**A job without a contract is still allowed.** The host picks a provider during the invite, and accepting the job
silently opens a `scope_note='single job'` contract. One data shape, one query path, and the host is never told
"sign a contract first" in order to report a burst pipe.

## 8. Administration, on ops

Moves in from `services/staff`: `/review` + `POST /api/review/:id` (listing moderation), `/users` +
`/users/:id` (search, suspend, set-role), `/providers` (the §6 queue), `/audit` (`staff.review_log`,
`staff.user_admin_log`, `staff.events`). They arrive as admin tabs, behind a two-tier check rather than ops's flat
`opsRoles` list (`services/ops/src/core/Config.js:80`), because the admin surfaces need the `requireAdminApi`
strength that `services/staff/src/core/SessionAuth.js:150-164` already implements.

Must be fixed while they move, or the merged console is blind:

- ~~`UserAdminService.ROLES` (`services/staff/src/services/UserAdminService.js:33`) is
  `['landlord','seeker','provider','staff','admin']` — it cannot list or set `manager`, `housekeeper`, `agency`,
  the three roles ops manufactures (`services/ops/src/services/AgencyService.js:120-138`). It becomes the full
  capability vocabulary.~~ **Built:** the service moved to ops and both lists widened —
  `UserAdminService.ROLES` is the eight-word mirror (`seeker, landlord, provider, staff, admin, manager, housekeeper,
  agency`) and `UserAdminService.CAPABILITIES` is the grant vocabulary (`host, provider, staff, admin, ops`), so the
  console sets a desk by grant and shows the mirror beside it rather than choosing a word and hoping a desk follows.
- ops's `/staff` means *this property's team* (`ops.member`, `views/staff.ejs:5`). In the merged desk that tab is
  renamed before it collides with the old desk's name a second time. **Built: it is "Team" in the bar**
  (`shared/ui/navbar.js`, ops `admin` row), and the four administration tabs are `doors.staff` / `doors.admin`, keyed
  on the grant rather than on a desk word.
- `support.ticket` is written from both desks today (`services/portal/src/repositories/SupportRepository.js:38` and
  `services/ops/src/repositories/SupportRepo.js`). The admin queue belongs on ops; the landlord's own tickets stay
  on portal; one table stays one table.
- Suspending or revoking a grant from the admin console must write `role_application.status` *and* fire the desk's
  own gate, or a suspended provider keeps a working desk.

**Built: `/admin/applications` on ops.** The queue is four routes (`services/ops/src/core/Router.js`), one service
(`services/ops/src/services/ApplicationQueueService.js`), one controller, two views, and no SQL against `account.*`:
every read and write goes over HTTP through `IdentityClient` (`applications`, `application`, `applicationDocument`,
`decideApplication`, `userApplications`), and the only table ops queries is `maintenance.service_category`, so trades
and services render as names instead of `#7`. The fourth bullet above holds: ops never touches a grant, it posts a
decision and the identity service pairs it with the desk in one transaction.

Two things that could not be done inside ops alone, and were: `IdentityClient.raw()` (one GET-only binary read on the
HTTP client, so the proof a member uploaded can be streamed to a reviewer without putting `X-Internal-Token` in a page
— `Cache-Control: private, no-store` and `nosniff` travel with it, and the size ceiling is the same 10 MB the member's
form was given), and `applicant.can_host` / `applicant.can_provider` on the account queue payload, which is what lets
the page warn *"this account already holds the desk — declining or suspending closes the portal"* instead of letting a
reviewer believe they are only refusing a request. The account list query also stopped treating an empty `status` as
"everything" once a `kind` filter was present, so the per-desk work-list button opens a work list.

Verified against a shadow instance on `:3299` with an admin session: the work list, the per-desk and per-status
filters, the draft and withdrawn views, a host detail (sealed ID as `•••••••••9086`, capacity, the deed with its size,
three ticked declarations), a provider detail (trades by name, areas, a reference), the document proxy, `404` for a
missing application, `400` for a decline without a reason and for an unknown action (both re-rendered with the typed
sentence), `302` to sign-in for nobody, and one real decision posted end to end — *ask for what is missing* on
application #15, which moved it to "waiting on the member", wrote `decided_by`/`decided_at`/`requested_item`, and was
returned to pending afterwards. The `403` page that paragraph said had never been walked is now answered by the tiered
guard (#65) and pinned in `services/ops/test/user-admin.test.js`: *a landlord with a host desk cannot open the register
at all* and *a staff reviewer may read the register but may not relabel an account*, both rendering `forbidden` with
`httpStatus 403`, plus the API twins answering an error rather than a page.

**Built: the four surfaces moved, and the old staff URLs still answer.** On the ops side that is a two-tier door rather
than ops's flat one — board read (`staff`/`admin`) for the queue, the register, the provider board and the audit trail;
administrator write (`admin`) for a decision, a suspension, a verification, a role or capability change
(`services/ops/src/core/{SessionAuth,Router}.js`, `services/ops/src/{repositories,services}/{ReviewRepo,ListingReviewService,AdminLogRepo,UserAdminService,ProviderBoardService,AuditFeedService}.js`).
On the staff side the routes were not deleted, they were re-answered: `services/staff/src/controllers/MovedController.js`
turns the six old pages and seven old reads into `301` against `CF_OPS`, query string spliced byte for byte from
`originalUrl` (`?status=submitted&q=clare` *is* the work list), with `Cache-Control: no-store` because the URL carries a
staff member's search phrase and a shared browser must not keep it. The seven old **writes** answer `410`
(`moved_to_operations`, `details.moved_to` naming the ops endpoint) instead of redirecting: most clients quietly turn a
`301` into a `GET`, so a reviewer's approve click would read as "nothing happened", and a silent re-point would apply
this desk's rules to a console that no longer takes the action. `services/staff/test/moved-routes.test.js` reads the
controller's own `PAGES/READS/WRITES` lists against the router and against the views, so a fifth admin surface added
without a redirect fails a test rather than breaking a bookmark. Verified on a shadow desk: ten reads `301` with the
query preserved, seven writes `410`, every surviving surface still guarded (`302`/`401`/`403`/`404` as designed), and the
four remaining pages rendering their moved tabs against `CF_OPS`.

The `staff` outbox stayed. `GET /api/events` is still the tail contract (§3.4) that notify and any exporter poll with
`X-Internal-Token`, even though Operations writes the rows now — a machine client's base URL is not something a refactor
changes on its behalf, and the schema is still this service's to own.

Later, and separately: `staff.accofinder.com` returns a 301 to `ops.accofinder.com` at the gateway — that is the host
move, and it is not the same thing as the per-URL redirects above, which ship with this desk's code either way.
And the landlord operations now on ops — bookings, folios, housekeeping board, compliance vault, cash-up, reports
(`services/ops/src/core/Router.js`) — move onto the host portal, which is where a host looks for them.

## 9. Migrating what is already there

`db/seeds` plus the account console have produced real rows, and nobody has ever been vetted.

- Every `role='landlord'` account gets an **approved host grant with `answers.grandfathered=true`** and no
  document. Existing hosts keep working the day this ships. Their first new listing submission is the moment the
  missing ownership document is asked for — a prompt on the existing intake path, not a freeze.
- Every `role='provider'` account gets a provider grant whose status follows its existing
  `provider_profile.verification`: `verified → approved`, `pending → pending`, `unverified → pending` with a mail
  asking for the §6 fields. Turning a live, earning provider into an unapproved one without asking is not
  acceptable, so `unverified` providers keep working for 30 days after the cutover and are paused only by a mail
  they can answer.
- `staff`/`admin` get the staff grant; `manager`, `housekeeper`, `agency` get nothing new — they are property-team
  memberships (`ops.member`, `ops.agency_member`), not platform roles, and that is already the right model.
- `role` is left in place and left correct. Nothing in this brief drops a column on a live database.

## 10. Build order, one deployable phase at a time

Every phase ships alone and is confirmed on the running site before the next one starts. Deploys are serialised
because the estate is one shared B1 core, which measured 94.4% plan CPU on 2026-12-15 while two publishes overlapped.

| phase | what ships | apps touched | risk |
| --- | --- | --- | --- |
| 1 | `role_application` table; role removed from register; `'seeker'` written; capabilities in the session payload; the four `?role=` links repointed | `acco-account-588`, `www`, portal, provider | account is the **only Docker/ACR app** (`accoacr588`, `acrUseManagedIdentityCreds=False`) — the one deploy that can go wrong slowly |
| 2 | `/become-host` form, document upload, ops approval queue, the three outcome mails | `www`, `acco-ops-588`, notify | new upload surface = a path to storage; reuses the ops multer limit |
| 3 | `/become-provider`, `pending` wiring, host-facing provider picker | `www`, provider, `acco-ops-588` | touches a live desk with earning providers on it |
| 4 | `maintenance.contract`, host-raised jobs, provider "Invitations" lane | provider, portal, `www` | the `tenant_id` nullability migration; money paths must not move in the same phase |
| 5 | staff's admin surfaces into ops, `staff.accofinder.com` → 301, `RoleGate` relaxed for real, gates switched from `role` to capabilities | ops, staff, all desks | the widest blast radius; deliberately last, once 1-4 are boring |

## 11. What this design cannot fully honour today

Three dependencies that are not code, and each one weakens a promise above:

1. **No SMS.** `CF_SMS_TRANSPORT=console`, so the "we verified your mobile" claim a host vetting depends on is
   unbackable. Numbers are collected and labelled unverified.
2. **Mail reputation is still Gmail's.** Brevo signs as `debokoanej@gmail.com` until the DKIM values are published,
   so an approval or decline can land in spam — for the §5 outcome mails that is the whole experience.
3. **The live database has no content.** `GET /api/listings` answers `total: 0`
   (`docs/test-urls.md` §6), so contracts and jobs can only be exercised against fixtures until `db/seeds` are
   loaded through `tools/db-apply.js --allow-remote`.

A fourth is code we deliberately did not widen in this pass. `IdentityClient.capabilities()` — duplicated in every
desk on purpose, plus `User::capabilities()` on account — still derives its answer from the legacy `account.users.role`
mirror, which `RoleApplicationService::revoke()` leaves alone when the member still holds the other desk. So a member
who hosts *and* provides, whose provider grant is revoked, can still read as `provider` to a desk gate for as long as
that mirror says so. The directory does not depend on it any more (§6 reads `can_provider` column-first), and neither
does the search's hide-or-show decision; the landing choice on `/become-*` links and the desk gates do. Fixing it means
one pass over nine identity clients, which belongs with §8's move of the admin surfaces rather than inside the
publication work.

## 12. How we will know each phase worked

Not by a test suite. By the running site: register an account with no role question and land on the member home;
try to open the host portal and be sent to `/become-host`; submit it with a real document; approve it as staff on
ops; watch the host tab appear in the bar without signing out; apply for a listing *as that host* to prove the
grant stacked rather than replaced; invite a provider to a property, accept it from the provider desk, raise a job
with no tenant in sight, confirm it, and read the invoice and payout that follow.

§6 is the one phase that also carries a suite, because its failure modes are timings rather than screens:
`services/ops/test/desk-sync.test.js` drives `DeskSyncService` and the decision controller against a fake outbox,
fake provider desk and fake identity service — outage, refusal, ceiling, void, replay, non-admin, re-entrant drain —
and `services/provider/test/provider-publication.test.js` covers the seeding, the five-field allowlist and the
grant cross-check. The running desks are still the proof of the whole chain: on 2026-12-16 a fresh member registered,
applied, was approved, appeared in a trade-filtered directory search, was suspended and disappeared again, with one
profile row and one publication event per decision.
