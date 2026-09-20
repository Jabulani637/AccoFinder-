"""SQL for ``chat.conversation`` / ``chat.participant`` (plus read-only listing context).

Participant *identity* (name, role, avatar) is never read from here: ``account`` is another
service's schema, so rows are hydrated through :class:`app.core.identity_client.IdentityClient`
(``GET /api/users/:id``, CONTRACTS §1).
"""

from __future__ import annotations

import logging
from typing import Iterable, Sequence

from app.core.db import Database, Row, placeholders
from app.core.identity_client import IdentityClient
from app.models.chat import Conversation, Participant, unique_ints

log = logging.getLogger("chat.conversation")


class ConversationRepository:
    """Conversation aggregates: creation, membership, listing context, read marks."""

    def __init__(self, db: Database, identity: IdentityClient | None = None) -> None:
        self.db = db
        self.identity = identity  # HTTP identity source; None keeps unit tests hermetic

    # --------------------------------------------------------------- creation
    def create(self, listing_id: int | None, user_ids: Iterable[int]) -> Conversation:
        """Inserts the conversation + its participants atomically (2-party in v1)."""
        ids = unique_ints(user_ids)
        with self.db.transaction() as conn:
            row: Row = conn.execute(
                "INSERT INTO chat.conversation (listing_id) VALUES (%s) RETURNING id, listing_id, created_at, last_seq",
                (listing_id,),
            ).fetchone()  # type: ignore[assignment]
            conv = Conversation.from_row(row)
            for user_id in ids:
                conn.execute(
                    "INSERT INTO chat.participant (conversation_id, user_id) VALUES (%s, %s) "
                    "ON CONFLICT (conversation_id, user_id) DO NOTHING",
                    (conv.id, user_id),
                )
        conv.participants = self.members(conv.id)
        log.info("conversation %s created between %s (listing=%s)", conv.id, ids, listing_id)
        return conv

    def find_between(self, listing_id: int | None, user_ids: Iterable[int]) -> Conversation | None:
        """Existing conversation for exactly these people on this listing (idempotency)."""
        ids = unique_ints(user_ids)
        if len(ids) < 2:
            return None
        wanted = set(ids)
        rows: Sequence[Row] = self.db.query(
            """
            SELECT c.id, c.listing_id, c.created_at, c.last_seq, p.user_id
            FROM chat.conversation c
            JOIN chat.participant p ON p.conversation_id = c.id
            WHERE COALESCE(c.listing_id, 0) = COALESCE(%s, 0)
            """,
            (listing_id,),
        )
        by_conv: dict[int, tuple[Row, set[int]]] = {}
        for r in rows:
            cid = int(r["id"])
            entry = by_conv.setdefault(cid, (r, set()))
            entry[1].add(int(r["user_id"]))
        for cid, (row_, members_) in by_conv.items():
            if members_ == wanted:
                conv = Conversation.from_row(row_)
                conv.id = cid
                return conv
        return None

    def attach_participants(self, conversation: Conversation) -> Conversation:
        conversation.participants = self.members(conversation.id)
        return conversation

    # ------------------------------------------------------------- membership
    def get(self, conversation_id: int) -> Conversation | None:
        row: Row | None = self.db.query_one(
            "SELECT id, listing_id, created_at, last_seq FROM chat.conversation WHERE id = %s",
            (conversation_id,),
        )
        return Conversation.from_row(row) if row else None

    def members(self, conversation_id: int) -> list[Participant]:
        rows: Sequence[Row] = self.db.query(
            """
            SELECT conversation_id, user_id, joined_at, last_read_seq
            FROM chat.participant
            WHERE conversation_id = %s
            ORDER BY joined_at, user_id
            """,
            (conversation_id,),
        )
        return self._hydrate(rows)

    def _hydrate(self, rows: Sequence[Row]) -> list[Participant]:
        """Participant rows + identity cards (name/role/avatar) from the account API."""
        participants = [Participant.from_row(r) for r in rows]
        if not participants or self.identity is None:
            return participants
        cards = self.identity.find_users([p.user_id for p in participants])
        for participant in participants:
            card = cards.get(participant.user_id)
            if card is None:  # user deleted upstream — keep the row, render without a name
                continue
            participant.full_name = card.full_name
            participant.role = card.role
            participant.avatar_seed = card.avatar_seed
            participant.email = card.email
        return participants

    def member_ids(self, conversation_id: int) -> list[int]:
        rows: Sequence[Row] = self.db.query(
            "SELECT user_id FROM chat.participant WHERE conversation_id = %s ORDER BY user_id",
            (conversation_id,),
        )
        return [int(r["user_id"]) for r in rows]

    def is_member(self, conversation_id: int, user_id: int) -> bool:
        row: Row | None = self.db.query_one(
            "SELECT 1 AS ok FROM chat.participant WHERE conversation_id = %s AND user_id = %s",
            (conversation_id, user_id),
        )
        return row is not None

    def conversations_of(self, user_id: int) -> list[Conversation]:
        """All conversations the user belongs to, newest activity first, with members."""
        rows: Sequence[Row] = self.db.query(
            """
            SELECT c.id, c.listing_id, c.created_at, c.last_seq
            FROM chat.conversation c
            JOIN chat.participant p ON p.conversation_id = c.id
            WHERE p.user_id = %s
            ORDER BY c.last_seq DESC, c.id DESC
            """,
            (user_id,),
        )
        convs = [Conversation.from_row(r) for r in rows]
        if not convs:
            return []
        clause, params = placeholders([c.id for c in convs])
        member_rows: Sequence[Row] = self.db.query(
            f"""
            SELECT conversation_id, user_id, joined_at, last_read_seq
            FROM chat.participant
            WHERE conversation_id IN {clause}
            ORDER BY conversation_id, joined_at, user_id
            """,
            params,
        )
        grouped: dict[int, list[Participant]] = {}
        for participant in self._hydrate(member_rows):
            key = int(participant.conversation_id or 0)
            grouped.setdefault(key, []).append(participant)
        for conv in convs:
            conv.participants = grouped.get(conv.id, [])
        return convs

    def conversations_for_participant(self, user_id: int, conversation_ids: Iterable[int]) -> list[int]:
        """Subset of ``conversation_ids`` the user is a member of (subscription filter)."""
        ids = unique_ints(conversation_ids)
        if not ids:
            return []
        clause, params = placeholders(ids)
        rows: Sequence[Row] = self.db.query(
            f"SELECT conversation_id FROM chat.participant WHERE user_id = %s AND conversation_id IN {clause}",
            [user_id, *params],
        )
        return [int(r["conversation_id"]) for r in rows]

    def peers_of(self, user_id: int) -> list[int]:
        """Users sharing at least one conversation — the audience for presence events."""
        rows: Sequence[Row] = self.db.query(
            """
            SELECT DISTINCT other.user_id AS user_id
            FROM chat.participant me
            JOIN chat.participant other ON other.conversation_id = me.conversation_id
            WHERE me.user_id = %s AND other.user_id <> %s
            """,
            (user_id, user_id),
        )
        return [int(r["user_id"]) for r in rows]

    # ------------------------------------------------------------ read marks
    def mark_read_seq(self, conversation_id: int, user_id: int, seq: int) -> None:
        """Advance ``participant.last_read_seq`` (never backwards)."""
        self.db.execute(
            """
            UPDATE chat.participant SET last_read_seq = GREATEST(last_read_seq, %s)
            WHERE conversation_id = %s AND user_id = %s
            """,
            (seq, conversation_id, user_id),
        )

    # -------------------------------------------------------- listing context
    def listings(self, listing_ids: Iterable[int | None]) -> dict[int, dict[str, object]]:
        """Read-only snapshot of ``listings.listing`` for thread headers (SELECT grant)."""
        ids = unique_ints(i for i in listing_ids if i is not None)
        if not ids:
            return {}
        clause, params = placeholders(ids)
        rows: Sequence[Row] = self.db.query(
            f"""
            SELECT l.id, l.title, l.city, l.rent_zar, l.status, l.landlord_id,
                   tt.name AS type_name, tc.name AS category_name
            FROM listings.listing l
            LEFT JOIN listings.taxonomy_type tt ON tt.id = l.type_id
            LEFT JOIN listings.taxonomy_category tc ON tc.id = tt.category_id
            WHERE l.id IN {clause}
            """,
            params,
        )
        out: dict[int, dict[str, object]] = {}
        for r in rows:
            out[int(r["id"])] = {
                "id": int(r["id"]),
                "title": r["title"],
                "city": r["city"],
                "rent_zar": str(r["rent_zar"]) if r.get("rent_zar") is not None else None,
                "status": r["status"],
                "landlord_id": int(r["landlord_id"]),
                "type_name": r.get("type_name"),
                "category_name": r.get("category_name"),
            }
        return out

    def listing(self, listing_id: int) -> dict[str, object] | None:
        return self.listings([listing_id]).get(int(listing_id))


__all__ = ["ConversationRepository"]
