# Local shadow processes — what is running on this machine and what it proves

Measured 2026-12-21, from the running system rather than from any earlier report. This document answers one
question that `ops-lease-signing.md` and `ops-lease-signing-deploy.md` both assume is obvious: when a paragraph says
"the shadow desk on 3297", what process is that, who started it, does anything need it, and is it running the code the
paragraph describes? Nothing here was stopped, restarted or deleted; stopping any of it is the owner's call (§6).

## 1. What is listening

Thirty-four `node.exe` processes hold a loopback listening socket. They identify themselves by their own
`/api/health` payload, which carries a `service` field, so this is the application's answer and not an inference from
a port number:

| Service | Ports (pid, start) |
| --- | --- |
| `ops` | 3297 (19932, 12-21 08:41) · 3301 (67356, 12-21 05:32) · 3700 (8500, 12-15 15:30) · 3720 (22156, 12-16 10:39) · 3799 (8892, 12-19 02:51) |
| `portal` | 3100 (19468, 12-18 07:24) · 3110 (9444, 12-16 04:56) · 3111 (25376, 12-16 05:41) · 3199 (17444, 12-19 17:30) |
| `notify` | 3400 (308, 12-15 15:30) · 3410 (11976) · 3411 (17036) · 3412 (60756, 12-21 08:02) · 3413 (27508) · 3499 (5848, 12-19 17:30) — the undated four are all 12-16 |
| `payments` | 3500 (604, 12-15 15:30) · 3510 (27388) · 3512 (8988) · 3599 (4368, 12-19 17:30) |
| `provider` | 3300 (2128, 12-18 04:44) · 3310 (25564) · 3311 (24700) · 3320 (26872) · 3399 (31528, 12-19 17:30) |
| `staff` | 3200 (3472, 12-15 15:30) · 3212 (16864) · 3213 (8924) |
| `web` / gateway | 80 (11132, `src/Gateway.js`, 12-15 15:30) · 3020 (31508) · 3021 (17552) · 3022 (16612) · 3029 (25860, 12-19 17:30) · 8080 (1268, `.scratch/gateway-8080.cjs`) |
| `maps` | 3600 (6780, 12-15 15:30) · 3699 (6580, 12-19 02:51) |
| non-node | 4000 python/uvicorn (5748, chat) · 8000, 8101, 8103 `php.exe` (account) · 5432 postgres (system service) · **5433 postgres 18** (20852, data dir `C:\Users\hp\accofinder-pg\18\data`) |

There are **65 `node.exe` processes in total**, so 31 of them are not serving anything: leftovers of test runs and
started-then-orphaned servers (§5).

## 2. How the four the lease work names came to exist

The command line of a child does not always show the launcher, but the process records do:

- **3412 — `notify`.** Started by a visible shell command, not a script: `CF_PORT=3412 node src/server.js >
  ACCOFINDER/.scratch/notify-3412.log 2>&1 &`, parent `bash.exe` → its own child. Its startup line is in that log:
  `notification engine up :3412 db=postgres@127.0.0.1:5433/accofinder schema=notify … mail=console sms=console`.
- **3297 — `ops`.** Parent chain ends at `nohup.exe :: nohup node src/server.js`, so the port came from the
  environment of the shell that ran it. Its log, `.scratch/ops-3297.log`, carries the proof: `ops portal up :3297
  db=acco_service@127.0.0.1:5433/accofinder cookie=cf_session@.accofinder.test account=http://127.0.0.1:8000`, and
  line 4 `signing expiry sweeps every 3600000ms (links live 21d)` — the lease engine's own timer.
- **3301 — `ops`.** The earlier of the two current-code instances (12-21 05:32). Nothing in the lease docs names it;
  it answers the ceremony route the same way, so it is a duplicate of the same experiment.
- **3199 — `portal`.** Not part of the lease work. It started 12-19 17:30, in the same minute as 3029/3399/3499/3599,
  and `.scratch/qa/local/L1-accounts.log` … `L5-*.log` from that round cite `http://127.0.0.1:3199/api/me` and
  `/maintenance/49` throughout. `ops-lease-signing-deploy.md` §11 lists 3199 among "the shadow instances" of this
  build, which overstates it: it is an older QA portal that the lease build inherited as an available port.

## 3. Which code each of them is running

This is the part that changes a plan, because "the page works on 3297" and "the page works on the code in the
working tree" are different claims.

Source mtimes on 2026-12-21: `ops/src/core/Router.js` **18:19**, `ops/src/core/InternalAuth.js` **18:15**,
`ops/src/server.js` **21:29**, `portal/src/Portal.js` **19:49**, `portal/src/core/Config.js` **19:17**. Every
`ops` and `portal` process was started before all five. `git show HEAD:services/ops/src/core/Router.js` contains
**zero** occurrences of `internal/signing`, so the peer mount is uncommitted work that no running process has ever
loaded.

Probed against the processes themselves (status code plus a body marker, nothing secret):

| Probe | 3700 (live pair) | 3297, 3301 (shadows) | 3100 / 3199 (portal) |
| --- | --- | --- | --- |
| `GET /sign/0…0` (exactly 48 hex) | 404 framework "Page not found" | 404 with the ceremony's own page: **"This link does not open a document · AccoFinder ops"** | n/a |
| `GET /agreements` | 404 | **302** to `account.accofinder.test/login?next=…` | n/a |
| `GET /internal/signing/agreements` | 404 | 404 framework (route does not exist in the loaded file) | n/a |
| `GET /leases` | n/a | 404 | **404 on both** |
| `/api/health` shape | leaks `port`, `db`, `identity` | `{ok,service,uptime_s}` only | `{status,service}` |

The health shapes are a generation marker, not a coincidence. `ops/src/controllers/AuthController.js:81-87` moved
`port`/`db`/`identity`/`internal_token` behind `isOperator(req)`; notify did the same for `mail`/`sms` in commit
`72830f9` at **2026-12-18 14:40** (`git log -S 'isOperator(req)'` returns that one commit, and
`git show 72830f9^:…SessionController.js` still prints the transports unguarded). So the 12-15 pair on 3700/3400/3500
is running code at least three days older than the tree — which is also the whole reason the shadow pair exists.

Consequence, stated plainly: **the host's desk on ops was exercised live, the portal console in front of it was not.**
`ops-3297.log` holds `GET /agreements 200 user=3` entries and the seven agreement trees on disk are its output, but
no local process has ever answered `/leases` or `/internal/signing/…`. The portal half of `ops-lease-signing.md` §"the
host's own desk" rests on the route-table test, the deployed-tree render simulation and source reading — not on an HTTP
round trip. Instruction 4's deploy would be the first one. §6 writes the local alternative.

## 4. Whether anything depends on them

Nothing in the repository is pointed at a shadow port. `grep -rn -E '\b(3297|3412|3199)\b'` across `services/`,
`shared/`, `tools/`, `apps/`, `db/` and `.github/` returns **no matches**; the only hits in the whole repo are the two
lease docs, this audit's own log files, and `.scratch/` harness scripts (`.scratch/notify-probe.cjs` posts to 3412
with a link of `http://127.0.0.1:3297/sign/x`). The dependencies that do exist are ones the harness created and can be
summarised as: the harness needs 3297 and 3412; no service, no CI job and no production app needs either.

Three shared-state facts make the shadows less isolated than they look, and each one is a way to draw a wrong
conclusion:

- **One database.** The live pair and both shadows all report `127.0.0.1:5433/accofinder` in their own startup lines.
  A row written through 3297 is visible to 3700, and it is the same data task #16 wants to clean.
- **One storage tree.** `services/ops/storage/agreements/3/1 … /3/7` is the only agreements directory on disk (seven
  `source-*.pdf`, three `signed-*.pdf` for ids 4-6). Whatever the two shadows and the live ops were configured with,
  they are writing to the same folder, so a file count cannot tell the instances apart. `staging/` is empty —
  `SigningFiles.acceptUpload()` unlinks in a `finally` and left nothing behind.
- **Port-blind cookies.** The session cookie is scoped to `.accofinder.test`, not to a host:port, so a session minted
  against one instance is accepted by another on the same host. Two processes can serve the same browser. A green
  page therefore names the port it was fetched from or it names nothing.

## 5. The cost of leaving them alone

`Get-Process node` at the time of writing: **65 processes, 157 MB resident but 5,904 MB of private bytes**, with the
system at **31,963 MB used of a 32,611 MB commit limit** (~650 MB headroom) and 348 MB of 8,035 MB physical free.
Idle Node servers keep their commit charged even when swapped, and this machine has already produced two
commit-exhaustion failures in this project: `node --test` crashing across whole files, and a Next dev server dying.
Either would arrive looking like a defect in the code under test. Before any further local run — the deploy gates in
§7 of the runbook, or the walkthrough — the stale processes want to be reaped, and that is a write to shared state.

## 6. Stop list, keep list, and the commands

Re-derive the pids rather than trusting the ones above; they change every time the machine boots:

```sh
powershell -NoProfile -ExecutionPolicy Bypass -File .scratch/all-listeners.ps1   # port, pid, exe, start, command
powershell -NoProfile -Command "(Get-Process node).Count"                        # how much is parked
```

Nothing below has been run. It waits for the owner's word, per "do not restart running servers without authorization".

- **Keep, regardless:** 5433 postgres, 8000/8101/8103 php (account), 4000 uvicorn (chat), 80 `src/Gateway.js`.
- **Keep for now:** one ops shadow serving the ceremony, 3297, and the notify shadow 3412, until the workflow walk
  (#15) is done. `taskkill /PID 67356 /F` (ops 3301) removes the duplicate; `taskkill /PID 17444 /F` (portal 3199)
  removes a 12-19 QA leftover that no probe uses.
- **Added by §8, reap last:** the mail-sunk account instance on `127.0.0.1:8105` (`php.exe`, started by
  `.scratch/sunk-account.sh`). It sends nothing anywhere, so it costs a port and a process and no mailbox. It must
  outlive any further factor testing — the moment it is gone, the next step-up request goes back to `:8000` and Brevo.
  The fresh pair this feature was proven on (ops 3298, portal 3198) joins the same line: neither is the owner's
  process, and both hold only what §8 and deploy-doc §12 recorded.
- **Reap when the owner agrees:** the 12-15/12-16 generation of `portal` (3110, 3111), `payments` (3510, 3512, 3599),
  `provider` (3300, 3310, 3311, 3320, 3399), `staff` (3212, 3213), `web` (3020, 3021, 3022, 3029, 8080), `notify`
  (3410, 3411, 3413, 3499), `maps` (3600, 3699) and any `node.exe` with no listening socket. Do not touch the 12-15
  trio 3700/3400/3500 or portal 3100 unless the owner says they are no longer the pair they use.
- **To prove the portal console locally before any deploy** — a new pair on unused ports, with values sourced from
  each service's own `.env` so no secret is ever written into a chat or a file here:

  ```sh
  cd services/ops    && ( set -a; . ./.env; set +a; CF_PORT=3298 node src/server.js > ../../.scratch/ops-3298.log 2>&1 & )
  cd services/portal && ( set -a; . ./.env; set +a; CF_PORT=3198 CF_OPS_API=http://127.0.0.1:3298 \
                            node src/server.js > ../../.scratch/portal-3198.log 2>&1 & )
  ```

  Proof lines, in order: `GET :3298/internal/signing/agreements` answers **403 `bad_internal_token`** (the mount
  exists and the secret is loaded — a 404 means the file was not reloaded, and a 503 `internal_unavailable` means the
  secret did not reach the process; and `App.wantsJson()` means a caller that sends no `Accept: application/json`
  gets the refusal as an HTML page, which is still the right answer); `GET :3198/leases` answers 302 to the step-up
  hop rather than 404. Portal's `/api/health` does **not** show the `signing` block to an anonymous caller —
  `Portal.js:664-676` nests it inside `if (operator)`, the same shape ops uses, so that proof line is an operator
  call carrying the token.

## 7. What the fresh pair answered, on 2026-12-21 at 22:3x

Run against `ops` on **3298** (pid in `.scratch/ops-3298.pid`) and `portal` on **3198** (pid in
`.scratch/portal-3198.pid`), both started with their own `.env` sourced inside the shell, so no credential passed
through a tool argument or a file. Nothing the owner runs was restarted: 3297, 3301, 3700, 3400, 3100 and 3199 kept
serving throughout, and no row or file was deleted.

| Probe | Answer |
| --- | --- |
| startup lines | `[ops] ops portal up :3298 db=acco_service@127.0.0.1:5433/accofinder` + `[ops] signing expiry sweeps every 3600000ms (links live 21d)`; `[portal] listening on http://portal.accofinder.test:3198` |
| `GET :3298/internal/signing/agreements`, no headers | **403** `bad_internal_token` — the mount exists and the door is shut. 3297 and 3301 answer 404 here, which is §3's staleness, not a different configuration |
| token only, no acting user | 403 JSON `no_acting_user` |
| token + `X-Acting-User: 999999999` | 403 JSON `unknown_acting_user` — `Scoped.internal()` ran and asked `account` |
| token + `X-Acting-User: 3` (the landlord) | **200, 7,466 B**, `{"ok":true,"agreements":[{"id":"7","ref":"AF-L-000007","owner_user_id":"3","property_id":"1",…` |
| token + `X-Acting-User: 79` (a signer owning nothing) | 200, 27 B, `{"ok":true,"agreements":[]}` — scope came from the card, not from the header |
| `GET :3298/agreements` on the landlord's session | 200, 11,756 B, `<title>Lease signing · AccoFinder ops`, seven `AF-L-0000` references |
| `GET :3298/api/agreements` on the same session | 200, 7,466 B — byte-for-byte what the peer route returned, which is what "one list, mounted twice" has to mean |
| `GET :3198/leases`, `/leases/new` unauthenticated | 302 to the account sign-in hop, not 404: the block is mounted on current code |
| `GET :3198/api/leases`, `/api/leases/meta` as the landlord | **403 `step_up_required`** |
| `GET :3198/leases`, `/leases/7` as the landlord | 302 to `/mfa/step-up?next=…` |

The peer contract is therefore carried by a running process now, in both directions of the guard chain: token, then
acting user, then that person's own scope. What is still unproven is one narrower thing — **the portal page painted
with that payload** — because reaching it needs the second factor spent, and this machine cannot spend it without emailing a human:

- `POST /api/mfa/step-up/request` answers `challenge`, `channel`, `expires_in` and **no `dev_code`**; the reveal
  branch that `AuthController.php:155` documents is not active in this configuration.
- The account log carries the send, and it is a **live** one:
  `[account] INFO brevo mail sent to=d******@gmail.com {"purpose":"login_2fa","user_id":3}` immediately followed by
  `[account] INFO host step-up sent user_id=3 channel=email`. The local account service is configured with a real
  Brevo key, so requesting a step-up code from this machine puts an email in a real mailbox. Two were sent while this
  was measured, to the landlord test account's own address, and none of the digits passed through a tool or a report.
  Any further local walk of a factor-protected page should set the account mail transport to a sink first.
- Writing the marker directly is refused, which is the point: as `acco_service` the probe could read the session row
  and then got `permission denied for table sessions` on the update. An application role cannot forge a step-up.

So the last local proof is either an account setting that reveals the dev code, or the owner typing the code from the
test mailbox once, in a browser pointed at `http://portal.accofinder.test:3198/leases`. Everything after that is the
same desk session this build already drove on ops.

## 8. What §7's one unknown turned out to need

§7 stopped at the portal page: reaching `/leases` needs a spent second factor, and the running account service
answers a step-up request by mailing the digits through Brevo. The fix was neither a restart of `:8000` nor a
hand-written row in `account.sessions` (which `acco_service` cannot write, correctly). A third listener added by this
work is **127.0.0.1:8105** — the same `services/account` code against the same dev database, with
`CF_MAIL_TRANSPORT=console`, `CF_APP_ENV=dev` and `CF_DEV_REVEAL_OTP=true` in its environment; `.scratch/sunk-account.sh`
starts it and `.scratch/spend-and-render.sh` walks the factor and renders the desk. One step-up through it produced
three console-transport log lines, zero Brevo lines, no established outbound socket for the process, and a
`step_up{required:true, verified_at, fresh:true}` answer; portal 3198 then served `/leases` at 200/15,433 bytes and
`/api/leases` at 200/7,466 bytes. Reasoning and numbers: `docs/ops-lease-signing-deploy.md` §12.

Note for §6's stop list: that php.exe pid belongs beside 3298 and 3198. It exists only because of this investigation,
it holds no state anyone would miss, and its sole purpose was to keep a test code out of a real mailbox. An empty
`CF_BREVO_API_KEY=` would not have worked as a sink — `services/account/src/Core/Config.php:88-91` lets the
environment win only over a non-empty value, so the transport switch is the lever.

## 9. Two processes this investigation added

`ops` on 3298 and `portal` on 3198, both mine, both started 2026-12-21 22:3x, neither of them named in §1's table
because they did not exist when it was measured. They are the cheapest thing on this list to stop once the walkthrough
is done, and they hold no data the other instances cannot see — same database, same storage tree (§4).

## 10. The second quartet, added 2026-12-22 at 00:28

The host-onboarding walk needs all four services at once, because the chain crosses all of them: the member applies on
`web`, the row is owned by `account`, a reviewer decides it on `ops`, and the door that opens is `portal`. §9's pair
could not carry it. Started 2026-12-22 00:28:26, process env beating the service's own `.env` the way §2 established:

| port | pid | service | why it has a port of its own |
| --- | --- | --- | --- |
| 8106 | 928 | account (php) | the mail transport is sunk here, so no walk code sends a real message (§8's lever) |
| 3030 | 29232 | web | renders `/become-host`, `?sent=host` and the seeker home page from the edited files |
| 3130 | 22960 | portal | the 403 door that had to learn the pending state |
| 3730 | 20116 | ops | the approvals queue that had to show the reviewer's clock |

None of them is reachable by a name: `dev-hosts.ps1` plus the listener on `:80` route `*.accofinder.test` to
8000/3020/3100/3700 — the live estate. Every request in the walk therefore went to a literal `127.0.0.1:<shadow port>`,
with `Origin` set to the same, and the member's `cf_session` travelled as an explicit `Cookie` header across ports.

These four belong beside 3298/3198/3730's predecessors on §6's stop list. They hold nothing the others cannot see,
except the throwaway member and the draft-then-live listing recorded in `docs/ops-stage-2-approvals-inbox.md` §11,
which are rows in the shared database and need their own cleanup decision.
