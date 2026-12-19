"""Offline tests for the internal offer-card route (``POST /internal/messages``).

Covers what the parallel Node caller is written against: the internal-token guard, the
anti-forgery + size validations, the not-found and success shapes, the ``seq`` bump, and
that ``kind``/``payload`` round-trip through the serializers without breaking text clients.

No PostgreSQL and no account service: repositories/hub are faked, mirroring
``tests/test_chat_unit.py``.

    cd services/chat
    python -m pytest tests/test_internal_messages.py -q
"""

from __future__ import annotations

import asyncio
import json
import uuid
from pathlib import Path
from typing import Any

import pytest
from fastapi.testclient import TestClient

from app.api.internal import MAX_BODY_CHARS, MAX_PAYLOAD_BYTES
from app.core.config import Config
from app.main import create_app
from app.models.chat import Conversation, Message, Presence, User
from app.services.chat_hub import ChatHub, Connection

# A fixture, not a credential. ``Config`` carries no default for CF_INTERNAL_SECRET, so these cases
# state the value themselves and ``dev_config()`` is what the app under test reads it from.
SECRET = "internal-token-fixture"
GOOD = {"X-Internal-Token": SECRET}

SENDER = User(id=7, full_name="Naledi Seeker", role="seeker", is_verified=True)
LANDLORD = User(id=45, full_name="Dawn Landlord", role="landlord", is_verified=True)
LISTING_ID = 123
CONVERSATION_ID = 8
START_SEQ = 41  # conversation.last_seq before the card → the card is seq 42 (contract example)


SECRET_PATH = Path(__file__).resolve().parents[1]  # services/chat


def dev_config() -> Config:
    """Config carrying just enough env to be self-contained (no ``os.environ`` leak)."""
    return Config({"CF_INTERNAL_SECRET": SECRET}, SECRET_PATH)


def prod_config() -> Config:
    """A production host that never set ``CF_INTERNAL_SECRET`` → the secret is empty, endpoint locked."""
    return Config({"CF_ENV": "production"}, SECRET_PATH)


# ------------------------------------------------------------------------- DB fakes
class FakeSocket:
    def __init__(self) -> None:
        self.sent: list[dict[str, Any]] = []

    async def send_text(self, text: str) -> None:
        self.sent.append(json.loads(text))

    def last(self, frame_type: str) -> dict[str, Any] | None:
        frames = [f for f in self.sent if f.get("type") == frame_type]
        return frames[-1] if frames else None


class FakeConversations:
    """Only the two calls the internal path makes: find_between and member_ids."""

    def __init__(self, conversation: Conversation | None, members: dict[int, list[int]] | None = None) -> None:
        self.conversation = conversation
        self.members = members or {CONVERSATION_ID: [SENDER.id, LANDLORD.id]}
        self.find_calls: list[tuple[int, list[int]]] = []

    def find_between(self, listing_id: int, user_ids) -> Conversation | None:
        self.find_calls.append((listing_id, list(user_ids)))
        return self.conversation

    def member_ids(self, conversation_id: int) -> list[int]:
        return self.members.get(conversation_id, [])


class FakePresence:
    def connect(self, user_id: int) -> Presence:  # pragma: no cover - not used by inject path
        return Presence(user_id=user_id, online=True, conn_count=1)

    def disconnect(self, user_id: int) -> Presence:  # pragma: no cover
        return Presence(user_id=user_id, online=False, conn_count=0)


def make_payload() -> dict[str, Any]:
    return {"negotiation_id": 4, "offer_id": 9, "round": 1, "rent_zar": 6200,
            "deposit_zar": 1500, "lease_months": 12, "move_in_date": "2026-11-01",
            "message": "R6 200 less than asking.", "outcome": "open", "by_role": "applicant"}


def valid_body(**overrides: Any) -> dict[str, Any]:
    body = {
        "listing_id": LISTING_ID,
        "participant_ids": [45, 7],
        "sender_id": 7,
        "kind": "offer",
        "body": "Naledi offered R6 200 a month for this place.",
        "payload": make_payload(),
    }
    body.update(overrides)
    return body


@pytest.fixture()
def fake_messages():
    return FakeMessagesStore(START_SEQ)


def build_client(conversation: Conversation | None, config: Config | None = None):
    """Real app object with conversations/messages/hub faked (no DB, no lifespan)."""
    app = create_app(dev_config())
    app.state.config = config or dev_config()
    messages = FakeMessagesStore(START_SEQ)
    app.state.conversations = FakeConversations(conversation)
    app.state.hub = ChatHub(app.state.config, auth=None,  # type: ignore[arg-type]
                            conversations=app.state.conversations,  # type: ignore[arg-type]
                            messages=messages,  # type: ignore[arg-type]
                            presence=FakePresence())  # type: ignore[arg-type]
    return TestClient(app), messages


class FakeMessagesStore:
    """Stand-in for MessageRepository with the kind/payload-aware ``create``."""

    def __init__(self, start_seq: int = 0) -> None:
        self.rows: dict[str, Message] = {}
        self._seq = start_seq

    def create(self, conversation_id, sender_id, body, kind="text", payload=None) -> Message:
        self._seq += 1
        message = Message(id=str(uuid.uuid4()), conversation_id=conversation_id,
                          sender_id=sender_id, seq=self._seq, body=body, status="sent",
                          kind=kind, payload=payload or {},
                          created_at="2026-01-01T00:00:00+00:00")
        self.rows[message.id] = message
        return message


# ---------------------------------------------------------------------------- guard
def test_missing_token_is_401() -> None:
    client, _ = build_client(Conversation(id=CONVERSATION_ID, listing_id=LISTING_ID, last_seq=START_SEQ))
    response = client.post("/internal/messages", json=valid_body())
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "unauthorized"


def test_wrong_token_is_401() -> None:
    client, _ = build_client(Conversation(id=CONVERSATION_ID, listing_id=LISTING_ID, last_seq=START_SEQ))
    response = client.post("/internal/messages", json=valid_body(),
                           headers={"X-Internal-Token": "not-the-secret"})
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "unauthorized"


def test_production_empty_secret_locks_the_endpoint() -> None:
    """Nothing configured means nothing to match, so the token a peer would send is refused outright."""
    conversation = Conversation(id=CONVERSATION_ID, listing_id=LISTING_ID, last_seq=START_SEQ)
    client, _ = build_client(conversation, config=prod_config())
    assert prod_config().internal_secret == ""
    response = client.post("/internal/messages", json=valid_body(), headers=GOOD)
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "internal_token_unconfigured"


# ------------------------------------------------------------------------ validation
def test_sender_not_a_participant_is_422() -> None:
    conversation = Conversation(id=CONVERSATION_ID, listing_id=LISTING_ID, last_seq=START_SEQ)
    client, _ = build_client(conversation)
    response = client.post("/internal/messages", json=valid_body(sender_id=999), headers=GOOD)
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "not_a_participant"


def test_unknown_kind_is_422() -> None:
    conversation = Conversation(id=CONVERSATION_ID, listing_id=LISTING_ID, last_seq=START_SEQ)
    client, _ = build_client(conversation)
    # 'text' is prose and arrives over the WebSocket, never through the internal card route.
    response = client.post("/internal/messages", json=valid_body(kind="text"), headers=GOOD)
    assert response.status_code == 422


def test_malformed_bodies_are_422() -> None:
    conversation = Conversation(id=CONVERSATION_ID, listing_id=LISTING_ID, last_seq=START_SEQ)
    client, _ = build_client(conversation)
    cases = [
        valid_body(listing_id=0),
        valid_body(listing_id="abc"),
        valid_body(participant_ids=[7]),            # fewer than two
        valid_body(participant_ids="45,7"),         # not an array
        valid_body(participant_ids=[45, 0]),        # non-positive id
        valid_body(sender_id="7"),                  # wrong type
        valid_body(body="   "),                     # blank
        valid_body(body="x" * (MAX_BODY_CHARS + 1)),  # oversized
        valid_body(payload="not-an-object"),        # payload must be an object
        valid_body(payload={"blob": "y" * (MAX_PAYLOAD_BYTES + 10)}),  # oversized payload
        valid_body(kind="offer_outcome", payload=None),  # payload optional
    ]
    for body in cases[:-1]:  # last one is valid (payload optional) — assert separately below
        response = client.post("/internal/messages", json=body, headers=GOOD)
        assert response.status_code == 422, body
    ok = client.post("/internal/messages", json=cases[-1], headers=GOOD)
    assert ok.status_code == 201


def test_non_json_body_is_422() -> None:
    conversation = Conversation(id=CONVERSATION_ID, listing_id=LISTING_ID, last_seq=START_SEQ)
    client, _ = build_client(conversation)
    response = client.post("/internal/messages", content=b"{not json",
                           headers={**GOOD, "Content-Type": "application/json"})
    assert response.status_code == 422


# -------------------------------------------------------------------------- 404 path
def test_no_conversation_is_404() -> None:
    client, messages = build_client(None)  # find_between returns None
    response = client.post("/internal/messages", json=valid_body(), headers=GOOD)
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "conversation_not_found"
    assert messages.rows == {}, "no message is written when there is no thread"


# ------------------------------------------------------------------------ success path
def test_successful_insert_bumps_seq_and_returns_card_shape() -> None:
    conversation = Conversation(id=CONVERSATION_ID, listing_id=LISTING_ID, last_seq=START_SEQ)
    client, messages = build_client(conversation)
    response = client.post("/internal/messages", json=valid_body(), headers=GOOD)
    assert response.status_code == 201
    data = response.json()["message"]
    assert data["conversation_id"] == CONVERSATION_ID
    assert data["seq"] == START_SEQ + 1            # last_seq 41 → card is seq 42
    assert data["kind"] == "offer"
    assert uuid.UUID(data["id"])                    # a real UUID, as the caller parses it
    stored = messages.rows[data["id"]]
    assert stored.kind == "offer"
    assert stored.payload["rent_zar"] == 6200       # payload stored as-is
    assert stored.body == valid_body()["body"]      # body stays the whole story on its own


def test_internal_route_reuses_the_broadcast_path() -> None:
    """inject_message fans chat.message.new to the other side, live, with kind/payload."""
    hub_messages = FakeMessagesStore(START_SEQ)
    hub = ChatHub(dev_config(), auth=None,  # type: ignore[arg-type]
                  conversations=FakeConversations(  # type: ignore[arg-type]
                      Conversation(id=CONVERSATION_ID, listing_id=LISTING_ID, last_seq=START_SEQ)),
                  messages=hub_messages,  # type: ignore[arg-type]
                  presence=FakePresence())  # type: ignore[arg-type]
    recipient_socket = FakeSocket()
    recipient = Connection(ws=recipient_socket, user=LANDLORD, conversations=set())
    hub.sockets[LANDLORD.id] = {recipient_socket}
    hub.connections[recipient_socket] = recipient

    async def scenario() -> Message:
        return await hub.inject_message(CONVERSATION_ID, SENDER.id,
                                        "Naledi offered R6 200 a month for this place.",
                                        "offer", make_payload())

    message = asyncio.run(scenario())
    assert message.seq == START_SEQ + 1
    frame = recipient_socket.last("chat.message.new")
    assert frame is not None
    assert frame["type"] == "chat.message.new"
    assert frame["actor"] == str(SENDER.id)
    assert frame["payload"]["seq"] == message.seq
    assert frame["payload"]["kind"] == "offer"
    assert frame["payload"]["payload"]["negotiation_id"] == 4
    # The frame reaches an open socket even though it never issued conversations.subscribe.
    assert recipient.conversations == set()


# ----------------------------------------------------------------------- serialization
def test_text_message_shape_is_unchanged_for_old_clients() -> None:
    text = Message(id="m", conversation_id=5, sender_id=7, seq=3, body="hello")
    assert text.kind == "text" and text.payload == {}
    assert set(text.to_new_payload().keys()) == {"conversation_id", "message_id",
                                                 "sender_id", "body", "seq"}


def test_card_message_adds_kind_and_payload_to_wire_shapes() -> None:
    card = Message(id="m", conversation_id=5, sender_id=7, seq=42,
                   body="Dawn accepted your offer.", status="sent",
                   kind="offer_outcome", payload={"offer_id": 9, "outcome": "accepted"})
    new = card.to_new_payload()
    assert new["kind"] == "offer_outcome" and new["payload"]["outcome"] == "accepted"
    history = card.to_dict()
    assert history["kind"] == "offer_outcome"
    assert history["payload"] == {"offer_id": 9, "outcome": "accepted"}


def test_from_row_normalises_payload_from_json_string_and_missing() -> None:
    from_json = Message.from_row({"id": "m", "conversation_id": 1, "sender_id": 2, "seq": 1,
                                  "body": "b", "kind": "offer", "payload": json.dumps({"round": 2})})
    assert from_json is not None and from_json.payload == {"round": 2}
    from_dict = Message.from_row({"id": "m", "conversation_id": 1, "sender_id": 2, "seq": 1,
                                  "body": "b", "kind": "offer", "payload": {"round": 3}})
    assert from_dict is not None and from_dict.payload == {"round": 3}
    legacy = Message.from_row({"id": "m", "conversation_id": 1, "sender_id": 2, "seq": 1, "body": "b"})
    assert legacy is not None and legacy.kind == "text" and legacy.payload == {}
