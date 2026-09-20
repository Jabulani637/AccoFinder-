"""The v1 event envelope (CONTRACTS §3) and the client→server frame vocabulary.

Server→client frames always travel as::

    {"v":1, "id":"uuid", "type":"chat.message.new", "ts":"ISO-8601",
     "actor":"user-id", "payload":{...}}

Client→server frames are plain objects with a ``type`` plus the fields listed in
CONTRACTS §3.2 (``chat.message.send``, ``chat.status.mark``, ``presence.ping``); the
envelope keys are optional on the way in and tolerated when present.
"""

from __future__ import annotations

import json
import uuid
from dataclasses import dataclass, field
from typing import Any, Mapping

from app.models.chat import now_iso

ENVELOPE_VERSION = 1

# --- server → client frame types -------------------------------------------------
CHAT_MESSAGE_NEW = "chat.message.new"          # §3.1
CHAT_MESSAGE_STATUS = "chat.message.status"    # §3.2
CHAT_TYPING = "chat.typing"                    # §3 (reserved; not implemented in v1)
CHAT_MESSAGE_ACK = "chat.message.ack"          # chat-service extension (see README)
CHAT_PRESENCE = "chat.presence"                # chat-service extension (see README)
PRESENCE_PONG = "presence.pong"                # chat-service extension (see README)
CONNECTION_READY = "connection.ready"          # chat-service extension (see README)

# --- client → server frame types -------------------------------------------------
CLIENT_SEND = "chat.message.send"
CLIENT_STATUS_MARK = "chat.status.mark"
CLIENT_PING = "presence.ping"
CLIENT_PRESENCE_PING = CLIENT_PING
CLIENT_SUBSCRIBE = "conversations.subscribe"   # chat-service extension (see README)
CLIENT_UNSUBSCRIBE = "conversations.unsubscribe"
CLIENT_TYPING = "chat.typing"

KNOWN_CLIENT_TYPES = frozenset(
    {CLIENT_SEND, CLIENT_STATUS_MARK, CLIENT_PRESENCE_PING, CLIENT_SUBSCRIBE,
     CLIENT_UNSUBSCRIBE, CLIENT_TYPING}
)

MAX_BODY_CHARS = 4000


@dataclass
class Envelope:
    """Outbound event; ``dumps()`` is the only serialization the transport uses."""

    type: str
    payload: dict[str, Any] = field(default_factory=dict)
    actor: str = ""
    id: str = field(default_factory=lambda: str(uuid.uuid4()))
    v: int = ENVELOPE_VERSION
    ts: str = field(default_factory=now_iso)

    def to_dict(self) -> dict[str, Any]:
        return {"v": self.v, "id": self.id, "type": self.type, "ts": self.ts,
                "actor": self.actor, "payload": self.payload}

    def dumps(self) -> str:
        return json.dumps(self.to_dict(), separators=(",", ":"), default=str)


@dataclass(frozen=True)
class ClientFrame:
    """A parsed, whitelisted client→server frame."""

    type: str
    raw: Mapping[str, Any] = field(default_factory=dict)

    def get(self, key: str, default: Any = None) -> Any:
        return self.raw.get(key, default)

    @classmethod
    def parse(cls, text: str | bytes) -> "ClientFrame | None":
        """Returns ``None`` for non-JSON / non-object payloads (transport drops them)."""
        try:
            data = json.loads(text.decode("utf-8") if isinstance(text, bytes) else text)
        except (ValueError, UnicodeDecodeError):
            return None
        if not isinstance(data, dict):
            return None
        frame_type = data.get("type") or data.get("event")
        if not isinstance(frame_type, str) or frame_type.strip() == "":
            return None
        payload = data.get("payload")
        merged: dict[str, Any] = dict(payload) if isinstance(payload, dict) else {}
        merged.update({k: v for k, v in data.items() if k not in {"payload"}})
        merged["type"] = frame_type.strip()
        return cls(type=merged["type"], raw=merged)


def error_frame(message: str, code: str = "bad_frame", ref: Any = None) -> Envelope:
    payload: dict[str, Any] = {"code": code, "message": message}
    if ref is not None:
        payload["client_ref"] = ref
    return Envelope(type="error", payload=payload, actor="chat")


__all__ = [
    "CHAT_MESSAGE_ACK",
    "CHAT_MESSAGE_NEW",
    "CHAT_MESSAGE_STATUS",
    "CHAT_PRESENCE",
    "CHAT_TYPING",
    "CLIENT_PING",
    "CLIENT_PRESENCE_PING",
    "CLIENT_SEND",
    "CLIENT_STATUS_MARK",
    "CLIENT_SUBSCRIBE",
    "CLIENT_TYPING",
    "CLIENT_UNSUBSCRIBE",
    "CONNECTION_READY",
    "ClientFrame",
    "Envelope",
    "ENVELOPE_VERSION",
    "KNOWN_CLIENT_TYPES",
    "MAX_BODY_CHARS",
    "PRESENCE_PONG",
    "error_frame",
]
