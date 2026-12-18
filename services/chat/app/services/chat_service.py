"""ChatService: the REST-side use cases (CONTRACTS §4 "services/chat").

Business rules live here — repositories stay SQL-only and the hub stays transport-only:

* who may open a conversation about a listing (the caller must be one of the two),
* the shape of a conversation list (counterpart name/role/avatar_seed + unread count),
* member-only history paging,
* presence answers (registry first, ``chat.presence`` row as the durable fallback).
"""

from __future__ import annotations

import logging
from typing import Any, Iterable, Sequence

from app.core.errors import ForbiddenError, NotFoundError, ValidationError
from app.core.identity_client import IdentityClient
from app.models.chat import Conversation, Message, Presence, User, unique_ints
from app.repositories.conversation_repo import ConversationRepository
from app.repositories.message_repo import DEFAULT_PAGE, MAX_PAGE, MessageRepository
from app.repositories.presence_repo import PresenceRepository

log = logging.getLogger("chat.service")

MAX_FIRST_MESSAGE = 2000


class ChatService:
    """Use cases behind ``/api/conversations*`` and ``/api/presence/:user_id``."""

    def __init__(self, conversations: ConversationRepository, messages: MessageRepository,
                 presence: PresenceRepository, identity: IdentityClient,
                 hub: Any = None) -> None:
        self.conversations = conversations
        self.messages = messages
        self.presence = presence
        self.identity = identity
        self._hub = hub  # ChatHub | None — registry is the live online source

    # ------------------------------------------------------------------- helpers
    def _hub_online(self, user_ids: Iterable[int]) -> dict[int, bool]:
        hub = self._hub
        return {int(uid): bool(hub.is_online(uid)) for uid in user_ids} if hub else {}

    # ------------------------------------------------------------ create conversation
    def create_conversation(self, caller: User, listing_id: int | None, applicant_user_id: int,
                            landlord_user_id: int, first_message: str) -> dict[str, Any]:
        """Open (or reuse) the thread between two users about a listing.

        Rules: the caller must be one of the two participants; both users must exist and
        differ; when a listing is given it must exist and belong to ``landlord_user_id``.
        Re-posting the same triple returns the existing conversation without duplicating
        the first message (``created: false``).
        """
        if applicant_user_id == landlord_user_id:
            raise ValidationError("applicant_user_id and landlord_user_id must differ",
                                  code="same_participants")
        members = unique_ints([applicant_user_id, landlord_user_id])
        if caller.id not in members:
            raise ForbiddenError("You must be one of the two participants", code="not_a_participant")

        users = self.identity.find_users(members)
        for user_id in members:
            if user_id not in users:
                raise NotFoundError(f"User {user_id} does not exist", code="user_not_found")

        listing: dict[str, Any] | None = None
        if listing_id is not None:
            listing = self.conversations.listing(int(listing_id))
            if listing is None:
                raise NotFoundError(f"Listing {listing_id} does not exist", code="listing_not_found")
            if int(listing["landlord_id"]) != int(landlord_user_id):
                raise ValidationError("landlord_user_id does not own the listing",
                                      code="listing_owner_mismatch")

        body = (first_message or "").strip()
        if not body:
            raise ValidationError("first_message is required", code="invalid_first_message")
        if len(body) > MAX_FIRST_MESSAGE:
            raise ValidationError(f"first_message exceeds {MAX_FIRST_MESSAGE} characters",
                                  code="first_message_too_long")

        existing = self.conversations.find_between(listing_id, members)
        if existing is not None:
            conversation = self.conversations.attach_participants(existing)
            conversation.listing = listing
            log.info("conversation %s reused for users %s (listing=%s)",
                     conversation.id, members, listing_id)
            return {"conversation": self._conversation_dict(conversation, caller), "created": False}

        conversation = self.conversations.create(listing_id, members)
        conversation.listing = listing
        message = self.messages.create(conversation.id, caller.id, body)
        log.info("conversation %s opened by user %s with first message %s",
                 conversation.id, caller.id, message.id)
        payload = self._conversation_dict(conversation, caller)
        payload["first_message"] = message.to_dict()
        return {"conversation": payload, "created": True}

    # ------------------------------------------------------------- list / history
    def list_conversations(self, caller: User) -> list[dict[str, Any]]:
        """Caller's threads with counterpart identity, unread count and last message."""
        convs = self.conversations.conversations_of(caller.id)
        if not convs:
            return []
        ids = [c.id for c in convs]
        unread = self.messages.unread_counts(caller.id, ids)
        last = self.messages.last_of(ids)
        listings = self.conversations.listings(c.listing_id for c in convs)
        online = self._hub_online(
            [p.user_id for c in convs for p in c.participants if p.user_id != caller.id])
        rows: list[dict[str, Any]] = []
        for conv in convs:
            conv.listing = listings.get(conv.listing_id) if conv.listing_id else None
            other = conv.counterpart_of(caller.id)
            counterpart = None
            if other is not None:
                counterpart = {
                    "user_id": other.user_id,
                    "full_name": other.full_name,
                    "role": other.role,
                    "avatar_seed": other.avatar_seed,
                    "online": online.get(other.user_id, False),
                }
            rows.append({
                "id": conv.id,
                "listing_id": conv.listing_id,
                "created_at": conv.created_at,
                "last_seq": conv.last_seq,
                # A community room has no single "other person", so the list and the header name it from the
                # building. `counterpart` stays for a direct thread — one of the two shapes is always empty,
                # and the page decides which one it is printing.
                "kind": conv.kind,
                "member_count": len(conv.participants),
                "display_name": conv.display_name(caller.id),
                "last_read_seq": next((p.last_read_seq for p in conv.participants
                                       if p.user_id == caller.id), 0),
                "unread_count": unread.get(conv.id, 0),
                "counterpart": counterpart,
                "participants": [p.to_dict() for p in conv.participants],
                "listing": conv.listing,
                "last_message": last[conv.id].to_dict() if conv.id in last else None,
            })
        rows.sort(key=lambda r: (r["last_message"]["seq"] if r["last_message"] else r["last_seq"], r["id"]),
                  reverse=True)
        return rows

    def require_membership(self, conversation_id: int, user_id: int) -> None:
        if self.conversations.get(conversation_id) is None:
            raise NotFoundError("Conversation not found", code="conversation_not_found")
        if not self.conversations.is_member(conversation_id, user_id):
            raise ForbiddenError("You are not a participant of this conversation",
                                 code="not_a_member")

    def history(self, caller: User, conversation_id: int, after_seq: int = 0,
                limit: int = DEFAULT_PAGE, before_seq: int | None = None) -> dict[str, Any]:
        self.require_membership(conversation_id, caller.id)
        limit = max(1, min(int(limit or DEFAULT_PAGE), MAX_PAGE))
        messages = self.messages.history(conversation_id, after_seq=after_seq, limit=limit,
                                        before_seq=before_seq)
        payload: list[dict[str, Any]] = []
        senders = self.identity.find_users([m.sender_id for m in messages])
        for message in messages:
            data = message.to_dict()
            sender = senders.get(message.sender_id)
            data["sender_name"] = sender.full_name if sender else ""
            data["is_mine"] = message.sender_id == caller.id
            payload.append(data)
        newest = max((m.seq for m in messages), default=int(after_seq or 0))
        return {
            "conversation_id": conversation_id,
            "after_seq": int(after_seq or 0),
            "limit": limit,
            "count": len(payload),
            "next_after_seq": newest,
            "has_more": len(payload) == limit,
            "messages": payload,
        }

    def conversation_detail(self, caller: User, conversation_id: int) -> dict[str, Any]:
        self.require_membership(conversation_id, caller.id)
        conv = self.conversations.get(conversation_id)
        assert conv is not None  # require_membership guarantees this
        conv.participants = self.conversations.members(conversation_id)
        if conv.listing_id:
            conv.listing = self.conversations.listings([conv.listing_id]).get(conv.listing_id)
        unread = self.messages.unread_counts(caller.id, [conversation_id]).get(conversation_id, 0)
        last = self.messages.last_of([conversation_id]).get(conversation_id)
        return self._conversation_dict(conv, caller, unread=unread, last_message=last)

    # ------------------------------------------------------------------- presence
    def acquainted_with(self, caller: User) -> set[int]:
        """The ids whose presence this member may ask about — themselves, plus every peer.

        ``chat.participant`` is the only relationship this service owns, so it is the only one its
        presence API may answer for. Before this, ``GET /api/presence/{id}`` answered for any id a
        signed-in account dialled: whether that user existed, their full name and avatar from the
        identity service, and whether their phone was connected at that second. A chat service had
        quietly become a member directory and an alibi-checking tool, and neither desk asked.
        One join answers a whole page, so the gate costs nothing the enumeration was already paying.
        """
        return {int(caller.id), *(self.conversations.peers_of(caller.id) or ())}

    def presence_for(self, caller: User, user_id: int) -> dict[str, Any]:
        """Live registry answer, backed by the ``chat.presence`` row — for somebody you chat with."""
        user_id = int(user_id)
        if user_id not in self.acquainted_with(caller):
            # 403 rather than 404 on purpose, and it says nothing about whether the id is real: a
            # stranger and a deleted account get the same answer, so this route cannot be walked to
            # list who has signed up.
            raise ForbiddenError("You can only see the presence of someone you share a conversation with",
                                 code="not_a_peer")
        row: Presence = self.presence.get(user_id)
        online = row.online
        conn_count = row.conn_count
        if self._hub is not None:
            online = self._hub.is_online(user_id)
            conn_count = len(self._hub.sockets.get(user_id, ()))
        user = self.identity.find_user(user_id)
        if user is None:
            raise NotFoundError(f"User {user_id} does not exist", code="user_not_found")
        return {
            "user_id": user_id,
            "online": online,
            "conn_count": conn_count,
            "updated_at": row.updated_at,
            "user": user.to_dict(include_email=False),
        }

    def presence_many(self, caller: User, user_ids: Sequence[int]) -> dict[str, Any]:
        """Online flags for a page of ids in ONE presence read and no identity fan-out.

        Ids that name nobody are not an error: a caller asking about a deleted account gets
        ``false`` for it, and the other 499 answers still arrive. The old loop called
        ``presence_for`` per id, which did one blocking identity lookup each and raised 404
        for the first unknown id — one stale client id could fail the whole page.

        Ids outside this member's conversations answer ``false`` for the same reason: a batch call is
        how a page of threads paints its dots, a client already treats a missing key as offline, and
        refusing the batch over one stale id would break the nine legitimate rows beside it.
        """
        ids = unique_ints(user_ids)
        if not ids:
            return {"online": {}}
        peers = self.acquainted_with(caller)
        asked = [user_id for user_id in ids if user_id in peers]
        rows = self.presence.many(asked)
        hub = self._hub
        online = {
            str(user_id): bool(hub.is_online(user_id)) if hub is not None
            else bool(rows.get(user_id) and rows[user_id].online)
            for user_id in ids
        }
        return {"online": online}

    # -------------------------------------------------------------- serialization
    def _conversation_dict(self, conv: Conversation, caller: User, unread: int | None = None,
                           last_message: Message | None = None) -> dict[str, Any]:
        online = self._hub_online(p.user_id for p in conv.participants if p.user_id != caller.id)
        if unread is None:
            unread = self.messages.unread_counts(caller.id, [conv.id]).get(conv.id, 0)
        if last_message is None:
            last_message = self.messages.last_of([conv.id]).get(conv.id)
        other = conv.counterpart_of(caller.id)
        me = next((p for p in conv.participants if p.user_id == caller.id), None)
        return {
            "id": conv.id,
            "listing_id": conv.listing_id,
            "created_at": conv.created_at,
            "last_seq": conv.last_seq,
            "last_read_seq": me.last_read_seq if me else 0,
            "unread_count": unread,
            # Same three keys the list row carries, so the thread pane and the list never disagree about
            # what a room is called or how many people are in it.
            "kind": conv.kind,
            "member_count": len(conv.participants),
            "display_name": conv.display_name(caller.id),
            "participants": [p.to_dict() for p in conv.participants],
            "counterpart": (
                {
                    "user_id": other.user_id,
                    "full_name": other.full_name,
                    "role": other.role,
                    "avatar_seed": other.avatar_seed,
                    "online": online.get(other.user_id, False),
                } if other else None
            ),
            "listing": conv.listing,
            "last_message": last_message.to_dict() if last_message else None,
        }

    def total_unread(self, caller: User) -> int:
        return sum(self.messages.unread_counts(caller.id).values())


__all__ = ["ChatService", "MAX_FIRST_MESSAGE"]
