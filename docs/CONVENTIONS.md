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
  `<service>.accofinder.localhost` host.

## Auth, sessions and CSRF

- `services/account` mints one session (`cf_session`, `SameSite=Lax`, hashed in
  `account.sessions`). Other services validate it; none of them mints or stores passwords.
- State-changing JSON APIs require `X-Requested-With: fetch`; the cookie's `SameSite=Lax` is
  the other half of that guard.
- Plain HTML form posts cannot send a header, so they are checked by request origin instead:
  the `Origin` (else `Referer`) host must equal the host being posted to.
- Logout deletes the whole sign-in family, so a handoff-minted session on another host dies too.

## Errors and logging

- JSON errors are `{"error": {"code": "...", "message": "..."}}` with the status the caller is
  written against (400 malformed, 401 unauthenticated, 403 forbidden, 404 missing,
  422 understood-but-refused, 502 peer failed).
- A message names one cause and never contains a token, password, or vendor secret. Stack
  traces stay in the log, not the response.
- Logs go to stdout as `[service] LEVEL message` and stay greppable when several services share
  one console.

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
