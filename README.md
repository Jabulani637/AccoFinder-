# AccoFinder

Long-term rental marketplace for landlords and accommodation seekers — built Facebook-style:
**independent services on their own subdomains, one shared identity layer, data pulled/pushed
through contracts.**

| URL (dev) | What it is | Stack |
|---|---|---|
| `http://accofinder.localhost` | Public site: browse live rentals, search, apply | Node.js + Express |
| `http://account.accofinder.localhost` | One account/login for everyone (seeker, landlord, staff) | PHP 8.5 |
| `http://chat.accofinder.localhost` | Real-time messenger between seeker & landlord | Python + FastAPI |
| `http://portal.accofinder.localhost` | Landlord portal: listings, pricing, applications, maintenance approvals | Node.js + Express |
| `http://provider.accofinder.localhost` | Service provider portal: jobs from landlords (plumber/electrician/etc.) | Node.js + Express |
| `http://staff.accofinder.localhost` | Staff portal: review & approve listings | Node.js + Express |

Full design: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · service contracts:
[docs/CONTRACTS.md](docs/CONTRACTS.md) · coding rules: [docs/CONVENTIONS.md](docs/CONVENTIONS.md)
· Azure (SaaS) deployment map: [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)

The same code runs **locally for testing** (everything below) and **on Microsoft Azure** as a
cloud SaaS when we deploy — services are configured purely by environment variables, so there is
no local-vs-cloud code difference.

## First-time setup (one time each)

1. **Databases** — you already run PostgreSQL locally; this creates the `accofinder` database,
   roles, 18 tables and the 226-type housing taxonomy:
   ```
   right-click scripts\db-init.ps1 → Run with PowerShell
   ```
2. **Subdomains** — point `accofinder.localhost` and friends to this PC (needs admin, once):
   ```
   right-click scripts\install-hosts.ps1 → Run with PowerShell (as Administrator)
   ```
3. **Dependencies** — run once:
   ```
   cd services\account  (no deps - pure PHP)
   cd ..\web    && npm install
   cd ..\portal && npm install
   cd ..\staff  && npm install
   cd ..\chat   && pip install -r requirements.txt
   ```

## Every day

```
right-click scripts\dev-up.ps1 → Run with PowerShell
```
then open **http://accofinder.localhost** in your browser.
Stop everything with `scripts\dev-down.ps1`.

Test accounts (created by the account service seeder):
- `seeker@accofinder.local` / `Seeker1234!`
- `landlord@accofinder.local` / `Landlord1234!`
- `staff@accofinder.local` / `Staff1234!`

## Layout

```
docs/        architecture, conventions, inter-service contracts (read these first)
db/          schema.sql + taxonomy seed (the whole platform's data model)
shared/ui/   Facebook-style design system (CSS + navbar used by every page)
services/    web · account · chat · portal · staff · gateway (edge router, port 80)
scripts/     db-init · install-hosts · dev-up · dev-down
logs/        runtime logs (created by dev-up)
```

Each service folder is self-contained: its own `README.md`, `.env`, and class-based
`Controller → Service → Repository` code. Nothing reaches into another service's tables
except the documented read-only identity pulls and the `platform.events` outbox.
