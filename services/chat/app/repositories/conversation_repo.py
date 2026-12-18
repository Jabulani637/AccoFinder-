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
    def create(self, listing_id: int | None, user_ids: Iterable[int], kind: str = "direct") -> Conversation:
        """Inserts the conversation + its participants atomically.

        ``kind`` is written, not defaulted in SQL, because the two kinds of room answer different questions:
        a ``direct`` thread is a pair about a listing, a ``community`` room is a building's residents. The
        column carries ``DEFAULT 'direct'``, so every caller that does not name a kind still gets the thread
        it always got.
        """
        ids = unique_ints(user_ids)
        with self.db.transaction() as conn:
            row: Row = conn.execute(
                "INSERT INTO chat.conversation (listing_id, kind) VALUES (%s, %s) "
                "RETURNING id, listing_id, created_at, last_seq, kind",
                (listing_id, kind),
            ).fetchone()  # type: ignore[assignment]
            conv = Conversation.from_row(row)
            for user_id in ids:
                conn.execute(
                    "INSERT INTO chat.participant (conversation_id, user_id) VALUES (%s, %s) "
                    "ON CONFLICT (conversation_id, user_id) DO NOTHING",
                    (conv.id, user_id),
                )
        conv.participants = self.members(conv.id)
        log.info("conversation %s created between %s (listing=%s kind=%s)", conv.id, ids, listing_id, kind)
        return conv

    def find_between(self, listing_id: int | None, user_ids: Iterable[int],
                     kind: str = "direct") -> Conversation | None:
        """Existing conversation for exactly these people on this listing (idempotency).

        The ``kind`` filter is not decoration. A community room on the same listing can hold exactly two
        residents, and without this clause the pair would find *that* room and post their private question
        about a lease into the building's group — the one mistake a reader cannot take back.
        """
        ids = unique_ints(user_ids)
        if len(ids) < 2:
            return None
        wanted = set(ids)
        rows: Sequence[Row] = self.db.query(
            """
            SELECT c.id, c.listing_id, c.created_at, c.last_seq, c.kind, p.user_id
            FROM chat.conversation c
            JOIN chat.participant p ON p.conversation_id = c.id
            WHERE COALESCE(c.listing_id, 0) = COALESCE(%s, 0)
              AND COALESCE(c.kind, 'direct') = %s
            """,
            (listing_id, kind),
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
            "SELECT id, listing_id, created_at, last_seq, kind FROM chat.conversation WHERE id = %s",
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

    # ------------------------------------------------------- community rooms
    def community(self, listing_id: int) -> Conversation | None:
        """The building's room, or None while nobody living there has asked for one.

        `conversation_community_listing_idx` is UNIQUE (listing_id) WHERE kind = 'community', so this is a
        key lookup rather than a scan, and one listing can never grow a second room.
        """
        row: Row | None = self.db.query_one(
            """
            SELECT id, listing_id, created_at, last_seq, kind
            FROM chat.conversation WHERE kind = 'community' AND listing_id = %s
            """,
            (listing_id,),
        )
        return Conversation.from_row(row) if row else None

    def ensure_community(self, listing_id: int, user_id: int,
                         extra_ids: Iterable[int] = ()) -> tuple[Conversation, bool]:
        """Create-or-find the building's room and put ``user_id`` in it. Idempotent by construction.

        Written as an upsert against the partial unique index rather than read-then-insert, because two
        members confirming their acceptance at the same moment is the normal case, not a corner: the check
        would pass on both sides and the second INSERT would raise. The re-read after the DO NOTHING is what
        turns "somebody else created it a millisecond ago" into the same answer as "I created it".

        ``extra_ids`` names whoever else belongs to the room from its first moment — in practice the
        listing's landlord, passed by the caller because this repository does not decide who owns a
        building. A room opened for one resident and nobody else is an empty room, and the person who can
        answer "is the water pressure normal here" is the one who rents it. Each id is upserted, so a
        landlord who already lives there — or a second member joining — changes nothing.

        @returns (room, added) — ``added`` is False when the member already lived there, so the caller can
            tell a first join from a repeat visit without asking twice.
        """
        with self.db.transaction() as conn:
            conn.execute(
                "INSERT INTO chat.conversation (listing_id, kind) VALUES (%s, 'community') "
                "ON CONFLICT (listing_id) WHERE kind = 'community' DO NOTHING",
                (listing_id,),
            )
            row: Row = conn.execute(
                "SELECT id, listing_id, created_at, last_seq, kind FROM chat.conversation "
                "WHERE kind = 'community' AND listing_id = %s",
                (listing_id,),
            ).fetchone()  # type: ignore[assignment]
            conv = Conversation.from_row(row)
            cursor = conn.execute(
                "INSERT INTO chat.participant (conversation_id, user_id) VALUES (%s, %s) "
                "ON CONFLICT (conversation_id, user_id) DO NOTHING",
                (conv.id, user_id),
            )
            added = cursor.rowcount > 0
            for other in unique_ints(extra_ids):
                if other == user_id:
                    continue
                conn.execute(
                    "INSERT INTO chat.participant (conversation_id, user_id) VALUES (%s, %s) "
                    "ON CONFLICT (conversation_id, user_id) DO NOTHING",
                    (conv.id, other),
                )
        # Read back after the commit, on the pool's own connection: `members()` inside the transaction above
        # would run on a second connection and could not see rows that transaction has not released yet.
        conv.participants = self.members(conv.id)
        log.info("community room %s for listing %s: user %s %s",
                 conv.id, listing_id, user_id, "added" if added else "already a member")
        return conv, added

    def add_member(self, conversation_id: int, user_id: int) -> bool:
        """Put one user in a room they are not in yet. True when this call is what added them."""
        cursor = self.db.execute_returning(
            "INSERT INTO chat.participant (conversation_id, user_id) VALUES (%s, %s) "
            "ON CONFLICT (conversation_id, user_id) DO NOTHING RETURNING user_id",
            (conversation_id, user_id),
        )
        return cursor is not None

    def conversations_of(self, user_id: int) -> list[Conversation]:
        """All conversations the user belongs to, newest activity first, with members."""
        rows: Sequence[Row] = self.db.query(
            """
            SELECT c.id, c.listing_id, c.created_at, c.last_seq, c.kind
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
