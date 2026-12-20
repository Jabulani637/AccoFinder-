# AccoFinder — Stage 1: the base account

**What this file is.** The build spec for §2 of `docs/ops-console-brief.md`: one account for AccoFinder itself, which
nothing in the product can remove, suspend or demote, and which can be created for the first time. Written
2026-12-20. **Nothing in this file is built or deployed.** It is deliberately concrete enough to be reviewed line by
line before a file changes.

Stage 1 exists because of a measured gap, not a preference: as of 2026-12-20 **no path in this repository produces
an admin**, so `ops.accofinder.com` — which `docs/release-desk-model.md` §2 calls the only back office — cannot be
signed into at all. The proof is in three places: `AuthService::register()` (`src/Services/AuthService.php:104`)
writes `User::DEFAULT_ROLE` (`'seeker'`) and ignores a posted role; `createInvitedUser()` (`:176`) admits only
`User::INVITED_ROLES = ['manager','housekeeper','agency']` (`src/Models/User.php:21`), with the comment that it
"must not become a way to mint a landlord or an admin"; and `db/seeds/` carries `landlord.sql`, `provider.sql` and
`taxonomy.*` and no staff row. `docs/deploy-azure.md` says so outright: "no staff accounts exist until you make
them".

---

## 1. Scope

**In:** the `is_system` column and its database invariant; the one-shot creation of the base account; the refusals
that stop any other principal (and its own holder) from unmaking it; compulsory MFA and a printed recovery kit.

**Out:** the staff directory, permission tokens and the approvals inbox (Stages 2–3), the portal split (Stage 6),
and any change to who may *read* what. Stage 1 changes no door that is open today; it only closes the door behind
one row.

**The seam to Stage 2, stated now so Stage 1 does not have to be reopened:** `is_system` travels in the identity
payload as `isSystem`, and the refusals in §5 answer from that field rather than from the role word. Stage 2's
`ops.staff_account` reads the same payload.

---

## 2. The invariant, and one design change from the brief

`docs/ops-console-brief.md` §2.1 sketched a `BEFORE UPDATE OR DELETE` trigger that consults who is acting, via a
transaction-local `SET LOCAL acco.actor_user_id`. **That mechanism is dropped, and the reason is worth recording.**

An actor-aware trigger is only as strong as the honesty of the caller that sets the GUC — and `services/account`
connects as `acco_owner` both locally and on Azure (`docs/auth-account-recovery.md` §9), so the same role that must
be trusted to declare the actor can also declare anything else. Worse, the actor check exists to permit the holder
to change the row; on inspection, the three changes that matter — role, suspension, and the flag itself — should not
be permitted to *anyone*, including the holder. A trigger that never asks who is calling cannot be talked into
answering wrongly.

So the invariant is unconditional:

| Change to the base account row | Allowed? |
|---|---|
| `DELETE` | Never. Not by an admin, not by the holder, not by the product. |
| `role` | Never fixed at `admin`. Self-demotion is the exact accident this prevents. |
| `is_suspended` | Never through the product. Suspension of the platform's own account solves nothing. |
| `is_system` | Never flipped off. Flipping it on for another row is refused too — the partial unique index says so twice. |
| `password_hash`, `email`, `full_name`, MFA state | Yes, through the existing code paths, which already require the current password or a verified reset. |

Two consequences, both wanted: `role` cannot be moved off the base account even by a bug in `adminSetRole`, and a
`CASCADE` delete arriving from a parent table aborts its whole statement instead of quietly unmaking the platform.

---

## 3. The migration

Add `db/migrations/2026-12-XX-base-account.sql`, and — because a fresh install and a migrated database must not
drift (`docs/auth-account-recovery.md` §9: "Both files describe the same shape, and that is a promise, not a
coincidence") — the same column in `db/schema.sql` inside `CREATE TABLE account.users`.

```sql
-- AccoFinder · the platform base account, 2026-12-XX
--
-- What this file is: the schema half of docs/ops-stage-1-base-account.md. One account belongs to AccoFinder
-- rather than to a person, and it is the only row in account.users that the product cannot unmake. It is the
-- answer to a gap measured on 2026-12-20: nothing here could create an admin, so the console that docs/
-- release-desk-model.md §2 calls the only back office could not be signed into, and adminSetRole — which
-- checked only that the new role was a valid word — let a signed-in admin demote every admin, themselves
-- included, with no supported way back in.
--
-- Deliberate shape decisions, each one a reason rather than a preference:
--
--   * The guarantee is a trigger, not a controller. services/ops is deployed from CI and its guards are
--     rewritten with it; an invariant that lives only in PHP survives exactly one careless refactor.
--   * The trigger never consults the actor, because there is nothing it needs to permit. See §2 — an
--     actor check would need account (which connects as acco_owner) to tell the truth about itself, and the
--     only change worth permitting is one the password and reset paths already gate.
--   * Partial unique index rather than a CHECK or a fixed id: it needs no magic number in the schema, it
--     survives a dump and restore, and it is the shape this estate already uses for the single platform
--     agency (`agency_one_platform`, 2026-12-02-platform-agency.sql).
--   * DEFAULT FALSE on every existing row, so this file changes nobody who is already signed up.
--   * No new table, so no new grant: `tools/db-apply.js` re-runs grants after an apply, but a column inherits
--     its table's privileges. (It does re-run them for `account.users` regardless — this file is safe to
--     repeat either way, per the IF [NOT] EXISTS rule the other migrations follow.)

BEGIN;

ALTER TABLE account.users
  ADD COLUMN IF NOT EXISTS is_system BOOLEAN NOT NULL DEFAULT FALSE;

CREATE UNIQUE INDEX IF NOT EXISTS users_one_system
  ON account.users (is_system) WHERE is_system;

CREATE OR REPLACE FUNCTION account.protect_system_user() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- DELETE first, and never read NEW on this branch: in a PL/pgSQL DELETE trigger NEW is an
  -- unassigned record, and touching a field of it raises `record "new" is not assigned yet` —
  -- which would abort every ordinary account deletion. Checked 2026-12-20; the first draft of
  -- this function read NEW before it looked at TG_OP.
  IF TG_OP = 'DELETE' THEN
    IF OLD.is_system THEN
      RAISE EXCEPTION 'the AccoFinder base account cannot be removed'
        USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  IF NOT OLD.is_system THEN
    IF NEW.is_system THEN
      RAISE EXCEPTION 'only one platform account may exist'
        USING ERRCODE = '23505';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.role IS DISTINCT FROM OLD.role THEN
    RAISE EXCEPTION 'the role of the AccoFinder base account is fixed'
      USING ERRCODE = '42501';
  END IF;
  -- `status` is generated from is_suspended and is_verified (db/schema.sql), so refusing the flag
  -- here is what refuses the state; there is no third column to guard.
  IF NEW.is_suspended IS DISTINCT FROM OLD.is_suspended THEN
    RAISE EXCEPTION 'the AccoFinder base account cannot be suspended'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.is_system IS DISTINCT FROM OLD.is_system THEN
    RAISE EXCEPTION 'the base account cannot be made ordinary'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS account_users_protect_system ON account.users;
CREATE TRIGGER account_users_protect_system
  BEFORE UPDATE OR DELETE ON account.users
  FOR EACH ROW EXECUTE FUNCTION account.protect_system_user();

COMMIT;
```

A rollback file `2026-12-XX-base-account.rollback.sql` follows the pattern of
`2026-10-26-auth-hardening.rollback.sql`: drop the trigger, drop the function, drop the index, drop the column —
and its header says why reverting the deployment comes first.

### 3.1 Measured, not assumed

This function was run against the dev Postgres on 2026-12-20 — `accofinder` on `127.0.0.1:5433`, in a **temporary**
table with the function in `pg_temp`, so nothing persisted and the live `account.users` was never altered (checked
afterwards: `is_system` absent from the real table, zero probe objects left). Re-run it with
`node .scratch/probe-base-account-trigger.cjs`. Eleven cases, all as specified:

| Statement against the base row | Result |
|---|---|
| `DELETE` | refused, `42501` "the AccoFinder base account cannot be removed" |
| `SET role = 'seeker'` | refused, `42501` "the role … is fixed" |
| `SET is_suspended = true` | refused, `42501` "…cannot be suspended" |
| `SET is_system = false` | refused, `42501` "…cannot be made ordinary" |
| `SET is_system = true` on an ordinary row | refused, `23505` "only one platform account may exist" — from the trigger |
| `INSERT` a second base row | refused, `23505` from the partial unique index |
| `SET password_hash` | **allowed** — a password change still works |
| `SET email` | **allowed** |
| `SET last_login_at` | **allowed** |
| `DELETE` an ordinary row | **allowed** |
| `SET is_suspended` on an ordinary row | **allowed** |

Two findings worth carrying into the build. First, **the first draft of this function was broken**: it read
`NEW.is_system` before testing `TG_OP`, and in a PL/pgSQL `DELETE` trigger `NEW` is an unassigned record, so the
original wording would have thrown `record "new" is not assigned yet` on *every ordinary account deletion* in the
platform. The `TG_OP` test must come first, as written above. Second, promoting an ordinary account is refused by the
trigger's own branch rather than by the index — it answers `23505` with the function's message, so a grep for
`only one platform account may exist` finds the trigger, not a constraint.

---

## 4. Creating it, which is the part that does not exist yet

**Not a raw SQL insert.** `docs/ops-console-brief.md` §2.5 originally proposed one, and that is wrong. Passwords are
argon2id at `m=19456 KiB, t=2, p=1` (`docs/auth-account-recovery.md` §5) and that hashing lives in the account
service; a hand-written row would carry a digest no login can satisfy, would skip `account.profiles`, and would skip
the `user_admin_log` and MFA rows a real creation writes. The row must be produced by the code that produces every
other row.

So: **one internal endpoint that closes behind itself.**

`POST /api/internal/system-account` → `InternalController::bootstrapSystemAccount()`, in
`src/Controllers/InternalController.php`, beside `admin()`. Four conditions, all of which must hold. They are
checked in the order the build settled on, which is not the order this section first proposed:

1. `guard($request)` — the existing constant-time `X-Internal-Token` check. Unset `CF_INTERNAL_SECRET` refuses,
   which is already that method's behaviour and the estate's rule that "an unset secret locks the surface instead
   of opening it".
2. `SELECT 1 FROM account.users WHERE is_system LIMIT 1` must return nothing, and it is asked **before** the
   second secret. `AuthService::createSystemAccount()` runs the exists check first so a desk whose bootstrap token
   has already been removed from the environment can be told "this estate is set up" rather than "your
   configuration is wrong" — a 503 or a 403 at that desk is how a finished deployment ends up being bootstrapped
   twice by hand. The cost is recorded in §9: anybody holding `CF_INTERNAL_SECRET` can learn that a platform
   account exists. The answer carries no row, no address and nothing they can use.
3. `hash_equals(CF_OPS_BOOTSTRAP_TOKEN, given)`, inside `AuthService::guardBootstrapToken()` rather than in the
   controller, so a new door that mints credentials gets the rule by calling the service instead of remembering to
   copy a comparison line. A second, separate secret: holding the service-to-service token is not sufficient. **No
   committed default.** An unset setting refuses with `bootstrap_disabled` (503), one shorter than 32 characters
   with `bootstrap_weak` (503), a header that was not sent with `bootstrap_token_missing` (403) and a header that
   does not match with `bad_bootstrap_token` (403). Four causes, four answers, per the rule that an error names one
   cause.
4. The body must satisfy `User::validateSystemAccount()` — the register's rules, a twelve-character floor on the
   password instead of the member's, and one extra refusal this row alone needs: an address that looks like a test
   fixture (`@accofinder.test`, or one beginning `noreply@`) is rejected, because every suite in the repository
   signs up at that domain and a pasted fixture would leave the permanent account registered to a mailbox nobody
   can open. There is no phone rule, deliberately: a number here would make the bootstrap depend on an SMS
   transport.

It creates the user with `role => 'admin'`, `is_system => true` and **`is_verified => false`**, which is the
correction the build made to this section. The draft reasoned that an address needs no proving because the holder
is the platform; that is backwards for an account nobody can remove. An unproved mailbox is the one thing standing
between "the kit in the drawer is a formality" and "the kit is the only way in", so the row lands
`PENDING_VERIFICATION` and the confirmation code is the second half of the bootstrap. Sign-in there answers
403 `account_unverified` for the correct password and 401 `invalid_credentials` for a wrong one — the door proves
it checked the credential first without telling an asker which half failed.

Then it enrols the factor per §6, mints the recovery codes, and returns them **once**. The writes —
`account.users`, its `account.profiles` row, `account.user_mfa`, `account.recovery_code` — happen inside one
`Database::transaction()`, which is what this section's "one unit" promise requires: a platform row that exists
*without* its factor or its sheet is a lockout with a 410 on the front door, because this endpoint refuses to run
twice and the trigger refuses to delete the row. `queueEmailVerification()` stays outside the commit deliberately: a
message, not a row, and a queued code must not describe an account that was rolled back. Stage 1.18 injects a failing
`BEFORE INSERT` trigger on `account.recovery_code` and asserts that nothing survives; the same case is proven to
fail against the unwrapped sequence, so it is a regression test rather than a description.

The caller is a tool, not a browser: **`tools/ops-base.mjs`** (`status` · `bootstrap` · `set-email` · `rotate-kit`),
which reads `CF_INTERNAL_SECRET`, `CF_OPS_BOOTSTRAP_TOKEN`, `CF_OPS_BASE_EMAIL` and `CF_OPS_BASE_PASSWORD` from the
environment and posts to `CF_ACCOUNT_INTERNAL`. It exists as a file for the reason
`tools/deploy/apply-2026-12-18.sh` records: a credential typed on a command line lands in the chat, in the shell
history, and in any log of the run. Two things it deliberately does not do, both corrections to this section's first
draft: it does not read the Desktop secrets file and it does not prompt interactively — a prompt cannot be
scripted at three in the morning, and a tool that guesses a target has been wrong before. Every refusal names the
one variable that is missing, prints each secret as name + length + the first eight characters of its sha256, and
never the value; every write needs `--yes`. The email is printed in full because the operator typed it a moment
earlier in the same command — masking it would hide which row the sheet belongs to while protecting nothing.

### Whose address, whose password — recorded from the owner, 2026-12-20

Two decisions were made by the person who will hold this account, and they belong in the runbook rather than in a
chat window, because the ceremony may be run by someone else at three in the morning:

1. **The mailbox is a private one the owner controls, not an institutional address.** A student/staff address was
   offered first and declined on the merits: `is_verified` starts false and the confirmation code, every
   second-factor code and every recovery-kit delivery go to that mailbox; institutional mailboxes are deactivated
   when the person leaves; and this row cannot be deleted, only re-pointed by `set-email` — which needs a platform
   admin already signed in. A lost mailbox is therefore a permanent door loss, not an inconvenience. Choose an
   address whose recovery path the owner controls personally.
2. **The password is invented and typed by the owner at the ceremony, and never sent to anyone.** One was pasted
   into a chat on 2026-12-20; by this project's own rule that value is spent and must not be used. It is entered
   through the `-AsSecureString` prompt in the header of `tools/ops-base.mjs`, lives in a process environment for
   one command, and is cleared with `Remove-Item Env:CF_OPS_BASE_PASSWORD`.

**There is no place for the ID number, and that is by design.** `account.users` has no identity-number column: the
platform's identity data is stored as `account.*.id_number_enc` — the schema comment reads *"never the digits"* —
with a four-digit tail for lists (`db/schema.sql:339-341`). Login is by email. The last-resort account is not
verified against a document, so nothing in this bootstrap needs an ID number, and putting one in an environment
variable would be the one copy of that number in the estate that is not encrypted.

**What goes in Azure is the token, not the credential.** `CF_OPS_BOOTSTRAP_TOKEN` is the only base-account secret
that is ever an App Setting, §9 writes it, step 5 uses it, step 6 removes it. The password becomes an argon2id
digest at `AuthService::createSystemAccount()` and its plaintext is stored nowhere — not in the repository, not in
Azure, not in the database. Measured before this was written: zero reads of `CF_OPS_BASE_*` anywhere in
`services/account/src` or `services/ops/src`, so no desk could act on such a setting even if one existed.

---

## 5. The refusals

Postgres raises a string. That string must not reach a browser — `docs/CONVENTIONS.md`, "Errors and logging": a
message names one cause and never leaks internals. So the trigger is the backstop and the code is the answer.

| Door | Where the refusal is raised | Code | Status | What the member or operator reads |
|---|---|---|---|---|
| `suspend` on the base account | `AuthService::adminSetSuspended` → `guardNotProtectedAccount($target, 'suspended')` (`AuthService.php:1975`) | `protected_account` | 403 | "The platform account cannot be suspended. It is the console's last-resort login: the database itself refuses its demotion, suspension and deletion…" |
| `unsuspend` on it | nothing to refuse — the row was never allowed to be suspended, and the trigger still refuses the write | — | 200 | an idempotent no-op, so the console cannot be talked into a "fix" that is really a write |
| `set_role` away from `admin` | `adminSetRole` → `guardNotProtectedAccount($target, 'demoted')` (`:2000`), reached only when `$role !== User::SYSTEM_ROLE` | `protected_account` | 403 | the same sentence with *demoted* in it |
| `set_role` to `admin`, already `admin` | no guard binds: the word is unchanged | — | 200 | a no-op rather than a locked door, which is what makes the action safe to re-run |
| `set_verified = false` | `adminSetVerified` → `guardNotProtectedAccount($target, 'un-verified')` (`:2024`) | `protected_account` | 403 | **only the revocation is refused**, and that is the correction to this table's first draft: an unverified base account cannot sign in while `CF_REQUIRE_VERIFIED_LOGIN` is on, so switching the badge off builds a lockout out of a setting nobody meant as one. Switching it on stays available — it is how a mailbox that would not accept a code gets marked proved. |
| a second bootstrap | `AuthService::createSystemAccount` → `PlatformAccountExistsException` | `already_bootstrapped` | 410 | "The platform account already exists." Raised in the service, not the controller, so a caller that reaches the service directly gets the same answer. |
| self-promotion by an administrator | the trigger, and `adminSetRole`'s word check before it | `protected_account` / `23505` | 403 | the same refusal an admin gets for anybody else |
| the same five writes at `psql` | `account_users_protect_system` | — | `42501` / `23505` | the trigger's own string, which never reaches a browser |
| ops `/admin/users` and `/admin/users/:id` | `UserAdminService` + `admin-user.ejs` | — | 200 | the row is labelled *platform account* and renders no suspend, no demote, no delete, and no kit count it has not read |

Each refusal writes one line, `[account] ERROR refused <action> on the platform account user_id=<id>`, with no email
and no peer address, following the redaction rules in `docs/CONVENTIONS.md`.

**The other half of the bug, fixed in the same pass:** `adminSetRole` used to check only that the target word was in
`User::ROLES`. There is now a **last-admin guard** independent of `is_system`
(`guardNotLastAdmin`, `AuthService.php:2450`), refusing a demotion or suspension that would leave the console with
nobody able to sign in. What it counts is the honest number rather than the obvious one:
`UserRepository::countAdmins(true)` — `role = 'admin' AND is_suspended = false AND is_verified = true`. A base
account born `PENDING_VERIFICATION` holds the word and cannot open the door, so counting the word would have let an
operator demote the last *usable* administrator while the guard reported two. The refusal says which state is in the
way and names the user_id to confirm; `CF_GUARD_LAST_ADMIN=false` is the documented escape hatch for a fixture host,
and turning it off changes this service only — the database still refuses everything about the base row.

---

## 6. MFA and the recovery kit

A correction to the brief's wording. "Forced MFA" is not TOTP on this estate: `account.user_mfa` carries
`is_enabled`, `required_for_roles TEXT[]`, and `default_channel IN ('email','sms')` (`db/schema.sql:115-125`), driven
by `CF_MFA_DEFAULT_CHANNEL` and `CF_MFA_SMS_ENABLED` (`AuthService.php:744,754`) — one-time codes delivered by
`notify`. And `docs/test-urls.md` §6 records that **SMS is a stub on Azure**, so an SMS second factor there is a
fiction. `AuthService.php:583` also notes the old `CF_MFA_REQUIRED_ROLES` arm was deliberately replaced by a gate
that reads the grant, not the word.

So the base account is enrolled in this order, and the order is what the code could actually open on this build
(Stage 1.5 measured each rung rather than assuming them):

1. **Email OTP** — the standing second factor, and the one `createSystemAccount()` enrols:
   `enableMfa($user, 'email', …)`, with SMS added only if the operator supplied a number *and*
   `CF_MFA_SMS_ENABLED` is on. This is what a bootstrap on Azure has to work with, because SMS there is a stub.
2. **A passkey** — `account.passkeys` exists and `registerPasskey()` stores a credential, but the enrolment door
   is shut by `CF_PASSKEYS_ENABLED=false` (`services/account/.env.sample:114`), which answers
   403 `passkeys_disabled` "Passkeys are not enabled for this deployment."; and even with enrolment on,
   `verifyPasskeyLogin()` throws 501 `passkey_login_unavailable` — "Passkey sign-in is not available yet" —
   because no WebAuthn assertion verifier has been written. **The design's "passkey first" is therefore not
   implementable today**, and pretending otherwise in a runbook would be worse than the gap: an operator who
   believes the platform account is device-bound will not notice that nothing is. It becomes rung 1 the moment a
   verifier lands, and no schema change is needed for that — which is why the enrolment call is written to accept
   the channel rather than waiting for it.
3. **Ten recovery codes**, the last resort when the mailbox is lost. `RecoveryCodeRepository::KIT_SIZE = 10`, a
   constant rather than a setting: a sheet is one thing, and a key that could quietly shrink it to two is not a
   safety control.

The codes copy the reset-token construction exactly, because it is already right: `bin2hex(random_bytes(8))` —
sixteen hex characters, 64 bits — printed as four groups of four so a hand can copy one without losing a digit
(`AuthService::formatRecoveryCode`), with only `sha256(code)` stored, one use each, and the raw value in no log
line and no column. A mint voids the outstanding set first (`voidAll`), so rotating cannot leave two live sheets
with different printed pages; `CF_RECOVERY_CODE_VALID_DAYS=0` means the kit never expires by calendar, because a
sheet that expired quietly is a sheet that fails on the night it is needed.

**A code is not a scoped credential, and the build stopped short of this section's first draft.** The draft said one
code buys "one password change plus one MFA reset, logged and mailed". What is built is simpler and weaker in one
respect: `verifyMfaChallenge()` (:1071) hands the value to `spendRecoveryCode()` (:2349), which consumes it, cancels
the outstanding login OTP so a spent sheet cannot share a sign-in with a live code, and mints a session marked
step-up. From that session the holder uses the ordinary password and MFA paths like any other administrator —
nothing in the spend itself forces either write. The event produces one ERROR line,
`recovery code spent user_id=… codes_left=…`, the console's `status` read reports how many were spent in the last
twenty-four hours, and — since the evidence review caught the first draft over-promising it — a mail. The paragraph
below is what is actually built, because a mail was a poor thing to promise in the abstract: the scenario the kit
exists for is a mailbox nobody can open, so a notice sent only to that mailbox is a notice nobody reads.
`spendRecoveryCode()` therefore calls `notifyRecoverySpend()`, which writes to the account's own address and, when
`CF_RECOVERY_ALERT_EMAIL` is set, a copy to that second address as well. The subject names the event; the body states
`codes_left` of `KIT_SIZE` and separates "this was you" from "this was not you" into the two actions each needs —
rotate when you are calm, rotate and reset the factor now when you are not. The mail never carries a code, a printed
grouping, a token or a link. It runs last, after `consume()`, the session and the log line, so the notice is a
report of a recovery rather than a step in it: a bounce logs
`recovery-code notice undeliverable user_id=… copy=…` at ERROR and the sign-in stands, because undelivering a warning
is not a reason to undo a legitimate recovery — the same rule the password-change notice already follows
(`AuthService.php:1924`). The alert is a loudness control, not the safety net: the safety net is that a spent code is
spent once, is stored only as a digest, and is counted in `status`. `CF_RECOVERY_MAX_ATTEMPTS` (default 5) is what
closes the door on guessing one. Stage 1.19 proves all of it, including that a failed send leaves the token marked
`used` and the session minted.

Note what "cannot be removed" costs, and say it plainly in the runbook: **there is no support path back in.** No
vendor holds this password. If the holder, the passkey, the mailbox and the printed kit are all gone, the only way
back is SQL as `acco_owner`, which is also the honest limit of §2 — whoever holds that login can drop the trigger.
The kit is not a formality.

---

## 7. Environment keys

Each service's `.env.sample` documents every key the code reads with its default — a requirement, not a courtesy
(`docs/CONVENTIONS.md`, "Configuration").

| Key | Service | Default | Note |
|---|---|---|---|
| `CF_OPS_BOOTSTRAP_TOKEN` | account | **none** | Added. No committed default; an unset value answers `bootstrap_disabled` 503 and a value under 32 characters answers `bootstrap_weak`, so the door is closed by a mistake rather than opened by one. Set it once, use it once, then remove it from the app settings — `GET /api/internal/system-account` keeps working without it, which is the whole reason the read and the mint are separate doors. |
| `CF_RECOVERY_CODE_VALID_DAYS` | account | `0` | Added. `0` means the printed sheet never expires by calendar. Set a number only if rotation is a scheduled, watched action. |
| `CF_RECOVERY_MAX_ATTEMPTS` | account | `5` | Added. Wrong-code guesses per window before the recovery path blocks; it was already read by `spendRecoveryCode()` and undocumented, which is the one way a `.env.sample` can fail the estate's own configuration rule. |
| `CF_RECOVERY_ALERT_EMAIL` | account | **empty** | Added. A second address that is copied on the "a recovery code was spent" mail, alongside the account's own. Empty is a working default — the holder is told either way — and it exists because the scenario the kit is for is a mailbox nobody can open, so the only reader of the warning may be the person the warning is about. Set it to a mailbox someone checks, and never to the address it is meant to check up on. |
| `CF_GUARD_LAST_ADMIN` | account | `true` | Added. The escape hatch of §5, documented because a guard nobody can turn off is a guard that gets worked around in SQL. |
| `CF_OPS_BASE_EMAIL` | `tools/ops-base.mjs` only | **none** | The mailbox the platform account is registered to. There is no default anywhere in code, tests or this document, because §4 of the approval leaves the company address to be confirmed; the tool refuses to run without it and names it as the missing variable. `User::validateSystemAccount()` additionally refuses a fixture-looking address (`@accofinder.test`, `noreply@…`), because this row cannot be deleted to undo the mistake. |
| `CF_OPS_BASE_PASSWORD` | `tools/ops-base.mjs` only | **none** | The initial password, 12–72 characters, checked against the same strength rule the register uses. Set it from a blind prompt — `Read-Host 'platform password' -AsSecureString`, converted to a string into `$env:` for the one run, then removed — never as an argument and never as an App Setting; the commands are in the header of `tools/ops-base.mjs`. |
| `CF_OPS_BASE_FULL_NAME` | `tools/ops-base.mjs` only | `AccoFinder` | The display name on the row. The one of the four with a default, and the only one where a default is harmless: it is a label, not an identity, and it can be changed afterwards. |
| `CF_OPS_BASE_PHONE` | `tools/ops-base.mjs` only | empty | Supplies it and `CF_MFA_SMS_ENABLED` is on, and the SMS backup channel is enrolled too; leave it out and the factor is email alone, which is the honest shape on Azure. |
| `CF_INTERNAL_SECRET` | all | none | Unchanged. Already refuses on empty, and the bootstrap depends on it, so it must be set before Stage 1 can run anywhere. |

`CF_RECOVERY_CODES` is **not** a key, and this section's first draft invented it: a kit is ten codes because
`RecoveryCodeRepository::KIT_SIZE` says so, in the same place the code's shape is defined. A setting that could
shrink the sheet to two is not a safety control, it is an outage waiting for a typo.

No key in this file holds a value that may be committed. The real ones live in
`C:\Users\hp\Desktop\accofinder-azure\secrets.txt` and reach a host through `tools/deploy/make-settings-plan.mjs`.

---

## 8. Files touched

**The DDL (`db/`, at the repository root — not `services/account/db/`, which does not exist)**
- `db/schema.sql` — the `is_system` column on `CREATE TABLE account.users`, plus the index, the function and the
  trigger, and the two new tables, so a fresh install gets what a migrated one has.
- `db/migrations/2026-12-20-base-account.sql` (187 lines) + `2026-12-20-base-account.rollback.sql` (55) — §3, with
  the grants the file owes its own tables.

**account (PHP)**
- `src/Models/User.php` — `isSystem` on the model: constructor, `fromRow()`, `toStaffRecord()`, so ops and the staff
  view can see it; `SYSTEM_ROLE`; `validateSystemAccount()`; `normalizePhone()` reused rather than duplicated.
- `src/Repositories/UserRepository.php` — `is_system` in `COLUMNS` and in the create path, `findSystem()`, and
  `countAdmins(bool $requireVerified)` for §5's guard.
- `src/Repositories/SessionRepository.php` — the session projection carries the flag, so `cf_session` → identity
  card states `isSystem` on every desk.
- `src/Repositories/RecoveryCodeRepository.php` — **new**, 197 lines, one class per file, SQL only, parameterised:
  `KIT_SIZE`, `digest()`, `newKitId()`, `mint()`, `consume()`, `exists()`, `countValid()`, `countUsedWithin()`,
  `kits()`, `voidAll()`. `final`, and single-use by construction: `consume()` is one UPDATE carrying its own
  eligibility in the WHERE clause, so the statement returning one row *is* the spend — there is no read-then-write
  window for a second request to slip into.
- `src/Repositories/PlatformAccountExistsException.php` — **new**, 35 lines: the 410 as its own type, because
  `email_taken` and `already_bootstrapped` send an operator in opposite directions.
- `src/Services/AuthService.php` — `createSystemAccount()` (§4, one transaction), `guardBootstrapToken()`,
  `systemAccount()`, `recoveryKitState()`, `mintRecoveryKit()`, `rotateRecoveryKit()`, `spendRecoveryCode()` and the
  login arm that accepts a code; `adminSetRole` / `adminSetSuspended` / `adminSetVerified` refusing on `isSystem`,
  the last-admin guard, and `adminSetEmail()`.
- `src/Controllers/InternalController.php` — `bootstrapSystemAccount()`, `systemAccountState()`,
  `rotateRecoveryKit()`, `bootstrapToken()`; the `set_email` action and the forwarding of the second secret.
- `src/Core/App.php` — the three routes, next to the internal block that already exists.
- `.env.sample` — the five keys of §7, each with its default and its reason.
- `tests/run.php` — the base-account migration joins the rebuild order, and the catalog gate refuses to run if the
  trigger, the index or any of the five grants is absent.
- `tests/harness.php` — `RecoveryCodeRepository` wired into `service()`.
- `tests/cases.php` — Stage 1.1 … Stage 1.18, 1 427 added lines, no existing case weakened.

**ops (Node)**
- `src/core/IdentityClient.js` — the state door read (`systemAccount()`), `isSystem` surviving the projection and
  the 60-second cache, and the peer's refusal code passed through instead of flattening to a 502.
- `src/services/UserAdminService.js` — `ACTIONS` unchanged; the row projection carries `is_system`; a protected
  refusal surfaces as the account service's code and sentence.
- `src/views/admin-user.ejs`, `src/views/admin-users.ejs` — the base account renders as *platform account* with no
  action that could unmake it, the kit shown in the four states the desk can actually be in (sheet with codes /
  sheet with none / no sheet printed / read failed), and an unreadable sheet never rendered as a count.
- `src/core/Config.js` — nothing read for Stage 1; `isSystem` arrives on the payload, not in a vocabulary.
- `test/platform-account.test.js` — **new**, 310 lines, 9 cases.

**tools**
- `tools/ops-base.mjs` — **new**, 346 lines: `status` · `bootstrap` · `set-email` · `rotate-kit`. Environment only,
  no value on a command line, `--yes` for every write, secrets reported as name + length + sha256 prefix.

---

## 9. Deploy order

The rule the estate already follows (`docs/auth-account-recovery.md` §9): **the migration goes before the code that
reads the column.** Nothing in this list has been run: Stage 1 is implemented and tested locally, and the deployment
sequence is written up in `docs/ops-stage-1-evidence.md` §9 with its gates and its approval boundaries.

0. **Rehearse on a copy before touching the live schema.** `node tools/rehearse-base-account.mjs --target`, then
   without `--target` for the row audit, then `--yes-write` for the whole rehearsal: both files applied on top of the
   accounts that already exist, sixteen guard probes inside one rolled-back transaction, both rollbacks, and the
   apply time — which is the number that says how long the sign-in page is unreachable. It refuses any target that is
   loopback-unproven or whose database name a service config already reads. Proven on 127.0.0.1 and described in
   `docs/p1-base-admin-safety-plan.md` §7.

1. Apply `db/migrations/2026-12-20-base-account.sql` through the tool that owns this shape —
   `node tools/db-apply.js --allow-remote --file db/migrations/2026-12-20-base-account.sql`, with the admin login in
   the environment rather than on a command line, exactly as `tools/deploy/apply-2026-12-18.sh` does it. One file,
   one transaction: a failure rolls back whole. The Azure Postgres is firewall-gated by client IP, so confirm a TCP
   connect to 5432 first — a timeout there is the firewall, not the credentials.
2. Verify the shape from the catalogue, not from the exit code: the column, the index, the function, the trigger,
   the two tables and the five grants. Once the migration is committed, `bash
   tools/deploy/verify-schema-2026-12-20.sh` includes it automatically — `tools/verify-production-schema.mjs`
   enumerates `git ls-files db/migrations` and lists an untracked file as excluded rather than counting it.
   Then the check that matters, which no catalogue read can make: that the trigger actually answers a write.
3. Deploy `account`. Nothing else changes behaviour yet; every existing desk reads `is_system` as false.
4. Deploy `ops` once `isSystem` is in the payload it already receives.
5. Run `node tools/ops-base.mjs bootstrap --yes`. **This is the point of no casual return:** after it, the endpoint
   answers 410 and the row is permanent.
6. Open the confirmation mail and enter the code. Until that happens the account exists but cannot sign in, and
   §5's last-admin guard keeps binding — which is the intended reading, not a bug to route around.
7. Print the kit, store it away from this machine, and enrol a passkey *only if* §6's two blockers are gone;
   otherwise say in the runbook that the second factor is an emailed code.
8. Remove `CF_OPS_BOOTSTRAP_TOKEN` from the app settings. `node tools/ops-base.mjs status` keeps working without it.

Stage 1 is done when §10 is observed on the live site. Nothing here is deployed by this document.

---

## 10. Proof lines

Measured on the running site, in a browser, not asserted by a suite.

1. Signing into `ops.accofinder.com` with the base account, email, password and second factor, lands on the console.
   Today this is impossible — there is no account that can. **This is the stage.**
2. From a second, ordinary `admin` account, `/admin/users` shows the base row with no action buttons, and a
   hand-posted `set_role` to `seeker` returns 403 `protected_account`.
3. In `psql` as `acco_owner`, `DELETE FROM account.users WHERE is_system` errors `42501 the AccoFinder base account
   cannot be removed`, and `UPDATE ... SET is_suspended = true` errors likewise.
4. The base account's own holder cannot self-demote: the same 403, and the same `42501` behind it.
5. A second bootstrap call returns 410 `already_bootstrapped`.
6. Demoting the *last* ordinary admin — with the base account signed out — is refused with a message naming the last
   admin as the reason.
7. A recovery code restores access after the passkey and the mailbox are both simulated as unavailable, and the
   event appears in the audit log and in the mail to the holder.
8. The estate's own regression check: no other account's sign-in, invite or recovery behaviour changed. The dev
   landlord and provider seed accounts still sign in as before.

Lines 2–5 are the *only* novel risk: §3.1 already proved the database refuses them, so what remains to be shown on
the live site is that the code path in front of the trigger answers cleanly instead of leaking a `42501` string into
a JSON error. Everything else still has to be built.

**Measured locally, 2026-12-20, so nobody has to take the list on faith.** Lines 2–5 and 7–8 above were run against a
throwaway estate — `accofinder_authtest` on `127.0.0.1:5433`, `services/account` listening on `127.0.0.1:8321` with
the console mail and SMS transports, and an RFC 2606 `.invalid` mailbox so no message could reach a person. The
capture is `.scratch/baseproof/proof-3.log`, summarised command by command in `docs/ops-stage-1-evidence.md` §6:
bootstrap, the printed sheet, the sign-in door answering 403
`account_unverified` for the right password and 401 for a wrong one, the 410 on a second call, the controlled address
move, a rotation refused on a wrong token and accepted on the right one, and four direct SQL writes as `acco_owner`
each refused with `42501`. Line 1 is the live-site half only: it needs the company mailbox, which §4 of the approval
leaves to be confirmed.

---

## 11. What this does not do

It does not protect against whoever holds the `acco_owner` database login, which on this estate is the same
credential that can drop the trigger — see §6 for the honest version of "cannot be removed". It does not create any
staff account, grant any permission, or split ops from the property desks. It does not make a leaked `cf_session`
impossible; the cookie's `SameSite=Lax` and origin posture is unchanged and still carries the caveat
`docs/CONVENTIONS.md` records for itself. And it does not survive a hostile deploy on its own — the trigger is
Postgres's promise, while `db/schema.sql` is the repo's promise, and §3 is the only reason both are edited together.
