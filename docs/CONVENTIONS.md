# AccoFinder — engineering conventions

The rules this repository is actually held to. Where a service departs from one, the code
comment says why; a departure without a reason is a bug.

## Layering

Every service keeps the same three layers, and dependencies point one way:

```
Route / Controller  →  Service (business rules)  →  Repository (SQL only)  →  PostgreSQL
```

- **Controllers** parse the request, call one service method, and shape the response. No SQL,
  no business rule.
- **Services** own the rules and the transactions. No SQL strings, no HTTP details.
- **Repositories** own SQL — parameterised, schema-qualified — and return plain rows/models.
  `services/*/src/repositories`, `services/*/src/Repositories`, `app/repositories`.
- One class per file, named after the class. Node uses CommonJS `require`; PHP uses one class
  per file with `strict_types=1`; Python uses type hints and dataclasses.

## Configuration

- Every setting is `CF_*`, read once through the service's `Config`. Real process environment
  wins over the file.
- Each service has `.env.sample` documenting every key the code reads, with the code's default.
  `.env` is local-only and never committed with real secrets.
- A value published in this repository is not a secret. A production host must set
  `CF_INTERNAL_SECRET` (and any vendor key) to its own value; services that guard an internal
  API refuse to run with the development default.

## Service boundaries

- One PostgreSQL schema per service. A service writes only its own schema; shared identity
  (`account.users`) and listings are reached over HTTP, never by cross-schema SQL.
- Other services' domain APIs are `/internal/*`, guarded by `X-Internal-Token` compared in
  constant time. An unset secret locks the surface instead of opening it.
- Internal calls are loopback (`127.0.0.1:<port>`); browser links use the public
  `<service>.accofinder.test` host.

## Development domain

- Local browsers use `*.accofinder.test`, written to the hosts file once by
  `tools/dev-hosts.ps1 -Install` (`-Status` checks it, `-Remove` takes it away). Windows hosts
  entries have no wildcard, so the script writes one line per service.
- `.localhost` cannot carry a shared session: every engine narrows `Domain=.accofinder.localhost`
  to the issuing host, so signing in on the account host left every other service signed out.
  `accofinder.test` is an ordinary registrable name, so the cookie is shared exactly as
  `accofinder.com` is on the deployed site — the dev stack exercises the production path.
- A deployment whose hosts cannot share a cookie (the `*.azurewebsites.net` defaults) falls back
  to the one-time `?signin=` handoff: `services/account` issues a ticket whenever the target host
  is not inside a shareable cookie domain, and `services/web` redeems it.

## Auth, sessions and CSRF

- `services/account` mints one session (`cf_session`, `SameSite=Lax`, hashed in
  `account.sessions`). Other services validate it; none of them mints or stores passwords.
- State-changing JSON APIs require `X-Requested-With: fetch`; the cookie's `SameSite=Lax` is
  the other half of that guard.
- Plain HTML form posts cannot send a header, so they are checked by request origin instead:
  the `Origin` (else `Referer`) host must equal the host being posted to.
- Logout deletes the whole sign-in family, so a handoff-minted session on another host dies too.
- **What this posture does not include, deliberately.** There is no per-form synchronizer token
  anywhere on the estate. The defense is the browser's own cookie rules (`SameSite=Lax` blocks a
  cross-site top-level POST from carrying `cf_session`) plus the header/origin checks above. That
  resists CSRF from a form or a cross-site fetch; it does not resist an attacker who can read the
  cookie, which is why the cookie is `HttpOnly`, host-scoped where the domain will not carry it, and
  why the handoff ticket is one-time. Adding real tokens would mean a token endpoint, a store, and a
  change on every desk's forms — worth doing before the estate takes money from strangers, not before
  it takes money from its own members.
- A refusal for a missing header is `403`, on every desk, whether the desk calls it `invalid_request`
  or `csrf_header_missing`. The status is the contract; the code names the door that answered.

## Rate limits

Four doors, each keyed on the thing the attacker does not share with anybody else:

| Door | Where | Key | Default |
|---|---|---|---|
| Sign-in, reset, OTP | `services/account` (`account.auth_throttle`) | address, and account | 10 / address-window, 30 / IP-window |
| Registration | `services/account` (`AuthService::guardSignupThrottle`) | address only | 12 per hour, 30-minute block |
| Maps, report, QA | `services/web` (`RequestBudget`) | address | per route |
| Checkout, subscription, rent | `services/payments` (`RequestBudget`) | member | 10 per minute, `CF_CHECKOUT_BUDGET_PER_MIN` |
| Socket sends | `services/chat` (`ChatHub::_take_send_slot`) | member | 12 per 10 s, `CF_SEND_LIMIT` |

- The account doors are in a table because they must survive a restart and be visible to support. The
  other three are in-process: they are spam guards, not distributed quotas, and are not claimed as
  such — a restart clears them, and a second instance gets its own.
- Money routes are keyed on the **member**, not the address: a household shares an address, and a
  landlord paying rent for three properties from one phone should not be one neighbour away from a
  lockout. Safety valves are never budgeted — cancelling a mandate and changing a default card stay
  reachable when the rail is refusing everything else.
- Every refusal answers `429` with `Retry-After` and a distinct code, so the page can say how long
  rather than saying "try again".

**The address in an address-keyed limit is a derived value, and only two files derive it**
(release report F11). `services/account/src/Core/ClientAddress.php` and its line-for-line Node port
`services/web/src/core/ClientAddress.js` are the whole rule: try each header in `CF_IP_HEADERS` in order,
and inside one walk `X-Forwarded-For` right-to-left across the trusted hops, stopping at the first address
that is not trusted — where a loopback, private or
link-local peer is trusted without being listed and an unlisted *public* peer's header is not read at all.

- Do not read `req.ip`, `socket.remoteAddress`, `$_SERVER['REMOTE_ADDR']` or the header directly in a new
  call site. On Azure the socket peer is the front end and it rotates per request, so a limit written
  against it is a limit that never fills — silently, while looking configured.
- `trust proxy = 1` on the Node desks is for the **scheme** (the gateway terminates TLS and the app needs
  to know it was https). It is one hop of trust, which is precisely the wrong depth for a budget; that is
  why the budgets resolve through `ClientAddress` instead of through Express.
- **A header whose answer is not an address is discarded whole; the reader never steps further left into
  it.** Left of an unusable hop is what the caller wrote. This is the one rule that separates a candidate
  list from a bypass, and it is why the port-bearing `20.87.80.141:49163` Azure puts in `X-Forwarded-For`
  ends that header rather than revealing the forged address to its left. `trace()` reports which header
  answered, as `source` / `chosen_from`, because a silent fallback to the socket is otherwise
  indistinguishable from a header that was read.
- Three settings, and `CF_IP_HEADERS` is the one that matters here: `CF_IP_STRATEGY` (`walk` default,
  `last` reproduces the shipped 2026-12-19 reading, `first` is a canary rather than an option),
  `CF_TRUSTED_PROXIES`, and `CF_IP_HEADERS` (default `x-forwarded-for, x-client-ip`). All three are
  defaulted in code to the correct production answer, so **none of them is an App Setting**: measured on
  the live account desk, the peer is link-local and therefore believed by class, which makes the trust
  list inert, and the caller arrives in `X-Client-IP` rather than the standard header. Only `web` and
  `account` read any of the keys, so only they would receive them. `docs/deploy-azure.md` §11X is the
  measurement and the reasoning; a deployment's own answer is `/api/internal/ip-shape`.
- The two runtimes must agree. `services/web/test/client-address.test.js` asserts the same table as
  `services/account/tests/cases.php`, fixture addresses from RFC 5737 only. A change to one side is a
  change to both, in the same commit.
- An IP is a person's position on the network, so the two allowed exports are `classOf()` and a 12-hex
  `fingerprint()`. The in-memory throttle key is the address; anything that leaves the process — a log
  line, an internal endpoint, a support screenshot — carries the digest and the class. `tools/ip-chain-check.js`
  is the shape to copy when a deployment needs to be interrogated about this.

## Errors and logging

- JSON errors are `{"error": {"code": "...", "message": "..."}}` with the status the caller is
  written against (400 malformed, 401 unauthenticated, 403 forbidden, 404 missing,
  422 understood-but-refused, 502 peer failed).
- A message names one cause and never contains a token, password, or vendor secret. Stack
  traces stay in the log, not the response.
- Logs go to stdout as `[service] LEVEL message` and stay greppable when several services share
  one console.
- **A log line carries no personal information.** `account` masks at the one choke point
  (`Core\Logger::redact`): an email becomes `j******@domain`, a number named by `to=`/`phone=`/
  `msisdn=` keeps its last four digits, and a 40-character-or-longer hex run is cut to six. Masking
  happens where the line is *written*, not where it is typed, so a new call site cannot forget.
  The Node desks log the path and the query *parameter names* rather than `req.originalUrl`
  (`App.safeUrl`), because `/admin/users?q=clare@holder.co.za` is a staff search that would otherwise
  copy a member's address into a file that outlives it, and because `/invite/<token>` is a spendable
  link. `notify`'s transports redact the recipient before the send is logged. A 32-hex throttle
  bucket key is *not* masked: it is already one-way, and it is the only way to follow a blocked
  address.
- Chat does not log a member's name when a socket opens; the user id answers the question.
- **No line names a peer address.** Four of them used to (`notify`/`payments`' internal guards, the
  Paystack webhook rejection, chat's rejected socket) and all four are gone rather than digested, because
  `req.ip` behind this platform's front end is the rotating ARR hop rather than the caller (F11): the
  value would scatter one misconfigured peer across a hundred lines while copying a machine's address
  into a file that outlives it. Where an address genuinely has to be correlated across lines, the 12-hex
  `ClientAddress.fingerprint()` and its class are what travels — as web's `RequestBudget` refusal does.
  And a field of an *unverified* request body never enters a log at all, digested or not.

## Internal calls

- `/internal/*` is gated by `X-Internal-Token: <CF_INTERNAL_SECRET>` (constant-time compare,
  fail-closed when the setting is empty), plus `X-Acting-User` for the audit trail. Webhook
  authenticity is a different thing and is the gateway's own signature, verified in the adapter.
- No service carries a committed value for `CF_INTERNAL_SECRET`. A literal in a public repository is
  not a secret: it is a credential anyone who clones the repository holds, and `/internal/*` answers
  on the public hostname, so an environment that relied on one was one `git clone` away from an open
  money rail. A host that does not set the App Setting gets an empty secret, every internal route
  refuses the caller, and `/api/ready` names it (`internal_token.configured: false`). Mint the value
  per environment with `openssl rand -hex 16`.
- Rotating a leaked one is an ARM settings write across the apps that call each other, done desk by
  desk: the desk that *receives* a call must be holding the new value before the desk that *sends*
  it starts using it, or the pair fails closed in between.
- One secret is currently shared across all ten apps, so one leaked value is the whole estate. The
  intended change is per-caller secrets (`CF_INTERNAL_SECRET__<SERVICE>`), which is an ARM settings
  write across ten apps and a coordinated deploy — see `docs/deploy-azure.md`.

## Money

- Amounts are integer **cents** in code and `NUMERIC(12,2)` in SQL. A value crosses to pg as a
  decimal string, never a float. Round half-up, once, where the figure is decided.

## Idempotency and races

- Anything a client or vendor may retry is keyed and made unique in the schema (client refs,
  gateway references, review decisions), then resolved with `ON CONFLICT` / re-read rather than
  a second write.
- A row that changes state under concurrency is read `FOR UPDATE` before its state is decided.

## UI

`shared/ui` is the design system served by every web service (`accofinder.css`, `navbar.js`,
icons). Pages use its classes (`.cf-card`, `.cf-btn`, …) and never inline styles; each service
keeps its own views and static assets under `views/` and `public/`.

A file in `shared/ui` carries no hostname. The bar is one script served by nine origins, so anything
off-origin — the sign-in address above all — is handed to it by the page that mounts it:
`<div id="cf-nav" data-signin-url="…">`, built from that service's own `CF_ACCOUNT`. Two things were
learned by writing the literal `http://account.accofinder.test/login` into `navbar.js`: on a deployed
host both the "Log in" button and the sign-out land on a name no public DNS answers, and a sign-out that
posts `/api/logout` without `X-Requested-With: fetch` is refused by the CSRF guard, so the click cleared
the screen but not the session. The button now sends the header, navigates even when the request fails,
and reads its destination from the attribute.

Where a page does not supply the attribute, `navbar.js` derives it from the host it is being read from
instead of falling back to a path. This platform's hosts are siblings — `<desk>.<apex>`, identity at
`account.<apex>` — in the `.test` estate and on `accofinder.com` alike, so stripping the desk label answers
correctly on any deployment. A relative `/login` would be a dead link: no Node desk serves that route, all
seven answer 404. The derivation gives up and returns the relative path only where there is no apex to hang
`account.` off — an IP (a phone preview), `localhost`, or a `*.azurewebsites.net` platform host.
