# services/chat — AccoFinder messenger (Python 3.13 + FastAPI, port 4000)

Real-time seeker ↔ landlord messaging. Owns PostgreSQL schema `chat`
(`conversation`, `participant`, `message`, `presence`) and the platform's only
WebSocket endpoint. It writes nothing outside its own schema: identity is resolved by
**calling the account service over HTTP** (CONTRACTS §1), never by reading `account`.

* Layout (CONVENTIONS.md): `app/core/` Config · Database · IdentityClient · log/errors →
  `app/api/` routers (REST + WS + the server-rendered page) → `app/services/` business
  rules (`AuthService`, `ChatService`, `ChatHub`) → `app/repositories/` SQL only.
* Sync psycopg3 behind `run_in_threadpool`; the WS path never blocks the event loop.
* Needs the account service (`services/account`, :8000) running — without it every
  request degrades to 503 `identity_unavailable` instead of crashing.

## Run it

From this directory (`services/chat`):

```bash
pip install -r requirements.txt            # add -r requirements-dev.txt for tests/e2e
cp .env.sample .env                        # then set CF_INTERNAL_SECRET to the dev value

python -m uvicorn app.main:app --host 127.0.0.1 --port 4000
```

Open `http://chat.accofinder.localhost/` (through the gateway on :80, so the shared
`cf_session` cookie applies). Hitting `127.0.0.1:4000` directly works for the API and for
`/ws` when you send the cookie by hand, but the browser will not send a
`.accofinder.localhost` cookie to a bare IP.

`GET /api/health` answers without auth or session and reports DB, hub and identity-cache
counters.

### Config (`CF_*`, process env wins over `.env`)

| Key | Default | Notes |
|---|---|---|
| `CF_DB_HOST/PORT/NAME/USER/PASSWORD` | 127.0.0.1 · 5433 · accofinder · acco_service | `search_path=chat,public` |
| `CF_ACCOUNT_INTERNAL` | `http://127.0.0.1:8000` | server-to-server origin for identity calls |
| `CF_ACCOUNT_URL` | `http://account.accofinder.localhost` | browser login origin (redirects only) |
| `CF_INTERNAL_SECRET` | `acco-dev-secret-2026` | sent as `X-Internal-Token` |
| `CF_SESSION_COOKIE` | `cf_session` | |
| `CF_IDENTITY_CACHE_TTL` | `60` | seconds, CONTRACTS §1 |
| `CF_IDENTITY_TIMEOUT_MS` | `2000` | per identity call, one retry (§9.1.2) |
| `CF_REQUIRE_VERIFIED` | `1` | §2: unverified accounts are refused |
| `CF_REQUIRE_CSRF_HEADER` | `0` | set `1` to demand `X-Requested-With: fetch` on writes |
| `CF_HOST` / `CF_PORT` | 127.0.0.1 · 4000 | |

## Tests

```bash
python -m pytest -q              # 25 offline tests — no DB, no network
python scripts/ws_test.py --listing-id 10   # 39 live checks; needs account :8000 + chat :4000
```

`ws_test.py` logs in real fixture users at the account service, then drives two WebSockets
through auth, conversation creation, the sent → delivered → read ladder, offline replay,
presence fan-out, frame validation and the persisted rows. Add
`--token-landlord/--token-seeker` to authenticate against this service alone when the
account service is down.

## Identity (CONTRACTS §1)

`app/core/identity_client.py::IdentityClient`, stdlib `urllib` only:

* `GET {CF_ACCOUNT_INTERNAL}/api/session/validate` with `X-Internal-Token` +
  `X-Session-Token` → `{user:{id,email,full_name,role,is_verified,is_suspended}}`.
  Cached 60 s by `AuthService`, keyed on `sha256(token)`; failures are **not** cached.
* `GET /api/users/:id` → the display card (name, role, `avatar_seed`), cached 60 s, so a
  thread list costs one hop per new person rather than one per row.
* `POST /api/logout` is **proxied** with the caller's cookie — this service holds no DELETE
  grant on `account.sessions`.
* `is_suspended` (CONTRACTS §2) → treated as unauthenticated (401 / close 4401), never cached.
* Unreachable / 5xx → 503 `identity_unavailable`; a rejected `X-Internal-Token` (403) →
  503 `identity_misconfigured`, because that is our config fault, not the user's.

## REST surface (CONTRACTS §4)

All cookie-authenticated except `/api/health`; errors are `{"error":{"code","message"}}`.

| Route | Purpose |
|---|---|
| `POST /api/conversations` | `{listing_id?, applicant_user_id, landlord_user_id, first_message}` → 201 `{conversation, created:true}`, 200 `{conversation, created:false}` when the pair already has a thread on that listing |
| `GET /api/conversations` | caller's threads: counterpart card, `unread_count`, `last_message` |
| `GET /api/conversations/:id` | one thread (member-only) |
| `GET /api/conversations/:id/messages?after_seq=&before_seq=&limit=` | history, `limit` ≤ 200 |
| `GET /api/presence` / `GET /api/presence/:user_id` | online state (registry first, `chat.presence` row as fallback) |
| `GET /api/me` · `POST /api/logout` | identity for the shared navbar · proxied logout |
| `GET /` · `GET /messages` | the messenger page (`/static` = shared design system, `/assets` = this service) |

## WebSocket protocol — `WS /ws`

Handshake: the `cf_session` cookie is validated before any frame is accepted.
`?conversations=1,2` (or `?subscribe=`) subscribes threads on connect, which **replays**
everything the user missed. Close codes: `4401` no/invalid session · `4403` unverified
account · `4503` identity service unavailable · `1008` protocol error (also carried in an
`error` frame first, so clients can read the reason).

Every server frame is the §3 envelope — exactly `v, id, type, ts, actor, payload`, `v: 1`,
ISO-8601 `ts`, `actor` the sending user id (or `"chat"` for errors):

```json
{"v":1,"id":"uuid","type":"chat.message.new","ts":"2026-01-01T00:00:00.000+00:00",
 "actor":"7","payload":{"conversation_id":2,"message_id":"uuid","sender_id":7,"body":"…","seq":3}}
```

Client → server (only `type` plus these fields; a full envelope is also accepted, and
`payload` is merged with the top level):

| Frame | Payload | Server reaction |
|---|---|---|
| `chat.message.send` | `{conversation_id, body, client_ref?}` | persists with the next atomic `seq`, replies `chat.message.ack` to the sender, fans `chat.message.new` out to subscribed participants |
| `chat.status.mark` | `{message_id, status:"delivered"\|"read"}` | **recipients only**; never backwards; echoes `chat.message.status` (§3.2) to the thread. A no-op mark is ignored silently |
| `presence.ping` | – | `presence.pong` to the caller, `chat.presence` to peers |
| `conversations.subscribe` / `.unsubscribe` | `{conversation_ids:[…]}` | joins after a membership check / leaves |
| `chat.typing` | `{conversation_id, typing}` | relayed to the other participants as `chat.typing` |

Server → client beyond §3 (`chat.message.new`, `chat.message.status`, `chat.typing`):
`chat.message.ack` (sender echo with `client_ref`), `chat.presence`, `presence.pong`,
`connection.ready`, `error` — all in the same envelope.

Delivery semantics: a message is `sent` in the DB until a recipient's socket actually
receives it. Subscribing to a thread replays stored `sent` rows, marks them `delivered`
server-side and notifies the sender. A live recipient gets `chat.message.new` immediately
but the row stays `sent` until *its own* `chat.status.mark` confirms — so the ladder is
`sent → delivered → read`, driven by the client, with replay as the server-side safety net.
`seq` is unique per conversation and gapless (`UPDATE … last_seq = last_seq + 1` in the
same transaction as the insert).

## Known deviations for integrators

* `avatar_seed` is not in the §1 validate response, so the client merges it from
  `GET /api/users/:id`. Conversely that card carries no `email`/`is_verified`: those come
  only from a session, so `user.is_verified` in `GET /api/presence/:id` is `false` for a
  looked-up user (nothing consumes it today).
* `first_message` is persisted by `MessageRepository` on the REST path, which never touches
  the hub: it is stored as `sent` and no `chat.message.new` is pushed to an
  already-connected recipient. It arrives on that recipient's next subscribe/replay (or a
  `GET …/messages` poll). UIs that create a thread while both parties are watching need to
  reload the list.
* Conversation context still reads `listings.listing` with SQL. That is the last
  cross-schema read here and must move to portal's `GET /internal/listings/:id`
  (CONTRACTS §8.1) when the databases split (repo task #13).
