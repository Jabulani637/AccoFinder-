# Embedded lease signing — the ops desk and the ceremony

This is the report, not the plan. It takes no stage number on purpose: the numbered stages in
`docs/ops-console-brief.md` §6 are the console's own build order (account layer → staff → inbox → money → trust →
the split → platform health) and signing is not one of them. The brief also already carries a naming collision as an
open decision — §9 item 6, because `docs/ops-stage-2-approvals-inbox.md` and `docs/ops-stage-3-staff-register.md`
label themselves from the build order rather than from §6. Adding a third "Stage 3" would deepen that rather than
answer it.

**Deploying it is a separate document.** `docs/ops-lease-signing-deploy.md` carries the readiness checks as they
measured on 2026-12-21, the commit split per app, the backup procedure, the deploy order (notify → ops → portal), the
proof lines that say a desk actually took the code, and the rollback. Nothing in it has been run against production.

The plan was four decisions taken with the owner before any file was written, and
they are still the reason the thing looks the way it does:

1. **No vendor engine.** DocuSign, Adobe Sign and Dropbox Sign were all priced against a store that takes no money
   yet: a per-recipient or per-envelope fee on a lease is a cost the host pays every twelve months, forever, and the
   executed PDF ends up in somebody else's cloud. The estate already had a PDF writer (`pdf-lib` plus a vendored
   `pdf.js`) and a notification engine, so the signing desk was built in rather than bought.
2. **Two surfaces, one engine.** Agency staff and the platform desk work in `ops`; a host works in the portal. Both
   halves are built now — §6 is the portal desk as it stands, §7 is what is still owed before any of it is live.
3. **A signer needs no account.** The credential is an unguessable 48-hex link plus a second factor — a 6-digit code
   to the contact on record, or the identity number the host recorded.
4. **Any PDF, or the built-in South African residential lease.** Upload whatever the agency already uses, or generate
   a six-page lease from the property record.

**Standing constraint, unchanged.** Everything below was measured on shadow instances on this machine. Nothing was
migrated to production, nothing was pushed, nothing was deployed, and no real mail or SMS left the box — notify ran
on its dev console transport.

---

## 1. What is in the tree

| Piece | File | What it owns |
|---|---|---|
| Schema | `db/migrations/2026-12-20-lease-signing.sql` (+`-b`, `-c`, `.rollback`) | `signing.agreement`, `signing.signer`, `signing.field`, `signing.event` |
| Storage | `services/ops/src/core/SigningFiles.js` | `put` / `putPng` / `read`: source PDFs, drawn signature PNGs, the executed file, under `CF_STORAGE_DIR/agreements` |
| Stamping | `services/ops/src/core/PdfDesk.js` | box geometry, text and image placement, the certificate pages, SHA-256 of both the unsigned and the signed file |
| Template | `services/ops/src/services/LeaseTemplate.js` | the six-page residential lease (ECTA/POPIA-aware clauses, R amounts, signature block) |
| Engine | `services/ops/src/services/AgreementService.js` | every state transition: draft → layout → sent → signed → completed, plus void, expiry, codes, factors |
| Desk | `services/ops/src/controllers/AgreementController.js` + `shared/ui/views/leases/{list,new,desk}.ejs` | upload, generate, parties, click-to-place boxes, send, chase, download — **one markup, two chromes**: ops and portal each render the same three views with their own partials (§6) |
| Ceremony | `services/ops/src/controllers/SignController.js`, `services/ops/src/views/{sign,sign_done,copy,verify}.ejs` | the signer's page: read, confirm it is you, fill, sign, done. Deliberately not shared — a signer must not see a console's navigation |
| Client | `shared/ui/signing/signing.js` + `signing.css` + `shared/ui/signing/pdfjs/` | one script for both surfaces, seeded by `#cf-desk-data`. It holds **no route string**: every URL is read from the seed, which is what lets the same file drive `/agreements/7/field` in ops and `/api/leases/7/field` in portal |
| Peer surface (ops) | `services/ops/src/core/InternalAuth.js`, `Scoped.internal()`, `Router.internalSigning()` | `/internal/signing/agreements…` as the mirror of `/api/agreements…`, and of nothing else (§6) |
| Peer surface (portal) | `services/portal/src/services/LeaseDeskService.js`, `services/portal/src/controllers/LeasesController.js` | the host's own console: the internal client and the landlord desk built on it (§6) |
| Register | `GET /verify`, `POST /api/verify` | a stranger's certificate check, by code only |
| Settings | `services/ops/.env.sample`, `services/portal/.env.sample` | the signing knobs on both sides, commented out, each with the clamp it is held to (§5) |

The gates are the ones `core/Router.js` already had. Desk pages run under `scopedPage()` (an ops session *and* a
property scope), desk writes add `app.formCsrf()`, `/api/*` runs behind `xhrOnly()` + the scope, and the ceremony
routes deliberately carry **no session**: `ceremonyWrite()` is `xhrOnly() + formCsrf()` and nothing else, because the
token in the URL is the whole credential.

## 2. The ceremony contract, as measured

`AgreementService.open()` is the only reader of a signing token, and a page load is itself an event (`viewed`, and a
`pending` party flips to `viewed`). The shapes below are the responses a shadow desk actually gave on 2026-12-21.

```
POST /sign/<token>/code     {"sent":true,"channel":"email","minutes":10,"expiresAt":…,"resendAfterMs":45000}
POST /sign/<token>/verify   {"verified":true,"factor":"code","minutes":15}          · bad_code · bad_identity
POST /sign/<token>          {"ok":true,"completed":false,"remaining":2}             · final one: {"completed":true,"ref":"AF-L-000006"}
GET  /sign/<token>/status   {"stage":"sign","executed":false,"parties":[…],"certificate":…}
```

Refusals, all of them named rather than generic: `missing_answer`, `not_your_turn`, `no_code`, `code_expired`,
`bad_code`, `too_many_attempts` (429), `already_signed`, `name_mismatch`, `no_signature`, `bad_signature`,
`body_too_large` (413), `bad_identity`, `already_a_party`, `not_open`. The last one is a correction rather than an
addition: an earlier draft of this paragraph listed `link_closed`, and `grep -rn "'link_closed'" services/ops/src`
answers nothing — a void, expired or otherwise unopen document answers **`not_open`** (`AgreementService.js:1244`,
and `SignController.js:156` passes that same word through as the stage). The list above was re-read against the
source on 2026-12-21, string by string, which is the only reason it is worth anything.
An error is JSON on `/api/*` and on any call that sends `Accept: application/json`; the ceremony
routes are not `/api/`, so their client always sends the header — a signer without JavaScript gets the HTML error
page instead, which is the right answer for a form post.

Geometry is clamped server-side, and since the last change in this build it is clamped **for legibility**, not just for
the page: a text or date box cannot be narrower than 9% of the page, a signature box not narrower than 12%, and `x`
is pulled back so a wide box cannot be parked half off the edge. `POST …/field/69/move {x:0.95,w:0.02}` on a date
box came back `x=0.91 w=0.09`.

## 3. What verification found, and what was fixed

Seven agreements were driven end to end against a shadow desk (`ops` on 3297, `notify` on 3412, Postgres on 5433).
Six of the defects below were only visible at the far end of the flow, which is the argument for driving the whole
flow rather than the units.

1. **`already_a_party` on the second guest.** `#phone(undefined)` answers `''`, and the clash query compared
   `phone = $3` unguarded, so a party with no phone number collided with every other party with no phone number.
   Both halves of the test are now guarded against the empty string.
2. **`POST /code` reported `sent:true` for a mail that was never addressed to anybody.** notify's `email:skipped
   (no_channel_target)` — a signing party is not a member, so notify had no contact to write to. `NotifyClient.send()`
   now forwards the contacts the row already holds (`to: {email, phone}`), and `requestCode` reads
   `effective_channels` back: if the channel it asked for did not carry the code, it re-issues on the other channel
   and, if neither carried it, clears the code and answers **502** with the sentence a signer can act on.
3. **Every premium send died after delivery.** `NotifyService.#dispatch` read `transactional`, a name that only
   existed in `trigger()`; the send succeeded and the post-dispatch bookkeeping threw. The line now reads it in
   its own scope.
4. **A required date box could not be left blank.** The desk promises "filled in with today for you", `#answer()`
   already spells an empty date as today, and the guard ran *before* it — so the default click-to-place date refused
   the signature. An empty date is now allowed through and stamped by the server, and `sign.ejs` prefills the input
   with the server's local date so the signer sees what will print.
5. **Every signature returned 500.** `#netDb` was declared as a private *instance* method and called as
   `AgreementService.#netDb(req)`; the brand check threw before its body ran, and the signer saw "Something went
   wrong on our side". It is `static` now, like its siblings, which makes the mistake impossible.
6. **The party's own download was not a PDF.** `signedPdf` and `copyPdf` handed `#final()`'s
   `{buffer, name, sha256}` object straight to `res.send`, which serialised it to JSON: 920,402 bytes of
   `{"buffer":{"type":"Buffer","data":[37,80,68…` under a `Content-Type: application/pdf` header. The desk's own
   download destructured, so only the two token routes were broken. All three now return the same bytes.
7. **A party behind the queue was not told.** The order was enforced at the button (`not_your_turn`) and nowhere
   earlier, so a co-tenant could read six pages, request a code and type an identity number before being refused.
   `sign.ejs` now renders a strip — *"You are number 2 of 3. Thandi Nkosi signs before you — that is the order
   jabulani asked for…"* — and `signing.js` reloads the page when the last name ahead of them signs.

## 4. The run that closes the build

Agreement 6 (`AF-L-000006`), created, laid out, sent and signed by three parties on the shadow desk:

```
generate                        6 pages, source.pdf 20,450 B
parties                         Thandi Nkosi (tenant, member) · Sipho Mokoena (co-tenant, link only, id factor)
                                jabulani Dlamini (host, member)
boxes                           10 after place/move/remove/auto-place; blockers []; ready=true
send                            status=sent, expires 2027-01-11, every pre-send token now 404
thandi  code 973958 → verified(factor=code) → drawn PNG → {"ok":true,"remaining":2}
sipho   id 1111111111111 → bad_identity · 8801015800857 → verified(factor=identity)
        out of turn → not_your_turn · after Thandi → typed name → signed
oversize body (600 kB field) → 413 body_too_large, named
host    code → verified → drawn PNG → {"ok":true,"completed":true,"ref":"AF-L-000006"}

executed.pdf                    258,499 B  sha ab…1ca9e991a4341127
/sign/<token>/signed.pdf        258,499 B  same sha
/copy/<token>/document.pdf      258,499 B  same sha   (= signing.agreement.final_sha256)
pypdf                           8 pages: 6 lease + 2 certificate
page 6                          3 × "21 December 2026", both ID numbers, all three names, 2 drawn images
page 7                          "Signing certificate … Act 25 of 2002 (ECTA)", unsigned + signed SHA-256, per-party
                                timestamp, contact, consent sentence, IP class, device
page 8                          "Verification code 3SU4-TV5U — quote it to support@accofinder.com …"
POST /api/verify 3SU4-TV5U      {"found":true,"ref":"AF-L-000006","completedAt":"2026-12-21","sha256":"1ca9e99…"}
POST /api/verify AF-L-000006    {"found":false}
```

The last two lines are a decision, not a gap: `AF-L-000006` is a sequential reference, so accepting it on a public
endpoint would let anyone enumerate which leases exist and what their properties are called. The register answers
only for the 8-character code that is printed on the certificate page of the executed document.

`GET /sign/<token>` for the party behind the queue was also opened in a real browser at 1280 px: the strip measures
868 × 134 px with the amber rule and canvas ground (`cf-note cf-note-in cf-warn-strip`), and its text is the sentence
above. Screenshots of the desk itself were taken earlier in the build; the browser tooling here fails
intermittently on a second capture, so that is recorded as a partial check rather than a passed one.

## 5. Configuration

| Knob | Default | Where | Note |
|---|---|---|---|
| `CF_SIGNING_ENABLED` | `true` | `Config.js:176` | one switch: `Router.js:369` does not mount the routes when off, so a live link 404s rather than being told "signing is not enabled" about a lease that exists |
| `CF_AGREEMENT_MAX_BYTES` | 15 MB | `Config.js:178` | multer's own ceiling; the staged copy is removed on abort and again in `SigningFiles.js:96-98` |
| `CF_SIGNING_MAX_PAGES` | 200 (1–500) | `Config.js:179` | |
| `CF_SIGNING_CODE_TTL_MS` / `_RESEND_MS` / `_MAX_ATTEMPTS` | 10 min / 45 s / 5 | `Config.js:181-183` | the code, its resend throttle, and the lockout (floors 60 s / 10 s; attempts clamped 3–10) |
| `CF_SIGNING_LINK_DAYS` | 21 (1–180) | `Config.js:184` | how long a sent document stays open |
| `CF_SIGNING_RETENTION_YEARS` | 5 (1–40) | `Config.js:185` | printed on the certificate, and what the sweep honours |
| `CF_SIGNING_SWEEP_MS` | 1 h | `Config.js:197` | `0` stops the timer; expiry still refuses an expired link on open, so the sweep is tidy-up, not the boundary |
| `CF_JSON_BODY_BYTES` | 320 KB | `Config.js:212` | the body ceiling a drawn PNG is measured against; `App.js:172-176` makes a breach a named 413 rather than a 500 |
| `CF_SIGNING_FONT` | `assets/fonts/GreatVibes-Regular.ttf` | `Config.js:180` | the hand-drawn look for typed names; the face and its SIL OFL licence (`OFL-GreatVibes.txt`) both ship there, and a missing path falls back to Helvetica (`PdfDesk.js:342`) instead of failing the signature |
| `CF_SIGNING_SUPPORT_EMAIL` | `support@accofinder.com` | `Config.js:186` | printed on the certificate page |

Every one of these is now written up in `services/ops/.env.sample`, which had none of them before: a deployer
reading the sample could not discover that a lease's link expiry or a code's attempt ceiling exists. No value is
committed — the lines are commented out, and the defaults live in `Config.js`.

`CF_INTERNAL_SECRET` — which the portal peer API below will need in both services — deliberately has no default:
`ops/src/core/Config.js:67-76` records why an unset secret yields an empty one that `AuthController.isOperator()`
answers `false` to, rather than a literal copied out of git. `.env` is gitignored (`.gitignore:2`) and only
`.env.sample` is tracked.

## 6. The host's desk in portal — built

A host is not an ops user. Their console is `services/portal` (`accofinder.test`), so the desk had to appear there
without a second copy of the signing engine appearing with it. What was built is a proxy and a page, on shapes the
estate already runs:

- **The engine stays in ops, entirely.** `services/portal/src/services/LeaseDeskService.js` is an HTTP client in the
  same mould as `MaintenanceService` — no `pg`, no SQL, no `signing.*` string anywhere in portal. Whether a host may
  void a completed lease, whether a box is wide enough to read, whether a code has three attempts left: all of it is
  answered in ops, because a second copy here would be a second authority for the same signature.
- **One authentication mechanism, not a new one.** `core/InternalAuth.js` (ops) + `core/Scoped.js`
  (`internal()`, ops) + `PortalClient.js` (portal) already defined the convention: `X-Internal-Token` proves the
  machine, `X-Acting-Service` says which one, `X-Acting-User` names the person. Portal's client sends exactly those,
  plus `X-Acting-User-Agent` (the host's real browser string, sliced to 250), and adds no cookie, no JWT, no shared
  database role and no new header. `CF_INTERNAL_SECRET` was already in both `.env` files; nothing new was created for
  signing.
- **A named person, never a chosen scope.** `Scoped.internal()` answers `no_acting_user` for a call that names nobody
  and `unknown_acting_user` for an id that resolves to no account, then loads **that user's own** scope and property
  the way a session login would. Portal's client builds its headers from the id of the human in portal's own session
  and takes no landlord or agency id as a parameter, so a caller cannot buy a scope by typing one — which is the same
  rule `ops/src/core/Router.js` has always imposed on a cookie, stated for a peer.
- **The desk routes are the permission boundary, and the table is the only way in.** `deskSurface` is one 24-row
  literal in `services/ops/src/core/Router.js` and `register()` mounts it twice: `/api/agreements…` behind ops'
  session guards, `/internal/signing/agreements…` behind `internalSigning()`. There is no third list, so portal can
  reach the desk only by the same handler ops' own desk calls. `LeasesController.API_MOUNT` +
  `LeasesController.#sub` mirror it from the other side: a URL below `/api/leases` becomes the matching
  `/agreements…`, and a path that does not parse is refused locally (`bad_request`) rather than forwarded as a
  guessed peer route.
- **What is deliberately *not* proxied.** The ceremony (`/sign/:token`, the code, the signature), the public register
  (`/verify`), and every HTML page route of ops. A service acting for a landlord must not be able to place a
  tenant's signature; there is no route that would let it try. The verify link portal renders is an absolute URL on
  ops' own origin, so the host's browser goes there directly and portal never holds a signing token.
- **Separation kept.** Portal's `/leases*` is landlord-only: pages and form posts run behind `pageGuard`
  (`requireLandlord()` + `requireStepUp()`), the JSON surface behind `apiGuard`
  (`Http.markApi` + `Http.ajaxGuard` + `requireLandlordApi()` + `requireStepUp()`), and the whole block is inside
  `if (this.config.signing.enabled)`. Platform administration (`/admin/*`), staff management, and tenant operations
  (`/housing/*`) are untouched routes with their own guards; a landlord grant buys `/leases` and nothing else, and a
  tenant or a contractor has no path to it. Ops' own `/agreements` tab stays keyed to the desk roles in
  `shared/ui/navbar.js` and remains refused by `AgreementService.mayWorkDesk()` in the service, so the housekeeper's
  line and the address bar get the same answer.
- **Uploads are streamed, not parsed.** `POST /leases/:id/document` forwards the raw request to ops, keeping the
  browser's `Content-Type` and `Content-Length`, because portal mounts no multipart parser and must not start one —
  a body this service reads cannot be piped afterwards. Size, MIME and page-count rules stay in ops, where the file
  is stored. The precedent is `/maintenance/:id/reply`.
- **The audit trail gained the hop instead of losing it.** Every write still lands in `signing.event` through
  `AgreementRepo.log()`. `InternalAuth` sets `req.actingService`, and `AgreementService` writes it into the row as
  `via: 'internal:portal'`, with the forwarded browser string as `user_agent` and the peer's address classified as
  `ip_class`. So a host's signature made from the portal console is distinguishable from staff making the identical
  change on the ops console, and the event shows the host's browser rather than the box that proxied it. The lease id
  is what portal's own logger prints; the 48-hex token is never in a query string, a redirect or a log line —
  `partyLink` mints and renders in one response, and `addParty` redirects with `?added=<signer id>`, an id that opens
  a panel and opens nothing else.

**What portal reads from ops, exactly.** 22 JSON routes (`LeasesController.JSON_SURFACE` = ops' `deskSurface` minus
the two byte reads), 11 HTML form posts (`/leases`, `/leases/:id/document|generate|details|party|party/:sid/remove|
party/:sid/link|send|remind|void|delete`), 3 pages (`/leases`, `/leases/new`, `/leases/:id` — `/new` ordered first
because a table that depends on match order is a bug waiting for the next word), and 2 byte reads
(`/api/leases/:id/source.pdf`, `/api/leases/:id/executed.pdf`) mounted as **pages**: pdf.js asks for those bytes with
a plain `fetch`, and a host whose session lapsed needs the login redirect every other page on the console gives them,
not a JSON envelope rendered as a blank sheet.

**One flag, both sides, four settings.** `CF_SIGNING_ENABLED=0` unmounts ops' desk/ceremony routes *and* portal's
`/leases` block — and portal's sidebar tile with it, because a tile that leads to a 404 is worse than a tile missing.
Portal's three additions are `CF_OPS_API` (the loopback ops answers on; `CF_OPS_WEB_URL` stays a browser link and is
never used for a token-bearing call), `CF_OPS_TIMEOUT_MS` (longer than `httpTimeoutMs`, because a desk read returns
the document, its parties and its boxes in one answer that the page waits on), and `CF_OPS_PDF_MAX_BYTES` (the ceiling
on bytes this service will hold in memory to hand the host their own paper). `CF_INTERNAL_SECRET` is the whole
credential; it was already there, and is not duplicated or defaulted.

**What the view rewrite cost, and why it paid.** The desk views were written for ops alone, and their links named
`/agreements/…`. A shared view cannot hard-code one service's route, so `desk.ejs`, `list.ejs` and `new.ejs` build
every URL from two locals — `deskBase` for form actions and page links, `deskApi` for the JSON surface and the two
byte reads — while `signing.js` was already seed-fed and holds no route literal at all. Each controller supplies its
own pair from its `#surface()`: ops says `deskBase: '/agreements'`, `deskApi: '/api/agreements'`,
`verifyUrl: '/verify'`; portal says `/leases`, `/api/leases`, and an absolute verify link on ops' origin, because a
host who follows a certificate check out of their own console has to land somewhere real. Ops' markup is what it was
before the move, since its own locals resolve back to the paths the views used to name. `App.js` in both services
gained the second view root — `set('views', [own, shared])` — which already existed for `shared/ui/views`, so
`include('partials/header')` resolves *within the including file's directory first* and one set of views renders
inside two different chromes. The alternative, copying three views and a script into portal, was rejected because
the desk a host uses and the desk staff use must not drift into two answers about one signature.

**How this was proven without a live peer.** `node --check` on every changed file, and a render harness at
`.scratch/portal-desk-render.cjs` that boots the **real** portal `Config`, the **real** `App` (so the two view roots,
the formatters, the statics and `mountErrorHandling()` are the production ones) and the **real**
`LeasesController`/`LeaseDeskService`, with only `HttpClient` stubbed. The fixture agreement's title contains
`</script>` on purpose: the desk seed must escape it, and a page that does not is an XSS in the host's own console.
Eleven shots — list, list-filtered, new, two desks, both PDFs, a refused void, a minted link, a raised 403 — are
checked for chrome, `/leases` bases, the absolute verify origin, escaped seed JSON, `data-open` panel state, the
one-shot link card, `no-store` + `nosniff` + `application/pdf` on bytes, and the absence of a token anywhere it
should not be. The harness is not a test suite and is not wired into any runner: it is the measurement that was taken
before touching a server, and it is what caught the two defects below.

Two real defects came out of it, both portal's:

1. `#desk()` rendered without a `revealed` local, and the view reads `revealed.url` on **every** load — so the host's
   desk would have been a 500 on a normal page view. ops passes `revealed: null` for exactly this reason; portal now
   declares the same default.
2. `#pdfHeaders()` copied ops' `Content-Disposition` word instead of its own route's, and then lost the parameter
   name while keeping the value — emitting `inline; UTF-8''Lease….pdf`, a header that names nothing and downloads as
   `41.pdf`. It now takes the word from the route portal was asked for (`inline` for the source, `attachment` for the
   executed file) and the whole `filename*=…` parameter from the peer, starred form preferred.

**Not yet proven:** the same page against a restarted ops on the live pair, in a browser, with a real session. That
needs ops back on 3700 with this code loaded, and a restart is the owner's call (§7).

## 7. Not done, and what each one needs

- **notify must be redeployed** before any of this works in a live environment: four new kinds in
  `services/notify/src/models/Templates.js` — `agreement.signed_request`, `agreement.code`, `agreement.progress`,
  `agreement.executed` — and the `#dispatch` fix. A live notify without the fix accepts a send, delivers it, and
  then logs "post-dispatch bookkeeping failed" for every premium message; a live notify without the kinds has no
  template for them, so an invite or a code is silently dropped rather than late.
- **Nothing is live yet, and the gap is measurable.** The ops process on 3700 (PID 8500) started **2026-12-15
  15:30**; every signing source file was written 2026-12-21 (`AgreementService.js` 08:38, `Router.js` 06:04,
  `public/signing.js` 08:31). Because `src/**/*.js` is require-cached, that instance has never loaded the feature at
  all — it is not "an older desk", it is no desk. Restarting it is the owner's call.
  The four migration files (`2026-12-20-lease-signing.sql`, `-b`, `-c`, `.rollback`) **are** applied to the local
  `accofinder` database on 5433, which is the one both the shadow and the live instance point at; only a production
  or staging database still needs them.
- **Not exercised at all:** real SMTP/SMS delivery, a touch-drawn signature on a phone, a scanned multi-page PDF
  with rotated pages, an upload over 15 MB, concurrent signers on one document, and the retention sweep against
  rows aged past `CF_SIGNING_RETENTION_YEARS`.
- **Cleanup owed.** Seven probe agreements sit in `signing.agreement` on the local database: #1 draft, #2, #3 and #7
  sent, #4–#6 completed, all against property #1, with 19 files under `services/ops/storage/agreements/3/`
  (7 source PDFs, 9 signature PNGs, 3 signed documents — 980 KB). The probe harness is in two places:
  `ACCOFINDER/.scratch/` (`sign-desk.cjs`, `sign-lib.cjs`, `sign-png.cjs`, `sign-login-3297.cjs`,
  `sign-mint-3297.cjs`, `sign-probe-state.json`, `sign-session-3297.txt`) and this session's `.scratch/`
  (`sign-ceremony.cjs`, `sign-final.cjs`, `sign-bytes.cjs`, `sign-wait.cjs`). None of them is imported by product
  code — a `grep` for those names across `services/` returns nothing. Deleting rows and files is a write to the
  shared local database, so it waits for the owner. So does stopping the two shadow instances, which are **still
  listening** when this was written: ops on 3297 (PID 19932) and notify on 3412 (PID 60756), plus an older duplicate
  ops shadow on 3301 (PID 67356) that nothing refers to. The live pair on 3700 and 3400 was never touched.
- **A correction to how far the shadow run reaches.** Re-measured on 2026-12-21 in `docs/local-shadow-processes.md`:
  every `ops` and `portal` process on this machine was started before the files that carry the peer mount
  (`Router.js` 18:19, `InternalAuth.js` 18:15) and before portal's `/leases` block (`Portal.js` 19:49), and
  `git show HEAD:services/ops/src/core/Router.js` contains no `internal/signing` at all. So the shadows prove the desk
  and the ceremony — `ops-3297.log` records `GET /agreements 200 user=3`, and `/sign/<48 hex>` on 3297 and 3301 returns
  the ceremony's own "This link does not open a document" page rather than a framework 404 — while `/leases` 404s on
  both portals that were already running (3100, 3199) and `/internal/signing/agreements` 404s on every ops instance
  started before 18:19. **The portal-to-ops hop had not been carried by a running process until this was re-measured.**
  A fresh pair on unused ports — ops 3298, portal 3198, the owner's processes untouched — closes the contract in both
  guard directions: no token → 403 `bad_internal_token`, token without `X-Acting-User` → 403 `no_acting_user`, an
  unresolvable id → 403 `unknown_acting_user`, the landlord's own id → **200 with the same 7,466-byte desk the session
  route returns**, and a signer who owns nothing → `{"ok":true,"agreements":[]}`. Portal answers 302 on `/leases` and
  403 `step_up_required` on `/api/leases`, so its block and guards are live too. **Closed 2026-12-21 — the portal page is painted with that payload.** The factor could not be spent while the local
  account service mailed the digits through Brevo, so a second `services/account` instance was started on
  `127.0.0.1:8105` with `CF_MAIL_TRANSPORT=console`, `CF_APP_ENV=dev` and `CF_DEV_REVEAL_OTP=true` (production has the
  reveal **off**: `CF_APP_ENV=production`, `CF_DEV_REVEAL_OTP=false`, read back from `acco-account-588`). One step-up
  through it answered `step_up{required:true, verified_at, fresh:true}`, and portal 3198 then served `/leases`
  (200/15,433), `/leases/new` (200/8,121), `/leases/7` (200/27,683), `/api/leases/meta` (200/3,076) and `/api/leases`
  (200/**7,466 bytes**) — the same desk payload ops returns on its own `/api/agreements`. No table was written by hand;
  the `permission denied for table account.sessions` refusal stands as the design holding, and nothing left the
  machine (3 console-transport lines, 0 Brevo lines, no outbound socket). Numbers in
  `docs/ops-lease-signing-deploy.md` §12, launcher in `.scratch/sunk-account.sh`.
