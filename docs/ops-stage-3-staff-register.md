# Stage 3 · the staff register and the permission tokens

**A report.** §1–§7 were written as the plan on 2026-12-20 at 23:14 local, `HEAD` at `97012be`, every number read out
of the tree with the file and line beside it. The build landed against that plan on 2026-12-21, and §8 is what the
running console said: both suites re-taken, the register verifier's own output, and one seat driven end to end through
two instances of the same code that differ by a single setting. Three places where the plan's prose and the built thing
disagree are named in §8 rather than quietly rewritten — §6's spelling of the shadow log line, §5's `money` row, and
the standing tier that still answers inside three desks (§8.8, and the owner decision §10.10). §8.10 is the last deliverable:
what the run changed in `docs/ops-console-brief.md`, edit by edit, with the measurement each one rests on.

**Standing constraint, unchanged from the Stage 1 approval (§6 and §8) and re-affirmed for Stage 2 and this stage.**
Local implementation and testing only: no production migration, no real base account, no Azure app settings, no reading
of production credentials, no push, no deploy, no customer mail. Nothing in §8 is committed as it is written, and the
two consoles it names are `CF_PORT` shadow instances, not the user's running services.

**One constraint this stage inherits that the previous two did not have to state.** The tree is being written by
something other than this session — see `docs/ops-stage-2-approvals-inbox.md` §intro, measured 23:14: eleven unpushed
commits, four of them made while Stage 2d was being written, plus an untracked lease-signing desk (`src/core/PdfDesk.js`
written 23:12, `db/migrations/2026-12-20-lease-signing.sql` 23:04, `db/schema.sql` and `services/ops/package.json`
modified in the same window). Two consequences are planned for rather than discovered: **`db/schema.sql` is a shared
file**, so this stage mirrors its objects last and re-verifies the mirror after every later step; and every count in §8
is re-taken at proof time rather than quoted from here.

---

## 1. What was asked for

`docs/ops-console-brief.md` §3, verbatim:

> Add `ops.staff_account`: user id, full name, work email, title, department, reports-to, start date, end date,
> status `invited | active | paused | ended`, and a permission array. Invited by the base account; the invitee sets
> their own password through the account service (ops still mints no session — `cf_session` comes only from
> `services/account`, validated in `IdentityClient`, and that stays); MFA enrolment is forced before any staff route
> opens.

§3.1, verbatim:

> Tokens with two tiers, `.read` and `.act`: `people`, `members`, `applications`, `listings`, `providers`,
> `agencies`, `money`, `support`, `content`, `health`, `audit`. Four actions are `owner`-only regardless of token:
> change a role or grant, release a payout, erase or delete a person's data, and revoke another staff account.

> The token array is stored in **`ops.staff_account`, not in `account.users`**, and that placement buys something for
> free. … Employment permissions read from ops's own schema on every request, so withdrawing a tab takes effect on the
> next click.

§3.2, verbatim:

> Set `ended` + end date; revoke sessions immediately (mind the 60-second identity cache …); reassign their open
> tickets and claimed inbox items. The row and their audit history are kept forever.

and §6's Stage 2 proof line:

> *Proof:* an invited Moderator signs in, sees the desk tabs her tokens allow, gets a named refusal on
> `/admin/users`, and her audit row names her — not the owner.

Two things bound everything below. `Grants.js` "is not replaced. It answers a **standing** question … and it keeps
doing exactly that" (§3.1), so the tokens are a **second axis, not a new door**. And the base-account rule from the
approval, §3: "Do not allow another employee or administrator to promote themselves into the permanent base account
role."

---

## 2. What was measured first

### 2.1 The register has never had a writer

`grep -rn "staff_account" services/ops/src` returns two files — `src/services/InboxService.js` and
`src/repositories/PendingItemRepo.js` — and the first of those holds the estate's only query against the table
(`InboxService.js:384`):

```sql
SELECT id, full_name FROM ops.staff_account WHERE user_id = $1 AND status <> 'ended'
```

used solely to name a claim's holder. `PendingItemRepo.js:197` says so in a comment: *"no console screen writes that
register yet."* So `ops.staff_account` is a table that is read and never written: nobody can be invited, permissioned,
paused, or ended. The brief calls Stage 2 half-shipped; the measured truth is sharper — its write path has never
existed, which is why the inbox's §5.5 "a person ends, the claim should still say who it was" workaround is standing.

### 2.2 The DDL promises a validator that does not exist

`db/schema.sql:2771-2774`, above the table:

> `permissions` is the authority a desk checks and `role_bundle` only records what a person was hired to do before an
> operator edited the list — the words are validated in **StaffAccountService**, matching
> `account.user_mfa.required_for_roles`, which is also an unchecked TEXT[].

There is no `StaffAccountService.js` in `src/services` (the directory has eighteen files, listed; none is it), and
`grep -rn "StaffAccount" src test tools` returns nothing. And `permissions TEXT[] NOT NULL DEFAULT '{}'`
(`schema.sql:2787`) carries **no CHECK**, so today any string is a token. That comment is this stage's own Stage 1
output, and it is being reported as a defect rather than quietly rewritten: the sentence describes the stage this
document plans. `role_bundle`, by contrast, *is* constrained (`IN ('moderator','support','accounts')`, :2786), and
deliberately has no `owner` value — "owner authority is `account.users.is_system` and nothing else" (:2770).

### 2.3 Identity cannot mint a platform seat, and that decides the invite design

- `services/account/src/Models/User.php:21` — `public const INVITED_ROLES = ['manager', 'housekeeper', 'agency'];`
  The internal create path validates against it (`AuthService.php:207`), so `POST /api/internal/users` **cannot
  create a `staff` or `admin` account**.
- `User.php:152-173` — `capabilities()`: role `staff` → `[staff]`; role `admin` → `[staff, admin]`;
  `manager|housekeeper|agency` → `[ops]`. So a platform seat's authority today is one word in `account.users.role`.
- `/api/internal/users` is reachable by *any* service holding `CF_INTERNAL_SECRET` (`InternalController.php:473-486`,
  a `hash_equals` against one shared secret).

Widening `INVITED_ROLES` to include `staff` would therefore let every service in the estate mint platform staff with
one leaked secret, which is the opposite of what a register is for. The design in §3 follows from that: **the register
attaches accounts, it does not create them.**

### 2.4 The payload a door sees is seven fields, and `is_system` is not one of them

`IdentityClient.js:98-109` — `sessionUser()` returns `id, email, full_name, role, is_verified, is_suspended,
capabilities`. Nothing else. (`can_host`, `can_provider`, `is_system` exist on `staffRecord()` :329-351, the directory
shape, not the door shape.) So the gate **cannot** exempt the base account by reading a flag off the session card;
whatever the rule is, it has to work without knowing who is permanent. §6's rule does exactly that.

### 2.5 The 60-second cache is real, and one of the invalidations is half-done

`IdentityClient.js:41` `ttlMs = config.sessionCacheMs` → `Config.js:64` `CF_SESSION_CACHE_MS` default 60000, max 512
entries. `forget()` :140-146 drops `u:<id>` and `s:<token>` — but every write path calls it as
`this.forget(null, user.id)` (:400, :463, :592), i.e. **token is null, so only the card is dropped and the caller's
own session entry survives**. Combined with `AuthService.php:1989-2008` `adminSetRole` writing the mirror with no
session drop at all, a role change can take up to a minute to bite. Suspend *does* drop sessions
(`AuthService.php:1978-1981`); unverify deliberately does not (:2013-2015).

The brief's claim in §3.1 — tokens in ops's own schema "take effect on the next click" — is the reason the gate reads
`ops.staff_account` itself, un-cached, rather than folding tokens into the identity card. §6 makes that measurable
rather than asserted.

### 2.6 The blast radius, counted

`grep -c` over `src/core/Router.js` call sites, doors per route: `pageGuard` 35 · `scopedWrite` 17 · `scopedPage` 13 ·
`boardPage` 15 · `boardApi` 12 · `apiReadGuard` 4 · `adminPage` 5 · `adminApi` 3.

The surprise is that three `/admin/` desks are **not** behind the board door: `/admin/applications` (:188-197),
`/admin/agencies` (:178-182) and `/support` (:271-281) sit on the flat `pageGuard()`, whose `ops` vocabulary is
`['host','ops','staff','admin']` (`Config.js:167`) — so an agency manager with the `ops` token reaches
`/admin/applications` today. That is a pre-existing hole, not this stage's to widen, and §8 gives it its own proof
line because a per-desk gate is exactly what closes it.

### 2.7 The estate's invite shape, to copy rather than re-invent

`ops.member.token TEXT UNIQUE` is **plaintext, not hashed** (`schema.sql:2430`); generated as
`crypto.randomBytes(24).toString('hex')` (48 hex) at `MembershipService.js:270`, `AgencyService.js:80,224`; looked up
by `OrgRepo.memberByToken` :67-75 `WHERE m.token = $1 AND m.status = 'invited'`; consumed by nulling the token
(`OrgRepo.activate` :96-104), which is what makes it single-use; route-gated by a 48-hex regex (`Router.js:264-265`)
and served one generic 404 view for unknown, used and revoked alike (`InviteController.js:22-24`,
`invite_invalid.ejs:7-8`); the access log redacts the credential to six characters (`App.js:111-115`, tested
`test/access-log.test.js:37-39`). **No invite anywhere has an expiry** — invalidation is only token-nulling — and
**no invite path sends mail**: `StaffController.js:8-11` states the link is shown in the page "because the mail engine
is a shared service… the link is the source of truth". `NotifyClient` exists and swallows its own failure by design
(`:11-12`, `#failed` :58-63) but is wired only to decision notices.

This stage copies all of it, with one deliberate departure: a platform seat gets an **expiry**, because a stale
landlord-manager invite opens a building team and a stale staff invite opens the back office. §10 records that as a
decision rather than a detail.

### 2.8 The audit and view conventions to match

`AdminLogRepo.record` :20-27 → `INSERT INTO staff.user_admin_log (admin_id, target_id, action, detail, ok, at)`,
`detail` sliced to 2000, table DDL `schema.sql:1763-1774` with **no CHECK on `action`** (unlike
`review_log.decision`, :1746). Action words in use: bare verb (`suspend`, `verify`), `un`-prefix for the reversal,
`set_<thing>`, and `<surface>_<state>` for cross-desk effects (`ProviderBoardService.js:272`).
`AuditFeedService.js:45` holds `static ACTIONS` — the one enumeration, used for *filtering*; an unknown action still
renders (a chip, `admin-audit.ejs:177`), so new words are safe but should be added to that list to be filterable.
**Do not copy `ProviderBoardService.js:351-356`**, which duplicates the audit INSERT and bypasses the repo.
View conventions: `cf-card cf-ops-section`, `cf-table-wrap > table.cf-table`, `cf-chip`, `cf-status`,
`cf-btn cf-btn-sm|primary|success|danger`, `cf-form cf-form-inline`, `fmt.*` from `core/ViewHelpers.js`
(`dateTime`, `ago`, `count`, `truncate`, `qs`, `initials`, `statusClass`), 303 redirects carrying `notice` plus the
surviving filters (`UserAdminController.js:97-102`), refusal re-renders with `error` for `HttpError` under 500
(:105-108). CSRF is same-origin-redirect only (`App.js:131-146`) — there is no token field anywhere in the console.
Tests: `test/` holds ten files, 224 cases as measured by `npm test`; the house fake-DB shape is
`test/inbox.test.js:71-90` (table-keyed answers), and for a register whose assertions are mostly audit rows the closer
fixture is `test/user-admin.test.js:111-122`.

---

## 3. The obstacle, and the shape that gets around it

`ops.staff_account.user_id` is `NOT NULL REFERENCES account.users(id)` (`schema.sql:2779`) and identity will not mint
a platform role (§2.3). So an invitation to a person who has no AccoFinder account cannot become a register row, and
cannot become an account either.

Three shapes were available:

1. **Widen `INVITED_ROLES` with `staff`** and mint on accept — rejected: §2.3. One shared internal secret would then
   be able to create back-office staff from any service.
2. **A new internal endpoint that mints platform seats**, guarded by a second secret like Stage 1's
   `system-account` bootstrap — rejected for this stage: it adds a credential the owner has to supply and hold, it
   widens the identity surface the approval told me to leave alone, and nothing in the requirement needs it. It stays
   available as its own stage if onboarding new-hires-without-accounts turns out to be the common case.
3. **The invite carries no account; the accept attaches one.** A pending invite records the work mailbox, the seat,
   and the tokens; when a signed-in account accepts it, the register row is created for *that* id. A person with no
   account is sent to normal registration first, and the invite waits.

Shape 3 is the one built. It puts no new minting authority anywhere, keeps `cf_session` entirely in
`services/account` as §1 requires, and it is honest about the cost: joining AccoFinder's team is two steps for someone
who has never signed up. The register page says so on the invite row — *"waiting: no account holds this mailbox"* —
rather than leaving an invite that appears to do nothing.

---

## 4. The table

New `ops.staff_invite`, and **no change to `ops.staff_account`** — its columns already carry everything §1 asks for.

```sql
CREATE TABLE IF NOT EXISTS ops.staff_invite (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  work_email    TEXT   NOT NULL,                 -- matched to an account on accept, never taken from the visitor
  full_name     TEXT   NOT NULL,
  title         TEXT   NOT NULL DEFAULT '',
  department    TEXT   NOT NULL DEFAULT '',
  role_bundle   TEXT   NOT NULL DEFAULT 'support'
                CHECK (role_bundle IN ('moderator','support','accounts')),
  permissions   TEXT[] NOT NULL DEFAULT '{}',    -- validated in code (§5); the DDL stays word-agnostic on purpose
  token         TEXT   NOT NULL,                 -- plaintext, as ops.member.token and ops.agency.token are
  invited_by    BIGINT,                          -- ops.staff_account.id when the inviter is in the register,
  invited_name  TEXT   NOT NULL DEFAULT '',      -- … and their name either way, as pending_item does for claims
  expires_at    TIMESTAMPTZ NOT NULL,
  state         TEXT   NOT NULL DEFAULT 'pending'
                CHECK (state IN ('pending','accepted','cancelled','expired')),
  accepted_user_id BIGINT,                       -- no FK: the account may be suspended or, someday, erased
  accepted_at   TIMESTAMPTZ,
  cancel_reason TEXT   NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (token)
);
CREATE UNIQUE INDEX IF NOT EXISTS staff_invite_live_email
  ON ops.staff_invite (lower(work_email)) WHERE state = 'pending';
CREATE INDEX IF NOT EXISTS staff_invite_expiry ON ops.staff_invite (expires_at) WHERE state = 'pending';
GRANT SELECT, INSERT, UPDATE, DELETE ON ops.staff_invite TO acco_service;
-- plus its sequence, for the same reason the inbox migration re-grants: GRANT … ON ALL TABLES only covers
-- what exists at the moment it runs.
```

Decisions inside it, each one the same argument already made in the estate: no foreign key on `accepted_user_id`
(`account` is a peer; ops must not be able to break a person's row by holding a lock on theirs —
`docs/ops-stage-2-approvals-inbox.md` §3); the mailbox index is on `lower(work_email)` and partial on `pending`,
because two live invites for one mailbox is the bug and a cancelled one must not block a re-invite (the same folding
`staff_account_work_email_live` :2802 carries); `invited_by` + `invited_name` denormalised because the inviter may
themselves be gone; `expired` is a *state*, not a deleted row, because "who was invited to what, and did they ever
arrive" is the question the register exists to answer. Rollback drops the two indexes and the table; there is nothing
to protect, since a half-built register is one command from being empty.

---

## 5. The vocabulary, and what each token governs

One file — `src/core/staffDesks.js` — is the single spelling, for the reason `inboxSources.js` was written: two copies
of a desk's route list drift, and the drift is invisible until a reviewer is refused by a tab they can see.

| token | the routes it governs, as mounted today | state of that desk |
|---|---|---|
| `people` | `/admin/users` + its five writes (:203-209), `/api/admin/users*` (:210-216) | exists |
| `applications` | `/admin/applications` index/show/document/decide/sync (:188-197) | exists, on the **flat** door (§2.6) — and the desk refuses again inside itself (§8.8) |
| `listings` | `/admin/review`, `/admin/review/:id`, the decide POST (:231-233) | exists |
| `providers` | `/admin/providers`, detail, verify (:221-223) | exists |
| `agencies` | `/admin/agencies` and its four writes, `/agencies/statements*` (:167-168, :178-182) | exists, flat door — §8.8 |
| `support` | `/support` and its nine writes (:271-281) | exists, flat door — §8.8 |
| `money` | `POST /agencies/statements/raise` (:183) and the payout batch when Stage 4 builds it | thin today: one POST-only, property-scoped route (§8.8) |
| `audit` | `/admin/audit`, `/api/admin/audit` (:241-242) | exists |
| `inbox` | `/admin/inbox` and its five actions (:251-256) | exists — **not in the brief's list**, which predates the desk (§10.4) |
| `members` | the host/agency team surfaces (`/staff` :116-118, `/agencies/staff*` :160-161) — *property team, not platform* | exists, but §3 warns these are a different population |
| `content` | no platform route yet | reserved |
| `health` | no platform route yet (brief Stage 7) | reserved |

Each desk takes `.read` and `.act`, so twenty-four words plus the two implied by `inbox`. Four verbs stay
owner-only *regardless of tokens*, exactly as §3.1 lists them: change a role or grant (`/admin/users/:id/set-role`,
and the register's own grant writes), release a payout, erase or delete a person's data, and **revoke another staff
account** — that last one is why an administrator who holds `people.act` still cannot end the register's own rows
without the owner tier, and it is the rule that keeps §3 of the approval ("no employee can promote themselves")
standing as an absence rather than a check that could be forgotten.

One word in the table is a decision rather than a fact: `/admin/inbox/recount` is declared `want: 'read'`
(`staffDesks.js:105`) although it is a POST. It writes no decision — it re-reads six desks into this host's own cache —
and Stage 2 §5.4 already records what it costs to leave a read-only seat staring at a button the door refuses. §8.4
measures the consequence: a seat holding `inbox.read` and no `.act` word at all may still run the recount.

Validation lives where the DDL comment promised it: `staffDesks.js` exports `isKnownToken()`, `BUNDLES` (the three
`role_bundle` values → their default token sets, from §3.1's table), and `tokensFor(row)`. The service refuses an
unknown word with a message naming it, so a typo becomes a red line on the page instead of a silently empty door.

---

## 6. The gate

The rule, in one sentence: **a seat row decides its desks; the absence of one leaves the standing answer alone.**

```
seatAccess(user, desk, want, config):
  tier   = Grants.board(user, config) or Grants.administrator(user, config)   // unchanged, still the first word
  if tier is owner-tier (Grants.administrator) → allow, and never consult the register
  seat   = register row for user.id where status <> 'ended'                   // fresh read, ops' own schema
  if no seat   → allow (that is a landlord, an agency manager, or an account predating the register)
  else         → the seat's tokens decide this desk, and status 'paused' decides none
```

Two properties are the whole point, and both are testable rather than arguable:

- **The base account cannot be locked out by this change**, because it has no register row (and per §2.4 the door
  could not tell if it had one). Owner-tier accounts as a class are exempt — `Grants.administrator` answers before the
  register is consulted — which keeps "revoke another staff account" an owner act instead of a token one.
- **Revocation is immediate, and provably so**: the seat read is ops's own schema, per request, with no cache
  (`CF_STAFF_SEAT_TTL_MS`, default `0`). Setting a seat to `paused`, or clearing one token, changes the next click —
  while the 60-second identity card (§2.5) demonstrably has not expired, which is the comparison that makes the
  brief's §3.1 claim a measurement instead of a sentence.

Rollout is three-valued, because fifteen board routes and twelve API routes change their answer if this lands at
full strength: `CF_STAFF_GATE=off` (the build's default, so applying the migration changes nothing), `shadow`
(every door computes the seat answer, logs a refusal line naming user, desk and token, and lets the request through),
`enforce`. A local run in `shadow` is what produces the list in §8.3, and that list — who would have been refused, on
what, when — is the artefact the owner reads before turning it on for real.

Two spellings the plan got wrong and §8 corrects from the run. The line is `staff_gate shadow refuse …`, not
`staff_gate_would_refuse`: by the time it is written the request has *not* been refused, and a log that says
"would" to a reader who cannot tell whether the door is open is a worse artefact than one that names its own mode
(`SessionAuth.js:185`). And the second property above is no longer a claim: §8.6 is the run that measures it, with the
identity call counter on both sides of the pause.

Insertion point: `core/SessionAuth.js`, in the four door bodies after the tier test — as built the bodies are
`requireOpsPage()` :193, `requireOpsApi()` :222, `requireBoardPage()` :252, `requireBoardApi()` :278, and each makes
its one call to `#deskGate()` (:210, :233, :265, :289 for the four; the body itself is :169). The gate is *not* wired
into `requireAdminPage()` :309 or `requireAdminApi()` :336, which §3.1's owner-only verbs already settle at the owner
tier, nor into the scoped property doors. Not in `Grants.js`, which §1 requires to keep answering only the standing
question, and not in a view, because a hidden tab is not a refused route. The register service is passed to
`SessionAuth`'s constructor as an optional collaborator (`:25`, `useStaffRegister()` :39), so the existing tests that
build it without one keep passing unchanged.

---

## 7. The desk

**Read.** `GET /admin/staff` and `GET /admin/staff/:id` behind `boardPage()`; `GET /api/admin/staff` behind
`boardApi()`. Three panels: the live register (name, title, department, bundle, status, the tokens as chips, last
audit action), the pending invites (with the token's link, its expiry, and the waiting-for-an-account line), and the
`ended` list, which is never empty by design.

**Write**, all `adminPage()`-or-stricter, all CSRF'd by the same door, all logging one `staff.user_admin_log` row
through `AdminLogRepo` — never the duplicate INSERT §2.8 warns about:

| action | route | door | audit `action` word |
|---|---|---|---|
| invite | `POST /admin/staff/invite` | `adminPage()` | `staff_invite` |
| cancel an invite | `POST /admin/staff/invite/:id([0-9]+)/cancel` | `adminPage()` | `staff_invite_cancel` |
| change the tokens on a seat | `POST /admin/staff/:id([0-9]+)/tokens` | `adminPage()` | `set_permissions` |
| pause a seat | `POST /admin/staff/:id([0-9]+)/pause` | `adminPage()` | `staff_pause` |
| resume a seat | `POST /admin/staff/:id([0-9]+)/resume` | `adminPage()` | `staff_resume` |
| end a seat | `POST /admin/staff/:id([0-9]+)/end` | `adminPage()` | `staff_end` |
| accept an invite | `GET`/`POST /staff-invite/:token([0-9a-fA-F]{48})` | public + `formCsrf()`, like `/invite/:token` | `staff_accept` |

Two corrections made while building, both of which the first draft of this table got wrong:

*pause and resume are separate paths, not one `/status` route.* `staffDesks.js`'s `OWNER_ONLY` refuses by **path**,
before any handler runs, and one path cannot be owner-only for the widening half while staying `people.act` for the
narrowing half. A single `/status` accepting a `status` field would push the tier question into the controller —
which is the exact shape §5 exists to prevent, and it would make the register page unable to say which control it is
hiding and why. The service already had `pause()` and `resume()` as two methods with two tiers.

*the accept link is `/staff-invite/:token`, not `/staff/invite/:token`.* The shorter form sits under `/staff`, which
`core/Router.js:116-117` already mounts for a landlord's property team behind `scopedWrite()`, and `/staff/invite`
is that surface's POST. Two different populations answering to one path family is how an accept page ends up behind
a property scope it cannot have (the invitee has no property, and often no seat). `/invite/:token` is likewise taken
by the member desk. `staff-invite` is the third word, and it matches `ops.staff_invite` and the link the service
returns.

`set_permissions` reuses the estate's `set_<thing>` shape, so the audit filter already knows the pattern. The four
owner-only verbs in §5 are *not* offered as controls to a non-owner: the page renders the reason ("renewing a grant
is an owner action"), because a control that posts and comes back refused teaches nobody anything.

**Offboarding**, against §3.2's three promises: `staff_end` sets `status='ended'`, `end_date`, `ended_reason` and
keeps the row forever; the door consequence is immediate via the seat read, while *sessions* are the identity's
business and the page says which of the two the operator is asking for — a separate `suspend the account` checkbox
reaches `identity.admin(...,'suspend')`, which really does drop sessions (`AuthService.php:1978-1981`); and their
claimed inbox items are released in the same transaction by clearing `ops.pending_item` claims for that holder, with
the count named in the redirect notice, so "you ended the only person holding nine items" cannot be a surprise.

**Navigation.** One entry in each of the two `ops.doors` arrays in `shared/ui/navbar.js`, beside the inbox — and with
§5.4 of the Stage 2 report's limitation now on the record: at ≤1280px the shared bar hides pill labels and ops pills
fall back to one generic glyph, so a third admin tab makes that worse before the glyph work fixes it.

---

## 8. What the run said

Everything below is pasted from a capture, not retyped from memory. The captures live in
`.scratch/stage3-live-2026-12-21/` — the drivers (`drive*.mjs`), their transcripts (`transcript-*.txt`), the verifier
output (`verifier-report.txt`), the SQL that breaks the verifier's own checks (`break-*.sql/.txt`), and the row reads
(`audit-full.txt`, `null-target.txt`). Scratch is not the tree, so each claim a future decision rests on is repeated
here with the file it came from.

Nothing opened a socket outside loopback. The two consoles were `CF_PORT` shadow instances — `:3911` with
`CF_STAFF_GATE=shadow`, `:3312` with `enforce`, both from the same working tree — started beside the user's running
`:3700` (ops), `:8000` (account) and `:3311` (provider) rather than instead of them, and stopped when the evidence was
captured. Nothing is committed.

### 8.1 The suites, re-taken at proof time

| command | answer, as the run printed it |
|---|---|
| `services/ops $ npm test` | `tests 273 · pass 273 · fail 0`, `duration_ms 11962`, exit 0 → `final-ops-test.txt` |
| `services/ops $ npm test`, re-taken after the two comment-only edits | `tests 273 · pass 273 · fail 0`, exit 0, twice more: `duration_ms 4494` → `final-ops-test-2.txt` (after `admin-staff.ejs`), `duration_ms 2790` → `final-ops-test-3.txt` (after `staffDesks.js`) |
| `services/ops $ node --test test/staff-register.test.js` | `tests 49 · pass 49 · fail 0` |
| `services/ops $ npm run check` | exit 0, again on the same tree as `final-ops-test-3.txt` |
| `services/account $ php -d extension_dir=… tests/run.php` | `63 passed, 0 failed in 400.3 s (database accofinder_authtest, 3405 queries)`, exit 0 → `final-account-suite.txt` |
| `grep -c "Deprecated:"` on that log | `0` |
| `$ node tools/verify-staff-register.mjs`, re-taken last | exit 0, the same `seats rows=1 · invites rows=4 · audit rows=19 · register_rows=17 · refused=2` as §8.2 → `verifier-final.txt` |

273 = 224 + 49. The baseline §8 promised not to disturb is exactly the difference, and the new file is named on its own
line so a reader can run it alone — `node --test test/` fails on this box with a `MODULE_NOT_FOUND` that says nothing
about the code, which is why the plan's `npm test` shape is the one used. Three later runs matter for one reason: the
last two edits this report made were **comments and prose only** (`admin-staff.ejs`'s two false anchors, §8.8's
correction of the `resend|unlock|throttle` note in `staffDesks.js`), and a report that claims a suite passed should know
whether the tree it describes still does.

The account suite is the number Stage 2d recorded: 63 passed, 0 failed. That is the check §8 asked for, and it moved
not at all. Nothing in this stage reaches PHP — no file under `services/account` is modified in `git status` — and the
suite confirms it rather than being told to.

### 8.2 The verifier, and the two rules it got wrong about its own subject

`node tools/verify-staff-register.mjs` → exit 0. Verbatim, except that the tool's two explanatory paragraphs — the one
printed under its `note`, and the one under the standing-tier block — are not repeated here; §8.5 and §8.8 work
through what each of them is for.

```
[register] services/ops/.env · accofinder @ 127.0.0.1:5433 as acco_service
mode       CF_STAFF_GATE=off · CF_STAFF_SEAT_TTL_MS=0 · CF_STAFF_INVITE_DAYS=30   (read through core/Config.js, so these are what the desk answers with)
             off      the register is a directory and opens nothing — the shipped default
             shadow   a refusal is logged and the request runs, which is how the set above gets measured
             enforce  a board-tier account needs a word on its seat row for each platform desk
vocab      12 tokens · 24 words · 3 bundles (moderator, support, accounts)
             no route consults: members [scoped], content [none], health [none]

— seats — rows=1 · active=0 · paused=0 · invited=0 · ended=1 · reachable=0 · last_write=Mon Dec 21 2026 00:00:00 GMT+0200 (South Africa Standard Time)
  ok   one seat per account
  ok   no two live seats share a mailbox
  ok   ended ⇔ stamped with a reason
  ok   an ended seat holds no tokens
  ok   every word is in the vocabulary
  ok   the permanent account holds no seat
  ok   an active seat that opens nothing

— invites — rows=4 · pending=0 · open=0 · accepted=1 · expired=0 · cancelled=3
  ok   a live offer carries a 48-hex credential
  ok   a spent offer holds no credential that still looks live
  ok   an offer marked expired is actually past its deadline
  ok   a deadline that passed is inert whatever the row says
  ok   every offered word is in the vocabulary
  ok   an open offer is not past its deadline
  ok   an open offer does not duplicate a live seat

— audit — rows=19 · register_rows=17 · latest=Mon Dec 21 2026 00:00:00 GMT+0200 (South Africa Standard Time)
  ok   a null target is only ever an invitation
  ok   a register row says what it touched
  note who has been refused lately                  {"rows":17,"refused":2,"latest":"2026-12-21T04:44:37.832Z"}

— standing tier with no seat row — 3
       #2 admin@accofinder.test · role admin · verified true
       #17 admin@accofinder.local · role admin · verified true
       #18 staff@accofinder.local · role staff · verified true

[register] no violations in accofinder. 1 note(s) printed above.
```

`rows=1` in the seats block is §2.1's finding closed: the table had never had a writer, and this run's seat is the
first and only row in the estate's history. `the permanent account holds no seat` is §6's lock-out exemption checked
against data rather than against the prose.

Two of its own rules were wrong, and the run is what said so.

**The mode line read the environment instead of the code.** The first draft printed
`CF_STAFF_GATE=${env.CF_STAFF_GATE || 'off'}` and `CF_STAFF_INVITE_DAYS=${env.CF_STAFF_INVITE_DAYS || '7'}`. The
default in `Config.js:153` is **30**, not 7, and clamped `1…365`; and an invalid mode falls back to `off` inside the
running desk while the tool would have printed the invalid word as typed. A verifier may print a wrong count, which is
a finding; it may not print a wrong *rule*, which is the thing the run was for. It now constructs `new Config()` and
prints what the door answers with — the first line above is that reading, and it is the reason the shipped default is
visible in the report rather than asserted in §6.

**The credential check assumed the estate's consume-by-nulling shape.** `staff_invite.token` is
`TEXT NOT NULL UNIQUE` (`db/migrations/2026-12-20-staff-register.sql:71`, `:82`), so the accept step cannot null it
the way `ops.member.token` is nulled: it rewrites the credential to `accepted-<id>`, cancel writes `cancelled-<id>`,
and `markExpired` changes the state column only. The single predicate "a token is 48 hex characters" therefore FAILED
on the two rows it existed to bless:

```
FAIL a token is 48 hex characters — 2 row(s)        ← cancelled-39, accepted-40
```

It became four predicates, each a claim that can actually be false: a live offer holds 48 hex; a spent offer holds
nothing that still looks live; a row marked `expired` is past its deadline; and a deadline that passed is inert
whatever the row says — printed as a note, because the accept guard is `expires_at > now()`, not the state column.

Then each one was broken on purpose, as `acco_service`, inside a transaction that ends in `ROLLBACK`
(`break-p1.sql` → `break-p1.txt`):

```
--- P1 a spent offer holding a live-looking credential → the check must name both rows
 id |   state   |  prefix  | len
----+-----------+----------+-----
 39 | cancelled | cccccccc |  48
 40 | accepted  | aaaaaaaa |  48

--- and the accept route would match these: the same regex the mount uses
 39 | t
 40 | t
ROLLBACK
 rows_after_rollback
---------------------
                   2
```

The first attempt at P1 did not even need the predicate: giving both rows the same fake token failed with
`duplicate key value violates unique constraint "staff_invite_token_key"`, which is the uniqueness guarantee the
marker design preserves and the reason nulled credentials were never an option. P2 named a seeded `pending` row whose
credential was 5 characters (`prefix=short len=5`); P3 named an `expired` row whose deadline read `2028-01-25`; after
the rollbacks the table was back to `rows=2 · pending=0 · live_looking=0`, which is what the verifier then reported.

### 8.3 `shadow` — the refusal list, before a single door changes

The seat for both consoles is `#76`, account `#100`, bundle `support`, five words:
`applications.read, inbox.read, members.read, support.act, support.read`. `drive-gates.mjs` → `transcript-gates.txt`;
the log lines are in `shadow-refuse-lines.txt`, copied from the `:3911` console's own stdout, which is itself preserved
as `console-3911-shadow.log` (and the enforce console's as `console-3312-enforce.log`) because that output lives in a
task temporary until it is copied.

```
[ops] INFO ops portal up :3911 db=acco_service@127.0.0.1:5433/accofinder cookie=cf_session@.accofinder.test account=http://127.0.0.1:8000
[ops] WARN staff_gate shadow refuse GET /admin/users user=100 desk=people need=people.read — this seat does not hold people.read
[ops] WARN staff_gate shadow refuse GET /api/admin/users user=100 desk=people need=people.read — this seat does not hold people.read
[ops] WARN staff_gate shadow refuse GET /admin/staff user=100 desk=people need=people.read — this seat does not hold people.read
[ops] WARN staff_gate shadow refuse GET /admin/agencies user=100 desk=agencies need=agencies.read — this seat does not hold agencies.read
[ops] WARN staff_gate shadow refuse GET /admin/review user=100 desk=listings need=listings.read — this seat does not hold listings.read
[ops] WARN staff_gate shadow refuse GET /admin/providers user=100 desk=providers need=providers.read — this seat does not hold providers.read
[ops] WARN staff_gate shadow refuse GET /admin/audit user=100 desk=audit need=audit.read — this seat does not hold audit.read
```

Nine lines across the two passes, seven distinct routes: `/admin/users` was probed three times. What the list does
*not* contain is the half that matters. No line for `/admin/inbox` or `/support` (the seat holds those words), and none
for `/admin/staff/76` — an own-seat read passes at `StaffRegisterService.js:126`, which is why a person can always open
the page that tells them what they hold, paused or not. And the request it refuses is still served:
`transcript.txt` P8, `GET /admin/users · shadow → 200 (logged, let through)`.

Two environmental lines are in these captures and are not the gate's doing, so they are named here rather than left for
a later reader to misread. `transcript.txt` P1 opens with `/healthz shadow → 503`, and `transcript-gates.txt` G9 closes
with "the shadow console still served /admin/users at 503". The `:3911` log names both causes:
`WARN slow query (ops) 884ms rows=0` against the 700 ms budget in `AuthController.health`, and
`ERROR GET /admin/users → HttpError: identity service is not responding — retry in a moment` at 34 ms. Both are
contention, from the account suite running in the background across the same window
(`.scratch/account-suite-stage3.log`: `63 passed, 0 failed in 677.2 s`, rebuilding `accofinder_authtest` on the same
Postgres, while `:8000` is PHP's single-threaded built-in server). The same route answered 200 on the same console
minutes later, and §8.1's account number is from the clean re-run after the console work stopped.

### 8.4 `enforce` — the named refusal, and every desk swept

The same seat, the same tree, one setting different (`transcript-gates.txt` G8):

```
   /admin/users             enforce 403  shadow 200  not held                           <code>people.read</code>
   /api/admin/users         enforce 403  shadow 200  not held
   /admin/staff             enforce 403  shadow 200  not held (the register list)       <code>people.read</code>
   /admin/staff/76          enforce 200  shadow 200  its OWN card                       <code>people.act</code>
   /admin/agencies          enforce 403  shadow 403  not held · FLAT door               <code>agencies.read</code>
   /support                 enforce 403  shadow 403  held · FLAT door
   /admin/applications      enforce 403  shadow 403  held · FLAT door
   /admin/review            enforce 403  shadow 200  not held                           <code>listings.read</code>
   /admin/providers         enforce 403  shadow 200  not held                           <code>providers.read</code>
   /admin/audit             enforce 403  shadow 200  not held                           <code>audit.read</code>
   /admin/inbox             enforce 200  shadow 200  held
   /                        enforce 403  shadow 403  not a platform desk (property route)
   POST /admin/staff/76/pause BY THE SEAT → 403 (people.act is not on the row)
```

The refusal page, quoted rather than paraphrased (`transcript-quotes.txt`, from the served HTML):

> **Not your desk** — Your account is in the AccoFinder back office, but the seat it holds does not open *Member
> register*. It needs `people.read`. Your seat is **#76**, and it does not hold that token. An owner of AccoFinder can
> add it on the *staff register*.

and the identical shape on `/admin/audit`, naming `audit.read`. Three lines of that block are the design showing
through: the desk is named in words a person recognises ("Member register"), the missing word is named exactly as the
vocabulary spells it, and the way to fix it is named as a page rather than a permission.

The three FLAT rows are the plan's §2.6 hole measured: those two consoles answer the same in `shadow` and `enforce`
because the refusal they give is not the gate's (§8.8). `/` is a property route that `deskForRequest()` returns null
for — the 403 there is the standing tier, which is the answer this account had before the gate existed.

`transcript.txt` P8 adds the two write-side results worth having: a seat holding `inbox.read` and no `.act` word at all
may `POST /admin/inbox/recount` (303), which is §5's `want: 'read'` decision at `staffDesks.js:105` measured rather
than argued; and `POST /admin/inbox/1/claim` answers 403 naming the desk, because a claim is `inbox.act`
(`transcript-tokens.txt` T2).

### 8.5 The write path, as the audit table holds it

All 17 register rows, in order, no LIMIT (`audit-full.mjs` → `audit-full.txt`):

```
2026-12-21T04:10:38.128Z | staff_invite        | ok=t | register.probe.1221@accofinder.test as support · 5 token(s) · stage 3 live proof
2026-12-21T04:12:44.715Z | staff_invite_cancel | ok=t | register.probe.1221@accofinder.test · stage 3 live proof: re-running the same mailbox
2026-12-21T04:12:46.339Z | staff_invite        | ok=t | register.probe.1221@accofinder.test as support · 5 token(s) · stage 3 live proof
2026-12-21T04:12:48.122Z | staff_accept        | ok=f | mailbox mismatch: invite=register.probe.1221@accofinder.test account=admin@accofinder.test
2026-12-21T04:12:50.858Z | staff_accept        | ok=t | seat #76 as support · 5 token(s)
2026-12-21T04:12:58.733Z | staff_pause         | ok=t | seat #76 Register Probe · stage 3 live proof: pause
2026-12-21T04:12:59.145Z | staff_invite        | ok=f | self-invite refused admin@accofinder.test bundle=support
2026-12-21T04:12:59.236Z | staff_resume        | ok=t | seat #76 Register Probe
2026-12-21T04:16:46.226Z | staff_pause         | ok=t | seat #76 Register Probe · stage 3 live proof: pause
2026-12-21T04:16:46.688Z | staff_resume        | ok=t | seat #76 Register Probe
2026-12-21T04:19:19.025Z | set_permissions     | ok=t | seat #76 5→24: +agencies.act,agencies.read,applications.act,audit.act,audit.read,content.act,content.read,health.act,…
2026-12-21T04:19:26.713Z | set_permissions     | ok=t | seat #76 24→5: -agencies.act,agencies.read,applications.act,audit.act,audit.read,content.act,content.read,health.act,…
2026-12-21T04:20:56.539Z | staff_end           | ok=t | seat #76 Register Probe · stage 3 live proof: the seat this run created, retired after the run
2026-12-21T04:42:58.797Z | staff_invite        | ok=t | no.such.person.1221@accofinder.test as support · 5 token(s) · stage 3 live proof: an offer to a mailbox with no account
2026-12-21T04:42:59.765Z | staff_invite_cancel | ok=t | no.such.person.1221@accofinder.test · stage 3 live proof: withdrawn so the console holds no live credential
2026-12-21T04:44:36.974Z | staff_invite        | ok=t | no.such.person.1221@accofinder.test as support · 5 token(s) · stage 3 live proof: the link the operator has to copy
2026-12-21T04:44:37.832Z | staff_invite_cancel | ok=t | no.such.person.1221@accofinder.test · stage 3 live proof: withdrawn to test the dead link
```

Five things are visible in that list that no page copy would show:

Both refusals are recorded as facts rather than omissions — `staff_accept | f` for a signed-in person holding a link
addressed to somebody else, and `staff_invite | f` for an administrator inviting their own mailbox. That is §5's
`ok = false` rule, and the verifier prints `refused: 2` as a number with a reason, never as a verdict.

The same mailbox is offered twice, because the first offer was withdrawn 1.6 seconds earlier. The partial unique index
on `lower(work_email) WHERE state = 'pending'` is what allows that, which is the property §4 argued for.

`set_permissions` carries the diff, not just the new state: `5→24: +…` and `24→5: -…`. A reader of the audit table can
reconstruct what the seat held.

The two `staff_accept` rows differ in who the audit calls the subject: the refused one is `admin_id=2 target_id=2` (the
wrong person trying to accept), the accepted one is `admin_id=100 target_id=100`. The brief §6's Stage 2 proof line —
"her audit row names her, not the owner" — is that second row. Measured by `null-target.mjs`, which groups every row by
actor and target.

And the last four rows are the null half of migration §2, which nothing earlier had written. Every invite in the first
passes resolved to account #100, so `target_id` was populated on all of them, the verifier's
"a null target is only ever an invitation" check passed on an empty set, and the relaxation §2 exists for was untested.
`drive-stranger.mjs` invited `no.such.person.1221@accofinder.test`, a mailbox no account holds:

```
audit rows_total=19 · target_id NULL=4 · NULL on a verb that is not an invitation=0
```

Four nulls, all on `staff_invite` / `staff_invite_cancel`, zero anywhere else — the relaxation is exercised, and the
rule that bounds it holds. The same pass proves the desk knows the difference out loud, from the redirect it returns
(`transcript-stranger.txt` S3):

> Invitation #43 is open for no.such.person.1221@accofinder.test as support (5 token(s) from the support bundle).
> Nothing was mailed — copy the link below. **No member account holds that address yet, so the seat opens only after
> they register — this offer will not create an account.**

which is `#mailboxSentence()` choosing between three states rather than the operator guessing which half is missing.
The expiry on that offer — `expires 2027-01-20T04:42:58.718Z`, thirty days from the write — is §10.5's number, taken
from the API answer rather than from the setting.

**The link itself.** §7 promises "nothing is mailed; the link comes back on the page", and a first probe of plain
`/admin/staff` found no 48-hex token anywhere on it. `drive-link.mjs` fetched the URL the desk actually redirects to,
and the answer is that the panel renders only there:

```
L2  the landing URL the desk redirects to → 200
    a 48-hex accept link is on it: true · bed3580e…3f0a
    the block that holds it: Copy this link — nothing was mailed … http://ops.accofinder.test/staff-invite/bed3580e…3f0a
L3  plain /admin/staff, no ?invited= → 200 · link on it: false
L4  that link, opened signed out → 200 · <h1>Join the AccoFinder team</h1> … Accepting takes an AccoFinder account.
L5  POST cancel → 303
L6  the withdrawn link → 404 · <h1>This invitation is not open</h1>
    an all-zero 48-hex nobody ever had → 404 · <h1>This invitation is not open</h1>
    a 47-character string → 404 · <h1>Page not found</h1>
    one answer for revoked and unknown alike: true
```

That is not a defect. `admin-staff.ejs:104` renders the block under `if (openInvite && openInviteUrl)`, and the same
panel says the consequence out loud (`:123`): *"This panel is the only place the link is printed, so copy it now —
losing it means withdrawing the offer and issuing a fresh one."* A live credential is shown once, on the write that
created it, and the register keeps the row without the secret. L6 is §2.7's other promise: a withdrawn token and a token
nobody ever issued get the identical page, so an outsider cannot use the accept surface to enumerate offers — while a
47-character string falls to the route's own regex and the router's 404, which is a different sentence and costs the
prober nothing but a fact about the URL shape.

**Where the plan's own transcript is wrong, and said so.** P7 of `transcript.txt` prints
`state=undefined accepted_user_id=undefined token=spent (nulled)` for the offer, and E1 of `transcript-end.txt` prints
`the seat tries to claim an inbox row it cannot see → 404`. Both are my probe's fault, not the desk's. The driver read
field names the API does not use; the rows read directly are
`#39 cancelled · prefix cancelle… · accepted_user_id=null` and
`#40 accepted · prefix accepted… · accepted_user_id=100`. And `/admin/inbox/claim` is not a mounted path — claims are
`POST /admin/inbox/:id/claim` (`Router.js:268`) — so that 404 came from the router and proves nothing about tokens; the
probe that does is T2's `POST /admin/inbox/1/claim → 403`. The captures are left on disk as they ran, and this file
does not repeat their errors.

### 8.6 §6's proof line, measured

The claim in §6 was: *setting a seat to `paused` changes the next click, while the 60-second identity card
demonstrably has not expired.* `transcript-gates.txt` G10, ten requests through one desk on the `enforce` console:

```
   /admin/inbox as the seat, five clicks BEFORE the pause: 200, 200, 200, 200, 200
   POST pause → 303
   /admin/inbox, three clicks AFTER it: 403, 403, 403
   the refusal's own words: "<strong>paused</strong>, which opens no desk at all. This is not a missing token."
   identity calls out of ops: 18 → 18 across 10 requests (+0)
   cached card entries on this console: peer identity · card TTL 60000 ms
   the row says status=paused and STILL lists ["applications.read","inbox.read","members.read","support.act","support.read"]
```

Six clicks after the write that changes the answer, and not one identity call more than before it: the seat read is
what moved, and the tokens were never touched. §6's sentence is now a number. The refusal's wording is part of the
measurement — a person who is paused must not be told to go ask for a token, and the page says so in the sentence
before it offers the register link.

`transcript.txt` P9 makes the same comparison on a console that was refusing `/support` for the standing-tier reason
(10 → 10 identity calls across 6 seat requests) and adds the halves G10 stops short of: the paused seat cannot resume
itself (403), cannot grant itself `people.read` (403), the owner console is untouched by any of it (200), and after the
owner's resume the desk opens again on the next click.

### 8.7 The owner-only verbs, and what the register says about itself

A board-tier seat that is not administrator, five attempts, with the sentence each one renders
(`transcript-tokens.txt` T2):

```
   grant itself a word  → 403  "This action changes another member's account — a desk they hold, a listing's fate,
                                an approval. Only an administrator of AccoFinder may do it. You are signed as…"
   end its own seat     → 403  (the same sentence)
   hire someone         → 403  (the same sentence)
   relabel an account   → 403  (the same sentence)
   claim an inbox row it cannot see → 403  "Your account is in the AccoFinder back office, but the seat it holds
                                            does not open…"
```

Four of those five never reach the register at all: they stop at `adminPage()`, on the standing tier, with the estate's
existing sentence. That is §5's table working as an absence — no word buys them, so no token list has to be audited for
them, and the rule survives somebody editing the vocabulary. The fifth is the token axis, and it answers in a different
voice, which is how an operator reading a screen can tell the two kinds of *no* apart.

`transcript-gates.txt` G12 records the register's account of the run it just did: the seat rendered, the paused seat
visible under `seatStatus=all`, the audit words on the page (`staff_resume, staff_pause, staff_invite, staff_accept,
staff_invite_cancel`), and the three dormant words it names without being asked — `["members","content","health"]`.

### 8.8 The finding: the token axis is necessary, and for three desks it is not sufficient

§3's plan said a token decides a desk. What was built decides the **door**. Three platform desks then refuse again
*inside* themselves, on the standing tier, after the gate has already said yes, and a fourth governs less than §5's
table claims — T4 proved it by handing seat `#76` all 24 words through the desk itself and sweeping again:

| desk | what answers after the door | where |
|---|---|---|
| `/admin/applications` | `assertAdmin()` → `Grants.administrator` or 403 | `src/services/ApplicationQueueService.js:192-193` |
| `/admin/agencies` | the same test in the controller, and four write methods | `src/controllers/AgencyController.js:28`, `src/services/AgencyService.js:73, 90, 202, 242` |
| `/support` | `assertStaff()` → 403 "That page is for platform staff" | `src/services/SupportService.js:33-34` |
| `/agencies/statements/raise` | `money` governs a **POST-only, property-scoped** route | `src/core/Router.js:183` |

```
   /admin/users 200 · /admin/staff 200 · /admin/review 200 · /admin/providers 200 · /admin/audit 200 · /admin/inbox 200
   /admin/applications 403 · /admin/agencies 403 · /support 403
   /agencies/statements/raise 404   ← a GET against a route mounted POST-only
```

The 404 says so in the router's own words: the owner probe of the same path in `transcript-quotes.txt` renders
`404 not_found ·` *"No ops route for GET /agencies/statements/raise"*, which is a missing GET rather than a desk
turning someone away.

**Five of the nine desks a route consults opened to a seat that holds every word; three refused from inside, and the
ninth has no page to refuse at.** The driver's own summary line is wrong twice over and this report does not carry it:
it printed `6 of 10 desks open to a seat that holds their word; 4 refuse inside the desk`. Ten was the number of
**probes**, not of desks, and six of those probes were only five desks — `people` owns both `/admin/users` and
`/admin/staff`. The fourth "refusal" is not a refusal: the route is mounted POST-only, so a GET probe answers 404 from
the router (`transcript-tokens.txt` T4), and the `POST` from the owner console answered 403 "No property yet", because
the statements surface belongs to an agency relationship rather than to the platform (`transcript-quotes.txt`).
`money` is therefore thinner than §5's "thin today" reads: one POST, scoped to a property the account must hold.

The desk count, from `staffDesks.js` read back at proof time: nine tokens answer `live` or `thin`
(`people`, `applications`, `listings`, `providers`, `agencies`, `money`, `support`, `audit`, `inbox`), `members` is
`scoped` to a landlord's building and `content`/`health` are `none`, so three of the twelve words govern no platform
page at all.

Two consequences an owner needs before hiring anybody with these words.

Every one of the three hiring bundles is blocked from at least one desk it exists to cover
(`staffDesks.js:149-154`). `moderator` carries `applications.read` *and* `applications.act`, and its seat is refused
`/admin/applications`. `support` carries `support.read` and `support.act`, and its seat is refused `/support` — the
deskword the bundle is named after. `accounts` carries `agencies.read`, and its seat is refused `/admin/agencies`, which leaves that bundle's four words
governing one page it can open (`/admin/audit`) plus a POST it cannot reach without holding a property. The brief's §3.1
role table is corrected in the brief; the desks stay as they
are, because §10.10 is the owner's call and this stage's safety property is that it can only narrow.

The three flat-door desks *are* narrowed for seated accounts, which was not certain before the run. `pageGuard()` is
`[Router.wrap(this.auth.requireOpsPage())]` (`Router.js:36-38`), so `requireOpsPage()`'s gate call at `:210` does
consult `/admin/applications` and `/support` — and G8's FLAT rows show a seated account refused on `shadow` and on
`enforce` alike, meaning the gate's yes arrives at a desk that then says no for its own older reason. Accounts with no
seat row (#2, #17, #18, listed in §8.2) keep exactly the answer they had before, which is §6's rule doing what it
says: the gate can only narrow a seat, never a role.

### 8.9 Undo, in order, and what the run leaves in the database

The development database `accofinder` is left as the run finished it, because §7's rule is that the register never
deletes: seat `#76` **ended** (`end_date 2026-12-21`, `ended_reason` naming this run, 0 tokens), invites
`#39 cancelled · #40 accepted · #43 cancelled · #44 cancelled`, 17 register audit rows of which 2 are refusals and 4
carry a null target. Probe account `#100` (`register.probe.1221@accofinder.test`, role word `staff`) still exists in
`account.users` with its seat ended and no back-office access — ending a seat is not suspending a person, which is the
distinction the end notice prints. No live credential is left: the two open offers were withdrawn, and their tokens
read `cancelled-…`.

To undo the stage, in order:

1. Leave `CF_STAFF_GATE` unset. §8.2's first line is that reading on the shipped `services/ops/.env`, and with `off`
   the gate returns before it consults anything, so the running `:3700` console answers exactly as it did before this
   tree changed.
2. `psql -f db/migrations/2026-12-20-staff-register.rollback.sql` — and on **this** database its last statement will
   refuse. `ALTER TABLE staff.user_admin_log ALTER COLUMN target_id SET NOT NULL` cannot succeed while four rows carry
   a null, which is §8.5's measurement turning the rollback file's predicted failure into an observed one, and the
   file runs both halves inside one transaction precisely so the drop rolls back with it. The two acceptable answers
   are written where the statement is: leave the column relaxed and revert the code, or decide what that history is
   worth before deleting it. Neither is a silent fix, and this stage does not perform either.
3. The seat, the four invites and the audit rows stay. They are the register's whole subject.

No commit, no push, no deploy, no production migration. `git status` still shows Stage 3's files beside the same
concurrent writer §intro records, and the two shadow consoles are stopped. The writer moved since the plan was dated:
`HEAD` is `d2230c6` where §intro measured `97012be`, and `git diff --stat 97012be..HEAD` is two commits touching only
`docs/ops-stage-1-base-account.md` (+30) and `tools/ops-base.mjs` (+18/−4) — neither inside this stage's blast radius,
which is why §8.1's numbers did not have to be re-taken because of it. Every Stage 3 object is still untracked:
`db/migrations/2026-12-20-staff-register{,.rollback}.sql`, `src/core/staffDesks.js`, the five `admin-staff`/`staff-invite`
views, `test/staff-register.test.js`, `tools/verify-staff-register.mjs`, and this file.

### 8.10 What changed in the brief, and the measurement each edit rests on

§3's build order promised "brief §3/§6 reconciled", so the edits are listed here rather than left for a reader to diff.
Six places in `docs/ops-console-brief.md` said something this run disproved or completed; each now carries the sentence
that replaces it and the file the number came from.

| brief | was | is now | resting on |
|---|---|---|---|
| §3 opening | "MFA enrolment is forced before any staff route opens" | stated as **not implemented**, with the 0-hit `grep -rni mfa src` and the as-built DDL named | §9, §8.1's unchanged account suite |
| §3.1 tokens | eleven words, four owner-only verbs | twelve and 24 words (`staffDesks.js:37-39`, `allWords()` `:173-177`); the four verbs are **eight refused paths**, seven of which exist — `payouts` appears 0 times in `Router.js` | §5's table, §8.7 |
| §3.1 "takes effect on the next click" | asserted | asserted **and measured**: `200×5 → 403×3` with identity calls 18 → 18 and the card TTL still 60000 ms | §8.6 |
| §3.1 role table | three rows read as design | each row's actual bundle words, the three cells that have nothing to grant against, and the finding in §8.8's own numbers (**five of nine desks opened, three refused inside**) | §8.8 |
| §3.2 offboarding | four clauses, one sentence | two built, one built-but-unwatched (`releaseClaimsHeldBy`'s SQL), two not built (session revocation, ticket reassignment) | §9's three new absences, §8.5's `staff_end` row |
| §6 Stage 2 | proof line as a promise | the same line clause by clause with the refusal page quoted from the served HTML | §8.4, §8.5 |
| §6 Stage 3 | "`permissions` has zero references in `src`: the token half of Stage 2 is still open" | labelled historical — 26 matching lines across five files, and the inbox is a governed desk with `inbox.read`/`inbox.act` | §8.4's P8 rows |
| §8.2 decision | "the word stops being consulted anywhere a token exists" | marked *the target, not the present*, with the four gate call sites named and §10.10 as the open question | §8.8 |

Brief §9 also gained three of this report's owner questions — the stage-numbering mismatch, whether the three desk
interiors move onto tokens, and who owns forced MFA — so the brief stops being the only place a reader looks for what is
still open. Nothing in the brief was softened: where the build fell short of a sentence written in October, the sentence
now says so and points at the measurement.

---

## 9. What this stage deliberately does not do

It does not create an account, mint a password, or widen `INVITED_ROLES`. It does not gate on MFA — the brief's §3
says "MFA enrolment is forced before any staff route opens" and **the string `mfa` does not occur anywhere in
`services/ops/src`** (measured 2026-12-21: `grep -rni mfa src`, 0 hits across JS and EJS alike; the earlier note said
`src/core`, which was the narrower half of the truth), so there is no enforcement point to switch on; the payload has no
MFA field (§2.4) and adding one touches every app in the estate. The register will *show* a seat's enrolment state read
from identity over HTTP, and the door stays as it is
until the owner decides which of the two services owns that question. It does not build `content` or `health`, which
have no routes to govern. It does not move the flat-door desks (§2.6) onto the board door as a side effect — that is
its own change with its own proof, listed in §10.7. It does not delete a single register row, ever.

Three further absences, because brief §3.2 promises all four clauses and this report should not let the sentence read as
delivered:

* It **revokes no session**, and structurally cannot: ops mints none (`cf_session` belongs to `services/account`).
  What ending a seat does buy is measured in §8.6 — the seat's desks close on the next click — and nothing else. A
  route outside the token vocabulary is still decided by the standing card, because the gate is in the four
  `requireOpsPage()`-family door bodies and not in the admin doors (`SessionAuth.js:309, 336`).
* It **does not reassign a departed person's open support tickets**. The string `ticket` does not occur in
  `StaffRegisterService.js`, and `support.ticket.assigned_to` is written in exactly one place in `src` — the support
  desk's own assign action, `SupportRepo.js:162` — never by an offboarding (both measured 2026-12-21). So brief §3.2's
  "reassign their open tickets" was never built by any stage: `grep -rn reassign docs/` finds the word only in the brief
  and in this file, and an open ticket keeps naming someone who has left until a person edits it.
* It **never watched the claim-release SQL run against a live claim.** `end()` calls
  `PendingItemRepo.releaseClaimsHeldBy()` (`:235-242`) and `staff-register.test.js:733, 748` prove the call, its
  arguments, and that a throwing queue still ends the seat — but the tests hand it a fake queue, and no row in this run
  was held by an ended seat, so no `staff_end` row in `audit-full.txt` carries the `· released N claim(s)` suffix the
  code appends. The two-arm match is reasoned from `PendingItemRepo.js:196-202`, not observed.

---

## 10. Decisions taken here, and the ones left for the owner

Taken, because the measurements decide them:

1. **The register attaches accounts; nothing mints them** (§3).
2. **The gate is additive-narrowing and defaults to `off`** (§6), so landing the code cannot change a single answer
   until the owner flips one setting and reads the `shadow` log first.
3. **Owner-tier accounts bypass the register** (§6) — the only rule that survives §2.4's missing `is_system`.
4. **`inbox` joins the brief's eleven tokens**, making twelve, and the brief's list is corrected to say so.
5. **Platform invites expire** (30 days, `CF_STAFF_INVITE_DAYS`), unlike every existing invite in the estate (§2.7),
   because the seat is privileged. The `expired` state is visible on the page and the token stops working.
6. **A seat may read its own card, and nothing else in the `people` desk** (`StaffRegisterService.js:126`, measured as
   the absence in §8.3's log). The same prefix is the only page that tells a person what they were granted, and a
   support hire who cannot open it has no way to learn that the seat is paused rather than missing. Status is not
   tested there on purpose: an ended seat reading the card that says so is the honest answer.

Left for the owner — none of them blocked 3a, and 3a through 3d are now built and measured:

7. **Do the three flat-door platform desks move to the board door in this stage?** Recommendation: no — land the gate
   in `shadow`, read the refusal list, and do `/admin/applications`, `/admin/agencies` and `/support` as one
   deliberate change with its own proof line. The hole is §2.6's, not this stage's to widen. §8.3 is the refusal list
   that was asked for; §8.8 is what it turned out to be about.
8. **Does ending a seat offer to suspend the account?** Recommendation: offer it, unchecked by default, with the
   difference between the two effects named on the page (§7). It suspends a *person*, not a seat, and that is the
   owner's call every time. §8.5's `staff_end` row is the half that is built: the notice says the account is
   untouched, and no control yet does otherwise.
9. **Who owns the forced-MFA sentence?** It could not stay in the brief describing a gate nobody built, and it no
   longer does: brief §3 now carries the sentence as **not implemented**, with the 0-hit measurement behind it and this
   report named as where the decision lives. Recommendation:
   this stage renders the state read over HTTP, and forced enrolment becomes its own stage in
   `services/account`, where the payload is made — with the owner deciding whether the card gains a field or ops gains
   a read. §8.1's account-suite number is unchanged, which is the evidence that this stage did not reach that question.
10. **Do the standing-tier assertions inside `/admin/applications`, `/admin/agencies` and `/support` move onto the
    token axis?** §8.8 is the measurement that forces this question: a seat holding all 24 words is still refused those
    three desks, so every one of the three hiring bundles is currently blocked from a desk it is defined to cover.
    Recommendation: no, not as a follow-on to this stage. Moving `SupportService.assertStaff` and its two cousins from
    `Grants.administrator` to `support.act` is a **widening** — it hands a board-tier seat a page that today refuses
    it — and the entire safety property of the gate built here is that it can only narrow. It needs its own proof line,
    which is this same sweep with the answer changed: same seat, same 24 words, **10 of 10**, and the three refusal
    sentences quoted as gone rather than assumed. Until then the honest statement of the design is §8.8's: the tokens
    decide doors, and three desks decide their own callers.
