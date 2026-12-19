"""Offline tests: no PostgreSQL, no account service required.

These cover what the end-to-end script cannot reach when identity is unavailable —
REST 401s, the error envelope shape and the hub's frame logic — by monkeypatching the
auth dependency and injecting fake repositories. ``tests/test_internal_messages.py``
covers the internal card route itself.

    cd services/chat
    python -m pytest tests -q
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import uuid
from typing import Any, Iterable

import pytest
from fastapi.testclient import TestClient

from app.api import rest
from app.core.config import Config
from app.core.errors import ApiError, IdentityError
from app.core.identity_client import IdentityClient
from app.main import create_app
from app.models.chat import Message, Presence, User
from app.models.events import ClientFrame, Envelope
from app.services.auth import AuthService
from app.services.chat_hub import ChatHub
from app.services.chat_service import ChatService

TOKEN = "a" * 64
TOKEN_B = "b" * 64

ALICE = User(id=11, email="alice@accofinder.local", full_name="Alice Landlord",
             role="landlord", is_verified=True, avatar_seed="aabbccddee")
BOB = User(id=22, email="bob@accofinder.local", full_name="Bob Seeker",
           role="seeker", is_verified=True, avatar_seed="1122334455")

CONVERSATION_ID = 5

#: The card the portal posts (brief §2/§4): prose that reads alone, plus the structured fields.
PROSE_BODY = "Hi, is this still available?"
OFFER_BODY = "Offer of R6 100 per month, round 2 of 3"
OFFER_PAYLOAD: dict[str, Any] = {
    "negotiation_id": 1, "offer_id": 5, "round": 2, "rent_zar": 6100, "deposit_zar": 5000,
    "lease_months": 12, "move_in_date": "2026-11-01", "message": "I can start the 1st",
}
OUTCOME_BODY = "The landlord countered at R6 400 per month"
OUTCOME_PAYLOAD: dict[str, Any] = {"negotiation_id": 1, "offer_id": 6, "round": 3,
                                   "rent_zar": 6400, "outcome": "countered",
                                   "by_role": "landlord"}


# ----------------------------------------------------------------- identity fakes
class FakeIdentity:
    """Stands in for IdentityClient (no DB, no HTTP)."""

    def __init__(self, valid: dict[str, User] | None = None) -> None:
        self.valid = dict(valid or {})
        self.calls = 0

    @staticmethod
    def token_hash(token: str) -> str:
        return hashlib.sha256(token.encode("utf-8")).hexdigest()

    def find_user_by_token(self, token: str) -> User | None:
        self.calls += 1
        return self.valid.get(token)

    def find_user(self, user_id: int) -> User | None:
        return next((u for u in self.valid.values() if u.id == user_id), None)

    def find_users(self, user_ids: Iterable[int]) -> dict[int, User]:
        wanted = set(user_ids)
        return {u.id: u for u in self.valid.values() if u.id in wanted}

    def delete_session(self, token: str) -> int:
        return 1 if self.valid.pop(token, None) else 0


# --------------------------------------------------------------------- hub fakes
class FakeSocket:
    """Minimal WebSocket stand-in that records every frame the hub sends."""

    def __init__(self) -> None:
        self.sent: list[dict[str, Any]] = []

    async def send_text(self, text: str) -> None:
        self.sent.append(json.loads(text))

    def by_type(self, frame_type: str) -> list[dict[str, Any]]:
        return [frame for frame in self.sent if frame.get("type") == frame_type]

    def last(self, frame_type: str) -> dict[str, Any] | None:
        frames = self.by_type(frame_type)
        return frames[-1] if frames else None


class FakeConversations:
    def __init__(self, members: dict[int, list[int]] | None = None) -> None:
        self.members = members or {CONVERSATION_ID: [ALICE.id, BOB.id]}
        #: How often the hub asked "is this person a member?" — a flood guard should keep this
        #: at the number of messages that were actually allowed.
        self.reads = 0

    def member_ids(self, conversation_id: int) -> list[int]:
        return self.members.get(conversation_id, [])

    def is_member(self, conversation_id: int, user_id: int) -> bool:
        self.reads += 1
        return user_id in self.members.get(conversation_id, [])

    def peers_of(self, user_id: int) -> list[int]:
        return [uid for users in self.members.values() if user_id in users
                for uid in users if uid != user_id]

    def conversations_for_participant(self, user_id: int, ids: Iterable[int]) -> list[int]:
        return [i for i in ids if self.is_member(i, user_id)]


class FakeMessages:
    def __init__(self) -> None:
        self.rows: dict[str, Message] = {}
        self._seq = 0
        #: Stands in for ``conversation.last_seq``: the counter ``create`` allocates from.
        self.last_seq = 0
        self.pending_replay: list[Message] = []
        #: (conversation_id, sender_id, client_ref) -> the message the first send created.
        self.refs: dict[tuple[int, int, str], Message] = {}

    def create(self, conversation_id: int, sender_id: int, body: str,
               kind: str = "text", payload: dict[str, Any] | None = None) -> Message:
        message, _ = self.create_idempotent(conversation_id, sender_id, body, kind, payload)
        return message

    def create_idempotent(self, conversation_id: int, sender_id: int, body: str,
                          kind: str = "text", payload: dict[str, Any] | None = None,
                          client_ref: str | None = None) -> tuple[Message, bool]:
        if client_ref is not None:
            existing = self.refs.get((conversation_id, sender_id, client_ref))
            if existing is not None:
                return existing, False
        self._seq += 1
        self.last_seq = self._seq
        # Real ids are UUIDs (chat.message.id), and the hub validates that shape.
        message = Message(id=str(uuid.uuid4()), conversation_id=conversation_id, sender_id=sender_id,
                          seq=self._seq, body=body, status="sent", kind=kind,
                          payload=dict(payload or {}),
                          created_at="2026-01-01T00:00:00+00:00")
        self.rows[message.id] = message
        if client_ref is not None:
            self.refs[(conversation_id, sender_id, client_ref)] = message
        return message, True

    def undelivered(self, conversation_id: int, user_id: int) -> list[Message]:
        return [m for m in self.pending_replay if m.conversation_id == conversation_id]

    def mark_delivered(self, message_id: str) -> Message | None:
        message = self.rows.get(message_id)
        if message and message.can_move_to("delivered"):
            message.status = "delivered"
            return message
        return None

    def advance(self, message_id: str, by_user_id: int, status: str) -> Message | None:
        message = self.rows.get(message_id)
        if not message or message.sender_id == by_user_id or not message.can_move_to(status):
            return None
        message.status = status
        return message


class FakePresence:
    """Per-user counters, mirroring the chat.presence row semantics."""

    def __init__(self) -> None:
        self.counts: dict[int, int] = {}

    def connect(self, user_id: int) -> Presence:
        was_online = self.counts.get(user_id, 0) > 0
        self.counts[user_id] = self.counts.get(user_id, 0) + 1
        return Presence(user_id=user_id, online=True, conn_count=self.counts[user_id],
                        was_online=was_online)

    def disconnect(self, user_id: int) -> Presence:
        was_online = self.counts.get(user_id, 0) > 0
        self.counts[user_id] = max(0, self.counts.get(user_id, 0) - 1)
        return Presence(user_id=user_id, online=self.counts[user_id] > 0,
                        conn_count=self.counts[user_id], was_online=was_online)

    def heartbeat(self, user_id: int) -> Presence:
        self.counts[user_id] = max(1, self.counts.get(user_id, 0))
        return Presence(user_id=user_id, online=True, conn_count=self.counts[user_id])

    def total(self) -> int:
        return sum(self.counts.values())


# ------------------------------------------------------------------------- fixtures
@pytest.fixture()
def app_with_auth():
    """Real app object with the identity repository replaced by a fake (no DB contact)."""
    app = create_app(Config.load())
    identity = FakeIdentity({TOKEN: ALICE, TOKEN_B: BOB})
    app.state.identity = identity
    app.state.auth = AuthService(identity, app.state.config)  # type: ignore[arg-type]
    return app


@pytest.fixture()
def client(app_with_auth) -> TestClient:
    # Constructed without a context manager so no lifespan/DB work runs.
    return TestClient(app_with_auth)


@pytest.fixture()
def hub() -> ChatHub:
    config = Config.load()
    auth = AuthService(FakeIdentity({TOKEN: ALICE, TOKEN_B: BOB}), config)  # type: ignore[arg-type]
    return ChatHub(config, auth, FakeConversations(), FakeMessages(), FakePresence())  # type: ignore[arg-type]


def frame(frame_type: str, **payload: Any) -> ClientFrame:
    return ClientFrame(type=frame_type, raw={"type": frame_type, **payload})


# ---------------------------------------------------------------------- auth tests
def test_rest_without_cookie_is_401(client: TestClient) -> None:
    response = client.get("/api/conversations")
    assert response.status_code == 401
    assert response.json() == {"error": {"code": "unauthorized", "message": "Not authenticated"}}


def test_rest_with_unknown_cookie_is_401(client: TestClient) -> None:
    response = client.get("/api/me", headers={"Cookie": f"cf_session={'f' * 64}"})
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "unauthorized"


def test_rest_with_valid_cookie_returns_user(client: TestClient) -> None:
    response = client.get("/api/me", headers={"Cookie": f"cf_session={TOKEN}"})
    assert response.status_code == 200
    assert response.json()["user"]["id"] == ALICE.id


def test_invalid_cookie_is_not_cached(client: TestClient) -> None:
    identity: FakeIdentity = client.app.state.identity
    for _ in range(3):
        assert client.get("/api/me", headers={"Cookie": f"cf_session={'9' * 64}"}).status_code == 401
    assert identity.calls == 3, "failed lookups must never be cached"


def test_identity_cache_absorbs_repeat_lookups(client: TestClient) -> None:
    identity: FakeIdentity = client.app.state.identity
    headers = {"Cookie": f"cf_session={TOKEN}"}
    for _ in range(5):
        assert client.get("/api/me", headers=headers).status_code == 200
    assert identity.calls == 1


def test_cache_expires_after_ttl() -> None:
    config = Config.load()
    identity = FakeIdentity({TOKEN: ALICE})
    now = {"t": 100.0}
    auth = AuthService(identity, config, clock=lambda: now["t"])  # type: ignore[arg-type]
    assert auth.user_for_token(TOKEN) == ALICE
    assert auth.user_for_token(TOKEN) == ALICE
    assert identity.calls == 1
    now["t"] += config.identity_cache_ttl + 1
    assert auth.user_for_token(TOKEN) == ALICE
    assert identity.calls == 2, "cached identity must expire after 60 s"


def test_unverified_account_is_rejected() -> None:
    auth = AuthService(FakeIdentity(), Config.load())  # type: ignore[arg-type]
    with pytest.raises(ApiError) as exc:
        auth.require_verified(User(id=3, full_name="Nope", is_verified=False))
    assert exc.value.code == "account_not_verified"
    assert exc.value.status == 403


def test_dependency_override_bypasses_auth(app_with_auth) -> None:
    """The documented fallback path: stub the auth dependency, assert REST shapes."""
    app_with_auth.dependency_overrides[rest.current_user] = lambda: ALICE
    app_with_auth.state.chat = FakeChat()

    async def _no_presence_reset() -> int:
        return 0

    app_with_auth.state.hub.reset_presence_on_startup = _no_presence_reset  # type: ignore[method-assign]

    with TestClient(app_with_auth) as test_client:
        listing = test_client.get("/api/conversations").json()
        assert listing["conversations"][0]["unread_count"] == 2
        assert listing["conversations"][0]["counterpart"]["full_name"] == "Bob Seeker"
        assert test_client.get("/api/me").json()["user"]["full_name"] == "Alice Landlord"
        assert test_client.get("/api/presence/22").json()["online"] is True
        history = test_client.get("/api/conversations/5/messages?after_seq=0&limit=100").json()
        assert history["messages"][0]["body"] == "stub"


class FakeChat:
    """ChatService stand-in for the override test."""

    def list_conversations(self, caller: User) -> list[dict[str, Any]]:
        return [{"id": CONVERSATION_ID, "listing_id": None, "created_at": "2026-01-01T00:00:00+00:00",
                 "last_seq": 7, "last_read_seq": 5, "unread_count": 2,
                 "counterpart": {"user_id": BOB.id, "full_name": "Bob Seeker", "role": "seeker",
                                 "avatar_seed": "x", "online": True},
                 "participants": [], "listing": None, "last_message": None}]

    def presence_for(self, caller: User, user_id: int) -> dict[str, Any]:
        """Stand-in for the gated service method — the caller travels with the id now."""
        return {"user_id": user_id, "online": True, "conn_count": 1, "updated_at": None, "user": {}}

    def history(self, caller: User, conversation_id: int, after_seq: int = 0, limit: int = 100,
                before_seq: int | None = None) -> dict[str, Any]:
        return {"conversation_id": conversation_id, "after_seq": after_seq, "limit": limit,
                "count": 1, "next_after_seq": 1, "has_more": False,
                "messages": [{"id": "m1", "conversation_id": conversation_id, "sender_id": BOB.id,
                              "seq": 1, "body": "stub", "status": "sent",
                              "created_at": "2026-01-01T00:00:00+00:00", "is_mine": False}]}


# ------------------------------------------------------------------------ hub tests
def test_send_acks_sender_and_fans_out_to_participant(hub: ChatHub) -> None:
    async def scenario() -> None:
        alice_socket, bob_socket = FakeSocket(), FakeSocket()
        alice = await hub.add(alice_socket, ALICE, [CONVERSATION_ID])
        await hub.add(bob_socket, BOB, [CONVERSATION_ID])
        await hub.handle_frame(alice, frame("chat.message.send", conversation_id=CONVERSATION_ID,
                                            body="hello there", client_ref="ref-1"))

        ack = alice_socket.last("chat.message.ack")
        assert ack and ack["payload"]["client_ref"] == "ref-1"
        stored = next(iter(hub.messages.rows.values()))
        assert ack["payload"]["seq"] == 1 and ack["payload"]["message_id"] == stored.id
        assert set(ack.keys()) == {"v", "id", "type", "ts", "actor", "payload"} and ack["v"] == 1

        new = bob_socket.last("chat.message.new")
        assert new and set(new["payload"].keys()) == {"conversation_id", "message_id",
                                                      "sender_id", "body", "seq"}
        assert new["payload"]["sender_id"] == ALICE.id
        assert stored.status == "sent", "live fan-out does not auto-deliver"

    asyncio.run(scenario())


def test_replay_on_subscribe_marks_delivered(hub: ChatHub) -> None:
    async def scenario() -> None:
        stored = hub.messages.create(CONVERSATION_ID, ALICE.id, "offline message")
        hub.messages.pending_replay.append(stored)

        alice_socket, bob_socket = FakeSocket(), FakeSocket()
        await hub.add(alice_socket, ALICE, [CONVERSATION_ID])
        await hub.add(bob_socket, BOB, [])
        await hub.subscribe(hub.connections[bob_socket], [CONVERSATION_ID])

        replayed = bob_socket.last("chat.message.new")
        assert replayed and replayed["payload"]["message_id"] == stored.id
        assert hub.messages.rows[stored.id].status == "delivered"
        status = alice_socket.last("chat.message.status")
        assert status and set(status["payload"].keys()) == {"message_id", "status", "at"}
        assert status["payload"]["status"] == "delivered"

    asyncio.run(scenario())


def test_only_recipients_can_change_status(hub: ChatHub) -> None:
    async def scenario() -> None:
        message = hub.messages.create(CONVERSATION_ID, ALICE.id, "from alice")
        alice_socket, bob_socket = FakeSocket(), FakeSocket()
        alice = await hub.add(alice_socket, ALICE, [CONVERSATION_ID])
        bob = await hub.add(bob_socket, BOB, [CONVERSATION_ID])

        await hub.handle_frame(alice, frame("chat.status.mark", message_id=message.id, status="read"))
        assert alice_socket.by_type("chat.message.status") == []
        assert message.status == "sent", "sender may not mark its own message read"

        await hub.handle_frame(bob, frame("chat.status.mark", message_id=message.id, status="read"))
        assert message.status == "read"
        assert alice_socket.last("chat.message.status")["payload"]["status"] == "read"

        await hub.handle_frame(bob, frame("chat.status.mark", message_id=message.id, status="delivered"))
        assert message.status == "read", "status may never move backwards"
        assert len(alice_socket.by_type("chat.message.status")) == 1

    asyncio.run(scenario())


def test_presence_broadcast_on_connect_and_disconnect(hub: ChatHub) -> None:
    async def scenario() -> None:
        alice_socket, bob_socket = FakeSocket(), FakeSocket()
        await hub.add(bob_socket, BOB, [CONVERSATION_ID])          # Bob first
        alice = await hub.add(alice_socket, ALICE, [CONVERSATION_ID])  # Alice's flip reaches Bob
        assert bob_socket.last("chat.presence")["payload"] == {"user_id": ALICE.id, "online": True}

        # A late joiner learns about peers that were already connected.
        carol_socket = FakeSocket()
        carol_user = User(id=33, full_name="Carol", is_verified=True)
        hub.conversations.members[CONVERSATION_ID].append(carol_user.id)
        await hub.add(carol_socket, carol_user, [])
        ready = carol_socket.last("connection.ready")
        assert sorted(ready["payload"]["peers_online"]) == sorted([ALICE.id, BOB.id])

        await hub.remove(alice)
        gone = bob_socket.by_type("chat.presence")[-1]
        assert gone["payload"] == {"user_id": ALICE.id, "online": False}
        assert not hub.is_online(ALICE.id)
        assert hub.is_online(BOB.id)

    asyncio.run(scenario())


def test_ping_refreshes_presence_and_pongs(hub: ChatHub) -> None:
    async def scenario() -> None:
        alice_socket, bob_socket = FakeSocket(), FakeSocket()
        alice = await hub.add(alice_socket, ALICE, [CONVERSATION_ID])
        await hub.add(bob_socket, BOB, [CONVERSATION_ID])
        bob_socket.sent.clear()
        await hub.handle_frame(alice, frame("presence.ping"))
        assert bob_socket.last("chat.presence")["payload"]["online"] is True
        assert alice_socket.last("presence.pong")["payload"]["user_id"] == ALICE.id

    asyncio.run(scenario())


def test_send_to_foreign_conversation_is_refused(hub: ChatHub) -> None:
    async def scenario() -> None:
        outsider = User(id=99, full_name="Outsider", is_verified=True)
        socket = FakeSocket()
        conn = await hub.add(socket, outsider, [])
        await hub.handle_frame(conn, frame("chat.message.send", conversation_id=CONVERSATION_ID,
                                           body="intruder", client_ref="x"))
        error = socket.last("error")
        assert error and error["payload"]["code"] == "not_a_member"
        assert socket.by_type("chat.message.ack") == []
        assert hub.messages.rows == {}

    asyncio.run(scenario())


def test_subscribe_filters_non_members(hub: ChatHub) -> None:
    async def scenario() -> None:
        outsider = User(id=99, full_name="Outsider", is_verified=True)
        socket = FakeSocket()
        conn = await hub.add(socket, outsider, [CONVERSATION_ID, 777])
        assert conn.conversations == set()
        error = socket.last("error")
        assert error and error["payload"]["code"] == "not_a_member"

    asyncio.run(scenario())


def test_blank_and_oversized_bodies_rejected(hub: ChatHub) -> None:
    async def scenario() -> None:
        socket = FakeSocket()
        conn = await hub.add(socket, ALICE, [CONVERSATION_ID])
        await hub.handle_frame(conn, frame("chat.message.send", conversation_id=CONVERSATION_ID,
                                           body="   ", client_ref="r"))
        assert socket.last("error")["payload"]["code"] == "invalid_body"
        await hub.handle_frame(conn, frame("chat.message.send", conversation_id=CONVERSATION_ID,
                                           body="x" * 4001, client_ref="r2"))
        assert socket.last("error")["payload"]["code"] == "body_too_long"
        assert hub.messages.rows == {}

    asyncio.run(scenario())


# ------------------------------------------------------- cards ride the prose seq ladder
def test_card_and_prose_share_one_seq_ladder(hub: ChatHub) -> None:
    """``tests/test_internal_messages.py`` covers the route itself; this covers the ladder.

    A thread that goes prose → card → card must number them 1, 2, 3 from one counter: the
    portal's card is a message, and a reader's ``after_seq`` poll breaks if cards have a
    separate sequence.
    """
    async def scenario() -> None:
        alice_socket, bob_socket = FakeSocket(), FakeSocket()
        alice = await hub.add(alice_socket, ALICE, [CONVERSATION_ID])
        await hub.add(bob_socket, BOB, [CONVERSATION_ID])

        await hub.handle_frame(alice, frame("chat.message.send", conversation_id=CONVERSATION_ID,
                                            body=PROSE_BODY))
        card = await hub.inject_message(CONVERSATION_ID, BOB.id, OFFER_BODY, "offer", OFFER_PAYLOAD)
        outcome = await hub.inject_message(CONVERSATION_ID, ALICE.id, OUTCOME_BODY, "offer_outcome",
                                          OUTCOME_PAYLOAD)

        assert (card.seq, outcome.seq) == (2, 3)
        assert (card.kind, outcome.kind) == ("offer", "offer_outcome")
        assert hub.messages.last_seq == 3, "conversation.last_seq advances for cards too"
        assert bob_socket.last("chat.message.new")["payload"]["seq"] == 3
        stored = list(hub.messages.rows.values())
        assert [(m.kind, m.seq) for m in stored] == [("text", 1), ("offer", 2), ("offer_outcome", 3)]
        assert stored[1].payload == OFFER_PAYLOAD

    asyncio.run(scenario())


# ------------------------------------------------------------------------ flood guard
def limited_hub(limit: int = 3, window: int = 30) -> tuple[ChatHub, FakeConversations]:
    """A hub whose window is small enough for a test to fill, with the reads counted.

    ``window`` is wide rather than short on purpose: a test that raced a one-second window would
    pass or fail on scheduling, and the thing being proved is the count, not the clock.
    """
    conversations = FakeConversations()
    config = Config({"CF_SEND_LIMIT": str(limit), "CF_SEND_WINDOW_SECONDS": str(window)},
                    Config.load().service_root)
    auth = AuthService(FakeIdentity({TOKEN: ALICE, TOKEN_B: BOB}), config)  # type: ignore[arg-type]
    return ChatHub(config, auth, conversations, FakeMessages(), FakePresence()), conversations  # type: ignore[arg-type]


def test_a_flood_is_refused_without_touching_the_database() -> None:
    async def scenario() -> None:
        hub, conversations = limited_hub(limit=3)
        socket = FakeSocket()
        conn = await hub.add(socket, ALICE, [CONVERSATION_ID])
        reads_at_door = conversations.reads  # the subscribe handshake asked once; that is not a send

        for attempt in range(1, 6):
            await hub.handle_frame(conn, frame("chat.message.send", conversation_id=CONVERSATION_ID,
                                               body=f"ping {attempt}", client_ref=f"r{attempt}"))

        assert len(socket.by_type("chat.message.ack")) == 3, "the first three of the window are delivered"
        errors = socket.by_type("error")
        assert len(errors) == 2, "and the last two are refused"
        assert {e["payload"]["code"] for e in errors} == {"rate_limited"}
        assert errors[0]["payload"]["client_ref"] == "r4", "a refusal names the message it refused, so " \
                                                           "the page can settle the bubble it drew"
        assert "try again in" in errors[0]["payload"]["message"], "and tells the member how long, in prose"
        assert len(hub.messages.rows) == 3, "a refused message is never stored"
        assert conversations.reads - reads_at_door == 3, \
            "a refused message is never even looked up: the guard runs before the membership read, " \
            "which is the whole point of putting it first"
        assert hub.stats()["send_windows"] == 1, "one member, one window — the guard is observable on /api/status"

    asyncio.run(scenario())


def test_the_send_window_follows_the_member_and_not_the_socket() -> None:
    async def scenario() -> None:
        hub, _ = limited_hub(limit=2)
        laptop, phone = FakeSocket(), FakeSocket()
        first = await hub.add(laptop, ALICE, [CONVERSATION_ID])
        second = await hub.add(phone, ALICE, [CONVERSATION_ID])

        await hub.handle_frame(first, frame("chat.message.send", conversation_id=CONVERSATION_ID,
                                            body="one", client_ref="a1"))
        await hub.handle_frame(second, frame("chat.message.send", conversation_id=CONVERSATION_ID,
                                             body="two", client_ref="b1"))
        await hub.handle_frame(second, frame("chat.message.send", conversation_id=CONVERSATION_ID,
                                             body="three", client_ref="b2"))

        assert len(laptop.by_type("chat.message.ack")) == 1
        assert len(phone.by_type("chat.message.ack")) == 1, "each tab got its message through"
        refused = phone.last("error")
        assert refused and refused["payload"]["code"] == "rate_limited", \
            "and opening a second tab did not buy this member a second allowance"
        assert len(hub.messages.rows) == 2

    asyncio.run(scenario())


def test_a_quiet_member_is_not_locked_out_by_a_noisy_one() -> None:
    async def scenario() -> None:
        hub, _ = limited_hub(limit=2)
        flood, other = FakeSocket(), FakeSocket()
        alice = await hub.add(flood, ALICE, [CONVERSATION_ID])
        bob = await hub.add(other, BOB, [CONVERSATION_ID])

        for attempt in range(1, 5):
            await hub.handle_frame(alice, frame("chat.message.send", conversation_id=CONVERSATION_ID,
                                                body=f"flood {attempt}", client_ref=f"f{attempt}"))
        await hub.handle_frame(bob, frame("chat.message.send", conversation_id=CONVERSATION_ID,
                                          body="did any of that reach me?", client_ref="q1"))

        assert len(flood.by_type("error")) == 2, "Alice spent her window and nothing more"
        assert other.last("chat.message.ack"), "Bob's message went through his own allowance"

    asyncio.run(scenario())


def test_the_window_is_a_setting_that_cannot_be_turned_off() -> None:
    root = Config.load().service_root
    assert Config({}, root).send_limit == 12, "twelve messages per ten seconds is the audited default"
    assert Config({}, root).send_window_seconds == 10.0
    assert Config({"CF_SEND_LIMIT": "40"}, root).send_limit == 40
    assert Config({"CF_SEND_LIMIT": "0"}, root).send_limit == 1, "a zero is read as the tightest possible " \
                                                                "window, never as no window — that is the " \
                                                                "mistake a deployment makes under load and " \
                                                                "notices only afterwards"
    assert Config({"CF_SEND_LIMIT": "not a number"}, root).send_limit == 12, "a bad value falls back to the " \
                                                                            "default instead of raising " \
                                                                            "during boot"
    assert Config({"CF_SEND_WINDOW_SECONDS": "0"}, root).send_window_seconds == 1.0, "a zero-second window " \
                                                                                     "would refund itself on " \
                                                                                     "every message"


def test_a_reconnect_does_not_refund_the_window() -> None:
    """Closing the socket is not an escape hatch out of the flood guard.

    A dropped connection is the ordinary thing a member's phone does on a tunnel, so the case has to
    work; but it is also the cheapest attack there is — reconnect with the same cookie and, if the
    window died with the socket, the allowance is unlimited and every refusal still cost nothing. The
    stamps live on the member (:meth:`ChatHub._take_send_slot`), not on the connection, and
    :meth:`ChatHub.remove` deliberately never touches ``_send_stamps``. This test is what breaks if a
    future change starts popping it there.
    """
    async def scenario() -> None:
        hub, _ = limited_hub(limit=2)
        before, after = FakeSocket(), FakeSocket()
        conn = await hub.add(before, ALICE, [CONVERSATION_ID])
        for body in ("one", "two"):
            await hub.handle_frame(conn, frame("chat.message.send", conversation_id=CONVERSATION_ID,
                                               body=body, client_ref=f"a-{body}"))
        assert len(before.by_type("chat.message.ack")) == 2, "the window is exactly spent by now"

        await hub.remove(conn)
        assert hub.connection_count() == 0, "the socket really is gone, not merely idle"
        assert hub.stats()["send_windows"] == 1, "and the member's window outlived it"

        reconnected = await hub.add(after, ALICE, [CONVERSATION_ID])
        await hub.handle_frame(reconnected, frame("chat.message.send", conversation_id=CONVERSATION_ID,
                                                  body="three", client_ref="b-3"))

        refused = after.last("error")
        assert refused and refused["payload"]["code"] == "rate_limited", \
            "a new socket for the same member buys a new seat, not a new allowance"
        assert not after.by_type("chat.message.ack"), "and the refused send wrote nothing"
        assert len(hub.messages.rows) == 2
        assert hub.stats()["send_windows"] == 1, "still one window for one member, not two"

    asyncio.run(scenario())


# --------------------------------------------------------------- model/frame tests
def test_client_frame_parses_flat_and_nested() -> None:
    flat = ClientFrame.parse(json.dumps({"type": "chat.message.send", "conversation_id": 5,
                                         "body": "hi", "client_ref": "r"}))
    assert flat and flat.get("conversation_id") == 5
    nested = ClientFrame.parse(json.dumps({"v": 1, "type": "chat.message.send",
                                           "payload": {"conversation_id": 6, "body": "yo"}}))
    assert nested and nested.get("conversation_id") == 6 and nested.get("body") == "yo"
    assert ClientFrame.parse("not json") is None
    assert ClientFrame.parse("[1,2,3]") is None
    assert ClientFrame.parse(json.dumps({"body": "no type"})) is None


def test_envelope_serialization_is_contract_shaped() -> None:
    envelope = Envelope(type="chat.message.new", actor="7", payload={"seq": 1})
    data = json.loads(envelope.dumps())
    assert list(data.keys()) == ["v", "id", "type", "ts", "actor", "payload"]
    assert data["v"] == 1 and data["id"] and data["ts"].endswith("+00:00")


def test_message_status_ladder_never_regresses() -> None:
    message = Message(id="m", conversation_id=1, sender_id=1, seq=1, body="b", status="delivered")
    assert message.can_move_to("read") and not message.can_move_to("sent")
    assert not message.can_move_to("delivered")


# ------------------------------------------------------- identity over HTTP (CONTRACTS §1)
VALIDATE_OK: dict[str, Any] = {
    "user": {"id": 7, "email": "seeker@accofinder.local", "full_name": "Demo Seeker",
             "role": "seeker", "is_verified": True, "is_suspended": False},
}
CARD_7: dict[str, Any] = {"user": {"id": 7, "full_name": "Demo Seeker", "role": "seeker",
                                   "avatar_seed": "seed-7"}}


class StubTransport:
    """Replays canned account-service answers; records every call made (no sockets)."""

    def __init__(self) -> None:
        self.routes: dict[str, tuple[int, dict[str, Any] | None, str]] = {}
        self.calls: list[tuple[str, str, dict[str, str]]] = []

    def route(self, needle: str, status: int, body: dict[str, Any] | None = None,
              transport_error: str = "") -> "StubTransport":
        self.routes[needle] = (status, body, transport_error)
        return self

    def __call__(self, method: str, url: str, headers: dict[str, str],
                 body: bytes | None, timeout: float) -> tuple[int, dict[str, Any] | None, str]:
        self.calls.append((method, url, dict(headers)))
        for needle, answer in self.routes.items():
            if needle in url:
                return answer
        return 404, {"error": {"code": "not_found", "message": "No such user."}}, ""

    def count(self, needle: str) -> int:
        return sum(1 for _, url, _ in self.calls if needle in url)


IDENTITY_SECRET = "internal-token-fixture"


def identity_config() -> Config:
    """A config that states its own credential instead of borrowing one from ``.env``.

    These cases assert that an internal token is *sent*, and the machine running them has no
    business deciding whether one exists: CI has no ``services/chat/.env``, and this release is
    precisely the change that stopped shipping a committed fallback. Reading the developer's
    environment would make the suite pass locally and fail upstream, so the fixture declares the
    value it is testing with.
    """
    return Config({"CF_INTERNAL_SECRET": IDENTITY_SECRET}, Config.load().service_root)


def identity_client(transport: StubTransport, ttl: int = 60) -> IdentityClient:
    client = IdentityClient(identity_config(), transport=transport)  # type: ignore[arg-type]
    client.ttl = ttl
    return client


def test_session_validated_over_http_and_card_merged() -> None:
    transport = StubTransport().route("/api/session/validate", 200, VALIDATE_OK) \
                                   .route("/api/users/7", 200, CARD_7)
    user = identity_client(transport).find_user_by_token(TOKEN)
    assert user is not None and user.id == 7 and user.is_verified
    assert user.email == "seeker@accofinder.local"
    assert user.avatar_seed == "seed-7", "avatar_seed comes from GET /api/users/:id"
    method, url, headers = transport.calls[0]
    assert method == "GET" and url.endswith("/api/session/validate")
    assert headers["X-Internal-Token"] and headers["X-Session-Token"] == TOKEN


def test_unknown_token_is_none_and_malformed_token_makes_no_call() -> None:
    transport = StubTransport().route("/api/session/validate", 401,
                                      {"error": {"code": "unauthenticated"}})
    client = identity_client(transport)
    assert client.find_user_by_token("f" * 64) is None
    assert client.find_user_by_token("not-a-session-value") is None
    assert transport.count("not-a-session") == 0
    assert transport.count("/api/session/validate") == 1


def test_suspended_account_is_refused() -> None:
    suspended = {"user": {**VALIDATE_OK["user"], "is_suspended": True}}  # type: ignore[misc]
    transport = StubTransport().route("/api/session/validate", 200, suspended)
    assert identity_client(transport).find_user_by_token(TOKEN) is None


def test_unreachable_account_service_is_a_friendly_503() -> None:
    transport = StubTransport().route("/api/session/validate", 0, None,
                                      transport_error="connection refused")
    with pytest.raises(IdentityError) as exc:
        identity_client(transport).find_user_by_token(TOKEN)
    assert exc.value.status == 503 and exc.value.code == "identity_unavailable"


def test_rejected_internal_token_is_reported_as_misconfiguration() -> None:
    transport = StubTransport().route("/api/session/validate", 403,
                                      {"error": {"code": "bad_internal_token"}})
    with pytest.raises(IdentityError) as exc:
        identity_client(transport).find_user_by_token(TOKEN)
    assert exc.value.code == "identity_misconfigured"


def test_user_cards_are_cached_and_expire() -> None:
    now = {"t": 0.0}
    transport = StubTransport().route("/api/users/7", 200, CARD_7)
    client = IdentityClient(identity_config(), transport=transport,  # type: ignore[arg-type]
                            clock=lambda: now["t"])
    client.ttl = 60
    assert client.find_user(7) is not None and client.find_users([7])[7].avatar_seed == "seed-7"
    assert transport.count("/api/users/7") == 1, "second lookup served from the 60 s cache"
    now["t"] += 61
    client.find_user(7)
    assert transport.count("/api/users/7") == 2, "cache must expire after the TTL"
    assert client.find_user(999999) is None
    assert transport.count("/api/users/999999") == 1
    assert client.find_user(999999) is None
    assert transport.count("/api/users/999999") == 1, "unknown users are cached too"


# ------------------------------------------------------------------- presence gate
class PresenceRows:
    """The two reads ``/api/presence`` makes against ``chat.presence``: one row, and a page."""

    def __init__(self, online: Iterable[int] = ()) -> None:
        self.online = {int(uid) for uid in online}

    def get(self, user_id: int) -> Presence:
        return Presence(user_id=user_id, online=user_id in self.online,
                        conn_count=1 if user_id in self.online else 0)

    def many(self, user_ids: Iterable[int]) -> dict[int, Presence]:
        return {int(uid): self.get(uid) for uid in user_ids}


def gated_service(members: dict[int, list[int]], online: Iterable[int] = ()) -> ChatService:
    """A real ChatService over fakes, with no hub so the presence table is the online source."""
    return ChatService(
        conversations=FakeConversations(members),        # type: ignore[arg-type]
        messages=FakeMessages(),                         # type: ignore[arg-type]
        presence=PresenceRows(online),                   # type: ignore[arg-type]
        identity=FakeIdentity({"a": ALICE, "b": BOB}),    # type: ignore[arg-type]
        hub=None,
    )


STRANGER = User(id=77, email="stranger@accofinder.local", full_name="No One",
                role="seeker", is_verified=False, avatar_seed="ffffffff")


def test_presence_is_answered_only_for_somebody_you_share_a_thread_with() -> None:
    svc = gated_service({CONVERSATION_ID: [ALICE.id, BOB.id]}, online=[BOB.id])
    assert svc.presence_for(ALICE, BOB.id)["online"] is True
    assert svc.presence_for(ALICE, ALICE.id)["user_id"] == ALICE.id, "your own dot is yours to read"


def test_presence_of_a_stranger_is_refused_before_identity_is_asked() -> None:
    """
    The hole this closes: 77 is not in FakeIdentity, so an ungated lookup would raise 404
    ``user_not_found``. A 403 ``not_a_peer`` instead proves the relationship check runs first, which
    is what stops ``GET /api/presence/1..n`` from being a way to list who has signed up.
    """
    svc = gated_service({CONVERSATION_ID: [ALICE.id, BOB.id]})
    with pytest.raises(ApiError) as raised:
        svc.presence_for(ALICE, STRANGER.id)
    assert raised.value.status == 403
    assert raised.value.code == "not_a_peer"


def test_a_batch_ask_answers_offline_for_a_stranger_rather_than_failing_the_page() -> None:
    """
    A thread list paints one dot per row and one of them may be a departed account or somebody the
    caller never messaged. The documented shape is ``false``, not an exception, and not the truth.
    """
    svc = gated_service({CONVERSATION_ID: [ALICE.id, BOB.id]}, online=[BOB.id])
    out = svc.presence_many(ALICE, [BOB.id, STRANGER.id])
    assert out["online"] == {str(BOB.id): True, str(STRANGER.id): False}
