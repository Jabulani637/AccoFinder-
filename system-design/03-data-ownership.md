# 03 — Data ownership

The most consequential document in this set, because this is where the design and the deployment
diverge the most. `docs/ARCHITECTURE.md:47-57` specifies **one database per service**; the code as
it runs today has **three**, one shared role, and four live SQL shortcuts into other services'
schemas.

## 3.1 What exists on the cluster right now

Verified with `psql` against the live Postgres on :5433, 2026-09-22:

| Database | Schemas with tables | Connected to by | As role |
|---|---|---|---|
| `accofinder` | `account` (7) · `listings` (7) · `applications` (1) · `chat` (4) · `maintenance` (6) · `staff` (3) · `platform` (1) | account | `acco_owner` |
| | | web, portal, staff, provider, chat | `acco_service` |
| `acco_notify` | `notify` (7) | notify | **`postgres`** (`services/notify/.env:9`) |
| `acco_payments` | `payments` (8) | payments | **`postgres`** (`services/payments/.env:10`) |
| `postgres` | — | provisioning only (`scripts/db-init.ps1`) | `postgres` |

Three, not the five `docs/ARCHITECTURE.md:63` claims and not the seven `docs/CONTRACTS.md:550-553`
targets (`acco_account, acco_market, acco_maintenance, acco_chat, acco_staff, acco_notify,
acco_payments`). Task **#13** is the open work.

Two details that only show up in a live query:

- **`accofinder.applications` has one table**, not three. `seeker_preference` and
  `listing_nearby_cache` do not exist in the running database even though `db/schema.sql:275,287`
  creates them — see §3.7.
- **notify and payments connect as the `postgres` superuser.** Everywhere else the platform is careful
  about least privilege (`acco_service` gets no DDL, `tenant_profiles` is revoked) and then two
  services — the ones holding PII-adjacent delivery addresses and the entire money ledger — connect as
  the cluster owner. Fix in [09-gaps-and-drift.md §8](09-gaps-and-drift.md).

## 3.2 Grants: ownership is a convention, not a constraint

`scripts/db-init.ps1:25-38` is the whole privilege model, and it grants **one role everything**:

```
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA
      listings, applications, chat, maintenance, staff, platform TO acco_service;
GRANT SELECT ON ALL TABLES IN SCHEMA account TO acco_service;
GRANT DELETE ON account.sessions TO acco_service;
```

So every Node/Python service shares `acco_service` and *can* write every schema in `accofinder`.
Which service actually writes which table is enforced by code review and by the repository layer, not
by Postgres.

Exactly one carve-out is real, and it is the one that protects the most sensitive data on the
platform — placed *after* the blanket grant on purpose (`db-init.ps1:34-37`):

```
GRANT ALL PRIVILEGES ON account.tenant_profiles, account.profile_shares TO acco_owner;
REVOKE ALL ON account.tenant_profiles, account.profile_shares FROM acco_service;
```

A tenant's ID number and bank account are unreadable by SQL from any other service, and the only door
is account's HTTP surface (`docs/CONTRACTS.md:176-215`). `docs/CONTRACTS.md:11` also promises the
remaining `account` SELECT grant "is revoked at integration to make it structural". **That has not
happened**, and it is why the four shortcuts in §3.6 are possible at all.

Also note what is *absent*: `db-init.ps1:26-33` never mentions the `notify` or `payments` schemas.
`db/schema.sql:490,593` creates them inside `accofinder`, so a full run of the file leaves two
unreachable orphan schemas in the wrong database. They are harmless because both services point at
their own DB and apply their own block
(`services/notify/scripts/db-init.mjs:55-61`, `services/payments/scripts/init-db.js:34-48`) — but the
next person to read `accofinder` will wonder which is authoritative. It's the per-service ones.

```mermaid
graph LR
  subgraph accofinder["accofinder (shared by 5 services)"]
    ACCT["account.*<br/>tenant_profiles + profile_shares<br/>REVOKE'd from acco_service"]
    LST["listings.*"]
    APP["applications.application"]
    CH["chat.*"]
    MNT["maintenance.*"]
    STF["staff.*"]
    PLT["platform.events"]
  end
  subgraph own["genuinely separate"]
    NOT[("acco_notify<br/>notify.*")]
    PAY[("acco_payments<br/>payments.*")]
  end
  ACC[account] -->|owner role| ACCT
  WEB[web] --> LST
  WEB --> APP
  WEB -->|read, §3.6| CH
  POR[portal] --> LST
  POR --> APP
  PRO[provider] --> MNT
  STAFF[staff] --> STF
  STAFF -->|read, §3.6| ACCT
  POR --> PLT
  WEB --> PLT
  PRO --> PLT
  NOT2[notify] --> NOT
  PAY2[payments] --> PAY
```

## 3.3 Table inventory, by owning domain

**`account` — identity, source of record. Sole writer: `services/account` (PHP).**

| Table | Purpose | Cross-service meaning |
|---|---|---|
| `users` (:9) | one row per human, one role | `role` gates every service; `is_verified` gates apply/chat/maintenance; `is_suspended` blocks all; `taken_down_by`/`by_user_id` in other schemas point here **without FK** |
| `profiles` (:23) | 1:1 public extras | read by other services only through `GET /api/profile` |
| `sessions` (:32) | server-side sessions | PK is `sha256(cookie)` (:33) — a dumped table cannot be replayed |
| `otp_codes` (:42) | verification codes | `channel ∈ email,sms`, `purpose ∈ verify_phone,verify_email,reset_password` |
| `password_resets` (:55) | single-use reset tokens | `token_hash` PK, raw token never stored |
| `tenant_profiles` (:70) | 29-field rental identity, **PII vault** | `id_number_enc`/`bank_account_enc` are AES-256-GCM envelopes; only `*_tail` is printable. Comment :68: "No service outside account ever reads this table" — and the grant makes that structural |
| `profile_shares` (:129) | immutable per-(tenant,listing) snapshot | `landlord_user_id` names the only reader; `token` is the only handle anyone else ever holds |

**`listings` — inventory. Writer: `services/portal`.** `taxonomy_category` (:155), `taxonomy_type`
(:161), `amenity` (:169) are reference data; `listing` (:175) carries `status` (:195),
`taken_down_by` (:198, plain BIGINT, **no FK** — a staff user id), `approval_letter` (:213) and
`approval_channels` (:216, `TEXT[]`, consumed by notify at decision time); `listing_amenity` (:218),
`listing_photo` (:224, stores the **storage key**, never a URL — §7 of CONTRACTS), `status_history`
(:232).

**`applications` — the join between a seeker and a listing. Two writers.** `application` (:246) is
INSERTed by **web** (`ApplicationRepository.js:39,97`) and UPDATEd by **portal** (`:67`). It stores
`disclosure_token` (:260, a soft FK into `account.profile_shares.token`, holding no PII itself) and
`decision_letter` (:271, the frozen copy actually sent).

**`chat` — writer: `services/chat`.** `conversation` (:297, `last_seq` monotonic cursor),
`participant` (:304, `last_read_seq` per user), `message` (:312), `presence` (:326).

**`maintenance` — writer: `services/provider`.** `service_category` (:337, 14 seeded trades),
`provider_profile` (:344, `verification` set **by staff**, `trades INT[]`), `service_request` (:368,
`landlord_id` denormalised from the listing so the landlord's queue is one indexed read, `rating`
1-5), `request_status_history` (:405). Plus two orphans, `landlord_provider` (:358) and
`request_photo` (:398) — §3.7.

**`staff` — writer: `services/staff`.** `review_log` (:425, `decision ∈ approve,reject,takedown,restore`
— the CHECK is DROPped and re-ADDed at :436-438 to overwrite pre-Phase-6 constraints),
`user_admin_log` (:440, `ok=false` records that the *peer* service refused, i.e. staff logs its own
failures), `staff.events` (:454).

**`platform` — `platform.events` (:467).** The pre-v2 shared outbox, still the only outbox with real
multi-writer traffic. Written by portal, web and provider (and by staff's dead legacy bridge); read by
nobody as a feed — §3.5.

**`payments` — writer: `services/payments`, in `acco_payments`.** `payer` (:494), `plan` (:503, `perks`
JSONB like `max_listings` — read by portal's limits and notify's entitlement), `subscription` (:512),
`charge` (:525: `kind ∈ application_fee,deposit,plan,invoice,usage`; `listing_id` :529 and
`request_id` :530 are **plain ids, deliberately no FK**, "cross-DB safe"), `payout` (:541),
`gateway_event` (:555), `money_history` (:566, polymorphic audit with `table_name` CHECK and
`by_actor ∈ user:<id>|staff:<id>|webhook|system`), `payments.events` (:577).

**`notify` — writer: `services/notify`, in `acco_notify`.** `entitlement` (:597, `plan_code` records
which payments tier justified it), `notification` (:604, `owner_user_id` :655 = the landlord whose
quota was charged — the distinction between "who receives" and "whose plan pays"), `delivery` (:616,
`skip_reason ∈ no_entitlement,no_channel_target`), `usage_log` (:629), `recipient_contact` (:664, a
PII address snapshot with **no FKs at all**), `notify.events` (:641).
`recipient_preference` is **not in `db/schema.sql`** — it exists only in
`services/notify/scripts/db-init.mjs:105`, which is the second place this set flags schema.sql as not
the whole truth.

## 3.4 Foreign keys, and where they are fiction

28 FKs cross schemas, and **every one of them points at `account.users.id` or `listings.listing.id`**
— i.e. every genuine cross-domain reference in the model. Full list:
`listings.listing.landlord_id`→users (:177) · `applications.application.listing_id`→listings (:248),
`.applicant_id`→users (:249) · `applications.seeker_preference.user_id` (:276) ·
`chat.conversation.listing_id` (:299), `chat.participant.user_id` (:306), `chat.message.sender_id`
(:315), `chat.presence.user_id` (:327) · `maintenance.provider_profile.user_id` (:345),
`landlord_provider.landlord_id`/`.provider_id` (:359-360), `service_request.listing_id` (:370),
`.tenant_id` (:371), `.landlord_id` (:372), `.provider_id` (:383) · `staff.review_log.listing_id`
(:427), `.reviewer_id` (:428), `user_admin_log.admin_id` (:442), `.target_id` (:443) ·
`payments.payer.user_id` (:495), `subscription.user_id` (:514), `charge.user_id` (:527),
`payout.user_id` (:543) · `notify.entitlement.owner_user_id` (:598), `notification.recipient_id`
(:606), `usage_log.owner_user_id` (:631).

Those FKs are **already fiction for the two services that are properly split**: 
`services/payments/scripts/init-db.js:45` and `services/notify/scripts/db-init.mjs:68` strip
`REFERENCES account.users(id)` when they apply their own block, and `db/schema.sql:650-654` documents
why. So the same column is a hard constraint in `accofinder` and a bare integer in `acco_payments` —
which is the correct end state, and the reason the "plain id, no FK" columns elsewhere are not sloppiness.

The **soft FKs** (no constraint, cross-service meaning — the list anyone extending the schema needs):
`applications.disclosure_token` → `account.profile_shares.token` (:260) ·
`listings.listing.taken_down_by` → `account.users.id` (:198) · `listings.status_history.by_user_id`
(:238) · `maintenance.request_status_history.by_user_id` (:409) · `payments.charge.listing_id` (:529)
· `payments.charge.request_id` → `maintenance.service_request.id` (:530) ·
`notify.notification.owner_user_id` (:655) · `notify.usage_log.notification_id` (:633) ·
`notify.recipient_contact.recipient_user_id` (:665) · every id in the four `events` tables, which
lives only inside `payload` JSONB.

## 3.5 Event, outbox and audit tables

Four outboxes with identical shape `(id BIGINT IDENTITY, type TEXT, actor TEXT, payload JSONB,
at TIMESTAMPTZ)`. Each is written **inside the same transaction** as the row that caused it —
`staff.events` with `review_log` (`ReviewRepo.js:23-38`), `payments.events` with the money row
(`LedgerRepo.js:89`). That is the pattern done right: no event can exist for a change that did not
commit.

| Outbox | Writers (in-transaction) | Tail endpoint | **Consumers** |
|---|---|---|---|
| `platform.events` | portal (`EventRepository.js:12`), web (`:27`), provider (`EventRepo.js:48`), staff legacy (dead), seeds | none of its own — `recentForLandlord` reads it as a *display* feed (`DashboardService.js:20`) | **none** |
| `staff.events` | `ReviewRepo.js:32` | `GET /api/events` (`Router.js:111`) | **none** |
| `payments.events` | `LedgerRepo.js:89` | `GET /api/events` + `/latest` (`Router.js:134-135`) | **none** |
| `notify.events` | `EventRepo.js:23` | `GET /api/events` (`Router.js:110`) | **none** |

`docs/CONTRACTS.md:137-139` says the web bell "tails portal + provider event feeds". That was
superseded by the one-bell design (`docs/CONTRACTS.md:570-577`): the bell is an HTTP read of notify,
and web's `NotificationService` runs no SQL. `web/src/repositories/EventRepository.js:50-55` `tail()`
now has **zero callers**, and the `notification.request` type (:43) is written by a helper no call
site uses.

The design intent — pull-based, checkpointed, consumer-resumes-where-it-stopped
(`docs/ARCHITECTURE.md:189-192`) — is fully built on the *producer* side and completely unbuilt on the
*consumer* side. Today every cross-service effect is a synchronous HTTP call inside a user's request,
and the outbox is a durable audit log that nothing reads. [09-gaps-and-drift.md §5](09-gaps-and-drift.md).

Audit tables that *are* read: `listings.status_history` (portal writes `ListingRepository.js:169`,
staff's review screen shows it), `maintenance.request_status_history` (provider `JobRepo.js:161`),
`payments.money_history` (the receipt trail), `staff.review_log` + `user_admin_log` (the `/audit`
page), and `payments.gateway_event`, which doubles as the webhook audit log.

## 3.6 Where a service reaches into a schema it does not own

Four live shortcuts, plus one that is dead-but-compiled. This is the list task #8/#13 has to clear.

| # | Reader | SQL | Live? |
|---|---|---|---|
| 1 | **chat → listings** | `conversation_repo.py:208-210` `SELECT … FROM listings.listing LEFT JOIN listings.taxonomy_type … taxonomy_category` for thread headers | **yes** — every conversation list |
| 2 | **web → chat** | `ChatRepository.js:28-30` `findPairConversation`, called at `ConversationService.js:86` *before* POSTing to chat's API — the DB read wins if it finds a row | **yes** — messaging about a listing |
| 3 | **staff → account** | `LegacyUserSource.js:76-77` `FROM account.users u LEFT JOIN account.profiles`, reached from `UserDirectory.js:58,87,94`. `CF_USER_SOURCE` is unset in `services/staff/.env`, so `sourceMode()` returns `'auto'` (`Config.js:116`) and the fallback runs whenever account's directory endpoint 404s | **yes in dev** |
| 4 | **web + portal → applications** | two writers on one table (§3.3) — web inserts, portal updates. `docs/ARCHITECTURE.md:52` assigns `applications` to portal's `acco_market` | **yes, by design-today** |
| 5 | staff → listings / platform | `LegacyMarketSource.js:174` `UPDATE listings.listing`, `:184` `INSERT INTO listings.status_history`, `:192` `INSERT INTO platform.events` | **no** — `CF_MARKET_SOURCE=api` (`staff/.env:21`) and `MarketGateway.transition()` (`:238-253`) has no legacy fallback at all, so the write path is unreachable code. Reads still fall back to SQL on portal 404/405 (`:121,144,172,186`) |

Chat's is the most instructive: `services/chat/app/core/identity_client.py:4` records that identity
*used* to be `SELECT … FROM account.sessions` and *was* migrated to HTTP. The listings read is the
same shortcut, one migration behind.

**Clean, and worth naming so nobody "fixes" them:** `notify` touches only `notify.*`; `payments` only
`payments.*`; `provider` only `maintenance.*` + `platform.events` (its old `LEFT JOIN listings.listing`
was replaced by `MarketClient`, `JobService.js:61`); and portal's own comment states the rule it
follows — "identity is an HTTP read — this service has no grant" (`Portal.js:84`).

## 3.7 Constraints that document the intended queries

These are the design decisions Postgres is recording, and the ones to preserve through the #13 split.

**Idempotency keys — the load-bearing five:**

| Constraint | Where | What it makes safe |
|---|---|---|
| `gateway_event UNIQUE (source, event_id)` | `schema.sql:562` | Paystack webhook replay. The only constraint **asserted in code**: `services/payments/scripts/init-db.js:152-159,174` refuses to report `db:init` success without it |
| `application UNIQUE (listing_id, applicant_id)` | `:263` | one application per seeker per listing; drives `409 already_applied` and the bulk-apply `already_applied` outcome |
| `message UNIQUE (conversation_id, seq)` + `conversation.last_seq` + `participant.last_read_seq` | `:322,:301,:308` | client-generated seq = retry-safe ordering; **unread count is arithmetic, not a scan** |
| `delivery UNIQUE (notification_id, channel)` | `:625` | a second send is an UPDATE, never a duplicate row |
| `profile_shares UNIQUE (user_id, listing_id)` | `:138` | re-applying refreshes the frozen snapshot instead of minting a second disclosure |

**Indexes that name a query:** `listing_status_idx` (:202) + the `DEFAULT 'draft'` — the moderation
queue (`LegacyMarketSource.js:152` runs `WHERE status='submitted'` with `min(updated_at)` for queue
age) · `listing_city_idx ON listing (lower(city))` (:204) — an **expression** index, so search must
write `lower(city)` or it silently stops being index-only · `listing_landlord_idx` (:203) — "my
listings" · `sr_status_idx`/`sr_landlord_idx`/`sr_provider_idx`/`sr_tenant_idx` (:393-396) — one
`service_request` table filtered by all three parties ·
`notification_recipient_idx (recipient_id, id DESC)` (:613) — the bell is keyset-paged newest-first ·
`usage_unbilled_idx ON usage_log (owner_user_id) WHERE NOT billed` (:638) — the billing sweep ·
`*_events_idx (type, id)` (:461,:474) — the `WHERE type=$1 AND id>$2 ORDER BY id` tail shape.

**A trap for the split:** 13 more indexes exist *only* in
`services/payments/scripts/init-db.js:52-66` (`charge_request_idx … WHERE request_id IS NOT NULL`,
`charge_listing_idx`, `money_history_idx (table_name,row_id,id)`, `gateway_event_type_idx`, the two
partial `*_gateway_ref_idx` for reconciliation, and more) and **not** in `db/schema.sql`. Any doc or
migration derived from `schema.sql` alone will lose them.

## 3.8 A fresh database cannot be built today

`db/schema.sql:287-291` declares

```sql
CREATE TABLE IF NOT EXISTS listing_nearby_cache (
  listing_id  BIGINT PRIMARY KEY REFERENCES listing(id),   -- unqualified
```

while `SET search_path TO applications` (:244) is still in effect, so Postgres resolves the target to
`applications.listing`, which does not exist. Compare `:248`, which correctly writes
`listings.listing(id)`.

Executed, not theorised: `psql -v ON_ERROR_STOP=1 -f db/schema.sql` against a throwaway database
stops with

```
schema.sql:291: ERROR:  relation "listing" does not exist
```

and the new database contains **`account`, `applications`, `listings` only**. Because `db-init.ps1:8`
sets `ON_ERROR_STOP=1`, everything after line 291 — the entire `chat`, `maintenance`, `staff`,
`platform`, `payments` and `notify` sections — never runs. The grant block then fails too, since
`db-init.ps1:26-33` names schemas that were never created.

The live `accofinder` survives only because it predates the table: it has `chat`, `maintenance`,
`staff` and `platform`, and is *missing* `seeker_preference` and `listing_nearby_cache` (§3.1) —
which is exactly the fingerprint of a script that died at line 291 on the day it was run.

One token fixes it: `REFERENCES listings.listing(id)`. Until then no new environment — staging, a
second developer's machine, an Azure restore — can be provisioned from this repo. Ranked #1 in
[09-gaps-and-drift.md](09-gaps-and-drift.md) for that reason.

## 3.9 Tables with no code

| Table | Schema line | Status |
|---|---|---|
| `applications.seeker_preference` | :275 | no reference anywhere in `services/`; `docs/CONTRACTS.md:287-289` specifies `GET/PUT /api/me/preferences` against it. Task **#15** |
| `applications.listing_nearby_cache` | :287 | same — plus it is the fresh-install breaker (§3.8) |
| `maintenance.landlord_provider` | :358 | no reference; `docs/CONTRACTS.md:367-368` specifies `POST /api/my-providers` into it |
| `maintenance.request_photo` | :398 | no reference; `docs/CONTRACTS.md:361` defers it ("upload later phase"), so this one is honest |

Roughly 4 of `accofinder`'s 29 table-equivalents are schema for features that were designed, specced
and never built. They are not defects — they are the backlog, written in SQL.
