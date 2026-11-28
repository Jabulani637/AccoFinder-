"""SQL for ``chat.message``: atomic seq allocation, history, delivery state, counters."""

from __future__ import annotations

import logging
from typing import Any, Iterable, Sequence

from psycopg.errors import UniqueViolation
from psycopg.types.json import Jsonb

from app.core.db import Database, Row, placeholders
from app.core.errors import DbError, NotFoundError
from app.models.chat import STATUS_ORDER, Message, unique_ints

log = logging.getLogger("chat.message")

MAX_PAGE = 200
DEFAULT_PAGE = 100
MAX_REPLAY = 200

#: Columns read back for every ``Message.from_row`` (kept in sync with the model).
_MESSAGE_COLUMNS = ("id, conversation_id, sender_id, seq, body, status, kind, payload, "
                    "created_at, delivered_at, read_at")


class MessageRepository:
    """Message persistence. Only ever parameterised SQL — no string interpolation."""

    def __init__(self, db: Database) -> None:
        self.db = db

    # ------------------------------------------------------------- persistence
    def create(self, conversation_id: int, sender_id: int, body: str,
               kind: str = "text", payload: dict[str, Any] | None = None) -> Message:
        """Insert one message (see :meth:`create_idempotent`; server-injected cards use this)."""
        message, _created = self.create_idempotent(
            conversation_id, sender_id, body, kind=kind, payload=payload)
        return message

    def create_idempotent(self, conversation_id: int, sender_id: int, body: str,
                          kind: str = "text", payload: dict[str, Any] | None = None,
                          client_ref: str | None = None) -> tuple[Message, bool]:
        """Allocates ``seq`` atomically (``last_seq + 1``) and inserts the message.

        Both statements share one transaction, so two concurrent senders can never
        claim the same ``seq`` (``message (conversation_id, seq)`` is UNIQUE).

        ``kind``/``payload`` default to prose so the WebSocket path and the internal
        card path share one seq/last_seq machine — a card is a message and bumps
        ``conversation.last_seq`` exactly like prose, or readers' unread counts break.

        When the client supplies its own ``client_ref`` (a retry after a lost ack), the
        partial unique index on ``(conversation_id, sender_id, client_ref)`` makes the
        second send the SAME message: the row already there is returned with
        ``created=False`` and no different ``seq`` is burned. Two concurrent first sends
        race on that index; the loser rolls back its seq bump and reads the winner's row.
        """
        ref = (client_ref or "").strip() or None
        if ref is not None:
            existing = self._by_client_ref(conversation_id, sender_id, ref)
            if existing is not None:
                return existing, False
        try:
            return self._insert(conversation_id, sender_id, body, kind, payload, ref), True
        except UniqueViolation:
            if ref is None:
                raise
            existing = self._by_client_ref(conversation_id, sender_id, ref)
            if existing is None:
                raise
            return existing, False

    def _insert(self, conversation_id: int, sender_id: int, body: str, kind: str,
                payload: dict[str, Any] | None, client_ref: str | None) -> Message:
        with self.db.transaction() as conn:
            head: Row | None = conn.execute(
                "UPDATE chat.conversation SET last_seq = last_seq + 1 WHERE id = %s RETURNING last_seq",
                (conversation_id,),
            ).fetchone()
            if head is None:
                raise NotFoundError("Conversation not found", code="conversation_not_found")
            seq = int(head["last_seq"])
            row: Row = conn.execute(
                f"""
                INSERT INTO chat.message (conversation_id, sender_id, seq, body, status, kind, payload, client_ref)
                VALUES (%s, %s, %s, %s, 'sent', %s, %s, %s)
                RETURNING {_MESSAGE_COLUMNS}
                """,
                (conversation_id, sender_id, seq, body, kind, Jsonb(payload or {}), client_ref),
            ).fetchone()  # type: ignore[assignment]
        message = Message.from_row(row)
        if message is None:  # pragma: no cover - defensive
            raise DbError("Message insert returned no row")
        return message

    def _by_client_ref(self, conversation_id: int, sender_id: int,
                       client_ref: str) -> Message | None:
        row: Row | None = self.db.query_one(
            f"""
            SELECT {_MESSAGE_COLUMNS} FROM chat.message
             WHERE conversation_id = %s AND sender_id = %s AND client_ref = %s
             LIMIT 1
            """,
            (conversation_id, sender_id, client_ref),
        )
        return Message.from_row(row)

    # ------------------------------------------------------------------- reads
    def get(self, message_id: str) -> Message | None:
        row: Row | None = self.db.query_one(
            f"SELECT {_MESSAGE_COLUMNS} FROM chat.message WHERE id = %s::uuid",
            (message_id,),
        )
        return Message.from_row(row)

    def history(self, conversation_id: int, after_seq: int = 0, limit: int = DEFAULT_PAGE,
                before_seq: int | None = None) -> list[Message]:
        """Messages with ``seq > after_seq`` (ascending), or the page before ``before_seq``."""
        limit = max(1, min(int(limit or DEFAULT_PAGE), MAX_PAGE))
        if before_seq is not None:
            rows: Sequence[Row] = self.db.query(
                f"""
                SELECT {_MESSAGE_COLUMNS}
                FROM chat.message
                WHERE conversation_id = %s AND seq < %s
                ORDER BY seq DESC LIMIT %s
                """,
                (conversation_id, int(before_seq), limit),
            )
            return list(reversed([Message.from_row(r) for r in rows]))  # type: ignore[misc]
        rows = self.db.query(
            f"""
            SELECT {_MESSAGE_COLUMNS}
            FROM chat.message
            WHERE conversation_id = %s AND seq > %s
            ORDER BY seq ASC LIMIT %s
            """,
            (conversation_id, int(after_seq or 0), limit),
        )
        return [Message.from_row(r) for r in rows]  # type: ignore[misc]

    def undelivered(self, conversation_id: int, user_id: int) -> list[Message]:
        """Messages addressed to ``user_id`` that never reached a device (status ``sent``)."""
        rows: Sequence[Row] = self.db.query(
            f"""
            SELECT {_MESSAGE_COLUMNS}
            FROM chat.message
            WHERE conversation_id = %s AND sender_id <> %s AND status = 'sent'
            ORDER BY seq ASC LIMIT %s
            """,
            (conversation_id, user_id, MAX_REPLAY),
        )
        return [Message.from_row(r) for r in rows]  # type: ignore[misc]

    def last_of(self, conversation_ids: Iterable[int]) -> dict[int, Message]:
        ids = unique_ints(conversation_ids)
        if not ids:
            return {}
        clause, params = placeholders(ids)
        rows: Sequence[Row] = self.db.query(
            f"""
            SELECT DISTINCT ON (conversation_id)
                   conversation_id, {_MESSAGE_COLUMNS}
            FROM chat.message
            WHERE conversation_id IN {clause}
            ORDER BY conversation_id, seq DESC
            """,
            params,
        )
        out: dict[int, Message] = {}
        for r in rows:
            message = Message.from_row(r)
            if message:
                out[int(r["conversation_id"])] = message
        return out

    def unread_counts(self, user_id: int, conversation_ids: Iterable[int] | None = None) -> dict[int, int]:
        """Messages newer than ``participant.last_read_seq`` that the user did not send."""
        base_params: list[object] = [user_id, user_id]
        filter_sql = ""
        if conversation_ids is not None:
            ids = unique_ints(conversation_ids)
            if not ids:
                return {}
            clause, params = placeholders(ids)
            filter_sql = f" AND m.conversation_id IN {clause}"
            base_params = [user_id, user_id, *params]
        rows: Sequence[Row] = self.db.query(
            f"""
            SELECT m.conversation_id, COUNT(*) AS unread
            FROM chat.message m
            JOIN chat.participant p ON p.conversation_id = m.conversation_id AND p.user_id = %s
            WHERE m.seq > p.last_read_seq AND m.sender_id <> %s{filter_sql}
            GROUP BY m.conversation_id
            """,
            base_params,
        )
        return {int(r["conversation_id"]): int(r["unread"]) for r in rows}

    # -------------------------------------------------------- delivery state
    def advance(self, message_id: str, by_user_id: int, status: str) -> Message | None:
        """Client-driven status change: only a *recipient* may move state, never backwards.

        Returns ``None`` when the row was not touched (unknown id, caller is the sender,
        caller is not a participant, or the state would regress).
        """
        rank = STATUS_ORDER.get(status)
        if rank is None:
            raise ValueError(f"unknown status {status!r}")
        with self.db.transaction() as conn:
            row: Row | None = conn.execute(
                """
                UPDATE chat.message AS m
                   SET status = %s,
                       delivered_at = CASE WHEN m.status = 'sent' THEN now() ELSE m.delivered_at END,
                       read_at = CASE WHEN %s = 'read' THEN COALESCE(m.read_at, now()) ELSE m.read_at END
                  FROM chat.participant p
                 WHERE m.id = %s::uuid
                   AND p.conversation_id = m.conversation_id
                   AND p.user_id = %s
                   AND m.sender_id <> %s
                   AND %s > CASE m.status WHEN 'sent' THEN 0 WHEN 'delivered' THEN 1 ELSE 2 END
                RETURNING m.id, m.conversation_id, m.sender_id, m.seq, m.body, m.status, m.kind, m.payload,
                          m.created_at, m.delivered_at, m.read_at
                """,
                (status, status, message_id, by_user_id, by_user_id, rank),
            ).fetchone()
            if row is None:
                return None
            message = Message.from_row(row)
            if message and status == "read":
                conn.execute(
                    "UPDATE chat.participant SET last_read_seq = GREATEST(last_read_seq, %s) "
                    "WHERE conversation_id = %s AND user_id = %s",
                    (message.seq, message.conversation_id, by_user_id),
                )
        return message

    def mark_delivered(self, message_id: str) -> Message | None:
        """Server-side ``sent → delivered`` for a replayed/queued message (no client trust)."""
        with self.db.transaction() as conn:
            row: Row | None = conn.execute(
                """
                UPDATE chat.message
                   SET status = 'delivered', delivered_at = COALESCE(delivered_at, now())
                 WHERE id = %s::uuid AND status = 'sent'
                RETURNING id, conversation_id, sender_id, seq, body, status, kind, payload,
                          created_at, delivered_at, read_at
                """,
                (message_id,),
            ).fetchone()
            return Message.from_row(row) if row else None

    def bump_read_seq(self, conversation_id: int, user_id: int, seq: int) -> None:
        self.db.execute(
            "UPDATE chat.participant SET last_read_seq = GREATEST(last_read_seq, %s) "
            "WHERE conversation_id = %s AND user_id = %s",
            (int(seq), conversation_id, user_id),
        )


__all__ = ["MessageRepository", "DEFAULT_PAGE", "MAX_PAGE", "MAX_REPLAY"]
