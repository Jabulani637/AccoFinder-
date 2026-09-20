"""PostgreSQL access: a tiny thread-safe pool of synchronous psycopg3 connections.

``psycopg_pool`` is deliberately not a dependency (the platform's documented install
line is ``pip install "psycopg[binary]" fastapi "uvicorn[standard]"``), so this module
owns a minimal pool. Connections are autocommit; use :meth:`Database.transaction` for
multi-statement atomicity (message insert + ``conversation.last_seq`` bump).

Repositories call these helpers from worker threads (sync FastAPI routes) and from
``run_in_threadpool`` inside WebSocket handlers, hence the locking.
"""

from __future__ import annotations

import logging
import threading
import time
from collections import deque
from contextlib import contextmanager
from typing import Any, Callable, Iterable, Iterator, Sequence

import psycopg
from psycopg.connection import Connection
from psycopg.rows import dict_row

from app.core.config import DatabaseConfig
from app.core.errors import DbError

Row = dict[str, Any]
Params = Sequence[Any] | dict[str, Any] | None

log = logging.getLogger("chat.db")


class ConnectionPool:
    """Bounded LIFO pool with lazy creation and dead-connection eviction."""

    def __init__(self, factory: Callable[[], Connection], max_size: int = 8, name: str = "chat") -> None:
        self._factory = factory
        self._max_size = max(1, max_size)
        self._name = name
        self._idle: deque[Connection] = deque()
        self._created = 0
        self._lock = threading.Lock()
        self._available = threading.Semaphore(self._max_size)
        self._closed = False

    def acquire(self, timeout: float = 15.0) -> Connection:
        if self._closed:
            raise DbError("Database pool is closed")
        if not self._available.acquire(timeout=timeout):
            raise DbError(f"Database pool exhausted (max {self._max_size} connections)")
        try:
            with self._lock:
                conn = self._idle.pop() if self._idle else None
            if conn is not None and (conn.closed or _is_dirty(conn)):
                _quiet_close(conn)
                with self._lock:
                    self._created -= 1
                conn = None
            if conn is None:
                with self._lock:
                    self._created += 1
                try:
                    conn = self._factory()
                except Exception as exc:  # psycopg.OperationalError and friends
                    with self._lock:
                        self._created -= 1
                    raise DbError(f"Cannot reach PostgreSQL: {exc}") from exc
            return conn
        except BaseException:
            self._available.release()
            raise

    def release(self, conn: Connection, broken: bool = False) -> None:
        keep = False
        if not broken and not self._closed:
            try:
                if conn.closed:
                    keep = False
                else:
                    if _is_dirty(conn):
                        conn.rollback()
                    keep = not conn.closed
            except Exception:  # pragma: no cover - defensive
                keep = False
        if keep:
            with self._lock:
                self._idle.appendleft(conn)
        else:
            _quiet_close(conn)
            with self._lock:
                self._created -= 1
        self._available.release()

    def close(self) -> None:
        self._closed = True
        with self._lock:
            conns = list(self._idle)
            self._idle.clear()
            self._created -= len(conns)
        for conn in conns:
            _quiet_close(conn)

    def stats(self) -> dict[str, int]:
        with self._lock:
            return {"max": self._max_size, "created": self._created, "idle": len(self._idle)}


def _is_dirty(conn: Connection) -> bool:
    return conn.info.transaction_status != psycopg.pq.TransactionStatus.IDLE


def _quiet_close(conn: Connection) -> None:
    try:
        conn.close()
    except Exception:  # pragma: no cover - best effort
        pass


class Database:
    """Repository-facing facade: parameterised SQL only, always dict rows."""

    def __init__(self, config: DatabaseConfig, pool: ConnectionPool | None = None) -> None:
        self.config = config
        self._pool = pool or ConnectionPool(self._new_connection, config.pool_max)

    # ------------------------------------------------------------------- wiring
    def _new_connection(self) -> Connection:
        conn = psycopg.connect(
            self.config.dsn(),
            options=self.config.options,
            row_factory=dict_row,
            autocommit=True,
            application_name=f"accofinder-chat-{int(time.time())}",
        )
        conn.execute("SELECT set_config('statement_timeout', '15000', false)")
        return conn

    @property
    def pool(self) -> ConnectionPool:
        return self._pool

    # -------------------------------------------------------------- connections
    @contextmanager
    def connection(self) -> Iterator[Connection]:
        conn = self._pool.acquire()
        broken = False
        try:
            yield conn
        except (psycopg.OperationalError, psycopg.InterfaceError):
            broken = True
            _safe_rollback(conn)
            raise DbError("Database connection lost, please retry")
        except Exception:
            broken = True
            _safe_rollback(conn)
            raise
        finally:
            self._pool.release(conn, broken=broken)

    @contextmanager
    def transaction(self) -> Iterator[Connection]:
        """Explicit BEGIN … COMMIT for atomic multi-statement writes."""
        with self.connection() as conn:
            with conn.transaction():
                yield conn

    # --------------------------------------------------------------------- read
    def query(self, sql: str, params: Params = None) -> list[Row]:
        with self.connection() as conn:
            return list(conn.execute(sql, params or ()).fetchall())

    def query_one(self, sql: str, params: Params = None) -> Row | None:
        rows = self.query(sql, params)
        return rows[0] if rows else None

    # -------------------------------------------------------------------- write
    def execute(self, sql: str, params: Params = None) -> int:
        """Runs one statement (autocommit) and returns the affected row count."""
        with self.connection() as conn:
            return conn.execute(sql, params or ()).rowcount

    def execute_returning(self, sql: str, params: Params = None) -> Row | None:
        with self.connection() as conn:
            return conn.execute(sql, params or ()).fetchone()

    # ------------------------------------------------------------------ health
    def health(self) -> dict[str, Any]:
        try:
            row = self.query_one("SELECT current_database() AS db, now() AS now") or {}
            return {"ok": True, "database": row.get("db"), "pool": self._pool.stats()}
        except Exception as exc:  # DbError or driver error
            return {"ok": False, "error": str(exc), "pool": self._pool.stats()}

    def close(self) -> None:
        self._pool.close()


def _safe_rollback(conn: Connection) -> None:
    try:
        if not conn.closed:
            conn.rollback()
    except Exception:  # pragma: no cover - defensive
        pass


def placeholders(values: Iterable[Any]) -> tuple[str, list[Any]]:
    """Safe ``IN (…)`` expansion: ``("(%%s,%%s)", [1, 2])`` — never string interpolation."""
    items = list(values)
    if not items:
        return "(NULL)", []
    return "(" + ", ".join(["%s"] * len(items)) + ")", items


__all__: list[str] = ["ConnectionPool", "Database", "Row", "placeholders", "log"]
