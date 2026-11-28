"""SQL for ``chat.presence`` — connection counts per user, online = count > 0."""

from __future__ import annotations

import logging
from typing import Iterable, Sequence

from app.core.db import Database, Row, placeholders
from app.models.chat import Presence, unique_ints

log = logging.getLogger("chat.presence")


class PresenceRepository:
    """Presence rows are only meaningful while this process holds the sockets, so the
    service sweeps rows left by a dead process on startup (``reset_stale`` — sparing
    anything a live replica heartbeat touched recently) and keeps ``conn_count`` in sync on
    every WebSocket connect/disconnect."""

    def __init__(self, db: Database) -> None:
        self.db = db

    def connect(self, user_id: int) -> Presence:
        """+1 connection; returns the row *after* the increment (also reports the flip)."""
        before = self.get(user_id)
        row: Row = self.db.execute_returning(
            """
            INSERT INTO chat.presence (user_id, online, conn_count, updated_at)
            VALUES (%s, true, 1, now())
            ON CONFLICT (user_id) DO UPDATE
              SET conn_count = chat.presence.conn_count + 1,
                  online = true,
                  updated_at = now()
            RETURNING user_id, online, conn_count, updated_at
            """,
            (user_id,),
        ) or {}  # type: ignore[assignment]
        presence = Presence.from_row(row)
        presence.was_online = bool(before and before.online)
        log.debug("presence connect user=%s conn_count=%s", user_id, presence.conn_count)
        return presence

    def disconnect(self, user_id: int) -> Presence:
        """-1 connection; ``online`` becomes false when the last socket closes."""
        before = self.get(user_id)
        row: Row | None = self.db.execute_returning(
            """
            UPDATE chat.presence
               SET conn_count = GREATEST(conn_count - 1, 0),
                   online = GREATEST(conn_count - 1, 0) > 0,
                   updated_at = now()
             WHERE user_id = %s
             RETURNING user_id, online, conn_count, updated_at
            """,
            (user_id,),
        )
        if row is None:  # pragma: no cover - row should exist once connect() ran
            return Presence(user_id=user_id, online=False, conn_count=0)
        presence = Presence.from_row(row)
        presence.was_online = bool(before and before.online)
        log.debug("presence disconnect user=%s conn_count=%s", user_id, presence.conn_count)
        return presence

    def get(self, user_id: int) -> Presence:
        row: Row | None = self.db.query_one(
            "SELECT user_id, online, conn_count, updated_at FROM chat.presence WHERE user_id = %s",
            (user_id,),
        )
        return Presence.from_row(row)

    def heartbeat(self, user_id: int) -> Presence:
        """Refreshes ``updated_at`` (and repairs a lost row after a manual DB edit)."""
        row: Row = self.db.execute_returning(
            """
            INSERT INTO chat.presence (user_id, online, conn_count, updated_at)
            VALUES (%s, true, GREATEST(1, %s), now())
            ON CONFLICT (user_id) DO UPDATE
              SET online = true,
                  conn_count = GREATEST(chat.presence.conn_count, 1),
                  updated_at = now()
            RETURNING user_id, online, conn_count, updated_at
            """,
            (user_id, 1),
        ) or {}  # type: ignore[assignment]
        return Presence.from_row(row)

    def many(self, user_ids: Iterable[int]) -> dict[int, Presence]:
        ids = unique_ints(user_ids)
        if not ids:
            return {}
        clause, params = placeholders(ids)
        rows: Sequence[Row] = self.db.query(
            f"SELECT user_id, online, conn_count, updated_at FROM chat.presence WHERE user_id IN {clause}",
            params,
        )
        found = {int(r["user_id"]): Presence.from_row(r) for r in rows}
        for user_id in ids:
            found.setdefault(user_id, Presence(user_id=user_id, online=False, conn_count=0))
        return found

    def online_ids(self, user_ids: Iterable[int]) -> set[int]:
        return {uid for uid, p in self.many(user_ids).items() if p.online}

    def reset_stale(self, older_than_minutes: int = 5) -> int:
        """Clear rows no live socket has touched for a while.

        A startup reset used to force EVERY row offline, which is right only while one process
        owns every socket. With a second replica, starting it would mark the first replica's
        connected users offline. Sockets heartbeat every 25 s, so anything older than
        ``older_than_minutes`` belongs to a process that is gone; anything newer may belong to
        a replica that is still serving. ``0`` means "do not reset at all".
        """
        if older_than_minutes <= 0:
            return 0
        return self.db.execute(
            "UPDATE chat.presence SET online = false, conn_count = 0, updated_at = now() "
            "WHERE (online OR conn_count > 0) "
            "  AND updated_at < now() - (%s || ' minutes')::interval",
            (int(older_than_minutes),),
        )


__all__ = ["PresenceRepository"]
