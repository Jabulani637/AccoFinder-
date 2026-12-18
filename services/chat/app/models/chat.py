"""Domain models as dataclasses (CONVENTIONS.md: Python → dataclasses for models).

Field names match the columns in ``db/schema.sql`` so repositories can build these
straight from ``dict_row`` results. ``to_dict()`` produces the JSON shape this service
exposes over REST and inside WebSocket envelopes.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import date, datetime, timezone
from typing import Any, Iterable, Mapping

# Message status ladder — a status may only ever move forward (sent → delivered → read).
STATUS_ORDER: dict[str, int] = {"sent": 0, "delivered": 1, "read": 2}
VALID_STATUSES: tuple[str, ...] = ("sent", "delivered", "read")

# What a message *is*. ``text`` is prose (the only kind that existed before the hybrid-pricing
# feature); ``offer`` / ``offer_outcome`` are the negotiation cards the portal injects over the
# internal route (brief §2/§4). Matches the ``chat.message.kind`` CHECK constraint.
VALID_KINDS: tuple[str, ...] = ("text", "offer", "offer_outcome")


def normalise_payload(value: Any) -> dict[str, Any]:
    """Coerce a ``chat.message.payload`` value (JSONB dict, JSON string or NULL) to a dict.

    psycopg hands JSONB back as a ``dict``, but ``from_row`` is also fed hand-built rows in
    tests and defensive callers pass serialised JSON — a non-mapping becomes ``{}`` so a card
    never crashes a text-only reader.
    """
    if isinstance(value, dict):
        return value
    if isinstance(value, (str, bytes, bytearray)):
        try:
            decoded = json.loads(value)
        except (ValueError, UnicodeDecodeError):
            return {}
        return decoded if isinstance(decoded, dict) else {}
    return {}


def iso(value: datetime | date | None) -> str | None:
    """ISO-8601 for JSON; naive datetimes are treated as UTC."""
    if value is None:
        return None
    if isinstance(value, datetime) and value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.isoformat()


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def as_int(value: Any, default: int = 0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


@dataclass(frozen=True)
class User:
    """A row pulled read-only from ``account.users`` (CONTRACTS §1/§2)."""

    id: int
    email: str = ""
    full_name: str = ""
    role: str = ""
    is_verified: bool = False
    avatar_seed: str = ""

    @classmethod
    def from_row(cls, row: Mapping[str, Any] | None) -> "User | None":
        if not row:
            return None
        return cls(
            id=as_int(row.get("id")),
            email=str(row.get("email") or ""),
            full_name=str(row.get("full_name") or ""),
            role=str(row.get("role") or ""),
            is_verified=bool(row.get("is_verified")),
            avatar_seed=str(row.get("avatar_seed") or ""),
        )

    def to_dict(self, *, include_email: bool = True) -> dict[str, Any]:
        data: dict[str, Any] = {
            "id": self.id,
            "full_name": self.full_name,
            "role": self.role,
            "avatar_seed": self.avatar_seed,
            "is_verified": self.is_verified,
        }
        if include_email:
            data["email"] = self.email
        return data


@dataclass
class Participant:
    user_id: int
    conversation_id: int | None = None
    joined_at: str | None = None
    last_read_seq: int = 0
    full_name: str = ""
    role: str = ""
    avatar_seed: str = ""
    email: str = ""

    @classmethod
    def from_row(cls, row: Mapping[str, Any]) -> "Participant":
        return cls(
            user_id=as_int(row.get("user_id")),
            conversation_id=as_int(row.get("conversation_id")) if row.get("conversation_id") is not None else None,
            joined_at=iso(row.get("joined_at")),
            last_read_seq=as_int(row.get("last_read_seq")),
            full_name=str(row.get("full_name") or ""),
            role=str(row.get("role") or ""),
            avatar_seed=str(row.get("avatar_seed") or ""),
            email=str(row.get("email") or ""),
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "user_id": self.user_id,
            "full_name": self.full_name,
            "role": self.role,
            "avatar_seed": self.avatar_seed,
            "joined_at": self.joined_at,
            "last_read_seq": self.last_read_seq,
        }


@dataclass
class Message:
    """``chat.message`` — delivery state per CONTRACTS §3.2.

    ``kind``/``payload`` carry the structured card (brief §2/§4); ``body`` stays the whole
    story on its own so an old client, a notification excerpt and thread search all render
    a card correctly from prose alone, while ``payload`` repeats the same facts in fields.
    """

    id: str
    conversation_id: int
    sender_id: int
    seq: int
    body: str
    status: str = "sent"
    kind: str = "text"
    payload: dict[str, Any] = field(default_factory=dict)
    created_at: str | None = None
    delivered_at: str | None = None
    read_at: str | None = None

    @classmethod
    def from_row(cls, row: Mapping[str, Any] | None) -> "Message | None":
        if not row:
            return None
        return cls(
            id=str(row["id"]),
            conversation_id=as_int(row.get("conversation_id")),
            sender_id=as_int(row.get("sender_id")),
            seq=as_int(row.get("seq")),
            body=str(row.get("body") or ""),
            status=str(row.get("status") or "sent"),
            kind=str(row.get("kind") or "text"),
            payload=normalise_payload(row.get("payload")),
            created_at=iso(row.get("created_at")),
            delivered_at=iso(row.get("delivered_at")),
            read_at=iso(row.get("read_at")),
        )

    def can_move_to(self, status: str) -> bool:
        return STATUS_ORDER.get(status, -1) > STATUS_ORDER.get(self.status, 0)

    # ---- wire shapes -------------------------------------------------------
    def to_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "conversation_id": self.conversation_id,
            "sender_id": self.sender_id,
            "seq": self.seq,
            "body": self.body,
            "status": self.status,
            "kind": self.kind,
            "payload": self.payload,
            "created_at": self.created_at,
            "delivered_at": self.delivered_at,
            "read_at": self.read_at,
        }

    def to_new_payload(self) -> dict[str, Any]:
        """chat.message.new payload — CONTRACTS §3.1 (exact key set).

        Prose keeps the historical five keys byte-for-byte so today's text-only clients are
        unaffected; a card adds ``kind`` + ``payload`` so a live reader can render it without
        waiting for a reload.
        """
        data: dict[str, Any] = {
            "conversation_id": self.conversation_id,
            "message_id": self.id,
            "sender_id": self.sender_id,
            "body": self.body,
            "seq": self.seq,
        }
        if self.kind != "text":
            data["kind"] = self.kind
            data["payload"] = self.payload
        return data

    def to_status_payload(self, at: str | None = None) -> dict[str, Any]:
        """chat.message.status payload — CONTRACTS §3.2 (exact key set)."""
        return {"message_id": self.id, "status": self.status, "at": at or self.created_at or now_iso()}


@dataclass
class Presence:
    """``chat.presence`` — one row per user, ``conn_count`` connections open."""

    user_id: int
    online: bool = False
    conn_count: int = 0
    updated_at: str | None = None
    #: Transient (not a column): the online flag *before* this connect/disconnect.
    was_online: bool = field(default=False, compare=False)

    @classmethod
    def from_row(cls, row: Mapping[str, Any] | None) -> "Presence":
        row = row or {}
        return cls(
            user_id=as_int(row.get("user_id")),
            online=bool(row.get("online")),
            conn_count=as_int(row.get("conn_count")),
            updated_at=iso(row.get("updated_at")),
        )

    def to_dict(self) -> dict[str, Any]:
        return {
            "user_id": self.user_id,
            "online": self.online,
            "conn_count": self.conn_count,
            "updated_at": self.updated_at,
        }


@dataclass
class Conversation:
    """``chat.conversation`` plus its participants and (optionally) listing context."""

    id: int
    listing_id: int | None = None
    created_at: str | None = None
    last_seq: int = 0
    participants: list[Participant] = field(default_factory=list)
    listing: dict[str, Any] | None = None
    #: ``chat.conversation.kind`` — ``direct`` is the two-party thread about a listing, ``community`` is
    #: one building's residents (unique per listing, membership written when a member confirms an
    #: acceptance). The column defaults to ``direct``, so a row from before it exists reads correctly.
    kind: str = "direct"

    @classmethod
    def from_row(cls, row: Mapping[str, Any]) -> "Conversation":
        return cls(
            id=as_int(row.get("id")),
            listing_id=as_int(row["listing_id"]) if row.get("listing_id") is not None else None,
            created_at=iso(row.get("created_at")),
            last_seq=as_int(row.get("last_seq")),
            kind=str(row.get("kind") or "direct"),
        )

    @property
    def is_community(self) -> bool:
        return self.kind == "community"

    def participant_ids(self) -> list[int]:
        return [p.user_id for p in self.participants]

    def counterpart_of(self, user_id: int) -> Participant | None:
        for p in self.participants:
            if p.user_id != user_id:
                return p
        return None

    def display_name(self, viewer_id: int | None = None) -> str:
        """What a reader calls this room.

        A direct thread is named by the person on the other side. A community room has no single other
        person — it is the building — so it is named by the listing title, and falls back to the resident
        count when the listing row is gone. Returning '' lets the caller keep its own fallback rather than
        inventing a name the database does not have.
        """
        if self.kind != "community":
            other = self.counterpart_of(viewer_id) if viewer_id is not None else (self.participants[0] if self.participants else None)
            return other.full_name if other else ""
        title = str((self.listing or {}).get("title") or "").strip()
        if title:
            return title
        return f"{len(self.participants)} residents" if self.participants else "Residents"

    def to_dict(self, *, viewer_id: int | None = None, unread: int = 0,
                last_message: Message | None = None, counterpart_online: bool | None = None) -> dict[str, Any]:
        """List-row shape used by ``GET /api/conversations``."""
        data: dict[str, Any] = {
            "id": self.id,
            "listing_id": self.listing_id,
            "created_at": self.created_at,
            "last_seq": self.last_seq,
            # A reader needs to know whether it is looking at a person or a building: the header, the name
            # under the avatar and the presence dot all mean different things in a room of many.
            "kind": self.kind,
            "member_count": len(self.participants),
            "participants": [p.to_dict() for p in self.participants],
            "listing": self.listing,
        }
        if viewer_id is not None:
            other = self.counterpart_of(viewer_id)
            me = next((p for p in self.participants if p.user_id == viewer_id), None)
            data["unread_count"] = unread
            data["last_read_seq"] = me.last_read_seq if me else 0
            data["last_message"] = last_message.to_dict() if last_message else None
            data["counterpart"] = (
                {
                    "user_id": other.user_id,
                    "full_name": other.full_name,
                    "role": other.role,
                    "avatar_seed": other.avatar_seed,
                    "online": counterpart_online,
                }
                if other
                else None
            )
        return data


def unique_ints(values: Iterable[Any]) -> list[int]:
    """Ordered de-duplication of user/conversation ids for ``IN (…)`` clauses."""
    seen: dict[int, None] = {}
    for value in values:
        try:
            ivalue = int(value)
        except (TypeError, ValueError):
            continue
        seen.setdefault(ivalue, None)
    return list(seen)


__all__ = [
    "Conversation",
    "Message",
    "Participant",
    "Presence",
    "User",
    "VALID_STATUSES",
    "VALID_KINDS",
    "STATUS_ORDER",
    "as_int",
    "iso",
    "normalise_payload",
    "now_iso",
    "unique_ints",
]
