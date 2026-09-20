# AccoFinder — Engineering Conventions

## OOP (mandatory)
All application logic lives in **classes** — no procedural scripts. Standard layering:

```
Route/Controller  →  Service (business rules)  →  Repository (SQL only)  →  PostgreSQL
```

- **Node/Express (JS)**: ES6 `class` everywhere. `src/core/` = framework (App, Router helpers,
  Config, Db, HttpClient, SessionAuth), `src/controllers/`, `src/services/`, `src/repositories/`,
  `src/models/` (plain data classes with validation). One file per class, PascalCase filenames
  (`ListingRepository.js`). Async/await only. CommonJS (`require`) for zero-config Node.
- **PHP**: strict_types=1, one class per file, namespaces `AccoFinder\…`, PSR-12 style.
  `src/Core/` (App, Router, Request, Response, Database, Session, View), `src/Controllers/`,
  `src/Services/`, `src/Repositories/`, `src/Models/`. No frameworks — hand-rolled class
  micro-framework so the learning surface is the architecture itself.
- **Python**: `class`-based modules, type hints, dataclasses for models. Layout:
  `app/core/` (Config, Db, Hub), `app/api/` (routers), `app/services/`, `app/repositories/`,
  `app/models/`. snake_case files.

## Security rules
- Passwords: `password_hash()` (PHP bcrypt) / `bcrypt` lib elsewhere — hash created ONCE by
  account service; no other service ever sees or stores passwords.
- All SQL parameterized. All HTML output escaped (PHP `htmlspecialchars`, JS `escapeHtml()` in
  `shared/ui`, Python via FastAPI JSON).
- Session tokens: 256-bit random, stored hashed (see CONTRACTS §1). CSRF: `SameSite=Lax` cookie +
  `X-Requested-With: fetch` required on all state-changing JSON APIs.
- Every protected route calls the shared `SessionAuth` component; roles enforced server-side.

## Configuration
Each service reads `services/<name>/.env` (never committed with real secrets; `.env.sample`
provided). Common keys: `CF_DB_HOST, CF_DB_PORT, CF_DB_NAME=accofinder, CF_COOKIE_DOMAIN=
.accofinder.localhost, CF_SESSION_COOKIE=cf_session`. DB users:
- account service → `acco_owner` (full DDL/DML on its schemas)
- other services → `acco_service` (own-schema DML + read-only `account`)

## UI (Facebook-style design system)
`shared/ui/accofinder.css` + `shared/ui/navbar.js` are copied/served by each web service
(gateway also serves `/static/*` from `shared/ui`). Look: top blue-white navbar, rounded cards,
`#1877F2` primary, `#F0F2F5` canvas, system font stack, 8px radii. Class components: `.cf-nav`,
`.cf-card`, `.cf-btn`, `.cf-input`, `.cf-chip`, `.cf-avatar`. Never inline styles in pages.

## Errors & logging
JSON errors per CONTRACTS §4. Each service logs to stdout: `[service] LEVEL msg`.

## Git-free layout, absolute roots
Repo root: `C:\Users\hp\Desktop\ACCOFINDER`. Nothing outside it. No npm workspaces — each service
has its own `package.json` / `requirements.txt` / composer-free PHP autoloader (custom PSR-4-style
spl_autoload in `src/Core/Autoload.php`).
