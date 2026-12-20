# Stage 1 · the evidence

This is the measured half of `docs/ops-stage-1-base-account.md`. The design doc says what the base account is for;
this file says what was built, what was run, what each run answered, what went wrong on the way, and what is still
open — so the decision about deploying it can be made from numbers rather than from confidence.

**Nothing here touched a production system.** The approval that authorised this stage (`§6`) withheld permission to
apply migrations to production, create the real base account, write Azure App Settings, read or print production
credentials, rotate `CF_INTERNAL_SECRET`, push commits, trigger deployments, alter production records, or send real
mail, and every one of those withholdings was honoured. What was run instead: a throwaway Postgres database
(`accofinder_authtest` on `127.0.0.1:5433`), a throwaway `php -S` server on `127.0.0.1:8321`, throwaway secrets that
belong to that process, and a throwaway mailbox domain (`.invalid`, which cannot receive). Mail and SMS went to the
console transport, so no message left this machine. The logs are under `.scratch/baseproof/`, which `.gitignore:36`
excludes; `§11` below is the command list that regenerates them.

---

## 1 · Files

Modified, with the diff measured by `git diff --numstat` (added/removed):

| File | + | − | What the change is |
| --- | ---: | ---: | --- |
| `db/schema.sql` | 130 | 0 | `is_system`, the partial unique index, the trigger function, `account.recovery_code`, `ops.staff_account`, and their grants — the same shape the migration carries. |
| `services/account/.env.sample` | 32 | 0 | Five keys and their comments: `CF_OPS_BOOTSTRAP_TOKEN=` (empty, no default), `CF_RECOVERY_CODE_VALID_DAYS=0`, `CF_RECOVERY_MAX_ATTEMPTS=5`, `CF_GUARD_LAST_ADMIN=true`, `CF_RECOVERY_ALERT_EMAIL=` (empty). The comment block names the three doors the second secret opens, and says to remove it after the sheet is printed. The four operator inputs the tool reads (`CF_OPS_BASE_EMAIL`, `_PASSWORD`, `_FULL_NAME`, `_PHONE`) are deliberately *not* here — they belong to no service. |
| `services/account/src/Core/App.php` | 9 | 0 | The three routes at `:213-215`. |
| `services/account/src/Controllers/InternalController.php` | 114 | 3 | `bootstrapSystemAccount` :225, `systemAccountState` :247, `rotateRecoveryKit` :275, plus the `set_email` action and `bootstrapToken()`. |
| `services/account/src/Models/User.php` | 75 | 0 | `SYSTEM_ROLE`, `isSystem`, `validateSystemAccount()` (the fixture-address rule lives here), the flag on `toStaffRecord()`. |
| `services/account/src/Repositories/PasskeyRepository.php` | 5 | 1 | One argument and four comment lines. `parsePgTextArray()` (:112) called `str_getcsv($inner, ',', '"')`, which PHP 8.4 deprecates; the call now passes `'\\'` explicitly. That is today's default, so the change silences the warning without altering what a transports array parses to — see §7 item 8 for why it was left alone in the first run and taken up in the second. |
| `services/account/src/Repositories/UserRepository.php` | 84 | 5 | `is_system` in both projections and both INSERTs, `findSystem()`, `PlatformAccountExistsException` on the index, `countAdmins(bool $requireVerified)`. |
| `services/account/src/Repositories/SessionRepository.php` | 7 | 1 | `is_system` carried onto the session payload so a desk cannot infer it from the role word. |
| `services/account/src/Services/AuthService.php` | 610 | 3 | `createSystemAccount` :2073, `guardBootstrapToken` :2185, `mintRecoveryKit` :2223, `rotateRecoveryKit` :2270, `spendRecoveryCode` :2349, `notifyRecoverySpend` :2429, `guardNotProtectedAccount` :2465, `guardNotLastAdmin` :2498, and the three admin writers that now call them. |
| `services/account/tests/cases.php` | 1527 | 0 | Stage 1.1 … Stage 1.19 (`:2542`, `:2596`, `:2637`, `:2711`, `:2772`, `:2812`, `:2858`, `:2958`, `:3008`, `:3033`, `:3069`, `:3113`, `:3228`, `:3270`, `:3361`, `:3470`, `:3592`, `:3716`, `:3808`). |
| `services/account/tests/harness.php` | 2 | 0 | `RecoveryCodeRepository` added as the sixteenth positional collaborator. |
| `services/account/tests/run.php` | 71 | 2 | Rebuilds the schema from `db/schema.sql` + the three migrations it names — auth-hardening, sign-in handoff, base-account (`db/migrations/` holds twenty-one forward files and five rollbacks in all; the suite replays these three because they are the ones whose objects the account service reads) — checks the base-account columns/grants, asks the catalogue whether the trigger is live before case 01 runs, and adds `--only=`. |
| `services/ops/src/core/IdentityClient.js` | 63 | 0 | `systemAccount()` :245 (one secret, degrades to a card) and `is_system: IdentityClient.flag(...)` :342. |
| `services/ops/src/services/UserAdminService.js` | 37 | 3 | Passes a peer's 403 through with its own code instead of rewriting it as a local fault. |
| `services/ops/src/views/admin-user.ejs` | 64 | 1 | The platform branch: no remove/suspend/demote control, the verification state named, the kit card. |
| `services/ops/src/views/admin-users.ejs` | 8 | 1 | The row label, from the flag rather than the role word. |

New:

| File | Lines | What it is |
| --- | ---: | --- |
| `db/migrations/2026-12-20-base-account.sql` | 187 | Appendix A, verbatim. |
| `db/migrations/2026-12-20-base-account.rollback.sql` | 55 | Appendix B, verbatim. |
| `services/account/src/Repositories/RecoveryCodeRepository.php` | 197 | `KIT_SIZE = 10`, `mint`, `consume`, `exists`, `countValid`, `kits`, `voidAll`, `countUsedWithin`, `newKitId`, `digest`. |
| `services/account/src/Repositories/PlatformAccountExistsException.php` | 35 | The 410 `already_bootstrapped`, so "a row exists" is a distinct answer from "the email is taken". |
| `services/ops/test/platform-account.test.js` | 310 | Nine cases: the flag reaches the rendered row; a peer 403 keeps its code; the state door reads with one secret and degrades honestly; the sheet reads only for the account that has one; a refused write is audited with the peer's sentence; the platform page carries nothing that could unmake it; an ordinary admin's page keeps every control; an unproved mailbox is said so with the one allowed action; an unreadable sheet is reported as unreadable, not empty. |
| `tools/ops-base.mjs` | 346 | `status` · `bootstrap` · `set-email` · `rotate-kit`. Environment-only, `--yes` for every write, secrets reported as name + length + first eight of their sha256. |
| `docs/ops-console-brief.md` | 323 | The console brief; §2.5 rewritten against the build, twice — once to withdraw the mail the build did not have, once to describe the one it now does. §4's source table was corrected again after the Stage 2 measurements (see `docs/ops-stage-2-approvals-inbox.md` §2.4) and is not part of the Stage 1 commit. |
| `docs/ops-stage-1-base-account.md` | 498 | The design doc; §4–§10 rewritten against the build, with §6's recovery paragraph and §7's key table carrying the spend notice. |

**Not part of Stage 1**, dirty in the same working tree from other work and deliberately unclaimed here:
`docs/deploy-azure.md`, `services/chat/app/core/config.py`, `services/ops/src/core/Config.js`,
`services/payments/src/core/Config.js`, `services/portal/*`, `services/provider/*`, `services/staff/*`,
`services/web/*` (Config, Template, UrlBuilder, two views, `compare-view.test.js`, the untracked
`test/asset-version.test.js`), the `.env.sample` files beside them, `tools/db-apply.js`,
`tools/deploy/verify-2026-12-18.mjs`, and the same-date-but-earlier `tools/verify-production-schema.mjs` with
`tools/deploy/verify-schema-2026-12-20.sh`. A Stage 1 commit should name the twenty-four files in the two tables
above — sixteen modified, eight new, this document aside — and nothing else.

---

## 2 · The fifteen measurements the approval asked for

Each row is the requirement as written in §5, the case that measures it, and the answer that came back. Case numbers
are as printed in `.scratch/baseproof/account-suite-transaction.log`; the operator run is
`.scratch/baseproof/proof-3.log`.

| # | Requirement | Measured by | The answer |
| --- | --- | --- | --- |
| 1 | Successful initial bootstrap | Stage 1.1 · case 45 · proof §"bootstrap, and the sheet it prints" | One `users` row, `role=admin`, `is_system=true`, `is_verified=false`, `status=PENDING_VERIFICATION`; one `user_mfa`; ten `recovery_code` digests; one `otp_codes`; **zero sessions**; one mail; the printed payload contains no token, no password, no code. A public `register()` carrying `is_system => true, role => 'admin'` still lands `is_system=false, role='seeker'`. |
| 2 | Rejection of missing or incorrect bootstrap secrets | Stage 1.2 · case 46 · proof §"rotation, with and without the second secret" | Four causes, four answers: unset setting → 503 `bootstrap_disabled`; shorter than 32 → 503 `bootstrap_weak`; header absent → 403 `bootstrap_token_missing`; header wrong → 403 `bad_bootstrap_token` (measured live: `HTTP 403 · bad_bootstrap_token`, exit=1). |
| 3 | Rejection of repeated bootstrap attempts | Stage 1.3 · case 47 · proof §"a second bootstrap is refused" | A second call **at a different address**, so the refusal can only have come from the one-platform-account rule and not from `UNIQUE(email)`: 410 `already_bootstrapped`, the sentence naming that it was "created once" and pointing at the recovery path, one `users` row, ten codes, the original id untouched. The same refusal is asserted through the mounted controller — real `Request`, both headers, `status()` and `errorCode()` — and with the second secret withheld it is *still* 410, which is the ordering decision in §4. Live: `already  this estate has its platform account, so nothing was created and no second one is possible (the users_one_system index)`, exit=1, `is_system=1` with one kit and ten live codes — the check after the rotation below reads `total=20 valid=10 voided=10 kits=2`, which is what a rotation is supposed to look like. The same case reads the state door with one secret and gets the row, the counts and the kit id shape, with no token and no digest in the body. |
| 4 | Password hashing and login | Stage 1.4 · case 48 · proof §"the public sign-in door" | The digest is the service's own scheme — argon2id at `m=19456,t=2,p=1` — produced by the same `hashPassword()` every other password uses. Sign-in on the created row: correct password → 403 `account_unverified`; mistyped → 401 `invalid_credentials`. Two different answers is the proof the credential was checked first. |
| 5 | Passkey enrolment and verification | Stage 1.5 · case 49 | Measured, not assumed. With the default `CF_PASSKEYS_ENABLED=false`, enrolment refuses 403 `passkeys_disabled` and stores nothing; with the flag on, the credential row is stored (`cred-stage1` reads back) and sign-in on it refuses 501 `passkey_login_unavailable`, minting **no session** and leaving the credential untouched. There is no WebAuthn assertion verifier in this build, so nothing here is device-bound. |
| 6 | Email OTP verification | Stage 1.6 · case 50 | The confirmation code the bootstrap queued verifies once, flips `is_verified`/`email_verified_at`, moves `status` out of `PENDING_VERIFICATION`, and a second spend of the same code is refused. |
| 7 | Recovery-code generation and single-use behaviour | Stage 1.7 · case 51 · proof §"rotation" | Ten codes, `^[0-9a-f]{4}(-[0-9a-f]{4}){3}$`, stored only as 64-character sha256 hex — no printed value appears anywhere in the table. One spend opens the door and marks exactly one row `used`; spending it again answers 400 `invalid_mfa_code` with the same words a code that never existed gets; a rotation voids the outstanding set (`10 voided`, `kits=2`, `valid=10`) and the retired page "is waste paper now". |
| 8 | Deletion rejection | Stage 1.8 · case 52 · proof §"the four writes" | Refused by the service, refused by raw SQL as `acco_owner` (`42501 · the AccoFinder base account cannot be removed`), and refused when it arrives as a cascade from a parent table. |
| 9 | Demotion rejection | Stage 1.9 · case 53 · proof | `adminSetRole` refuses 403 `protected_account`; `UPDATE … SET role='staff'` refuses `42501 · the role of the AccoFinder base account is fixed`. |
| 10 | Suspension rejection | Stage 1.10 · case 54 · proof | `adminSetSuspended` refuses 403 `protected_account`; `UPDATE … SET is_suspended=true` refuses `42501 · the AccoFinder base account cannot be suspended`; the account still signs in afterwards, because the row never changed. |
| 11 | Removal of the protected status | Stage 1.11 · case 55 · proof | `UPDATE … SET is_system=false` refuses `42501 · the base account cannot be made ordinary`, and an ordinary row attempting to become the platform account refuses `23505 · only one platform account may exist`. No code path in `UserRepository` writes the column on UPDATE at all. |
| 12 | Normal password and email updates | Stage 1.12 · case 56 · proof §"the controlled address move" | Password change works on the protected row (the trigger permits `password_hash`, and `status` is generated from `is_suspended`/`is_verified`, so there is nothing else to guard). `set_email` moves the mailbox, clears verification, and kills every live session — measured: after the move, the *old* address answers 401 `invalid_credentials` for both a correct and a mistyped password, so the door gives an asker nothing to compare. |
| 13 | Ordinary employee creation and deletion | Stage 1.13 · case 57 | Manager/housekeeper/agency invites and an ops staff row are created, suspended and deleted by the same service calls that the platform row refuses. After all of it `is_system` still counts exactly one. |
| 14 | Permission assignment and immediate revocation | Stage 1.14 · case 58 | `ops.staff_account.permissions` is compared **inside Postgres** (a `TEXT[]` arrives over PDO as a literal, so a PHP comparison would test this file's parser, not the column). Assigned tokens read back exactly; `SET permissions = '{}'::text[]` is one write the next read sees, which is why the authority lives in `ops` and not in the identity payload — no 60-second cache to wait out. Granting a desk leaves `is_system` untouched. `role_bundle='owner'` is refused `23514` on both INSERT and UPDATE: there is no bundle that promotes an employee into the permanent account. A second live clerk on the same mailbox is refused `23505` naming `staff_account_work_email_live`, and moving the first to `status='ended'` frees it. |
| 15 | Migration rollback | Stage 1.15 · case 59 | The rollback file runs top to bottom over a database that has the objects: the column, the index, the function, the trigger, `account.recovery_code` and `ops.staff_account` are gone, `account.users` rows survive, and a transaction that dies mid-rollback leaves the protection intact. |

Four cases exist that §5 did not ask for, because the reading of §3 turned up requirements it implied, or because the
evidence pass found a promise the build had not kept:

- **Stage 1.16 · case 60 — an administrator cannot promote themselves into the permanent account.** `adminSetRole`
  cannot write `is_system`; the UPDATE path does not accept the column; an attempt to reach the flag by SQL answers
  23505 from the trigger. §3's "do not allow another employee or administrator to promote themselves" is closed at
  every door, including `psql`.
- **Stage 1.17 · case 61 — the last live administrator cannot be locked out.** This is the case that found the
  `countAdmins` bug in §7 below.
- **Stage 1.18 · case 62 — a bootstrap that dies halfway leaves no platform row at all.** Proven by mutation, not by
  assertion; see §6.
- **Stage 1.19 · case 63 — a spent recovery code tells a human, and the telling cannot undo the spend.** Added in the
  fix round, because item 9 below found two documents promising a mail that nothing sent. It is the case that makes
  §5's recovery paragraph true: two copies in a known order when `CF_RECOVERY_ALERT_EMAIL` is set, one copy when it is
  empty, the body free of any code, grouping, token or URL, both addresses told the same thing rather than two
  versions, and — the part that decides the design — a refused send that leaves the code spent, the session live, and
  an ERROR line naming the undeliverable notice.

---

## 3 · The trigger, and why the guarantee lives there

`account.protect_system_user()` is a `BEFORE UPDATE OR DELETE FOR EACH ROW` trigger on `account.users`
(`account_users_protect_system`). It never consults the actor. That is a decision, not an oversight:
services/account connects as `acco_owner` both locally and on Azure, so a trigger that asked "who is calling?" would
be answering a question the caller is free to lie about. There is also nothing it needs to permit — a holder who
wants a new password or a new address goes through the password and profile paths, which already gate on the current
credential.

Its shape, in the order the code reads it: `DELETE` is handled first and never touches `NEW` (in a PL/pgSQL DELETE
trigger `NEW` is an unassigned record, and reading it aborts *every* ordinary deletion in the platform — that fault
was in the first draft and is recorded in §7); an ordinary row is refused only on the way *into* being the platform
account; the base row is refused on role, suspension, and removal of the flag, and nothing else. Email and password
moves are permitted by design.

Two supporting objects: `users_one_system`, a partial unique index `(is_system) WHERE is_system` — the same shape the
estate already uses for the single platform agency — and the absence of any `is_system` in `UserRepository`'s UPDATE
projections, so the application cannot ask for the write even if the trigger were dropped.

The suite asks the database directly whether the guard is installed, before case 01 runs (`run.php`), because a
missing trigger is the one fault every application-level assertion in Stage 1 would survive: the PHP refusals would
still answer 403, and a green suite would prove nothing about the layer that is supposed to be the guarantee.

---

## 4 · The bootstrap door

`POST /api/internal/system-account` → `InternalController::bootstrapSystemAccount` (:225) →
`AuthService::createSystemAccount` (:2073). The order is: `X-Internal-Token` (controller `guard()`), then the
exists-check, then `guardBootstrapToken()` (:2185), then `User::validateSystemAccount()`, then the writes.

The two secrets are separate on purpose: holding the service-to-service token every desk already carries is not
sufficient to mint the account that cannot be removed. `CF_OPS_BOOTSTRAP_TOKEN` has **no committed default** —
`.env.sample` names it and leaves it empty — and the comparison is `hash_equals()` inside the service rather than in
the controller, so a future door that mints credentials gets the rule by calling the service.

The exists-check deliberately runs before the token check, and that is the one ordering decision worth re-opening
(§10): the 410 is true for anybody who holds `X-Internal-Token`, and it says nothing usable — no row, no address, no
hint of a code. Its value is operational: after the bootstrap, the operator removes `CF_OPS_BOOTSTRAP_TOKEN` from the
environment, and every desk that still has the internal token must be able to learn "this estate is already set up"
without reading a 503 that could also mean "your configuration is wrong".

The account is created `is_verified => false`. The design doc's first draft reasoned the other way — an address the
platform controls needs no proving — and that is backwards for a row nobody can remove: an unproved mailbox is the
one thing standing between "the kit in the drawer is a formality" and "the kit is the only way in". So the row lands
`PENDING_VERIFICATION`, the confirmation code is the second half of the bootstrap, and the printed sheet is what
survives a lost mailbox.

Everything after that is one `Database::transaction()` — user row, profile row, MFA enrolment, kit mint — because
this endpoint refuses to run twice and the trigger refuses to delete the row. A partial bootstrap would be a lockout
with a 410 on the front door. `queueEmailVerification()` stays outside the commit: a message is not a row, and a
queued code must not describe an account that was rolled back.

`tools/ops-base.mjs` is the caller. It reads its four inputs from the environment and nothing else — no Desktop
secrets file, no interactive prompt (a prompt cannot be scripted at three in the morning, and a tool that guesses a
target has been wrong before). Each refusal names the one missing variable. `--yes` gates every write. Secrets are
reported as name + length + the first eight characters of their sha256, never as a value. The email is printed in
full, because the operator supplied it moments earlier in the same command and masking it would hide which row the
printed sheet belongs to while protecting nothing.

---

## 5 · Sign-in, factor, recovery

Signing in as the base account is ordinary sign-in at the account service: the password is checked, then
`guardUnverifiedLogin()` answers 403 `account_unverified` until the mailbox confirms, then the challenge asks for a
factor. There is no parallel authentication path for the platform account, which is the point of not making it a
different kind of row.

The second factor, stated accurately rather than aspirationally: this estate has no TOTP. `account.user_mfa` carries
`default_channel IN ('email','sms')` and SMS is a stub on Azure, and passkeys are measured in §2 row 5 as store-only
with sign-in refusing. So the working order today is **email OTP, then the printed recovery codes**, and no runbook
may describe the base account as device-bound.

A recovery code is answered at the second-factor challenge — `verifyMfaChallenge()` :1071 hands it to
`spendRecoveryCode()` :2349, which calls `RecoveryCodeRepository::consume()`, a single UPDATE carrying eligibility in
its `WHERE`, so the statement that returns one row *is* the spend and two concurrent attempts cannot both win. The
spend then cancels that account's outstanding `login_2fa` codes and mints a session marked step-up; it is **not** a
scoped credential, and it does not itself change the password or reset the factor — the design doc §6 said "one
password change plus one MFA reset, logged and mailed", and the two halves of that sentence were corrected
differently, as §7 item 9 records: the writes are not forced, and the mail was built. What a spend leaves behind is
one ERROR line, `recovery code spent user_id=… codes_left=…`, a notice by mail to the account's own address and to
`CF_RECOVERY_ALERT_EMAIL` when that key is set (§7 item 9, proven by Stage 1.19), and a `recovery` block in the
answer carrying `code_spent`, `codes_left` and `rotate_kit` (true at zero). Codes do not expire by default
(`CF_RECOVERY_CODE_VALID_DAYS=0`) because a kit is printed and put in a drawer, and a kit that expired in twenty
minutes is a kit nobody can use; rotation is an explicit action. `CF_RECOVERY_MAX_ATTEMPTS=5` bounds guessing, and a
spent code answers with the same 400 `invalid_mfa_code` words as a code that never existed, so a stolen sheet cannot
be walked to find the square that still works.

---

## 6 · The runs, as they came out

Runs are listed in the order they happened, and a green line below can therefore predate an edit that was made after
it. The last block — **the fix round** — is the tree as it stands, and its `63 passed, 0 failed` is the number to quote.

**Account suite** — `.scratch/baseproof/account-suite-transaction.log`:

```
schema rebuilt from the files on disk: db/schema.sql (2.09s) + the auth-hardening migration (0.05s) + the sign-in handoff migration (0.01s) + the base-account migration (0.01s)
62 passed, 0 failed in 143.9 s (database accofinder_authtest, 3303 queries)
```

Stage 1 is cases 45–62 and all eighteen PASS. Cases 01–44 are the pre-existing identity suite; none was weakened,
skipped, or edited to accommodate the new ones (`git diff` on that file adds 1427 lines and removes 0).

The whole sweep was run a **second time after the mutation below**, on the restored tree, so the report does not rest
on a green run that predates an edit: `.scratch/baseproof/account-suite-final.log` ends
`62 passed, 0 failed in 224.8 s (database accofinder_authtest, 3303 queries)`. The query count matching the first run
exactly is the more useful half of that line — a restored file that issued a different number of statements would mean
something in the path changed.

**Ops suite** — `.scratch/baseproof/ops-suite-2.log`: `tests 199 / pass 199 / fail 0 / duration_ms 8456.742`,
exit=0, including the nine `platform-account.test.js` cases.

**Syntax** — `npm run check` in `services/ops`, exit=0 (`.scratch/baseproof/ops-check.log`); `node --check` on
`tools/ops-base.mjs`, `IdentityClient.js` and `platform-account.test.js`; `php -l` on `AuthService.php`.

**The mutation proof, which is the part that makes Stage 1.18 mean something.** A case that passes against correct
code proves nothing about whether it can fail, so `$this->db->transaction(function () …)` was replaced with a bare
`(function () …)()` — same statements, same order, no transaction — by `.scratch/baseproof/mutate.mjs apply`:

```
  62  FAIL  a bootstrap that dies halfway leaves no platform row at all the row that was written first is not there either: expected "0", got "1"
0 passed, 1 failed, 61 not run (--only=Stage 1.18) in 3.8 s (database accofinder_authtest, 26 queries)
```
(`.scratch/baseproof/mutation-1.18-fails.log`)

Then `node .scratch/baseproof/mutate.mjs revert`, and the file's sha256 was compared against the pre-mutation backup:
`959758f43b72dab21f62ca7214371414cd5f599d2f02d84ead0e02fe4f2ce3a0` on both, i.e. the source is byte-identical to the
file that was tested at 62/62. Re-run:

```
  62  PASS  a bootstrap that dies halfway leaves no platform row at all  3442 ms
1 passed, 0 failed, 61 not run (--only=Stage 1.18) in 3.4 s (database accofinder_authtest, 61 queries)
```
(`.scratch/baseproof/mutation-1.18-pass.log`)

**The operator run** — `bash .scratch/baseproof/run-proof.sh > .scratch/baseproof/proof-3.log`: a fresh database with
no platform row (control), `status`, `bootstrap` without `--yes` (exit=2), with an empty `CF_OPS_BASE_EMAIL`
(names the one variable), with a fixture address (refused), then the real bootstrap, `status`, the sign-in door, the
refused second bootstrap, `set-email`, the old address's 401/401, a rotation refused for a wrong token, a rotation
that succeeds, `status` showing the retired sheet, two database reads, and the four direct SQL refusals as
`acco_owner`. Twenty commands under seven headings, each with its `exit=` recorded. Codes are masked as `xxxx-xxxx-xxxx-xxxx` in the log — six
masked lines, zero raw codes, checked by re-scanning the file for the code shape.

**The fix round, which is the state the tree is in now.** Everything above was the first submission; §7 items 8 and 9
were then taken up, which changed `AuthService.php` (+48), `PasskeyRepository.php` (+5/−1), `.env.sample` (+7) and
`cases.php` (+100). Two runs bracket that change rather than one:

```
  63  PASS  a spent recovery code tells a human, and the telling cannot undo the spend  1757 ms
19 passed, 0 failed, 44 not run (--only=Stage) in 37.7 s (database accofinder_authtest, 1216 queries)
```
(`.scratch/baseproof/stage-1.19.log` — every Stage 1 case, not only the new one)

```
schema rebuilt from the files on disk: db/schema.sql (1.68s) + the auth-hardening migration (0.05s) + the sign-in handoff migration (0.01s) + the base-account migration (0.01s)
  63  PASS  a spent recovery code tells a human, and the telling cannot undo the spend  2858 ms
63 passed, 0 failed in 161.1 s (database accofinder_authtest, 3405 queries)
```
(`.scratch/baseproof/account-suite-alert.log`). Stage 1 is now cases 45–63, nineteen of them, all PASS, and the
pre-existing 01–44 are untouched. The line that matters for item 8 is what is *not* in that file:
`grep -c "Deprecated:"` returns **0**, against 2 in `account-suite-final.log`.

Ops after the same edit: `.scratch/baseproof/ops-suite-3.log` → `tests 199 / pass 199 / fail 0 / duration_ms 4853.0109`,
exit=0; `npm run check` exit=0 (`.scratch/baseproof/ops-check-2.log`); `php -l` clean on `AuthService.php` and
`PasskeyRepository.php`. The `959758f4…` sha in the mutation proof above was the file at the moment of that proof; it
is not the current file, and the 63/0 sweep — not that sha — is what the tree is green against now.

---

## 7 · What went wrong, and what fixed it

This section exists because the approval asked for failures, not just passes.

1. **The trigger read `NEW` on the delete path.** First draft checked `NEW.is_system` before looking at `TG_OP`; in a
   DELETE trigger `NEW` is an unassigned record, so the function raised `record "new" is not assigned yet` and every
   ordinary account deletion in the platform would have aborted. Found by a standalone probe
   (`.scratch/probe-base-account-trigger.cjs`, 11/11 after the fix), not by the suite, because the probe ran the
   statement against a live database. The branch order in §3 is the fix, and the comment in the migration names the
   fault so nobody "tidies" it back.
2. **`countAdmins()` counted administrators who could not sign in.** `guardNotLastAdmin` asked for
   `role='admin' AND is_suspended=false`, which includes an unverified row. A freshly bootstrapped base account is
   `PENDING_VERIFICATION`, and production runs `CF_REQUIRE_VERIFIED_LOGIN=true` (`.env.sample:129`,
   `docs/deploy-azure.md:765`, default `true` at `AuthService.php:528`), so on the day the bootstrap ran the guard
   would see two admins, release the last ordinary one, and leave a console that nobody could open — the exact
   lockout the brief forbids, arriving one step after the action meant to prevent it. Fixed in the product:
   `countAdmins(bool $requireVerified = false)` at `UserRepository.php:167`, called with the same flag the login door
   reads (`AuthService.php:2458`). Stage 1.17 is the regression case. **This was found by a test, not by reading.**
3. **The proof script's secret mask was a lie.** `run-proof.sh` header said the recovery codes were masked as
   captured. The pattern used GNU sed's `\b` inside `-E`, which on this build does not hold, so the pattern never
   matched and twenty live-shaped codes were written into `proof.log` and `proof-2.log`. Caught by grepping the
   finished log for the mask string, finding none. Fixed the pattern, re-masked both existing logs in place, and
   re-ran the whole proof as `proof-3.log`. Verified now: 6 masked lines, 0 matches for the code shape. The comment
   in the script records why the pattern is written the way it is.
4. **The bootstrap was not atomic.** The four writes were sequential, so any failure after the INSERT left an
   undeletable platform row with no factor and no kit, and an endpoint that refuses to run a second time. Fixed by
   the transaction, and Stage 1.18 was added and then *proven to fail* against the unwrapped sequence (§6) rather
   than merely written.
5. **`services/account/db/` does not exist.** The design doc pointed at a directory under the service; the DDL lives
   at the repository root (`db/schema.sql`, `db/migrations/`). §8 of that doc now names the real paths, and
   `run.php` reads them from there, which is what made the discrepancy visible.
6. **Tool messages that named two causes for one failure.** The first version of `ops-base.mjs` printed a combined
   "CF_INTERNAL_SECRET / CF_OPS_BOOTSTRAP_TOKEN are not set" line; a run that failed on one of them sent the operator
   checking both. Every refusal now names exactly one variable, which is the rule §5 of the standing feedback.
7. **The console view inferred too much.** Drawing "this is the platform account" from `role === 'admin'` would have
   hidden the flag's meaning and shown a delete button on the row the database refuses to delete. `admin-user.ejs`
   now branches on `is_system` alone, and a case asserts the platform page carries no control that could unmake it
   while an ordinary administrator's page still gets every one.
8. **`Deprecated: str_getcsv(): the $escape parameter must be provided as its default value will change`** at
   `services/account/src/Repositories/PasskeyRepository.php:112`, printed twice during case 49. In the first submission
   this was *left open on purpose*: it is pre-existing PHP 8.4 noise in a file Stage 1 does not otherwise touch, and
   editing an untouched file while claiming a clean sweep is the kind of quiet extra change that makes a diff
   untrustworthy. Recorded, not hidden. Taken up in the fix round once the doc said it would be: the call now passes
   `'\\'` explicitly, which is today's default, so the warning disappears and nothing about how a transports array
   parses changes. `'\\'` rather than `''` is deliberate — a Postgres text array does use backslash escapes, so
   disabling escaping would have been a behaviour change wearing the costume of a lint fix. Verified by the sweep:
   0 `Deprecated:` lines where `account-suite-final.log` had 2, with the same 63 cases green.
9. **Two documents promised a mail that nothing sent.** `ops-console-brief.md` §2.5 and this stage's design doc §6
   both said a spent recovery code permits "one password change plus one MFA reset" and that using one is "logged and
   mailed". Reading `spendRecoveryCode()` after writing the evidence table showed the claim was the draft's, not the
   build's: a spend opened a step-up session and wrote one ERROR line; there was no notification path in the account
   service for it, and the code was never scoped to two particular writes. Rather than build a mailer call at the last
   minute, both documents were corrected to say what happens and the missing alert was carried as an open decision —
   a control nobody has reviewed is worth less than a gap nobody can mistake for a feature. Built in the fix round, and
   the shape it took is worth stating because the naive version was wrong: the scenario a recovery kit exists for is a
   mailbox nobody can open, so a notice posted only to the account's own address is a notice its reader may never
   see. `notifyRecoverySpend()` (:2429) therefore writes to the account *and* to `CF_RECOVERY_ALERT_EMAIL` when that
   key is set, deduplicated, with `codes_left` of `KIT_SIZE` in the body and the two different instructions for "this
   was me" and "this was not me". It carries no code, no printed grouping, no token and no URL — Stage 1.19 asserts
   each of those absences rather than trusting the sentence. It runs after the spend, the session and the log line, and
   a bounce cannot undo any of them: the send failure is an ERROR line naming the copy that failed, on the same rule as
   the password-change notice (`AuthService.php:1924`). Two documents corrected, one control built, one case added.

---

## 8 · Rollback

Two directions, and the order is not ceremony.

**Code first, then schema.** The new account image reads `is_system` on every session validate and refuses to run
when the column is missing; the ops console lists `ops.staff_account` on its people desk. A database returned to the
old shape underneath either process fails on its next query, so the code has to stop asking before the columns stop
existing. Revert `services/account`, then `services/ops`, then apply the rollback file.

```bash
node tools/db-apply.js --allow-remote --file db/migrations/2026-12-20-base-account.rollback.sql
```

What it costs, stated plainly (the file's own header says the same):

- Between the trigger being dropped and the previous image being back, *nothing* protects the base account — not
  deletion, not demotion. That window is why the image goes first.
- `account.recovery_code` is dropped, so the printed sheet becomes strings matching no row. The codes are not
  recoverable: only `sha256(code)` was ever stored. Holders use a password reset instead.
- `ops.staff_account` is dropped; the `account.users` people rows survive (the FK is on `user_id`, and dropping a
  child table never deletes a parent), so nobody loses an account or their audit history. Employment facts and
  per-person tokens are lost and revert to what `account.users.role` says.
- The base row itself is left alone. If a real base account had been bootstrapped, after a rollback it behaves like
  any other administrator — sign-in keeps working, and `adminSetRole` can now change it. To end it deliberately,
  demote it *after* reverting the image, while the old code is back in place.

Locally, Stage 1.15 is the proof that the file runs and that a transaction dying mid-rollback leaves the protection
intact.

---

## 9 · Production deployment sequence — NOT RUN

Written so it can be reviewed, deliberately not executed (approval §6 and §8). Every step below needs its own go-ahead.

1. Commit the twenty-four files in §1's two tables — sixteen modified, eight new, plus this
document and the two design documents it replaces — on their own, with nothing from
   the "not part of Stage 1" list added to them. This evidence doc belongs in the same commit.
2. Push, then check the CI/pre-deploy gates the estate already runs.
3. Back up the live database, and record the restore point, *before* any DDL.
4. Apply the migration while the **old** images are still running — the additive shape (`DEFAULT FALSE` on every
   existing row, two new tables) is something the current code never reads, which is what makes the order safe:
   `node tools/db-apply.js --allow-remote --file db/migrations/2026-12-20-base-account.sql`
5. Verify the structure against the live catalogue with `tools/deploy/verify-schema-2026-12-20.sh`. Once the
   migration file is tracked, `tools/verify-production-schema.mjs` includes it automatically — it enumerates
   `git ls-files db/migrations` (see the comment at :366), which is why step 1 comes before step 4.
6. Set `CF_OPS_BOOTSTRAP_TOKEN` on the account service (≥32 characters, generated, never pasted into a chat), and
   deploy `services/account`.
7. Deploy `services/ops`.
8. Have the company-controlled mailbox address decided, and the operator's own machine holding the four environment
   values. Then, from the workstation, over the loopback/internal path the tool expects:
   `CF_ACCOUNT_INTERNAL=… node tools/ops-base.mjs bootstrap --yes`
9. Enter the emailed code at the account service's verify page, sign in once with the password plus an email OTP, and
   confirm the sheet in the drawer matches `status` (`10/10 live`).
10. Remove `CF_OPS_BOOTSTRAP_TOKEN` from the App Settings. `status` keeps working; `bootstrap` and `rotate-kit` stop
    being callable, which is the closed door working as designed.
11. Write down who holds the Postgres admin credential (§10, first bullet). That is the real root of trust, and no
    part of Stage 1 changes it.

---

## 10 · Risks and open decisions

- **The database owner is still the root of trust.** Whoever holds the Postgres admin credential can drop the trigger.
  §2.1 of the brief defends the platform against staff, mistakes and a hijacked staff login; it does not defend
  against the DBA. Unresolved: who that is, where the credential lives, and what proving ownership to Azure would
  require if that person were unavailable.
- **Passkeys are not implementable today**, so the strongest factor the brief asks for is absent and the base
  account's protection rests on a mailbox plus a printed sheet. Either build assertion verification or accept the
  wording in §5 and keep every runbook honest about it.
- **A last-resort login now speaks, but only if somebody aims it.** Spending a recovery code writes one ERROR line,
  moves the console's "spent in the last 24 h" count, and mails a notice — so the silence this bullet first described
  is closed in code. Three things about it remain the reader's decision. `CF_RECOVERY_ALERT_EMAIL` ships **empty**, so
  until it is set the only recipient is the base mailbox itself, which is the address the lost-kit scenario says may be
  unreachable or suspected; the second copy needs a named mailbox and I will not choose the company's. The notice rides
  the same mailer as every other message, so a host with no working transport gets a `recovery-code notice
  undeliverable` ERROR instead of a warning — it degrades to exactly the log line this bullet complained about, which
  is honest but is not a control. And nobody is told when the sheet is *nearly* gone: the spend response carries
  `codes_left` and `rotate_kit`, `status` shows the kit's age, but there is no alert on a low count, because that needs
  the people desk the next stage builds.
- **The 410-before-token ordering** (§4) tells any holder of `X-Internal-Token` that the estate is set up. Judged
  acceptable because the answer carries nothing usable; a reviewer may disagree, and the change is two lines in
  `createSystemAccount`.
- **The company mailbox is still undecided.** Nothing in the code or the config names an address; `CF_OPS_BASE_EMAIL`
  is required from the environment and `validateSystemAccount()` refuses fixture-shaped addresses for this row,
  because it cannot be deleted to undo the mistake. This is a decision only the owner can make, and it blocks §9 step
  8.
- **`KIT_SIZE = 10` is a constant**, not a setting; the brief's draft said eight. Ten was built and documented; if the
  printed page has a layout constraint, the constant is the single place to change.
- **Codes never expire by default** (`CF_RECOVERY_CODE_VALID_DAYS=0`). Deliberate for a drawer-kept sheet, and the
  counterweight is that rotation is manual. An organisation that wants a calendar should set the days and accept that
  the sheet in the drawer silently dies.
- **The kit is returned in a response body**, once. Anyone who logs that response has a bag of credentials. The tool
  prints it and nothing else holds it; a future HTTP-layer response logger must not be pointed at
  `/api/internal/system-account`.
- **`ops.staff_account` permissions are not enforced anywhere yet** — the column, the register and the immediate-
  revocation read exist, but the desks do not consult them until a gate is put on a page. Row 14 of §2
  proves the mechanism, not a policy.
- **The approvals inbox is not started** — it was the chosen first desk, and it is now planned in
  `docs/ops-stage-2-approvals-inbox.md`. Note a numbering disagreement to settle before building:
  `docs/ops-console-brief.md` calls the inbox *Stage 3*, because its Stage 2 is "staff and permissions" (invites, the
  permission gate on a page), and Stage 1 shipped only the table and the tokens, not the gate. The owner's instruction
  was that the inbox is the first desk after the foundation, so either the inbox is built next with the staff gate
  arriving inside it, or the brief's order is kept and the staff desk comes first. That choice changes what gets built
  first, so it is put here rather than decided in a migration.

---

## 11 · Reproducing every number in this file

From `C:\Users\hp\Desktop\ACCOFINDER`, with the local Postgres up on `127.0.0.1:5433` and the four PHP extension
flags (memory note "Machine toolchain"; `EXTDIR` below is the path on this box):

```bash
EXTDIR='C:\Users\hp\AppData\Local\Microsoft\WinGet\Packages\PHP.PHP.8.4_Microsoft.Winget.Source_8wekyb3d8bbwe\ext'
PHP="php -d extension_dir=$EXTDIR -d extension=php_pdo_pgsql.dll -d extension=php_pgsql.dll -d extension=php_openssl.dll"

# 1 · the whole account suite (rebuilds accofinder_authtest from db/schema.sql + the three migrations it names)
$PHP services/account/tests/run.php          # → 63 passed, 0 failed; .scratch/baseproof/account-suite-alert.log

# 1b · the Stage 1 block alone, and the deprecation check that goes with it
$PHP services/account/tests/run.php --only=Stage    # → 19 passed, 0 failed; .scratch/baseproof/stage-1.19.log
grep -c "Deprecated:" .scratch/baseproof/account-suite-alert.log   # → 0 (account-suite-final.log had 2)

# 2 · one case, for the mutation proof
$PHP services/account/tests/run.php --only="Stage 1.18"
node .scratch/baseproof/mutate.mjs apply     # remove the transaction
$PHP services/account/tests/run.php --only="Stage 1.18"   # → FAIL, expected "0", got "1"
node .scratch/baseproof/mutate.mjs revert    # byte-identical restore; check with sha256sum
sha256sum services/account/src/Services/AuthService.php .scratch/baseproof/AuthService.transaction.bak
                                             # (that sha is the file as tested at 62/62; §6's 63/0 sweep supersedes it)

# 3 · the console
cd services/ops && npm run check && npm test && cd ../..   # ops-check-2.log, ops-suite-3.log: 199/199, exit 0

# 4 · the operator proof: throwaway server on 127.0.0.1:8321 (.scratch/baseproof/start-server.sh),
#     then the twenty commands under seven headings, then the four direct SQL refusals as the application's own role
bash .scratch/baseproof/start-server.sh &      # environment-only, console mail/SMS, test database
bash .scratch/baseproof/run-proof.sh > .scratch/baseproof/proof.log
node .scratch/baseproof/sql-refusal.mjs accofinder_authtest "DELETE FROM account.users WHERE is_system"
node .scratch/baseproof/dbcheck.mjs accofinder_authtest
```

Nothing in that list reaches Azure. `tools/verify-production-schema.mjs` and `tools/deploy/*` do, and none of them
were run for this stage.

---

## Appendix A · `db/migrations/2026-12-20-base-account.sql`

The file as it stands on disk, unedited:

```sql
-- AccoFinder · the platform base account, the recovery kit, and the staff register, 2026-12-20
--
-- What this file is: the schema half of docs/ops-stage-1-base-account.md. It answers a gap measured on
-- 2026-12-20 rather than a preference: nothing in this repository could produce an admin account —
-- AuthService::register() writes User::DEFAULT_ROLE and ignores a posted role, createInvitedUser() admits
-- only User::INVITED_ROLES (manager|housekeeper|agency), and db/seeds/ carries no staff row — so the
-- console that docs/release-desk-model.md §2 calls the only back office could not be signed into at all.
-- And `adminSetRole` checked only that the new role was a valid word, which meant one signed-in admin
-- could demote every admin, themselves included, with no supported way back in.
--
-- Deliberate shape decisions, each one a reason rather than a preference:
--
--   * The guarantee is a trigger, not a controller. services/ops and services/account are both redeployed
--     from artefacts, and an invariant that lives only in application code survives exactly one careless
--     refactor. A trigger also stops `psql`, and stops a cascading delete arriving from a parent table.
--   * The trigger never consults the actor. There is nothing it needs to permit: a holder who wants a new
--     password or address goes through the password and profile paths, which already gate on the current
--     credential. An actor check would have to be told who is calling by the same connection that can
--     declare anything it likes — services/account connects as acco_owner locally and on Azure
--     (docs/auth-account-recovery.md §9) — and a question that can be answered dishonestly is not a guard.
--   * Partial unique index rather than a CHECK or a reserved id: no magic number in the schema, it survives
--     a dump and restore, and it is the shape the estate already uses for the single platform agency
--     (`agency_one_platform`, db/migrations/2026-12-02-platform-agency.sql).
--   * `is_system` DEFAULT FALSE on every existing row, so this file changes nobody who signed up before it.
--   * `account.recovery_code.status` is one column carrying valid→used→voided rather than two booleans that
--     can disagree, because an unused-and-voided code is a row nobody can explain to a reviewer. The
--     lifecycle vocabulary is copied from ops.mandate and account.role_application on purpose: two consent
--     records in one product that use different words for the same transition is how a reviewer ends up
--     trusting neither.
--   * A code stores `sha256(code)` and never the code, exactly like account.password_resets and
--     account.otp_codes, and for the same reason: a dump of this table must not be a bag of credentials.
--   * `ops.staff_account.permissions` lives in the ops schema rather than on account.users. Identity is the
--     account service's business; who is employed, by which desk, and with what authority is the console's.
--     It also means withdrawing a tab bites on the next click instead of after the 60-second identity cache
--     docs/release-desk-model.md §10 records.
--   * There is no 'owner' role_bundle. Owner authority is `is_system` and nothing else, so no grant write
--     can promote an employee into the permanent account — which is the requirement the bundle column would
--     otherwise quietly defeat.
--   * Grants are stated here rather than trusted to db-apply.js's pass: this file creates two tables *after*
--     the schema grants ran, and `GRANT … ON ALL TABLES` only covers what exists at that moment. Both roles
--     are named because services/account connects as acco_owner and every Node desk connects as acco_service.

BEGIN;

-- ── 1 · the flag, the one-row promise, and the trigger that keeps it ────────────────────────────

ALTER TABLE account.users
  ADD COLUMN IF NOT EXISTS is_system BOOLEAN NOT NULL DEFAULT FALSE;

CREATE UNIQUE INDEX IF NOT EXISTS users_one_system
  ON account.users (is_system) WHERE is_system;

CREATE OR REPLACE FUNCTION account.protect_system_user() RETURNS trigger
LANGUAGE plpgsql AS $fn$
BEGIN
  -- DELETE first, and never read NEW on this branch: in a PL/pgSQL DELETE trigger NEW is an unassigned
  -- record, so touching a field of it raises `record "new" is not assigned yet` — which would abort every
  -- ordinary account deletion in the platform. Measured on the dev cluster 2026-12-20; the first draft of
  -- this function read NEW before it looked at TG_OP, and the probe is what caught it
  -- (.scratch/probe-base-account-trigger.cjs, 11/11 after the fix).
  IF TG_OP = 'DELETE' THEN
    IF OLD.is_system THEN
      RAISE EXCEPTION 'the AccoFinder base account cannot be removed'
        USING ERRCODE = '42501';
    END IF;
    RETURN OLD;
  END IF;

  -- An ordinary row: only one thing is refused on the way in, and it is turning into the platform account.
  IF NOT OLD.is_system THEN
    IF NEW.is_system THEN
      RAISE EXCEPTION 'only one platform account may exist'
        USING ERRCODE = '23505';
    END IF;
    RETURN NEW;
  END IF;

  -- The base row. `status` is generated from is_suspended and is_verified (db/schema.sql), so refusing the
  -- flag here is what refuses the state; there is no third column to guard.
  IF NEW.role IS DISTINCT FROM OLD.role THEN
    RAISE EXCEPTION 'the role of the AccoFinder base account is fixed'
      USING ERRCODE = '42501';
  END IF;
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
$fn$;

DROP TRIGGER IF EXISTS account_users_protect_system ON account.users;
CREATE TRIGGER account_users_protect_system
  BEFORE UPDATE OR DELETE ON account.users
  FOR EACH ROW EXECUTE FUNCTION account.protect_system_user();

-- ── 2 · the recovery kit ─────────────────────────────────────────────────────────────────────────
--
-- Single-use codes for the one account that cannot be changed by anyone else. They copy the reset-token
-- construction (docs/auth-account-recovery.md §6) rather than inventing one: 32 random bytes hex, only the
-- sha256 stored, the raw value in no log line and no column.

CREATE TABLE IF NOT EXISTS account.recovery_code (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id     BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  -- sha256(hex code), hex-encoded. Same reason as password_resets.token_hash: a read of this table, or a
  -- dump of it, must not hand over working credentials.
  code_hash   TEXT   NOT NULL UNIQUE,
  status      TEXT   NOT NULL DEFAULT 'valid'
              CHECK (status IN ('valid','used','voided')),
  -- Groups one mint, so issuing a new kit can void the outstanding set in one statement instead of by
  -- guessing which rows came from which evening.
  kit_id      TEXT   NOT NULL DEFAULT '',
  used_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Codes outlive a password reset link deliberately: the kit is printed and put in a drawer, and a kit
  -- that expired in twenty minutes is a kit nobody can use. Rotating it is an explicit action
  -- (docs/ops-console-brief.md §8.4), not a calendar accident.
  expires_at  TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS recovery_code_user_idx
  ON account.recovery_code (user_id, status, created_at);

-- ── 3 · the staff register ───────────────────────────────────────────────────────────────────────
--
-- AccoFinder's own employees. NOT the same population as ops.member (one landlord's property team,
-- admin|manager|housekeeper) or ops.agency_member (an agency's staff). Reusing either would put a
-- landlord's housekeeper inside the platform's own permission set, which is the mistake
-- docs/ops-console-brief.md §3 exists to prevent.

CREATE TABLE IF NOT EXISTS ops.staff_account (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id      BIGINT NOT NULL REFERENCES account.users(id) ON DELETE CASCADE,
  -- Denormalised for the register screen, the way ops.member already does it: the directory is read more
  -- often than identity changes, and the account service is reached over HTTP, not by joining its schema.
  full_name    TEXT   NOT NULL,
  work_email   TEXT   NOT NULL,
  title        TEXT   NOT NULL DEFAULT '',
  department   TEXT   NOT NULL DEFAULT '',
  reports_to   BIGINT REFERENCES ops.staff_account(id) ON DELETE SET NULL,
  -- The starting point, not the authority: `permissions` is what a desk checks, and a bundle only says what
  -- a person was hired to do before an operator edited the list. The words are validated in
  -- StaffAccountService, matching account.user_mfa.required_for_roles, which is also an unchecked TEXT[].
  role_bundle  TEXT   NOT NULL DEFAULT 'support'
               CHECK (role_bundle IN ('moderator','support','accounts')),
  permissions  TEXT[] NOT NULL DEFAULT '{}',
  status       TEXT   NOT NULL DEFAULT 'invited'
               CHECK (status IN ('invited','active','paused','ended')),
  start_date   DATE,
  -- An account is *ended*, never deleted: the audit rows a person wrote keep naming them, which is the
  -- whole reason one permanent account is worth having.
  end_date     DATE,
  ended_reason TEXT   NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id)
);
-- Two live people may not share a work mailbox; an ended one may be replaced, so the guard excludes
-- 'ended' rather than the whole table. Keyed on the folded address, for the reason users_email_normalized
-- carries (db/schema.sql:9): a case-sensitive unique lets `A@x` and `a@x` both insert.
CREATE UNIQUE INDEX IF NOT EXISTS staff_account_work_email_live
  ON ops.staff_account (lower(work_email)) WHERE status <> 'ended';
CREATE INDEX IF NOT EXISTS staff_account_directory_idx
  ON ops.staff_account (status, role_bundle);

-- ── 4 · the grants this file owes its own tables ─────────────────────────────────────────────────

GRANT USAGE, CREATE ON SCHEMA account TO acco_owner;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA account TO acco_owner;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA account TO acco_owner;

GRANT USAGE ON SCHEMA account TO acco_service;
GRANT SELECT ON account.recovery_code TO acco_service;

GRANT USAGE, CREATE ON SCHEMA ops TO acco_owner;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA ops TO acco_owner;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ops TO acco_owner;

GRANT USAGE ON SCHEMA ops TO acco_service;
GRANT SELECT, INSERT, UPDATE, DELETE ON ops.staff_account TO acco_service;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA ops TO acco_service;

COMMIT;
```

## Appendix B · `db/migrations/2026-12-20-base-account.rollback.sql`

```sql
-- AccoFinder · rollback of 2026-12-20-base-account.sql
--
-- Revert the deployment FIRST — services/account, then services/ops — and only then run this file.
-- The order is not ceremony. The new account image reads `is_system` on every session validate and
-- refuses to bootstrap a second time when the column is missing; the ops console lists
-- `ops.staff_account` on its people desk. A database returned to the old shape underneath either
-- process fails on its next query, so the code has to stop asking before the columns stop existing.
--
-- What this costs, stated plainly:
--
--   * Dropping the trigger removes the guarantee, not just the mechanism. Between this file running
--     and the previous image being back, *nothing* protects the base account — not deletion, not
--     demotion. That window is the reason the image goes first.
--   * `account.recovery_code` is dropped, and the printed kit in the drawer becomes a list of strings
--     that no longer match any row. Anyone holding those codes must be told to use a password reset
--     instead. The codes are never recoverable from the database: only sha256(code) is stored.
--   * `ops.staff_account` is dropped, and the staff register is gone. The person rows in
--     `account.users` survive — the FK is on `user_id`, and dropping a child table never deletes a
--     parent — so nobody loses an account or their audit history. What is lost is the employment
--     facts (title, department, reporting line) and the per-person permission tokens, which revert to
--     whatever `account.users.role` says.
--   * `DROP … CASCADE` on the column takes the index and the trigger with it; both are also dropped
--     explicitly first so the intent is readable rather than inferred from a cascade.
--
-- The base account row itself is left alone by design. If a real base account was bootstrapped and
-- this file is run, it remains in `account.users` with `role = 'admin'` and behaves like any other
-- administrator: sign-in keeps working, and `AuthService::adminSetRole` can now change it. To end it
-- deliberately, demote it *after* reverting the image, while the old code is back in place.

BEGIN;

-- ── 1 · the protection, in the order it was built ────────────────────────────────────────────────

DROP TRIGGER IF EXISTS account_users_protect_system ON account.users;
DROP FUNCTION IF EXISTS account.protect_system_user();
DROP INDEX IF EXISTS account.users_one_system;

ALTER TABLE account.users
  DROP COLUMN IF EXISTS is_system;

-- ── 2 · the recovery kit ─────────────────────────────────────────────────────────────────────────

DROP INDEX IF EXISTS account.recovery_code_user_idx;
DROP TABLE IF EXISTS account.recovery_code;

-- ── 3 · the staff register ───────────────────────────────────────────────────────────────────────
-- Both secondary indexes first: `staff_account_work_email_live` is unique, and dropping the table
-- would take them anyway, but a rollback that reads in reverse creation order is one a reviewer can
-- check line by line without knowing which cascade reaches what.

DROP INDEX IF EXISTS ops.staff_account_directory_idx;
DROP INDEX IF EXISTS ops.staff_account_work_email_live;
DROP TABLE IF EXISTS ops.staff_account;

COMMIT;
```
