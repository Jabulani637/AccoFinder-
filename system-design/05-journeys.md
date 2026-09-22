# 05 — Journeys, as the code runs them

Eight sequence views of the flows that carry the platform. Each one ends at a line in
`scripts/smoke-test.mjs`, because in this repo a flow is only documented as working if a probe
drives it through the :80 gateway with real cookies and reads the database back as evidence.

```
SUITES = journey.js  notify.js  pages.js  seed-tenant-answers.js  gate-probe.js
         bank-share-probe.js  bulk-apply-probe.js  publish-probe.js  media-probe.js
         bell-probe.js  letter-probe.js  role-journey.js          (scripts/smoke-test.mjs:32-36)
```

## 5.1 Registration → verification → the right front door

```mermaid
sequenceDiagram
  participant B as Browser
  participant A as account :8000 (PHP)
  participant T as Twilio/SMTP
  B->>A: POST /api/register {full_name,email,password,phone,role}
  A->>A: password_hash · user created is_verified=false
  A->>T: queue code on every reachable channel (email always, sms if phone)
  A-->>B: 201 {user_id, verification:{required,channels,sent_to}}
  B->>A: POST /api/verify {email, code}
  A->>A: flip is_verified, cancel sibling codes, mint cf_session
  A-->>B: 200 {ok,user,verified_via,token} + cookie (Domain=.accofinder.localhost)
  B->>A: follow ?next or roleLanding(role)
  Note over A,B: seeker → www · landlord → portal · provider → provider · staff/admin → staff
```

Two facts give this flow its shape. Only **`account` sets the cookie** — no other service may mint a
session (`docs/CONTRACTS.md:8`). And the landing decision is made from the **role**, not from a
preference: `roleLanding` in `PageController::baseVars()`, with an explicit `?next=` always winning.

Dev convenience that must not ship: `CF_AUTO_VERIFY_ON_REGISTER=true` skips the challenge and
`CF_DEV_REVEAL_OTP=true` returns the codes in the response. Production ships both `false`
(`docs/CONTRACTS.md:64-66,151`).

**Proved by** `role-journey.js` (words, roles, landings, per-role nav) and `pages.js`.

## 5.2 A photo from a landlord's disk to a stranger's screen

The media contract in three moves, because this is the flow where "the key is the contract" earns its
keep (`docs/CONTRACTS.md:479-487`).

```mermaid
sequenceDiagram
  participant L as Landlord browser
  participant P as portal :3100
  participant M as MediaStore (disk | Azure Blob)
  participant W as web :3020
  L->>P: POST /api/listings/:id/photos (multipart, ≤5 MB, jpg|png|webp)
  P->>P: magic bytes re-checked AFTER write — declared mime is not trusted
  P->>P: enforce max 8 per listing
  P->>M: put(bytes) → key photos/{uuid}.{ext}
  P->>P: INSERT listings.listing_photo(path = the key, nothing else)
  P-->>L: 201 {id, path, url: "http://portal…/media/photos/…", delete_url}
  W->>P: GET /internal/listings/:id (X-Internal-Token)
  P-->>W: row with BOTH path and absolute url
  Note over W: <img src> = url ‖ path, resolved once in the controller<br/>via UrlBuilder.photo(), which passes an<br/>absolute value through untouched
  W-->>W: own GET /api/listings/:id re-publishes the same absolute srcs
```

The failure this guards against is real and specific: joining an already-absolute URL onto a media
base produces `http://base/http://cdn/…` and the photo stops loading. `UrlBuilder.photo()`
(`services/web/src/core/UrlBuilder.js`) therefore passes absolutes through and refuses `..` keys
rather than re-homing them; `services/staff/src/core/MediaUrl.js` is the same rule for a key-only
row, resolving against `CF_MEDIA_BASE`.

**Proved by** `media-probe.js` — 18 checks: key shape, bytes on disk, staging emptied, GET returns
the file byte-identical, the internal API carrying the absolute URL, the www page's
`<img id="cf-hero-photo">`, **www's own JSON API**, the staff photo page, 415 on a non-image, 413 at
6 MB, no orphan row, delete → URL 404s.

## 5.3 Publish: the same click, two destinations

```mermaid
sequenceDiagram
  participant L as Landlord
  participant P as portal
  participant S as staff portal
  L->>P: POST /api/listings {…, action: post}   (no photo yet)
  P-->>L: 201 {posted:false, status:"draft", missing:["photo…"]}
  L->>P: upload 1 photo, then POST /api/listings/:id/submit
  P->>P: completeness gate + role of the ACTOR decides the target
  P-->>L: {from:"draft", to:"live"} — no staff queue
  P->>P: listings.status_history + platform.events(listing.status.changed, action=publish)
  Note over P: the identical submit made BY STAFF on a member's behalf<br/>goes draft → submitted and waits in the review queue
  S->>P: POST /internal/listings/:id/transition {to:"live", by}
```

The rule that makes this safe is that **the destination is decided by the actor's role, not by two
code paths** (`docs/CONTRACTS.md:418-427`). One gate, one validator, one history writer; only the
target state differs.

**Proved by** `publish-probe.js` §1-2 and §9, including that a photoless post keeps the draft and
says what is missing *in the landlord's words on the photos page*, and that no Post button is offered
until the gap is filled.

## 5.4 Moderation: takedown, and who may undo it

```mermaid
sequenceDiagram
  participant F as staff
  participant S as staff portal :3200
  participant P as portal :3100
  participant W as web
  participant N as notify
  F->>S: POST /api/review/:id {decision:"takedown", reason}
  S->>S: reason ≥ 10 chars, else 400 reason_too_short BEFORE anything is filed
  S->>P: POST /internal/listings/:id/transition {to:"deactivated", reason, by:staffId}
  P->>P: only portal sets taken_down_by + reject_reason
  P-->>S: 200 {status:"deactivated"}
  S->>S: INSERT staff.review_log + staff.events (same transaction)
  S->>N: POST /api/notify (kind listing.status, owner = landlord)
  N-->>N: bell row for the landlord, naming who and why
  W->>W: listing leaves the live feed; its page 404s
  Note over P: landlord POST /reactivate → 403, and the portal<br/>offers no Reactivate button at all
  F->>S: {decision:"restore", reason} → live, stamp CLEARED not left lying
```

Four decisions exist — `approve | reject | takedown | restore` — and `GET /api/review/:id` returns
`actions[]` computed from the row's *current* status, so the screen cannot offer an illegal one. A
fifth answers 400; a decision that no longer fits answers 409.

**Proved by** `publish-probe.js` §4-8 (18 checks including the landlord's bell text, the 403, and
that a landlord's *own* pause stays undoable by them).

## 5.5 Apply: consent, a token, and no PII in the marketplace

The most security-relevant flow in the system.

```mermaid
sequenceDiagram
  participant K as Seeker
  participant W as web :3020
  participant A as account :8000
  participant P as portal :3100
  K->>W: POST /api/listings/:id/apply
  W->>A: GET /api/tenant-profile (seeker's cookie) — the gate, asked ONCE
  A-->>W: readiness{percent, missing[]}
  alt missing anything
    W-->>K: 409 profile_incomplete {missing[], missing_labels[], profile_url}
    Note over W: www keeps NO copy of the rule — it passes<br/>account's list straight through, so the meter,<br/>the card and the 409 cannot drift
  else ready
    W->>A: POST /api/tenant-profile/share {listing_id, landlord_user_id}
    A->>A: freeze snapshot in account.profile_shares<br/>UNIQUE(user_id,listing_id) → reuse the token
    A-->>W: 32-hex token
    W->>W: INSERT applications.application (disclosure_token = the ONLY<br/>personal handle stored; no name, no address, no ID)
    W->>P: (landlord side) GET /api/applications → list
    K->>P: landlord opens ?identity=<appId>
    P->>A: GET /api/tenant-profile/shared/:token (LANDLORD's cookie)
    A->>A: caller must be the landlord_user_id on the row
    A-->>P: frozen snapshot, id_number decrypted for this one disclosure
    Note over P: never cached, no PII column, 404 (not 403) when<br/>the caller is not that landlord, so tokens can't be probed
  end
```

Two design choices do the heavy lifting. **Applying *is* the consent act** — there is no separate
"share my details" step to forget, and the disclosure is frozen at apply time, so a landlord cannot
see a later edit. And **account is unavailable ⇒ nothing is filed**: a 502 rather than an application
no landlord can assess (`docs/CONTRACTS.md:244-246`).

Bulk apply wraps the same gate: `POST /api/bulk-apply`, ≤20 listings, the gate asked **once for the
run**, each listing answered individually as `applied | already_applied | not_available` so one gone
listing does not stop the run.

**Proved by** `gate-probe.js`, `bank-share-probe.js`, `bulk-apply-probe.js`, and
`seed-tenant-answers.js` (which fills the 18 required fields so the others can run).

## 5.6 The acceptance letter

```
portal accept → AcceptanceLetter renders tokens from the application row
  → {applicant_name} {listing_title} {city} {rent} {move_in_date} {occupants(_plural)}
    {landlord_name} {decided_on} {next_steps}
  → template (1600 cap) + note clipped to 1900 (HARD_MAX)
  → POST /api/notify {kind:'application.decision', channels: listing.approval_channels,
                      owner_user_id: THE LANDLORD}
  → applications.decision_letter = the text AS SENT (frozen)
```

Landlord text is never `eval`'d or HTML-parsed and an unknown `{token}` is left exactly as typed.
Rent renders `R12 500`; a stored `DATE` goes through `Validators.dateOnly()`, **never**
`toISOString()`, which shifts a day behind UTC — the kind of bug this paragraph exists to prevent
from being reintroduced. `owner_user_id` is the landlord so the email/SMS is metered against *their*
plan. The engine then narrows channels (kind policy → entitlement → preference → quota → addressable
target) and reports each hop `delivered`/`skipped`; a free landlord who ticked "email" gets the bell
copy plus a `skipped` row, and `inapp` is forced into every channel set
(`Validators.js:193-202`).

**Proved by** `letter-probe.js`.

## 5.7 Maintenance: tenant → landlord → tradie → rating

One guarded state machine, three parties, no direct SQL from anyone but its owner.

```mermaid
sequenceDiagram
  participant T as Tenant (verified seeker)
  participant W as web
  participant PR as provider :3300
  participant L as portal
  participant V as Provider tradie
  participant N as notify
  T->>W: POST /issues {listing_id, category, title, urgency}
  W->>W: tenancy check — I must have an ACCEPTED application on this listing
  W->>PR: POST /internal/requests (X-Internal-Token, X-Acting-User)
  PR->>PR: INSERT maintenance.service_request status=pending, landlord_id denormalised from listing
  PR-->>N: notify the landlord (request.approved family)
  L->>PR: POST /internal/requests/:id/transition {to:"approved", by:landlord}
  L->>PR: GET /internal/providers?trade=&area= (directory picker)
  L->>PR: transition {to:"assigned", provider_id, quote_zar?, scheduled_for?}
  PR-->>N: job.assigned → the provider's bell
  V->>PR: POST /api/jobs/:id/accept → assigned→in_progress, started_at
  V->>PR: POST /api/jobs/:id/complete {completion_notes} → completed
  L->>PR: transition {to:"confirmed", rating 1-5}
  PR->>PR: every hop: request_status_history + platform.events
```

`pending → approved → assigned → in_progress → completed → confirmed`, with `declined` (landlord,
note required) from `pending` and `cancelled` (tenant) only **while pending or approved, never after
assignment** (`docs/CONTRACTS.md:411-415`). The legal moves live in
`services/provider/src/models/RequestTransition.js`, and web/portal/staff all mutate requests only
through `POST /internal/requests/:id/transition` — the cleanest boundary in the codebase.

⚠️ Provider's *own* verification of tenancy — `GET /internal/applications` on portal — is a call
whose route was never registered, so this leg currently fails closed.
[09-gaps-and-drift.md §4](09-gaps-and-drift.md).

**Proved by** `journey.js` (the maintenance act of the full-journey probe).

## 5.8 Chat, the bell, and money

**Chat** rides its own transport. `web`/`portal` `POST /api/conversations` with the *end user's*
cookie (no internal surface exists on chat), then the browser opens `wss?://chat…/ws` through the
gateway's raw upgrade tunnel. Status is WhatsApp-shaped, `sent → delivered → read`, and
`chat.message UNIQUE(conversation_id, seq)` plus `participant.last_read_seq` make reconnect replay
idempotent and the unread badge pure arithmetic. Presence is a table, not a memory — `chat.presence`,
so any instance can answer it.

**The bell** is one component reading one engine through one pair of machine routes. Each surface
resolves the visitor from **its own** cookie, then asks notify for that member's feed, and re-publishes
it same-origin at `GET /api/notifications` (CONTRACTS §9). A dead engine **empties** the bell
(`{items:[], unread:0}`) rather than 500ing the page it hangs off. Only the destination differs per
surface: a relative `link` is resolved against the host showing it — a landlord's `/applications`
opens the portal, the same row on www opens the seeker site — an absolute link is left as written.

**Money** moves in exactly one direction: UI → `payments` → gateway → **webhook** → state.

```
POST /api/mine/checkout {kind, listing_id?|request_id?|plan_code?}
  → GatewayAdapter (Paystack iff CF_PAYSTACK_SECRET_KEY is set, else StubGateway)
  → hosted checkout_url → payer pays off-site
  → POST /api/webhooks/paystack  (HMAC signature; deduped by gateway_event UNIQUE(source,event_id))
  → charge pending→auth→paid, money_history row, payments.events(charge.paid) in one transaction
  → POST /api/notify payment.received
```

Only webhooks move a charge or a payout; no UI click does (`docs/CONTRACTS.md:447-448`). A payout is
`user_id, amount_zar, note` minus `CF_PLATFORM_FEE_PCT=10`. The stub gateway's `/api/webhooks/stub`
is mounted **only while the stub is active**, so a production process cannot be talked into faking a
payment. **Proved by** `journey.js`'s billing act and `notify.js`; the *live* Paystack leg is not
provable here (no credentials).

## 5.9 What the twelve suites do not cover

Honest scope, because "the smoke test is green" is easy to over-read:

- **Twilio, SMTP, Paystack and Google Maps are all stubbed or absent.** No test asserts a real SMS
  arrives, an email renders in a client, a card is charged, or a Places response is well-formed.
- **`CF_MEDIA_BACKEND=blob` has never been exercised end to end** — no storage account. The disk
  adapter is proved 18 ways; the blob adapter is proved by unit + reading.
- **`POST /api/listings/:id/report` accepts and discards** (`ApiListingController.js:67-73`). The
  probe asserts the answer, not that anything was stored, because nothing is.
- **No load, no concurrency, no chaos.** The breaker, retry and stale-cache paths in
  [06-resilience.md](06-resilience.md) are covered by unit tests with a fake peer, not by a probe
  that kills a service mid-run.
- **Chat's WebSocket is not in the smoke set.** `pages.js` covers the HTTP shell; the `ws` frame
  protocol is covered by chat's own 25 pytest tests.
